import { createHmac, timingSafeEqual } from 'node:crypto';
import type { ConnectionConfig } from './adapter.js';
import type {
  ChannelClient,
  ChannelOrder,
  ChannelProduct,
  ClientEnv,
  FulfillmentRequest,
  InventorySet,
  InventorySetResult,
  RemoteProduct,
  UpsertResult,
  WebhookRequest,
} from './model.js';

export class WooError extends Error {
  constructor(
    message: string,
    readonly status?: number,
  ) {
    super(message);
  }
}

/** WooCommerce keeps one stock figure per product / variation. */
export const WOO_LOCATION = { id: 'default', name: 'Store stock' };

const WEIGHT_FROM_GRAMS: Record<string, number> = { g: 1, kg: 1000, lbs: 453.59237, oz: 28.349523125 };

const STATUS_TO_WOO = { active: 'publish', draft: 'draft', archived: 'private' } as const;

/** Our price model -> Woo regular / sale price. */
export function wooPrices(price: string | null, compareAt: string | null) {
  if (price === null) return { regular_price: '', sale_price: '' };
  return compareAt ? { regular_price: compareAt, sale_price: price } : { regular_price: price, sale_price: '' };
}

function fromWooPrices(p: { regular_price?: string; sale_price?: string }) {
  const regular = p.regular_price || null;
  const sale = p.sale_price || null;
  return sale ? { price: sale, compareAtPrice: regular } : { price: regular, compareAtPrice: null };
}

function wooDate(iso: string) {
  return new Date(iso).toISOString().slice(0, 19);
}

function wooAddress(a: any): Record<string, string | null> | null {
  if (!a?.address_1) return null;
  return {
    name: [a.first_name, a.last_name].filter(Boolean).join(' ') || null,
    firstName: a.first_name || null,
    lastName: a.last_name || null,
    company: a.company || null,
    address1: a.address_1 || null,
    address2: a.address_2 || null,
    city: a.city || null,
    province: a.state || null,
    provinceCode: a.state || null,
    zip: a.postcode || null,
    countryCode: a.country || null,
    phone: a.phone || null,
  };
}

export function toWooOrder(o: any): ChannelOrder {
  const status = String(o.status ?? 'pending');
  const lines = (o.line_items ?? []).map((l: any) => {
    const qty = Number(l.quantity ?? 0);
    return {
      externalId: String(l.id),
      sku: l.sku || null,
      variantExternalId: l.variation_id ? String(l.variation_id) : l.product_id ? String(l.product_id) : null,
      title: l.name ?? '',
      quantity: qty,
      currentQuantity: qty,
      fulfilledQuantity: status === 'completed' ? qty : 0,
      price: String(l.price ?? '0'),
      totalDiscount: (Number(l.subtotal ?? 0) - Number(l.total ?? 0)).toFixed(2),
    };
  });
  const subtotal = (o.line_items ?? []).reduce((s: number, l: any) => s + Number(l.subtotal ?? 0), 0);
  const ship = o.shipping ?? {};
  const name = [o.billing?.first_name, o.billing?.last_name].filter(Boolean).join(' ') || null;
  return {
    externalId: String(o.id),
    name: `#${o.number ?? o.id}`,
    placedAt: `${o.date_created_gmt}Z`,
    updatedAt: `${o.date_modified_gmt ?? o.date_created_gmt}Z`,
    currency: o.currency,
    financialStatus:
      status === 'processing' || status === 'completed' ? 'paid' : status === 'refunded' ? 'refunded' : 'pending',
    fulfillmentStatus: status === 'completed' ? 'fulfilled' : 'unfulfilled',
    cancelledAt: status === 'cancelled' ? `${o.date_modified_gmt}Z` : null,
    // Woo reduces stock for processing / on-hold / completed orders only.
    reservesStock: ['processing', 'on-hold', 'completed'].includes(status),
    subtotalPrice: subtotal.toFixed(2),
    totalDiscounts: String(o.discount_total ?? '0'),
    totalTax: String(o.total_tax ?? '0'),
    totalPrice: String(o.total ?? '0'),
    email: o.billing?.email || null,
    phone: o.billing?.phone || null,
    customerName: name,
    note: o.customer_note || null,
    shippingAddress: wooAddress(ship),
    billingAddress: wooAddress(o.billing ?? {}),
    customer:
      o.billing?.email || o.billing?.phone
        ? {
            externalId: Number(o.customer_id) > 0 ? String(o.customer_id) : null,
            email: o.billing?.email || null,
            phone: o.billing?.phone || null,
            firstName: o.billing?.first_name || null,
            lastName: o.billing?.last_name || null,
            tags: [],
            acceptsMarketing: null,
          }
        : null,
    // WooCommerce has no shipment records of its own (tracking lives in plugins).
    fulfillments: [],
    lines,
  };
}

import { COLLECTIONS_ROOT_SLUG, WooCollections } from './woo-collections.js';

export class WooClient implements ChannelClient {
  readonly comparableFields = ['title', 'descriptionHtml', 'price', 'compareAtPrice', 'barcode'] as const;
  private readonly base: string;
  private readonly auth: string;
  private readonly weightUnit: string;
  readonly collections: WooCollections;

  constructor(
    config: ConnectionConfig & { connectionId: string },
    private readonly env: ClientEnv,
  ) {
    const url = config.settings.siteUrl ?? '';
    this.base = `${url.endsWith('/') ? url : `${url}/`}wp-json/wc/v3/`;
    this.auth = Buffer.from(`${config.credentials.consumerKey ?? ''}:${config.credentials.consumerSecret ?? ''}`).toString('base64');
    this.weightUnit = WEIGHT_FROM_GRAMS[config.settings.weightUnit ?? 'kg'] ? (config.settings.weightUnit ?? 'kg') : 'kg';
    this.collections = new WooCollections((method, path, body) => this.call(method, path, body), env.store);
  }

  async call<T = any>(method: string, path: string, body?: unknown): Promise<T> {
    for (let attempt = 1; ; attempt++) {
      const res = await this.env.fetch(this.base + path, {
        method,
        headers: {
          authorization: `Basic ${this.auth}`,
          accept: 'application/json',
          ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
        },
        body: body !== undefined ? JSON.stringify(body) : undefined,
        signal: this.env.signal,
      });
      if ((res.status === 429 || res.status >= 500) && attempt < 5) {
        await new Promise((r) => setTimeout(r, Math.min(8000, 1000 * 2 ** (attempt - 1))));
        continue;
      }
      const data = (await res.json().catch(() => null)) as any;
      if (!res.ok) throw new WooError(data?.message ? `${data.message} (HTTP ${res.status})` : `WooCommerce API error (HTTP ${res.status})`, res.status);
      return data as T;
    }
  }

  private weight(grams: number | null) {
    return grams === null ? '' : String(Math.round((grams / WEIGHT_FROM_GRAMS[this.weightUnit]!) * 1000) / 1000);
  }
  private grams(weight: string | undefined) {
    return weight ? Math.round(Number(weight) * WEIGHT_FROM_GRAMS[this.weightUnit]!) : null;
  }

  async listLocations() {
    return [WOO_LOCATION];
  }

  private categoryCache = new Map<string, any>();

  private async categoryById(id: string) {
    if (!this.categoryCache.has(id)) {
      this.categoryCache.set(id, await this.call('GET', `products/categories/${encodeURIComponent(id)}`).catch(() => null));
    }
    return this.categoryCache.get(id);
  }

  /**
   * Root-to-leaf names of the product's first real category, walking the
   * parent chain. Categories under the CatalogHound collections root are
   * collections, not categories: a chain that reaches the root (by its slug,
   * or its remembered id) is skipped, so collections never enter the
   * library's category tree.
   */
  private async categoryPath(p: any): Promise<string[] | undefined> {
    const rootId = Number((await this.env.store?.get('wooCollectionsRootId')) ?? 0) || null;
    try {
      for (const first of p.categories ?? []) {
        if (!first?.id) continue;
        const names: string[] = [];
        const seen = new Set<string>();
        let collection = false;
        let cur: any = (await this.categoryById(String(first.id))) ?? first;
        while (cur && !seen.has(String(cur.id))) {
          seen.add(String(cur.id));
          if (cur.slug === COLLECTIONS_ROOT_SLUG || Number(cur.id) === rootId) {
            collection = true;
            break;
          }
          names.unshift(String(cur.name ?? ''));
          if (!cur.parent) break;
          cur = await this.categoryById(String(cur.parent));
        }
        if (collection) continue;
        const path = names.map((n) => n.trim()).filter(Boolean);
        if (path.length) return path;
      }
      return undefined;
    } catch {
      return undefined;
    }
  }

  /** Product gallery in channel order; variation images join (or extend) it with their assignment. */
  private imagesFor(p: any, variations: any[]): RemoteProduct['images'] {
    const byId = new Map<string, { externalId: string; url: string; alt: string | null; variantExternalIds: string[] }>();
    for (const img of p.images ?? []) {
      if (!img?.src) continue;
      byId.set(String(img.id), { externalId: String(img.id), url: img.src, alt: img.alt || null, variantExternalIds: [] });
    }
    for (const v of variations) {
      const img = v.image;
      if (!img?.src) continue;
      const key = String(img.id);
      const existing = byId.get(key);
      if (existing) {
        if (!existing.variantExternalIds.includes(String(v.id))) existing.variantExternalIds.push(String(v.id));
      } else {
        byId.set(key, { externalId: key, url: img.src, alt: img.alt || null, variantExternalIds: [String(v.id)] });
      }
    }
    return [...byId.values()];
  }

  /** Woo keeps one stock figure; null quantity means stock is not managed there. */
  private stockOf(x: any) {
    if (x.stock_quantity === null || x.stock_quantity === undefined) return undefined;
    return [{ locationExternalId: WOO_LOCATION.id, quantity: Number(x.stock_quantity) }];
  }

  private async remote(p: any): Promise<RemoteProduct> {
    const path = await this.categoryPath(p);
    const base = {
      externalId: String(p.id),
      title: p.name ?? '',
      descriptionHtml: p.description ?? '',
      vendor: '',
      productType: '',
      status: p.status === 'publish' ? 'active' : p.status === 'private' ? 'archived' : 'draft',
      options: (p.attributes ?? [])
        .filter((a: any) => a.variation)
        .map((a: any) => ({ name: a.name, values: a.options ?? [] })),
      ...(path ? { categoryPath: path } : {}),
    };
    if (p.type !== 'variable') {
      const stock = this.stockOf(p);
      return {
        ...base,
        images: this.imagesFor(p, []),
        variants: [
          {
            externalId: String(p.id),
            inventoryItemExternalId: String(p.id),
            sku: p.sku ?? '',
            title: p.name ?? '',
            optionValues: {},
            ...fromWooPrices(p),
            barcode: p.global_unique_id || null,
            weightGrams: this.grams(p.weight),
            ...(stock ? { stock } : {}),
          },
        ],
      };
    }
    const variations: any[] = [];
    for (let page = 1; ; page++) {
      const batch = await this.call<any[]>('GET', `products/${p.id}/variations?per_page=100&page=${page}`);
      variations.push(...batch);
      if (batch.length < 100) break;
    }
    return {
      ...base,
      images: this.imagesFor(p, variations),
      variants: variations.map((v) => {
        const stock = this.stockOf(v);
        return {
          externalId: String(v.id),
          inventoryItemExternalId: String(v.id),
          sku: v.sku ?? '',
          title: (v.attributes ?? []).map((a: any) => a.option).join(' / '),
          optionValues: Object.fromEntries((v.attributes ?? []).map((a: any) => [a.name, a.option])),
          ...fromWooPrices(v),
          barcode: v.global_unique_id || null,
          weightGrams: this.grams(v.weight),
          ...(stock ? { stock } : {}),
        };
      }),
    };
  }

  async fetchProduct(externalId: string) {
    try {
      return await this.remote(await this.call('GET', `products/${encodeURIComponent(externalId)}`));
    } catch (e) {
      if (e instanceof WooError && e.status === 404) return null;
      throw e;
    }
  }

  async findProductsBySku(skus: string[]) {
    const found = new Map<string, RemoteProduct>();
    for (const sku of skus) {
      const hits = await this.call<any[]>('GET', `products?sku=${encodeURIComponent(sku)}`);
      for (const h of hits) {
        // A variation hit points at its parent.
        const parentId = h.parent_id ? String(h.parent_id) : String(h.id);
        if (!found.has(parentId)) {
          const p = await this.fetchProduct(parentId);
          if (p) found.set(parentId, p);
        }
      }
    }
    return [...found.values()];
  }

  async listProducts(cursor: string | null) {
    const page = Number(cursor ?? 1);
    const rows = await this.call<any[]>('GET', `products?per_page=25&page=${page}&orderby=id&order=asc`);
    const products: RemoteProduct[] = [];
    for (const p of rows) products.push(await this.remote(p));
    return { products, next: rows.length === 25 ? String(page + 1) : null };
  }

  async upsertProduct(p: ChannelProduct, externalId: string | null): Promise<UpsertResult> {
    const variable = p.options.length > 0;
    const body: Record<string, unknown> = {
      name: p.title,
      type: variable ? 'variable' : 'simple',
      status: STATUS_TO_WOO[p.status],
      description: p.descriptionHtml,
      ...(p.images ? { images: p.images.map((i) => ({ src: i.url, alt: i.alt ?? '' })) } : {}),
      ...(p.metafields?.length ? { meta_data: p.metafields.map((m) => ({ key: `${m.namespace}_${m.key}`, value: m.value })) } : {}),
    };
    if (variable) {
      body.attributes = p.options.map((o, i) => ({ name: o.name, options: o.values, variation: true, visible: true, position: i }));
    } else {
      const v = p.variants[0]!;
      Object.assign(body, {
        sku: v.sku,
        ...wooPrices(v.price, v.compareAtPrice),
        global_unique_id: v.barcode ?? '',
        weight: this.weight(v.weightGrams),
        manage_stock: true,
      });
    }
    const saved = externalId
      ? await this.call('PUT', `products/${encodeURIComponent(externalId)}`, body)
      : await this.call('POST', 'products', body);
    const id = String(saved.id);
    if (!variable) {
      return { externalId: id, variants: [{ sku: saved.sku ?? p.variants[0]!.sku, externalId: id, inventoryItemExternalId: id }] };
    }

    const existing = externalId ? (await this.remote(saved)).variants : [];
    const keep = new Set(p.variants.map((v) => v.externalId).filter(Boolean));
    const toPayload = (v: ChannelProduct['variants'][number]) => ({
      sku: v.sku,
      ...wooPrices(v.price, v.compareAtPrice),
      global_unique_id: v.barcode ?? '',
      weight: this.weight(v.weightGrams),
      manage_stock: true,
      menu_order: v.position,
      attributes: p.options.map((o) => ({ name: o.name, option: v.optionValues[o.name] ?? '' })),
    });
    const create = p.variants.filter((v) => !v.externalId || !existing.some((e) => e.externalId === v.externalId));
    const update = p.variants.filter((v) => v.externalId && existing.some((e) => e.externalId === v.externalId));
    const del = existing.filter((e) => !keep.has(e.externalId)).map((e) => Number(e.externalId));
    const result: UpsertResult = { externalId: id, variants: [] };
    for (let i = 0; i < Math.max(create.length, update.length, del.length, 1); i += 100) {
      const r = await this.call('POST', `products/${id}/variations/batch`, {
        create: create.slice(i, i + 100).map(toPayload),
        update: update.slice(i, i + 100).map((v) => ({ id: Number(v.externalId), ...toPayload(v) })),
        delete: del.slice(i, i + 100),
      });
      for (const v of [...(r.create ?? []), ...(r.update ?? [])]) {
        if (v.error) throw new WooError(`Variation ${v.sku ?? ''}: ${v.error.message}`);
        result.variants.push({ sku: v.sku ?? '', externalId: String(v.id), inventoryItemExternalId: String(v.id) });
      }
    }
    return result;
  }

  private stockPath(i: Pick<InventorySet, 'variantExternalId' | 'productExternalId'>) {
    return i.variantExternalId === i.productExternalId
      ? `products/${encodeURIComponent(i.productExternalId)}`
      : `products/${encodeURIComponent(i.productExternalId)}/variations/${encodeURIComponent(i.variantExternalId)}`;
  }

  /** WooCommerce has no compare-and-set: the engine pulls orders right before pushing to keep the gap small. */
  async setInventory(items: InventorySet[]): Promise<InventorySetResult[]> {
    const out: InventorySetResult[] = [];
    for (const i of items) {
      try {
        await this.call('PUT', this.stockPath(i), { manage_stock: true, stock_quantity: i.quantity });
        out.push({ ok: true });
      } catch (e) {
        out.push({ ok: false, stale: false, message: (e as Error).message });
      }
    }
    return out;
  }

  async getInventory(items: Array<Pick<InventorySet, 'variantExternalId' | 'productExternalId'>>) {
    const out: Array<number | null> = [];
    for (const i of items) {
      const r = await this.call('GET', this.stockPath(i));
      out.push(r.stock_quantity === null || r.stock_quantity === undefined ? null : Number(r.stock_quantity));
    }
    return out;
  }

  async pullOrders(since: string, page: string | null) {
    const n = Number(page ?? 1);
    const rows = await this.call<any[]>(
      'GET',
      `orders?modified_after=${encodeURIComponent(wooDate(since))}&dates_are_gmt=true&orderby=modified&order=asc&per_page=50&page=${n}`,
    );
    return { orders: rows.map(toWooOrder), next: rows.length === 50 ? String(n + 1) : null };
  }

  async fetchOrder(externalId: string) {
    try {
      return toWooOrder(await this.call('GET', `orders/${encodeURIComponent(externalId)}`));
    } catch (e) {
      if (e instanceof WooError && e.status === 404) return null;
      throw e;
    }
  }

  /** WooCommerce has no partial shipments: the order is completed, tracking goes into an order note. */
  async fulfillOrder(orderExternalId: string, request: FulfillmentRequest) {
    if (!request.complete) {
      throw new WooError('WooCommerce can only complete whole orders; fulfill all remaining items at once', 422);
    }
    const id = encodeURIComponent(orderExternalId);
    const t = request.tracking;
    if (t && (t.number || t.company || t.url)) {
      const note = ['Shipped', t.company, t.number, t.url].filter(Boolean).join(' · ');
      await this.call('POST', `orders/${id}/notes`, { note, customer_note: request.notifyCustomer });
    }
    await this.call('PUT', `orders/${id}`, { status: 'completed' });
    return { externalId: null };
  }

  async registerWebhooks(callbackUrl: string, secret: string) {
    const existing = await this.call<any[]>('GET', 'webhooks?per_page=100');
    const out: string[] = [];
    for (const topic of ['order.created', 'order.updated']) {
      const same = existing.find((w) => w.topic === topic && w.delivery_url === callbackUrl);
      if (same) {
        await this.call('PUT', `webhooks/${same.id}`, { secret, status: 'active' });
        out.push(`${topic} (updated)`);
      } else {
        await this.call('POST', 'webhooks', { name: `CatalogHound ${topic}`, topic, delivery_url: callbackUrl, secret, status: 'active' });
        out.push(`${topic} registered`);
      }
    }
    return out;
  }

  verifyWebhook(req: WebhookRequest, secret: string) {
    return verifyWooWebhook(req, secret);
  }
}

export function verifyWooWebhook(req: WebhookRequest, secret: string): string | null {
  const sig = req.headers['x-wc-webhook-signature'];
  const topic = req.headers['x-wc-webhook-topic'];
  if (typeof sig !== 'string' || typeof topic !== 'string' || !secret) return null;
  const expected = createHmac('sha256', secret).update(req.rawBody).digest();
  const given = Buffer.from(sig, 'base64');
  return given.length === expected.length && timingSafeEqual(given, expected) ? topic : null;
}
