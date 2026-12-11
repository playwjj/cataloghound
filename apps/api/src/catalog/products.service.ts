import { HttpStatus, Inject, Injectable } from '@nestjs/common';
import { sql } from 'kysely';
import type { Actor } from '../auth/actor.js';
import { AuditService, diff, type Executor } from '../audit/audit.service.js';
import { DATABASE, type Database } from '../db/database.js';
import { ChangeFeed, TOPICS } from '../events/change-feed.js';
import type { ProductsTable, VariantsTable } from '../db/schema.js';
import { ApiError, conflict, invalid, notFound } from '../common/errors.js';
import { newId } from '../common/ids.js';
import { parseJson } from '../common/json.js';
import { resolveSort, toBool, type Page } from '../common/pagination.js';
import {
  fromStored,
  isFilled,
  toAttributeDef,
  toStored,
  ValueError,
  type StoredValue,
} from './attribute-values.js';
import { CategoriesService, type TemplateEntry } from './categories.service.js';
import { InventoryService } from '../inventory/inventory.service.js';
import { PricesService } from '../pricing/prices.service.js';
import { SettingsService } from '../settings/settings.service.js';
import { canonicalLocale, sameLocale } from '../common/locales.js';

export interface ProductOption {
  name: string;
  values: string[];
}

/** Translated content of one locale (v3.1); null or empty = fall back to the main content. */
export interface TranslationInput {
  name?: string | null;
  description?: string | null;
  seoTitle?: string | null;
  seoDescription?: string | null;
}

export interface Translation {
  name: string | null;
  description: string | null;
  seoTitle: string | null;
  seoDescription: string | null;
}

const blank = (v: string | null | undefined) => (v === undefined || v === null || !String(v).replace(/<[^>]*>/g, '').trim() ? null : String(v));

export interface ProductInput {
  code: string;
  name: string;
  brand?: string | null;
  categoryId?: string | null;
  description?: string | null;
  seoTitle?: string | null;
  seoDescription?: string | null;
  /** locale -> content; per locale only the fields given change (null / empty clears one), null removes the locale (v3.1). */
  translations?: Record<string, TranslationInput | null>;
  /** Library tags (v3.2): replace the product's tags. Not versioned, not sent to stores. */
  tags?: string[];
  options?: ProductOption[];
  /** attribute code -> value; null removes the value */
  attributes?: Record<string, unknown>;
}

export interface VariantInput {
  sku: string;
  title?: string;
  optionValues?: Record<string, string>;
  barcode?: string | null;
  weightGrams?: number | null;
  position?: number;
}

export interface ProductQuery {
  page: number;
  pageSize: number;
  sort?: string;
  q?: string;
  status?: string;
  categoryId?: string;
  brand?: string;
  completenessBelow?: number;
  hasUnpublishedChanges?: boolean;
  includeArchived?: boolean;
  readinessConnectionId?: string;
  readiness?: string;
  /** v3.2: products with this tag. */
  tag?: string;
  /** v3.2: only these products (comma-separated in the query string). */
  ids?: string[];
  /** v3.2: products with an active variant without a barcode. */
  missingBarcode?: boolean;
  /** v3.2: products with a SKU at or below its reorder point somewhere. */
  belowReorderPoint?: boolean;
}

export const MAX_TAGS = 50;
/** Clean tags: trimmed, at most 64 characters, no duplicates (case-insensitive, first spelling kept). */
export function normaliseTags(tags: unknown[]): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const raw of tags) {
    if (typeof raw !== 'string') throw invalid('tags must be strings');
    const t = raw.trim().replace(/\s+/g, ' ');
    if (!t) continue;
    if (t.length > 64) throw invalid(`Tag "${t.slice(0, 20)}…" is longer than 64 characters`);
    if (seen.has(t.toLowerCase())) continue;
    seen.add(t.toLowerCase());
    out.push(t);
  }
  if (out.length > MAX_TAGS) throw invalid(`At most ${MAX_TAGS} tags per product`);
  return out;
}

export const PRODUCT_STATUSES = ['draft', 'published', 'archived'] as const;

const versionConflict = () =>
  new ApiError(
    HttpStatus.CONFLICT,
    'version_conflict',
    'The product was changed by someone else. Reload and apply your changes again.',
  );

function variantView(v: VariantsTable) {
  return {
    id: v.id,
    productId: v.product_id,
    sku: v.sku,
    title: v.title,
    optionValues: parseJson<Record<string, string>>(v.option_values, {}),
    barcode: v.barcode,
    weightGrams: v.weight_grams,
    status: v.status,
    position: v.position,
    createdAt: v.created_at,
    updatedAt: v.updated_at,
  };
}

function summaryView(p: ProductsTable) {
  return {
    id: p.id,
    code: p.code,
    name: p.name,
    brand: p.brand,
    categoryId: p.category_id,
    status: p.status,
    lockVersion: p.lock_version,
    completeness: p.completeness,
    hasUnpublishedChanges: toBool(p.has_unpublished_changes),
    publishedVersion: p.published_version,
    publishedAt: p.published_at,
    archivedAt: p.archived_at,
    createdAt: p.created_at,
    updatedAt: p.updated_at,
  };
}

function normaliseOptions(options: ProductOption[]): ProductOption[] {
  const names = options.map((o) => o.name.trim());
  if (names.some((n) => !n)) throw invalid('Option names cannot be empty');
  if (new Set(names).size !== names.length) throw invalid('Option names must be unique');
  return options.map((o) => {
    const values = o.values.map((v) => v.trim()).filter(Boolean);
    if (!values.length) throw invalid(`Option "${o.name}" needs at least one value`);
    if (new Set(values).size !== values.length) throw invalid(`Option "${o.name}" has duplicate values`);
    return { name: o.name.trim(), values };
  });
}

/** Check a variant's option values against the product's option definitions. */
function checkOptionValues(options: ProductOption[], values: Record<string, string>): string | null {
  const keys = Object.keys(values);
  if (keys.length !== options.length || options.some((o) => !(o.name in values))) {
    return `optionValues must set exactly: ${options.map((o) => o.name).join(', ') || '(none)'}`;
  }
  for (const o of options) {
    if (!o.values.includes(values[o.name]!)) {
      return `"${values[o.name]}" is not a value of option "${o.name}"`;
    }
  }
  return null;
}

function optionKey(options: ProductOption[], values: Record<string, string>): string {
  return options.map((o) => values[o.name]).join('\u0000');
}

@Injectable()
export class ProductsService {
  constructor(
    @Inject(DATABASE) private readonly db: Database,
    private readonly audit: AuditService,
    private readonly categories: CategoriesService,
    private readonly inventory: InventoryService,
    private readonly prices: PricesService,
    private readonly feed: ChangeFeed,
    private readonly settings: SettingsService,
  ) {}

  /** Active variants' prices in one currency for list rows (v3.1 inline price editing). */
  async listPrices(productIds: string[], currency?: string) {
    const out = new Map<string, Array<{ variantId: string; sku: string; currency: string; amount: string | null; compareAtAmount: string | null }>>();
    if (!productIds.length) return out;
    const cur = (currency ?? (await this.settings.get()).defaultCurrency).toUpperCase();
    const variants = await this.db
      .selectFrom('variants')
      .select(['id', 'product_id', 'sku'])
      .where('product_id', 'in', productIds)
      .where('status', '=', 'active')
      .orderBy('position')
      .execute();
    const prices = await this.prices.forVariants(variants.map((v) => v.id));
    for (const v of variants) {
      const p = (prices.get(v.id) ?? []).find((x) => x.currency === cur);
      const list = out.get(v.product_id) ?? [];
      list.push({ variantId: v.id, sku: v.sku, currency: cur, amount: p?.amount ?? null, compareAtAmount: p?.compareAtAmount ?? null });
      out.set(v.product_id, list);
    }
    return out;
  }

  /** Tags of products, sorted (v3.2). */
  async tagsFor(productIds: string[], executor: Executor = this.db) {
    const out = new Map<string, string[]>();
    if (!productIds.length) return out;
    const rows = await executor.selectFrom('product_tags').select(['product_id', 'tag']).where('product_id', 'in', productIds).orderBy('tag').execute();
    for (const r of rows) out.set(r.product_id, [...(out.get(r.product_id) ?? []), r.tag]);
    return out;
  }

  /** Replace a product's tags; returns {from, to} when they changed. */
  private async applyTags(trx: Executor, productId: string, tags: string[]) {
    const next = normaliseTags(tags);
    const prev = (await this.tagsFor([productId], trx)).get(productId) ?? [];
    if ([...prev].sort().join('\n') === [...next].sort().join('\n')) return null;
    await trx.deleteFrom('product_tags').where('product_id', '=', productId).execute();
    if (next.length) await trx.insertInto('product_tags').values(next.map((tag) => ({ product_id: productId, tag }))).execute();
    return { from: prev, to: [...next].sort() };
  }

  /** Every tag in use with its product count (for pickers). */
  async allTags() {
    const rows = await this.db
      .selectFrom('product_tags')
      .select(['tag', (eb) => eb.fn.countAll<number>().as('n')])
      .groupBy('tag')
      .orderBy('tag')
      .limit(1000)
      .execute();
    return rows.map((r) => ({ tag: r.tag, count: Number(r.n) }));
  }

  /** Translations of a product, by locale (v3.1). */
  async translations(productId: string, executor: Executor = this.db): Promise<Record<string, Translation>> {
    const rows = await executor.selectFrom('product_translations').selectAll().where('product_id', '=', productId).orderBy('locale').execute();
    return Object.fromEntries(
      rows.map((r) => [r.locale, { name: r.name, description: r.description, seoTitle: r.seo_title, seoDescription: r.seo_description }]),
    );
  }

  /**
   * Apply translation edits: per locale given, only the fields present change
   * (null or empty clears that field; a field left out keeps its value); a
   * locale left with no field, or given as null, is removed. Locales must be
   * content languages from the settings.
   * Returns the audit changes (locale -> before / after), empty when nothing changed.
   */
  private async applyTranslations(trx: Executor, productId: string, input: Record<string, TranslationInput | null>) {
    const { contentLocales, defaultLocale } = await this.settings.get();
    const before = await this.translations(productId, trx);
    const changes: Record<string, { from: Translation | null; to: Translation | null }> = {};
    const now = new Date();
    for (const [raw, t] of Object.entries(input)) {
      const canon = canonicalLocale(raw);
      const locale = canon && [...contentLocales, ...Object.keys(before)].find((l) => sameLocale(l, canon));
      if (!canon || !locale) {
        if (canon && sameLocale(canon, defaultLocale)) throw invalid(`${canon} is the main content language; edit the product fields instead`);
        throw invalid(`"${raw}" is not one of the content languages (Settings → Content languages)`, { allowed: contentLocales });
      }
      const prev = before[locale] ?? null;
      // Merge: a field that is not in the input keeps its current value.
      const pick = (k: keyof Translation) => (t && Object.prototype.hasOwnProperty.call(t, k) && t[k] !== undefined ? blank(t[k]) : (prev?.[k] ?? null));
      const next: Translation | null = t ? { name: pick('name'), description: pick('description'), seoTitle: pick('seoTitle'), seoDescription: pick('seoDescription') } : null;
      const empty = !next || Object.values(next).every((v) => v === null);
      if (empty) {
        if (!prev) continue;
        await trx.deleteFrom('product_translations').where('product_id', '=', productId).where('locale', '=', locale).execute();
        changes[locale] = { from: prev, to: null };
        continue;
      }
      if (prev && JSON.stringify(prev) === JSON.stringify(next)) continue;
      if (next.name && next.name.length > 255) throw invalid(`The ${locale} title is longer than 255 characters`);
      const values = { name: next.name, description: next.description, seo_title: next.seoTitle, seo_description: next.seoDescription, updated_at: now };
      await trx
        .insertInto('product_translations')
        .values({ product_id: productId, locale, ...values })
        .onDuplicateKeyUpdate(values)
        .execute();
      changes[locale] = { from: prev, to: next };
    }
    return changes;
  }

  /** Run in the caller's transaction when given, otherwise in a new one. */
  private async inTrx<T>(executor: Executor | undefined, fn: (trx: Executor) => Promise<T>): Promise<T> {
    return executor ? fn(executor) : this.db.transaction().execute(fn);
  }

  // ---------------------------------------------------------------- queries

  async list(q: ProductQuery): Promise<Page<ReturnType<typeof summaryView> & { skuCount: number }>> {
    let query = this.db.selectFrom('products');
    if (q.status) query = query.where('status', '=', q.status);
    else if (!q.includeArchived) query = query.where('status', '!=', 'archived');
    if (q.brand) query = query.where('brand', '=', q.brand);
    if (q.completenessBelow !== undefined) query = query.where('completeness', '<', q.completenessBelow);
    if (q.hasUnpublishedChanges !== undefined) {
      query = query.where('has_unpublished_changes', '=', q.hasUnpublishedChanges ? 1 : 0);
    }
    if (q.readiness) {
      if (!q.readinessConnectionId) throw invalid('readiness needs readinessConnectionId');
      const statuses = q.readiness === 'not_ready' ? ['warning', 'blocked'] : [q.readiness];
      query = query.where('id', 'in', (eb) =>
        eb.selectFrom('product_readiness').select('product_id').where('connection_id', '=', q.readinessConnectionId!).where('status', 'in', statuses),
      );
    }
    if (q.ids?.length) query = query.where('id', 'in', q.ids);
    if (q.tag?.trim()) {
      query = query.where('id', 'in', (eb) => eb.selectFrom('product_tags').select('product_id').where('tag', '=', q.tag!.trim()));
    }
    if (q.missingBarcode) {
      query = query.where('id', 'in', (eb) =>
        eb
          .selectFrom('variants')
          .select('product_id')
          .where('status', '=', 'active')
          .where((v) => v.or([v('barcode', 'is', null), v('barcode', '=', '')])),
      );
    }
    if (q.belowReorderPoint) {
      query = query.where('id', 'in', (eb) =>
        eb
          .selectFrom('reorder_points as rp')
          .innerJoin('variants as v', 'v.id', 'rp.variant_id')
          .innerJoin('inventory_items as ii', 'ii.variant_id', 'v.id')
          .leftJoin('inventory_levels as il', (j) => j.onRef('il.inventory_item_id', '=', 'ii.id').onRef('il.location_id', '=', 'rp.location_id'))
          .select('v.product_id')
          .where('v.status', '=', 'active')
          .where(sql<boolean>`COALESCE(il.available, 0) + COALESCE(il.incoming, 0) <= rp.min_quantity`),
      );
    }
    if (q.categoryId) {
      const cat = await this.categories.get(q.categoryId);
      query = query.where('category_id', 'in', (eb) =>
        eb.selectFrom('categories').select('id').where('path', 'like', `${cat.path}%`),
      );
    }
    if (q.q?.trim()) {
      // Full-width characters and dash look-alikes (typed by input methods) search as plain ASCII.
      const term = q.q
        .normalize('NFKC')
        .replace(/[\u2010-\u2015\u2212\u30FC\uFF70]/g, '-')
        .replace(/[\u200B-\u200D\uFEFF]/g, '')
        .trim();
      const like = `%${term.replace(/[%_\\]/g, '\\$&')}%`;
      const boolean = term
        .split(/\s+/)
        .map((w) => w.replace(/[+\-<>()~*"@]/g, ''))
        .filter((w) => w.length >= 3)
        .map((w) => `+${w}*`)
        .join(' ');
      query = query.where((eb) =>
        eb.or([
          ...(boolean ? [sql<boolean>`MATCH(name, code, brand) AGAINST (${boolean} IN BOOLEAN MODE)`] : []),
          // LIKE fallback: short terms and CJK text the default full-text parser does not tokenise.
          eb('name', 'like', like),
          eb('code', 'like', like),
          eb.exists(
            eb
              .selectFrom('variants')
              .select('variants.id')
              .whereRef('variants.product_id', '=', 'products.id')
              .where((v) => v.or([v('variants.sku', 'like', like), v('variants.barcode', '=', term)])),
          ),
        ]),
      );
    }
    const sort = resolveSort(
      q.sort,
      {
        updatedAt: 'updated_at',
        createdAt: 'created_at',
        name: 'name',
        code: 'code',
        completeness: 'completeness',
      } as const,
      { column: 'updated_at', direction: 'desc' },
    );
    const [rows, count] = await Promise.all([
      query
        .selectAll('products')
        .select((eb) =>
          eb
            .selectFrom('variants')
            .select(eb.fn.countAll<number>().as('n'))
            .whereRef('variants.product_id', '=', 'products.id')
            .where('variants.status', '=', 'active')
            .as('sku_count'),
        )
        .orderBy(sort.column, sort.direction)
        .orderBy('id', 'desc')
        .limit(q.pageSize)
        .offset((q.page - 1) * q.pageSize)
        .execute(),
      query.select((eb) => eb.fn.countAll<number>().as('n')).executeTakeFirstOrThrow(),
    ]);
    const tags = await this.tagsFor(rows.map((r) => r.id));
    return {
      data: rows.map((r) => ({ ...summaryView(r), skuCount: Number(r.sku_count ?? 0), tags: tags.get(r.id) ?? [] })),
      page: q.page,
      pageSize: q.pageSize,
      total: Number(count.n),
    };
  }

  private async row(id: string, executor: Executor = this.db): Promise<ProductsTable> {
    const p = await executor.selectFrom('products').selectAll().where('id', '=', id).executeTakeFirst();
    if (!p) throw notFound('Product');
    return p;
  }

  private async template(p: ProductsTable, executor: Executor): Promise<TemplateEntry[]> {
    return p.category_id ? this.categories.template(p.category_id, executor) : [];
  }

  private async storedValues(productId: string, executor: Executor) {
    const rows = await executor
      .selectFrom('product_attribute_values')
      .innerJoin('attributes', 'attributes.id', 'product_attribute_values.attribute_id')
      .selectAll('product_attribute_values')
      .selectAll('attributes')
      .where('product_id', '=', productId)
      .execute();
    return rows;
  }

  async get(id: string, executor: Executor = this.db) {
    const p = await this.row(id, executor);
    const [template, stored, variants, media, category] = await Promise.all([
      this.template(p, executor),
      this.storedValues(id, executor),
      executor
        .selectFrom('variants')
        .selectAll()
        .where('product_id', '=', id)
        .orderBy('position')
        .orderBy('created_at')
        .execute(),
      executor
        .selectFrom('product_media')
        .innerJoin('media_assets', 'media_assets.id', 'product_media.asset_id')
        .select([
          'product_media.asset_id',
          'product_media.variant_id',
          'product_media.position',
          'product_media.is_primary',
          'media_assets.filename',
          'media_assets.mime_type',
          'media_assets.alt',
        ])
        .where('product_media.product_id', '=', id)
        .orderBy('product_media.position')
        .execute(),
      p.category_id
        ? executor
            .selectFrom('categories')
            .select(['id', 'code', 'name'])
            .where('id', '=', p.category_id)
            .executeTakeFirst()
        : undefined,
    ]);

    const valueByAttr = new Map(stored.map((s) => [s.attribute_id, s]));
    const inTemplate = new Set(template.map((t) => t.attribute.id));
    const attributes = template.map((t) => {
      const s = valueByAttr.get(t.attribute.id);
      return {
        ...t.attribute,
        required: t.required,
        weight: t.weight,
        inheritedFrom: t.inheritedFrom,
        value: s ? fromStored(t.attribute, s) : null,
      };
    });
    const extraAttributes: Record<string, unknown> = {};
    for (const s of stored) {
      if (inTemplate.has(s.attribute_id)) continue;
      extraAttributes[s.code] = fromStored(toAttributeDef(s), s);
    }
    const mediaView = media.map((m) => ({
      assetId: m.asset_id,
      variantId: m.variant_id,
      position: m.position,
      isPrimary: toBool(m.is_primary),
      filename: m.filename,
      mimeType: m.mime_type,
      alt: m.alt,
      url: `/v1/media/${m.asset_id}/file`,
    }));
    const variantViews = variants.map(variantView);
    const { missing } = this.completeness(p, attributes, variantViews, mediaView);
    const ids = variantViews.map((v) => v.id);
    const [stock, prices] = await Promise.all([
      this.inventory.totalsForVariants(ids),
      this.prices.forVariants(ids, executor),
    ]);
    return {
      ...summaryView(p),
      category: category ?? null,
      description: p.description,
      seoTitle: p.seo_title,
      seoDescription: p.seo_description,
      tags: (await this.tagsFor([id], executor)).get(id) ?? [],
      translations: await this.translations(id, executor),
      options: parseJson<ProductOption[]>(p.options, []),
      attributes,
      extraAttributes,
      variants: variantViews.map((v) => ({
        ...v,
        // Trading layer (live, not versioned): prices and stock totals across locations.
        prices: (prices.get(v.id) ?? []).map(({ currency, amount, compareAtAmount }) => ({
          currency,
          amount,
          compareAtAmount,
        })),
        inventory: stock.get(v.id) ?? null,
      })),
      media: mediaView,
      missing,
    };
  }

  /**
   * Completeness = filled weight / total weight. Template attributes count
   * with their template weight; description, an active variant and a primary
   * image count 1 each.
   */
  private completeness(
    p: Pick<ProductsTable, 'description'>,
    attributes: Array<{ code: string; weight: number; required: boolean; value: unknown }>,
    variants: Array<{ status: string }>,
    media: Array<{ isPrimary: boolean }>,
  ): { score: number; missing: Array<{ field: string; required: boolean }> } {
    const items: Array<{ field: string; weight: number; required: boolean; filled: boolean }> = [
      ...attributes.map((a) => ({
        field: `attributes.${a.code}`,
        weight: Math.max(a.weight, a.required ? 1 : 0),
        required: a.required,
        filled: isFilled(a.value),
      })),
      {
        field: 'description',
        weight: 1,
        required: false,
        filled: isFilled(p.description?.replace(/<[^>]*>/g, '')),
      },
      { field: 'variants', weight: 1, required: true, filled: variants.some((v) => v.status === 'active') },
      { field: 'media.primary', weight: 1, required: false, filled: media.some((m) => m.isPrimary) },
    ];
    const total = items.reduce((s, i) => s + i.weight, 0);
    const filled = items.filter((i) => i.filled).reduce((s, i) => s + i.weight, 0);
    return {
      score: total === 0 ? 100 : Math.round((filled * 100) / total),
      missing: items.filter((i) => !i.filled).map((i) => ({ field: i.field, required: i.required })),
    };
  }

  /** Recompute and store completeness for one product. */
  async refreshCompleteness(id: string, executor: Executor): Promise<void> {
    const detail = await this.get(id, executor);
    const { score } = this.completeness(detail, detail.attributes, detail.variants, detail.media);
    await executor.updateTable('products').set({ completeness: score }).where('id', '=', id).execute();
  }

  /** Called when a category template changes: refresh every product below that category. */
  readonly onTemplateChanged = async (categoryPath: string, executor: Executor): Promise<void> => {
    const rows = await executor
      .selectFrom('products')
      .innerJoin('categories', 'categories.id', 'products.category_id')
      .select('products.id')
      .where('categories.path', 'like', `${categoryPath}%`)
      .execute();
    for (const r of rows) await this.refreshCompleteness(r.id, executor);
  };

  // --------------------------------------------------------------- mutations

  private async applyAttributes(
    executor: Executor,
    productId: string,
    template: TemplateEntry[],
    attributes: Record<string, unknown>,
  ): Promise<Record<string, [unknown, unknown]>> {
    const byCode = new Map(template.map((t) => [t.attribute.code, t.attribute]));
    const errors: Record<string, string> = {};
    const writes: Array<{ attrId: string; stored: StoredValue | null; code: string; value: unknown }> = [];
    for (const [code, value] of Object.entries(attributes)) {
      const attr = byCode.get(code);
      if (!attr) {
        errors[code] = 'attribute is not part of this category template';
        continue;
      }
      if (value === null || value === undefined || (typeof value === 'string' && value === '')) {
        writes.push({ attrId: attr.id, stored: null, code, value: null });
        continue;
      }
      try {
        writes.push({ attrId: attr.id, stored: toStored(attr, value), code, value });
      } catch (e) {
        if (e instanceof ValueError) errors[code] = e.message;
        else throw e;
      }
    }
    if (Object.keys(errors).length) throw invalid('Invalid attribute values', { attributes: errors });

    const existing = await this.storedValues(productId, executor);
    const prev = new Map(existing.map((e) => [e.attribute_id, e]));
    const changes: Record<string, [unknown, unknown]> = {};
    for (const w of writes) {
      const attr = byCode.get(w.code)!;
      const before = prev.has(w.attrId) ? fromStored(attr, prev.get(w.attrId)!) : null;
      const after = w.stored ? fromStored(attr, w.stored) : null;
      if (JSON.stringify(before) === JSON.stringify(after)) continue;
      changes[`attributes.${w.code}`] = [before, after];
      if (!w.stored) {
        await executor
          .deleteFrom('product_attribute_values')
          .where('product_id', '=', productId)
          .where('attribute_id', '=', w.attrId)
          .execute();
      } else {
        await executor
          .insertInto('product_attribute_values')
          .values({ product_id: productId, attribute_id: w.attrId, ...w.stored })
          .onDuplicateKeyUpdate(w.stored)
          .execute();
      }
    }
    return changes;
  }

  private async checkCategory(categoryId: string | null | undefined, executor: Executor) {
    if (!categoryId) return;
    const c = await executor
      .selectFrom('categories')
      .select(['id', 'archived_at'])
      .where('id', '=', categoryId)
      .executeTakeFirst();
    if (!c) throw invalid('Unknown category');
    if (c.archived_at) throw invalid('Category is archived');
  }

  async create(actor: Actor, dto: ProductInput, executor?: Executor) {
    const id = newId();
    const options = normaliseOptions(dto.options ?? []);
    await this.inTrx(executor, async (trx) => {
      await this.checkCategory(dto.categoryId, trx);
      const now = new Date();
      await trx
        .insertInto('products')
        .values({
          id,
          code: dto.code,
          name: dto.name,
          brand: dto.brand ?? null,
          category_id: dto.categoryId ?? null,
          description: dto.description ?? null,
          seo_title: blank(dto.seoTitle),
          seo_description: blank(dto.seoDescription),
          options: JSON.stringify(options),
          status: 'draft',
          lock_version: 1,
          completeness: 0,
          has_unpublished_changes: 1,
          published_version: null,
          published_at: null,
          archived_at: null,
          created_at: now,
          updated_at: now,
        })
        .execute();
      const p = await this.row(id, trx);
      if (dto.attributes) await this.applyAttributes(trx, id, await this.template(p, trx), dto.attributes);
      if (dto.translations) await this.applyTranslations(trx, id, dto.translations);
      if (dto.tags) await this.applyTags(trx, id, dto.tags);
      await this.refreshCompleteness(id, trx);
      await this.audit.record(
        actor,
        {
          action: 'product.created',
          entityType: 'product',
          entityId: id,
          changes: { code: dto.code, name: dto.name, categoryId: dto.categoryId ?? null },
        },
        trx,
      );
    });
    return this.get(id, executor);
  }

  /**
   * Update the working draft. lockVersion implements optimistic locking:
   * if someone saved in between, the call fails with 409 version_conflict.
   * Pass lockVersion = null only for batch edits.
   */
  async update(
    actor: Actor,
    id: string,
    lockVersion: number | null,
    dto: Partial<Omit<ProductInput, 'code'>>,
    executor?: Executor,
  ) {
    const run = async (trx: Executor) => {
      const before = await this.row(id, trx);
      if (before.status === 'archived') throw invalid('Archived products cannot be edited; restore first');
      if (lockVersion !== null && before.lock_version !== lockVersion) throw versionConflict();
      if (dto.categoryId !== undefined) await this.checkCategory(dto.categoryId, trx);

      let options: ProductOption[] | undefined;
      if (dto.options) {
        options = normaliseOptions(dto.options);
        const active = await trx
          .selectFrom('variants')
          .selectAll()
          .where('product_id', '=', id)
          .where('status', '=', 'active')
          .execute();
        const broken = active.filter((v) => checkOptionValues(options!, parseJson(v.option_values, {})));
        if (broken.length) {
          throw invalid('Option change would invalidate active variants; update or archive them first', {
            skus: broken.map((v) => v.sku),
          });
        }
      }

      const fields = {
        ...(dto.name !== undefined && { name: dto.name }),
        ...(dto.brand !== undefined && { brand: dto.brand }),
        ...(dto.categoryId !== undefined && { category_id: dto.categoryId }),
        ...(dto.description !== undefined && { description: dto.description }),
        ...(dto.seoTitle !== undefined && { seo_title: blank(dto.seoTitle) }),
        ...(dto.seoDescription !== undefined && { seo_description: blank(dto.seoDescription) }),
        ...(options && { options: JSON.stringify(options) }),
      };
      // Tags are library metadata: changing only them leaves the draft as it was.
      const tagsOnly = dto.tags !== undefined && !Object.keys(fields).length && !dto.translations && !dto.attributes;
      const res = await trx
        .updateTable('products')
        .set({
          ...fields,
          lock_version: sql`lock_version + 1`,
          has_unpublished_changes: tagsOnly ? before.has_unpublished_changes : 1,
          updated_at: new Date(),
        })
        .where('id', '=', id)
        .where('lock_version', '=', before.lock_version)
        .executeTakeFirst();
      if (Number(res.numUpdatedRows) === 0) throw versionConflict();

      const translationChanges = dto.translations ? await this.applyTranslations(trx, id, dto.translations) : {};
      const tagChange = dto.tags ? await this.applyTags(trx, id, dto.tags) : null;
      let attrChanges = {};
      if (dto.attributes) {
        const after = await this.row(id, trx);
        attrChanges = await this.applyAttributes(trx, id, await this.template(after, trx), dto.attributes);
      }
      await this.refreshCompleteness(id, trx);
      await this.audit.record(
        actor,
        {
          action: 'product.updated',
          entityType: 'product',
          entityId: id,
          changes: {
            ...diff(
              {
                name: before.name,
                brand: before.brand,
                category_id: before.category_id,
                description: before.description,
                seo_title: before.seo_title,
                seo_description: before.seo_description,
                options: parseJson(before.options, []),
              },
              { ...fields, ...(options && { options }) },
            ),
            ...attrChanges,
            ...(Object.keys(translationChanges).length ? { translations: translationChanges } : {}),
            ...(tagChange ? { tags: tagChange } : {}),
          },
        },
        trx,
      );
    };
    await this.inTrx(executor, run);
    return this.get(id, executor);
  }

  /** Batch edit: same rules as single edits, no lock check, one transaction per product. */
  async batchUpdate(
    actor: Actor,
    ids: string[],
    dto: { brand?: string | null; categoryId?: string | null; attributes?: Record<string, unknown> },
  ) {
    const results: Array<{ id: string; ok: boolean; error?: unknown }> = [];
    for (const id of [...new Set(ids)]) {
      try {
        await this.db.transaction().execute((trx) => this.update(actor, id, null, dto, trx));
        results.push({ id, ok: true });
      } catch (e) {
        if (e instanceof ApiError) results.push({ id, ok: false, error: (e.getResponse() as any).error });
        else throw e;
      }
    }
    return { updated: results.filter((r) => r.ok).length, failed: results.filter((r) => !r.ok).length, results };
  }

  /** Mark the draft as changed (variants / media edits) and bump the lock version. */
  private async touch(productId: string, executor: Executor) {
    await executor
      .updateTable('products')
      .set({ lock_version: sql`lock_version + 1`, has_unpublished_changes: 1, updated_at: new Date() })
      .where('id', '=', productId)
      .execute();
    await this.refreshCompleteness(productId, executor);
  }

  async setArchived(actor: Actor, id: string, archived: boolean) {
    await this.db.transaction().execute(async (trx) => {
      const p = await this.row(id, trx);
      const now = new Date();
      await trx
        .updateTable('products')
        .set(
          archived
            ? { status: 'archived', archived_at: now, updated_at: now, lock_version: sql`lock_version + 1` }
            : {
                status: p.published_version ? 'published' : 'draft',
                archived_at: null,
                updated_at: now,
                lock_version: sql`lock_version + 1`,
              },
        )
        .where('id', '=', id)
        .execute();
      await this.feed.emit(trx, archived ? TOPICS.productArchived : TOPICS.productRestored, 'product', [id]);
      await this.audit.record(
        actor,
        { action: archived ? 'product.archived' : 'product.restored', entityType: 'product', entityId: id },
        trx,
      );
    });
    return this.get(id);
  }

  // ---------------------------------------------------------------- publish

  /**
   * Publish the current draft as an immutable snapshot. Channels only ever
   * read published snapshots, so half-edited data never leaves the library.
   */
  async publish(actor: Actor, id: string, lockVersion: number, note?: string) {
    await this.db.transaction().execute(async (trx) => {
      // Lock the row so two publishes cannot race for the same version number.
      const p = await trx.selectFrom('products').selectAll().where('id', '=', id).forUpdate().executeTakeFirst();
      if (!p) throw notFound('Product');
      if (p.lock_version !== lockVersion) throw versionConflict();
      if (p.status === 'archived') throw invalid('Archived products cannot be published');
      const detail = await this.get(id, trx);
      const blocking = detail.missing.filter((m) => m.required);
      if (blocking.length) {
        throw invalid('Required data is missing', { missing: blocking.map((m) => m.field) });
      }
      const versionNo = (p.published_version ?? 0) + 1;
      const now = new Date();
      const snapshot = this.snapshot(detail, versionNo, now);
      await trx
        .insertInto('product_versions')
        .values({
          id: newId(),
          product_id: id,
          version_no: versionNo,
          snapshot: JSON.stringify(snapshot),
          published_by: actor.userId,
          created_at: now,
        })
        .execute();
      await trx
        .updateTable('products')
        .set({
          status: 'published',
          published_version: versionNo,
          published_at: now,
          has_unpublished_changes: 0,
          lock_version: sql`lock_version + 1`,
          updated_at: now,
        })
        .where('id', '=', id)
        .execute();
      await this.feed.emit(trx, TOPICS.productPublished, 'product', [id]);
      await this.audit.record(
        actor,
        { action: 'product.published', entityType: 'product', entityId: id, changes: { versionNo, note } },
        trx,
      );
    });
    return this.get(id);
  }

  private snapshot(detail: Awaited<ReturnType<ProductsService['get']>>, versionNo: number, at: Date) {
    return {
      id: detail.id,
      versionNo,
      publishedAt: at.toISOString(),
      code: detail.code,
      name: detail.name,
      brand: detail.brand,
      category: detail.category,
      description: detail.description,
      seoTitle: detail.seoTitle,
      seoDescription: detail.seoDescription,
      translations: detail.translations,
      options: detail.options,
      attributes: Object.fromEntries(
        detail.attributes.filter((a) => isFilled(a.value)).map((a) => [a.code, a.value]),
      ),
      variants: detail.variants
        .filter((v) => v.status === 'active')
        .map(({ id, sku, title, optionValues, barcode, weightGrams, position }) => ({
          id,
          sku,
          title,
          optionValues,
          barcode,
          weightGrams,
          position,
        })),
      media: detail.media.map(({ assetId, variantId, position, isPrimary, filename, mimeType, alt, url }) => ({
        assetId,
        variantId,
        position,
        isPrimary,
        filename,
        mimeType,
        alt,
        url,
      })),
    };
  }

  async versions(id: string) {
    await this.row(id);
    const rows = await this.db
      .selectFrom('product_versions')
      .leftJoin('users', 'users.id', 'product_versions.published_by')
      .select([
        'product_versions.version_no',
        'product_versions.created_at',
        'product_versions.published_by',
        'users.username',
      ])
      .where('product_id', '=', id)
      .orderBy('version_no', 'desc')
      .execute();
    return rows.map((r) => ({
      versionNo: r.version_no,
      publishedAt: r.created_at,
      publishedBy: r.published_by ? { id: r.published_by, username: r.username } : null,
    }));
  }

  async version(id: string, versionNo?: number) {
    const p = await this.row(id);
    const no = versionNo ?? p.published_version;
    if (!no) throw notFound('Published version');
    const v = await this.db
      .selectFrom('product_versions')
      .select('snapshot')
      .where('product_id', '=', id)
      .where('version_no', '=', no)
      .executeTakeFirst();
    if (!v) throw notFound('Version');
    return JSON.parse(v.snapshot);
  }

  // --------------------------------------------------------------- variants

  async addVariant(actor: Actor, productId: string, dto: VariantInput, executor?: Executor) {
    const id = newId();
    await this.inTrx(executor, async (trx) => {
      const p = await this.row(productId, trx);
      if (p.status === 'archived') throw invalid('Archived products cannot be edited');
      const options = parseJson<ProductOption[]>(p.options, []);
      const values = dto.optionValues ?? {};
      const err = checkOptionValues(options, values);
      if (err) throw invalid(err);
      await this.assertUniqueCombination(trx, productId, options, values, null);
      const taken = await trx.selectFrom('variants').select('id').where('sku', '=', dto.sku).executeTakeFirst();
      if (taken) throw conflict(`SKU ${dto.sku} already exists (SKUs are never reused)`);
      const now = new Date();
      await trx
        .insertInto('variants')
        .values({
          id,
          product_id: productId,
          sku: dto.sku,
          title: dto.title?.trim() || options.map((o) => values[o.name]).join(' / ') || p.name,
          option_values: JSON.stringify(values),
          barcode: dto.barcode ?? null,
          weight_grams: dto.weightGrams ?? null,
          status: 'active',
          position: dto.position ?? 0,
          created_at: now,
          updated_at: now,
        })
        .execute();
      await this.inventory.createItemForVariant(id, trx);
      await this.touch(productId, trx);
      await this.audit.record(
        actor,
        { action: 'variant.created', entityType: 'variant', entityId: id, changes: { productId, ...dto } },
        trx,
      );
    });
    return this.getVariant(id, executor);
  }

  private async assertUniqueCombination(
    executor: Executor,
    productId: string,
    options: ProductOption[],
    values: Record<string, string>,
    exceptVariantId: string | null,
  ) {
    const siblings = await executor
      .selectFrom('variants')
      .select(['id', 'sku', 'option_values'])
      .where('product_id', '=', productId)
      .where('status', '=', 'active')
      .execute();
    const key = optionKey(options, values);
    const clash = siblings.find(
      (s) => s.id !== exceptVariantId && optionKey(options, parseJson(s.option_values, {})) === key,
    );
    if (clash) throw conflict(`Variant ${clash.sku} already has these option values`);
  }

  async getVariant(id: string, executor: Executor = this.db) {
    const v = await executor.selectFrom('variants').selectAll().where('id', '=', id).executeTakeFirst();
    if (!v) throw notFound('Variant');
    return variantView(v);
  }

  async findBySku(sku: string) {
    const v = await this.db.selectFrom('variants').selectAll().where('sku', '=', sku).executeTakeFirst();
    if (!v) throw notFound('Variant');
    return variantView(v);
  }

  /** SKU is immutable: it is the anchor for inventory, orders and channel mappings. */
  async updateVariant(actor: Actor, id: string, dto: Omit<Partial<VariantInput>, 'sku'>, executor?: Executor) {
    await this.inTrx(executor, async (trx) => {
      const v = await trx.selectFrom('variants').selectAll().where('id', '=', id).executeTakeFirst();
      if (!v) throw notFound('Variant');
      const p = await this.row(v.product_id, trx);
      if (p.status === 'archived') throw invalid('Archived products cannot be edited');
      if (dto.optionValues) {
        const options = parseJson<ProductOption[]>(p.options, []);
        const err = checkOptionValues(options, dto.optionValues);
        if (err) throw invalid(err);
        if (v.status === 'active') {
          await this.assertUniqueCombination(trx, v.product_id, options, dto.optionValues, id);
        }
      }
      const fields = {
        ...(dto.title !== undefined && { title: dto.title }),
        ...(dto.optionValues !== undefined && { option_values: JSON.stringify(dto.optionValues) }),
        ...(dto.barcode !== undefined && { barcode: dto.barcode }),
        ...(dto.weightGrams !== undefined && { weight_grams: dto.weightGrams }),
        ...(dto.position !== undefined && { position: dto.position }),
      };
      await trx.updateTable('variants').set({ ...fields, updated_at: new Date() }).where('id', '=', id).execute();
      await this.touch(v.product_id, trx);
      await this.audit.record(
        actor,
        {
          action: 'variant.updated',
          entityType: 'variant',
          entityId: id,
          changes: diff(
            {
              title: v.title,
              option_values: v.option_values,
              barcode: v.barcode,
              weight_grams: v.weight_grams,
              position: v.position,
            },
            fields,
          ),
        },
        trx,
      );
    });
    return this.getVariant(id, executor);
  }

  /** Variants are never deleted: archiving keeps the SKU reserved forever. */
  async setVariantArchived(actor: Actor, id: string, archived: boolean) {
    await this.db.transaction().execute(async (trx) => {
      const v = await trx.selectFrom('variants').selectAll().where('id', '=', id).executeTakeFirst();
      if (!v) throw notFound('Variant');
      if (!archived) {
        const p = await this.row(v.product_id, trx);
        const options = parseJson<ProductOption[]>(p.options, []);
        const values = parseJson<Record<string, string>>(v.option_values, {});
        const err = checkOptionValues(options, values);
        if (err) throw invalid(`Cannot restore: ${err}`);
        await this.assertUniqueCombination(trx, v.product_id, options, values, id);
      }
      await trx
        .updateTable('variants')
        .set({ status: archived ? 'archived' : 'active', updated_at: new Date() })
        .where('id', '=', id)
        .execute();
      await this.touch(v.product_id, trx);
      await this.audit.record(
        actor,
        { action: archived ? 'variant.archived' : 'variant.restored', entityType: 'variant', entityId: id },
        trx,
      );
    });
    return this.getVariant(id);
  }

  // ------------------------------------------------------------------ media

  async setMedia(
    actor: Actor,
    productId: string,
    items: Array<{ assetId: string; variantId?: string | null; isPrimary?: boolean }>,
  ) {
    const assetIds = items.map((i) => i.assetId);
    if (new Set(assetIds).size !== assetIds.length) throw invalid('Duplicate asset in media list');
    if (items.filter((i) => i.isPrimary).length > 1) throw invalid('Only one primary image is allowed');
    await this.db.transaction().execute(async (trx) => {
      const p = await this.row(productId, trx);
      if (p.status === 'archived') throw invalid('Archived products cannot be edited');
      if (assetIds.length) {
        const found = await trx
          .selectFrom('media_assets')
          .select('id')
          .where('id', 'in', assetIds)
          .where('archived_at', 'is', null)
          .execute();
        if (found.length !== assetIds.length) throw invalid('Unknown or archived media asset');
      }
      const variantIds = items.map((i) => i.variantId).filter((v): v is string => !!v);
      if (variantIds.length) {
        const own = await trx
          .selectFrom('variants')
          .select('id')
          .where('product_id', '=', productId)
          .where('id', 'in', variantIds)
          .execute();
        if (own.length !== new Set(variantIds).size) throw invalid('Variant does not belong to this product');
      }
      const hasPrimary = items.some((i) => i.isPrimary);
      const before = await trx
        .selectFrom('product_media')
        .select(['asset_id', 'variant_id', 'is_primary'])
        .where('product_id', '=', productId)
        .orderBy('position')
        .execute();
      await trx.deleteFrom('product_media').where('product_id', '=', productId).execute();
      if (items.length) {
        await trx
          .insertInto('product_media')
          .values(
            items.map((item, i) => ({
              product_id: productId,
              asset_id: item.assetId,
              variant_id: item.variantId ?? null,
              position: i,
              is_primary: item.isPrimary || (!hasPrimary && i === 0) ? 1 : 0,
            })),
          )
          .execute();
      }
      await this.touch(productId, trx);
      await this.audit.record(
        actor,
        {
          action: 'product.media_updated',
          entityType: 'product',
          entityId: productId,
          changes: { before: before.map((b) => b.asset_id), after: assetIds },
        },
        trx,
      );
    });
    return this.get(productId);
  }
}
