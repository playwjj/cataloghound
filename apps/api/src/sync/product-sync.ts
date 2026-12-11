import { Injectable } from '@nestjs/common';
import { createHash } from 'node:crypto';
import { MediaService } from '../catalog/media.service.js';
import { ProductsService } from '../catalog/products.service.js';
import { MappingsService } from '../channels/mappings.service.js';
import { LOCALIZED_FIELDS, type ChannelProduct, type ChannelVariant, type ComparableField, type LocalizedContent, type RemoteProduct } from '../channels/model.js';
import { SettingsService } from '../settings/settings.service.js';
import { sameLocale } from '../common/locales.js';
import { newId } from '../common/ids.js';
import { PermanentJobError } from '../jobs/jobs.types.js';
import { MetafieldsService } from '../metafields/metafields.module.js';
import { compareMoney, formatMoney, parseMoney } from '../pricing/money.js';
import { PricesService } from '../pricing/prices.service.js';
import { ReadinessService } from '../quality/readiness.service.js';
import type { ReadinessIssue } from '../quality/readiness.js';
import { SyncBase, type ProductSyncState, type SyncRun } from './sync-base.js';

const PRODUCT_FIELDS: ComparableField[] = ['title', 'descriptionHtml', 'vendor', 'productType'];
const VARIANT_FIELDS: ComparableField[] = ['price', 'compareAtPrice', 'barcode'];
const MONEY_FIELDS = new Set<ComparableField>(['price', 'compareAtPrice']);

export type PushOutcome = 'created' | 'updated' | 'linked' | 'skipped' | 'unchanged';

/** The pre-sync check found blocking readiness issues: the product is not sent (v3.0). */
export class ReadinessBlocked extends Error {
  constructor(readonly issues: ReadinessIssue[]) {
    super(`Blocked by readiness rules: ${issues.map((i) => i.message).join('; ')}`);
  }
}

/** Field values compare equal when they mean the same thing (money "19.9" == "19.90", null == ""). */
export function sameValue(field: string, a: unknown, b: unknown): boolean {
  const name = field.split(':').pop() as ComparableField;
  const norm = (v: unknown) => (v === undefined || v === null ? '' : String(v));
  if (MONEY_FIELDS.has(name)) {
    const ma = parseMoney(norm(a));
    const mb = parseMoney(norm(b));
    if (ma === null || mb === null) return norm(a) === norm(b);
    return compareMoney(ma, mb) === 0;
  }
  return norm(a).trim() === norm(b).trim();
}

export interface FieldDecision {
  /** Value to send to the channel. */
  send: unknown;
  /** New base (last agreed value) to remember. */
  base: unknown;
  conflict?: { base: unknown; library: unknown; channel: unknown };
  overwroteChannel?: boolean;
}

/**
 * Three-way merge for one field (library authoritative):
 * - first push, or the channel still holds the last pushed value: send ours;
 * - only the channel changed: ours wins (logged);
 * - both changed to different values: keep the channel value and open a conflict;
 * - a "use channel value" resolution pins the channel value until our value changes again.
 */
export function decideField(
  field: string,
  desired: unknown,
  remote: unknown,
  base: unknown,
  hasBase: boolean,
  pin?: { library: unknown; channel: unknown },
): FieldDecision {
  if (pin && sameValue(field, pin.library, desired)) return { send: remote, base: remote };
  if (!hasBase) return { send: desired, base: desired };
  if (sameValue(field, remote, base)) return { send: desired, base: desired };
  if (sameValue(field, desired, remote)) return { send: desired, base: desired };
  if (sameValue(field, desired, base)) return { send: desired, base: desired, overwroteChannel: true };
  return { send: remote, base, conflict: { base, library: desired, channel: remote } };
}

@Injectable()
export class ProductSync {
  constructor(
    private readonly base: SyncBase,
    private readonly products: ProductsService,
    private readonly prices: PricesService,
    private readonly mappings: MappingsService,
    private readonly metafields: MetafieldsService,
    private readonly media: MediaService,
    private readonly readiness: ReadinessService,
    private readonly settings: SettingsService,
  ) {}

  private get db() {
    return this.base.db;
  }

  /** Build what the channel should show, from the latest published snapshot plus live prices. */
  async desired(run: SyncRun, productId: string, archived: boolean) {
    const snap = await this.products.version(productId);
    const currency = run.settings.currency;
    if (!currency) throw new PermanentJobError('Set the store currency in the connection sync settings first');
    const variantIds: string[] = snap.variants.map((v: { id: string }) => v.id);
    const prices = await this.prices.forVariants(variantIds);
    const ext = await this.mappings.getExtension<{ productType?: string }>(run.connection.id, 'product', productId);
    const missingPrice: string[] = [];
    const variants: ChannelVariant[] = [...snap.variants]
      .sort((a: any, b: any) => a.position - b.position)
      .map((v: any, i: number) => {
        const p = (prices.get(v.id) ?? []).find((x) => x.currency === currency);
        if (!p) missingPrice.push(v.sku);
        return {
          internalId: v.id,
          sku: v.sku,
          optionValues: v.optionValues ?? {},
          price: p ? formatMoney(p.amount) : null,
          compareAtPrice: p?.compareAtAmount ? formatMoney(p.compareAtAmount) : null,
          barcode: v.barcode ?? null,
          weightGrams: v.weightGrams ?? null,
          position: i + 1,
        };
      });
    if (!variants.length) throw new Error('The published version has no active variants');
    if (missingPrice.length) throw new Error(`No ${currency} price for ${missingPrice.join(', ')}`);

    const fields = await this.metafields.list({ ownerType: 'product', ownerId: productId });
    const metafields = fields.map((m) => ({
      namespace: m.namespace,
      key: m.key,
      type: m.type,
      value: m.type === 'json' ? JSON.stringify(m.value) : String(m.value),
    }));

    let images: ChannelProduct['images'];
    let mediaHash: string | null = null;
    const media = [...(snap.media ?? [])]
      .filter((m: any) => String(m.mimeType).startsWith('image/') && !m.variantId)
      .sort((a: any, b: any) => Number(b.isPrimary) - Number(a.isPrimary) || a.position - b.position);
    if (run.settings.pushImages && media.length) {
      mediaHash = createHash('sha256')
        .update(media.map((m: any) => `${m.assetId}:${m.alt ?? ''}`).join('|'))
        .digest('hex');
      const urls = media.map((m: any) => ({ url: this.media.signedUrl(m.assetId, m.filename), alt: m.alt ?? null }));
      if (urls.every((u) => u.url)) images = urls as Array<{ url: string; alt: string | null }>;
      else mediaHash = null;
    }

    const product: ChannelProduct = {
      title: snap.name,
      descriptionHtml: snap.description ?? '',
      vendor: snap.brand ?? '',
      productType: ext.productType ?? snap.category?.name ?? '',
      status: archived ? 'archived' : run.settings.productStatus,
      options: snap.options ?? [],
      variants,
      metafields,
      images,
      // Only when set, so products without SEO fields keep their payload (and the channel's own SEO).
      ...(snap.seoTitle || snap.seoDescription ? { seo: { title: snap.seoTitle ?? null, description: snap.seoDescription ?? null } } : {}),
    };
    const translations = (snap.translations ?? {}) as Record<string, { name: string | null; description: string | null; seoTitle: string | null; seoDescription: string | null }>;
    return { product, versionNo: snap.versionNo as number, mediaHash, hasMedia: media.length > 0, translations };
  }

  private async openConflict(
    run: SyncRun,
    productId: string,
    objectType: 'product' | 'variant',
    internalId: string,
    field: string,
    c: { base: unknown; library: unknown; channel: unknown },
  ) {
    const now = new Date();
    const values = {
      base_value: JSON.stringify(c.base ?? null),
      library_value: JSON.stringify(c.library ?? null),
      channel_value: JSON.stringify(c.channel ?? null),
      updated_at: now,
    };
    const r = await this.db
      .insertInto('sync_conflicts')
      .values({
        id: newId(),
        connection_id: run.connection.id,
        object_type: objectType,
        internal_id: internalId,
        product_id: productId,
        field,
        status: 'open',
        open_flag: 1,
        resolution: null,
        resolved_by_name: null,
        resolved_at: null,
        created_at: now,
        ...values,
      })
      .onDuplicateKeyUpdate(values)
      .executeTakeFirst();
    // MySQL reports 1 for a new row, 2 (or 0) when an open conflict was updated.
    if (Number(r.numInsertedOrUpdatedRows ?? 0) === 1 && run.stats) run.stats.newConflicts++;
  }

  /** Close open conflicts on fields that now agree (someone fixed it on either side). */
  private async closeConverged(run: SyncRun, internalId: string, fields: string[]) {
    if (!fields.length) return;
    await this.db
      .updateTable('sync_conflicts')
      .set({ status: 'resolved', open_flag: null, resolution: 'converged', resolved_at: new Date(), updated_at: new Date() })
      .where('connection_id', '=', run.connection.id)
      .where('internal_id', '=', internalId)
      .where('field', 'in', fields)
      .where('status', '=', 'open')
      .execute();
  }

  /** Link a product (and its variants by SKU) to a platform product. */
  async link(run: SyncRun, productId: string, remote: RemoteProduct, variants: Array<{ id: string; sku: string }>) {
    const c = run.connection.id;
    await this.mappings.link(c, 'product', productId, remote.externalId, { synced: true });
    const bySku = new Map(remote.variants.map((v) => [v.sku, v]));
    const items = await this.inventoryItems(variants.map((v) => v.id));
    let linked = 0;
    for (const v of variants) {
      const rv = bySku.get(v.sku);
      if (!rv) continue;
      await this.mappings.link(c, 'variant', v.id, rv.externalId, { synced: true });
      const item = items.get(v.id);
      if (item && rv.inventoryItemExternalId) await this.mappings.link(c, 'inventory_item', item, rv.inventoryItemExternalId);
      linked++;
    }
    return linked;
  }

  private async inventoryItems(variantIds: string[]) {
    if (!variantIds.length) return new Map<string, string>();
    const rows = await this.db
      .selectFrom('inventory_items')
      .select(['id', 'variant_id'])
      .where('variant_id', 'in', variantIds)
      .execute();
    return new Map(rows.map((r) => [r.variant_id, r.id]));
  }

  /**
   * Push one product. Writes only when something differs from what the
   * channel holds or from the last payload written (or when forced), so
   * repeating a push converges to "unchanged".
   */
  async push(run: SyncRun, productId: string, opts: { force?: boolean } = {}): Promise<PushOutcome> {
    const c = run.connection.id;
    const p = await this.db
      .selectFrom('products')
      .select(['id', 'code', 'status', 'published_version'])
      .where('id', '=', productId)
      .executeTakeFirst();
    if (!p) return 'skipped';
    let mapping = await this.mappings.findByInternal(c, 'product', productId);
    const archived = p.status === 'archived';
    // Invariant: never-published products never leave the library.
    if (!p.published_version) return 'skipped';
    if (archived && !mapping) return 'skipped';
    // Pre-sync check (v3.0): blocking readiness issues keep the product off this channel.
    if (!archived) {
      const pre = await this.readiness.precheck(run.connection, productId);
      if (pre.blocking.length) throw new ReadinessBlocked(pre.blocking);
    }

    const { product, versionNo, mediaHash, hasMedia, translations } = await this.desired(run, productId, archived);
    const state: ProductSyncState = (await this.base.getState(c, 'product', productId)) ?? { fields: {}, pins: {} };

    // Find the platform product: mapped, or an existing one with our SKUs (link instead of duplicating).
    let remote: RemoteProduct | null = null;
    let outcome: PushOutcome = 'updated';
    if (mapping) {
      remote = await run.client.fetchProduct(mapping.externalId);
      if (!remote) {
        await run.ctx.log('warn', `${p.code}: the linked ${mapping.externalId} no longer exists on the channel; creating it again`);
        await this.unlinkProduct(c, productId);
        mapping = null;
        state.fields = {};
      }
    }
    if (!remote) {
      const found = await run.client.findProductsBySku(product.variants.map((v) => v.sku));
      if (found.length > 1) {
        throw new Error(`SKUs are spread over ${found.length} channel products (${found.map((f) => f.externalId).join(', ')}); link manually`);
      }
      if (found.length === 1) {
        remote = found[0]!;
        await this.link(run, productId, remote, product.variants.map((v) => ({ id: v.internalId!, sku: v.sku })));
        await run.ctx.log('info', `${p.code}: linked to existing channel product ${remote.externalId}`);
        outcome = 'linked';
      } else outcome = 'created';
    }

    // Field-level merge against what the channel holds now.
    const nextFields: Record<string, unknown> = {};
    const converged: string[] = [];
    // A pin ("keep the channel value") lasts until our own value changes.
    const pins = { ...state.pins };
    const echoes = state.echoes ?? {};
    // What the channel stores for our value, when it normalizes it (learnt on read-back).
    const effective = (key: string, want: unknown) => {
      const e = echoes[key];
      return e && sameValue(key, e.sent, want) ? e.stored : want;
    };
    let differs = !remote;
    const pinFor = (key: string, desiredValue: unknown) => {
      const pin = pins[key];
      if (pin && !sameValue(key, pin.library, desiredValue)) delete pins[key];
      return pins[key];
    };
    const comparable = new Set(run.client.comparableFields);
    if (remote) {
      for (const f of PRODUCT_FIELDS) {
        if (!comparable.has(f)) {
          nextFields[f] = product[f as keyof ChannelProduct];
          continue;
        }
        const want = product[f as keyof ChannelProduct];
        const eff = effective(f, want);
        const have = remote[f as keyof RemoteProduct];
        const d = decideField(f, eff, have, state.fields[f], f in state.fields, pinFor(f, eff));
        const ours = sameValue(f, d.send, eff);
        (product as any)[f] = ours ? want : d.send;
        if (!sameValue(f, d.send, have)) differs = true;
        nextFields[f] = d.base;
        if (d.conflict) await this.openConflict(run, productId, 'product', productId, f, d.conflict);
        else converged.push(f);
        if (d.overwroteChannel) await run.ctx.log('warn', `${p.code}: channel change to ${f} overwritten (library is authoritative)`);
      }
      const remoteBySku = new Map(remote.variants.map((v) => [v.sku, v]));
      const variantMaps = await Promise.all(product.variants.map((v) => this.mappings.findByInternal(c, 'variant', v.internalId!)));
      const remoteById = new Map(remote.variants.map((v) => [v.externalId, v]));
      for (const [i, v] of product.variants.entries()) {
        const rv = (variantMaps[i] && remoteById.get(variantMaps[i]!.externalId)) || remoteBySku.get(v.sku);
        v.externalId = rv?.externalId ?? null;
        const vConverged: string[] = [];
        for (const f of VARIANT_FIELDS) {
          const key = `variant:${v.internalId}:${f}`;
          if (!rv || !comparable.has(f)) {
            nextFields[key] = v[f as keyof ChannelVariant];
            continue;
          }
          const want = v[f as keyof ChannelVariant];
          const eff = effective(key, want);
          const have = rv[f as keyof typeof rv];
          const d = decideField(key, eff, have, state.fields[key], key in state.fields, pinFor(key, eff));
          (v as any)[f] = sameValue(key, d.send, eff) ? want : d.send;
          if (!sameValue(key, d.send, have)) differs = true;
          nextFields[key] = d.base;
          if (d.conflict) await this.openConflict(run, productId, 'variant', v.internalId!, f, d.conflict);
          else vConverged.push(f);
          if (d.overwroteChannel) await run.ctx.log('warn', `${v.sku}: channel change to ${f} overwritten (library is authoritative)`);
        }
        await this.closeConverged(run, v.internalId!, vConverged);
      }
      await this.closeConverged(run, productId, converged);
    } else {
      for (const f of PRODUCT_FIELDS) nextFields[f] = product[f as keyof ChannelProduct];
      for (const v of product.variants) for (const f of VARIANT_FIELDS) nextFields[`variant:${v.internalId}:${f}`] = v[f as keyof ChannelVariant];
    }

    // Images: only resend when the set changed (avoids duplicate uploads).
    if (product.images && mediaHash === state.mediaHash) product.images = undefined;
    if (!product.images && hasMedia && run.settings.pushImages && mediaHash === null) {
      await run.ctx.log('warn', `${p.code}: images not pushed (set PUBLIC_URL so the channel can download them)`);
    }

    // Nothing to write: the channel agrees on every compared field, holds the
    // same variants, and the rest of the payload is what we wrote last time.
    const payloadHash = createHash('sha256')
      .update(JSON.stringify({ ...product, images: undefined, variants: product.variants.map((v) => ({ ...v, externalId: undefined })) }))
      .digest('hex');
    if (remote && !opts.force && !differs && !product.images && outcome !== 'linked' && payloadHash === state.payloadHash) {
      const remoteSkus = new Set(remote.variants.map((v) => v.sku));
      if (remoteSkus.size === product.variants.length && product.variants.every((v) => remoteSkus.has(v.sku))) {
        const tr = await this.pushTranslations(run, p.code, remote.externalId, product, translations, state.translations, opts.force);
        await this.base.saveState(c, 'product', productId, { ...state, fields: nextFields, pins, translations: tr }, { error: null });
        return 'unchanged';
      }
    }

    const result = await run.client.upsertProduct(product, remote?.externalId ?? null);

    // Record identities: product, variants and inventory items.
    await this.mappings.link(c, 'product', productId, result.externalId, { externalVersion: String(versionNo), synced: true });
    const items = await this.inventoryItems(product.variants.map((v) => v.internalId!));
    const bySku = new Map(result.variants.map((v) => [v.sku, v]));
    for (const v of product.variants) {
      const rv = bySku.get(v.sku);
      if (!rv) continue;
      await this.mappings.link(c, 'variant', v.internalId!, rv.externalId, { synced: true });
      const item = items.get(v.internalId!);
      if (item && rv.inventoryItemExternalId) await this.mappings.link(c, 'inventory_item', item, rv.inventoryItemExternalId);
    }
    // Variants that left the product on our side are gone on the channel too.
    const allVariants = await this.db.selectFrom('variants').select('id').where('product_id', '=', productId).execute();
    const keep = new Set(product.variants.map((v) => v.internalId));
    for (const v of allVariants) {
      if (keep.has(v.id)) continue;
      await this.mappings.unlink(c, 'variant', v.id);
      const item = (await this.inventoryItems([v.id])).get(v.id);
      if (item) await this.mappings.unlink(c, 'inventory_item', item);
    }

    const learnt = await this.readBack(run, p.code, result.externalId, product, nextFields);
    const tr = archived ? state.translations : await this.pushTranslations(run, p.code, result.externalId, product, translations, state.translations, opts.force);

    await this.base.saveState(
      c,
      'product',
      productId,
      {
        fields: nextFields,
        pins,
        mediaHash: product.images ? mediaHash : state.mediaHash ?? mediaHash,
        echoes: learnt ?? echoes,
        payloadHash,
        translations: tr,
      },
      { pushedVersion: versionNo, pushed: true, error: null },
    );
    return outcome === 'linked' ? 'linked' : remote ? outcome : 'created';
  }

  /** Languages the store has (other than its main one), once per run; null when it cannot say. */
  private storeLocales(run: SyncRun): Promise<string[] | null> {
    run.memo ??= {};
    run.memo.storeLocales ??= run.client
      .translations!.locales()
      .then(async (ls) => {
        if (ls) return ls.filter((l) => !l.primary).map((l) => l.locale);
        await this.warnOnce(
          run,
          'locales-denied',
          `The store did not let CatalogHound read its languages${run.connection.platform === 'shopify' ? ' (the Shopify app lacks the read_locales scope)' : ''}: every content language is tried and the store's answer reported. Add the scope so only the store's languages are sent.`,
        );
        return null;
      })
      .catch(async (e) => {
        await run.ctx.log('warn', `Could not read the store's languages (${e instanceof Error ? e.message : e}); trying every content language`);
        return null;
      });
    return run.memo.storeLocales;
  }

  private async warnOnce(run: SyncRun, key: string, message: string) {
    run.memo ??= {};
    run.memo.warned ??= new Set();
    if (run.memo.warned.has(key)) return;
    run.memo.warned.add(key);
    await run.ctx.log('warn', message);
  }

  /**
   * Send the published translations of a product (v3.1) to channels that
   * support them, for the content languages the store has. Only fields with
   * a translation are written; a field written before and now empty is
   * removed. Skipped when nothing changed since the last write (the main
   * content counts too: the store keys translations to it). Problems are
   * logged and retried on the next push; they never fail the product.
   */
  private async pushTranslations(
    run: SyncRun,
    code: string,
    externalId: string,
    product: ChannelProduct,
    library: Record<string, { name: string | null; description: string | null; seoTitle: string | null; seoDescription: string | null }>,
    prev: ProductSyncState['translations'],
    force?: boolean,
  ): Promise<ProductSyncState['translations']> {
    const { contentLocales } = await this.settings.get();
    const wanted = contentLocales.filter((l) => Object.keys(library).some((k) => sameLocale(k, l)) || prev?.sent[l]?.length);
    if (!wanted.length) return prev;
    if (!run.client.translations) {
      await this.warnOnce(run, 'unsupported', `Translations are not sent: ${run.connection.platform} does not support multi-language content in CatalogHound`);
      return prev;
    }
    const store = await this.storeLocales(run);
    const locales: Array<[string, string]> = [];
    for (const l of wanted) {
      const remote = store ? store.find((s) => sameLocale(s, l)) : l;
      if (remote) locales.push([l, remote]);
      else await this.warnOnce(run, `locale:${l}`, `${l} is not a language of this store: its translations are not sent (add the language in the store first)`);
    }
    const main: Record<string, string | null> = {
      title: product.title,
      descriptionHtml: product.descriptionHtml || null,
      seoTitle: product.seo?.title ?? null,
      seoDescription: product.seo?.description ?? null,
    };
    const payload: Record<string, LocalizedContent> = {};
    const sent: Record<string, string[]> = {};
    for (const [l, remote] of locales) {
      const t = Object.entries(library).find(([k]) => sameLocale(k, l))?.[1];
      const value: Record<string, string | null> = { title: t?.name ?? null, descriptionHtml: t?.description ?? null, seoTitle: t?.seoTitle ?? null, seoDescription: t?.seoDescription ?? null };
      const content: LocalizedContent = {};
      for (const f of LOCALIZED_FIELDS) {
        // Nothing to translate when the main content is empty.
        if (value[f] && main[f]) content[f] = value[f];
        else if (prev?.sent[l]?.includes(f)) content[f] = null;
      }
      if (!Object.keys(content).length) continue;
      payload[remote] = content;
      sent[l] = LOCALIZED_FIELDS.filter((f) => typeof content[f] === 'string');
    }
    const hash = createHash('sha256').update(JSON.stringify({ main, payload })).digest('hex');
    if (!force && prev?.hash === hash) return prev;
    if (!Object.keys(payload).length) return { hash, sent };
    let problems: Array<{ locale: string; message: string }>;
    try {
      problems = await run.client.translations.setProductTranslations(externalId, payload);
    } catch (e) {
      problems = [{ locale: '*', message: e instanceof Error ? e.message : String(e) }];
    }
    if (problems.length) {
      if (run.stats) run.stats.translationProblems = (run.stats.translationProblems ?? 0) + 1;
      // One line per locale and message (a refused locale fails every field alike).
      const unique = [...new Set(problems.map((p) => `${p.locale}: ${p.message}`))];
      const localeRefused = !store && problems.some((p) => /locale/i.test(p.message));
      const hint = localeRefused
        ? ` (the store's languages could not be read${run.connection.platform === 'shopify' ? ' - the Shopify app needs the read_locales scope' : ''}; is this language added and published in the store?)`
        : '';
      await run.ctx.log('warn', `${code}: translations not fully sent - ${unique.join('; ')}${hint}`);
      // Keep what was written, but not the hash: the next push tries again.
      return { hash: '', sent: { ...(prev?.sent ?? {}), ...sent } };
    }
    if (run.stats) run.stats.translated = (run.stats.translated ?? 0) + 1;
    return { hash, sent };
  }

  /**
   * Read the product back after a write and note where the channel stored
   * something other than what we sent (normalization). The stored value
   * becomes the agreed base, so the next push does not mistake it for a
   * channel-side edit. Returns null when the read-back is not possible.
   */
  private async readBack(
    run: SyncRun,
    code: string,
    externalId: string,
    sent: ChannelProduct,
    nextFields: Record<string, unknown>,
  ): Promise<ProductSyncState['echoes'] | null> {
    const comparable = new Set(run.client.comparableFields);
    if (!comparable.size) return null;
    let stored: RemoteProduct | null;
    try {
      stored = await run.client.fetchProduct(externalId);
    } catch (e) {
      await run.ctx.log('warn', `${code}: could not read the product back after writing (${e instanceof Error ? e.message : e})`);
      return null;
    }
    if (!stored) return null;
    const echoes: NonNullable<ProductSyncState['echoes']> = {};
    for (const f of PRODUCT_FIELDS) {
      if (!comparable.has(f)) continue;
      const out = sent[f as keyof ChannelProduct];
      const got = stored[f as keyof RemoteProduct];
      if (sameValue(f, out, got)) continue;
      echoes[f] = { sent: out, stored: got };
      nextFields[f] = got;
    }
    const bySku = new Map(stored.variants.map((v) => [v.sku, v]));
    for (const v of sent.variants) {
      const rv = bySku.get(v.sku);
      if (!rv) continue;
      for (const f of VARIANT_FIELDS) {
        if (!comparable.has(f)) continue;
        const key = `variant:${v.internalId}:${f}`;
        const out = v[f as keyof ChannelVariant];
        const got = rv[f as keyof typeof rv];
        if (sameValue(key, out, got)) continue;
        echoes[key] = { sent: out, stored: got };
        nextFields[key] = got;
      }
    }
    return echoes;
  }

  async unlinkProduct(connectionId: string, productId: string) {
    await this.mappings.unlink(connectionId, 'product', productId);
    const variants = await this.db.selectFrom('variants').select('id').where('product_id', '=', productId).execute();
    const items = await this.inventoryItems(variants.map((v) => v.id));
    for (const v of variants) {
      await this.mappings.unlink(connectionId, 'variant', v.id);
      const item = items.get(v.id);
      if (item) await this.mappings.unlink(connectionId, 'inventory_item', item);
    }
  }
}
