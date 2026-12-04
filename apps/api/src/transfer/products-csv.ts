import { Inject, Injectable } from '@nestjs/common';
import { readFile } from 'node:fs/promises';
import { DATABASE, type Database } from '../db/database.js';
import type { Executor } from '../audit/audit.service.js';
import { ApiError } from '../common/errors.js';
import { parseJson } from '../common/json.js';
import { toAttributeDef, type AttributeDef } from '../catalog/attribute-values.js';
import { ProductsService, type ProductOption } from '../catalog/products.service.js';
import type { JobContext, JobHandler } from '../jobs/jobs.types.js';
import { PermanentJobError } from '../jobs/jobs.types.js';
import { csvRecords, toCsv } from './csv.js';

/**
 * Product CSV: one row per variant (a product without variants has one row
 * with an empty sku). Product columns repeat on each row of the product.
 *
 *   product_code, name, brand, category_code, description,
 *   sku, variant_title, barcode, weight_grams,
 *   option:<Name>...   variant option values; the header names the option
 *   attr:<code>...     attribute values (multi-select "a|b", measure "12.5 kg")
 *
 * Import rules: rows are grouped by product_code and each product is applied in
 * its own transaction (all of its rows or none). Empty cells leave existing
 * values unchanged. Imports change drafts only; publishing stays a separate step.
 */
export const PRODUCT_COLUMNS = [
  'product_code',
  'name',
  'brand',
  'category_code',
  'description',
  'sku',
  'variant_title',
  'barcode',
  'weight_grams',
];

export type ImportMode = 'upsert' | 'create_only' | 'update_only';

export interface ImportPayload {
  fileKey: string;
  filename: string;
  mode: ImportMode;
  dryRun: boolean;
}

export interface RowError {
  row: number;
  key?: string;
  message: string;
}

export interface ImportReport {
  dryRun: boolean;
  rows: number;
  created: number;
  updated: number;
  skipped: number;
  failed: number;
  errors: RowError[];
  [extra: string]: unknown;
}

const MAX_ROWS = 50_000;
const MAX_ERRORS = 1000;

class DryRunRollback extends Error {}

export function formatAttribute(def: AttributeDef, value: unknown): string {
  if (value === null || value === undefined) return '';
  switch (def.type) {
    case 'enum_multi':
      return (value as string[]).join('|');
    case 'boolean':
      return value ? 'true' : 'false';
    case 'measure': {
      const m = value as { amount: number; unit: string };
      return `${m.amount} ${m.unit}`;
    }
    default:
      return String(value);
  }
}

/** Parse a CSV cell into the API value for the attribute type (validation happens in the service). */
export function parseAttribute(def: AttributeDef, cell: string): unknown {
  switch (def.type) {
    case 'number': {
      const n = Number(cell);
      if (!Number.isFinite(n)) throw new Error(`${def.code}: "${cell}" is not a number`);
      return n;
    }
    case 'boolean': {
      const v = cell.toLowerCase();
      if (['true', '1', 'yes', 'y', '是'].includes(v)) return true;
      if (['false', '0', 'no', 'n', '否'].includes(v)) return false;
      throw new Error(`${def.code}: "${cell}" is not true/false`);
    }
    case 'enum_multi':
      return cell.split('|').map((s) => s.trim()).filter(Boolean);
    case 'measure': {
      const m = /^(-?\d+(?:\.\d+)?)\s*(\S+)?$/.exec(cell);
      if (!m) throw new Error(`${def.code}: "${cell}" should look like "12.5 kg"`);
      return { amount: Number(m[1]), unit: m[2] ?? def.unit };
    }
    default:
      return cell;
  }
}

export function errorMessage(e: unknown): string {
  if (e instanceof ApiError) {
    const body = e.getResponse() as { error: { message: string; details?: any } };
    const d = body.error.details;
    const extra = d?.attributes
      ? Object.entries(d.attributes).map(([k, v]) => `${k}: ${v}`).join('; ')
      : d?.missing
        ? d.missing.join(', ')
        : d?.skus
          ? d.skus.join(', ')
          : '';
    return extra ? `${body.error.message} (${extra})` : body.error.message;
  }
  if ((e as { code?: string }).code === 'ER_DUP_ENTRY') return 'Duplicate unique value';
  return e instanceof Error ? e.message : String(e);
}

@Injectable()
export class ProductsCsv {
  constructor(
    @Inject(DATABASE) private readonly db: Database,
    private readonly products: ProductsService,
  ) {}

  // ----------------------------------------------------------------- export

  exportHandler(): JobHandler<{ status?: string; categoryId?: string }> {
    return {
      type: 'export.products',
      maxAttempts: 2,
      run: (ctx) => this.export(ctx),
    };
  }

  private async export(ctx: JobContext<{ status?: string; categoryId?: string }>) {
    let query = this.db.selectFrom('products').select('id').orderBy('code');
    const { status, categoryId } = ctx.job.payload;
    if (status) query = query.where('status', '=', status);
    else query = query.where('status', '!=', 'archived');
    if (categoryId) {
      const cat = await this.db.selectFrom('categories').select('path').where('id', '=', categoryId).executeTakeFirst();
      if (!cat) throw new PermanentJobError('Unknown category');
      query = query.where('category_id', 'in', (eb) =>
        eb.selectFrom('categories').select('id').where('path', 'like', `${cat.path}%`),
      );
    }
    const ids = (await query.execute()).map((r) => r.id);
    await ctx.progress(0, ids.length);

    const categories = new Map(
      (await this.db.selectFrom('categories').select(['id', 'code']).execute()).map((c) => [c.id, c.code]),
    );
    const optionNames: string[] = [];
    const attrCodes: string[] = [];
    const data: Array<{ base: unknown[]; options: Record<string, string>; attrs: Record<string, string> }> = [];
    const defs = new Map<string, AttributeDef>();

    for (const [i, id] of ids.entries()) {
      const p = await this.products.get(id);
      const attrs: Record<string, string> = {};
      for (const a of p.attributes) {
        defs.set(a.code, a);
        const v = formatAttribute(a, a.value);
        if (v !== '') attrs[a.code] = v;
        if (!attrCodes.includes(a.code)) attrCodes.push(a.code);
      }
      for (const o of p.options as ProductOption[]) if (!optionNames.includes(o.name)) optionNames.push(o.name);
      const productCols = [p.code, p.name, p.brand ?? '', p.categoryId ? categories.get(p.categoryId) ?? '' : '', p.description ?? ''];
      const variants = p.variants.filter((v) => v.status === 'active');
      if (!variants.length) data.push({ base: [...productCols, '', '', '', ''], options: {}, attrs });
      for (const v of variants) {
        data.push({
          base: [...productCols, v.sku, v.title, v.barcode ?? '', v.weightGrams ?? ''],
          options: v.optionValues,
          attrs,
        });
      }
      await ctx.progress(i + 1);
    }
    const header = [...PRODUCT_COLUMNS, ...optionNames.map((o) => `option:${o}`), ...attrCodes.map((c) => `attr:${c}`)];
    const rows = data.map((d) => [
      ...d.base,
      ...optionNames.map((o) => d.options[o] ?? ''),
      ...attrCodes.map((c) => d.attrs[c] ?? ''),
    ]);
    await ctx.writeOutput('products.csv', toCsv(header, rows));
    await ctx.progress(ids.length, ids.length);
    await ctx.log('info', `Exported ${ids.length} products in ${rows.length} rows`);
    return { products: ids.length, rows: rows.length };
  }

  // ----------------------------------------------------------------- import

  importHandler(): JobHandler<ImportPayload> {
    return { type: 'import.products', maxAttempts: 2, run: (ctx) => this.import(ctx) };
  }

  private async import(ctx: JobContext<ImportPayload>): Promise<ImportReport> {
    const { mode, dryRun } = ctx.job.payload;
    let parsed;
    try {
      parsed = csvRecords(await readFile(ctx.filePath(ctx.job.payload.fileKey), 'utf8'));
    } catch (e) {
      throw new PermanentJobError(`Cannot read CSV: ${(e as Error).message}`);
    }
    const { header, records } = parsed;
    if (!header.includes('product_code')) throw new PermanentJobError('Missing required column product_code');
    if (records.length > MAX_ROWS) throw new PermanentJobError(`At most ${MAX_ROWS} rows per import`);
    const unknownCols = header.filter(
      (h) => !PRODUCT_COLUMNS.includes(h) && !h.startsWith('option:') && !h.startsWith('attr:') && h !== 'status',
    );
    if (unknownCols.length) await ctx.log('warn', `Ignoring unknown columns: ${unknownCols.join(', ')}`);

    const attrCodes = header.filter((h) => h.startsWith('attr:')).map((h) => h.slice(5));
    const defs = new Map(
      (attrCodes.length ? await this.db.selectFrom('attributes').selectAll().where('code', 'in', attrCodes).execute() : []).map(
        (r) => [r.code, toAttributeDef(r)],
      ),
    );
    const missingAttrs = attrCodes.filter((c) => !defs.has(c));
    const categories = new Map(
      (await this.db.selectFrom('categories').select(['id', 'code', 'archived_at']).execute()).map((c) => [c.code, c]),
    );
    const optionCols = header.filter((h) => h.startsWith('option:'));

    // Group rows by product, remembering CSV line numbers (header is line 1).
    const groups = new Map<string, Array<{ line: number; rec: Record<string, string> }>>();
    const report: ImportReport = { dryRun, rows: records.length, created: 0, updated: 0, skipped: 0, failed: 0, errors: [], variantsCreated: 0, variantsUpdated: 0 };
    const fail = (line: number, key: string, message: string) => {
      report.failed++;
      if (report.errors.length < MAX_ERRORS) report.errors.push({ row: line, key, message });
    };
    records.forEach((rec, i) => {
      const code = rec.product_code ?? '';
      if (!code) return fail(i + 2, '', 'product_code is empty');
      if (!groups.has(code)) groups.set(code, []);
      groups.get(code)!.push({ line: i + 2, rec });
    });
    await ctx.progress(0, groups.size);
    await ctx.log('info', `${records.length} rows, ${groups.size} products${dryRun ? ' (dry run: nothing will be saved)' : ''}`);

    let done = 0;
    for (const [code, rows] of groups) {
      const lines = rows.map((r) => r.line);
      try {
        const outcome = await this.db.transaction().execute(async (trx) => {
          const result = await this.importProduct(trx, ctx, code, rows, { mode, defs, missingAttrs, categories, optionCols });
          if (dryRun) throw new DryRunRollback(JSON.stringify(result));
          return result;
        });
        this.count(report, outcome);
      } catch (e) {
        if (e instanceof DryRunRollback) this.count(report, JSON.parse(e.message));
        else if (e instanceof SkipProduct) {
          report.skipped += 1;
          if (report.errors.length < MAX_ERRORS) report.errors.push({ row: lines[0]!, key: code, message: e.message });
        } else {
          report.failed += 1;
          if (report.errors.length < MAX_ERRORS) {
            report.errors.push({ row: lines[0]!, key: code, message: `${errorMessage(e)} (rows ${lines.join(', ')})` });
          }
        }
      }
      await ctx.progress(++done);
    }
    await ctx.log(
      report.failed ? 'warn' : 'info',
      `Products created ${report.created}, updated ${report.updated}, skipped ${report.skipped}, failed ${report.failed}`,
    );
    return report;
  }

  private count(report: ImportReport, o: { created: boolean; variantsCreated: number; variantsUpdated: number }) {
    if (o.created) report.created++;
    else report.updated++;
    (report.variantsCreated as number) += o.variantsCreated;
    (report.variantsUpdated as number) += o.variantsUpdated;
  }

  private async importProduct(
    trx: Executor,
    ctx: JobContext<ImportPayload>,
    code: string,
    rows: Array<{ line: number; rec: Record<string, string> }>,
    env: {
      mode: ImportMode;
      defs: Map<string, AttributeDef>;
      missingAttrs: string[];
      categories: Map<string, { id: string; code: string; archived_at: Date | null }>;
      optionCols: string[];
    },
  ) {
    const first = (col: string) => rows.map((r) => r.rec[col] ?? '').find((v) => v !== '') ?? '';
    const existing = await trx.selectFrom('products').select(['id', 'options']).where('code', '=', code).executeTakeFirst();
    if (existing && env.mode === 'create_only') throw new SkipProduct('Product exists (create_only)');
    if (!existing && env.mode === 'update_only') throw new SkipProduct('Product not found (update_only)');

    let categoryId: string | null | undefined;
    const catCode = first('category_code');
    if (catCode) {
      const cat = env.categories.get(catCode);
      if (!cat) throw new Error(`Unknown category_code "${catCode}"`);
      categoryId = cat.id;
    }

    const attributes: Record<string, unknown> = {};
    for (const [codeKey, def] of env.defs) {
      const cell = first(`attr:${codeKey}`);
      if (cell !== '') attributes[codeKey] = parseAttribute(def, cell);
    }
    if (env.missingAttrs.some((c) => first(`attr:${c}`) !== '')) {
      throw new Error(`Unknown attributes: ${env.missingAttrs.join(', ')}`);
    }

    // Options: existing options plus any new values found in this product's rows.
    const options: ProductOption[] = parseJson<ProductOption[]>(existing?.options, []).map((o) => ({ ...o, values: [...o.values] }));
    for (const col of env.optionCols) {
      const name = col.slice(7);
      const values = [...new Set(rows.map((r) => r.rec[col] ?? '').filter(Boolean))];
      if (!values.length) continue;
      let opt = options.find((o) => o.name === name);
      if (!opt) options.push((opt = { name, values: [] }));
      for (const v of values) if (!opt.values.includes(v)) opt.values.push(v);
    }

    const name = first('name');
    const fields = {
      ...(name && { name }),
      ...(first('brand') && { brand: first('brand') }),
      ...(categoryId !== undefined && { categoryId }),
      ...(first('description') && { description: first('description') }),
      ...(options.length && { options }),
      // Attributes are applied after a category change so the new template is used.
    };
    let productId: string;
    let created = false;
    if (existing) {
      productId = existing.id;
      await this.products.update(ctx.actor, productId, null, fields, trx);
    } else {
      if (!name) throw new Error('name is required for a new product');
      productId = (await this.products.create(ctx.actor, { code, ...fields, name }, trx)).id;
      created = true;
    }
    if (Object.keys(attributes).length) await this.products.update(ctx.actor, productId, null, { attributes }, trx);

    let variantsCreated = 0;
    let variantsUpdated = 0;
    for (const { line, rec } of rows) {
      const sku = rec.sku ?? '';
      if (!sku) continue;
      const optionValues: Record<string, string> = {};
      for (const col of env.optionCols) if (rec[col]) optionValues[col.slice(7)] = rec[col]!;
      const weight = rec.weight_grams ? Number(rec.weight_grams) : undefined;
      if (weight !== undefined && (!Number.isInteger(weight) || weight < 0)) {
        throw new Error(`Row ${line}: weight_grams must be a non-negative integer`);
      }
      const v = await trx.selectFrom('variants').select(['id', 'product_id']).where('sku', '=', sku).executeTakeFirst();
      try {
        if (v) {
          if (v.product_id !== productId) throw new Error(`SKU ${sku} belongs to another product`);
          await this.products.updateVariant(
            ctx.actor,
            v.id,
            {
              ...(rec.variant_title && { title: rec.variant_title }),
              ...(rec.barcode && { barcode: rec.barcode }),
              ...(weight !== undefined && { weightGrams: weight }),
              ...(Object.keys(optionValues).length && { optionValues }),
            },
            trx,
          );
          variantsUpdated++;
        } else {
          await this.products.addVariant(
            ctx.actor,
            productId,
            {
              sku,
              title: rec.variant_title || undefined,
              optionValues,
              barcode: rec.barcode || null,
              weightGrams: weight ?? null,
            },
            trx,
          );
          variantsCreated++;
        }
      } catch (e) {
        throw new Error(`Row ${line} (${sku}): ${errorMessage(e)}`);
      }
    }
    return { created, variantsCreated, variantsUpdated };
  }
}

class SkipProduct extends Error {}
