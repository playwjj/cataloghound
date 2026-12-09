import { Inject, Injectable } from '@nestjs/common';
import { DATABASE, type Database } from '../db/database.js';
import { ACTIONS, REASONS, type Action } from '../inventory/actions.js';
import { InventoryService } from '../inventory/inventory.service.js';
import { formatMoney } from '../pricing/money.js';
import { DEFAULT_PRICE_LIST, normalisePrice, PricesService } from '../pricing/prices.service.js';
import type { JobContext, JobHandler } from '../jobs/jobs.types.js';
import { PermanentJobError } from '../jobs/jobs.types.js';
import { toCsv } from './csv.js';
import { writeXlsx } from './xlsx.js';
import { columnOf, errorMessage, loadRecords, OutcomeCollector, type ImportPayload, type ImportReport } from './products-csv.js';
import { ImportSessionsService } from './sessions.js';
import { JobsService } from '../jobs/jobs.service.js';

const MAX_ROWS = 100_000;
const MAX_ERRORS = 1000;
const PRICE_CHUNK = 1000;

async function readRecords(ctx: JobContext<ImportPayload>, required: string[]) {
  let parsed;
  try {
    parsed = await loadRecords(ctx);
  } catch (e) {
    throw new PermanentJobError(`Cannot read the file: ${(e as Error).message}`);
  }
  for (const group of required) {
    const alternatives = group.split('|');
    if (!alternatives.some((c) => parsed.header.includes(c))) {
      throw new PermanentJobError(`Missing required column ${alternatives.join(' or ')}`);
    }
  }
  if (parsed.records.length > MAX_ROWS) throw new PermanentJobError(`At most ${MAX_ROWS} rows per import`);
  return parsed;
}

function newReport(dryRun: boolean, rows: number): ImportReport {
  return { dryRun, rows, created: 0, updated: 0, skipped: 0, failed: 0, errors: [] };
}

function addError(report: ImportReport, row: number, key: string, message: string, outcomes?: OutcomeCollector, column?: string) {
  report.failed++;
  if (report.errors.length < MAX_ERRORS) report.errors.push({ row, key, message, ...(column && { column }) });
  outcomes?.set(row, 'error', message, column);
}

/**
 * Inventory CSV:  sku, location_code, quantity (or on_hand), action, reason, note
 * action defaults to "count" (quantity = counted on-hand), so an exported file
 * can be edited and re-imported as a stock take. Each row is one movement with
 * an idempotency key, so a retried job never applies a row twice.
 */
@Injectable()
export class InventoryCsv {
  constructor(
    @Inject(DATABASE) private readonly db: Database,
    private readonly inventory: InventoryService,
    private readonly sessions: ImportSessionsService,
  ) {}

  exportHandler(): JobHandler<{ locationId?: string; format?: string }> {
    return { type: 'export.inventory', maxAttempts: 2, run: (ctx) => this.export(ctx) };
  }

  importHandler(): JobHandler<ImportPayload> {
    return { type: 'import.inventory', maxAttempts: 2, run: (ctx) => this.import(ctx) };
  }

  private async export(ctx: JobContext<{ locationId?: string; format?: string }>) {
    let query = this.db
      .selectFrom('inventory_levels')
      .innerJoin('inventory_items', 'inventory_items.id', 'inventory_levels.inventory_item_id')
      .innerJoin('variants', 'variants.id', 'inventory_items.variant_id')
      .innerJoin('products', 'products.id', 'variants.product_id')
      .innerJoin('locations', 'locations.id', 'inventory_levels.location_id')
      .select([
        'variants.sku',
        'products.code as product_code',
        'locations.code as location_code',
        'inventory_levels.available',
        'inventory_levels.on_hand',
        'inventory_levels.committed',
        'inventory_levels.incoming',
        'inventory_levels.unavailable',
      ])
      .where('variants.status', '=', 'active')
      .where('locations.archived_at', 'is', null);
    if (ctx.job.payload.locationId) query = query.where('locations.id', '=', ctx.job.payload.locationId);
    const rows = await query.orderBy('variants.sku').orderBy('locations.code').execute();
    const header = ['sku', 'product_code', 'location_code', 'on_hand', 'available', 'committed', 'incoming', 'unavailable'];
    const body = rows.map((r) => [r.sku, r.product_code, r.location_code, r.on_hand, r.available, r.committed, r.incoming, r.unavailable]);
    if (ctx.job.payload.format === 'xlsx') {
      await ctx.writeOutput(
        'inventory.xlsx',
        await writeXlsx({
          sheetName: 'Inventory',
          header,
          rows: body,
          textColumns: [0, 1, 2],
          notes: { 3: 'Edit on_hand and import this file again as a stock count' },
          instructions: [
            ['Column', 'Meaning'],
            ['sku / location_code', 'Which SKU at which location (codes kept as text)'],
            ['on_hand', 'Counted quantity: importing this file records a stock count (action "count") through the ledger'],
            ['available, committed, incoming, unavailable', 'For information; ignored on import'],
          ],
        }),
      );
    } else await ctx.writeOutput('inventory.csv', toCsv(header, body.map((r) => r.map(String))));
    await ctx.progress(rows.length, rows.length);
    await ctx.log('info', `Exported ${rows.length} inventory levels`);
    return { rows: rows.length };
  }

  private async import(ctx: JobContext<ImportPayload>): Promise<ImportReport> {
    const { dryRun } = ctx.job.payload;
    const { records } = await readRecords(ctx, ['sku', 'location_code', 'quantity|on_hand']);
    const report = newReport(dryRun, records.length);
    const outcomes = new OutcomeCollector(!!ctx.job.payload.sessionId);
    const skus = [...new Set(records.map((r) => r.sku).filter(Boolean))] as string[];
    const known = new Map<string, string>();
    for (let i = 0; i < skus.length; i += 1000) {
      const chunk = skus.slice(i, i + 1000);
      const rows = await this.db.selectFrom('variants').select(['id', 'sku']).where('sku', 'in', chunk).execute();
      for (const r of rows) known.set(r.sku, r.id);
    }
    const locations = new Map(
      (await this.db.selectFrom('locations').select(['id', 'code']).where('archived_at', 'is', null).execute()).map((l) => [
        l.code,
        l.id,
      ]),
    );
    await ctx.progress(0, records.length);
    await ctx.log('info', `${records.length} rows${dryRun ? ' (dry run: nothing will be saved)' : ''}`);

    for (const [i, rec] of records.entries()) {
      const line = i + 2;
      const sku = rec.sku ?? '';
      const action = (rec.action || 'count') as Action;
      const qtyCell = rec.quantity ?? rec.on_hand ?? '';
      const quantity = Number(qtyCell);
      const locationId = locations.get(rec.location_code ?? '');
      let problem: string | null = null;
      let column = 'sku';
      if (!sku) problem = 'sku is empty';
      else if (!known.has(sku)) problem = `Unknown SKU ${sku}`;
      else if (!locationId) [problem, column] = [`Unknown location_code "${rec.location_code ?? ''}"`, 'location_code'];
      else if (!(action in ACTIONS) || action === 'transfer') [problem, column] = [`Unsupported action "${action}"`, 'action'];
      else if (qtyCell === '' || !Number.isInteger(quantity)) [problem, column] = [`quantity "${qtyCell}" is not an integer`, 'quantity'];
      else if (rec.reason && !(REASONS as readonly string[]).includes(rec.reason)) [problem, column] = [`Unknown reason "${rec.reason}"`, 'reason'];
      if (problem) {
        addError(report, line, sku, problem, outcomes, column);
      } else if (dryRun) {
        report.updated++;
        outcomes.set(line, 'updated');
      } else {
        try {
          const m = await this.inventory.move(
            ctx.actor,
            {
              action,
              reason: rec.reason || undefined,
              note: rec.note || `CSV import (job ${ctx.job.id}, row ${line})`,
              reference: { type: 'job', id: ctx.job.id },
              lines: [{ sku, locationId: locationId!, quantity }],
            },
            `import:${ctx.job.id}:${line}`,
          );
          if (m.changes.length) {
            report.updated++;
            outcomes.set(line, 'updated');
          } else {
            report.skipped++;
            outcomes.set(line, 'skipped', 'No change');
          }
        } catch (e) {
          const msg = errorMessage(e);
          addError(report, line, sku, msg, outcomes, columnOf(msg, ['quantity', 'location_code', 'sku']));
        }
      }
      if (i % 50 === 49) await ctx.progress(i + 1);
    }
    await ctx.progress(records.length);
    await ctx.log(
      report.failed ? 'warn' : 'info',
      `Inventory rows applied ${report.updated}, unchanged ${report.skipped}, failed ${report.failed}`,
    );
    if (ctx.job.payload.sessionId) {
      await this.sessions.recordOutcomes(ctx.job.payload.sessionId, ctx.job.id, dryRun, ctx.job.payload.sourceRows ?? [], outcomes.byLine);
    }
    return report;
  }
}

/** Prices CSV:  sku, currency, amount, compare_at_amount (default price list). */
@Injectable()
export class PricesCsv {
  constructor(
    @Inject(DATABASE) private readonly db: Database,
    private readonly prices: PricesService,
    private readonly sessions: ImportSessionsService,
    private readonly jobs: JobsService,
  ) {}

  exportHandler(): JobHandler<{ currency?: string; format?: string }> {
    return { type: 'export.prices', maxAttempts: 2, run: (ctx) => this.export(ctx) };
  }

  importHandler(): JobHandler<ImportPayload> {
    return { type: 'import.prices', maxAttempts: 2, run: (ctx) => this.import(ctx) };
  }

  private async export(ctx: JobContext<{ currency?: string; format?: string }>) {
    let query = this.db
      .selectFrom('prices')
      .innerJoin('variants', 'variants.id', 'prices.variant_id')
      .select(['variants.sku', 'prices.currency', 'prices.amount', 'prices.compare_at_amount'])
      .where('prices.price_list', '=', DEFAULT_PRICE_LIST)
      .where('variants.status', '=', 'active');
    if (ctx.job.payload.currency) query = query.where('prices.currency', '=', ctx.job.payload.currency.toUpperCase());
    const rows = await query.orderBy('variants.sku').orderBy('prices.currency').execute();
    const header = ['sku', 'currency', 'amount', 'compare_at_amount'];
    const body = rows.map((r) => [r.sku, r.currency, formatMoney(r.amount) ?? '', formatMoney(r.compare_at_amount) ?? '']);
    if (ctx.job.payload.format === 'xlsx') {
      const currencies = [...new Set(rows.map((r) => r.currency))];
      await ctx.writeOutput(
        'prices.xlsx',
        await writeXlsx({
          sheetName: 'Prices',
          header,
          rows: body,
          textColumns: [0, 1, 2, 3],
          notes: { 2: 'Decimal amount, e.g. 19.90', 3: 'Optional; empty = no compare-at price' },
          ...(currencies.length && { validations: { 1: currencies } }),
          instructions: [
            ['Column', 'Meaning'],
            ['sku', 'Variant SKU (kept as text)'],
            ['currency', '3-letter code (e.g. USD)'],
            ['amount / compare_at_amount', 'Decimal amounts; stored as text so Excel does not round them'],
          ],
        }),
      );
    } else await ctx.writeOutput('prices.csv', toCsv(header, body));
    await ctx.progress(rows.length, rows.length);
    await ctx.log('info', `Exported ${rows.length} prices`);
    return { rows: rows.length };
  }

  private async import(ctx: JobContext<ImportPayload>): Promise<ImportReport> {
    const { dryRun } = ctx.job.payload;
    const { records } = await readRecords(ctx, ['sku', 'currency', 'amount']);
    const report = newReport(dryRun, records.length);
    const outcomes = new OutcomeCollector(!!ctx.job.payload.sessionId);
    const skus = [...new Set(records.map((r) => r.sku).filter(Boolean))] as string[];
    const known = new Set<string>();
    for (let i = 0; i < skus.length; i += 1000) {
      const rows = await this.db.selectFrom('variants').select('sku').where('sku', 'in', skus.slice(i, i + 1000)).execute();
      for (const r of rows) known.add(r.sku);
    }
    // Validate everything first; only valid rows are written.
    const valid: Array<{ sku: string; currency: string; amount: string; compareAtAmount: string | null }> = [];
    const seen = new Map<string, number>();
    for (const [i, rec] of records.entries()) {
      const line = i + 2;
      const sku = rec.sku ?? '';
      if (!sku) {
        addError(report, line, '', 'sku is empty', outcomes, 'sku');
        continue;
      }
      if (!known.has(sku)) {
        addError(report, line, sku, `Unknown SKU ${sku}`, outcomes, 'sku');
        continue;
      }
      const n = normalisePrice({ currency: rec.currency ?? '', amount: rec.amount ?? '', compareAtAmount: rec.compare_at_amount || null });
      if (typeof n === 'string') {
        addError(report, line, sku, n, outcomes, /compare/i.test(n) ? 'compare_at_amount' : /currency/i.test(n) ? 'currency' : 'amount');
        continue;
      }
      const k = `${sku}|${n.currency}`;
      if (seen.has(k)) {
        addError(report, line, sku, `Duplicate ${n.currency} price (also on row ${seen.get(k)})`, outcomes, 'currency');
        continue;
      }
      seen.set(k, line);
      valid.push({ sku, currency: n.currency, amount: n.amount, compareAtAmount: n.compareAt });
      outcomes.set(line, 'updated');
    }
    await ctx.progress(0, valid.length);
    if (!dryRun && valid.length) {
      // Remember what each price was, so the batch can be rolled back.
      const before: Array<{ sku: string; currency: string; before: { amount: string; compareAtAmount: string | null } | null }> = [];
      for (let i = 0; i < valid.length; i += 1000) {
        const chunk = valid.slice(i, i + 1000);
        const rows = await this.db
          .selectFrom('prices')
          .innerJoin('variants', 'variants.id', 'prices.variant_id')
          .select(['variants.sku', 'prices.currency', 'prices.amount', 'prices.compare_at_amount'])
          .where('prices.price_list', '=', DEFAULT_PRICE_LIST)
          .where('variants.sku', 'in', [...new Set(chunk.map((c) => c.sku))])
          .execute();
        for (const v of chunk) {
          const r = rows.find((x) => x.sku === v.sku && x.currency === v.currency);
          before.push({ sku: v.sku, currency: v.currency, before: r ? { amount: formatMoney(r.amount)!, compareAtAmount: formatMoney(r.compare_at_amount) } : null });
        }
      }
      report.undoKey = await this.jobs.saveFile('imports/undo', `${ctx.job.id}.json`, JSON.stringify({ kind: 'prices', prices: before }));
      for (let i = 0; i < valid.length; i += PRICE_CHUNK) {
        const chunk = valid.slice(i, i + PRICE_CHUNK);
        await this.prices.batchUpsert(ctx.actor, chunk);
        await ctx.progress(i + chunk.length);
      }
    }
    report.updated = valid.length;
    await ctx.progress(valid.length);
    await ctx.log(report.failed ? 'warn' : 'info', `Prices ${dryRun ? 'valid' : 'saved'} ${valid.length}, failed ${report.failed}`);
    if (ctx.job.payload.sessionId) {
      await this.sessions.recordOutcomes(ctx.job.payload.sessionId, ctx.job.id, dryRun, ctx.job.payload.sourceRows ?? [], outcomes.byLine);
    }
    return report;
  }
}
