import { Inject, Injectable } from '@nestjs/common';
import { sql } from 'kysely';
import type { Actor } from '../auth/actor.js';
import { SettingsService } from '../settings/settings.service.js';
import { AuditService } from '../audit/audit.service.js';
import { pathIds } from '../catalog/categories.service.js';
import { AdapterRegistry } from '../channels/adapters.js';
import { readSyncSettings } from '../channels/sync-settings.js';
import { invalid, notFound } from '../common/errors.js';
import { newId } from '../common/ids.js';
import { parseJson } from '../common/json.js';
import { DATABASE, type Database } from '../db/database.js';
import type { ChannelConnectionsTable } from '../db/schema.js';
import { DEFAULT_PRICE_LIST } from '../pricing/prices.service.js';
import { formatMoney } from '../pricing/money.js';
import {
  CHECK_TYPES,
  cleanParams,
  defaultRules,
  evaluate,
  SEVERITIES,
  type CheckType,
  type ReadinessIssue,
  type ReadinessRule,
  type ReadinessStatus,
  type ReadinessSubject,
  type RuleParams,
  type Severity,
} from './readiness.js';

export interface RuleInput {
  check: CheckType;
  severity: Severity;
  categoryId?: string | null;
  params?: RuleParams;
  enabled?: boolean;
}

const SEEDED = (connectionId: string) => `readiness.seeded:${connectionId}`;
const BATCH = 200;

export function ruleView(r: ReadinessRule & { position?: number }) {
  return { id: r.id, check: r.check, severity: r.severity, categoryId: r.categoryId, params: r.params, enabled: r.enabled };
}

/**
 * Readiness per product and channel connection. Results are kept in
 * product_readiness and refreshed when a product, its prices or the rules
 * change (refreshStale, run by the scheduler and before readiness queries);
 * the pre-sync check evaluates the published snapshot - what is actually
 * sent - at push time.
 */
@Injectable()
export class ReadinessService {
  constructor(
    @Inject(DATABASE) private readonly db: Database,
    private readonly registry: AdapterRegistry,
    private readonly audit: AuditService,
    private readonly settings: SettingsService,
  ) {}

  // ------------------------------------------------------------ connections

  /** Active connections that receive products (readiness applies to these). */
  async connections(): Promise<ChannelConnectionsTable[]> {
    const rows = await this.db.selectFrom('channel_connections').selectAll().where('archived_at', 'is', null).where('status', '=', 'active').orderBy('name').execute();
    return rows.filter((c) => this.registry.profile(c).capabilities.includes('product.push'));
  }

  private async connection(id: string) {
    const c = await this.db.selectFrom('channel_connections').selectAll().where('id', '=', id).where('archived_at', 'is', null).executeTakeFirst();
    if (!c) throw notFound('Connection');
    return c;
  }

  // ------------------------------------------------------------------ rules

  /** The connection's rules; the platform's factory set is written the first time. */
  async rules(connectionId: string): Promise<Array<ReadinessRule & { position: number }>> {
    const c = await this.connection(connectionId);
    const seeded = await this.db.selectFrom('settings').select('key').where('key', '=', SEEDED(connectionId)).executeTakeFirst();
    if (!seeded) {
      await this.db.transaction().execute(async (trx) => {
        const now = new Date();
        const inserted = await trx
          .insertInto('settings')
          .ignore()
          .values({ key: SEEDED(connectionId), value: 'true', updated_at: now })
          .executeTakeFirst();
        if (Number(inserted.numInsertedOrUpdatedRows ?? 0) === 0) return;
        const defaults = defaultRules(c.platform === 'connector' ? 'default' : c.platform);
        await trx
          .insertInto('readiness_rules')
          .values(
            defaults.map((d, i) => ({
              id: newId(),
              connection_id: connectionId,
              category_id: null,
              check_type: d.check,
              params: JSON.stringify(d.params),
              severity: d.severity,
              enabled: 1,
              position: i,
              created_at: now,
              updated_at: now,
            })),
          )
          .execute();
      });
    }
    const rows = await this.db.selectFrom('readiness_rules').selectAll().where('connection_id', '=', connectionId).orderBy('position').execute();
    return rows.map((r) => ({
      id: r.id,
      categoryId: r.category_id,
      check: r.check_type as CheckType,
      params: parseJson<RuleParams>(r.params, {}),
      severity: r.severity as Severity,
      enabled: r.enabled === 1,
      position: r.position,
    }));
  }

  /** Replace the connection's rule list (the console edits it as one table). */
  async replaceRules(actor: Actor, connectionId: string, input: RuleInput[]) {
    const before = (await this.rules(connectionId)).map(ruleView);
    const categoryIds = [...new Set(input.map((r) => r.categoryId).filter((x): x is string => !!x))];
    const known = categoryIds.length ? await this.db.selectFrom('categories').select('id').where('id', 'in', categoryIds).execute() : [];
    const knownIds = new Set(known.map((k) => k.id));
    const seen = new Set<string>();
    const rows = input.map((r, i) => {
      if (!CHECK_TYPES.includes(r.check)) throw invalid(`Unknown check "${r.check}"`, { line: i });
      if (!SEVERITIES.includes(r.severity)) throw invalid('severity must be block or warn', { line: i });
      const categoryId = r.categoryId ?? null;
      if (categoryId && !knownIds.has(categoryId)) throw invalid(`Unknown category ${categoryId}`, { line: i });
      const key = `${r.check}|${categoryId ?? ''}`;
      if (seen.has(key)) throw invalid(`The ${r.check} check is listed twice for the same scope`, { line: i });
      seen.add(key);
      const params = cleanParams(r.check, r.params);
      if (typeof params === 'string') throw invalid(`${r.check}: ${params}`, { line: i });
      return { check: r.check, severity: r.severity, categoryId, params, enabled: r.enabled !== false };
    });
    const now = new Date();
    await this.db.transaction().execute(async (trx) => {
      await trx.deleteFrom('readiness_rules').where('connection_id', '=', connectionId).execute();
      if (rows.length) {
        await trx
          .insertInto('readiness_rules')
          .values(
            rows.map((r, i) => ({
              id: newId(),
              connection_id: connectionId,
              category_id: r.categoryId,
              check_type: r.check,
              params: JSON.stringify(r.params),
              severity: r.severity,
              enabled: r.enabled ? 1 : 0,
              position: i,
              created_at: now,
              updated_at: now,
            })),
          )
          .execute();
      }
      await this.audit.record(actor, { action: 'readiness.rules_updated', entityType: 'channel_connection', entityId: connectionId, changes: { before, after: rows } }, trx);
    });
    await this.invalidate(connectionId);
    return (await this.rules(connectionId)).map(ruleView);
  }

  /** Back to the platform's factory rules. */
  async resetRules(actor: Actor, connectionId: string) {
    const c = await this.connection(connectionId);
    const defaults = defaultRules(c.platform === 'connector' ? 'default' : c.platform);
    return this.replaceRules(
      actor,
      connectionId,
      defaults.map((d) => ({ check: d.check, severity: d.severity, params: d.params })),
    );
  }

  /** Forget evaluated results for a connection (rules or store currency changed). */
  async invalidate(connectionId: string) {
    await this.db.deleteFrom('product_readiness').where('connection_id', '=', connectionId).execute();
  }

  // --------------------------------------------------------------- subjects

  private async categoryPaths(ids: string[]) {
    if (!ids.length) return new Map<string, string[]>();
    const rows = await this.db.selectFrom('categories').select(['id', 'path']).where('id', 'in', ids).execute();
    return new Map(rows.map((r) => [r.id, pathIds(r.path)]));
  }

  private async pricesFor(variantIds: string[]) {
    const out = new Map<string, Map<string, string>>();
    for (let i = 0; i < variantIds.length; i += 1000) {
      const chunk = variantIds.slice(i, i + 1000);
      const rows = await this.db
        .selectFrom('prices')
        .select(['variant_id', 'currency', 'amount'])
        .where('variant_id', 'in', chunk)
        .where('price_list', '=', DEFAULT_PRICE_LIST)
        .execute();
      for (const r of rows) {
        const m = out.get(r.variant_id) ?? new Map<string, string>();
        m.set(r.currency, formatMoney(r.amount) ?? String(r.amount));
        out.set(r.variant_id, m);
      }
    }
    return out;
  }

  /** Working copies of products, loaded in bulk. */
  async workingSubjects(productIds: string[]): Promise<Map<string, ReadinessSubject>> {
    const out = new Map<string, ReadinessSubject>();
    if (!productIds.length) return out;
    const products = await this.db
      .selectFrom('products')
      .select(['id', 'name', 'brand', 'description', 'category_id', 'completeness'])
      .where('id', 'in', productIds)
      .execute();
    const translationRows = await this.db
      .selectFrom('product_translations')
      .select(['product_id', 'locale', 'name', 'description'])
      .where('product_id', 'in', productIds)
      .execute();
    const variants = await this.db
      .selectFrom('variants')
      .select(['id', 'product_id', 'sku', 'barcode', 'weight_grams'])
      .where('product_id', 'in', productIds)
      .where('status', '=', 'active')
      .orderBy('position')
      .execute();
    const images = await this.db
      .selectFrom('product_media')
      .innerJoin('media_assets', 'media_assets.id', 'product_media.asset_id')
      .select(['product_media.product_id', (eb) => eb.fn.countAll<number>().as('n')])
      .where('product_media.product_id', 'in', productIds)
      .where('media_assets.mime_type', 'like', 'image/%')
      .groupBy('product_media.product_id')
      .execute();
    const imageCount = new Map(images.map((r) => [r.product_id, Number(r.n)]));
    const paths = await this.categoryPaths([...new Set(products.map((p) => p.category_id).filter((x): x is string => !!x))]);
    const prices = await this.pricesFor(variants.map((v) => v.id));
    for (const p of products) {
      out.set(p.id, {
        name: p.name,
        brand: p.brand,
        description: p.description,
        categoryId: p.category_id,
        categoryPath: p.category_id ? (paths.get(p.category_id) ?? [p.category_id]) : [],
        completeness: Number(p.completeness),
        imageCount: imageCount.get(p.id) ?? 0,
        translations: Object.fromEntries(
          translationRows.filter((t) => t.product_id === p.id).map((t) => [t.locale, { name: t.name, description: t.description }]),
        ),
        variants: variants
          .filter((v) => v.product_id === p.id)
          .map((v) => ({ id: v.id, sku: v.sku, barcode: v.barcode, weightGrams: v.weight_grams })),
        prices,
      });
    }
    return out;
  }

  /** The published snapshot (what a push sends) with live prices; null when never published. */
  async snapshotSubject(productId: string): Promise<ReadinessSubject | null> {
    const p = await this.db.selectFrom('products').select(['published_version', 'completeness']).where('id', '=', productId).executeTakeFirst();
    if (!p?.published_version) return null;
    const v = await this.db
      .selectFrom('product_versions')
      .select('snapshot')
      .where('product_id', '=', productId)
      .where('version_no', '=', p.published_version)
      .executeTakeFirst();
    if (!v) return null;
    const snap = JSON.parse(v.snapshot);
    const variants = (snap.variants ?? []).map((x: any) => ({ id: x.id, sku: x.sku, barcode: x.barcode ?? null, weightGrams: x.weightGrams ?? null }));
    const categoryId: string | null = snap.category?.id ?? null;
    const paths = await this.categoryPaths(categoryId ? [categoryId] : []);
    return {
      name: snap.name ?? null,
      brand: snap.brand ?? null,
      description: snap.description ?? null,
      translations: snap.translations ?? {},
      categoryId,
      categoryPath: categoryId ? (paths.get(categoryId) ?? [categoryId]) : [],
      completeness: Number(p.completeness),
      imageCount: (snap.media ?? []).filter((m: any) => String(m.mimeType ?? '').startsWith('image/')).length,
      variants,
      prices: await this.pricesFor(variants.map((x: { id: string }) => x.id)),
    };
  }

  // ------------------------------------------------------------- evaluation

  private currencyOf(c: ChannelConnectionsTable) {
    return readSyncSettings(c.sync_settings).currency;
  }

  /** Evaluate and store readiness of these products on every product connection. */
  async refreshProducts(productIds: string[], connections?: ChannelConnectionsTable[]) {
    const conns = connections ?? (await this.connections());
    if (!conns.length || !productIds.length) return;
    const rules = new Map<string, ReadinessRule[]>();
    for (const c of conns) rules.set(c.id, await this.rules(c.id));
    const { contentLocales: locales } = await this.settings.get();
    for (let i = 0; i < productIds.length; i += BATCH) {
      const ids = productIds.slice(i, i + BATCH);
      const subjects = await this.workingSubjects(ids);
      const now = new Date();
      const values = [];
      for (const [productId, s] of subjects) {
        for (const c of conns) {
          const r = evaluate(s, rules.get(c.id)!, { currency: this.currencyOf(c), locales });
          values.push({ product_id: productId, connection_id: c.id, status: r.status, issues: JSON.stringify(r.issues), evaluated_at: now });
        }
      }
      if (values.length) {
        await this.db
          .insertInto('product_readiness')
          .values(values)
          .onDuplicateKeyUpdate({
            status: sql`VALUES(status)`,
            issues: sql`VALUES(issues)`,
            evaluated_at: sql`VALUES(evaluated_at)`,
          })
          .execute();
      }
    }
  }

  /**
   * Re-evaluate products whose result is missing or older than the product,
   * or than one of its prices. Archived products drop out. Bounded per call.
   */
  async refreshStale(limit = 2000) {
    const conns = await this.connections();
    // Translation checks depend on the content languages: re-evaluate everything when they change.
    const { contentLocales } = await this.settings.get();
    const key = 'readiness.locales';
    const seen = await this.db.selectFrom('settings').select('value').where('key', '=', key).executeTakeFirst();
    const now = JSON.stringify(contentLocales);
    if ((seen?.value ?? '[]') !== now) {
      await this.db.deleteFrom('product_readiness').execute();
      await this.db.insertInto('settings').values({ key, value: now, updated_at: new Date() }).onDuplicateKeyUpdate({ value: now, updated_at: new Date() }).execute();
    }
    await this.db
      .deleteFrom('product_readiness')
      .where('product_id', 'in', (eb) => eb.selectFrom('products').select('id').where('status', '=', 'archived'))
      .execute();
    if (!conns.length) return 0;
    const stale = new Set<string>();
    for (const c of conns) {
      if (stale.size >= limit) break;
      const rows = await this.db
        .selectFrom('products as p')
        .leftJoin('product_readiness as r', (j) => j.onRef('r.product_id', '=', 'p.id').on('r.connection_id', '=', c.id))
        .select('p.id')
        .where('p.status', '!=', 'archived')
        .where((eb) =>
          eb.or([
            eb('r.product_id', 'is', null),
            eb('r.evaluated_at', '<', eb.ref('p.updated_at')),
            eb.exists(
              eb
                .selectFrom('prices')
                .innerJoin('variants', 'variants.id', 'prices.variant_id')
                .select('prices.id')
                .whereRef('variants.product_id', '=', 'p.id')
                .whereRef('prices.updated_at', '>', 'r.evaluated_at'),
            ),
          ]),
        )
        .limit(limit - stale.size)
        .execute();
      for (const r of rows) stale.add(r.id);
    }
    await this.refreshProducts([...stale], conns);
    return stale.size;
  }

  /** Live readiness of one product on every product connection (also stored). */
  async forProduct(productId: string) {
    const p = await this.db.selectFrom('products').select(['id', 'status']).where('id', '=', productId).executeTakeFirst();
    if (!p) throw notFound('Product');
    const conns = await this.connections();
    if (p.status !== 'archived') await this.refreshProducts([productId], conns);
    const rows = await this.db.selectFrom('product_readiness').selectAll().where('product_id', '=', productId).execute();
    return conns.map((c) => {
      const r = rows.find((x) => x.connection_id === c.id);
      return {
        connectionId: c.id,
        connectionName: c.name,
        platform: c.platform,
        status: (r?.status ?? null) as ReadinessStatus | null,
        issues: parseJson<ReadinessIssue[]>(r?.issues, []),
      };
    });
  }

  /** Counts per connection and status (after refreshing stale results). */
  async summary() {
    await this.refreshStale();
    const conns = await this.connections();
    const rows = await this.db
      .selectFrom('product_readiness')
      .innerJoin('products', 'products.id', 'product_readiness.product_id')
      .select(['product_readiness.connection_id', 'product_readiness.status', (eb) => eb.fn.countAll<number>().as('n')])
      .where('products.status', '!=', 'archived')
      .groupBy(['product_readiness.connection_id', 'product_readiness.status'])
      .execute();
    return conns.map((c) => {
      const count = (s: string) => Number(rows.find((r) => r.connection_id === c.id && r.status === s)?.n ?? 0);
      return { connectionId: c.id, connectionName: c.name, platform: c.platform, ready: count('ready'), warning: count('warning'), blocked: count('blocked') };
    });
  }

  /** Stored readiness for a page of products: productId -> per-connection status. */
  async forProducts(productIds: string[]) {
    const out = new Map<string, Array<{ connectionId: string; status: ReadinessStatus; issues: ReadinessIssue[] }>>();
    if (!productIds.length) return out;
    const rows = await this.db.selectFrom('product_readiness').selectAll().where('product_id', 'in', productIds).execute();
    for (const r of rows) {
      const list = out.get(r.product_id) ?? [];
      list.push({ connectionId: r.connection_id, status: r.status as ReadinessStatus, issues: parseJson<ReadinessIssue[]>(r.issues, []) });
      out.set(r.product_id, list);
    }
    return out;
  }

  /**
   * Pre-sync check: evaluate the published snapshot against the
   * connection's rules. Returns the blocking issues (empty = may be pushed)
   * and every issue found.
   */
  async precheck(connection: ChannelConnectionsTable, productId: string) {
    const subject = await this.snapshotSubject(productId);
    if (!subject) return { blocking: [] as ReadinessIssue[], issues: [] as ReadinessIssue[] };
    const { contentLocales: locales } = await this.settings.get();
    const r = evaluate(subject, await this.rules(connection.id), { currency: this.currencyOf(connection), locales });
    return { blocking: r.issues.filter((i) => i.severity === 'block'), issues: r.issues };
  }
}
