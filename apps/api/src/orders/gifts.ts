import { Inject, Injectable } from '@nestjs/common';
import { sql } from 'kysely';
import type { Actor } from '../auth/actor.js';
import { AuditService, type Executor } from '../audit/audit.service.js';
import { ApiError, invalid, notFound } from '../common/errors.js';
import { newId } from '../common/ids.js';
import { parseJson } from '../common/json.js';
import { DATABASE, type Database } from '../db/database.js';
import type { GiftRulesTable } from '../db/schema.js';
import { InventoryService } from '../inventory/inventory.service.js';
import { compareMoney, formatMoney, parseMoney } from '../pricing/money.js';

/**
 * Gifts (v2.5): rules add a free item to orders that qualify - an order total
 * above an amount, or certain SKUs bought. Gifts are local: they reserve and
 * ship library stock but are never written to the store's order. A rule is
 * checked once, when the order first arrives. A gift ships with its order (in
 * a shipment batch, or when the order is fully shipped some other way) and is
 * released when the order is cancelled.
 */
export const GIFT_TRIGGERS = ['order_total_over', 'contains_sku'] as const;
export type GiftTrigger = (typeof GIFT_TRIGGERS)[number];

export function normaliseGiftParams(trigger: string, raw: unknown): Record<string, unknown> | string {
  const p = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  if (trigger === 'order_total_over') {
    const amount = parseMoney(p.amount);
    const currency = String(p.currency ?? '').toUpperCase();
    if (amount === null) return 'amount must be a decimal amount';
    if (!/^[A-Z]{3}$/.test(currency)) return 'currency must be a 3-letter ISO code';
    return { amount: formatMoney(amount), currency };
  }
  if (trigger === 'contains_sku') {
    const skus = Array.isArray(p.skus) ? [...new Set(p.skus.map((s) => String(s).trim()).filter(Boolean))] : [];
    if (!skus.length) return 'give at least one SKU';
    const minQuantity = Number(p.minQuantity ?? 1);
    if (!Number.isInteger(minQuantity) || minQuantity < 1) return 'minQuantity must be a whole number of at least 1';
    return { skus, minQuantity };
  }
  return `unknown trigger "${trigger}" (allowed: ${GIFT_TRIGGERS.join(', ')})`;
}

@Injectable()
export class GiftsService {
  constructor(
    @Inject(DATABASE) private readonly db: Database,
    private readonly inventory: InventoryService,
    private readonly audit: AuditService,
  ) {}

  // ---------------------------------------------------------------- rules

  private async view(r: GiftRulesTable) {
    const v = await this.db.selectFrom('variants').select(['sku']).where('id', '=', r.gift_variant_id).executeTakeFirst();
    return {
      id: r.id,
      name: r.name,
      enabled: r.enabled === 1,
      trigger: r.trigger,
      params: parseJson<Record<string, unknown>>(r.params, {}),
      giftSku: v?.sku ?? null,
      giftQuantity: r.gift_quantity,
      position: r.position,
      createdAt: r.created_at,
      updatedAt: r.updated_at,
    };
  }

  async listRules() {
    const rows = await this.db.selectFrom('gift_rules').selectAll().orderBy('position').orderBy('created_at').execute();
    return Promise.all(rows.map((r) => this.view(r)));
  }

  private async rule(id: string) {
    const r = await this.db.selectFrom('gift_rules').selectAll().where('id', '=', id).executeTakeFirst();
    if (!r) throw notFound('Gift rule');
    return r;
  }

  private async variantBySku(sku: string) {
    const v = await this.db.selectFrom('variants').select(['id', 'status']).where('sku', '=', sku).executeTakeFirst();
    if (!v || v.status !== 'active') throw invalid(`Unknown gift SKU ${sku}`);
    return v.id;
  }

  async createRule(actor: Actor, dto: { name?: string; enabled?: boolean; trigger: string; params?: unknown; giftSku: string; giftQuantity?: number }) {
    const params = normaliseGiftParams(dto.trigger, dto.params);
    if (typeof params === 'string') throw invalid(`Invalid gift rule: ${params}`);
    const qty = dto.giftQuantity ?? 1;
    if (!Number.isInteger(qty) || qty < 1 || qty > 100) throw invalid('giftQuantity must be a whole number from 1 to 100');
    const variantId = await this.variantBySku(dto.giftSku);
    const last = await this.db.selectFrom('gift_rules').select((eb) => eb.fn.max('position').as('m')).executeTakeFirst();
    const id = newId();
    const now = new Date();
    await this.db
      .insertInto('gift_rules')
      .values({
        id,
        name: (dto.name ?? '').trim().slice(0, 120) || `Gift ${dto.giftSku}`,
        enabled: dto.enabled === false ? 0 : 1,
        trigger: dto.trigger,
        params: JSON.stringify(params),
        gift_variant_id: variantId,
        gift_quantity: qty,
        position: Number(last?.m ?? 0) + 1,
        created_at: now,
        updated_at: now,
      })
      .execute();
    await this.audit.record(actor, { action: 'gift_rule.created', entityType: 'gift_rule', entityId: id, changes: { trigger: dto.trigger, params, giftSku: dto.giftSku, qty } });
    return this.view(await this.rule(id));
  }

  async updateRule(actor: Actor, id: string, dto: { name?: string; enabled?: boolean; params?: unknown; giftSku?: string; giftQuantity?: number }) {
    const r = await this.rule(id);
    const patch: Record<string, unknown> = { updated_at: new Date() };
    if (dto.name !== undefined) patch.name = dto.name.trim().slice(0, 120) || r.name;
    if (dto.enabled !== undefined) patch.enabled = dto.enabled ? 1 : 0;
    if (dto.params !== undefined) {
      const params = normaliseGiftParams(r.trigger, dto.params);
      if (typeof params === 'string') throw invalid(`Invalid gift rule: ${params}`);
      patch.params = JSON.stringify(params);
    }
    if (dto.giftSku !== undefined) patch.gift_variant_id = await this.variantBySku(dto.giftSku);
    if (dto.giftQuantity !== undefined) {
      if (!Number.isInteger(dto.giftQuantity) || dto.giftQuantity < 1 || dto.giftQuantity > 100) throw invalid('giftQuantity must be a whole number from 1 to 100');
      patch.gift_quantity = dto.giftQuantity;
    }
    await this.db.updateTable('gift_rules').set(patch).where('id', '=', id).execute();
    const after = await this.rule(id);
    await this.audit.record(actor, { action: 'gift_rule.updated', entityType: 'gift_rule', entityId: id, changes: { before: await this.view(r), after: await this.view(after) } });
    return this.view(after);
  }

  async deleteRule(actor: Actor, id: string) {
    const r = await this.rule(id);
    await this.db.deleteFrom('gift_rules').where('id', '=', id).execute();
    await this.audit.record(actor, { action: 'gift_rule.deleted', entityType: 'gift_rule', entityId: id, changes: await this.view(r) });
  }

  // ---------------------------------------------------------------- gifts

  private async event(trx: Executor, orderId: string, kind: string, message: string, actorName: string | null) {
    await trx.insertInto('order_events').values({ order_id: orderId, kind, message: message.slice(0, 1024), data: null, actor_name: actorName, created_at: new Date() }).execute();
  }

  private async move(trx: Executor, actor: Actor, action: 'commit' | 'release' | 'ship', variantId: string, locationId: string, quantity: number, orderId: string, note: string) {
    const item = await trx.selectFrom('inventory_items').select(['id', 'tracked']).where('variant_id', '=', variantId).executeTakeFirst();
    if (!item || !item.tracked || quantity <= 0) return;
    if (action === 'ship') {
      await this.inventory.shipOrderUnits(trx, actor, { inventoryItemId: item.id, locationId, quantity, reference: { type: 'order', id: orderId }, note });
      return;
    }
    await this.inventory.moveInTransaction(trx, actor, {
      action,
      reference: { type: 'order', id: orderId },
      note,
      allowOversell: action === 'commit',
      lines: [{ inventoryItemId: item.id, locationId, quantity }],
    });
  }

  /** Check the enabled rules against a newly arrived order and add the gifts it earned (stock reserved). */
  async applyNewOrder(trx: Executor, orderId: string, actor: Actor, locationId: string) {
    const rules = await trx.selectFrom('gift_rules').selectAll().where('enabled', '=', 1).orderBy('position').execute();
    if (!rules.length) return;
    const o = await trx.selectFrom('orders').select(['name', 'currency', 'total_price']).where('id', '=', orderId).executeTakeFirstOrThrow();
    const lines = await trx.selectFrom('order_line_items').select(['sku', 'current_quantity']).where('order_id', '=', orderId).execute();
    for (const r of rules) {
      const p = parseJson<any>(r.params, {});
      const hit =
        r.trigger === 'order_total_over'
          ? o.currency === p.currency && compareMoney(formatMoney(o.total_price)!, p.amount) > 0
          : lines.filter((l) => l.sku && (p.skus as string[]).includes(l.sku)).reduce((n, l) => n + l.current_quantity, 0) >= (p.minQuantity ?? 1);
      if (!hit) continue;
      const v = await trx
        .selectFrom('variants')
        .innerJoin('products', 'products.id', 'variants.product_id')
        .select(['variants.id', 'variants.sku', 'variants.title', 'products.name'])
        .where('variants.id', '=', r.gift_variant_id)
        .executeTakeFirst();
      if (!v) continue;
      const id = newId();
      await sql.raw(`SAVEPOINT gift_${id}`).execute(trx);
      try {
        await this.move(trx, actor, 'commit', v.id, locationId, r.gift_quantity, orderId, `${o.name} (gift: ${r.name})`);
        await trx
          .insertInto('order_gifts')
          .values({
            id,
            order_id: orderId,
            rule_id: r.id,
            variant_id: v.id,
            sku: v.sku,
            title: `${v.name}${v.title && v.title !== v.sku && v.title !== v.name ? ` - ${v.title}` : ''}`.slice(0, 512),
            quantity: r.gift_quantity,
            location_id: locationId,
            committed_quantity: r.gift_quantity,
            shipped_quantity: 0,
            created_at: new Date(),
          })
          .execute();
        await this.event(trx, orderId, 'gift.added', `Gift added: ${r.gift_quantity} x ${v.sku} (${r.name})`, 'gift rules');
        await sql.raw(`RELEASE SAVEPOINT gift_${id}`).execute(trx);
      } catch (e) {
        if (!(e instanceof ApiError)) throw e;
        await sql.raw(`ROLLBACK TO SAVEPOINT gift_${id}`).execute(trx);
        await this.event(trx, orderId, 'gift.failed', `Gift ${v.sku} not added: ${(e.getResponse() as any).error.message}`, 'gift rules');
      }
    }
  }

  /**
   * Keep gifts in step with their order: a cancelled order releases its
   * gifts; a fully shipped order ships them too (they travel in the parcel).
   */
  async follow(trx: Executor, orderId: string, actor: Actor, state: { cancelled: boolean }) {
    const gifts = await trx.selectFrom('order_gifts').selectAll().where('order_id', '=', orderId).where('committed_quantity', '>', 0).execute();
    if (!gifts.length) return;
    let shipAll = false;
    if (!state.cancelled) {
      const lines = await trx.selectFrom('order_line_items').select(['current_quantity', 'fulfilled_quantity']).where('order_id', '=', orderId).execute();
      shipAll = lines.length > 0 && lines.every((l) => l.fulfilled_quantity >= l.current_quantity);
      if (!shipAll) return;
    }
    const o = await trx.selectFrom('orders').select('name').where('id', '=', orderId).executeTakeFirstOrThrow();
    for (const g of gifts) {
      await sql.raw(`SAVEPOINT giftf_${g.id}`).execute(trx);
      try {
        await this.move(trx, actor, state.cancelled ? 'release' : 'ship', g.variant_id, g.location_id!, g.committed_quantity, orderId, `${o.name} (gift ${state.cancelled ? 'released' : 'shipped'})`);
        await trx
          .updateTable('order_gifts')
          .set(state.cancelled ? { committed_quantity: 0 } : { committed_quantity: 0, shipped_quantity: g.shipped_quantity + g.committed_quantity })
          .where('id', '=', g.id)
          .execute();
        await sql.raw(`RELEASE SAVEPOINT giftf_${g.id}`).execute(trx);
      } catch (e) {
        if (!(e instanceof ApiError)) throw e;
        await sql.raw(`ROLLBACK TO SAVEPOINT giftf_${g.id}`).execute(trx);
      }
    }
  }

  /** Ship gifts now (they are in a shipment batch). */
  async ship(actor: Actor, items: Array<{ giftId: string; quantity: number }>) {
    await this.db.transaction().execute(async (trx) => {
      for (const it of items) {
        const g = await trx.selectFrom('order_gifts').selectAll().where('id', '=', it.giftId).forUpdate().executeTakeFirst();
        if (!g) continue;
        const qty = Math.min(it.quantity, g.committed_quantity);
        if (qty <= 0) continue;
        const o = await trx.selectFrom('orders').select('name').where('id', '=', g.order_id).executeTakeFirstOrThrow();
        await this.move(trx, actor, 'ship', g.variant_id, g.location_id!, qty, g.order_id, `${o.name} (gift shipped)`);
        await trx.updateTable('order_gifts').set({ committed_quantity: g.committed_quantity - qty, shipped_quantity: g.shipped_quantity + qty }).where('id', '=', g.id).execute();
      }
    });
  }

  /** Move a gift's reservation to another warehouse. */
  async reallocate(trx: Executor, actor: Actor, giftId: string, locationId: string) {
    const g = await trx.selectFrom('order_gifts').selectAll().where('id', '=', giftId).forUpdate().executeTakeFirst();
    if (!g) throw notFound('Gift');
    if (g.location_id === locationId) return;
    const o = await trx.selectFrom('orders').select('name').where('id', '=', g.order_id).executeTakeFirstOrThrow();
    await this.move(trx, actor, 'release', g.variant_id, g.location_id!, g.committed_quantity, g.order_id, `${o.name} (gift moved)`);
    await this.move(trx, actor, 'commit', g.variant_id, locationId, g.committed_quantity, g.order_id, `${o.name} (gift moved)`);
    await trx.updateTable('order_gifts').set({ location_id: locationId }).where('id', '=', giftId).execute();
  }
}
