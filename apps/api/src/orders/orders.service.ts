import { Inject, Injectable } from '@nestjs/common';
import { sql } from 'kysely';
import { SYSTEM_ACTOR, type Actor } from '../auth/actor.js';
import type { Executor } from '../audit/audit.service.js';
import { DATABASE, type Database } from '../db/database.js';
import type { OrderLineItemsTable, OrdersTable } from '../db/schema.js';
import { ApiError, notFound } from '../common/errors.js';
import { newId } from '../common/ids.js';
import { parseJson } from '../common/json.js';
import type { Page } from '../common/pagination.js';
import { InventoryService } from '../inventory/inventory.service.js';
import type { Action } from '../inventory/actions.js';
import { MappingsService } from '../channels/mappings.service.js';
import type { ChannelOrder } from '../channels/model.js';
import { formatMoney, parseMoney } from '../pricing/money.js';

const MAX_DEADLOCK_RETRIES = 5;

function money(v: string): string {
  return parseMoney(String(v).replace(/^-/, '')) ?? '0';
}

function orderView(o: OrdersTable & { connection_name?: string; platform?: string }) {
  return {
    id: o.id,
    connectionId: o.connection_id,
    connection: o.connection_name ? { id: o.connection_id, name: o.connection_name, platform: o.platform } : undefined,
    name: o.name,
    currency: o.currency,
    financialStatus: o.financial_status,
    fulfillmentStatus: o.fulfillment_status,
    cancelledAt: o.cancelled_at,
    subtotalPrice: formatMoney(o.subtotal_price),
    totalDiscounts: formatMoney(o.total_discounts),
    totalTax: formatMoney(o.total_tax),
    totalPrice: formatMoney(o.total_price),
    email: o.email,
    customerName: o.customer_name,
    shippingAddress: parseJson(o.shipping_address, null),
    locationId: o.location_id,
    hasUnmatchedLines: o.has_unmatched_lines === 1,
    inventoryError: o.inventory_error,
    placedAt: o.placed_at,
    channelUpdatedAt: o.channel_updated_at,
    createdAt: o.created_at,
    updatedAt: o.updated_at,
  };
}

function lineView(l: OrderLineItemsTable) {
  return {
    id: l.id,
    variantId: l.variant_id,
    sku: l.sku,
    title: l.title,
    quantity: l.quantity,
    currentQuantity: l.current_quantity,
    fulfilledQuantity: l.fulfilled_quantity,
    price: formatMoney(l.price),
    totalDiscount: formatMoney(l.total_discount),
    committedQuantity: l.committed_quantity,
    shippedQuantity: l.shipped_quantity,
  };
}

/**
 * Inventory effect of an order line, as targets:
 *   committed = units still to ship (0 once cancelled / not holding stock)
 *   shipped   = units fulfilled on the channel (never decreases: goods that left stay gone)
 * Applying the difference to what was already booked makes order imports
 * idempotent: re-pulling the same order changes nothing.
 */
export function lineTargets(
  line: { currentQuantity: number; fulfilledQuantity: number },
  order: { cancelled: boolean; reservesStock: boolean },
  booked: { committed: number; shipped: number },
) {
  const shipped = Math.max(booked.shipped, Math.min(line.fulfilledQuantity, line.currentQuantity));
  const holds = !order.cancelled && order.reservesStock;
  const committed = holds ? Math.max(0, line.currentQuantity - shipped) : 0;
  return { committed, shipped, shipNow: shipped - booked.shipped };
}

/**
 * Orders pulled from channels (Shopify-shaped subset). Orders are owned by the
 * channel (its status wins); the library books their stock effect:
 * commit on arrival, ship on fulfillment, release on cancellation.
 */
@Injectable()
export class OrdersService {
  constructor(
    @Inject(DATABASE) private readonly db: Database,
    private readonly inventory: InventoryService,
    private readonly mappings: MappingsService,
  ) {}

  private async defaultLocation(executor: Executor, preferred: string | null) {
    if (preferred) {
      const l = await executor
        .selectFrom('locations')
        .select('id')
        .where('id', '=', preferred)
        .where('archived_at', 'is', null)
        .executeTakeFirst();
      if (l) return l.id;
    }
    const l = await executor
      .selectFrom('locations')
      .select('id')
      .where('archived_at', 'is', null)
      .orderBy('priority', 'desc')
      .orderBy('code')
      .executeTakeFirst();
    return l?.id ?? null;
  }

  /** Insert or update an order and book its stock effect, atomically. Returns the order id and whether it was new. */
  async importOrder(
    connectionId: string,
    o: ChannelOrder,
    opts: { orderLocationId: string | null; actor?: Actor },
  ): Promise<{ id: string; created: boolean; inventoryError: string | null }> {
    for (let attempt = 1; ; attempt++) {
      try {
        return await this.db.transaction().execute((trx) => this.importInTrx(trx, connectionId, o, opts));
      } catch (e) {
        if ((e as { code?: string }).code === 'ER_LOCK_DEADLOCK' && attempt < MAX_DEADLOCK_RETRIES) continue;
        if ((e as { code?: string }).code === 'ER_DUP_ENTRY' && attempt < MAX_DEADLOCK_RETRIES) continue;
        throw e;
      }
    }
  }

  private async importInTrx(
    trx: Executor,
    connectionId: string,
    o: ChannelOrder,
    opts: { orderLocationId: string | null; actor?: Actor },
  ) {
    const actor = opts.actor ?? { ...SYSTEM_ACTOR, name: 'channel sync' };
    const mapped = await this.mappings.findByExternal(connectionId, 'order', o.externalId, trx);
    const now = new Date();
    let existing = mapped
      ? await trx.selectFrom('orders').selectAll().where('id', '=', mapped.internalId).forUpdate().executeTakeFirst()
      : undefined;
    const id = existing?.id ?? newId();
    const locationId = existing?.location_id ?? (await this.defaultLocation(trx, opts.orderLocationId));

    // Resolve our variants: through the variant mapping, else by SKU.
    const variantFor = new Map<string, string | null>();
    for (const l of o.lines) {
      let variantId: string | null = null;
      if (l.variantExternalId) {
        variantId = (await this.mappings.findByExternal(connectionId, 'variant', l.variantExternalId, trx))?.internalId ?? null;
      }
      if (!variantId && l.sku) {
        variantId = (await trx.selectFrom('variants').select('id').where('sku', '=', l.sku).executeTakeFirst())?.id ?? null;
      }
      variantFor.set(l.externalId, variantId);
    }
    const unmatched = o.lines.some((l) => !variantFor.get(l.externalId));

    const row = {
      name: o.name.slice(0, 64),
      currency: o.currency,
      financial_status: o.financialStatus,
      fulfillment_status: o.fulfillmentStatus,
      cancelled_at: o.cancelledAt ? new Date(o.cancelledAt) : null,
      subtotal_price: money(o.subtotalPrice),
      total_discounts: money(o.totalDiscounts),
      total_tax: money(o.totalTax),
      total_price: money(o.totalPrice),
      email: o.email,
      customer_name: o.customerName,
      shipping_address: o.shippingAddress ? JSON.stringify(o.shippingAddress) : null,
      has_unmatched_lines: unmatched ? 1 : 0,
      placed_at: new Date(o.placedAt),
      channel_updated_at: new Date(o.updatedAt),
      updated_at: now,
    };
    if (existing) {
      await trx.updateTable('orders').set(row).where('id', '=', id).execute();
    } else {
      await trx
        .insertInto('orders')
        .values({ id, connection_id: connectionId, location_id: locationId, inventory_error: null, created_at: now, ...row })
        .execute();
      await this.mappings.link(connectionId, 'order', id, o.externalId, { synced: true }, trx);
    }

    const lines = await trx.selectFrom('order_line_items').selectAll().where('order_id', '=', id).execute();
    const byExt = new Map(lines.map((l) => [l.external_id, l]));
    const errors: string[] = [];
    for (const [position, l] of o.lines.entries()) {
      let line = byExt.get(l.externalId);
      const variantId = variantFor.get(l.externalId) ?? line?.variant_id ?? null;
      const fields = {
        variant_id: variantId,
        sku: l.sku,
        title: l.title.slice(0, 512),
        quantity: l.quantity,
        current_quantity: l.currentQuantity,
        fulfilled_quantity: l.fulfilledQuantity,
        price: money(l.price),
        total_discount: money(l.totalDiscount),
        position,
      };
      if (line) {
        await trx.updateTable('order_line_items').set(fields).where('id', '=', line.id).execute();
      } else {
        const lineId = newId();
        await trx
          .insertInto('order_line_items')
          .values({ id: lineId, order_id: id, external_id: l.externalId, committed_quantity: 0, shipped_quantity: 0, ...fields })
          .execute();
        line = { id: lineId, committed_quantity: 0, shipped_quantity: 0 } as OrderLineItemsTable;
      }
      if (!variantId || !locationId) continue;
      const item = await trx
        .selectFrom('inventory_items')
        .select(['id', 'tracked'])
        .where('variant_id', '=', variantId)
        .executeTakeFirst();
      if (!item || !item.tracked) continue;

      const t = lineTargets(l, { cancelled: !!o.cancelledAt, reservesStock: o.reservesStock }, {
        committed: line.committed_quantity,
        shipped: line.shipped_quantity,
      });
      // Make sure enough is committed to cover what ships now, then ship, then settle the rest.
      const needCommitted = t.committed + t.shipNow;
      const steps: Array<[Action, number]> = [];
      if (needCommitted > line.committed_quantity) steps.push(['commit', needCommitted - line.committed_quantity]);
      if (t.shipNow > 0) steps.push(['ship', t.shipNow]);
      const afterShip = Math.max(needCommitted, line.committed_quantity) - t.shipNow;
      if (afterShip > t.committed) steps.push(['release', afterShip - t.committed]);
      // Savepoint: a line's steps apply together or not at all.
      await sql.raw(`SAVEPOINT ol_${position}`).execute(trx);
      try {
        for (const [action, quantity] of steps) {
          await this.inventory.moveInTransaction(trx, actor, {
            action,
            reference: { type: 'order', id },
            note: `${o.name} (${action})`,
            allowOversell: action === 'commit',
            lines: [{ inventoryItemId: item.id, locationId, quantity }],
          });
        }
        await trx
          .updateTable('order_line_items')
          .set({ committed_quantity: t.committed, shipped_quantity: t.shipped })
          .where('id', '=', line.id)
          .execute();
        await sql.raw(`RELEASE SAVEPOINT ol_${position}`).execute(trx);
      } catch (e) {
        if (!(e instanceof ApiError)) throw e;
        await sql.raw(`ROLLBACK TO SAVEPOINT ol_${position}`).execute(trx);
        errors.push(`${l.sku ?? l.title}: ${(e.getResponse() as any).error.message}`);
      }
    }
    // Lines that disappeared from the order (removed on the channel) release their stock.
    for (const old of lines) {
      if (o.lines.some((l) => l.externalId === old.external_id) || old.committed_quantity <= 0 || !locationId) continue;
      const item = old.variant_id
        ? await trx.selectFrom('inventory_items').select('id').where('variant_id', '=', old.variant_id).executeTakeFirst()
        : undefined;
      if (!item) continue;
      try {
        await this.inventory.moveInTransaction(trx, actor, {
          action: 'release',
          reference: { type: 'order', id },
          note: `${o.name} (line removed)`,
          lines: [{ inventoryItemId: item.id, locationId, quantity: old.committed_quantity }],
        });
        await trx.updateTable('order_line_items').set({ committed_quantity: 0, current_quantity: 0 }).where('id', '=', old.id).execute();
      } catch (e) {
        if (!(e instanceof ApiError)) throw e;
        errors.push(`${old.sku ?? old.title}: ${(e.getResponse() as any).error.message}`);
      }
    }
    const inventoryError = !locationId
      ? 'No active location to book stock against'
      : errors.length
        ? errors.join('; ').slice(0, 1024)
        : null;
    await trx.updateTable('orders').set({ inventory_error: inventoryError }).where('id', '=', id).execute();
    return { id, created: !existing, inventoryError };
  }

  async list(q: {
    page: number;
    pageSize: number;
    q?: string;
    connectionId?: string;
    financialStatus?: string;
    fulfillmentStatus?: string;
    problems?: boolean;
  }): Promise<Page<ReturnType<typeof orderView>>> {
    let query = this.db.selectFrom('orders').innerJoin('channel_connections', 'channel_connections.id', 'orders.connection_id');
    if (q.connectionId) query = query.where('orders.connection_id', '=', q.connectionId);
    if (q.financialStatus) query = query.where('orders.financial_status', '=', q.financialStatus);
    if (q.fulfillmentStatus) query = query.where('orders.fulfillment_status', '=', q.fulfillmentStatus);
    if (q.problems) {
      query = query.where((eb) =>
        eb.or([eb('orders.has_unmatched_lines', '=', 1), eb('orders.inventory_error', 'is not', null)]),
      );
    }
    if (q.q) {
      const like = `%${q.q}%`;
      query = query.where((eb) =>
        eb.or([
          eb('orders.name', 'like', like),
          eb('orders.email', 'like', like),
          eb('orders.customer_name', 'like', like),
          eb('orders.id', 'in', eb.selectFrom('order_line_items').select('order_id').where('sku', 'like', like)),
        ]),
      );
    }
    const [rows, count] = await Promise.all([
      query
        .selectAll('orders')
        .select(['channel_connections.name as connection_name', 'channel_connections.platform'])
        .orderBy('orders.placed_at', 'desc')
        .orderBy('orders.id', 'desc')
        .limit(q.pageSize)
        .offset((q.page - 1) * q.pageSize)
        .execute(),
      query.select((eb) => eb.fn.countAll<number>().as('n')).executeTakeFirstOrThrow(),
    ]);
    return { data: rows.map(orderView), page: q.page, pageSize: q.pageSize, total: Number(count.n) };
  }

  async get(id: string) {
    const o = await this.db
      .selectFrom('orders')
      .innerJoin('channel_connections', 'channel_connections.id', 'orders.connection_id')
      .selectAll('orders')
      .select(['channel_connections.name as connection_name', 'channel_connections.platform'])
      .where('orders.id', '=', id)
      .executeTakeFirst();
    if (!o) throw notFound('Order');
    const lines = await this.db.selectFrom('order_line_items').selectAll().where('order_id', '=', id).orderBy('position').execute();
    const ext = await this.db
      .selectFrom('channel_mappings')
      .select('external_id')
      .where('object_type', '=', 'order')
      .where('internal_id', '=', id)
      .executeTakeFirst();
    const movements = await this.db
      .selectFrom('inventory_movements')
      .select(['id', 'action', 'created_at', 'note'])
      .where('reference_type', '=', 'order')
      .where('reference_id', '=', id)
      .orderBy('created_at')
      .execute();
    return {
      ...orderView(o),
      externalId: ext?.external_id ?? null,
      lineItems: lines.map(lineView),
      movements: movements.map((m) => ({ id: m.id, action: m.action, note: m.note, createdAt: m.created_at })),
    };
  }
}
