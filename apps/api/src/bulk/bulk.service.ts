import { HttpStatus, Inject, Injectable } from '@nestjs/common';
import { can, type Actor } from '../auth/actor.js';
import { AuditService } from '../audit/audit.service.js';
import { ProductsService, normaliseTags } from '../catalog/products.service.js';
import { AdapterRegistry } from '../channels/adapters.js';
import { ConnectionsService } from '../channels/connections.service.js';
import { CollectionsService } from '../collections/collections.service.js';
import { ApiError, invalid, notFound } from '../common/errors.js';
import { newId } from '../common/ids.js';
import { parseJson } from '../common/json.js';
import { DATABASE, type Database } from '../db/database.js';
import { REASONS } from '../inventory/actions.js';
import { InventoryService } from '../inventory/inventory.service.js';
import { JobsService } from '../jobs/jobs.service.js';
import { parseMoney } from '../pricing/money.js';
import { PricesService } from '../pricing/prices.service.js';
import { SettingsService } from '../settings/settings.service.js';

/**
 * Bulk changes (v3.2). Every bulk change is planned first: the plan lists each
 * item with its value before and after, and nothing is written (preview).
 * Applying plans again, refuses items that changed since the preview, writes
 * each item through the normal services (same rules, ledger and audit as a
 * single edit) and records a batch: who, what, each item's outcome and its
 * before / after - so failed items can be retried and the batch undone.
 */

export const MAX_PRODUCTS = 500;
const MAX_ITEMS = 5000;
const SAMPLE = 20;

export const OPERATIONS = ['edit', 'price', 'stock', 'fields', 'status', 'collection', 'push'] as const;
export type OperationType = (typeof OPERATIONS)[number];

export interface GridRow {
  productId: string;
  name?: string;
  brand?: string | null;
  categoryId?: string | null;
  tags?: string[];
  /** Price of a variant in the operation's currency. */
  prices?: Array<{ variantId: string; amount: string }>;
}

export type Operation =
  | { type: 'edit'; currency?: string; rows: GridRow[] }
  | { type: 'price'; currency: string; field?: 'price' | 'compareAt'; mode: 'percent' | 'amount' | 'set'; value: number; rounding?: 'none' | '00' | '99' | '95' }
  | { type: 'stock'; locationId: string; mode: 'add' | 'subtract' | 'set'; quantity: number; reason: string; note?: string }
  | {
      type: 'fields';
      categoryId?: string | null;
      brand?: string | null;
      addTags?: string[];
      removeTags?: string[];
      attributes?: Record<string, unknown>;
      replace?: { field: 'name' | 'description'; find: string; replace: string; matchCase?: boolean };
    }
  | { type: 'status'; action: 'publish' | 'archive' | 'restore'; note?: string }
  | { type: 'collection'; collectionId: string; action: 'add' | 'remove' }
  | { type: 'push'; connectionId: string };

type Kind = 'product' | 'status' | 'price' | 'stock' | 'member' | 'push';

export interface PlanItem {
  /** Stable identity of the item between preview and apply. */
  key: string;
  kind: Kind;
  targetId: string;
  productId: string | null;
  label: string;
  before: unknown;
  after: unknown;
  /** change = will be written; same = nothing to do; error = cannot be done. */
  status: 'change' | 'same' | 'error';
  message?: string;
  lockVersion?: number;
  /** What apply compares to refuse items changed since the preview: the value before and, for products, the lock version. */
  fingerprint?: string;
}

const fingerprint = (it: PlanItem) => JSON.stringify([it.before ?? null, it.lockVersion ?? null]);

interface ProductRow {
  id: string;
  code: string;
  name: string;
  brand: string | null;
  category_id: string | null;
  description: string | null;
  status: string;
  lock_version: number;
  has_unpublished_changes: number;
  published_version: number | null;
}

const UNDOABLE: Record<OperationType, boolean> = { edit: true, price: true, stock: true, fields: true, status: true, collection: true, push: false };

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const same = (a: unknown, b: unknown) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);

/** Price arithmetic in hundredths (prices are stored with up to 4 decimals; bulk results use 2). */
export function adjustAmount(current: string | null, op: { mode: 'percent' | 'amount' | 'set'; value: number; rounding?: string }): string | null {
  let n: number;
  if (op.mode === 'set') n = op.value;
  else if (current === null) return null;
  else if (op.mode === 'percent') n = Number(current) * (1 + op.value / 100);
  else n = Number(current) + op.value;
  let cents = Math.round(n * 100);
  const r = op.rounding ?? 'none';
  if (r === '00') cents = Math.round(cents / 100) * 100;
  else if (r === '99' || r === '95') {
    const end = r === '99' ? 99 : 95;
    // The nearest price ending in .99 / .95 at or above the whole currency unit below it.
    const units = Math.floor(cents / 100);
    const down = (units - 1) * 100 + end;
    const up = units * 100 + end;
    cents = Math.abs(cents - down) < Math.abs(up - cents) && down > 0 ? down : up;
  }
  return (cents / 100).toFixed(2);
}

function errorText(e: unknown): string {
  if (e instanceof ApiError) {
    const body = e.getResponse() as { error?: { code?: string; message?: string; details?: unknown } };
    if (body.error?.code === 'version_conflict') return 'Changed by someone else since the preview; preview again';
    return body.error?.message ?? e.message;
  }
  return (e as Error).message ?? String(e);
}

@Injectable()
export class BulkService {
  constructor(
    @Inject(DATABASE) private readonly db: Database,
    private readonly audit: AuditService,
    private readonly products: ProductsService,
    private readonly prices: PricesService,
    private readonly inventory: InventoryService,
    private readonly collections: CollectionsService,
    private readonly connections: ConnectionsService,
    private readonly registry: AdapterRegistry,
    private readonly jobs: JobsService,
    private readonly settings: SettingsService,
  ) {}

  // ------------------------------------------------------------ permissions

  private permissionsFor(op: Operation): string[] {
    switch (op.type) {
      case 'edit':
        return [...((op.rows ?? []).some((r) => r.name !== undefined || r.brand !== undefined || r.categoryId !== undefined || r.tags !== undefined) ? ['catalog.write'] : []), ...((op.rows ?? []).some((r) => r.prices?.length) ? ['pricing.write'] : [])];
      case 'price':
        return ['pricing.write'];
      case 'stock':
        return ['inventory.write'];
      case 'fields':
        return ['catalog.write'];
      case 'status':
        return [op.action === 'publish' ? 'catalog.publish' : 'catalog.write'];
      case 'collection':
        return ['collections.write'];
      case 'push':
        return ['sync.operate'];
    }
  }

  private authorize(actor: Actor, op: Operation) {
    const missing = this.permissionsFor(op).filter((p) => !can(actor, p));
    if (missing.length) throw new ApiError(HttpStatus.FORBIDDEN, 'forbidden', `Missing permission ${missing.join(', ')}`, { missing });
  }

  // ------------------------------------------------------------------ plan

  private validate(op: Operation, productIds: string[]) {
    if (!op || !(OPERATIONS as readonly string[]).includes((op as { type: string }).type)) throw invalid(`operation.type must be one of ${OPERATIONS.join(', ')}`);
    if (op.type === 'edit') {
      if (!Array.isArray(op.rows) || !op.rows.length) throw invalid('operation.rows must not be empty');
      if (op.rows.length > MAX_PRODUCTS) throw invalid(`At most ${MAX_PRODUCTS} products per batch`);
      return;
    }
    if (!productIds.length) throw invalid('productIds must not be empty');
    if (productIds.length > MAX_PRODUCTS) throw invalid(`At most ${MAX_PRODUCTS} products per batch`);
    if (op.type === 'price') {
      if (!/^[A-Z]{3}$/.test(op.currency ?? '')) throw invalid('operation.currency must be a 3-letter currency code');
      if (!['percent', 'amount', 'set'].includes(op.mode)) throw invalid('operation.mode must be percent, amount or set');
      if (typeof op.value !== 'number' || !Number.isFinite(op.value)) throw invalid('operation.value must be a number');
      if (op.mode === 'set' && op.value < 0) throw invalid('A price cannot be below zero');
      if (op.mode === 'percent' && op.value <= -100) throw invalid('A decrease of 100% or more would make prices zero');
      if (op.rounding && !['none', '00', '99', '95'].includes(op.rounding)) throw invalid('operation.rounding must be none, 00, 99 or 95');
    }
    if (op.type === 'stock') {
      if (!['add', 'subtract', 'set'].includes(op.mode)) throw invalid('operation.mode must be add, subtract or set');
      if (!Number.isInteger(op.quantity) || op.quantity < 0) throw invalid('operation.quantity must be a whole number, zero or more');
      if (!op.reason || !(REASONS as readonly string[]).includes(op.reason)) throw invalid(`operation.reason is required: one of ${REASONS.join(', ')}`);
    }
    if (op.type === 'fields') {
      const any = op.categoryId !== undefined || op.brand !== undefined || op.addTags?.length || op.removeTags?.length || (op.attributes && Object.keys(op.attributes).length) || op.replace;
      if (!any) throw invalid('Choose at least one change');
      if (op.replace && (!op.replace.find || !['name', 'description'].includes(op.replace.field))) throw invalid('replace needs field (name or description) and find');
    }
    if (op.type === 'status' && !['publish', 'archive', 'restore'].includes(op.action)) throw invalid('operation.action must be publish, archive or restore');
    if (op.type === 'collection' && (!op.collectionId || !['add', 'remove'].includes(op.action))) throw invalid('operation needs collectionId and action add or remove');
    if (op.type === 'push' && !op.connectionId) throw invalid('operation.connectionId is required');
  }

  private async loadProducts(ids: string[]) {
    const unique = [...new Set(ids)];
    const rows = unique.length
      ? ((await this.db
          .selectFrom('products')
          .select(['id', 'code', 'name', 'brand', 'category_id', 'description', 'status', 'lock_version', 'has_unpublished_changes', 'published_version'])
          .where('id', 'in', unique)
          .execute()) as ProductRow[])
      : [];
    const byId = new Map(rows.map((r) => [r.id, r]));
    return { ids: unique, byId };
  }

  private missing(id: string): PlanItem {
    return { key: `product:${id}`, kind: 'product', targetId: id, productId: id, label: id, before: null, after: null, status: 'error', message: 'Product not found' };
  }

  async plan(actor: Actor, op: Operation, productIds: string[] = []): Promise<PlanItem[]> {
    this.validate(op, productIds);
    this.authorize(actor, op);
    const ids = op.type === 'edit' ? op.rows.map((r) => r.productId) : productIds;
    const { ids: unique, byId } = await this.loadProducts(ids);
    const items: PlanItem[] = [];
    switch (op.type) {
      case 'edit':
        await this.planEdit(op, byId, items);
        break;
      case 'price':
        await this.planPrice(op, unique, byId, items);
        break;
      case 'stock':
        await this.planStock(op, unique, byId, items);
        break;
      case 'fields':
        await this.planFields(op, unique, byId, items);
        break;
      case 'status':
        for (const id of unique) {
          const p = byId.get(id);
          if (!p) {
            items.push(this.missing(id));
            continue;
          }
          const it: PlanItem = { key: `status:${id}`, kind: 'status', targetId: id, productId: id, label: `${p.code} · ${p.name}`, before: p.status, after: op.action, status: 'change', lockVersion: p.lock_version };
          if (op.action === 'publish') {
            if (p.status === 'archived') Object.assign(it, { status: 'error', message: 'Archived; restore it first' });
            else if (p.published_version && !p.has_unpublished_changes) Object.assign(it, { status: 'same', message: 'Nothing new to publish' });
          } else if (op.action === 'archive' && p.status === 'archived') Object.assign(it, { status: 'same', message: 'Already archived' });
          else if (op.action === 'restore' && p.status !== 'archived') Object.assign(it, { status: 'same', message: 'Not archived' });
          items.push(it);
        }
        break;
      case 'collection': {
        const c = await this.db.selectFrom('collections').select(['id', 'title', 'membership_mode', 'status']).where('id', '=', op.collectionId).executeTakeFirst();
        if (!c) throw notFound('Collection');
        if (c.membership_mode !== 'manual') throw invalid(`"${c.title}" picks its products by rules; edit its rules instead`);
        if (c.status === 'archived') throw invalid(`"${c.title}" is archived`);
        const members = new Set(
          (await this.db.selectFrom('collection_members').select('product_id').where('collection_id', '=', c.id).execute()).map((m) => m.product_id),
        );
        for (const id of unique) {
          const p = byId.get(id);
          if (!p) {
            items.push(this.missing(id));
            continue;
          }
          const isMember = members.has(id);
          const it: PlanItem = { key: `member:${c.id}:${id}`, kind: 'member', targetId: c.id, productId: id, label: `${p.code} · ${p.name}`, before: isMember, after: op.action === 'add', status: 'change' };
          if (isMember === (op.action === 'add')) Object.assign(it, { status: 'same', message: isMember ? 'Already in the collection' : 'Not in the collection' });
          else if (op.action === 'add' && p.status === 'archived') Object.assign(it, { status: 'error', message: 'Archived products cannot be added' });
          items.push(it);
        }
        break;
      }
      case 'push': {
        const conn = await this.connections.assertCanOperate(actor, op.connectionId);
        if (!this.registry.profile(conn).capabilities.includes('product.push')) throw invalid(`${conn.name} does not take products`);
        for (const id of unique) {
          const p = byId.get(id);
          if (!p) {
            items.push(this.missing(id));
            continue;
          }
          const it: PlanItem = { key: `push:${id}`, kind: 'push', targetId: conn.id, productId: id, label: `${p.code} · ${p.name}`, before: null, after: conn.name, status: 'change' };
          if (!p.published_version) Object.assign(it, { status: 'error', message: 'Not published yet' });
          items.push(it);
        }
        break;
      }
    }
    if (items.length > MAX_ITEMS) throw invalid(`This change touches ${items.length} items; at most ${MAX_ITEMS} per batch - select fewer products`);
    for (const it of items) it.fingerprint = fingerprint(it);
    return items;
  }

  private async planEdit(op: Extract<Operation, { type: 'edit' }>, byId: Map<string, ProductRow>, items: PlanItem[]) {
    const currency = (op.currency ?? (await this.settings.get()).defaultCurrency).toUpperCase();
    const ids = [...byId.keys()];
    const tags = await this.products.tagsFor(ids);
    const variantIds = op.rows.flatMap((r) => (r.prices ?? []).map((p) => p.variantId));
    const variants = variantIds.length
      ? await this.db.selectFrom('variants').select(['id', 'sku', 'product_id', 'status']).where('id', 'in', variantIds).execute()
      : [];
    const variantById = new Map(variants.map((v) => [v.id, v]));
    const prices = await this.prices.forVariants(variants.map((v) => v.id));
    const categories = new Set(
      (await this.db.selectFrom('categories').select('id').where('archived_at', 'is', null).execute()).map((c) => c.id),
    );
    for (const row of op.rows) {
      const p = byId.get(row.productId);
      if (!p) {
        items.push(this.missing(row.productId));
        continue;
      }
      const label = `${p.code} · ${p.name}`;
      const before: Record<string, unknown> = {};
      const after: Record<string, unknown> = {};
      const curTags = tags.get(p.id) ?? [];
      let problem: string | undefined;
      if (row.name !== undefined && row.name.trim() !== p.name) {
        if (!row.name.trim()) problem = 'A product needs a name';
        before.name = p.name;
        after.name = row.name.trim();
      }
      if (row.brand !== undefined && (row.brand?.trim() || null) !== p.brand) {
        before.brand = p.brand;
        after.brand = row.brand?.trim() || null;
      }
      if (row.categoryId !== undefined && (row.categoryId || null) !== p.category_id) {
        if (row.categoryId && !categories.has(row.categoryId)) problem = 'Unknown or archived category';
        before.categoryId = p.category_id;
        after.categoryId = row.categoryId || null;
      }
      if (row.tags !== undefined) {
        try {
          const next = normaliseTags(row.tags);
          if (!same([...next].sort(), [...curTags].sort())) {
            before.tags = curTags;
            after.tags = [...next].sort();
          }
        } catch (e) {
          problem = errorText(e);
        }
      }
      if (Object.keys(after).length) {
        if (p.status === 'archived') problem = 'Archived; restore it first';
        items.push({ key: `product:${p.id}`, kind: 'product', targetId: p.id, productId: p.id, label, before, after, status: problem ? 'error' : 'change', message: problem, lockVersion: p.lock_version });
      }
      for (const pr of row.prices ?? []) {
        const v = variantById.get(pr.variantId);
        if (!v || v.product_id !== p.id) {
          items.push({ key: `price:${pr.variantId}:${currency}`, kind: 'price', targetId: pr.variantId, productId: p.id, label, before: null, after: null, status: 'error', message: 'Unknown variant' });
          continue;
        }
        items.push(this.priceItem(v, p, currency, (prices.get(v.id) ?? []).find((x) => x.currency === currency) ?? null, { amount: parseMoney(pr.amount) }, pr.amount));
      }
    }
  }

  /** One variant price change; `next.amount` null = invalid input. */
  private priceItem(
    v: { id: string; sku: string },
    p: ProductRow,
    currency: string,
    cur: { amount: string; compareAtAmount: string | null } | null,
    next: { amount?: string | null; compareAt?: string | null },
    raw?: string,
  ): PlanItem {
    const before = cur ? { amount: cur.amount, compareAt: cur.compareAtAmount } : null;
    const after = { amount: next.amount !== undefined ? next.amount : (cur?.amount ?? null), compareAt: next.compareAt !== undefined ? next.compareAt : (cur?.compareAtAmount ?? null) };
    const it: PlanItem = { key: `price:${v.id}:${currency}`, kind: 'price', targetId: v.id, productId: p.id, label: `${v.sku} (${p.code})`, before, after: { ...after, currency, sku: v.sku }, status: 'change' };
    if (next.amount === null && raw !== undefined) return { ...it, status: 'error', message: `"${raw}" is not a price` };
    if (after.amount === null) return { ...it, status: 'same', message: `No ${currency} price` };
    if (Number(after.amount) <= 0) return { ...it, status: 'error', message: 'The price would be zero or below' };
    if (after.compareAt !== null && Number(after.compareAt) <= Number(after.amount)) {
      return { ...it, status: 'error', message: `The compare-at price ${after.compareAt} would not be above the price ${after.amount}` };
    }
    if (before && Number(before.amount) === Number(after.amount) && (before.compareAt === null ? after.compareAt === null : Number(before.compareAt) === Number(after.compareAt))) {
      return { ...it, status: 'same' };
    }
    return it;
  }

  private async activeVariants(productIds: string[]) {
    if (!productIds.length) return [];
    return this.db
      .selectFrom('variants')
      .select(['id', 'sku', 'product_id'])
      .where('product_id', 'in', productIds)
      .where('status', '=', 'active')
      .orderBy('product_id')
      .orderBy('position')
      .execute();
  }

  private async planPrice(op: Extract<Operation, { type: 'price' }>, ids: string[], byId: Map<string, ProductRow>, items: PlanItem[]) {
    const variants = await this.activeVariants(ids.filter((id) => byId.has(id)));
    const prices = await this.prices.forVariants(variants.map((v) => v.id));
    for (const id of ids) if (!byId.has(id)) items.push(this.missing(id));
    for (const v of variants) {
      const p = byId.get(v.product_id)!;
      const cur = (prices.get(v.id) ?? []).find((x) => x.currency === op.currency) ?? null;
      if (op.field === 'compareAt') {
        const clear = op.mode === 'set' && op.value === 0;
        const next = clear ? null : adjustAmount(cur?.compareAtAmount ?? null, op);
        if (!cur) {
          items.push({ ...this.priceItem(v, p, op.currency, null, {}), status: 'same', message: `No ${op.currency} price` });
          continue;
        }
        if (next === null && !clear) {
          items.push({ ...this.priceItem(v, p, op.currency, cur, {}), status: 'same', message: 'No compare-at price' });
          continue;
        }
        items.push(this.priceItem(v, p, op.currency, cur, { compareAt: next }));
      } else {
        items.push(this.priceItem(v, p, op.currency, cur, { amount: adjustAmount(cur?.amount ?? null, op) }));
      }
    }
  }

  private async planStock(op: Extract<Operation, { type: 'stock' }>, ids: string[], byId: Map<string, ProductRow>, items: PlanItem[]) {
    const loc = await this.db.selectFrom('locations').select(['id', 'name', 'archived_at']).where('id', '=', op.locationId).executeTakeFirst();
    if (!loc) throw notFound('Location');
    if (loc.archived_at) throw invalid(`${loc.name} is archived`);
    for (const id of ids) if (!byId.has(id)) items.push(this.missing(id));
    const variants = await this.activeVariants(ids.filter((id) => byId.has(id)));
    if (!variants.length) return;
    const stock = await this.db
      .selectFrom('inventory_items as ii')
      .leftJoin('inventory_levels as il', (j) => j.onRef('il.inventory_item_id', '=', 'ii.id').on('il.location_id', '=', loc.id))
      .select(['ii.id', 'ii.variant_id', 'ii.tracked', 'il.on_hand', 'il.available'])
      .where('ii.variant_id', 'in', variants.map((v) => v.id))
      .execute();
    const byVariant = new Map(stock.map((s) => [s.variant_id, s]));
    for (const v of variants) {
      const p = byId.get(v.product_id)!;
      const s = byVariant.get(v.id);
      const label = `${v.sku} (${p.code})`;
      const key = `stock:${v.id}:${loc.id}`;
      if (!s || !s.tracked) {
        items.push({ key, kind: 'stock', targetId: v.id, productId: p.id, label, before: null, after: null, status: 'same', message: 'Stock is not tracked for this SKU' });
        continue;
      }
      const onHand = Number(s.on_hand ?? 0);
      const available = Number(s.available ?? 0);
      const delta = op.mode === 'add' ? op.quantity : op.mode === 'subtract' ? -op.quantity : op.quantity - onHand;
      const it: PlanItem = {
        key,
        kind: 'stock',
        targetId: v.id,
        productId: p.id,
        label,
        before: { onHand, available },
        after: { onHand: onHand + delta, available: available + delta, delta, inventoryItemId: s.id, locationId: loc.id, sku: v.sku },
        status: delta === 0 ? 'same' : 'change',
      };
      if (available + delta < 0) Object.assign(it, { status: 'error', message: `Only ${available} available here; ${-delta} cannot be taken off` });
      items.push(it);
    }
  }

  private async planFields(op: Extract<Operation, { type: 'fields' }>, ids: string[], byId: Map<string, ProductRow>, items: PlanItem[]) {
    if (op.categoryId) {
      const c = await this.db.selectFrom('categories').select(['id', 'archived_at']).where('id', '=', op.categoryId).executeTakeFirst();
      if (!c || c.archived_at) throw invalid('Unknown or archived category');
    }
    const tags = await this.products.tagsFor(ids);
    const add = op.addTags?.length ? normaliseTags(op.addTags) : [];
    const remove = new Set((op.removeTags ?? []).map((t) => t.trim().toLowerCase()));
    const re = op.replace ? new RegExp(escapeRe(op.replace.find), op.replace.matchCase ? 'g' : 'gi') : null;
    const attrCodes = op.attributes ? Object.keys(op.attributes) : [];
    for (const id of ids) {
      const p = byId.get(id);
      if (!p) {
        items.push(this.missing(id));
        continue;
      }
      const before: Record<string, unknown> = {};
      const after: Record<string, unknown> = {};
      if (op.brand !== undefined && (op.brand?.trim() || null) !== p.brand) {
        before.brand = p.brand;
        after.brand = op.brand?.trim() || null;
      }
      if (op.categoryId !== undefined && (op.categoryId || null) !== p.category_id) {
        before.categoryId = p.category_id;
        after.categoryId = op.categoryId || null;
      }
      if (add.length || remove.size) {
        const cur = tags.get(id) ?? [];
        const next = [...cur.filter((t) => !remove.has(t.toLowerCase()))];
        for (const t of add) if (!next.some((x) => x.toLowerCase() === t.toLowerCase())) next.push(t);
        next.sort();
        if (!same(next, cur)) {
          before.tags = cur;
          after.tags = next;
        }
      }
      if (re && op.replace) {
        const field = op.replace.field;
        const value = (field === 'name' ? p.name : p.description) ?? '';
        const next = value.replace(re, op.replace.replace ?? '');
        if (next !== value) {
          before[field] = value;
          after[field] = next;
        }
      }
      let problem: string | undefined;
      if (attrCodes.length) {
        const detail = await this.products.get(id);
        const known = new Map((detail.attributes as Array<{ code: string; value: unknown }>).map((a) => [a.code, a.value]));
        const beforeAttrs: Record<string, unknown> = {};
        const afterAttrs: Record<string, unknown> = {};
        for (const code of attrCodes) {
          if (!known.has(code)) {
            problem = `The attribute ${code} is not in this product's category template`;
            continue;
          }
          if (!same(known.get(code), op.attributes![code])) {
            beforeAttrs[code] = known.get(code) ?? null;
            afterAttrs[code] = op.attributes![code];
          }
        }
        if (Object.keys(afterAttrs).length) {
          before.attributes = beforeAttrs;
          after.attributes = afterAttrs;
        }
      }
      if ('name' in after && !String(after.name).trim()) problem = 'The name would be empty';
      if (p.status === 'archived') problem = 'Archived; restore it first';
      const changed = Object.keys(after).length > 0;
      items.push({
        key: `product:${id}`,
        kind: 'product',
        targetId: id,
        productId: id,
        label: `${p.code} · ${p.name}`,
        before,
        after,
        status: problem ? 'error' : changed ? 'change' : 'same',
        message: problem,
        lockVersion: p.lock_version,
      });
    }
  }

  // ----------------------------------------------------------------- apply

  async preview(actor: Actor, op: Operation, productIds: string[] = []) {
    const items = await this.plan(actor, op, productIds);
    return { summary: this.summary(items), items };
  }

  private summary(items: PlanItem[]) {
    return {
      items: items.length,
      changes: items.filter((i) => i.status === 'change').length,
      unchanged: items.filter((i) => i.status === 'same').length,
      errors: items.filter((i) => i.status === 'error').length,
      products: new Set(items.map((i) => i.productId).filter(Boolean)).size,
    };
  }

  /**
   * Apply a bulk change. `expected` (key -> the item's `before` from the
   * preview, as JSON) refuses items that changed since the preview.
   */
  async apply(actor: Actor, op: Operation, productIds: string[] = [], expected?: Record<string, string>, retryOf?: string) {
    const items = await this.plan(actor, op, productIds);
    if (expected) {
      for (const it of items) {
        if (it.status !== 'change') continue;
        const want = expected[it.key];
        if (want !== undefined && want !== it.fingerprint) {
          Object.assign(it, { status: 'error', message: 'Changed since the preview; preview again' });
        }
      }
    }
    const batchId = newId();
    const now = new Date();
    await this.db
      .insertInto('bulk_batches')
      .values({
        id: batchId,
        operation: op.type,
        params: JSON.stringify({ operation: op, productIds: op.type === 'edit' ? [] : productIds }),
        status: 'running',
        actor_type: actor.kind,
        actor_id: actor.kind === 'system' ? null : actor.id,
        actor_name: actor.name,
        total: items.length,
        succeeded: 0,
        failed: 0,
        undoable: UNDOABLE[op.type] ? 1 : 0,
        retry_of: retryOf ?? null,
        created_at: now,
        finished_at: null,
        undone_at: null,
        undone_by: null,
      })
      .execute();

    const results: Array<{ item: PlanItem; status: 'ok' | 'failed' | 'skipped'; message?: string; after?: unknown }> = [];
    // Product fields first (they carry the lock version), then the trading layer.
    const order: Kind[] = ['product', 'status', 'price', 'stock', 'member', 'push'];
    const sorted = [...items].sort((a, b) => order.indexOf(a.kind) - order.indexOf(b.kind));
    const pushIds: PlanItem[] = [];
    for (const it of sorted) {
      if (it.status === 'same') {
        results.push({ item: it, status: 'skipped', message: it.message ?? 'Unchanged' });
        continue;
      }
      if (it.status === 'error') {
        results.push({ item: it, status: 'failed', message: it.message });
        continue;
      }
      if (it.kind === 'push') {
        pushIds.push(it);
        continue;
      }
      try {
        const after = await this.execute(actor, it, op, batchId);
        results.push({ item: it, status: 'ok', after });
      } catch (e) {
        results.push({ item: it, status: 'failed', message: errorText(e) });
      }
    }
    if (pushIds.length && op.type === 'push') {
      try {
        const job = await this.jobs.enqueue(actor, 'sync.products.push', { productIds: pushIds.map((i) => i.productId), all: false }, { connectionId: op.connectionId });
        for (const it of pushIds) results.push({ item: it, status: 'ok', after: { jobId: job.id, connection: it.after } });
      } catch (e) {
        for (const it of pushIds) results.push({ item: it, status: 'failed', message: errorText(e) });
      }
    }

    if (results.length) {
      await this.db
        .insertInto('bulk_batch_items')
        .values(
          results.map((r, seq) => ({
            batch_id: batchId,
            seq,
            kind: r.item.kind,
            target_id: r.item.targetId,
            product_id: r.item.productId,
            label: r.item.label.slice(0, 255),
            status: r.status,
            before_value: JSON.stringify(r.item.before ?? null),
            after_value: JSON.stringify(r.after ?? r.item.after ?? null),
            message: r.message?.slice(0, 1024) ?? null,
          })),
        )
        .execute();
    }
    const succeeded = results.filter((r) => r.status === 'ok').length;
    const failed = results.filter((r) => r.status === 'failed').length;
    await this.db
      .updateTable('bulk_batches')
      .set({ status: failed ? (succeeded ? 'partial' : 'failed') : 'done', succeeded, failed, finished_at: new Date() })
      .where('id', '=', batchId)
      .execute();
    await this.audit.record(actor, {
      action: 'bulk.applied',
      entityType: 'bulk_batch',
      entityId: batchId,
      changes: { operation: op.type, items: results.length, succeeded, failed, ...(retryOf ? { retryOf } : {}) },
    });
    return this.get(batchId);
  }

  /** Write one planned item; returns what to remember as its "after" (for undo). */
  private async execute(actor: Actor, it: PlanItem, op: Operation, batchId: string): Promise<unknown> {
    switch (it.kind) {
      case 'product': {
        const a = it.after as Record<string, unknown>;
        const res = await this.products.update(actor, it.targetId, it.lockVersion ?? null, {
          ...(a.name !== undefined && { name: a.name as string }),
          ...(a.brand !== undefined && { brand: a.brand as string | null }),
          ...(a.categoryId !== undefined && { categoryId: a.categoryId as string | null }),
          ...(a.description !== undefined && { description: a.description as string }),
          ...(a.tags !== undefined && { tags: a.tags as string[] }),
          ...(a.attributes !== undefined && { attributes: a.attributes as Record<string, unknown> }),
        });
        return { ...a, lockVersion: res.lockVersion };
      }
      case 'status': {
        const action = (op as Extract<Operation, { type: 'status' }>).action;
        if (action === 'publish') {
          const res = await this.products.publish(actor, it.targetId, it.lockVersion!, (op as { note?: string }).note);
          return { status: res.status, publishedVersion: res.publishedVersion };
        }
        await this.products.setArchived(actor, it.targetId, action === 'archive');
        return { status: action === 'archive' ? 'archived' : 'restored' };
      }
      case 'price': {
        const a = it.after as { amount: string; compareAt: string | null; currency: string; sku: string };
        await this.prices.batchUpsert(actor, [{ sku: a.sku, currency: a.currency, amount: a.amount, compareAtAmount: a.compareAt }]);
        return a;
      }
      case 'stock': {
        const a = it.after as { delta: number; inventoryItemId: string; locationId: string; sku: string };
        const s = op as Extract<Operation, { type: 'stock' }>;
        await this.inventory.move(actor, {
          action: 'adjust',
          reason: s.reason,
          note: s.note || `Bulk change ${batchId}`,
          reference: { type: 'bulk_batch', id: batchId },
          lines: [{ inventoryItemId: a.inventoryItemId, locationId: a.locationId, quantity: a.delta }],
        });
        return a;
      }
      case 'member':
        if (it.after) await this.collections.addMembers(actor, it.targetId, [it.productId!]);
        else await this.collections.removeMember(actor, it.targetId, it.productId!);
        return it.after;
      default:
        throw invalid(`Cannot apply ${it.kind}`);
    }
  }

  // ------------------------------------------------------------ batches

  private batchView(b: {
    id: string;
    operation: string;
    params: string;
    status: string;
    actor_name: string;
    total: number;
    succeeded: number;
    failed: number;
    undoable: number;
    retry_of: string | null;
    created_at: Date;
    finished_at: Date | null;
    undone_at: Date | null;
    undone_by: string | null;
  }) {
    const params = parseJson<{ operation: Operation; productIds: string[] }>(b.params, { operation: { type: b.operation } as Operation, productIds: [] });
    const { rows: _rows, ...operation } = params.operation as Operation & { rows?: unknown };
    return {
      id: b.id,
      operation: b.operation,
      params: operation,
      status: b.status,
      actorName: b.actor_name,
      total: b.total,
      succeeded: b.succeeded,
      failed: b.failed,
      undoable: !!b.undoable && !b.undone_at && b.succeeded > 0,
      retryOf: b.retry_of,
      createdAt: b.created_at,
      finishedAt: b.finished_at,
      undoneAt: b.undone_at,
      undoneBy: b.undone_by,
    };
  }

  async list(q: { page: number; pageSize: number; operation?: string }) {
    let query = this.db.selectFrom('bulk_batches');
    if (q.operation) query = query.where('operation', '=', q.operation);
    const [rows, count] = await Promise.all([
      query.selectAll().orderBy('created_at', 'desc').orderBy('id', 'desc').limit(q.pageSize).offset((q.page - 1) * q.pageSize).execute(),
      query.select((eb) => eb.fn.countAll<number>().as('n')).executeTakeFirstOrThrow(),
    ]);
    return { data: rows.map((r) => this.batchView(r)), page: q.page, pageSize: q.pageSize, total: Number(count.n) };
  }

  async get(id: string) {
    const b = await this.db.selectFrom('bulk_batches').selectAll().where('id', '=', id).executeTakeFirst();
    if (!b) throw notFound('Batch');
    const items = await this.db.selectFrom('bulk_batch_items').selectAll().where('batch_id', '=', id).orderBy('seq').execute();
    return {
      ...this.batchView(b),
      items: items.map((i) => ({
        seq: i.seq,
        kind: i.kind,
        targetId: i.target_id,
        productId: i.product_id,
        label: i.label,
        status: i.status,
        before: parseJson(i.before_value, null),
        after: parseJson(i.after_value, null),
        message: i.message,
      })),
    };
  }

  /** Apply the operation again to the products whose items failed. */
  async retry(actor: Actor, id: string) {
    const b = await this.get(id);
    const failedProducts = [...new Set(b.items.filter((i) => i.status === 'failed' && i.productId).map((i) => i.productId!))];
    if (!failedProducts.length) throw invalid('Nothing failed in this batch');
    const raw = await this.db.selectFrom('bulk_batches').select('params').where('id', '=', id).executeTakeFirstOrThrow();
    const params = parseJson<{ operation: Operation; productIds: string[] }>(raw.params, null as never);
    let op = params.operation;
    if (op.type === 'edit') op = { ...op, rows: op.rows.filter((r) => failedProducts.includes(r.productId)) };
    return this.apply(actor, op, op.type === 'edit' ? [] : failedProducts, undefined, id);
  }

  /**
   * Undo a batch: each item that was written goes back to its value before,
   * unless it changed again since (then it is left alone and reported).
   * Publishing and pushing cannot be undone.
   */
  async undo(actor: Actor, id: string) {
    const b = await this.db.selectFrom('bulk_batches').selectAll().where('id', '=', id).executeTakeFirst();
    if (!b) throw notFound('Batch');
    if (!b.undoable) throw invalid('This kind of change cannot be undone');
    if (b.undone_at) throw invalid('This batch was already undone');
    const params = parseJson<{ operation: Operation }>(b.params, null as never);
    this.authorize(actor, params.operation);
    const items = await this.db.selectFrom('bulk_batch_items').selectAll().where('batch_id', '=', id).where('status', '=', 'ok').orderBy('seq', 'desc').execute();
    let undone = 0;
    let failed = 0;
    let skipped = 0;
    for (const i of items) {
      const before = parseJson<any>(i.before_value, null);
      const after = parseJson<any>(i.after_value, null);
      let status = 'undone';
      let message: string | null = null;
      try {
        message = await this.revert(actor, i.kind, i.target_id, i.product_id, before, after, params.operation, id);
        if (message) status = 'kept';
      } catch (e) {
        status = 'undo_failed';
        message = errorText(e);
      }
      if (status === 'undone') undone++;
      else if (status === 'kept') skipped++;
      else failed++;
      await this.db.updateTable('bulk_batch_items').set({ status, message }).where('batch_id', '=', id).where('seq', '=', i.seq).execute();
    }
    await this.db
      .updateTable('bulk_batches')
      .set({ status: failed || skipped ? 'partly_undone' : 'undone', undone_at: new Date(), undone_by: actor.name })
      .where('id', '=', id)
      .execute();
    await this.audit.record(actor, { action: 'bulk.undone', entityType: 'bulk_batch', entityId: id, changes: { undone, kept: skipped, failed } });
    return { ...(await this.get(id)), undoResult: { undone, kept: skipped, failed } };
  }

  /** Put one item back; returns a message when it was deliberately left alone. */
  private async revert(actor: Actor, kind: string, targetId: string, productId: string | null, before: any, after: any, op: Operation, batchId: string): Promise<string | null> {
    switch (kind) {
      case 'product': {
        const cur = await this.db.selectFrom('products').select(['lock_version', 'status']).where('id', '=', targetId).executeTakeFirst();
        if (!cur) throw notFound('Product');
        if (after?.lockVersion !== undefined && cur.lock_version !== after.lockVersion) return 'Changed again since this batch; left as it is';
        await this.products.update(actor, targetId, cur.lock_version, {
          ...(before.name !== undefined && { name: before.name }),
          ...(before.brand !== undefined && { brand: before.brand }),
          ...(before.categoryId !== undefined && { categoryId: before.categoryId }),
          ...(before.description !== undefined && { description: before.description }),
          ...(before.tags !== undefined && { tags: before.tags }),
          ...(before.attributes !== undefined && { attributes: before.attributes }),
        });
        return null;
      }
      case 'status': {
        const action = (op as Extract<Operation, { type: 'status' }>).action;
        if (action === 'publish') return 'Published versions stay; edit and publish again instead';
        const cur = await this.db.selectFrom('products').select('status').where('id', '=', targetId).executeTakeFirstOrThrow();
        if (action === 'archive') {
          if (cur.status !== 'archived') return 'Already restored';
          await this.products.setArchived(actor, targetId, false);
        } else {
          if (cur.status === 'archived') return 'Already archived';
          await this.products.setArchived(actor, targetId, true);
        }
        return null;
      }
      case 'price': {
        const currency = after.currency as string;
        const list = (await this.prices.forVariants([targetId])).get(targetId) ?? [];
        const cur = list.find((p) => p.currency === currency);
        if (!cur || Number(cur.amount) !== Number(after.amount) || (cur.compareAtAmount === null ? after.compareAt !== null : Number(cur.compareAtAmount) !== Number(after.compareAt))) {
          return 'Price changed again since this batch; left as it is';
        }
        if (before === null) {
          await this.prices.setForVariant(
            actor,
            targetId,
            list.filter((p) => p.currency !== currency).map((p) => ({ currency: p.currency, amount: p.amount, compareAtAmount: p.compareAtAmount })),
          );
        } else {
          await this.prices.batchUpsert(actor, [{ sku: after.sku, currency, amount: before.amount, compareAtAmount: before.compareAt }]);
        }
        return null;
      }
      case 'stock':
        await this.inventory.move(actor, {
          action: 'adjust',
          reason: 'correction',
          note: `Undo of bulk change ${batchId}`,
          reference: { type: 'bulk_batch', id: batchId },
          lines: [{ inventoryItemId: after.inventoryItemId, locationId: after.locationId, quantity: -after.delta }],
        });
        return null;
      case 'member': {
        const isMember = !!(await this.db.selectFrom('collection_members').select('product_id').where('collection_id', '=', targetId).where('product_id', '=', productId!).executeTakeFirst());
        if (after === true) {
          if (!isMember) return 'Already removed';
          await this.collections.removeMember(actor, targetId, productId!);
        } else {
          if (isMember) return 'Already added back';
          await this.collections.addMembers(actor, targetId, [productId!]);
        }
        return null;
      }
      default:
        return 'Cannot be undone';
    }
  }
}
