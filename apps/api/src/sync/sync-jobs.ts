import { Injectable } from '@nestjs/common';
import { SYSTEM_ACTOR } from '../auth/actor.js';
import { SettingsService } from '../settings/settings.service.js';
import { sameLocale } from '../common/locales.js';
import { CategoriesService } from '../catalog/categories.service.js';
import { MediaService, MAX_UPLOAD_BYTES } from '../catalog/media.service.js';
import { ProductsService } from '../catalog/products.service.js';
import { MappingsService } from '../channels/mappings.service.js';
import type { InventorySet, RemoteProduct } from '../channels/model.js';
import { ApiError } from '../common/errors.js';
import { InventoryService } from '../inventory/inventory.service.js';
import { PermanentJobError, type JobHandler } from '../jobs/jobs.types.js';
import { OrdersService } from '../orders/orders.service.js';
import { PricesService } from '../pricing/prices.service.js';
import { ProductSync, ReadinessBlocked, type PushOutcome } from './product-sync.js';
import { NotificationsService } from '../notifications/notifications.service.js';
import { SyncBase, type SyncRun } from './sync-base.js';
import { ChangeFeed, TOPICS } from '../events/change-feed.js';

export const SYNC_JOB = {
  pushProducts: 'sync.products.push',
  pushInventory: 'sync.inventory.push',
  pullOrders: 'sync.orders.pull',
  linkProducts: 'sync.products.link',
  fulfillOrder: 'sync.orders.fulfill',
  pullTranslations: 'sync.translations.pull',
} as const;

export interface PushProductsPayload {
  productIds?: string[];
  all?: boolean;
  /** Write every product even when nothing differs (re-assert the library over channel edits to fields that are not compared). */
  force?: boolean;
}
export interface PushInventoryPayload {
  inventoryItemIds?: string[];
  all?: boolean;
}
export interface LinkPayload {
  importUnmatched?: boolean;
}

function message(e: unknown) {
  if (e instanceof ApiError) {
    const body = e.getResponse() as { error: { message: string; details?: any } };
    const d = body.error.details;
    return d?.missing ? `${body.error.message}: ${d.missing.join(', ')}` : body.error.message;
  }
  return e instanceof Error ? e.message : String(e);
}

@Injectable()
export class SyncJobs {
  constructor(
    private readonly base: SyncBase,
    private readonly productSync: ProductSync,
    private readonly orders: OrdersService,
    private readonly mappings: MappingsService,
    private readonly products: ProductsService,
    private readonly prices: PricesService,
    private readonly media: MediaService,
    private readonly categories: CategoriesService,
    private readonly inventory: InventoryService,
    private readonly feed: ChangeFeed,
    private readonly notifications: NotificationsService,
    private readonly settings: SettingsService,
  ) {}

  /** Tell the dispatcher that products got linked here (materialized collections may gain members). */
  private async productsLinked(run: SyncRun) {
    await this.feed.emit(this.db, TOPICS.channelProductsLinked, 'connection', [run.connection.id]);
  }

  private get db() {
    return this.base.db;
  }

  handlers(): JobHandler[] {
    return [
      { type: SYNC_JOB.pushProducts, maxAttempts: 5, run: (ctx) => this.base.run(ctx, (r) => this.pushProducts(r)) },
      { type: SYNC_JOB.pushInventory, maxAttempts: 5, run: (ctx) => this.base.run(ctx, (r) => this.pushInventory(r)) },
      { type: SYNC_JOB.pullOrders, maxAttempts: 5, run: (ctx) => this.base.run(ctx, (r) => this.pullOrders(r)) },
      { type: SYNC_JOB.linkProducts, maxAttempts: 2, run: (ctx) => this.base.run(ctx, (r) => this.linkProducts(r)) },
      { type: SYNC_JOB.pullTranslations, maxAttempts: 3, run: (ctx) => this.base.run(ctx, (r) => this.pullTranslations(r)) },
    ];
  }

  // ------------------------------------------------------------ products

  private async pushProducts(run: SyncRun) {
    const payload = run.ctx.job.payload as PushProductsPayload;
    let ids = [...new Set(payload.productIds ?? [])];
    if (payload.all) {
      const mapped = await this.db
        .selectFrom('channel_mappings')
        .select('internal_id')
        .where('connection_id', '=', run.connection.id)
        .where('object_type', '=', 'product')
        .execute();
      const published = await this.db
        .selectFrom('products')
        .select('id')
        .where('status', '=', 'published')
        .orderBy('code')
        .execute();
      ids = [...new Set([...published.map((p) => p.id), ...mapped.map((m) => m.internal_id)])];
    }
    const counts: Record<PushOutcome | 'failed' | 'blocked', number> = { created: 0, updated: 0, linked: 0, skipped: 0, unchanged: 0, failed: 0, blocked: 0 };
    const errors: Array<{ productId: string; message: string }> = [];
    const blockedProducts: Array<{ productId: string; code: string | null; issues: unknown[] }> = [];
    run.stats = { newConflicts: 0 };
    await run.ctx.progress(0, ids.length);
    for (const [i, id] of ids.entries()) {
      try {
        counts[await this.productSync.push(run, id, { force: payload.force })]++;
      } catch (e) {
        if (e instanceof PermanentJobError) throw e;
        if (e instanceof ReadinessBlocked) {
          // Not sent: listed in the result with its reasons, nothing reached the channel.
          counts.blocked++;
          const p = await this.db.selectFrom('products').select('code').where('id', '=', id).executeTakeFirst();
          if (blockedProducts.length < 500) blockedProducts.push({ productId: id, code: p?.code ?? null, issues: e.issues });
          await this.base.recordError(run.connection.id, 'product', id, e.message);
          await run.ctx.log('warn', `${p?.code ?? id}: ${e.message}`);
          await run.ctx.progress(i + 1);
          continue;
        }
        counts.failed++;
        const msg = message(e);
        if (errors.length < 200) errors.push({ productId: id, message: msg });
        await this.base.recordError(run.connection.id, 'product', id, msg);
        await run.ctx.log('error', `Product ${id}: ${msg}`);
      }
      await run.ctx.progress(i + 1);
    }
    await run.ctx.log(
      counts.failed ? 'warn' : 'info',
      `Created ${counts.created}, updated ${counts.updated}, linked ${counts.linked}, unchanged ${counts.unchanged}, skipped ${counts.skipped}, blocked ${counts.blocked}, failed ${counts.failed}`,
    );
    if (counts.created || counts.linked) await this.productsLinked(run);
    if (run.stats.newConflicts) {
      await this.notifications.notify({
        kind: 'sync.conflicts',
        severity: 'warning',
        title: `${run.stats.newConflicts} new conflict(s) on ${run.connection.name}`,
        link: '/sync/conflicts',
        data: { connectionId: run.connection.id, connectionName: run.connection.name, count: run.stats.newConflicts },
        permission: 'sync.operate',
      });
    }
    return {
      ...counts,
      errors,
      blockedProducts,
      conflictsOpened: run.stats.newConflicts,
      ...(run.stats.translated || run.stats.translationProblems
        ? { translationsSent: run.stats.translated ?? 0, translationProblems: run.stats.translationProblems ?? 0 }
        : {}),
    };
  }

  // -------------------------------------------------------- translations

  /**
   * Bring translations the store already has into the library (v3.1): for
   * linked products and the content languages, fill only fields the library
   * has no translation for - library translations are never overwritten.
   * Changes land in the working draft; publishing sends them on.
   */
  private async pullTranslations(run: SyncRun) {
    const client = run.client.translations;
    if (!client) throw new PermanentJobError(`${run.connection.platform} does not support translations`);
    const { contentLocales } = await this.settings.get();
    if (!contentLocales.length) throw new PermanentJobError('No content languages are set (Settings → Content languages)');
    const store = await client.locales().catch(() => null);
    const locales = store ? contentLocales.filter((l) => store.some((s) => !s.primary && sameLocale(s.locale, l))) : contentLocales;
    const remoteOf = (l: string) => store?.find((s) => sameLocale(s.locale, l))?.locale ?? l;
    if (!locales.length) {
      await run.ctx.log('warn', `The store has none of the content languages (${contentLocales.join(', ')})`);
      return { checked: 0, updated: 0, fieldsFilled: 0, failed: 0 };
    }
    const mapped = await this.db
      .selectFrom('channel_mappings as m')
      .innerJoin('products as p', 'p.id', 'm.internal_id')
      .select(['m.internal_id as id', 'm.external_id as externalId', 'p.code'])
      .where('m.connection_id', '=', run.connection.id)
      .where('m.object_type', '=', 'product')
      .where('p.status', '!=', 'archived')
      .orderBy('p.code')
      .execute();
    await run.ctx.progress(0, mapped.length);
    const actor = { ...SYSTEM_ACTOR, name: `sync: ${run.connection.name}` };
    let updated = 0;
    let fieldsFilled = 0;
    let failed = 0;
    const errors: Array<{ productId: string; code: string; message: string }> = [];
    for (const [i, m] of mapped.entries()) {
      try {
        const remote = await client.getProductTranslations(m.externalId, locales.map(remoteOf));
        const library = await this.products.translations(m.id);
        const patch: Record<string, { name: string | null; description: string | null; seoTitle: string | null; seoDescription: string | null }> = {};
        for (const l of locales) {
          const r = remote[remoteOf(l)];
          if (!r) continue;
          const have = Object.entries(library).find(([k]) => sameLocale(k, l))?.[1] ?? { name: null, description: null, seoTitle: null, seoDescription: null };
          const next = { ...have };
          let filled = 0;
          const fill = (k: keyof typeof next, v: string | null | undefined) => {
            if (!next[k] && v) {
              next[k] = v;
              filled++;
            }
          };
          fill('name', r.title);
          fill('description', r.descriptionHtml);
          fill('seoTitle', r.seoTitle);
          fill('seoDescription', r.seoDescription);
          if (filled) {
            patch[l] = next;
            fieldsFilled += filled;
          }
        }
        if (Object.keys(patch).length) {
          await this.products.update(actor, m.id, null, { translations: patch });
          updated++;
        }
      } catch (e) {
        failed++;
        if (errors.length < 200) errors.push({ productId: m.id, code: m.code, message: message(e) });
        await run.ctx.log('warn', `${m.code}: ${message(e)}`);
      }
      await run.ctx.progress(i + 1);
    }
    await run.ctx.log('info', `Checked ${mapped.length}, filled ${fieldsFilled} field(s) on ${updated} product(s), failed ${failed}`);
    return { checked: mapped.length, updated, fieldsFilled, failed, errors };
  }

  // ----------------------------------------------------------- inventory

  /**
   * Push "available" per mapped item and channel location. Orders are pulled
   * first so sales on the channel are booked before we overwrite its stock.
   * Shopify sets are compare-and-set against the last pushed value: if the
   * channel moved meanwhile, we re-read and set again (the library is authoritative).
   * Items whose stock has never been established at a mapped location are
   * skipped: they were linked or imported from the channel, the library
   * holds no stock of its own for them, and pushing its zero would wipe the
   * channel's stock. Only movements that set or correct on_hand lift the
   * skip (see the ledger query below); order-lifecycle movements (commit,
   * release, ship) do not - an imported item that merely sold once carries
   * a commit on its ledger but still no on_hand of the library's own.
   */
  private async pushInventory(run: SyncRun) {
    const payload = run.ctx.job.payload as PushInventoryPayload;
    if (run.settings.pullOrders) {
      try {
        await this.pullOrders(run);
      } catch (e) {
        await run.ctx.log('warn', `Order pull before inventory push failed: ${message(e)}`);
      }
    }
    const map = run.settings.locationMap;
    const internalLocations = Object.keys(map);
    if (!internalLocations.length) {
      await run.ctx.log('warn', 'No locations are mapped in the sync settings; nothing to push');
      return { pushed: 0, unchanged: 0, skipped: 0, failed: 0 };
    }
    let itemQuery = this.db
      .selectFrom('channel_mappings as im')
      .innerJoin('inventory_items', 'inventory_items.id', 'im.internal_id')
      .innerJoin('channel_mappings as vm', (j) =>
        j
          .onRef('vm.internal_id', '=', 'inventory_items.variant_id')
          .on('vm.object_type', '=', 'variant')
          .on('vm.connection_id', '=', run.connection.id),
      )
      .innerJoin('variants', 'variants.id', 'inventory_items.variant_id')
      .innerJoin('channel_mappings as pm', (j) =>
        j
          .onRef('pm.internal_id', '=', 'variants.product_id')
          .on('pm.object_type', '=', 'product')
          .on('pm.connection_id', '=', run.connection.id),
      )
      .select([
        'inventory_items.id as item_id',
        'inventory_items.tracked',
        'variants.sku',
        'im.external_id as item_ext',
        'vm.external_id as variant_ext',
        'pm.external_id as product_ext',
      ])
      .where('im.connection_id', '=', run.connection.id)
      .where('im.object_type', '=', 'inventory_item');
    if (!payload.all) {
      const ids = [...new Set(payload.inventoryItemIds ?? [])];
      if (!ids.length) return { pushed: 0, unchanged: 0, skipped: 0, failed: 0 };
      itemQuery = itemQuery.where('inventory_items.id', 'in', ids);
    }
    const items = (await itemQuery.execute()).filter((r) => r.tracked);
    if (!items.length) return { pushed: 0, unchanged: 0, skipped: 0, failed: 0 };

    const levels = await this.db
      .selectFrom('inventory_levels')
      .select(['inventory_item_id', 'location_id', 'available'])
      .where('inventory_item_id', 'in', items.map((i) => i.item_id))
      .where('location_id', 'in', internalLocations)
      .execute();
    const state = await this.db
      .selectFrom('channel_inventory_state')
      .selectAll()
      .where('connection_id', '=', run.connection.id)
      .where('inventory_item_id', 'in', items.map((i) => i.item_id))
      .execute();
    const last = new Map(state.map((s) => [`${s.inventory_item_id}|${s.external_location_id}`, s.quantity]));
    const externalLocations = [...new Set(Object.values(map))];

    // The skip is lifted only by movements that establish on-hand
    // knowledge: receive and transfer put stock on hand, adjust and count
    // set or correct it directly. Order-lifecycle movements (commit,
    // release, ship), holds and incoming expectations never prove the
    // library holds stock of its own. (discard needs no listing: it can
    // only write off stock a hold took out of available, which traces
    // back to one of the listed actions.)
    const ledgerRows = await this.db
      .selectFrom('inventory_ledger')
      .innerJoin('inventory_movements', 'inventory_movements.id', 'inventory_ledger.movement_id')
      .select([
        'inventory_ledger.inventory_item_id as inventory_item_id',
        'inventory_ledger.location_id as location_id',
      ])
      .where('inventory_ledger.inventory_item_id', 'in', items.map((i) => i.item_id))
      .where('inventory_ledger.location_id', 'in', internalLocations)
      .where('inventory_movements.action', 'in', ['receive', 'adjust', 'count', 'transfer'])
      .groupBy(['inventory_ledger.inventory_item_id', 'inventory_ledger.location_id'])
      .execute();
    const moved = new Set(ledgerRows.map((r) => `${r.inventory_item_id}|${r.location_id}`));
    const internalByExternal = new Map<string, string[]>();
    for (const [internal, external] of Object.entries(map)) {
      const list = internalByExternal.get(external) ?? [];
      list.push(internal);
      internalByExternal.set(external, list);
    }

    const sets: Array<InventorySet & { itemId: string; sku: string }> = [];
    let unchanged = 0;
    let skipped = 0;
    const skippedSkus: string[] = [];
    for (const it of items) {
      for (const ext of externalLocations) {
        const hasMovements = (internalByExternal.get(ext) ?? []).some((loc) => moved.has(`${it.item_id}|${loc}`));
        if (!hasMovements) {
          skipped++;
          if (!skippedSkus.includes(it.sku)) skippedSkus.push(it.sku);
          continue;
        }
        const qty = levels
          .filter((l) => l.inventory_item_id === it.item_id && map[l.location_id] === ext)
          .reduce((sum, l) => sum + Number(l.available), 0);
        const quantity = Math.max(0, qty);
        const prev = last.get(`${it.item_id}|${ext}`);
        if (prev === quantity && !payload.all) {
          unchanged++;
          continue;
        }
        sets.push({
          itemId: it.item_id,
          sku: it.sku,
          inventoryItemExternalId: it.item_ext,
          variantExternalId: it.variant_ext,
          productExternalId: it.product_ext,
          locationExternalId: ext,
          quantity,
          changeFrom: prev ?? null,
        });
      }
    }
    if (skipped) {
      await run.ctx.log(
        'warn',
        `Skipped ${skipped} stock update(s) for items with no on-hand stock history at a mapped location (channel stock kept): ${skippedSkus.join(', ')}`,
      );
    }
    await run.ctx.progress(0, sets.length);
    let pushed = 0;
    let failed = 0;
    const save = async (s: (typeof sets)[number]) => {
      const now = new Date();
      await this.db
        .insertInto('channel_inventory_state')
        .values({
          connection_id: run.connection.id,
          inventory_item_id: s.itemId,
          external_location_id: s.locationExternalId,
          quantity: s.quantity,
          pushed_at: now,
        })
        .onDuplicateKeyUpdate({ quantity: s.quantity, pushed_at: now })
        .execute();
    };
    for (let i = 0; i < sets.length; i += 100) {
      const chunk = sets.slice(i, i + 100);
      const results = await run.client.setInventory(chunk, `inv-${run.ctx.job.id}-${run.ctx.job.attempt}-${i}`);
      for (const [j, r] of results.entries()) {
        const s = chunk[j]!;
        if (r.ok) {
          pushed++;
          await save(s);
        } else if (r.stale) {
          if (r.current === s.quantity) {
            pushed++;
            await save(s);
            continue;
          }
          // The channel changed outside our knowledge (e.g. staff edit): the library wins.
          const [retry] = await run.client.setInventory(
            [{ ...s, changeFrom: r.current }],
            `inv-${run.ctx.job.id}-${run.ctx.job.attempt}-${i}-${j}-r`,
          );
          if (retry?.ok) {
            pushed++;
            await save(s);
            await run.ctx.log('warn', `${s.sku}: channel stock was ${r.current ?? 'unknown'}, set to ${s.quantity}`);
          } else {
            failed++;
            await run.ctx.log('error', `${s.sku}: stock changed on the channel while pushing; will retry next time`);
          }
        } else {
          failed++;
          await run.ctx.log('error', `${s.sku}: ${r.message}`);
        }
      }
      await run.ctx.progress(Math.min(sets.length, i + chunk.length));
    }
    await run.ctx.log(failed ? 'warn' : 'info', `Stock pushed ${pushed}, unchanged ${unchanged}, skipped ${skipped}, failed ${failed}`);
    if (failed && !pushed) throw new Error(`All ${failed} stock updates failed`);
    return { pushed, unchanged, skipped, failed };
  }

  // -------------------------------------------------------------- orders

  async pullOrders(run: SyncRun) {
    const since = run.connection.orders_cursor ?? new Date().toISOString();
    let page: string | null = null;
    let newest = since;
    let created = 0;
    let updated = 0;
    let problems = 0;
    let pages = 0;
    do {
      const r = await run.client.pullOrders(since, page);
      for (const o of r.orders) {
        const res = await this.orders.importOrder(run.connection.id, o, {
          orderLocationId: run.settings.orderLocationId,
          actor: { ...SYSTEM_ACTOR, name: `sync: ${run.connection.name}` },
        });
        if (res.created) created++;
        else updated++;
        if (res.inventoryError) {
          problems++;
          await run.ctx.log('warn', `${o.name}: ${res.inventoryError}`);
        }
        if (o.updatedAt > newest) newest = o.updatedAt;
      }
      page = r.next;
      await run.ctx.progress(created + updated);
      if (++pages > 200) break;
    } while (page);
    // Platforms may report updates with the same second; the boundary is re-read next time (imports are idempotent).
    await this.base.setOrdersCursor(run.connection.id, newest);
    run.connection.orders_cursor = newest;
    await run.ctx.log('info', `Orders new ${created}, updated ${updated}${problems ? `, with stock problems ${problems}` : ''}`);
    return { created, updated, problems };
  }

  // ---------------------------------------------------------------- link

  /**
   * Onboard an existing store: match platform products to ours by SKU and
   * record the links (no data is changed on either side). Optionally import
   * unmatched platform products as drafts.
   */
  private async linkProducts(run: SyncRun) {
    const payload = run.ctx.job.payload as LinkPayload;
    let cursor: string | null = null;
    let linked = 0;
    let imported = 0;
    let unmatched = 0;
    let ambiguous = 0;
    let seen = 0;
    const unmatchedSkus: string[] = [];
    do {
      const r = await run.client.listProducts(cursor);
      for (const remote of r.products) {
        seen++;
        const skus = remote.variants.map((v) => v.sku).filter(Boolean);
        const ours = skus.length
          ? await this.db.selectFrom('variants').select(['id', 'sku', 'product_id']).where('sku', 'in', skus).execute()
          : [];
        const productIds = [...new Set(ours.map((v) => v.product_id))];
        if (productIds.length > 1) {
          ambiguous++;
          await run.ctx.log('warn', `${remote.title}: SKUs belong to ${productIds.length} different products; not linked`);
          continue;
        }
        if (productIds.length === 1) {
          const n = await this.productSync.link(run, productIds[0]!, remote, ours);
          await this.backfillLinked(run, productIds[0]!, remote, ours);
          // Remember the channel values as the agreed base: the next push only sends what we change.
          await this.seedState(run, productIds[0]!, remote, ours);
          await this.seedStock(run, remote, ours);
          linked++;
          if (n < remote.variants.length) {
            await run.ctx.log('warn', `${remote.title}: ${remote.variants.length - n} channel variants have no matching SKU`);
          }
          continue;
        }
        if (payload.importUnmatched && skus.length === remote.variants.length && skus.length) {
          try {
            await this.importRemote(run, remote);
            imported++;
          } catch (e) {
            await run.ctx.log('error', `${remote.title}: import failed: ${message(e)}`);
          }
        } else {
          unmatched++;
          if (unmatchedSkus.length < 200) unmatchedSkus.push(...skus.slice(0, 5));
        }
      }
      cursor = r.next;
      await run.ctx.progress(seen);
    } while (cursor);
    await run.ctx.log('info', `Channel products ${seen}: linked ${linked}, imported ${imported}, unmatched ${unmatched}, ambiguous ${ambiguous}`);
    if (linked || imported) await this.productsLinked(run);
    return { seen, linked, imported, unmatched, ambiguous, unmatchedSkus };
  }

  private async seedState(run: SyncRun, productId: string, remote: RemoteProduct, ours: Array<{ id: string; sku: string }>) {
    const fields: Record<string, unknown> = {
      title: remote.title,
      descriptionHtml: remote.descriptionHtml,
      vendor: remote.vendor,
      productType: remote.productType,
    };
    const bySku = new Map(remote.variants.map((v) => [v.sku, v]));
    for (const v of ours) {
      const rv = bySku.get(v.sku);
      if (!rv) continue;
      fields[`variant:${v.id}:price`] = rv.price;
      fields[`variant:${v.id}:compareAtPrice`] = rv.compareAtPrice;
      fields[`variant:${v.id}:barcode`] = rv.barcode;
    }
    await this.base.saveState(run.connection.id, 'product', productId, { fields, pins: {} });
  }

  /**
   * Resolve the library category for a channel product: the channel
   * taxonomy path when there is one (Shopify taxonomy category,
   * WooCommerce category chain), find-or-created level by level; otherwise
   * the channel's free-text product type as a single level. Collections
   * are merchandising, never a category.
   */
  private async resolveCategoryId(run: SyncRun, remote: RemoteProduct): Promise<string | undefined> {
    const actor = { ...SYSTEM_ACTOR, name: `sync: ${run.connection.name}` };
    const path = (remote.categoryPath ?? []).map((s) => s.trim()).filter(Boolean);
    const names = path.length ? path : remote.productType ? [remote.productType] : null;
    if (!names) return undefined;
    try {
      return (await this.categories.ensurePath(actor, names)).id;
    } catch (e) {
      await run.ctx.log('warn', `${remote.title}: category "${names.join(' > ')}" not applied: ${message(e)}`);
      return undefined;
    }
  }

  /**
   * Fill in what linking leaves behind for an already-linked product: the
   * category and the images the channel holds, each only where the library
   * product has none of its own yet (importMedia already guards the media
   * side). Stock seeding on link is separate (seedStock). A backfill
   * failure is logged, never fatal to the link run.
   */
  private async backfillLinked(run: SyncRun, productId: string, remote: RemoteProduct, ours: Array<{ id: string; sku: string }>) {
    const row = await this.db.selectFrom('products').select(['category_id']).where('id', '=', productId).executeTakeFirst();
    if (row && !row.category_id) {
      const categoryId = await this.resolveCategoryId(run, remote);
      if (categoryId) {
        const actor = { ...SYSTEM_ACTOR, name: `sync: ${run.connection.name}` };
        try {
          await this.products.update(actor, productId, null, { categoryId });
        } catch (e) {
          await run.ctx.log('warn', `${remote.title}: category backfill failed: ${message(e)}`);
        }
      }
    }
    await this.importMedia(run, productId, remote, ours);
  }

  /** Create a draft product from a platform product and link it. */
  private async importRemote(run: SyncRun, remote: RemoteProduct) {
    const actor = { ...SYSTEM_ACTOR, name: `sync: ${run.connection.name}` };
    const categoryId = await this.resolveCategoryId(run, remote);
    const base = (remote.variants[0]?.sku || remote.externalId).toUpperCase().replace(/[^A-Z0-9._-]/g, '-').slice(0, 50);
    let code = base;
    for (let n = 2; await this.db.selectFrom('products').select('id').where('code', '=', code).executeTakeFirst(); n++) {
      code = `${base}-${n}`;
    }
    const created = await this.db.transaction().execute(async (trx) => {
      const p = await this.products.create(
        actor,
        {
          code,
          name: remote.title || code,
          brand: remote.vendor || undefined,
          description: remote.descriptionHtml || undefined,
          options: remote.options,
          categoryId,
        },
        trx,
      );
      const variants: Array<{ id: string; sku: string }> = [];
      for (const v of remote.variants) {
        const nv = await this.products.addVariant(
          actor,
          p.id,
          { sku: v.sku, optionValues: v.optionValues, barcode: v.barcode, weightGrams: v.weightGrams },
          trx,
        );
        variants.push({ id: nv.id, sku: v.sku });
      }
      return { productId: p.id, variants };
    });
    const currency = run.settings.currency;
    if (currency) {
      const items = remote.variants
        .filter((v) => v.price)
        .map((v) => ({ sku: v.sku, currency, amount: v.price!, compareAtAmount: v.compareAtPrice }));
      if (items.length) await this.prices.batchUpsert(actor, items);
    }
    await this.productSync.link(run, created.productId, remote, created.variants);
    await this.importMedia(run, created.productId, remote, created.variants);
    await this.seedStock(run, remote, created.variants);
    await this.seedState(run, created.productId, remote, created.variants);
  }

  /**
   * Download a channel product's images into the media library and attach
   * them in channel order (the first is primary), with variant assignments
   * where the channel provides them. Only fills a product that has no media
   * of its own yet, and downloads are deduplicated by checksum inside the
   * media service, so re-imports never duplicate files. A failed download
   * is logged and skipped - it must not fail the import.
   */
  private async importMedia(run: SyncRun, productId: string, remote: RemoteProduct, variants: Array<{ id: string; sku: string }>) {
    const images = remote.images ?? [];
    if (!images.length) return;
    const existing = await this.db.selectFrom('product_media').select('asset_id').where('product_id', '=', productId).execute();
    if (existing.length) return;
    const actor = { ...SYSTEM_ACTOR, name: `sync: ${run.connection.name}` };
    const skuByExternal = new Map(remote.variants.map((v) => [v.externalId, v.sku]));
    const internalBySku = new Map(variants.map((v) => [v.sku, v.id]));
    const items: Array<{ assetId: string; variantId?: string | null; isPrimary?: boolean }> = [];
    for (const image of images) {
      try {
        const res = await fetch(image.url, { signal: AbortSignal.timeout(20_000) });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const mime = (res.headers.get('content-type') ?? '').split(';')[0]!.trim().toLowerCase();
        const buffer = Buffer.from(await res.arrayBuffer());
        if (buffer.length > MAX_UPLOAD_BYTES) throw new Error(`image is larger than ${MAX_UPLOAD_BYTES} bytes`);
        const filename = image.url.split('?')[0]!.split('/').pop() || image.externalId;
        const asset = await this.media.upload(
          actor,
          { originalname: filename, mimetype: mime, size: buffer.length, buffer },
          image.alt ?? undefined,
        );
        const variantId =
          image.variantExternalIds.map((ext) => internalBySku.get(skuByExternal.get(ext) ?? '')).find(Boolean) ?? null;
        items.push({ assetId: asset.id, variantId, isPrimary: items.length === 0 });
      } catch (e) {
        await run.ctx.log('warn', `${remote.title}: image ${image.externalId} skipped: ${message(e)}`);
      }
    }
    if (items.length) await this.products.setMedia(actor, productId, items);
  }

  /**
   * Seed library stock from the channel when a product is imported or
   * linked: each variant's channel quantity at a mapped location is
   * received (reason "import") into the one internal location mapped to
   * it - but only where the library has no on-hand history of its own yet
   * (the same action set that lifts the inventory-push guard), so repeated
   * imports / links never double-seed. Channel locations with no mapping,
   * or an ambiguous one-to-many mapping, are not seeded; the push guard
   * keeps protecting those.
   */
  private async seedStock(run: SyncRun, remote: RemoteProduct, variants: Array<{ id: string; sku: string }>) {
    const map = run.settings.locationMap;
    if (!variants.length || !Object.keys(map).length) return;
    const internalByExternal = new Map<string, string[]>();
    for (const [internal, external] of Object.entries(map)) {
      const list = internalByExternal.get(external) ?? [];
      list.push(internal);
      internalByExternal.set(external, list);
    }
    const items = await this.db
      .selectFrom('inventory_items')
      .select(['id', 'variant_id'])
      .where('variant_id', 'in', variants.map((v) => v.id))
      .execute();
    if (!items.length) return;
    const itemByVariant = new Map(items.map((r) => [r.variant_id, r.id]));
    const ledgerRows = await this.db
      .selectFrom('inventory_ledger')
      .innerJoin('inventory_movements', 'inventory_movements.id', 'inventory_ledger.movement_id')
      .select(['inventory_ledger.inventory_item_id as inventory_item_id', 'inventory_ledger.location_id as location_id'])
      .where('inventory_ledger.inventory_item_id', 'in', items.map((r) => r.id))
      .where('inventory_movements.action', 'in', ['receive', 'adjust', 'count', 'transfer'])
      .groupBy(['inventory_ledger.inventory_item_id', 'inventory_ledger.location_id'])
      .execute();
    const established = new Set(ledgerRows.map((r) => `${r.inventory_item_id}|${r.location_id}`));

    const remoteBySku = new Map(remote.variants.map((v) => [v.sku, v]));
    const lines: Array<{ inventoryItemId: string; locationId: string; quantity: number }> = [];
    const planned = new Set<string>();
    const seededSkus: string[] = [];
    for (const v of variants) {
      const item = itemByVariant.get(v.id);
      const rv = remoteBySku.get(v.sku);
      if (!item || !rv?.stock) continue;
      for (const s of rv.stock) {
        if (!Number.isInteger(s.quantity) || s.quantity <= 0) continue;
        const internals = internalByExternal.get(s.locationExternalId) ?? [];
        if (internals.length > 1) {
          await run.ctx.log(
            'warn',
            `${v.sku}: channel location ${s.locationExternalId} maps to ${internals.length} library locations; opening stock not seeded`,
          );
          continue;
        }
        const locationId = internals[0];
        if (!locationId) continue;
        const key = `${item}|${locationId}`;
        if (established.has(key) || planned.has(key)) continue;
        planned.add(key);
        lines.push({ inventoryItemId: item, locationId, quantity: s.quantity });
        if (!seededSkus.includes(v.sku)) seededSkus.push(v.sku);
      }
    }
    if (!lines.length) return;
    const actor = { ...SYSTEM_ACTOR, name: `sync: ${run.connection.name}` };
    try {
      await this.inventory.move(actor, {
        action: 'receive',
        reason: 'import',
        reference: { type: 'channel_connection', id: run.connection.id },
        note: `Opening stock seeded from ${run.connection.name}`,
        lines,
      });
      await run.ctx.log('info', `${remote.title}: seeded opening stock for ${seededSkus.join(', ')}`);
    } catch (e) {
      await run.ctx.log('error', `${remote.title}: opening stock seeding failed: ${message(e)}`);
    }
  }
}
