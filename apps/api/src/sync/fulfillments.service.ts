import { Inject, Injectable } from '@nestjs/common';
import { SYSTEM_ACTOR, type Actor } from '../auth/actor.js';
import { AuditService } from '../audit/audit.service.js';
import { AdapterRegistry } from '../channels/adapters.js';
import { ShopifyError } from '../channels/shopify.js';
import { WooError } from '../channels/woocommerce.js';
import { ConnectorError } from '../channels/remote-connector.js';
import { ApiError, invalid, notFound } from '../common/errors.js';
import { newId } from '../common/ids.js';
import { parseJson } from '../common/json.js';
import { DATABASE, type Database } from '../db/database.js';
import { JobsService } from '../jobs/jobs.service.js';
import { JobDeferred, PermanentJobError, type JobContext, type JobHandler } from '../jobs/jobs.types.js';
import { fulfillmentView, OrdersService } from '../orders/orders.service.js';
import { SHIPPABLE } from '../orders/review.js';
import { MANUAL_PLATFORM, ManualOrdersService } from '../orders/manual-orders.js';
import { SyncBase } from './sync-base.js';
import { SYNC_JOB } from './sync-jobs.js';

export interface FulfillmentInput {
  /** Order line ids and quantities; omitted = everything still to ship. */
  lines?: Array<{ lineItemId: string; quantity: number }>;
  trackingCompany?: string | null;
  trackingNumber?: string | null;
  trackingUrl?: string | null;
  notifyCustomer?: boolean;
}

const MAX_ATTEMPTS = 5;

/** The readable message of an API error (HttpException.message is generic). */
function why(e: unknown): string {
  if (e instanceof ApiError) return (e.getResponse() as { error: { message: string } }).error.message;
  return e instanceof Error ? e.message : String(e);
}

/**
 * Status write-back: a shipment recorded here is sent to the channel the
 * order came from (Shopify fulfillment with tracking; WooCommerce: order
 * completed + tracking note). The library books the stock effect only when the
 * channel confirms it, by re-reading the order afterwards.
 */
/**
 * Library shipments not yet reflected in the order lines: `pending` (not sent
 * yet) and `sent` (accepted by the store, order not read back yet). The read-back
 * replaces `sent` with the store's status in the same transaction that updates
 * the fulfilled quantities, so units are never free to ship twice in between.
 */
const IN_FLIGHT = ['pending', 'sent'];

@Injectable()
export class FulfillmentsService {
  constructor(
    @Inject(DATABASE) private readonly db: Database,
    private readonly base: SyncBase,
    private readonly orders: OrdersService,
    private readonly jobs: JobsService,
    private readonly audit: AuditService,
    private readonly registry: AdapterRegistry,
    private readonly manual: ManualOrdersService,
  ) {}

  /** Quantity per line still to ship: current - fulfilled - shipments already on their way to the channel. */
  private async remaining(orderId: string) {
    const lines = await this.db.selectFrom('order_line_items').selectAll().where('order_id', '=', orderId).execute();
    const pending = await this.db
      .selectFrom('order_fulfillments')
      .select('line_items')
      .where('order_id', '=', orderId)
      .where('origin', '=', 'library')
      .where('status', 'in', IN_FLIGHT)
      .execute();
    const inFlight = new Map<string, number>();
    for (const p of pending) {
      for (const l of parseJson<Array<{ lineItemId: string; quantity: number }>>(p.line_items, [])) {
        inFlight.set(l.lineItemId, (inFlight.get(l.lineItemId) ?? 0) + l.quantity);
      }
    }
    return lines.map((l) => ({
      line: l,
      remaining: Math.max(0, l.current_quantity - l.fulfilled_quantity - (inFlight.get(l.id) ?? 0)),
    }));
  }

  /**
   * @param opts.checkedByCaller set by background jobs (tracking imports): job
   * actors carry no permissions, the caller checked them when the job was created.
   */
  /**
   * Validate a shipment without recording it - exactly the checks create()
   * makes, so a dry run (e.g. checking a tracking file) reports what the
   * real run will do. Returns the lines that would ship.
   */
  async check(orderId: string, input: FulfillmentInput) {
    return (await this.prepare(null, orderId, input, { checkedByCaller: true })).lines;
  }

  private async prepare(actor: Actor | null, orderId: string, input: FulfillmentInput, opts: { checkedByCaller?: boolean }) {
    const order = await this.db.selectFrom('orders').selectAll().where('id', '=', orderId).executeTakeFirst();
    if (!order) throw notFound('Order');
    if (order.cancelled_at) throw invalid('The order is cancelled');
    if (!SHIPPABLE.includes(order.review_status)) {
      throw invalid(
        order.review_status === 'rejected'
          ? 'The order was rejected in review; approve it before shipping'
          : 'The order is waiting for review; approve it before shipping',
        { reviewStatus: order.review_status },
      );
    }
    const conn = await this.db.selectFrom('channel_connections').selectAll().where('id', '=', order.connection_id).executeTakeFirstOrThrow();
    if (!opts.checkedByCaller && (!actor || !(await this.base.connections.canSee(actor, conn.id)))) throw notFound('Order');
    if (conn.archived_at || conn.status !== 'active') throw invalid('The store connection is not active');
    const manual = conn.platform === MANUAL_PLATFORM;
    if (!manual && !this.registry.profile(conn).capabilities.includes('fulfillment.push')) {
      throw invalid('This store does not accept fulfillments from CatalogHound');
    }
    const rem = await this.remaining(orderId);
    let lines: Array<{ lineItemId: string; quantity: number }>;
    if (input.lines?.length) {
      const seen = new Set<string>();
      lines = [];
      for (const l of input.lines) {
        const r = rem.find((x) => x.line.id === l.lineItemId);
        if (!r) throw invalid(`Line ${l.lineItemId} is not on this order`);
        if (seen.has(l.lineItemId)) throw invalid(`Line ${l.lineItemId} is listed twice`);
        seen.add(l.lineItemId);
        if (!Number.isInteger(l.quantity) || l.quantity < 1) throw invalid('Quantities must be positive whole numbers');
        if (l.quantity > r.remaining) {
          throw invalid(`${r.line.sku ?? r.line.title}: only ${r.remaining} left to fulfill`);
        }
        lines.push(l);
      }
    } else {
      lines = rem.filter((r) => r.remaining > 0).map((r) => ({ lineItemId: r.line.id, quantity: r.remaining }));
    }
    if (!lines.length) throw invalid('Nothing left to fulfill on this order');
    return { order, conn, manual, lines };
  }

  async create(actor: Actor, orderId: string, input: FulfillmentInput, opts: { checkedByCaller?: boolean } = {}) {
    const { conn, manual, lines } = await this.prepare(actor, orderId, input, opts);

    const clean = (v: string | null | undefined, max: number) => (v ?? '').trim().slice(0, max) || null;
    const trackingUrl = clean(input.trackingUrl, 1024);
    if (trackingUrl && !/^https?:\/\//i.test(trackingUrl)) throw invalid('The tracking URL must start with http:// or https://');
    if (manual) {
      // No store to send it to: recorded as shipped at once, stock booked now.
      const fid = await this.manual.fulfillLocal(actor, orderId, lines, {
        company: clean(input.trackingCompany, 128),
        number: clean(input.trackingNumber, 128),
        url: trackingUrl,
        notify: !!input.notifyCustomer,
      });
      await this.audit.record(actor, {
        action: 'order.fulfillment_recorded',
        entityType: 'order',
        entityId: orderId,
        changes: { fulfillmentId: fid, lines, trackingNumber: clean(input.trackingNumber, 128) },
      });
      return fulfillmentView(await this.db.selectFrom('order_fulfillments').selectAll().where('id', '=', fid).executeTakeFirstOrThrow());
    }
    const id = newId();
    const now = new Date();
    await this.db
      .insertInto('order_fulfillments')
      .values({
        id,
        order_id: orderId,
        external_id: null,
        origin: 'library',
        status: 'pending',
        line_items: JSON.stringify(lines),
        tracking_company: clean(input.trackingCompany, 128),
        tracking_number: clean(input.trackingNumber, 128),
        tracking_url: trackingUrl,
        notify_customer: input.notifyCustomer ? 1 : 0,
        job_id: null,
        error: null,
        created_by_name: actor.name,
        created_at: now,
        updated_at: now,
      })
      .execute();
    const job = await this.jobs.enqueue(actor, SYNC_JOB.fulfillOrder, { fulfillmentId: id }, { connectionId: conn.id });
    await this.db.updateTable('order_fulfillments').set({ job_id: job.id }).where('id', '=', id).execute();
    await this.audit.record(actor, {
      action: 'order.fulfillment_requested',
      entityType: 'order',
      entityId: orderId,
      changes: { fulfillmentId: id, lines, trackingNumber: clean(input.trackingNumber, 128) },
    });
    return fulfillmentView((await this.db.selectFrom('order_fulfillments').selectAll().where('id', '=', id).executeTakeFirstOrThrow()));
  }

  /**
   * Bring a failed shipment back to pending (v3.0): the same lines and
   * tracking are sent again. Allowed while its lines still fit what is left
   * to ship (the store may have shipped them meanwhile) and the order can
   * ship; otherwise the error says to record a new shipment instead.
   */
  private async revive(id: string, orderId?: string) {
    const f = await this.db.selectFrom('order_fulfillments').selectAll().where('id', '=', id).executeTakeFirst();
    if (!f || (orderId && f.order_id !== orderId)) throw notFound('Shipment');
    if (f.origin !== 'library') throw invalid('Only shipments sent from CatalogHound can be retried');
    if (f.status !== 'failed') throw invalid(`A ${f.status} shipment cannot be retried`);
    const lines = parseJson<Array<{ lineItemId: string; quantity: number }>>(f.line_items, []);
    try {
      await this.prepare(null, f.order_id, { lines }, { checkedByCaller: true });
    } catch (e) {
      const reason = why(e);
      throw invalid(`This shipment can no longer be sent as it was (${reason}); record a new shipment instead`, { reason });
    }
    const r = await this.db
      .updateTable('order_fulfillments')
      .set({ status: 'pending', error: null, updated_at: new Date() })
      .where('id', '=', id)
      .where('status', '=', 'failed')
      .executeTakeFirst();
    if (Number(r.numUpdatedRows) === 0) throw invalid('The shipment changed meanwhile; reload and try again');
    return f;
  }

  /** Retry a failed shipment from the order page: a new job sends it again. */
  async retry(actor: Actor, orderId: string, fulfillmentId: string) {
    const order = await this.db.selectFrom('orders').select(['connection_id']).where('id', '=', orderId).executeTakeFirst();
    if (!order || !(await this.base.connections.canSee(actor, order.connection_id))) throw notFound('Order');
    await this.revive(fulfillmentId, orderId);
    const job = await this.jobs.enqueue(actor, SYNC_JOB.fulfillOrder, { fulfillmentId }, { connectionId: order.connection_id });
    await this.db.updateTable('order_fulfillments').set({ job_id: job.id }).where('id', '=', fulfillmentId).execute();
    await this.audit.record(actor, { action: 'order.fulfillment_retried', entityType: 'order', entityId: orderId, changes: { fulfillmentId, jobId: job.id } });
    return fulfillmentView(await this.db.selectFrom('order_fulfillments').selectAll().where('id', '=', fulfillmentId).executeTakeFirstOrThrow());
  }

  handler(): JobHandler<{ fulfillmentId: string }> {
    return { type: SYNC_JOB.fulfillOrder, maxAttempts: MAX_ATTEMPTS, run: (ctx) => this.run(ctx) };
  }

  private async fail(id: string, message: string) {
    const now = new Date();
    await this.db
      .updateTable('order_fulfillments')
      .set({ status: 'failed', error: message.slice(0, 1024), updated_at: now })
      .where('id', '=', id)
      .where('status', '=', 'pending')
      .execute();
    // The store already accepted a sent shipment; only reading the order back failed.
    // The next order pull brings the quantities in.
    await this.db
      .updateTable('order_fulfillments')
      .set({ status: 'success', updated_at: now })
      .where('id', '=', id)
      .where('status', '=', 'sent')
      .execute();
  }

  private async run(ctx: JobContext<{ fulfillmentId: string }>) {
    const id = ctx.job.payload.fulfillmentId;
    try {
      return await this.base.run(ctx, async (run) => {
        const f = await this.db.selectFrom('order_fulfillments').selectAll().where('id', '=', id).executeTakeFirst();
        if (!f) throw new PermanentJobError('Fulfillment not found');
        // The shipment's own job retried from the jobs page revives it (v3.0).
        if (f.status === 'failed' && f.job_id === ctx.job.id) {
          try {
            await this.revive(id);
          } catch (e) {
            throw new PermanentJobError(why(e));
          }
          await ctx.log('info', 'Failed shipment revived: sending it again');
          f.status = 'pending';
        }
        if (!IN_FLIGHT.includes(f.status)) return { skipped: f.status };
        const orderExt = await this.db
          .selectFrom('channel_mappings')
          .select('external_id')
          .where('connection_id', '=', run.connection.id)
          .where('object_type', '=', 'order')
          .where('internal_id', '=', f.order_id)
          .executeTakeFirst();
        if (!orderExt) throw new PermanentJobError('The order is not linked to this store');
        const requested = parseJson<Array<{ lineItemId: string; quantity: number }>>(f.line_items, []);
        const lines = await this.db.selectFrom('order_line_items').selectAll().where('order_id', '=', f.order_id).execute();
        const toSend = requested.map((r) => {
          const line = lines.find((l) => l.id === r.lineItemId);
          if (!line) throw new PermanentJobError(`Order line ${r.lineItemId} no longer exists`);
          return { lineExternalId: line.external_id, quantity: r.quantity };
        });
        const complete = lines.every((l) => {
          const want = requested.find((r) => r.lineItemId === l.id)?.quantity ?? 0;
          return want >= Math.max(0, l.current_quantity - l.fulfilled_quantity);
        });
        const tracking =
          f.tracking_company || f.tracking_number || f.tracking_url
            ? { company: f.tracking_company, number: f.tracking_number, url: f.tracking_url }
            : null;
        let externalId = f.external_id;
        // A retry after the store accepted it (status sent) must not send it again.
        if (f.status === 'pending') {
          const result = await run.client.fulfillOrder(orderExt.external_id, {
            lines: toSend,
            tracking,
            notifyCustomer: f.notify_customer === 1,
            complete,
          });
          externalId = result.externalId;
          await this.db
            .updateTable('order_fulfillments')
            .set({ status: 'sent', external_id: externalId, error: null, updated_at: new Date() })
            .where('id', '=', id)
            .execute();
          await ctx.log('info', `Fulfillment sent to ${run.connection.name}${externalId ? ` (${externalId})` : ''}`);
        }
        // Read the order back: its fulfilled quantities drive the stock (ship) booking.
        const fresh = await run.client.fetchOrder(orderExt.external_id);
        if (fresh) {
          const r = await this.orders.importOrder(run.connection.id, fresh, {
            orderLocationId: run.settings.orderLocationId,
            actor: { ...SYSTEM_ACTOR, name: `sync: ${run.connection.name}` },
          });
          if (r.inventoryError) await ctx.log('warn', r.inventoryError);
        }
        // Stores that do not list fulfillments (WooCommerce) leave the row as sent.
        await this.db
          .updateTable('order_fulfillments')
          .set({ status: 'success', updated_at: new Date() })
          .where('id', '=', id)
          .where('status', '=', 'sent')
          .execute();
        return { fulfillmentId: id, externalId };
      });
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      const rejected = (e instanceof ShopifyError || e instanceof WooError || e instanceof ConnectorError) && (e.status === 422 || e.status === 409);
      if (e instanceof PermanentJobError || rejected) {
        await this.fail(id, message);
        throw e instanceof PermanentJobError ? e : new PermanentJobError(message);
      }
      if (ctx.job.attempt >= MAX_ATTEMPTS && !(e instanceof JobDeferred)) await this.fail(id, message);
      throw e;
    }
  }
}
