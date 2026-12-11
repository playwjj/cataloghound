import { Inject, Injectable } from '@nestjs/common';
import { readFile } from 'node:fs/promises';
import { SettingsService } from '../settings/settings.service.js';
import { PricesService } from '../pricing/prices.service.js';
import { formatMoney } from '../pricing/money.js';
import { decode, readSpreadsheet } from './sheet.js';
import { ImportSessionsService, type RowOutcome } from './sessions.js';
import { DATABASE, type Database } from '../db/database.js';
import type { Executor } from '../audit/audit.service.js';
import { ApiError } from '../common/errors.js';
import { parseJson } from '../common/json.js';
import { toAttributeDef, type AttributeDef } from '../catalog/attribute-values.js';
import { ProductsService, type ProductOption } from '../catalog/products.service.js';
import type { JobContext, JobHandler } from '../jobs/jobs.types.js';
import { PermanentJobError } from '../jobs/jobs.types.js';
import { csvRecords, toCsv } from './csv.js';
import { writeXlsx } from './xlsx.js';
import { JobsService } from '../jobs/jobs.service.js';
import { MediaService } from '../catalog/media.service.js';
import { CollectionsService } from '../collections/collections.service.js';
import { shopifyRows, SHOPIFY_HEADER, wooRows, WOO_HEADER, type ExportProduct } from './platform-export.js';

/**
 * Product CSV: one row per variant (a product without variants has one row
 * with an empty sku). Product columns repeat on each row of the product.
 *
 *   product_code, name, brand, category_code, description,
 *   sku, variant_title, barcode, weight_grams,
 *   option:<Name>...   variant option values; the header names the option
 *   attr:<code>...     attribute values (multi-select "a|b", measure "12.5 kg")
 *   seo_title, seo_description            optional (v3.1)
 *   name@<lang>, description@<lang>, seo_title@<lang>, seo_description@<lang>
 *                      optional translations (v3.1), e.g. name@fr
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
  'price',
  'compare_at_price',
];

/** Optional content columns (v3.1): SEO fields, and translations as <field>@<language>. */
export const SEO_COLUMNS = ['seo_title', 'seo_description'];
const LOCALIZED_COLUMN = /^(name|description|seo_title|seo_description)@([A-Za-z]{2,3}(?:-[A-Za-z0-9]{1,8})*)$/;
const LOCALIZED_KEY = { name: 'name', description: 'description', seo_title: 'seoTitle', seo_description: 'seoDescription' } as const;
export function localizedColumn(h: string): { field: keyof typeof LOCALIZED_KEY; locale: string } | null {
  const m = LOCALIZED_COLUMN.exec(h);
  return m ? { field: m[1] as keyof typeof LOCALIZED_KEY, locale: m[2]! } : null;
}

export type ImportMode = 'upsert' | 'create_only' | 'update_only';

export interface ProductExportPayload {
  status?: string;
  categoryId?: string;
  collectionId?: string;
  format?: string;
  /** generic (our columns), shopify or woocommerce (their product CSV). */
  template?: string;
  /** Price currency for platform templates (default: library default). */
  currency?: string;
  /** Generic format: columns to include ("options" / "attributes" for those groups). */
  columns?: string[];
}

const PRODUCT_NOTES: Record<string, string> = {
  product_code: 'Required. Unique product code; rows with the same code belong to one product',
  name: 'Product name (required for new products)',
  brand: 'Brand',
  category_code: 'Category code from the library',
  description: 'Description (HTML allowed)',
  sku: 'Variant SKU, unique across the library; empty = product without variants',
  variant_title: 'Variant title',
  barcode: 'Barcode (EAN/UPC), kept as text',
  weight_grams: 'Weight in grams (whole number)',
  price: 'Price in the library default currency (import only)',
  compare_at_price: 'Compare-at price in the library default currency (import only)',
  seo_title: 'Search-engine title',
  seo_description: 'Search-engine description',
};

export interface ImportPayload {
  fileKey: string;
  filename: string;
  mode: ImportMode;
  dryRun: boolean;
  /** Set when the file comes from an import session: row outcomes are reported back to it. */
  sessionId?: string;
  /** Session source row of each CSV data row (line - 2). */
  sourceRows?: number[];
}

/**
 * Rows of an uploaded import file: CSV, or the first sheet of an .xlsx
 * (header in the first row). Import sessions always hand over canonical CSV.
 */
export async function loadRecords(ctx: JobContext<ImportPayload>) {
  const path = ctx.filePath(ctx.job.payload.fileKey);
  const name = ctx.job.payload.filename ?? '';
  if (/\.xlsx$/i.test(name)) {
    const [sheet] = await readSpreadsheet(name, await readFile(path));
    const rows = (sheet?.rows ?? []).filter((r) => r.some((c) => c !== ''));
    if (!rows.length) return { header: [] as string[], records: [] as Array<Record<string, string>> };
    const header = rows[0]!.map((h) => h.trim());
    if (new Set(header.filter(Boolean)).size !== header.filter(Boolean).length) throw new Error('Duplicate column names in header');
    return { header, records: rows.slice(1).map((r) => Object.fromEntries(header.map((h, i) => [h, (r[i] ?? '').trim()]))) };
  }
  return csvRecords(decode(await readFile(path)));
}

/** Fields whose value differs between two product snapshots, shortened for display. */
export function diffSnapshots(before: Record<string, string | null>, after: Record<string, string | null>): NonNullable<RowOutcome['changes']> {
  const short = (v: string | null | undefined) => (v === null || v === undefined || v === '' ? null : v.length > 120 ? `${v.slice(0, 117)}…` : v);
  const out: NonNullable<RowOutcome['changes']> = [];
  for (const field of new Set([...Object.keys(before), ...Object.keys(after)])) {
    const a = short(before[field]);
    const b = short(after[field]);
    if (a !== b) out.push({ field, from: a, to: b });
  }
  return out;
}

/** Collects row outcomes for an import session (by CSV line). */
export class OutcomeCollector {
  readonly byLine = new Map<number, RowOutcome>();
  constructor(readonly enabled: boolean) {}
  set(line: number, status: RowOutcome['status'], message?: string, column?: string, changes?: RowOutcome['changes']) {
    if (this.enabled) this.byLine.set(line, { status, ...(message && { message }), ...(column && { column }), ...(changes && { changes }) });
  }
}

/** Best guess of the import column an error message is about. */
export function columnOf(message: string, columns: string[]): string | undefined {
  const m = message.toLowerCase();
  const hits = columns.filter((c) => m.includes(c.toLowerCase()));
  if (hits.length) return hits.sort((a, b) => b.length - a.length)[0];
  if (/\bsku\b/i.test(message)) return 'sku';
  if (/category/i.test(message)) return 'category_code';
  if (/barcode/i.test(message)) return 'barcode';
  if (/location/i.test(message)) return 'location_code';
  if (/currency/i.test(message)) return 'currency';
  return undefined;
}

export interface RowError {
  row: number;
  key?: string;
  message: string;
  /** Import column the error is about, when known. */
  column?: string;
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

const MAX_ROWS = 100_000;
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
          : Array.isArray(d?.rows)
            ? d.rows.map((r: { sku: string; message: string }) => `${r.sku}: ${r.message}`).join('; ')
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
    private readonly prices: PricesService,
    private readonly settings: SettingsService,
    private readonly sessions: ImportSessionsService,
    private readonly jobs: JobsService,
    private readonly media: MediaService,
    private readonly collections: CollectionsService,
  ) {}

  /** What an import can change on a product, flattened to comparable strings (v3.2 check diff). */
  private async snapshot(trx: Executor, productId: string): Promise<Record<string, string | null>> {
    const p = await this.products.get(productId, trx);
    const out: Record<string, string | null> = {
      name: p.name,
      brand: p.brand,
      category: p.category?.code ?? null,
      description: p.description,
      seo_title: p.seoTitle,
      seo_description: p.seoDescription,
      status: p.status,
      options: (p.options as ProductOption[]).map((o) => `${o.name}: ${o.values.join(' / ')}`).join('; ') || null,
    };
    for (const a of p.attributes as Array<{ code: string; value: unknown }>) out[`attr:${a.code}`] = a.value === null || a.value === undefined ? null : JSON.stringify(a.value);
    for (const [locale, tr] of Object.entries(p.translations ?? {}) as unknown as Array<[string, Record<string, string | null>]>) {
      for (const [f, v] of Object.entries(tr)) out[`${f === 'seoTitle' ? 'seo_title' : f === 'seoDescription' ? 'seo_description' : f}@${locale}`] = v;
    }
    for (const v of p.variants as Array<{ sku: string; title: string; barcode: string | null; weightGrams: number | null; status: string; optionValues: Record<string, string>; prices: Array<{ currency: string; amount: string; compareAtAmount: string | null }> }>) {
      if (v.status !== 'active') continue;
      out[`${v.sku} variant_title`] = v.title;
      out[`${v.sku} options`] = Object.entries(v.optionValues ?? {}).map(([k, x]) => `${k}=${x}`).join(', ') || null;
      out[`${v.sku} barcode`] = v.barcode;
      out[`${v.sku} weight_grams`] = v.weightGrams === null ? null : String(v.weightGrams);
      for (const pr of v.prices) {
        out[`${v.sku} price ${pr.currency}`] = pr.amount;
        out[`${v.sku} compare_at_price ${pr.currency}`] = pr.compareAtAmount;
      }
    }
    return out;
  }

  // ----------------------------------------------------------------- export

  exportHandler(): JobHandler<ProductExportPayload> {
    return {
      type: 'export.products',
      maxAttempts: 2,
      run: (ctx) => this.export(ctx),
    };
  }

  private async export(ctx: JobContext<ProductExportPayload>) {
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
    let ids = (await query.execute()).map((r) => r.id);
    if (ctx.job.payload.collectionId) {
      const c = await this.db.selectFrom('collections').selectAll().where('id', '=', ctx.job.payload.collectionId).executeTakeFirst();
      if (!c) throw new PermanentJobError('Unknown collection');
      const members = new Set(await this.collections.memberIds(c));
      ids = ids.filter((id) => members.has(id));
    }
    if (ctx.job.payload.template === 'shopify' || ctx.job.payload.template === 'woocommerce') return this.exportTemplate(ctx, ids);
    await ctx.progress(0, ids.length);

    const categories = new Map(
      (await this.db.selectFrom('categories').select(['id', 'code']).execute()).map((c) => [c.id, c.code]),
    );
    const optionNames: string[] = [];
    const attrCodes: string[] = [];
    const data: Array<{ base: unknown[]; options: Record<string, string>; attrs: Record<string, string>; content: Record<string, string> }> = [];
    const defs = new Map<string, AttributeDef>();
    const { defaultCurrency: currency, contentLocales } = await this.settings.get();
    const contentCols = new Set<string>();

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
      const content: Record<string, string> = {};
      if (p.seoTitle) content.seo_title = p.seoTitle;
      if (p.seoDescription) content.seo_description = p.seoDescription;
      for (const [locale, tr] of Object.entries(p.translations)) {
        if (!contentLocales.includes(locale)) continue;
        for (const [col, key] of Object.entries(LOCALIZED_KEY)) {
          const v = tr[key as keyof typeof tr];
          if (v) content[`${col}@${locale}`] = v;
        }
      }
      for (const k of Object.keys(content)) contentCols.add(k);
      const productCols = [p.code, p.name, p.brand ?? '', p.categoryId ? categories.get(p.categoryId) ?? '' : '', p.description ?? ''];
      const variants = p.variants.filter((v) => v.status === 'active');
      if (!variants.length) data.push({ base: [...productCols, '', '', '', '', '', ''], options: {}, attrs, content });
      const priceMap = await this.prices.forVariants(variants.map((v) => v.id));
      for (const v of variants) {
        const price = (priceMap.get(v.id) ?? []).find((x) => x.currency === currency);
        data.push({
          base: [
            ...productCols,
            v.sku,
            v.title,
            v.barcode ?? '',
            v.weightGrams ?? '',
            price ? formatMoney(price.amount) : '',
            price?.compareAtAmount ? formatMoney(price.compareAtAmount) : '',
          ],
          options: v.optionValues,
          attrs,
          content,
        });
      }
      await ctx.progress(i + 1);
    }
    // SEO and translation columns only when some product has them: main fields first, then by language.
    const order = ['seo_title', 'seo_description', ...contentLocales.flatMap((l) => Object.keys(LOCALIZED_KEY).map((c) => `${c}@${l}`))];
    const extraCols = order.filter((c) => contentCols.has(c));
    const fullHeader = [...PRODUCT_COLUMNS, ...extraCols, ...optionNames.map((o) => `option:${o}`), ...attrCodes.map((c) => `attr:${c}`)];
    const fullRows = data.map((d) => [
      ...d.base,
      ...extraCols.map((c) => d.content[c] ?? ''),
      ...optionNames.map((o) => d.options[o] ?? ''),
      ...attrCodes.map((c) => d.attrs[c] ?? ''),
    ]);
    // Chosen columns only (product_code always, so the file can be imported back).
    const wanted = ctx.job.payload.columns?.length ? new Set(['product_code', ...ctx.job.payload.columns]) : null;
    const keep = fullHeader
      .map((h, i) =>
        !wanted ||
        wanted.has(h) ||
        (h.startsWith('option:') && wanted.has('options')) ||
        (h.startsWith('attr:') && wanted.has('attributes')) ||
        (SEO_COLUMNS.includes(h) && wanted.has('seo')) ||
        (localizedColumn(h) && wanted.has('translations'))
          ? i
          : -1,
      )
      .filter((i) => i >= 0);
    const header = keep.map((i) => fullHeader[i]!);
    const rows = fullRows.map((r) => keep.map((i) => r[i]));
    if (ctx.job.payload.format === 'xlsx') {
      await ctx.writeOutput(
        'products.xlsx',
        await writeXlsx({
          sheetName: 'Products',
          header,
          rows,
          textColumns: header.map((h, i) => (['product_code', 'category_code', 'sku', 'barcode'].includes(h) || h.startsWith('option:') ? i : -1)).filter((i) => i >= 0),
          notes: Object.fromEntries(header.map((h, i) => [i, PRODUCT_NOTES[h] ?? (h.startsWith('option:') ? 'Variant option value; the column names the option' : h.startsWith('attr:') ? 'Attribute value (multi-select a|b, measure "12.5 kg")' : localizedColumn(h) ? `Translation (${localizedColumn(h)!.locale}); empty = not translated` : '')]).filter(([, n]) => n)),
          instructions: [
            ['Column', 'Meaning'],
            ...PRODUCT_COLUMNS.map((c) => [c, PRODUCT_NOTES[c] ?? '']),
            ['option:<Name>', 'Variant option value; the column names the option (e.g. option:Size)'],
            ['attr:<code>', 'Attribute value; multi-select "a|b", measure "12.5 kg"'],
            ['seo_title / seo_description', 'Search-engine title and description (optional)'],
            ['name@<language> …', 'Translation of name, description, seo_title or seo_description into a content language, e.g. name@fr (optional)'],
            ['', 'One row per variant; product columns repeat. Empty cells leave existing values unchanged. Codes are stored as text - keep them that way so leading zeros survive.'],
          ],
        }),
      );
    } else await ctx.writeOutput('products.csv', toCsv(header, rows));
    await ctx.progress(ids.length, ids.length);
    await ctx.log('info', `Exported ${ids.length} products in ${rows.length} rows`);
    return { products: ids.length, rows: rows.length };
  }

  /** Shopify / WooCommerce product CSV (their importers take CSV only). */
  private async exportTemplate(ctx: JobContext<ProductExportPayload>, ids: string[]) {
    const template = ctx.job.payload.template!;
    const currency = (ctx.job.payload.currency || (await this.settings.get()).defaultCurrency).toUpperCase();
    const categories = new Map((await this.db.selectFrom('categories').select(['id', 'name', 'path']).execute()).map((c) => [c.id, c]));
    const products: ExportProduct[] = [];
    let missingImages = 0;
    await ctx.progress(0, ids.length);
    for (const [i, id] of ids.entries()) {
      const p = await this.products.get(id);
      const cat = p.categoryId ? categories.get(p.categoryId) : undefined;
      const images: ExportProduct['images'] = [];
      for (const m of [...p.media].filter((m) => m.mimeType.startsWith('image/')).sort((a, b) => Number(b.isPrimary) - Number(a.isPrimary) || a.position - b.position)) {
        const url = this.media.signedUrl(m.assetId, m.filename);
        if (url) images.push({ url, alt: m.alt });
        else missingImages++;
      }
      products.push({
        code: p.code,
        name: p.name,
        brand: p.brand,
        description: p.description,
        status: p.status,
        published: !!p.publishedVersion,
        categoryPath: cat ? cat.path.split('/').filter(Boolean).map((cid) => categories.get(cid)?.name ?? '').filter(Boolean) : [],
        options: p.options,
        images,
        variants: p.variants
          .filter((v) => v.status === 'active')
          .map((v) => {
            const price = v.prices.find((x) => x.currency === currency);
            return {
              sku: v.sku,
              title: v.title,
              optionValues: v.optionValues,
              barcode: v.barcode,
              weightGrams: v.weightGrams,
              price: price ? formatMoney(price.amount) : null,
              compareAtPrice: price?.compareAtAmount ? formatMoney(price.compareAtAmount) : null,
            };
          }),
      });
      await ctx.progress(i + 1);
    }
    if (missingImages) await ctx.log('warn', `${missingImages} images left out: set PUBLIC_URL so the store can download them`);
    const [header, rows, name] =
      template === 'shopify' ? [SHOPIFY_HEADER, shopifyRows(products), 'shopify-products.csv'] : [WOO_HEADER, wooRows(products), 'woocommerce-products.csv'];
    await ctx.writeOutput(name, toCsv(header, rows));
    await ctx.log('info', `Exported ${products.length} products for ${template} (${currency} prices)`);
    return { products: products.length, rows: rows.length, template, currency };
  }

  // ----------------------------------------------------------------- import

  importHandler(): JobHandler<ImportPayload> {
    return { type: 'import.products', maxAttempts: 2, run: (ctx) => this.import(ctx) };
  }

  private async import(ctx: JobContext<ImportPayload>): Promise<ImportReport> {
    const { mode, dryRun } = ctx.job.payload;
    let parsed;
    try {
      parsed = await loadRecords(ctx);
    } catch (e) {
      throw new PermanentJobError(`Cannot read the file: ${(e as Error).message}`);
    }
    const { header, records } = parsed;
    const outcomes = new OutcomeCollector(!!ctx.job.payload.sessionId);
    const currency = (await this.settings.get()).defaultCurrency;
    if (!header.includes('product_code')) throw new PermanentJobError('Missing required column product_code');
    if (records.length > MAX_ROWS) throw new PermanentJobError(`At most ${MAX_ROWS} rows per import`);
    const unknownCols = header.filter(
      (h) => !PRODUCT_COLUMNS.includes(h) && !SEO_COLUMNS.includes(h) && !localizedColumn(h) && !h.startsWith('option:') && !h.startsWith('attr:') && h !== 'status',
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
    const report: ImportReport = { dryRun, rows: records.length, created: 0, updated: 0, unchanged: 0, skipped: 0, failed: 0, errors: [], variantsCreated: 0, variantsUpdated: 0 };
    const fail = (line: number, key: string, message: string, column?: string) => {
      report.failed++;
      if (report.errors.length < MAX_ERRORS) report.errors.push({ row: line, key, message, ...(column && { column }) });
      outcomes.set(line, 'error', message, column);
    };
    records.forEach((rec, i) => {
      const code = rec.product_code ?? '';
      if (!code) return fail(i + 2, '', 'product_code is empty', 'product_code');
      if (!groups.has(code)) groups.set(code, []);
      groups.get(code)!.push({ line: i + 2, rec });
    });
    await ctx.progress(0, groups.size);
    await ctx.log('info', `${records.length} rows, ${groups.size} products${dryRun ? ' (dry run: nothing will be saved)' : ''}`);

    let done = 0;
    const createdProducts: string[] = [];
    for (const [code, rows] of groups) {
      const lines = rows.map((r) => r.line);
      try {
        const outcome = await this.db.transaction().execute(async (trx) => {
          // What changed on an existing product (v3.2): shown by a check, and an
          // import counts products it left as they were as unchanged, not updated.
          const existing = await trx.selectFrom('products').select('id').where('code', '=', code).executeTakeFirst();
          const before = existing ? await this.snapshot(trx, existing.id) : null;
          const result = await this.importProduct(trx, ctx, code, rows, { mode, defs, missingAttrs, categories, optionCols, currency });
          const changes = before && !result.created ? diffSnapshots(before, await this.snapshot(trx, result.productId)) : undefined;
          if (dryRun) throw new DryRunRollback(JSON.stringify({ ...result, changes }));
          return { ...result, changes };
        });
        this.count(report, outcome);
        if (outcome.created) createdProducts.push(outcome.productId);
        const status = outcome.created ? 'created' : outcome.changes && !outcome.changes.length ? 'unchanged' : 'updated';
        for (const l of lines) outcomes.set(l, status);
      } catch (e) {
        if (e instanceof DryRunRollback) {
          const o = JSON.parse(e.message);
          this.count(report, o);
          const changes: RowOutcome['changes'] | undefined = o.changes;
          const status = o.created ? 'created' : changes && !changes.length ? 'unchanged' : 'updated';
          // The changes are shown once, on the product's first row.
          lines.forEach((l, k) => outcomes.set(l, status, undefined, undefined, k === 0 ? changes?.slice(0, 40) : undefined));
        } else if (e instanceof SkipProduct) {
          report.skipped += 1;
          if (report.errors.length < MAX_ERRORS) report.errors.push({ row: lines[0]!, key: code, message: e.message });
          for (const l of lines) outcomes.set(l, 'skipped', e.message);
        } else {
          report.failed += 1;
          const msg = errorMessage(e);
          // "Row N (...)" errors point at one row; the rest of the product failed with it.
          const at = /^Row (\d+)/.exec(msg);
          const column = columnOf(msg, header);
          if (report.errors.length < MAX_ERRORS) {
            report.errors.push({ row: at ? Number(at[1]) : lines[0]!, key: code, message: `${msg} (rows ${lines.join(', ')})`, ...(column && { column }) });
          }
          for (const l of lines) {
            if (!at || Number(at[1]) === l) outcomes.set(l, 'error', msg, column);
            else outcomes.set(l, 'error', `Not saved: row ${at[1]} of the same product has an error`);
          }
        }
      }
      await ctx.progress(++done);
    }
    await ctx.log(
      report.failed ? 'warn' : 'info',
      `Products created ${report.created}, updated ${report.updated}, skipped ${report.skipped}, failed ${report.failed}`,
    );
    if (!dryRun && createdProducts.length) {
      report.undoKey = await this.jobs.saveFile('imports/undo', `${ctx.job.id}.json`, JSON.stringify({ kind: 'products', productIds: createdProducts }));
    }
    if (ctx.job.payload.sessionId) {
      await this.sessions.recordOutcomes(ctx.job.payload.sessionId, ctx.job.id, dryRun, ctx.job.payload.sourceRows ?? [], outcomes.byLine);
    }
    return report;
  }

  private count(report: ImportReport, o: { created: boolean; variantsCreated: number; variantsUpdated: number; changes?: unknown[] }) {
    if (o.created) report.created++;
    else if (o.changes && !o.changes.length) report.unchanged = Number(report.unchanged ?? 0) + 1;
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
      currency: string;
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
      ...(first('seo_title') && { seoTitle: first('seo_title') }),
      ...(first('seo_description') && { seoDescription: first('seo_description') }),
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
    // Translations (v3.1): filled cells change that field; empty cells leave it as it is.
    const localized = new Map<string, Record<string, string>>();
    for (const col of Object.keys(rows[0]?.rec ?? {})) {
      const lc = localizedColumn(col);
      const v = lc && first(col);
      if (!lc || !v) continue;
      const m = localized.get(lc.locale) ?? {};
      m[LOCALIZED_KEY[lc.field]] = v;
      localized.set(lc.locale, m);
    }
    if (localized.size) {
      const have = await this.products.translations(productId, trx);
      const translations: Record<string, Record<string, string | null>> = {};
      for (const [locale, fields] of localized) {
        const current = Object.entries(have).find(([k]) => k.toLowerCase() === locale.toLowerCase())?.[1];
        translations[locale] = { ...(current ?? {}), ...fields };
      }
      await this.products.update(ctx.actor, productId, null, { translations }, trx);
    }

    let variantsCreated = 0;
    let variantsUpdated = 0;
    const prices: Array<{ sku: string; currency: string; amount: string; compareAtAmount: string | null }> = [];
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
      // Prices from the same sheet (e.g. a Shopify product export), in the library default currency.
      if (rec.price) {
        prices.push({ sku, currency: env.currency, amount: rec.price, compareAtAmount: rec.compare_at_price || null });
      } else if (rec.compare_at_price) {
        throw new Error(`Row ${line} (${sku}): compare_at_price needs a price`);
      }
    }
    if (prices.length) {
      try {
        await this.prices.batchUpsert(ctx.actor, prices, trx);
      } catch (e) {
        throw new Error(`${errorMessage(e)} (price columns)`);
      }
    }
    return { created, variantsCreated, variantsUpdated, productId };
  }
}

class SkipProduct extends Error {}
