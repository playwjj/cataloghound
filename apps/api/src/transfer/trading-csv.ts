import { Inject, Injectable } from '@nestjs/common';
import { readFile } from 'node:fs/promises';
import { DATABASE, type Database } from '../db/database.js';
import { ACTIONS, REASONS, type Action } from '../inventory/actions.js';
import { InventoryService } from '../inventory/inventory.service.js';
import { formatMoney } from '../pricing/money.js';
import { DEFAULT_PRICE_LIST, normalisePrice, PricesService } from '../pricing/prices.service.js';
import type { JobContext, JobHandler } from '../jobs/jobs.types.js';
import { PermanentJobError } from '../jobs/jobs.types.js';
import { csvRecords, toCsv } from './csv.js';
import { errorMessage, type ImportPayload, type ImportReport } from './products-csv.js';

const MAX_ROWS = 50_000;
const MAX_ERRORS = 1000;
const PRICE_CHUNK = 1000;

async function readRecords(ctx: JobContext<ImportPayload>, required: string[]) {
  let parsed;
  try {
    parsed = csvRecords(await readFile(ctx.filePath(ctx.job.payload.fileKey), 'utf8'));
  } catch (e) {
    throw new PermanentJobError(`Cannot read CSV: ${(e as Error).message}`);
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

function addError(report: ImportReport, row: number, key: string, message: string) {
  report.failed++;
  if (report.errors.length < MAX_ERRORS) report.errors.push({ row, key, message });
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
  ) {}

  exportHandler(): JobHandler<{ locationId?: string }> {
    return { type: 'export.inventory', maxAttempts: 2, run: (ctx) => this.export(ctx) };
  }

  importHandler(): JobHandler<ImportPayload> {
    return { type: 'import.inventory', maxAttempts: 2, run: (ctx) => this.import(ctx) };
  }

  private async export(ctx: JobContext<{ locationId?: string }>) {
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
    await ctx.writeOutput(
      'inventory.csv',
      toCsv(
        header,
        rows.map((r) => [r.sku, r.product_code, r.location_code, r.on_hand, r.available, r.committed, r.incoming, r.unavailable].map(String)),
      ),
    );
    await ctx.progress(rows.length, rows.length);
    await ctx.log('info', `Exported ${rows.length} inventory levels`);
    return { rows: rows.length };
  }

  private async import(ctx: JobContext<ImportPayload>): Promise<ImportReport> {
    const { dryRun } = ctx.job.payload;
    const { records } = await readRecords(ctx, ['sku', 'location_code', 'quantity|on_hand']);
    const report = newReport(dryRun, records.length);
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
      if (!sku) problem = 'sku is empty';
      else if (!known.has(sku)) problem = `Unknown SKU ${sku}`;
      else if (!locationId) problem = `Unknown location_code "${rec.location_code ?? ''}"`;
      else if (!(action in ACTIONS) || action === 'transfer') problem = `Unsupported action "${action}"`;
      else if (qtyCell === '' || !Number.isInteger(quantity)) problem = `quantity "${qtyCell}" is not an integer`;
      else if (rec.reason && !(REASONS as readonly string[]).includes(rec.reason)) problem = `Unknown reason "${rec.reason}"`;
      if (problem) {
        addError(report, line, sku, problem);
      } else if (dryRun) {
        report.updated++;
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
          if (m.changes.length) report.updated++;
          else report.skipped++;
        } catch (e) {
          addError(report, line, sku, errorMessage(e));
        }
      }
      if (i % 50 === 49) await ctx.progress(i + 1);
    }
    await ctx.progress(records.length);
    await ctx.log(
      report.failed ? 'warn' : 'info',
      `Inventory rows applied ${report.updated}, unchanged ${report.skipped}, failed ${report.failed}`,
    );
    return report;
  }
}

/** Prices CSV:  sku, currency, amount, compare_at_amount (default price list). */
@Injectable()
export class PricesCsv {
  constructor(
    @Inject(DATABASE) private readonly db: Database,
    private readonly prices: PricesService,
  ) {}

  exportHandler(): JobHandler<{ currency?: string }> {
    return { type: 'export.prices', maxAttempts: 2, run: (ctx) => this.export(ctx) };
  }

  importHandler(): JobHandler<ImportPayload> {
    return { type: 'import.prices', maxAttempts: 2, run: (ctx) => this.import(ctx) };
  }

  private async export(ctx: JobContext<{ currency?: string }>) {
    let query = this.db
      .selectFrom('prices')
      .innerJoin('variants', 'variants.id', 'prices.variant_id')
      .select(['variants.sku', 'prices.currency', 'prices.amount', 'prices.compare_at_amount'])
      .where('prices.price_list', '=', DEFAULT_PRICE_LIST)
      .where('variants.status', '=', 'active');
    if (ctx.job.payload.currency) query = query.where('prices.currency', '=', ctx.job.payload.currency.toUpperCase());
    const rows = await query.orderBy('variants.sku').orderBy('prices.currency').execute();
    await ctx.writeOutput(
      'prices.csv',
      toCsv(
        ['sku', 'currency', 'amount', 'compare_at_amount'],
        rows.map((r) => [r.sku, r.currency, formatMoney(r.amount) ?? '', formatMoney(r.compare_at_amount) ?? '']),
      ),
    );
    await ctx.progress(rows.length, rows.length);
    await ctx.log('info', `Exported ${rows.length} prices`);
    return { rows: rows.length };
  }

  private async import(ctx: JobContext<ImportPayload>): Promise<ImportReport> {
    const { dryRun } = ctx.job.payload;
    const { records } = await readRecords(ctx, ['sku', 'currency', 'amount']);
    const report = newReport(dryRun, records.length);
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
        addError(report, line, '', 'sku is empty');
        continue;
      }
      if (!known.has(sku)) {
        addError(report, line, sku, `Unknown SKU ${sku}`);
        continue;
      }
      const n = normalisePrice({ currency: rec.currency ?? '', amount: rec.amount ?? '', compareAtAmount: rec.compare_at_amount || null });
      if (typeof n === 'string') {
        addError(report, line, sku, n);
        continue;
      }
      const k = `${sku}|${n.currency}`;
      if (seen.has(k)) {
        addError(report, line, sku, `Duplicate ${n.currency} price (also on row ${seen.get(k)})`);
        continue;
      }
      seen.set(k, line);
      valid.push({ sku, currency: n.currency, amount: n.amount, compareAtAmount: n.compareAt });
    }
    await ctx.progress(0, valid.length);
    if (!dryRun) {
      for (let i = 0; i < valid.length; i += PRICE_CHUNK) {
        const chunk = valid.slice(i, i + PRICE_CHUNK);
        await this.prices.batchUpsert(ctx.actor, chunk);
        await ctx.progress(i + chunk.length);
      }
    }
    report.updated = valid.length;
    await ctx.progress(valid.length);
    await ctx.log(report.failed ? 'warn' : 'info', `Prices ${dryRun ? 'valid' : 'saved'} ${valid.length}, failed ${report.failed}`);
    return report;
  }
}
