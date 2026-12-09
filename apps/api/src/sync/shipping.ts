import { Inject, Injectable } from '@nestjs/common';
import type { Actor } from '../auth/actor.js';
import { AuditService } from '../audit/audit.service.js';
import { ApiError, conflict, invalid, notFound } from '../common/errors.js';
import { newId } from '../common/ids.js';
import { parseJson } from '../common/json.js';
import { DATABASE, type Database } from '../db/database.js';
import { InventoryService } from '../inventory/inventory.service.js';
import { GiftsService } from '../orders/gifts.js';
import { SHIPPABLE } from '../orders/review.js';
import { FulfillmentsService } from './fulfillments.service.js';

function errorMessage(e: unknown): string {
  if (e instanceof ApiError) return (e.getResponse() as { error: { message: string } }).error.message;
  return e instanceof Error ? e.message : String(e);
}

interface OpenLine {
  orderId: string;
  orderName: string;
  customerId: string | null;
  shippingAddress: Record<string, string | null> | null;
  lineId: string | null;
  giftId: string | null;
  sku: string | null;
  title: string;
  variantId: string | null;
  quantity: number;
  locationId: string | null;
}

/** Same buyer, same address: the key orders are merged on. */
export function addressKey(customerId: string | null, a: Record<string, string | null> | null): string {
  const norm = (v: string | null | undefined) => (v ?? '').toLowerCase().replace(/\s+/g, ' ').trim();
  const addr = a ? ['name', 'address1', 'address2', 'city', 'zip', 'countryCodeV2', 'countryCode'].map((k) => norm(a[k])).join('|') : 'no-address';
  return `${customerId ?? 'guest'}#${addr}`;
}

/**
 * Shipping (v2.5, design B2) - all local; the store's orders are never changed:
 * - warehouse suggestion: per line, the highest-priority warehouse that can
 *   cover it; allocating a line there moves its stock reservation;
 * - shipment batches: lines of orders released by review, grouped by
 *   warehouse and buyer/address - several orders of one buyer merge into one
 *   batch, an order with lines in two warehouses splits into two. Shipping a
 *   batch records a (partial) fulfillment on each of its orders through the
 *   usual write-back, and ships the gifts that travel with them.
 */
@Injectable()
export class ShippingService {
  constructor(
    @Inject(DATABASE) private readonly db: Database,
    private readonly fulfillments: FulfillmentsService,
    private readonly gifts: GiftsService,
    private readonly inventory: InventoryService,
    private readonly audit: AuditService,
  ) {}

  /** Units already placed in open batches, per order line / gift. */
  private async inOpenBatches() {
    const rows = await this.db
      .selectFrom('ship_batch_lines as l')
      .innerJoin('ship_batches as b', 'b.id', 'l.batch_id')
      .select(['l.order_line_id', 'l.gift_id', 'l.quantity'])
      .where('b.status', '=', 'open')
      .execute();
    const m = new Map<string, number>();
    for (const r of rows) {
      const k = r.order_line_id ?? `gift:${r.gift_id}`;
      m.set(k, (m.get(k) ?? 0) + r.quantity);
    }
    return m;
  }

  /** What is still to ship (and not yet in an open batch), for shippable orders. */
  async openLines(orderIds?: string[]): Promise<OpenLine[]> {
    let q = this.db
      .selectFrom('order_line_items as l')
      .innerJoin('orders as o', 'o.id', 'l.order_id')
      .select(['o.id as order_id', 'o.name', 'o.customer_id', 'o.shipping_address', 'o.location_id as order_location', 'l.id', 'l.sku', 'l.title', 'l.variant_id', 'l.current_quantity', 'l.fulfilled_quantity', 'l.location_id'])
      .where('o.cancelled_at', 'is', null)
      .where('o.review_status', 'in', [...SHIPPABLE])
      .whereRef('l.current_quantity', '>', 'l.fulfilled_quantity')
      .orderBy('o.placed_at')
      .orderBy('l.position');
    if (orderIds?.length) q = q.where('o.id', 'in', orderIds);
    const rows = await q.execute();
    // Shipments already on their way to the store count as shipped.
    const inFlight = new Map<string, number>();
    const pending = rows.length
      ? await this.db
          .selectFrom('order_fulfillments')
          .select('line_items')
          .where('order_id', 'in', [...new Set(rows.map((r) => r.order_id))])
          .where('origin', '=', 'library')
          .where('status', 'in', ['pending', 'sent'])
          .execute()
      : [];
    for (const p of pending) for (const l of parseJson<Array<{ lineItemId: string; quantity: number }>>(p.line_items, [])) inFlight.set(l.lineItemId, (inFlight.get(l.lineItemId) ?? 0) + l.quantity);
    const batched = await this.inOpenBatches();
    const out: OpenLine[] = [];
    for (const r of rows) {
      const qty = r.current_quantity - r.fulfilled_quantity - (inFlight.get(r.id) ?? 0) - (batched.get(r.id) ?? 0);
      if (qty <= 0) continue;
      out.push({
        orderId: r.order_id,
        orderName: r.name,
        customerId: r.customer_id,
        shippingAddress: parseJson(r.shipping_address, null),
        lineId: r.id,
        giftId: null,
        sku: r.sku,
        title: r.title,
        variantId: r.variant_id,
        quantity: qty,
        locationId: r.location_id ?? r.order_location,
      });
    }
    const orders = [...new Set(out.map((l) => l.orderId))];
    if (orders.length) {
      const gifts = await this.db.selectFrom('order_gifts').selectAll().where('order_id', 'in', orders).where('committed_quantity', '>', 0).execute();
      for (const g of gifts) {
        const qty = g.committed_quantity - (batched.get(`gift:${g.id}`) ?? 0);
        const any = out.find((l) => l.orderId === g.order_id)!;
        if (qty > 0) out.push({ ...any, lineId: null, giftId: g.id, sku: g.sku, title: `${g.title} (gift)`, variantId: g.variant_id, quantity: qty, locationId: g.location_id });
      }
    }
    return out;
  }

  // ------------------------------------------------------------ warehouses

  /** Per open line: where it is reserved now, the suggested warehouse and the stock in each. */
  async suggestions(orderIds?: string[]) {
    const lines = await this.openLines(orderIds);
    const locations = await this.db.selectFrom('locations').select(['id', 'code', 'name', 'priority']).where('archived_at', 'is', null).orderBy('priority', 'desc').orderBy('code').execute();
    const variantIds = [...new Set(lines.map((l) => l.variantId).filter((v): v is string => !!v))];
    const levels = variantIds.length
      ? await this.db
          .selectFrom('inventory_levels as il')
          .innerJoin('inventory_items as ii', 'ii.id', 'il.inventory_item_id')
          .select(['ii.variant_id', 'il.location_id', 'il.available'])
          .where('ii.variant_id', 'in', variantIds)
          .execute()
      : [];
    const avail = (variantId: string | null, locationId: string) => (variantId ? Number(levels.find((l) => l.variant_id === variantId && l.location_id === locationId)?.available ?? 0) : 0);
    return lines.map((l) => {
      const options = locations.map((loc) => ({
        locationId: loc.id,
        code: loc.code,
        name: loc.name,
        available: avail(l.variantId, loc.id),
        // Its own reservation counts where the line is reserved now.
        canCover: avail(l.variantId, loc.id) + (loc.id === l.locationId ? l.quantity : 0) >= l.quantity,
      }));
      const suggested = options.find((o) => o.canCover)?.locationId ?? l.locationId;
      return {
        orderId: l.orderId,
        orderName: l.orderName,
        lineId: l.lineId,
        giftId: l.giftId,
        sku: l.sku,
        title: l.title,
        quantity: l.quantity,
        locationId: l.locationId,
        suggestedLocationId: suggested,
        options,
      };
    });
  }

  /** Reserve (and later ship) a line from another warehouse: its reservation moves there. */
  async allocate(actor: Actor, orderId: string, target: { lineId?: string; giftId?: string }, locationId: string) {
    const loc = await this.db.selectFrom('locations').select(['id', 'code', 'archived_at']).where('id', '=', locationId).executeTakeFirst();
    if (!loc || loc.archived_at) throw invalid('Unknown warehouse');
    const busy = await this.db
      .selectFrom('ship_batch_lines as l')
      .innerJoin('ship_batches as b', 'b.id', 'l.batch_id')
      .select('b.code')
      .where('b.status', '=', 'open')
      .where(target.lineId ? 'l.order_line_id' : 'l.gift_id', '=', (target.lineId ?? target.giftId)!)
      .executeTakeFirst();
    if (busy) throw conflict(`The line is in open shipment batch ${busy.code}; cancel the batch first`);
    await this.db.transaction().execute(async (trx) => {
      const o = await trx.selectFrom('orders').select(['id', 'name', 'location_id', 'cancelled_at']).where('id', '=', orderId).forUpdate().executeTakeFirst();
      if (!o) throw notFound('Order');
      if (o.cancelled_at) throw invalid('The order is cancelled');
      if (target.giftId) {
        await this.gifts.reallocate(trx, actor, target.giftId, locationId);
      } else {
        const l = await trx.selectFrom('order_line_items').selectAll().where('id', '=', target.lineId!).where('order_id', '=', orderId).forUpdate().executeTakeFirst();
        if (!l) throw notFound('Order line');
        const from = l.location_id ?? o.location_id;
        if (from === locationId) return;
        if (l.committed_quantity > 0 && l.variant_id && from) {
          const item = await trx.selectFrom('inventory_items').select(['id', 'tracked']).where('variant_id', '=', l.variant_id).executeTakeFirst();
          if (item?.tracked) {
            await this.inventory.moveInTransaction(trx, actor, { action: 'release', reference: { type: 'order', id: orderId }, note: `${o.name} (moved to ${loc.code})`, lines: [{ inventoryItemId: item.id, locationId: from, quantity: l.committed_quantity }] });
            await this.inventory.moveInTransaction(trx, actor, {
              action: 'commit',
              reference: { type: 'order', id: orderId },
              note: `${o.name} (moved to ${loc.code})`,
              allowOversell: true,
              lines: [{ inventoryItemId: item.id, locationId, quantity: l.committed_quantity }],
            });
          }
        }
        await trx.updateTable('order_line_items').set({ location_id: locationId }).where('id', '=', l.id).execute();
      }
      await trx.insertInto('order_events').values({ order_id: orderId, kind: 'shipping.allocated', message: `${target.giftId ? 'Gift' : 'Line'} allocated to warehouse ${loc.code}`, data: null, actor_name: actor.name, created_at: new Date() }).execute();
    });
    await this.audit.record(actor, { action: 'order.line_allocated', entityType: 'order', entityId: orderId, changes: { ...target, locationId } });
  }

  // --------------------------------------------------------------- batches

  private async batchView(id: string) {
    const b = await this.db.selectFrom('ship_batches as b').innerJoin('locations as l', 'l.id', 'b.location_id').selectAll('b').select(['l.code as location_code', 'l.name as location_name']).where('b.id', '=', id).executeTakeFirst();
    if (!b) throw notFound('Shipment batch');
    const lines = await this.db
      .selectFrom('ship_batch_lines as sl')
      .innerJoin('orders as o', 'o.id', 'sl.order_id')
      .leftJoin('order_line_items as li', 'li.id', 'sl.order_line_id')
      .leftJoin('order_gifts as g', 'g.id', 'sl.gift_id')
      .select(['sl.id', 'sl.order_id', 'o.name as order_name', 'sl.order_line_id', 'sl.gift_id', 'sl.quantity', 'li.sku as line_sku', 'li.title as line_title', 'g.sku as gift_sku', 'g.title as gift_title'])
      .where('sl.batch_id', '=', id)
      .execute();
    return {
      id: b.id,
      code: b.code,
      status: b.status,
      location: { id: b.location_id, code: b.location_code, name: b.location_name },
      customerId: b.customer_id,
      shipTo: parseJson(b.ship_to, null),
      orders: [...new Map(lines.map((l) => [l.order_id, { id: l.order_id, name: l.order_name }])).values()],
      lines: lines.map((l) => ({
        id: l.id,
        orderId: l.order_id,
        orderName: l.order_name,
        orderLineId: l.order_line_id,
        giftId: l.gift_id,
        sku: l.line_sku ?? l.gift_sku,
        title: l.gift_id ? `${l.gift_title} (gift)` : l.line_title,
        quantity: l.quantity,
      })),
      trackingCompany: b.tracking_company,
      trackingNumber: b.tracking_number,
      trackingUrl: b.tracking_url,
      error: b.error,
      createdBy: b.created_by_name,
      createdAt: b.created_at,
      shippedAt: b.shipped_at,
    };
  }

  async list(q: { status?: string; page: number; pageSize: number }) {
    let query = this.db.selectFrom('ship_batches');
    if (q.status) query = query.where('status', '=', q.status);
    const [rows, count] = await Promise.all([
      query.select('id').orderBy('created_at', 'desc').limit(q.pageSize).offset((q.page - 1) * q.pageSize).execute(),
      query.select((eb) => eb.fn.countAll<number>().as('n')).executeTakeFirstOrThrow(),
    ]);
    return { data: await Promise.all(rows.map((r) => this.batchView(r.id))), page: q.page, pageSize: q.pageSize, total: Number(count.n) };
  }

  get(id: string) {
    return this.batchView(id);
  }

  /**
   * Put everything still to ship into batches: one per warehouse and
   * buyer/address. Lines of orders that are in no batch yet are batched;
   * the result is a set of open batches ready to pack and ship.
   */
  async plan(actor: Actor, orderIds?: string[]) {
    const lines = await this.openLines(orderIds);
    if (!lines.length) throw invalid('Nothing to ship: no released order has lines left to ship (outside open batches)');
    const noWarehouse = lines.filter((l) => !l.locationId);
    if (noWarehouse.length) throw invalid('Some lines have no warehouse; add a location first', { orders: [...new Set(noWarehouse.map((l) => l.orderName))] });
    const groups = new Map<string, OpenLine[]>();
    for (const l of lines) {
      const k = `${l.locationId}@${addressKey(l.customerId, l.shippingAddress)}`;
      groups.set(k, [...(groups.get(k) ?? []), l]);
    }
    const ids: string[] = [];
    const day = new Date().toISOString().slice(2, 10).replace(/-/g, '');
    await this.db.transaction().execute(async (trx) => {
      for (const group of groups.values()) {
        const id = newId();
        const first = group[0]!;
        await trx
          .insertInto('ship_batches')
          .values({
            id,
            code: `B${day}-${id.slice(-6)}`,
            location_id: first.locationId!,
            customer_id: first.customerId,
            ship_to: first.shippingAddress ? JSON.stringify(first.shippingAddress) : null,
            status: 'open',
            tracking_company: null,
            tracking_number: null,
            tracking_url: null,
            error: null,
            created_by_name: actor.name,
            created_at: new Date(),
            shipped_at: null,
          })
          .execute();
        await trx
          .insertInto('ship_batch_lines')
          .values(group.map((l) => ({ id: newId(), batch_id: id, order_id: l.orderId, order_line_id: l.lineId, gift_id: l.giftId, quantity: l.quantity })))
          .execute();
        ids.push(id);
      }
    });
    await this.audit.record(actor, { action: 'shipping.batches_planned', entityType: 'ship_batch', changes: { batches: ids.length, lines: lines.length } });
    return Promise.all(ids.map((id) => this.batchView(id)));
  }

  async cancel(actor: Actor, id: string) {
    const b = await this.db.selectFrom('ship_batches').select(['status', 'code']).where('id', '=', id).executeTakeFirst();
    if (!b) throw notFound('Shipment batch');
    if (b.status !== 'open') throw invalid('Only an open batch can be cancelled');
    await this.db.updateTable('ship_batches').set({ status: 'cancelled' }).where('id', '=', id).execute();
    await this.audit.record(actor, { action: 'shipping.batch_cancelled', entityType: 'ship_batch', entityId: id, changes: { code: b.code } });
    return this.batchView(id);
  }

  /** Ship a batch: one (partial) fulfillment per order, with the same tracking; gifts ship with it. */
  async ship(actor: Actor, id: string, input: { trackingCompany?: string | null; trackingNumber?: string | null; trackingUrl?: string | null; notifyCustomer?: boolean }) {
    const claimed = await this.db.updateTable('ship_batches').set({ status: 'shipping' }).where('id', '=', id).where('status', '=', 'open').executeTakeFirst();
    if (Number(claimed.numUpdatedRows) === 0) {
      const b = await this.db.selectFrom('ship_batches').select('status').where('id', '=', id).executeTakeFirst();
      if (!b) throw notFound('Shipment batch');
      throw invalid(`The batch is ${b.status}`);
    }
    const lines = await this.db.selectFrom('ship_batch_lines').selectAll().where('batch_id', '=', id).execute();
    const errors: string[] = [];
    const byOrder = new Map<string, typeof lines>();
    for (const l of lines) byOrder.set(l.order_id, [...(byOrder.get(l.order_id) ?? []), l]);
    for (const [orderId, ls] of byOrder) {
      const orderLines = ls.filter((l) => l.order_line_id).map((l) => ({ lineItemId: l.order_line_id!, quantity: l.quantity }));
      try {
        if (orderLines.length) {
          await this.fulfillments.create(actor, orderId, {
            lines: orderLines,
            trackingCompany: input.trackingCompany ?? null,
            trackingNumber: input.trackingNumber ?? null,
            trackingUrl: input.trackingUrl ?? null,
            notifyCustomer: !!input.notifyCustomer,
          });
        }
        const gifts = ls.filter((l) => l.gift_id).map((l) => ({ giftId: l.gift_id!, quantity: l.quantity }));
        if (gifts.length) await this.gifts.ship(actor, gifts);
      } catch (e) {
        const name = (await this.db.selectFrom('orders').select('name').where('id', '=', orderId).executeTakeFirst())?.name ?? orderId;
        errors.push(`${name}: ${errorMessage(e)}`);
      }
    }
    const clean = (v: string | null | undefined, n: number) => (v ?? '').trim().slice(0, n) || null;
    await this.db
      .updateTable('ship_batches')
      .set({
        status: errors.length === byOrder.size ? 'open' : errors.length ? 'partially_shipped' : 'shipped',
        tracking_company: clean(input.trackingCompany, 128),
        tracking_number: clean(input.trackingNumber, 128),
        tracking_url: clean(input.trackingUrl, 1024),
        error: errors.length ? errors.join('; ').slice(0, 2048) : null,
        shipped_at: errors.length === byOrder.size ? null : new Date(),
      })
      .where('id', '=', id)
      .execute();
    await this.audit.record(actor, { action: 'shipping.batch_shipped', entityType: 'ship_batch', entityId: id, changes: { orders: byOrder.size, errors, trackingNumber: input.trackingNumber ?? null } });
    return this.batchView(id);
  }
}
