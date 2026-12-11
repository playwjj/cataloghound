import { Inject, Injectable } from '@nestjs/common';
import { sql } from 'kysely';
import type { Actor } from '../auth/actor.js';
import { AuditService } from '../audit/audit.service.js';
import { invalid } from '../common/errors.js';
import { DATABASE, type Database } from '../db/database.js';
import { DEFAULT_PRICE_LIST } from '../pricing/prices.service.js';
import { formatMoney } from '../pricing/money.js';

/** Most rows listed per finding; totals are always exact. */
const LIST_LIMIT = 200;
export const FIX_ACTIONS = ['archive_media', 'archive_drafts'] as const;
export type FixAction = (typeof FIX_ACTIONS)[number];

/**
 * Data health check (v3.0): scans the library for common problems and
 * reports them. It never changes anything by itself; the two safe clean-ups
 * (archiving unused media and stale drafts) run only when a person confirms
 * them, one audited action per item. Everything else links to the record to
 * fix by hand.
 */
@Injectable()
export class HealthService {
  constructor(
    @Inject(DATABASE) private readonly db: Database,
    private readonly audit: AuditService,
  ) {}

  async scan(opts: { staleDraftDays?: number } = {}) {
    const staleDays = Math.min(3650, Math.max(1, opts.staleDraftDays ?? 90));
    const staleBefore = new Date(Date.now() - staleDays * 86400_000);

    // Barcodes used by more than one active variant.
    const dupCodes = await this.db
      .selectFrom('variants')
      .select(['barcode', (eb) => eb.fn.countAll<number>().as('n')])
      .where('barcode', 'is not', null)
      .where('barcode', '!=', '')
      .where('status', '=', 'active')
      .groupBy('barcode')
      .having((eb) => eb.fn.countAll(), '>', 1)
      .orderBy('barcode')
      .execute();
    const dupRows = dupCodes.length
      ? await this.db
          .selectFrom('variants')
          .innerJoin('products', 'products.id', 'variants.product_id')
          .select(['variants.barcode', 'variants.sku', 'products.id as product_id', 'products.code', 'products.name'])
          .where('variants.barcode', 'in', dupCodes.slice(0, LIST_LIMIT).map((d) => d.barcode!))
          .where('variants.status', '=', 'active')
          .orderBy('variants.sku')
          .execute()
      : [];
    const duplicateBarcodes = {
      total: dupCodes.length,
      items: dupCodes.slice(0, LIST_LIMIT).map((d) => ({
        barcode: d.barcode!,
        variants: dupRows.filter((r) => r.barcode === d.barcode).map((r) => ({ sku: r.sku, productId: r.product_id, productCode: r.code, productName: r.name })),
      })),
    };

    // Media no product, variant or collection uses.
    const orphanQuery = this.db
      .selectFrom('media_assets')
      .where('archived_at', 'is', null)
      .where((eb) => eb.not(eb.exists(eb.selectFrom('product_media').select('product_media.asset_id').whereRef('product_media.asset_id', '=', 'media_assets.id'))))
      .where((eb) => eb.not(eb.exists(eb.selectFrom('collections').select('collections.id').whereRef('collections.image_media_id', '=', 'media_assets.id'))));
    const [orphanCount, orphans] = await Promise.all([
      orphanQuery.select((eb) => eb.fn.countAll<number>().as('n')).executeTakeFirstOrThrow(),
      orphanQuery.select(['id', 'filename', 'size_bytes', 'created_at']).orderBy('created_at').limit(LIST_LIMIT).execute(),
    ]);
    const orphanMedia = {
      total: Number(orphanCount.n),
      items: orphans.map((m) => ({ id: m.id, filename: m.filename, sizeBytes: Number(m.size_bytes), createdAt: m.created_at })),
    };

    // Drafts never published and not touched for a long time.
    const draftQuery = this.db.selectFrom('products').where('status', '=', 'draft').where('published_version', 'is', null).where('updated_at', '<', staleBefore);
    const [draftCount, drafts] = await Promise.all([
      draftQuery.select((eb) => eb.fn.countAll<number>().as('n')).executeTakeFirstOrThrow(),
      draftQuery.select(['id', 'code', 'name', 'updated_at']).orderBy('updated_at').limit(LIST_LIMIT).execute(),
    ]);
    const staleDrafts = {
      total: Number(draftCount.n),
      days: staleDays,
      items: drafts.map((d) => ({ id: d.id, code: d.code, name: d.name, updatedAt: d.updated_at })),
    };

    // Prices of zero or below.
    const priceQuery = this.db
      .selectFrom('prices')
      .innerJoin('variants', 'variants.id', 'prices.variant_id')
      .innerJoin('products', 'products.id', 'variants.product_id')
      .where('prices.price_list', '=', DEFAULT_PRICE_LIST)
      .where('prices.amount', '<=', sql<number>`0`)
      .where('products.status', '!=', 'archived');
    const [priceCount, prices] = await Promise.all([
      priceQuery.select((eb) => eb.fn.countAll<number>().as('n')).executeTakeFirstOrThrow(),
      priceQuery
        .select(['variants.sku', 'prices.currency', 'prices.amount', 'products.id as product_id', 'products.code'])
        .orderBy('variants.sku')
        .limit(LIST_LIMIT)
        .execute(),
    ]);
    const badPrices = {
      total: Number(priceCount.n),
      items: prices.map((p) => ({ sku: p.sku, currency: p.currency, amount: formatMoney(p.amount) ?? String(p.amount), productId: p.product_id, productCode: p.code })),
    };

    // Products without a category.
    const uncatQuery = this.db.selectFrom('products').where('status', '!=', 'archived').where('category_id', 'is', null);
    const [uncatCount, uncat] = await Promise.all([
      uncatQuery.select((eb) => eb.fn.countAll<number>().as('n')).executeTakeFirstOrThrow(),
      uncatQuery.select(['id', 'code', 'name']).orderBy('code').limit(LIST_LIMIT).execute(),
    ]);
    const uncategorized = { total: Number(uncatCount.n), items: uncat.map((p) => ({ id: p.id, code: p.code, name: p.name })) };

    return { scannedAt: new Date(), duplicateBarcodes, orphanMedia, staleDrafts, badPrices, uncategorized };
  }

  /**
   * Run a confirmed clean-up. Each item is re-checked (still unused / still a
   * stale draft) right before it is archived; items that no longer qualify
   * are skipped and reported.
   */
  async fix(actor: Actor, action: FixAction, ids: string[], opts: { staleDraftDays?: number } = {}) {
    if (!FIX_ACTIONS.includes(action)) throw invalid(`Unknown action ${action}`);
    const unique = [...new Set(ids)];
    if (!unique.length) throw invalid('ids must not be empty');
    if (unique.length > 500) throw invalid('At most 500 items at a time');
    const done: string[] = [];
    const skipped: string[] = [];
    const now = new Date();
    if (action === 'archive_media') {
      for (const id of unique) {
        const r = await this.db
          .updateTable('media_assets')
          .set({ archived_at: now })
          .where('id', '=', id)
          .where('archived_at', 'is', null)
          .where((eb) => eb.not(eb.exists(eb.selectFrom('product_media').select('product_media.asset_id').where('product_media.asset_id', '=', id))))
          .where((eb) => eb.not(eb.exists(eb.selectFrom('collections').select('collections.id').where('collections.image_media_id', '=', id))))
          .executeTakeFirst();
        if (Number(r.numUpdatedRows)) {
          done.push(id);
          await this.audit.record(actor, { action: 'media.archived', entityType: 'media', entityId: id, changes: { reason: 'health check: unused' } });
        } else skipped.push(id);
      }
    } else {
      const staleBefore = new Date(Date.now() - Math.min(3650, Math.max(1, opts.staleDraftDays ?? 90)) * 86400_000);
      for (const id of unique) {
        const r = await this.db
          .updateTable('products')
          .set({ status: 'archived', archived_at: now, updated_at: now, lock_version: sql`lock_version + 1` })
          .where('id', '=', id)
          .where('status', '=', 'draft')
          .where('published_version', 'is', null)
          .where('updated_at', '<', staleBefore)
          .executeTakeFirst();
        if (Number(r.numUpdatedRows)) {
          done.push(id);
          await this.audit.record(actor, { action: 'product.archived', entityType: 'product', entityId: id, changes: { reason: 'health check: stale draft' } });
        } else skipped.push(id);
      }
    }
    return { action, done: done.length, skipped };
  }
}
