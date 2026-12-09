import { Inject, Injectable } from '@nestjs/common';
import type { Actor } from '../auth/actor.js';
import { AuditService, type Executor } from '../audit/audit.service.js';
import { invalid, notFound } from '../common/errors.js';
import { newId } from '../common/ids.js';
import { parseJson } from '../common/json.js';
import type { Page } from '../common/pagination.js';
import { DATABASE, type Database } from '../db/database.js';
import type { ReviewRulesTable } from '../db/schema.js';
import { ChangeFeed, TOPICS } from '../events/change-feed.js';
import { compareMoney, formatMoney, parseMoney } from '../pricing/money.js';

/**
 * Order review (v2.1): a local gate between "pulled from the channel" and
 * "shipped". It decides only whether an order may ship - stock is committed
 * on arrival as before, and the channel order is never changed. Refunds,
 * cancellations and address changes stay in the store's own admin.
 *
 * Rules are fixed types with parameters (no expression language). An order
 * is reviewed once, when it first arrives; with no enabled rules every order
 * is approved automatically, so turning the feature on never blocks anything
 * by surprise.
 */
export const REVIEW_STATUSES = ['auto_approved', 'held', 'approved', 'rejected', 'not_required'] as const;
export type ReviewStatus = (typeof REVIEW_STATUSES)[number];
/** Statuses that let an order ship. */
export const SHIPPABLE: readonly string[] = ['auto_approved', 'approved', 'not_required'];

export const RULE_TYPES = ['amount_over', 'risk_words', 'incomplete_address', 'duplicate_order', 'stock_problem', 'always_review'] as const;
export type RuleType = (typeof RULE_TYPES)[number];

export const ADDRESS_FIELDS = ['name', 'address1', 'city', 'zip', 'country', 'phone'] as const;
export const WORD_FIELDS = ['name', 'address', 'note', 'email'] as const;

export interface RuleParams {
  amount_over: { amount: string; currency: string };
  risk_words: { words: string[]; fields: Array<(typeof WORD_FIELDS)[number]> };
  incomplete_address: { require: Array<(typeof ADDRESS_FIELDS)[number]>; allowNoAddress: boolean };
  duplicate_order: { withinHours: number };
  stock_problem: { unmatchedLines: boolean; stockErrors: boolean; oversold: boolean };
  always_review: { connectionIds: string[]; customerIds: string[]; customerTags: string[] };
}

export interface ReviewReason {
  ruleId: string;
  type: RuleType;
  message: string;
}

const strArray = (v: unknown, max = 200) =>
  Array.isArray(v) ? [...new Set(v.map((x) => String(x).trim()).filter(Boolean))].slice(0, max) : null;

/** Validate and complete the parameters of a rule type; returns an error message or the params. */
export function normaliseParams(type: string, raw: unknown): Record<string, unknown> | string {
  const p = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  switch (type as RuleType) {
    case 'amount_over': {
      const amount = parseMoney(p.amount);
      const currency = String(p.currency ?? '').toUpperCase();
      if (amount === null) return 'amount must be a decimal amount';
      if (!/^[A-Z]{3}$/.test(currency)) return 'currency must be a 3-letter ISO code';
      return { amount, currency };
    }
    case 'risk_words': {
      const words = strArray(p.words);
      if (!words?.length) return 'give at least one word';
      if (words.some((w) => w.length > 100)) return 'words are at most 100 characters';
      const fields = strArray(p.fields) ?? [...WORD_FIELDS];
      const bad = fields.filter((f) => !(WORD_FIELDS as readonly string[]).includes(f));
      if (bad.length) return `unknown fields: ${bad.join(', ')} (allowed: ${WORD_FIELDS.join(', ')})`;
      if (!fields.length) return 'choose at least one field';
      return { words, fields };
    }
    case 'incomplete_address': {
      const req = strArray(p.require) ?? ['name', 'address1', 'city', 'country'];
      const bad = req.filter((f) => !(ADDRESS_FIELDS as readonly string[]).includes(f));
      if (bad.length) return `unknown address fields: ${bad.join(', ')} (allowed: ${ADDRESS_FIELDS.join(', ')})`;
      return { require: req, allowNoAddress: p.allowNoAddress === true };
    }
    case 'duplicate_order': {
      const h = Number(p.withinHours ?? 24);
      if (!Number.isInteger(h) || h < 1 || h > 24 * 30) return 'withinHours must be a whole number from 1 to 720';
      return { withinHours: h };
    }
    case 'stock_problem':
      return {
        unmatchedLines: p.unmatchedLines !== false,
        stockErrors: p.stockErrors !== false,
        oversold: p.oversold !== false,
      };
    case 'always_review': {
      const out = {
        connectionIds: strArray(p.connectionIds) ?? [],
        customerIds: strArray(p.customerIds) ?? [],
        customerTags: strArray(p.customerTags) ?? [],
      };
      if (!out.connectionIds.length && !out.customerIds.length && !out.customerTags.length) {
        return 'choose at least one store, customer or customer tag';
      }
      return out;
    }
    default:
      return `unknown rule type "${type}" (allowed: ${RULE_TYPES.join(', ')})`;
  }
}

/** What the rules look at, gathered once per order. */
export interface ReviewSubject {
  id: string;
  connectionId: string;
  customerId: string | null;
  customerTags: string[];
  currency: string;
  totalPrice: string;
  customerName: string | null;
  email: string | null;
  note: string | null;
  shippingAddress: Record<string, string | null> | null;
  hasUnmatchedLines: boolean;
  inventoryError: string | null;
  /** SKUs whose stock at the order's location went below zero. */
  oversoldSkus: string[];
  /** Earlier orders of the same buyer with the same items, within each duplicate rule's window. */
  duplicateOf: (withinHours: number) => Promise<string | null>;
}

function addressText(a: Record<string, string | null> | null) {
  if (!a) return '';
  return ['address1', 'address2', 'city', 'province', 'zip', 'countryCodeV2', 'countryCode', 'company'].map((k) => a[k] ?? '').join(' ');
}

const ADDRESS_KEYS: Record<string, string[]> = {
  name: ['name', 'firstName', 'lastName'],
  address1: ['address1'],
  city: ['city'],
  zip: ['zip'],
  country: ['countryCodeV2', 'countryCode', 'country'],
  phone: ['phone'],
};

/** Evaluate one rule; returns the reason when the order must be held. */
export async function evaluateRule(rule: { id: string; type: RuleType; params: any }, o: ReviewSubject): Promise<string | null> {
  const p = rule.params;
  switch (rule.type) {
    case 'amount_over': {
      if (o.currency !== p.currency) return null;
      const total = formatMoney(parseMoney(o.totalPrice) ?? '0')!;
      return compareMoney(total, p.amount) > 0 ? `Order total ${total} ${o.currency} is above ${formatMoney(p.amount)}` : null;
    }
    case 'risk_words': {
      const texts: Record<string, string> = {
        name: [o.customerName, o.shippingAddress?.name].filter(Boolean).join(' '),
        address: addressText(o.shippingAddress),
        note: o.note ?? '',
        email: o.email ?? '',
      };
      for (const f of p.fields as string[]) {
        const hay = (texts[f] ?? '').toLowerCase();
        const word = (p.words as string[]).find((w) => hay.includes(w.toLowerCase()));
        if (word) return `Risk word "${word}" in ${f}`;
      }
      return null;
    }
    case 'incomplete_address': {
      if (!o.shippingAddress) return p.allowNoAddress ? null : 'No shipping address';
      const missing = (p.require as string[]).filter((f) => !(ADDRESS_KEYS[f] ?? [f]).some((k) => String(o.shippingAddress![k] ?? '').trim()));
      return missing.length ? `Shipping address is missing ${missing.join(', ')}` : null;
    }
    case 'duplicate_order': {
      const other = await o.duplicateOf(p.withinHours);
      return other ? `Same buyer ordered the same items in ${other} within ${p.withinHours} h` : null;
    }
    case 'stock_problem': {
      if (p.unmatchedLines && o.hasUnmatchedLines) return 'Lines with SKUs unknown to the library';
      if (p.stockErrors && o.inventoryError) return `Stock could not be booked: ${o.inventoryError}`;
      if (p.oversold && o.oversoldSkus.length) return `Oversold: ${o.oversoldSkus.join(', ')}`;
      return null;
    }
    case 'always_review': {
      if ((p.connectionIds as string[]).includes(o.connectionId)) return 'Orders from this store are always reviewed';
      if (o.customerId && (p.customerIds as string[]).includes(o.customerId)) return 'This customer is always reviewed';
      const tag = (p.customerTags as string[]).find((t) => o.customerTags.some((ct) => ct.toLowerCase() === t.toLowerCase()));
      return tag ? `Customer tagged "${tag}" is always reviewed` : null;
    }
  }
}

function ruleView(r: ReviewRulesTable) {
  return {
    id: r.id,
    type: r.type,
    name: r.name,
    enabled: r.enabled === 1,
    params: parseJson<Record<string, unknown>>(r.params, {}),
    position: r.position,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}

@Injectable()
export class ReviewService {
  constructor(
    @Inject(DATABASE) private readonly db: Database,
    private readonly audit: AuditService,
    private readonly feed: ChangeFeed,
  ) {}

  // ---------------------------------------------------------------- rules

  async listRules() {
    const rows = await this.db.selectFrom('review_rules').selectAll().orderBy('position').orderBy('created_at').execute();
    return rows.map(ruleView);
  }

  private async rule(id: string) {
    const r = await this.db.selectFrom('review_rules').selectAll().where('id', '=', id).executeTakeFirst();
    if (!r) throw notFound('Review rule');
    return r;
  }

  async createRule(actor: Actor, dto: { type: string; name?: string; enabled?: boolean; params?: unknown }) {
    const params = normaliseParams(dto.type, dto.params);
    if (typeof params === 'string') throw invalid(`Invalid ${dto.type} rule: ${params}`);
    const last = await this.db.selectFrom('review_rules').select((eb) => eb.fn.max('position').as('m')).executeTakeFirst();
    const now = new Date();
    const id = newId();
    await this.db
      .insertInto('review_rules')
      .values({
        id,
        type: dto.type,
        name: (dto.name ?? '').trim().slice(0, 120) || dto.type,
        enabled: dto.enabled === false ? 0 : 1,
        params: JSON.stringify(params),
        position: Number(last?.m ?? 0) + 1,
        created_at: now,
        updated_at: now,
      })
      .execute();
    await this.audit.record(actor, { action: 'review_rule.created', entityType: 'review_rule', entityId: id, changes: { type: dto.type, params } });
    return ruleView(await this.rule(id));
  }

  async updateRule(actor: Actor, id: string, dto: { name?: string; enabled?: boolean; params?: unknown; position?: number }) {
    const r = await this.rule(id);
    const patch: Record<string, unknown> = { updated_at: new Date() };
    if (dto.name !== undefined) patch.name = dto.name.trim().slice(0, 120) || r.type;
    if (dto.enabled !== undefined) patch.enabled = dto.enabled ? 1 : 0;
    if (dto.position !== undefined) patch.position = dto.position;
    if (dto.params !== undefined) {
      const params = normaliseParams(r.type, dto.params);
      if (typeof params === 'string') throw invalid(`Invalid ${r.type} rule: ${params}`);
      patch.params = JSON.stringify(params);
    }
    await this.db.updateTable('review_rules').set(patch).where('id', '=', id).execute();
    const after = await this.rule(id);
    await this.audit.record(actor, { action: 'review_rule.updated', entityType: 'review_rule', entityId: id, changes: { before: ruleView(r), after: ruleView(after) } });
    return ruleView(after);
  }

  async deleteRule(actor: Actor, id: string) {
    const r = await this.rule(id);
    await this.db.deleteFrom('review_rules').where('id', '=', id).execute();
    await this.audit.record(actor, { action: 'review_rule.deleted', entityType: 'review_rule', entityId: id, changes: ruleView(r) });
  }

  // --------------------------------------------------------------- review

  async event(executor: Executor, orderId: string, kind: string, message: string, actorName: string | null, data?: unknown) {
    await executor
      .insertInto('order_events')
      .values({
        order_id: orderId,
        kind,
        message: message.slice(0, 1024),
        data: data === undefined ? null : JSON.stringify(data),
        actor_name: actorName,
        created_at: new Date(),
      })
      .execute();
  }

  private async subject(trx: Executor, orderId: string): Promise<ReviewSubject> {
    const o = await trx.selectFrom('orders').selectAll().where('id', '=', orderId).executeTakeFirstOrThrow();
    const lines = await trx.selectFrom('order_line_items').select(['sku', 'variant_id', 'current_quantity']).where('order_id', '=', orderId).execute();
    const customer = o.customer_id ? await trx.selectFrom('customers').select('tags').where('id', '=', o.customer_id).executeTakeFirst() : undefined;
    let oversoldSkus: string[] = [];
    const variantIds = lines.map((l) => l.variant_id).filter((v): v is string => !!v);
    if (o.location_id && variantIds.length) {
      const rows = await trx
        .selectFrom('inventory_levels as il')
        .innerJoin('inventory_items as ii', 'ii.id', 'il.inventory_item_id')
        .innerJoin('variants as v', 'v.id', 'ii.variant_id')
        .select('v.sku')
        .where('ii.variant_id', 'in', variantIds)
        .where('il.location_id', '=', o.location_id)
        .where('ii.tracked', '=', 1)
        .where('il.available', '<', 0)
        .execute();
      oversoldSkus = rows.map((r) => r.sku);
    }
    const signature = lines
      .filter((l) => l.current_quantity > 0)
      .map((l) => `${l.sku ?? ''}x${l.current_quantity}`)
      .sort()
      .join('|');
    const duplicateOf = async (withinHours: number) => {
      if (!o.customer_id && !o.email) return null;
      const from = new Date(o.placed_at.getTime() - withinHours * 3600_000);
      const candidates = await trx
        .selectFrom('orders')
        .select(['id', 'name'])
        .where('id', '<>', o.id)
        .where('cancelled_at', 'is', null)
        .where('placed_at', '>=', from)
        .where('placed_at', '<=', o.placed_at)
        .where((eb) => (o.customer_id ? eb('customer_id', '=', o.customer_id) : eb('email', '=', o.email)))
        .limit(20)
        .execute();
      for (const c of candidates) {
        const cl = await trx.selectFrom('order_line_items').select(['sku', 'current_quantity']).where('order_id', '=', c.id).execute();
        const sig = cl
          .filter((l) => l.current_quantity > 0)
          .map((l) => `${l.sku ?? ''}x${l.current_quantity}`)
          .sort()
          .join('|');
        if (sig && sig === signature) return c.name;
      }
      return null;
    };
    return {
      id: o.id,
      connectionId: o.connection_id,
      customerId: o.customer_id,
      customerTags: parseJson<string[]>(customer?.tags, []),
      currency: o.currency,
      totalPrice: String(o.total_price),
      customerName: o.customer_name,
      email: o.email,
      note: o.note,
      shippingAddress: parseJson(o.shipping_address, null),
      hasUnmatchedLines: o.has_unmatched_lines === 1,
      inventoryError: o.inventory_error,
      oversoldSkus,
      duplicateOf,
    };
  }

  /**
   * Review a newly arrived order inside its import transaction. Orders that
   * arrive already shipped or cancelled need no review.
   */
  async reviewNewOrder(trx: Executor, orderId: string, arrival: { cancelled: boolean; fulfillmentStatus: string }) {
    if (arrival.cancelled || arrival.fulfillmentStatus === 'fulfilled') {
      await this.setStatus(trx, orderId, 'not_required', null, null);
      return 'not_required' as const;
    }
    const rules = (await trx.selectFrom('review_rules').selectAll().where('enabled', '=', 1).orderBy('position').execute()).map((r) => ({
      id: r.id,
      type: r.type as RuleType,
      name: r.name,
      params: parseJson<any>(r.params, {}),
    }));
    const subject = await this.subject(trx, orderId);
    const reasons: ReviewReason[] = [];
    for (const r of rules) {
      const why = await evaluateRule(r, subject);
      if (why) reasons.push({ ruleId: r.id, type: r.type, message: `${r.name}: ${why}` });
    }
    const status: ReviewStatus = reasons.length ? 'held' : 'auto_approved';
    await this.setStatus(trx, orderId, status, reasons.length ? reasons : null, 'review');
    await this.event(
      trx,
      orderId,
      status === 'held' ? 'review.held' : 'review.auto_approved',
      status === 'held' ? `Held for review: ${reasons.map((x) => x.message).join('; ')}` : `Approved automatically (${rules.length} rules checked)`,
      'review',
      reasons.length ? reasons : undefined,
    );
    return status;
  }

  private async setStatus(executor: Executor, orderId: string, status: ReviewStatus, reasons: ReviewReason[] | null, by: string | null) {
    await executor
      .updateTable('orders')
      .set({
        review_status: status,
        ...(reasons !== undefined && { review_reasons: reasons ? JSON.stringify(reasons) : null }),
        reviewed_at: by ? new Date() : null,
        reviewed_by_name: by,
      })
      .where('id', '=', orderId)
      .execute();
  }

  /** Held orders, optionally by rule type, with their reasons. */
  async queue(q: { page: number; pageSize: number; type?: string; status?: string }): Promise<Page<unknown>> {
    let query = this.db
      .selectFrom('orders')
      .innerJoin('channel_connections as c', 'c.id', 'orders.connection_id')
      .where('orders.review_status', '=', q.status ?? 'held');
    if (q.type) query = query.where('orders.review_reasons', 'like', `%"type":"${q.type.replace(/[^a-z_]/g, '')}"%`);
    const [rows, count] = await Promise.all([
      query
        .select([
          'orders.id',
          'orders.name',
          'orders.placed_at',
          'orders.total_price',
          'orders.currency',
          'orders.customer_name',
          'orders.email',
          'orders.review_status',
          'orders.review_reasons',
          'orders.reviewed_at',
          'orders.reviewed_by_name',
          'orders.cancelled_at',
          'c.id as connection_id',
          'c.name as connection_name',
        ])
        .orderBy('orders.placed_at')
        .limit(q.pageSize)
        .offset((q.page - 1) * q.pageSize)
        .execute(),
      query.select((eb) => eb.fn.countAll<number>().as('n')).executeTakeFirstOrThrow(),
    ]);
    return {
      data: rows.map((r) => ({
        id: r.id,
        name: r.name,
        placedAt: r.placed_at,
        totalPrice: formatMoney(r.total_price)!,
        currency: r.currency,
        customerName: r.customer_name,
        email: r.email,
        connection: { id: r.connection_id, name: r.connection_name },
        reviewStatus: r.review_status,
        reviewReasons: parseJson<ReviewReason[]>(r.review_reasons, []),
        reviewedAt: r.reviewed_at,
        reviewedBy: r.reviewed_by_name,
        cancelledAt: r.cancelled_at,
      })),
      page: q.page,
      pageSize: q.pageSize,
      total: Number(count.n),
    };
  }

  /** Held orders counted per rule type (the queue's grouping). */
  async summary() {
    const rows = await this.db.selectFrom('orders').select('review_reasons').where('review_status', '=', 'held').execute();
    const byType: Record<string, number> = {};
    for (const r of rows) {
      for (const t of new Set(parseJson<ReviewReason[]>(r.review_reasons, []).map((x) => x.type))) byType[t] = (byType[t] ?? 0) + 1;
    }
    return { held: rows.length, byType };
  }

  /**
   * Approve (release to shipping) or reject held orders. Rejecting does not
   * touch the channel: the merchant cancels there, and the cancellation, when
   * pulled, releases the stock. A rejected order can still be approved later.
   */
  async decide(actor: Actor, orderIds: string[], decision: 'approve' | 'reject', note?: string) {
    const ids = [...new Set(orderIds)];
    if (!ids.length) throw invalid('Choose at least one order');
    if (decision === 'reject' && !note?.trim()) throw invalid('Give a reason for rejecting');
    const rows = await this.db.selectFrom('orders').select(['id', 'name', 'review_status']).where('id', 'in', ids).execute();
    const missing = ids.filter((id) => !rows.some((r) => r.id === id));
    if (missing.length) throw notFound(`Orders ${missing.join(', ')}`);
    const allowed = decision === 'approve' ? ['held', 'rejected'] : ['held'];
    const wrong = rows.filter((r) => !allowed.includes(r.review_status));
    if (wrong.length) {
      throw invalid(`Only ${allowed.join(' or ')} orders can be ${decision === 'approve' ? 'approved' : 'rejected'}`, {
        orders: wrong.map((w) => ({ id: w.id, name: w.name, reviewStatus: w.review_status })),
      });
    }
    const status: ReviewStatus = decision === 'approve' ? 'approved' : 'rejected';
    const text = note?.trim().slice(0, 900) ?? '';
    await this.db.transaction().execute(async (trx) => {
      for (const r of rows) {
        await trx
          .updateTable('orders')
          .set({ review_status: status, reviewed_at: new Date(), reviewed_by_name: actor.name, updated_at: new Date() })
          .where('id', '=', r.id)
          .execute();
        await this.event(
          trx,
          r.id,
          `review.${status}`,
          decision === 'approve' ? `Released for shipping${text ? `: ${text}` : ''}` : `Rejected: ${text}. Cancel the order in the store; its stock is released when the cancellation is pulled.`,
          actor.name,
        );
        await this.audit.record(actor, { action: `order.review_${status}`, entityType: 'order', entityId: r.id, changes: { from: r.review_status, note: text || undefined } }, trx);
      }
      await this.feed.emit(trx, TOPICS.orderUpdated, 'order', rows.map((r) => r.id));
    });
    return { updated: rows.length, reviewStatus: status };
  }

  async timeline(orderId: string) {
    const rows = await this.db.selectFrom('order_events').selectAll().where('order_id', '=', orderId).orderBy('id').execute();
    return rows.map((r) => ({
      id: Number(r.id),
      kind: r.kind,
      message: r.message,
      data: parseJson(r.data, null),
      actor: r.actor_name,
      createdAt: r.created_at,
    }));
  }
}
