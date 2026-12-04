import { createHmac } from 'node:crypto';
import { Inject, Injectable, Logger, OnApplicationShutdown } from '@nestjs/common';
import { sql } from 'kysely';
import type { Actor } from '../auth/actor.js';
import { AuditService } from '../audit/audit.service.js';
import { ProductsService } from '../catalog/products.service.js';
import { invalid, notFound } from '../common/errors.js';
import { newId, randomToken } from '../common/ids.js';
import { parseJson } from '../common/json.js';
import type { Page } from '../common/pagination.js';
import { SecretBox } from '../common/secrets.js';
import { APP_CONFIG, type AppConfig } from '../config.js';
import { DATABASE, type Database } from '../db/database.js';
import type { WebhookDeliveriesTable, WebhookSubscriptionsTable } from '../db/schema.js';
import { ChangeFeed, TOPICS, type ChangeEvent } from '../events/change-feed.js';
import { InventoryService } from '../inventory/inventory.service.js';
import { CustomersService } from '../orders/customers.service.js';
import { OrdersService } from '../orders/orders.service.js';
import { PricesService } from '../pricing/prices.service.js';

/** Topics a subscription can choose. */
export const WEBHOOK_TOPICS = [
  TOPICS.productPublished,
  TOPICS.productArchived,
  TOPICS.productRestored,
  TOPICS.inventoryChanged,
  TOPICS.priceChanged,
  TOPICS.orderCreated,
  TOPICS.orderUpdated,
  TOPICS.customerCreated,
  TOPICS.customerUpdated,
] as const;

/** Seconds to wait before attempt n+1; 8 attempts over about 21 hours. */
export const RETRY_SCHEDULE = [60, 300, 900, 3600, 3 * 3600, 6 * 3600, 10 * 3600];
const MAX_ATTEMPTS = RETRY_SCHEDULE.length + 1;
const DISABLE_AFTER_FAILURES = 10;
const TIMEOUT_MS = 10_000;
const TICK_MS = 2000;
const BATCH = 20;
const RETENTION_DAYS = 30;

export function sign(secret: string, timestamp: number, body: string) {
  return createHmac('sha256', secret).update(`${timestamp}.${body}`).digest('hex');
}

function subscriptionView(s: WebhookSubscriptionsTable) {
  return {
    id: s.id,
    name: s.name,
    url: s.url,
    topics: parseJson<string[]>(s.topics, []),
    status: s.status,
    disabledReason: s.disabled_reason,
    consecutiveFailures: s.consecutive_failures,
    lastDeliveryAt: s.last_delivery_at,
    lastDeliveryOk: s.last_delivery_ok === null ? null : s.last_delivery_ok === 1,
    createdBy: s.created_by_name,
    createdAt: s.created_at,
    updatedAt: s.updated_at,
  };
}

function deliveryView(d: WebhookDeliveriesTable, withPayload = false) {
  return {
    id: d.id,
    subscriptionId: d.subscription_id,
    topic: d.topic,
    eventId: d.event_id === null ? null : Number(d.event_id),
    status: d.status,
    attempts: d.attempts,
    nextAttemptAt: d.status === 'pending' ? d.next_attempt_at : null,
    responseStatus: d.response_status,
    responseBody: d.response_body,
    error: d.error,
    durationMs: d.duration_ms,
    createdAt: d.created_at,
    deliveredAt: d.delivered_at,
    ...(withPayload ? { payload: parseJson(d.payload, null) } : {}),
  };
}

function validateUrl(url: string) {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    throw invalid('Enter a valid URL');
  }
  if (!['http:', 'https:'].includes(u.protocol)) throw invalid('The URL must start with http:// or https://');
  if (u.username || u.password) throw invalid('Put credentials in the receiver, not in the URL');
  return u.toString();
}

function validateTopics(topics: string[]) {
  const clean = [...new Set(topics)];
  if (!clean.length) throw invalid('Choose at least one topic');
  const bad = clean.filter((t) => !(WEBHOOK_TOPICS as readonly string[]).includes(t));
  if (bad.length) throw invalid(`Unknown topics: ${bad.join(', ')}`);
  return clean;
}

/**
 * Outbound webhooks. Events come from the change feed (written in the same
 * transaction as the change), are fanned out to matching subscriptions as
 * deliveries, and sent with an HMAC signature. Failed deliveries retry with
 * backoff; a subscription that keeps failing is disabled.
 */
@Injectable()
export class WebhooksService implements OnApplicationShutdown {
  private readonly logger = new Logger('Webhooks');
  private readonly box: SecretBox;
  private readonly worker = `${process.pid}:${randomToken(6)}`;
  private timer: ReturnType<typeof setInterval> | null = null;
  private busy = false;
  private lastCleanup = 0;

  constructor(
    @Inject(DATABASE) private readonly db: Database,
    @Inject(APP_CONFIG) cfg: AppConfig,
    private readonly feed: ChangeFeed,
    private readonly audit: AuditService,
    private readonly products: ProductsService,
    private readonly inventory: InventoryService,
    private readonly prices: PricesService,
    private readonly orders: OrdersService,
    private readonly customers: CustomersService,
  ) {
    this.box = new SecretBox(cfg.secretKey);
  }

  // ---------------------------------------------------------- subscriptions

  private async row(id: string) {
    const s = await this.db.selectFrom('webhook_subscriptions').selectAll().where('id', '=', id).executeTakeFirst();
    if (!s) throw notFound('Webhook');
    return s;
  }

  async list() {
    const rows = await this.db.selectFrom('webhook_subscriptions').selectAll().orderBy('created_at').execute();
    const failing = await this.db
      .selectFrom('webhook_deliveries')
      .select(['subscription_id', (eb) => eb.fn.countAll<number>().as('n')])
      .where('status', '=', 'pending')
      .where('attempts', '>', 0)
      .groupBy('subscription_id')
      .execute();
    return rows.map((r) => ({
      ...subscriptionView(r),
      retrying: Number(failing.find((f) => f.subscription_id === r.id)?.n ?? 0),
    }));
  }

  async get(id: string) {
    return subscriptionView(await this.row(id));
  }

  async create(actor: Actor, dto: { name: string; url: string; topics: string[] }) {
    const id = newId();
    const secret = `whsec_${randomToken(24)}`;
    const now = new Date();
    const url = validateUrl(dto.url);
    const topics = validateTopics(dto.topics);
    await this.db
      .insertInto('webhook_subscriptions')
      .values({
        id,
        name: dto.name.trim().slice(0, 120),
        url,
        topics: JSON.stringify(topics),
        secret: this.box.encrypt(secret),
        status: 'active',
        disabled_reason: null,
        consecutive_failures: 0,
        last_delivery_at: null,
        last_delivery_ok: null,
        created_by_name: actor.name,
        created_at: now,
        updated_at: now,
      })
      .execute();
    await this.audit.record(actor, { action: 'webhook.created', entityType: 'webhook', entityId: id, changes: { name: dto.name, url, topics } });
    return { ...(await this.get(id)), secret };
  }

  async update(actor: Actor, id: string, dto: { name?: string; url?: string; topics?: string[]; status?: 'active' | 'disabled' }) {
    const before = await this.row(id);
    const set: Partial<WebhookSubscriptionsTable> = {};
    if (dto.name !== undefined) set.name = dto.name.trim().slice(0, 120);
    if (dto.url !== undefined) set.url = validateUrl(dto.url);
    if (dto.topics !== undefined) set.topics = JSON.stringify(validateTopics(dto.topics));
    if (dto.status !== undefined && dto.status !== before.status) {
      set.status = dto.status;
      set.disabled_reason = dto.status === 'disabled' ? `Disabled by ${actor.name}` : null;
      if (dto.status === 'active') set.consecutive_failures = 0;
    }
    if (Object.keys(set).length) {
      await this.db.updateTable('webhook_subscriptions').set({ ...set, updated_at: new Date() }).where('id', '=', id).execute();
      await this.audit.record(actor, { action: 'webhook.updated', entityType: 'webhook', entityId: id, changes: { ...dto } });
    }
    return this.get(id);
  }

  async remove(actor: Actor, id: string) {
    const s = await this.row(id);
    await this.db.deleteFrom('webhook_subscriptions').where('id', '=', id).execute();
    await this.audit.record(actor, { action: 'webhook.deleted', entityType: 'webhook', entityId: id, changes: { name: s.name, url: s.url } });
  }

  async rotateSecret(actor: Actor, id: string) {
    await this.row(id);
    const secret = `whsec_${randomToken(24)}`;
    await this.db
      .updateTable('webhook_subscriptions')
      .set({ secret: this.box.encrypt(secret), updated_at: new Date() })
      .where('id', '=', id)
      .execute();
    await this.audit.record(actor, { action: 'webhook.secret_rotated', entityType: 'webhook', entityId: id });
    return { secret };
  }

  /** Send a ping right away and report the result. */
  async test(actor: Actor, id: string) {
    const s = await this.row(id);
    const deliveryId = newId();
    const payload = JSON.stringify({
      id: `ping_${deliveryId}`,
      topic: 'ping',
      createdAt: new Date().toISOString(),
      data: { subscriptionId: id, by: actor.name },
    });
    await this.insertDelivery(deliveryId, id, 'ping', null, payload);
    const d = await this.db.selectFrom('webhook_deliveries').selectAll().where('id', '=', deliveryId).executeTakeFirstOrThrow();
    await this.attempt(d, s, true);
    return deliveryView(await this.db.selectFrom('webhook_deliveries').selectAll().where('id', '=', deliveryId).executeTakeFirstOrThrow());
  }

  async deliveries(id: string, q: { page: number; pageSize: number; status?: string }): Promise<Page<ReturnType<typeof deliveryView>>> {
    await this.row(id);
    let query = this.db.selectFrom('webhook_deliveries').where('subscription_id', '=', id);
    if (q.status) query = query.where('status', '=', q.status);
    const [rows, count] = await Promise.all([
      query.selectAll().orderBy('created_at', 'desc').orderBy('id', 'desc').limit(q.pageSize).offset((q.page - 1) * q.pageSize).execute(),
      query.select((eb) => eb.fn.countAll<number>().as('n')).executeTakeFirstOrThrow(),
    ]);
    return { data: rows.map((r) => deliveryView(r)), page: q.page, pageSize: q.pageSize, total: Number(count.n) };
  }

  async delivery(id: string) {
    const d = await this.db.selectFrom('webhook_deliveries').selectAll().where('id', '=', id).executeTakeFirst();
    if (!d) throw notFound('Delivery');
    return deliveryView(d, true);
  }

  /** Queue the same payload again as a new delivery. */
  async redeliver(actor: Actor, id: string) {
    const d = await this.db.selectFrom('webhook_deliveries').selectAll().where('id', '=', id).executeTakeFirst();
    if (!d) throw notFound('Delivery');
    const newIdValue = newId();
    await this.insertDelivery(newIdValue, d.subscription_id, d.topic, d.event_id === null ? null : Number(d.event_id), d.payload);
    await this.audit.record(actor, { action: 'webhook.redelivered', entityType: 'webhook', entityId: d.subscription_id, changes: { deliveryId: id } });
    return this.delivery(newIdValue);
  }

  /** Counts for the dashboard. */
  async health() {
    const [subs, failed] = await Promise.all([
      this.db
        .selectFrom('webhook_subscriptions')
        .select(['status', (eb) => eb.fn.countAll<number>().as('n')])
        .groupBy('status')
        .execute(),
      this.db
        .selectFrom('webhook_deliveries')
        .select((eb) => eb.fn.countAll<number>().as('n'))
        .where('status', '=', 'failed')
        .where('created_at', '>', new Date(Date.now() - 7 * 86400_000))
        .executeTakeFirstOrThrow(),
    ]);
    return {
      active: Number(subs.find((s) => s.status === 'active')?.n ?? 0),
      disabled: Number(subs.find((s) => s.status === 'disabled')?.n ?? 0),
      failedDeliveries7d: Number(failed.n),
    };
  }

  // ---------------------------------------------------------------- engine

  start() {
    if (this.timer) return;
    this.timer = setInterval(() => void this.tick(), TICK_MS);
  }

  onApplicationShutdown() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /** One pass: fan out new events, send due deliveries, prune old ones. Exported for tests. */
  async tick() {
    if (this.busy) return;
    this.busy = true;
    try {
      await this.fanOut();
      await this.sendDue();
      if (Date.now() - this.lastCleanup > 3600_000) {
        this.lastCleanup = Date.now();
        await this.db
          .deleteFrom('webhook_deliveries')
          .where('status', 'in', ['delivered', 'failed'])
          .where('created_at', '<', new Date(Date.now() - RETENTION_DAYS * 86400_000))
          .execute();
      }
    } catch (e) {
      this.logger.error(e);
    } finally {
      this.busy = false;
    }
  }

  private async insertDelivery(id: string, subscriptionId: string, topic: string, eventId: number | null, payload: string, executor = this.db) {
    const now = new Date();
    await executor
      .insertInto('webhook_deliveries')
      .values({
        id,
        subscription_id: subscriptionId,
        topic,
        event_id: eventId,
        payload,
        status: 'pending',
        attempts: 0,
        next_attempt_at: now,
        claimed_by: null,
        claimed_until: null,
        response_status: null,
        response_body: null,
        error: null,
        duration_ms: null,
        created_at: now,
        delivered_at: null,
      })
      .execute();
  }

  /** Turn change-feed events into deliveries. The cursor row lock makes concurrent workers take turns. */
  async fanOut() {
    for (let round = 0; round < 10; round++) {
      const more = await this.db.transaction().execute(async (trx) => {
        const cur = await trx.selectFrom('system_cursors').select('value').where('name', '=', 'webhooks').forUpdate().executeTakeFirst();
        if (!cur) {
          await sql`INSERT IGNORE INTO system_cursors (name, value) SELECT 'webhooks', COALESCE(MAX(id), 0) FROM change_events`.execute(trx);
          return false;
        }
        const events = await this.feed.after(Number(cur.value), 500);
        if (!events.length) return false;
        const subs = (await trx.selectFrom('webhook_subscriptions').selectAll().where('status', '=', 'active').execute()).map((s) => ({
          ...s,
          topicList: parseJson<string[]>(s.topics, []),
        }));
        const built = new Map<string, string>();
        for (const e of events) {
          const targets = subs.filter((s) => s.topicList.includes(e.topic) && e.createdAt >= s.created_at);
          if (!targets.length) continue;
          const key = `${e.topic}:${e.objectId}:${e.id}`;
          let body = built.get(key);
          if (body === undefined) {
            body = JSON.stringify({ id: `evt_${e.id}`, topic: e.topic, createdAt: e.createdAt.toISOString(), data: await this.payload(e) });
            built.set(key, body);
          }
          for (const s of targets) await this.insertDelivery(newId(), s.id, e.topic, e.id, body, trx);
        }
        await trx.updateTable('system_cursors').set({ value: events[events.length - 1]!.id }).where('name', '=', 'webhooks').execute();
        return events.length === 500;
      });
      if (!more) return;
    }
  }

  /** Current state of the changed object (webhooks carry data, not just ids). */
  private async payload(e: ChangeEvent): Promise<unknown> {
    try {
      switch (e.topic) {
        case TOPICS.productPublished:
        case TOPICS.productArchived:
        case TOPICS.productRestored: {
          const p = await this.db
            .selectFrom('products')
            .select(['id', 'code', 'status', 'published_version'])
            .where('id', '=', e.objectId)
            .executeTakeFirst();
          if (!p) return { id: e.objectId, deleted: true };
          const snapshot = p.published_version ? await this.products.version(p.id).catch(() => null) : null;
          return { id: p.id, code: p.code, status: p.status, publishedVersion: p.published_version, product: snapshot };
        }
        case TOPICS.inventoryChanged: {
          const item = await this.db
            .selectFrom('inventory_items')
            .innerJoin('variants', 'variants.id', 'inventory_items.variant_id')
            .select('variants.sku')
            .where('inventory_items.id', '=', e.objectId)
            .executeTakeFirst();
          return item ? await this.inventory.bySku(item.sku) : { inventoryItemId: e.objectId, deleted: true };
        }
        case TOPICS.priceChanged: {
          const v = await this.db.selectFrom('variants').select(['id', 'sku', 'product_id']).where('id', '=', e.objectId).executeTakeFirst();
          if (!v) return { variantId: e.objectId, deleted: true };
          return { variantId: v.id, sku: v.sku, productId: v.product_id, prices: await this.prices.getForVariant(v.id) };
        }
        case TOPICS.orderCreated:
        case TOPICS.orderUpdated: {
          const { movements: _movements, ...order } = await this.orders.get(e.objectId);
          return order;
        }
        case TOPICS.customerCreated:
        case TOPICS.customerUpdated:
          return await this.customers.get(e.objectId);
        default:
          return { objectType: e.objectType, id: e.objectId };
      }
    } catch (err) {
      return { objectType: e.objectType, id: e.objectId, error: (err as Error).message };
    }
  }

  /** Claim due deliveries of active subscriptions and send them. */
  async sendDue() {
    const until = new Date(Date.now() + TIMEOUT_MS * 3);
    await sql`UPDATE webhook_deliveries d
      JOIN webhook_subscriptions s ON s.id = d.subscription_id AND s.status = 'active'
      SET d.claimed_by = ${this.worker}, d.claimed_until = ${until}
      WHERE d.status = 'pending' AND d.next_attempt_at <= ${new Date()}
        AND (d.claimed_until IS NULL OR d.claimed_until < ${new Date()})`.execute(this.db);
    const claimed = await this.db
      .selectFrom('webhook_deliveries')
      .selectAll()
      .where('claimed_by', '=', this.worker)
      .where('status', '=', 'pending')
      .orderBy('next_attempt_at')
      .limit(BATCH * 5)
      .execute();
    if (!claimed.length) return 0;
    const subs = new Map<string, WebhookSubscriptionsTable>();
    for (const s of await this.db.selectFrom('webhook_subscriptions').selectAll().where('id', 'in', [...new Set(claimed.map((c) => c.subscription_id))]).execute()) {
      subs.set(s.id, s);
    }
    for (let i = 0; i < claimed.length; i += BATCH) {
      await Promise.all(claimed.slice(i, i + BATCH).map((d) => this.attempt(d, subs.get(d.subscription_id)!, false)));
    }
    // Anything claimed but not reached goes back to the pool.
    await this.db
      .updateTable('webhook_deliveries')
      .set({ claimed_by: null, claimed_until: null })
      .where('claimed_by', '=', this.worker)
      .execute();
    return claimed.length;
  }

  private async attempt(d: WebhookDeliveriesTable, s: WebhookSubscriptionsTable, manual: boolean) {
    const timestamp = Math.floor(Date.now() / 1000);
    let secret: string;
    try {
      secret = this.box.decrypt(s.secret);
    } catch {
      secret = '';
    }
    const started = Date.now();
    let status: number | null = null;
    let body: string | null = null;
    let error: string | null = null;
    if (!secret) {
      error = 'The signing secret cannot be read (SECRET_KEY changed?); rotate the secret';
    } else {
      try {
        const res = await fetch(s.url, {
          method: 'POST',
          redirect: 'manual',
          signal: AbortSignal.timeout(TIMEOUT_MS),
          headers: {
            'content-type': 'application/json',
            'user-agent': 'CatalogHound-Webhooks/1',
            'x-cataloghound-topic': d.topic,
            'x-cataloghound-delivery': d.id,
            'x-cataloghound-timestamp': String(timestamp),
            'x-cataloghound-signature': `t=${timestamp},v1=${sign(secret, timestamp, d.payload)}`,
          },
          body: d.payload,
        });
        status = res.status;
        body = (await res.text().catch(() => '')).slice(0, 1024) || null;
        if (status < 200 || status >= 300) error = status >= 300 && status < 400 ? `Redirect (HTTP ${status}) not followed` : `HTTP ${status}`;
      } catch (e) {
        const err = e as Error & { cause?: { code?: string } };
        error = err.name === 'TimeoutError' ? `No response within ${TIMEOUT_MS / 1000}s` : (err.cause?.code ?? err.message);
      }
    }
    const ok = !error;
    const attempts = d.attempts + 1;
    const final = ok || manual || attempts >= MAX_ATTEMPTS;
    const now = new Date();
    await this.db
      .updateTable('webhook_deliveries')
      .set({
        status: ok ? 'delivered' : final ? 'failed' : 'pending',
        attempts,
        next_attempt_at: final ? now : new Date(now.getTime() + RETRY_SCHEDULE[attempts - 1]! * 1000),
        claimed_by: null,
        claimed_until: null,
        response_status: status,
        response_body: body,
        error: error?.slice(0, 1024) ?? null,
        duration_ms: Date.now() - started,
        delivered_at: ok ? now : null,
      })
      .where('id', '=', d.id)
      .execute();
    if (manual) {
      await this.db.updateTable('webhook_subscriptions').set({ last_delivery_at: now, last_delivery_ok: ok ? 1 : 0 }).where('id', '=', s.id).execute();
      return;
    }
    if (ok) {
      await this.db
        .updateTable('webhook_subscriptions')
        .set({ last_delivery_at: now, last_delivery_ok: 1, consecutive_failures: 0 })
        .where('id', '=', s.id)
        .execute();
    } else if (final) {
      await sql`UPDATE webhook_subscriptions SET
          last_delivery_at = ${now}, last_delivery_ok = 0, consecutive_failures = consecutive_failures + 1,
          status = IF(consecutive_failures >= ${DISABLE_AFTER_FAILURES}, 'disabled', status),
          disabled_reason = IF(status = 'disabled' AND disabled_reason IS NULL,
            ${`Disabled after ${DISABLE_AFTER_FAILURES} deliveries in a row failed`}, disabled_reason)
        WHERE id = ${s.id}`.execute(this.db);
    } else {
      await this.db.updateTable('webhook_subscriptions').set({ last_delivery_at: now, last_delivery_ok: 0 }).where('id', '=', s.id).execute();
    }
  }
}
