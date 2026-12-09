import { Inject, Injectable } from '@nestjs/common';
import { SYSTEM_ACTOR, type Actor } from '../auth/actor.js';
import { ConnectionsService } from '../channels/connections.service.js';
import type { ChannelOrder } from '../channels/model.js';
import { invalid, notFound } from '../common/errors.js';
import { newId } from '../common/ids.js';
import { parseJson } from '../common/json.js';
import { DATABASE, type Database } from '../db/database.js';
import { formatMoney } from '../pricing/money.js';
import { OrdersService } from './orders.service.js';

export const MANUAL_PLATFORM = 'manual';
export const MANUAL_CONNECTION_NAME = 'Manual / file orders';

/**
 * Orders of the manual store (v2.4): created by order imports, owned by the
 * library. Their stock effects use exactly the same path as channel orders -
 * the order is rebuilt in channel shape and imported again - so commit, ship
 * and release stay idempotent and audited the same way.
 */
@Injectable()
export class ManualOrdersService {
  constructor(
    @Inject(DATABASE) private readonly db: Database,
    private readonly connections: ConnectionsService,
    private readonly orders: OrdersService,
  ) {}

  /** The manual store's connection, created the first time it is needed. */
  async connection(): Promise<string> {
    const existing = await this.db
      .selectFrom('channel_connections')
      .select('id')
      .where('platform', '=', MANUAL_PLATFORM)
      .where('archived_at', 'is', null)
      .orderBy('created_at')
      .executeTakeFirst();
    if (existing) return existing.id;
    const c = await this.connections.create({ ...SYSTEM_ACTOR, name: 'file channel' }, { platform: MANUAL_PLATFORM, name: MANUAL_CONNECTION_NAME });
    return c.id;
  }

  async isManual(orderId: string) {
    const r = await this.db
      .selectFrom('orders')
      .innerJoin('channel_connections as c', 'c.id', 'orders.connection_id')
      .select('c.platform')
      .where('orders.id', '=', orderId)
      .executeTakeFirst();
    return r?.platform === MANUAL_PLATFORM;
  }

  /** The stored order in channel shape (what an order pull would deliver). */
  async channelOrder(orderId: string): Promise<{ connectionId: string; order: ChannelOrder }> {
    const o = await this.db.selectFrom('orders').selectAll().where('id', '=', orderId).executeTakeFirst();
    if (!o) throw notFound('Order');
    const ext = await this.db
      .selectFrom('channel_mappings')
      .select('external_id')
      .where('object_type', '=', 'order')
      .where('internal_id', '=', orderId)
      .executeTakeFirstOrThrow();
    const lines = await this.db.selectFrom('order_line_items').selectAll().where('order_id', '=', orderId).orderBy('position').execute();
    const fulfillments = await this.db.selectFrom('order_fulfillments').selectAll().where('order_id', '=', orderId).execute();
    return {
      connectionId: o.connection_id,
      order: {
        externalId: ext.external_id,
        name: o.name,
        placedAt: o.placed_at.toISOString(),
        updatedAt: new Date().toISOString(),
        currency: o.currency,
        financialStatus: o.financial_status,
        fulfillmentStatus: o.fulfillment_status,
        cancelledAt: o.cancelled_at?.toISOString() ?? null,
        reservesStock: true,
        subtotalPrice: formatMoney(o.subtotal_price)!,
        totalDiscounts: formatMoney(o.total_discounts)!,
        totalTax: formatMoney(o.total_tax)!,
        totalPrice: formatMoney(o.total_price)!,
        email: o.email,
        phone: o.phone,
        customerName: o.customer_name,
        note: o.note,
        shippingAddress: parseJson(o.shipping_address, null),
        billingAddress: parseJson(o.billing_address, null),
        fulfillments: fulfillments
          .filter((f) => f.external_id)
          .map((f) => ({
            externalId: f.external_id!,
            status: f.status,
            createdAt: f.created_at.toISOString(),
            trackingCompany: f.tracking_company,
            trackingNumber: f.tracking_number,
            trackingUrl: f.tracking_url,
          })),
        lines: lines.map((l) => ({
          externalId: l.external_id,
          sku: l.sku,
          variantExternalId: null,
          title: l.title,
          quantity: l.quantity,
          currentQuantity: l.current_quantity,
          fulfilledQuantity: l.fulfilled_quantity,
          price: formatMoney(l.price)!,
          totalDiscount: formatMoney(l.total_discount)!,
        })),
      },
    };
  }

  /**
   * Record a shipment of a manual order: there is no store to send it to,
   * so it succeeds at once and the shipped quantities book the stock.
   */
  async fulfillLocal(
    actor: Actor,
    orderId: string,
    lines: Array<{ lineItemId: string; quantity: number }>,
    tracking: { company: string | null; number: string | null; url: string | null; notify: boolean },
  ) {
    const { connectionId, order } = await this.channelOrder(orderId);
    const rows = await this.db.selectFrom('order_line_items').select(['id', 'external_id']).where('order_id', '=', orderId).execute();
    for (const l of lines) {
      const row = rows.find((r) => r.id === l.lineItemId);
      const line = order.lines.find((x) => x.externalId === row?.external_id);
      if (!line) throw invalid(`Line ${l.lineItemId} is not on this order`);
      line.fulfilledQuantity += l.quantity;
    }
    const id = newId();
    const now = new Date();
    await this.db
      .insertInto('order_fulfillments')
      .values({
        id,
        order_id: orderId,
        external_id: id,
        origin: 'library',
        status: 'success',
        line_items: JSON.stringify(lines),
        tracking_company: tracking.company,
        tracking_number: tracking.number,
        tracking_url: tracking.url,
        notify_customer: tracking.notify ? 1 : 0,
        job_id: null,
        error: null,
        created_by_name: actor.name,
        created_at: now,
        updated_at: now,
      })
      .execute();
    order.fulfillmentStatus = order.lines.every((l) => l.fulfilledQuantity >= l.currentQuantity) ? 'fulfilled' : 'partially_fulfilled';
    order.fulfillments = [
      ...(order.fulfillments ?? []),
      { externalId: id, status: 'success', createdAt: now.toISOString(), trackingCompany: tracking.company, trackingNumber: tracking.number, trackingUrl: tracking.url },
    ];
    await this.orders.importOrder(connectionId, order, { orderLocationId: null, actor });
    return id;
  }

  /** Cancel a manual order (import rollback): reserved stock is released; shipped units stay shipped. */
  async cancel(actor: Actor, orderId: string) {
    const { connectionId, order } = await this.channelOrder(orderId);
    if (order.cancelledAt) return false;
    order.cancelledAt = new Date().toISOString();
    await this.orders.importOrder(connectionId, order, { orderLocationId: null, actor });
    return true;
  }
}
