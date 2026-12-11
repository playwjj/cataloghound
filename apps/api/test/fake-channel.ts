/** In-memory channel used by the end-to-end tests: implements the full client contract. */
import { createHmac } from 'node:crypto';
import type { ChannelAdapter } from '../src/channels/adapter.js';
import type {
  ChannelClient,
  ChannelOrder,
  ChannelProduct,
  FulfillmentRequest,
  InventorySet,
  LocalizedContent,
  RemoteProduct,
  StoreLocale,
  TranslationClient,
  WebhookRequest,
} from '../src/channels/model.js';
import { ShopifyError } from '../src/channels/shopify.js';
import type { ChannelCollection, CollectionCapabilities, CollectionClient, RemoteCollection } from '../src/channels/collections-model.js';

export interface FakeCollection extends Omit<RemoteCollection, 'productsCount'> {
  members: string[];
}

export class FakeStore {
  products = new Map<string, RemoteProduct>();
  levels = new Map<string, number>();
  orders: ChannelOrder[] = [];
  /** Fulfillment requests received from the library (status write-back). */
  fulfillRequests: Array<{ order: string; request: FulfillmentRequest }> = [];
  /** Set to make the next fulfillOrder call fail like a platform validation error. */
  rejectFulfillment: string | null = null;
  /** Runs once at the start of the next fetchOrder call (to probe what happens meanwhile). */
  beforeFetchOrder: (() => Promise<void>) | null = null;
  upserts = 0;
  /** Like Shopify: a blank vendor is stored as the shop name (normalization on write). */
  blankVendorAs: string | null = null;
  collections = new Map<string, FakeCollection>();
  /** Collection write calls received (to prove what a push did or did not send). */
  collectionWrites: string[] = [];
  /** Translations per product id and locale (v3.1). */
  translations = new Map<string, Record<string, Record<string, string>>>();
  /** The store's languages; null = the store cannot say (missing permission). */
  storeLocales: StoreLocale[] | null = [
    { locale: 'en', primary: true, published: true },
    { locale: 'fr', primary: false, published: true },
    { locale: 'de', primary: false, published: false },
  ];
  /** Languages the store really has (also when it cannot list them). */
  enabledLocales = ['en', 'fr', 'de'];
  /** Translation write calls received. */
  translationWrites: Array<{ id: string; content: Record<string, LocalizedContent> }> = [];
  /** Last product payload received by upsertProduct. */
  lastUpsert: ChannelProduct | null = null;
  private seq = 100;
  id(prefix: string) {
    return `${prefix}-${++this.seq}`;
  }
  /** Simulate a staff edit or sale on the channel side. */
  edit(sku: string, patch: Partial<RemoteProduct['variants'][number]>) {
    for (const p of this.products.values()) {
      const v = p.variants.find((x) => x.sku === sku);
      if (v) Object.assign(v, patch);
    }
  }
  bySku(sku: string) {
    return [...this.products.values()].find((p) => p.variants.some((v) => v.sku === sku));
  }
}
export const store = new FakeStore();
export const FAKE_SECRET = 'fake-webhook-secret';

export const FAKE_COLLECTION_CAPS: CollectionCapabilities = {
  ruleFields: {
    title: ['contains', 'not_contains', 'equals', 'not_equals', 'starts_with', 'ends_with'],
    brand: ['contains', 'not_contains', 'equals', 'not_equals', 'starts_with', 'ends_with'],
    price: ['equals', 'not_equals', 'greater_than', 'less_than'],
    compare_at_price: ['equals', 'not_equals', 'greater_than', 'less_than'],
    on_sale: ['equals'],
    inventory_available: ['equals', 'greater_than', 'less_than'],
  },
  singleLocationRuleFields: ['inventory_available'],
  pricesInStoreCurrency: true,
  memberOrder: true,
  sortOrder: true,
  descriptionFormat: 'html',
};

class FakeCollections implements CollectionClient {
  readonly capabilities = FAKE_COLLECTION_CAPS;
  private view(c: FakeCollection): RemoteCollection {
    const { members, ...rest } = structuredClone(c);
    return { ...rest, productsCount: members.length };
  }
  async listCollections(cursor: string | null) {
    const all = [...store.collections.values()];
    const start = Number(cursor ?? 0);
    return { collections: all.slice(start, start + 2).map((c) => this.view(c)), next: start + 2 < all.length ? String(start + 2) : null };
  }
  async fetchCollection(id: string) {
    const c = store.collections.get(id);
    return c ? this.view(c) : null;
  }
  async listMembers(id: string) {
    return [...(store.collections.get(id)?.members ?? [])];
  }
  async createCollection(c: ChannelCollection, members: string[]) {
    store.collectionWrites.push('create');
    const id = store.id('C');
    store.collections.set(id, {
      externalId: id,
      title: c.title,
      descriptionHtml: c.descriptionHtml,
      handle: c.title.toLowerCase().replace(/\W+/g, '-'),
      sortMode: c.sortMode,
      imageId: c.image ? store.id('IMG') : null,
      imageUrl: c.image?.url ?? null,
      ruleBased: !!c.rules,
      rules: c.rules ? structuredClone(c.rules) : null,
      untranslatable: [],
      members: c.rules ? [] : [...members],
    });
    return { externalId: id };
  }
  async updateCollection(id: string, c: ChannelCollection) {
    store.collectionWrites.push('update');
    const r = store.collections.get(id)!;
    Object.assign(r, { title: c.title, descriptionHtml: c.descriptionHtml, sortMode: c.sortMode });
    if (c.image !== undefined) Object.assign(r, { imageId: c.image ? store.id('IMG') : null, imageUrl: c.image?.url ?? null });
    if (c.rules !== undefined) {
      r.ruleBased = !!c.rules;
      r.rules = c.rules ? structuredClone(c.rules) : null;
      r.untranslatable = [];
    }
  }
  async addMembers(id: string, ids: string[]) {
    store.collectionWrites.push('add');
    const r = store.collections.get(id)!;
    for (const p of ids) if (!r.members.includes(p)) r.members.push(p);
  }
  async removeMembers(id: string, ids: string[]) {
    store.collectionWrites.push('remove');
    const r = store.collections.get(id)!;
    r.members = r.members.filter((m) => !ids.includes(m));
  }
  async reorderMembers(id: string, ids: string[]) {
    store.collectionWrites.push('reorder');
    const r = store.collections.get(id)!;
    r.members = [...ids.filter((m) => r.members.includes(m)), ...r.members.filter((m) => !ids.includes(m))];
  }
  async deleteCollection(id: string) {
    store.collectionWrites.push('delete');
    store.collections.delete(id);
  }
}

class FakeTranslations implements TranslationClient {
  async locales() {
    return store.storeLocales ? structuredClone(store.storeLocales) : null;
  }
  async setProductTranslations(id: string, content: Record<string, LocalizedContent>) {
    store.translationWrites.push({ id, content: structuredClone(content) });
    const problems: Array<{ locale: string; message: string }> = [];
    const all = store.translations.get(id) ?? {};
    for (const [locale, fields] of Object.entries(content)) {
      if (!store.enabledLocales.includes(locale)) {
        problems.push({ locale, message: `Locale ${locale} is not enabled` });
        continue;
      }
      const t = (all[locale] ??= {});
      for (const [f, v] of Object.entries(fields)) {
        if (v === null) delete t[f];
        else if (v !== undefined) t[f] = v;
      }
    }
    store.translations.set(id, all);
    return problems;
  }
  async getProductTranslations(id: string, locales: string[]) {
    const all = store.translations.get(id) ?? {};
    return Object.fromEntries(locales.filter((l) => all[l] && Object.keys(all[l]!).length).map((l) => [l, structuredClone(all[l]!)])) as Record<string, LocalizedContent>;
  }
}

export class FakeClient implements ChannelClient {
  readonly collections = new FakeCollections();
  readonly translations = new FakeTranslations();
  readonly comparableFields = ['title', 'descriptionHtml', 'vendor', 'productType', 'price', 'compareAtPrice', 'barcode'] as const;
  async listLocations() {
    return [
      { id: 'L1', name: 'Main warehouse' },
      { id: 'L2', name: 'Outlet' },
    ];
  }
  async fetchProduct(id: string) {
    const p = store.products.get(id);
    return p ? structuredClone(p) : null;
  }
  async findProductsBySku(skus: string[]) {
    return [...store.products.values()].filter((p) => p.variants.some((v) => skus.includes(v.sku))).map((p) => structuredClone(p));
  }
  async listProducts(cursor: string | null) {
    const all = [...store.products.values()];
    const start = Number(cursor ?? 0);
    return { products: all.slice(start, start + 2).map((p) => structuredClone(p)), next: start + 2 < all.length ? String(start + 2) : null };
  }
  async upsertProduct(p: ChannelProduct, externalId: string | null) {
    store.upserts++;
    store.lastUpsert = structuredClone(p);
    const id = externalId ?? store.id('P');
    const old = store.products.get(id);
    const variants = p.variants.map((v) => {
      const prev = old?.variants.find((x) => x.externalId === v.externalId || x.sku === v.sku);
      const ext = prev?.externalId ?? store.id('V');
      return {
        externalId: ext,
        inventoryItemExternalId: prev?.inventoryItemExternalId ?? `II-${ext}`,
        sku: v.sku,
        title: Object.values(v.optionValues).join(' / '),
        optionValues: v.optionValues,
        price: v.price,
        compareAtPrice: v.compareAtPrice,
        barcode: v.barcode,
        weightGrams: v.weightGrams,
      };
    });
    store.products.set(id, {
      externalId: id,
      title: p.title,
      descriptionHtml: p.descriptionHtml,
      vendor: p.vendor || store.blankVendorAs || '',
      productType: p.productType,
      status: p.status,
      options: p.options,
      variants,
    });
    return { externalId: id, variants: variants.map((v) => ({ sku: v.sku, externalId: v.externalId, inventoryItemExternalId: v.inventoryItemExternalId })) };
  }
  async setInventory(items: InventorySet[]) {
    return items.map((i) => {
      const key = `${i.inventoryItemExternalId}|${i.locationExternalId}`;
      const current = store.levels.get(key) ?? 0;
      if (i.changeFrom !== null && i.changeFrom !== current) return { ok: false as const, stale: true as const, current };
      store.levels.set(key, i.quantity);
      return { ok: true as const };
    });
  }
  async getInventory(items: Array<Pick<InventorySet, 'inventoryItemExternalId' | 'locationExternalId'>>) {
    return items.map((i) => store.levels.get(`${i.inventoryItemExternalId}|${i.locationExternalId}`) ?? null);
  }
  async pullOrders(since: string) {
    return { orders: store.orders.filter((o) => o.updatedAt >= since).sort((a, b) => a.updatedAt.localeCompare(b.updatedAt)), next: null };
  }
  async fetchOrder(externalId: string) {
    const hook = store.beforeFetchOrder;
    store.beforeFetchOrder = null;
    if (hook) await hook();
    const o = store.orders.find((x) => x.externalId === externalId);
    return o ? structuredClone(o) : null;
  }
  async fulfillOrder(orderExternalId: string, request: FulfillmentRequest) {
    if (store.rejectFulfillment) {
      const message = store.rejectFulfillment;
      store.rejectFulfillment = null;
      throw new ShopifyError(message, 422);
    }
    const o = store.orders.find((x) => x.externalId === orderExternalId);
    if (!o) throw new ShopifyError('Order not found', 422);
    store.fulfillRequests.push({ order: orderExternalId, request: structuredClone(request) });
    for (const l of request.lines) {
      const line = o.lines.find((x) => x.externalId === l.lineExternalId)!;
      line.fulfilledQuantity += l.quantity;
    }
    const all = o.lines.every((l) => l.fulfilledQuantity >= l.currentQuantity);
    const id = store.id('F');
    o.fulfillments = [
      ...(o.fulfillments ?? []),
      {
        externalId: id,
        status: 'success',
        createdAt: new Date().toISOString(),
        trackingCompany: request.tracking?.company ?? null,
        trackingNumber: request.tracking?.number ?? null,
        trackingUrl: request.tracking?.url ?? null,
      },
    ];
    o.fulfillmentStatus = all ? 'fulfilled' : 'partially_fulfilled';
    o.updatedAt = new Date(Date.parse(o.updatedAt) + 1000).toISOString();
    return { externalId: id };
  }
  async registerWebhooks(url: string) {
    return [`orders -> ${url}`];
  }
  verifyWebhook(req: WebhookRequest, secret: string) {
    const sig = req.headers['x-fake-hmac'];
    const expected = createHmac('sha256', secret).update(req.rawBody).digest('hex');
    return sig === expected ? String(req.headers['x-fake-topic']) : null;
  }
}

export const fakeAdapter: ChannelAdapter = {
  platform: 'fakeshop',
  displayName: 'Fake shop',
  capabilities: ['product.push', 'product.pull', 'inventory.push', 'order.pull', 'fulfillment.push', 'collection.sync', 'product.translations'],
  collections: FAKE_COLLECTION_CAPS,
  settingsFields: [{ key: 'url', label: 'URL', type: 'url', required: true }],
  credentialFields: [{ key: 'token', label: 'Token', type: 'secret', required: true }],
  setupGuide: '-',
  async testConnection() {
    return { ok: true, message: 'ok' };
  },
  connect() {
    return new FakeClient();
  },
  webhookSecret(config) {
    return config.credentials.token ?? null;
  },
};
