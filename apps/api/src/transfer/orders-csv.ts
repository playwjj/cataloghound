import { Inject, Injectable } from '@nestjs/common';
import type { ChannelOrder } from '../channels/model.js';
import { DATABASE, type Database } from '../db/database.js';
import type { JobContext, JobHandler } from '../jobs/jobs.types.js';
import { JobsService } from '../jobs/jobs.service.js';
import { PermanentJobError } from '../jobs/jobs.types.js';
import { ManualOrdersService } from '../orders/manual-orders.js';
import { OrdersService } from '../orders/orders.service.js';
import { SHIPPABLE } from '../orders/review.js';
import { formatMoney, parseMoney } from '../pricing/money.js';
import { DEFAULT_PRICE_LIST } from '../pricing/prices.service.js';
import { SettingsService } from '../settings/settings.service.js';
import { FulfillmentsService } from '../sync/fulfillments.service.js';
import { toCsv } from './csv.js';
import { errorMessage, loadRecords, OutcomeCollector, type ImportPayload, type ImportReport } from './products-csv.js';
import { ImportSessionsService } from './sessions.js';
import { writeXlsx } from './xlsx.js';

const MAX_ROWS = 100_000;
const MAX_ERRORS = 1000;

function newReport(dryRun: boolean, rows: number): ImportReport {
  return { dryRun, rows, created: 0, updated: 0, skipped: 0, failed: 0, errors: [] };
}

/** "2026-12-01", "2026/12/01 10:30", ISO... -> Date, or null. */
export function parseOrderDate(s: string): Date | null {
  const t = s.trim();
  if (!t) return null;
  const m = /^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})(?:[ T](\d{1,2}):(\d{2})(?::(\d{2}))?)?/.exec(t);
  if (m && !/[zZ]|[+-]\d{2}:?\d{2}$/.test(t)) {
    const d = new Date(Date.UTC(+m[1]!, +m[2]! - 1, +m[3]!, +(m[4] ?? 0), +(m[5] ?? 0), +(m[6] ?? 0)));
    return Number.isNaN(d.getTime()) ? null : d;
  }
  const d = new Date(t);
  return Number.isNaN(d.getTime()) ? null : d;
}

/** Records written by real imports so a batch can be rolled back. */
export interface UndoRecord {
  kind: 'orders' | 'products' | 'prices';
  orderIds?: string[];
  productIds?: string[];
  prices?: Array<{ sku: string; currency: string; before: { amount: string; compareAtAmount: string | null } | null }>;
}

export async function saveUndo(jobs: JobsService, ctx: JobContext, undo: UndoRecord): Promise<string> {
  return jobs.saveFile('imports/undo', `${ctx.job.id}.json`, JSON.stringify(undo));
}

/**
 * Orders file (v2.4): orders from marketplaces without a connector, phone or
 * wholesale orders. One row per order line; rows with the same order number
 * form one order of the manual store. Each order goes through the same path
 * as a pulled channel order: stock is reserved, the customer is merged and
 * the order is reviewed. Order numbers already imported are skipped.
 */
@Injectable()
export class OrdersCsv {
  constructor(
    @Inject(DATABASE) private readonly db: Database,
    private readonly orders: OrdersService,
    private readonly manual: ManualOrdersService,
    private readonly settings: SettingsService,
    private readonly sessions: ImportSessionsService,
    private readonly jobs: JobsService,
  ) {}

  importHandler(): JobHandler<ImportPayload> {
    return { type: 'import.orders', maxAttempts: 1, run: (ctx) => this.import(ctx) };
  }

  private async import(ctx: JobContext<ImportPayload>): Promise<ImportReport> {
    const { dryRun } = ctx.job.payload;
    let parsed;
    try {
      parsed = await loadRecords(ctx);
    } catch (e) {
      throw new PermanentJobError(`Cannot read the file: ${(e as Error).message}`);
    }
    const { header, records } = parsed;
    for (const c of ['order_number', 'sku', 'quantity']) if (!header.includes(c)) throw new PermanentJobError(`Missing required column ${c}`);
    if (records.length > MAX_ROWS) throw new PermanentJobError(`At most ${MAX_ROWS} rows per import`);
    const report = newReport(dryRun, records.length);
    const outcomes = new OutcomeCollector(!!ctx.job.payload.sessionId);
    const defaultCurrency = (await this.settings.get()).defaultCurrency;
    const connectionId = dryRun
      ? (await this.db.selectFrom('channel_connections').select('id').where('platform', '=', 'manual').where('archived_at', 'is', null).executeTakeFirst())?.id ?? null
      : await this.manual.connection();

    const groups = new Map<string, Array<{ line: number; rec: Record<string, string> }>>();
    records.forEach((rec, i) => {
      const n = (rec.order_number ?? '').trim();
      if (!n) {
        report.failed++;
        if (report.errors.length < MAX_ERRORS) report.errors.push({ row: i + 2, message: 'order_number is empty', column: 'order_number' });
        outcomes.set(i + 2, 'error', 'order_number is empty', 'order_number');
        return;
      }
      if (!groups.has(n)) groups.set(n, []);
      groups.get(n)!.push({ line: i + 2, rec });
    });
    const skus = [...new Set(records.map((r) => (r.sku ?? '').trim()).filter(Boolean))];
    const variants = new Map<string, string>();
    for (let i = 0; i < skus.length; i += 1000) {
      for (const v of await this.db.selectFrom('variants').select(['id', 'sku']).where('sku', 'in', skus.slice(i, i + 1000)).execute()) variants.set(v.sku, v.id);
    }
    const locations = new Map((await this.db.selectFrom('locations').select(['id', 'code']).where('archived_at', 'is', null).execute()).map((l) => [l.code, l.id]));
    const created: string[] = [];
    await ctx.progress(0, groups.size);
    let done = 0;

    for (const [number, rows] of groups) {
      const fail = (message: string, column?: string, line?: number) => {
        report.failed++;
        if (report.errors.length < MAX_ERRORS) report.errors.push({ row: line ?? rows[0]!.line, key: number, message, ...(column && { column }) });
        for (const r of rows) outcomes.set(r.line, 'error', !line || r.line === line ? message : `Not imported: row ${line} of this order has an error`, !line || r.line === line ? column : undefined);
      };
      try {
        const first = (col: string) => rows.map((r) => (r.rec[col] ?? '').trim()).find(Boolean) ?? '';
        if (connectionId) {
          const exists = await this.db
            .selectFrom('channel_mappings')
            .select('internal_id')
            .where('connection_id', '=', connectionId)
            .where('object_type', '=', 'order')
            .where('external_id', '=', number)
            .executeTakeFirst();
          if (exists) {
            report.skipped++;
            for (const r of rows) outcomes.set(r.line, 'skipped', 'Order already imported');
            continue;
          }
        }
        const currency = (first('currency') || defaultCurrency).toUpperCase();
        if (!/^[A-Z]{3}$/.test(currency)) {
          fail(`currency "${currency}" is not a 3-letter code`, 'currency');
          continue;
        }
        const placedAt = first('placed_at') ? parseOrderDate(first('placed_at')) : new Date();
        if (!placedAt) {
          fail(`placed_at "${first('placed_at')}" is not a date`, 'placed_at');
          continue;
        }
        const locationCode = first('location_code');
        if (locationCode && !locations.has(locationCode)) {
          fail(`Unknown location_code "${locationCode}"`, 'location_code');
          continue;
        }
        const lines: ChannelOrder['lines'] = [];
        let subtotal = 0;
        let bad = false;
        for (const [i, { line, rec }] of rows.entries()) {
          const sku = (rec.sku ?? '').trim();
          const qty = Number(rec.quantity);
          if (!sku) {
            fail('sku is empty', 'sku', line);
            bad = true;
            break;
          }
          if (!variants.has(sku)) {
            fail(`Unknown SKU ${sku}`, 'sku', line);
            bad = true;
            break;
          }
          if (!Number.isInteger(qty) || qty < 1) {
            fail(`quantity "${rec.quantity ?? ''}" is not a positive whole number`, 'quantity', line);
            bad = true;
            break;
          }
          let price = rec.price ? parseMoney(rec.price) : null;
          if (rec.price && price === null) {
            fail(`price "${rec.price}" is not an amount`, 'price', line);
            bad = true;
            break;
          }
          if (price === null) {
            // No price in the file: the library price in the order currency, else 0.
            const p = await this.db
              .selectFrom('prices')
              .select('amount')
              .where('variant_id', '=', variants.get(sku)!)
              .where('currency', '=', currency)
              .where('price_list', '=', DEFAULT_PRICE_LIST)
              .executeTakeFirst();
            price = p ? formatMoney(p.amount)! : '0.00';
          }
          subtotal += Number(price) * qty;
          lines.push({
            externalId: `${number}-${i + 1}`,
            sku,
            variantExternalId: null,
            title: (rec.title || sku).slice(0, 512),
            quantity: qty,
            currentQuantity: qty,
            fulfilledQuantity: 0,
            price: formatMoney(price)!,
            totalDiscount: '0.00',
          });
        }
        if (bad) continue;
        const total = subtotal.toFixed(2);
        const shipName = first('ship_name') || first('customer_name') || null;
        const address = first('address1')
          ? {
              name: shipName,
              address1: first('address1'),
              address2: first('address2') || null,
              city: first('city') || null,
              province: first('province') || null,
              zip: first('zip') || null,
              countryCode: first('country') || null,
              phone: first('phone') || null,
            }
          : null;
        const email = first('email') || null;
        const phone = first('phone') || null;
        const order: ChannelOrder = {
          externalId: number,
          name: number.slice(0, 64),
          placedAt: placedAt.toISOString(),
          updatedAt: new Date().toISOString(),
          currency,
          financialStatus: (first('financial_status') || 'paid').toLowerCase(),
          fulfillmentStatus: 'unfulfilled',
          cancelledAt: null,
          reservesStock: true,
          subtotalPrice: total,
          totalDiscounts: '0.00',
          totalTax: '0.00',
          totalPrice: total,
          email,
          phone,
          customerName: first('customer_name') || shipName,
          note: first('note') || null,
          shippingAddress: address,
          billingAddress: null,
          customer: email || phone ? { externalId: null, email, phone, firstName: first('customer_name') || shipName, lastName: null, tags: [], acceptsMarketing: null } : null,
          lines,
        };
        if (dryRun) {
          report.created++;
          for (const r of rows) outcomes.set(r.line, 'created');
          continue;
        }
        const r = await this.orders.importOrder(connectionId!, order, {
          orderLocationId: locationCode ? locations.get(locationCode)! : null,
          actor: { ...ctx.actor, name: `${ctx.actor.name} (order import)` },
        });
        created.push(r.id);
        report.created++;
        for (const row of rows) outcomes.set(row.line, 'created', r.inventoryError ? `Imported; stock: ${r.inventoryError}` : undefined);
      } catch (e) {
        fail(errorMessage(e));
      } finally {
        await ctx.progress(++done);
      }
    }
    if (!dryRun && created.length) report.undoKey = await saveUndo(this.jobs, ctx, { kind: 'orders', orderIds: created });
    await ctx.log(report.failed ? 'warn' : 'info', `Orders ${dryRun ? 'valid' : 'imported'} ${report.created}, already imported ${report.skipped}, failed ${report.failed}`);
    if (ctx.job.payload.sessionId) {
      await this.sessions.recordOutcomes(ctx.job.payload.sessionId, ctx.job.id, dryRun, ctx.job.payload.sourceRows ?? [], outcomes.byLine);
    }
    return report;
  }
}

/**
 * Tracking file (v2.4): after shipping, a file of order numbers and tracking
 * numbers records the shipments - locally for manual orders, and sent to the
 * store for Shopify / WooCommerce orders. Without a sku column the whole rest
 * of the order ships. Orders held or rejected in review cannot ship.
 */
@Injectable()
export class TrackingCsv {
  constructor(
    @Inject(DATABASE) private readonly db: Database,
    private readonly fulfillments: FulfillmentsService,
    private readonly sessions: ImportSessionsService,
  ) {}

  importHandler(): JobHandler<ImportPayload> {
    return { type: 'import.tracking', maxAttempts: 1, run: (ctx) => this.import(ctx) };
  }

  private async import(ctx: JobContext<ImportPayload>): Promise<ImportReport> {
    const { dryRun } = ctx.job.payload;
    let parsed;
    try {
      parsed = await loadRecords(ctx);
    } catch (e) {
      throw new PermanentJobError(`Cannot read the file: ${(e as Error).message}`);
    }
    const { header, records } = parsed;
    if (!header.includes('order_number')) throw new PermanentJobError('Missing required column order_number');
    if (records.length > MAX_ROWS) throw new PermanentJobError(`At most ${MAX_ROWS} rows per import`);
    const report = newReport(dryRun, records.length);
    const outcomes = new OutcomeCollector(!!ctx.job.payload.sessionId);
    const groups = new Map<string, Array<{ line: number; rec: Record<string, string> }>>();
    records.forEach((rec, i) => {
      const key = `${(rec.store ?? '').trim()}|${(rec.order_number ?? '').trim()}`;
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key)!.push({ line: i + 2, rec });
    });
    await ctx.progress(0, groups.size);
    let done = 0;
    for (const [key, rows] of groups) {
      const [store, number] = key.split('|') as [string, string];
      const fail = (message: string, column?: string) => {
        report.failed++;
        if (report.errors.length < MAX_ERRORS) report.errors.push({ row: rows[0]!.line, key: number, message, ...(column && { column }) });
        for (const r of rows) outcomes.set(r.line, 'error', message, column);
      };
      try {
        if (!number) {
          fail('order_number is empty', 'order_number');
          continue;
        }
        let q = this.db
          .selectFrom('orders')
          .innerJoin('channel_connections as c', 'c.id', 'orders.connection_id')
          .leftJoin('channel_mappings as m', (j) => j.onRef('m.internal_id', '=', 'orders.id').on('m.object_type', '=', 'order'))
          .select(['orders.id', 'orders.review_status', 'orders.cancelled_at', 'c.name as store'])
          .where((eb) => eb.or([eb('orders.name', '=', number), eb('m.external_id', '=', number)]));
        if (store) q = q.where('c.name', '=', store);
        const found = [...new Map((await q.execute()).map((o) => [o.id, o])).values()];
        if (!found.length) {
          fail(`Order ${number} not found${store ? ` in ${store}` : ''}`, 'order_number');
          continue;
        }
        if (found.length > 1) {
          fail(`Order ${number} exists in several stores (${found.map((f) => f.store).join(', ')}); add a store column`, 'order_number');
          continue;
        }
        const order = found[0]!;
        if (order.cancelled_at) {
          fail('The order is cancelled', 'order_number');
          continue;
        }
        if (!SHIPPABLE.includes(order.review_status)) {
          fail(order.review_status === 'rejected' ? 'The order was rejected in review' : 'The order is waiting for review', 'order_number');
          continue;
        }
        const orderLines = await this.db
          .selectFrom('order_line_items')
          .select(['id', 'sku', 'current_quantity', 'fulfilled_quantity'])
          .where('order_id', '=', order.id)
          .orderBy('position')
          .execute();
        let lines: Array<{ lineItemId: string; quantity: number }> | undefined;
        if (rows.some((r) => (r.rec.sku ?? '').trim())) {
          // An order may hold the same SKU on several lines (one row each in the
          // to-ship list): quantities are added up per SKU and spread over that
          // SKU's lines in order, each up to what it still has to ship.
          const perSku = new Map<string, number>();
          let bad = '';
          for (const { rec } of rows) {
            const sku = (rec.sku ?? '').trim();
            const skuLines = orderLines.filter((x) => x.sku === sku);
            if (!skuLines.length) {
              bad = `SKU ${sku || '(empty)'} is not on order ${number}`;
              break;
            }
            const left = skuLines.reduce((n, l) => n + Math.max(0, l.current_quantity - l.fulfilled_quantity), 0);
            const qty = rec.quantity ? Number(rec.quantity) : left - (perSku.get(sku) ?? 0);
            if (!Number.isInteger(qty) || qty < 1) {
              bad = rec.quantity ? `quantity "${rec.quantity}" is not a positive whole number` : `Nothing left to ship for SKU ${sku}`;
              break;
            }
            perSku.set(sku, (perSku.get(sku) ?? 0) + qty);
          }
          if (!bad) {
            lines = [];
            for (const [sku, wanted] of perSku) {
              let rest = wanted;
              for (const l of orderLines.filter((x) => x.sku === sku)) {
                const take = Math.min(rest, Math.max(0, l.current_quantity - l.fulfilled_quantity));
                if (take > 0) lines.push({ lineItemId: l.id, quantity: take });
                rest -= take;
              }
              if (rest > 0) {
                bad = `SKU ${sku}: only ${wanted - rest} left to ship on order ${number}`;
                break;
              }
            }
          }
          if (bad) {
            fail(bad, bad.includes('quantity') ? 'quantity' : 'sku');
            continue;
          }
        }
        const pick = (col: string) => rows.map((r) => (r.rec[col] ?? '').trim()).find(Boolean) || null;
        if (dryRun) {
          // The same validation the real import runs (shipments in flight included).
          await this.fulfillments.check(order.id, { lines });
          report.updated++;
          for (const r of rows) outcomes.set(r.line, 'updated');
          continue;
        }
        await this.fulfillments.create(ctx.actor, order.id, {
          lines,
          trackingCompany: pick('tracking_company'),
          trackingNumber: pick('tracking_number'),
          trackingUrl: pick('tracking_url'),
          notifyCustomer: ['1', 'true', 'yes', 'y', '是'].includes((pick('notify_customer') ?? '').toLowerCase()),
        }, { checkedByCaller: true });
        report.updated++;
        for (const r of rows) outcomes.set(r.line, 'updated');
      } catch (e) {
        fail(errorMessage(e));
      } finally {
        await ctx.progress(++done);
      }
    }
    await ctx.log(report.failed ? 'warn' : 'info', `Shipments ${dryRun ? 'valid' : 'recorded'} ${report.updated}, failed ${report.failed}`);
    if (ctx.job.payload.sessionId) {
      await this.sessions.recordOutcomes(ctx.job.payload.sessionId, ctx.job.id, dryRun, ctx.job.payload.sourceRows ?? [], outcomes.byLine);
    }
    return report;
  }
}

export const SHIPMENT_COLUMNS = [
  'store',
  'order_number',
  'placed_at',
  'sku',
  'title',
  'quantity',
  'ship_name',
  'phone',
  'address1',
  'address2',
  'city',
  'province',
  'zip',
  'country',
  'note',
  'tracking_company',
  'tracking_number',
  'tracking_url',
];

/**
 * "To ship" list (v2.4): one row per order line still to ship, for orders
 * released by review and not cancelled. Fill in the tracking columns and
 * import the same file back as tracking.
 */
@Injectable()
export class ShipmentsExport {
  constructor(@Inject(DATABASE) private readonly db: Database) {}

  exportHandler(): JobHandler<{ connectionId?: string; format?: string }> {
    return { type: 'export.shipments', maxAttempts: 2, run: (ctx) => this.export(ctx) };
  }

  private async export(ctx: JobContext<{ connectionId?: string; format?: string }>) {
    let q = this.db
      .selectFrom('order_line_items as l')
      .innerJoin('orders as o', 'o.id', 'l.order_id')
      .innerJoin('channel_connections as c', 'c.id', 'o.connection_id')
      .select([
        'c.name as store',
        'o.name',
        'o.placed_at',
        'o.shipping_address',
        'o.phone',
        'o.note',
        'l.sku',
        'l.title',
        'l.current_quantity',
        'l.fulfilled_quantity',
      ])
      .where('o.cancelled_at', 'is', null)
      .where('o.review_status', 'in', [...SHIPPABLE])
      .whereRef('l.current_quantity', '>', 'l.fulfilled_quantity')
      .orderBy('o.placed_at')
      .orderBy('l.position');
    if (ctx.job.payload.connectionId) q = q.where('o.connection_id', '=', ctx.job.payload.connectionId);
    const rows = await q.execute();
    const body = rows.map((r) => {
      const a = (r.shipping_address ? JSON.parse(r.shipping_address) : {}) as Record<string, string | null>;
      return [
        r.store,
        r.name,
        r.placed_at.toISOString().slice(0, 16).replace('T', ' '),
        r.sku ?? '',
        r.title,
        r.current_quantity - r.fulfilled_quantity,
        a.name ?? '',
        a.phone ?? r.phone ?? '',
        a.address1 ?? '',
        a.address2 ?? '',
        a.city ?? '',
        a.province ?? '',
        a.zip ?? '',
        a.countryCodeV2 ?? a.countryCode ?? '',
        r.note ?? '',
        '',
        '',
        '',
      ];
    });
    if (ctx.job.payload.format === 'xlsx') {
      await ctx.writeOutput(
        'to-ship.xlsx',
        await writeXlsx({
          sheetName: 'To ship',
          header: SHIPMENT_COLUMNS,
          rows: body,
          textColumns: [0, 1, 3, 12, 16],
          notes: { 5: 'Quantity still to ship; lower it to ship part of a line', 15: 'Fill in after shipping', 16: 'Fill in after shipping, then import this file as Tracking' },
          instructions: [
            ['Column', 'Meaning'],
            ['store / order_number', 'Which order (keep both when importing back)'],
            ['sku / quantity', 'What is still to ship; delete rows you are not shipping now'],
            ['tracking_company / tracking_number / tracking_url', 'Fill in after shipping, then import this file under Import → Tracking: manual orders are marked shipped, store orders get the tracking sent to the store'],
          ],
        }),
      );
    } else await ctx.writeOutput('to-ship.csv', toCsv(SHIPMENT_COLUMNS, body));
    await ctx.progress(rows.length, rows.length);
    await ctx.log('info', `Exported ${rows.length} lines to ship`);
    return { rows: rows.length };
  }
}
