/** In-memory channel used by the end-to-end tests: implements the full client contract. */
import { createHmac } from 'node:crypto';
import type { ChannelAdapter } from '../src/channels/adapter.js';
import type {
  ChannelClient,
  ChannelOrder,
  ChannelProduct,
  FulfillmentRequest,
  InventorySet,
  RemoteProduct,
  WebhookRequest,
} from '../src/channels/model.js';
import { ShopifyError } from '../src/channels/shopify.js';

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

export class FakeClient implements ChannelClient {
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
      vendor: p.vendor,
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
  capabilities: ['product.push', 'product.pull', 'inventory.push', 'order.pull', 'fulfillment.push'],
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
