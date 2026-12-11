import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { after, before, describe, it } from 'node:test';
import type { INestApplication } from '@nestjs/common';
import { Client, resetDatabase, startApp, testEnv, waitJob } from './helpers.js';
import { AdapterRegistry } from '../src/channels/adapters.js';
import type { ChannelOrder, RemoteProduct } from '../src/channels/model.js';
import { FAKE_SECRET as SECRET, fakeAdapter, store } from './fake-channel.js';
import { PRODUCT_FIELDS, productSetInput, ShopifyClient, toChannelOrder, VARIANT_FIELDS, verifyShopifyWebhook } from '../src/channels/shopify.js';
import { toWooOrder, verifyWooWebhook, WooClient, wooPrices } from '../src/channels/woocommerce.js';
import { decideField } from '../src/sync/product-sync.js';
import { lineTargets } from '../src/orders/orders.service.js';
import { SyncDispatcher } from '../src/sync/dispatcher.js';
import { DATABASE } from '../src/db/database.js';

process.env.PUBLIC_URL = 'https://pim.example.test';
testEnv();

// ------------------------------------------------------------------ setup

let app: INestApplication;
let base: string;
let root: Client;
const ids: Record<string, string> = {};
let orderSeq = 0;

function order(lines: Array<{ sku: string; qty: number; fulfilled?: number }>, extra: Partial<ChannelOrder> = {}): ChannelOrder {
  orderSeq++;
  const now = new Date(Date.now() + orderSeq * 1000).toISOString();
  return {
    externalId: `O-${orderSeq}`,
    name: `#10${orderSeq}`,
    placedAt: now,
    updatedAt: now,
    currency: 'USD',
    financialStatus: 'paid',
    fulfillmentStatus: 'unfulfilled',
    cancelledAt: null,
    reservesStock: true,
    subtotalPrice: '20.00',
    totalDiscounts: '0',
    totalTax: '0',
    totalPrice: '20.00',
    email: 'buyer@example.com',
    customerName: 'Buyer',
    shippingAddress: null,
    lines: lines.map((l, i) => ({
      externalId: `O-${orderSeq}-L${i}`,
      sku: l.sku,
      variantExternalId: null,
      title: l.sku,
      quantity: l.qty,
      currentQuantity: l.qty,
      fulfilledQuantity: l.fulfilled ?? 0,
      price: '10.00',
      totalDiscount: '0',
    })),
    ...extra,
  };
}

function touch(o: ChannelOrder, patch: Partial<ChannelOrder>) {
  orderSeq++;
  Object.assign(o, patch, { updatedAt: new Date(Date.now() + orderSeq * 1000).toISOString() });
}

async function job(path: string, body: unknown = {}) {
  const res = await root.post(`/v1/channels/connections/${ids.conn}${path}`, body);
  assert.equal(res.status, 201, JSON.stringify(res.body));
  const j = await waitJob(root, res.body.id, 30_000);
  assert.equal(j.status, 'succeeded', JSON.stringify(j));
  return j;
}

async function level(sku: string) {
  const r = await root.get(`/v1/inventory/skus/${sku}`);
  return r.body.locations.find((l: any) => l.location.id === ids.loc);
}

async function edit(productId: string, patch: Record<string, unknown>) {
  const p = (await root.get(`/v1/products/${productId}`)).body;
  const r = await root.patch(`/v1/products/${productId}`, { lockVersion: p.lockVersion, ...patch });
  assert.equal(r.status, 200, JSON.stringify(r.body));
}

async function publish(productId: string) {
  const p = (await root.get(`/v1/products/${productId}`)).body;
  const r = await root.post(`/v1/products/${productId}/publish`, { lockVersion: p.lockVersion });
  assert.equal(r.status, 201, JSON.stringify(r.body));
}

before(async () => {
  await resetDatabase();
  ({ app, base } = await startApp());
  app.get(AdapterRegistry).register(fakeAdapter);
  // Tests drive the dispatcher by hand.
  app.get(SyncDispatcher).onApplicationShutdown();
  root = new Client(base);
  await root.login('admin', 'Kestrel7413');

  ids.loc = (await root.post('/v1/locations', { code: 'SZ', name: 'Shenzhen', priority: 10 })).body.id;
  const p = await root.post('/v1/products', {
    code: 'TEE',
    name: 'Tee',
    brand: 'Hound',
    description: '<p>Soft</p>',
    options: [{ name: 'Size', values: ['S', 'M'] }],
  });
  ids.tee = p.body.id;
  for (const size of ['S', 'M']) {
    const v = await root.post(`/v1/products/${ids.tee}/variants`, { sku: `TEE-${size}`, optionValues: { Size: size } });
    ids[`tee${size}`] = v.body.id;
    await root.put(`/v1/variants/${v.body.id}/prices`, { prices: [{ currency: 'USD', amount: '10.00' }] });
  }
  await publish(ids.tee!);
  const draft = await root.post('/v1/products', { code: 'DRAFT', name: 'Draft only' });
  ids.draft = draft.body.id;
  await root.post(`/v1/products/${ids.draft}/variants`, { sku: 'DRAFT-1' });

  const conn = await root.post('/v1/channels/connections', {
    platform: 'fakeshop',
    name: 'Fake store',
    settings: { url: 'https://fake.example' },
    credentials: { token: SECRET },
  });
  assert.equal(conn.status, 201, JSON.stringify(conn.body));
  ids.conn = conn.body.id;
  const s = await root.put(`/v1/channels/connections/${ids.conn}/sync-settings`, {
    currency: 'USD',
    locationMap: { [ids.loc!]: 'L1' },
    pullOrders: true,
  });
  assert.equal(s.status, 200, JSON.stringify(s.body));
});

after(async () => {
  await app?.close();
});

// ------------------------------------------------------------------ units

describe('sync rules (unit)', () => {
  it('merges fields three ways', () => {
    // first push
    assert.deepEqual(decideField('title', 'A', 'X', undefined, false), { send: 'A', base: 'A' });
    // channel unchanged since last push: ours goes out
    assert.deepEqual(decideField('title', 'B', 'A', 'A', true), { send: 'B', base: 'B' });
    // only the channel changed: library wins, flagged
    assert.equal(decideField('title', 'A', 'X', 'A', true).overwroteChannel, true);
    // both changed differently: keep channel value, conflict, base unchanged
    const c = decideField('title', 'B', 'X', 'A', true);
    assert.deepEqual(c.conflict, { base: 'A', library: 'B', channel: 'X' });
    assert.equal(c.send, 'X');
    assert.equal(c.base, 'A');
    // both changed to the same value
    assert.equal(decideField('variant:1:price', '12.5', '12.50', '10', true).conflict, undefined);
    // a pin keeps the channel value while our value stays as it was
    assert.deepEqual(decideField('title', 'B', 'X', 'X', true, { library: 'B', channel: 'X' }), { send: 'X', base: 'X' });
  });

  it('books order stock as commit / ship / release targets', () => {
    const o = { cancelled: false, reservesStock: true };
    assert.deepEqual(lineTargets({ currentQuantity: 3, fulfilledQuantity: 0 }, o, { committed: 0, shipped: 0 }), { committed: 3, shipped: 0, shipNow: 0 });
    assert.deepEqual(lineTargets({ currentQuantity: 3, fulfilledQuantity: 1 }, o, { committed: 3, shipped: 0 }), { committed: 2, shipped: 1, shipNow: 1 });
    assert.deepEqual(lineTargets({ currentQuantity: 3, fulfilledQuantity: 1 }, { cancelled: true, reservesStock: true }, { committed: 2, shipped: 1 }), { committed: 0, shipped: 1, shipNow: 0 });
    assert.deepEqual(lineTargets({ currentQuantity: 2, fulfilledQuantity: 0 }, { cancelled: false, reservesStock: false }, { committed: 0, shipped: 0 }), { committed: 0, shipped: 0, shipNow: 0 });
  });

  it('maps Shopify and WooCommerce payloads', () => {
    const input = productSetInput({
      title: 'Tee',
      descriptionHtml: '',
      vendor: 'H',
      productType: 'Shirts',
      status: 'active',
      options: [],
      variants: [{ sku: 'X', optionValues: {}, price: '10.00', compareAtPrice: null, barcode: null, weightGrams: 200, position: 1 }],
    });
    assert.equal(input.status, 'ACTIVE');
    assert.deepEqual(input.productOptions, [{ name: 'Title', position: 1, values: [{ name: 'Default Title' }] }]);
    assert.deepEqual(input.variants[0]!.optionValues, [{ optionName: 'Title', name: 'Default Title' }]);
    assert.deepEqual(input.variants[0]!.inventoryItem, { tracked: true, measurement: { weight: { value: 200, unit: 'GRAMS' } } });

    const so = toChannelOrder({
      id: 'gid://shopify/Order/1',
      name: '#1001',
      createdAt: '2026-12-01T00:00:00Z',
      updatedAt: '2026-12-01T01:00:00Z',
      currencyCode: 'USD',
      displayFinancialStatus: 'PAID',
      displayFulfillmentStatus: 'PARTIALLY_FULFILLED',
      totalPriceSet: { shopMoney: { amount: '30.0' } },
      lineItems: { nodes: [{ id: 'L1', sku: 'A', quantity: 3, currentQuantity: 2, unfulfilledQuantity: 1, variant: { id: 'V1' }, originalUnitPriceSet: { shopMoney: { amount: '10.0' } } }] },
    });
    assert.equal(so.financialStatus, 'paid');
    assert.equal(so.fulfillmentStatus, 'partially_fulfilled');
    assert.deepEqual([so.lines[0]!.currentQuantity, so.lines[0]!.fulfilledQuantity], [2, 1]);

    const wo = toWooOrder({
      id: 7,
      number: '7',
      status: 'pending',
      currency: 'EUR',
      date_created_gmt: '2026-12-01T00:00:00',
      date_modified_gmt: '2026-12-01T00:00:00',
      line_items: [{ id: 1, sku: 'A', quantity: 2, product_id: 5, variation_id: 0, price: 5, subtotal: '10', total: '9' }],
    });
    assert.equal(wo.reservesStock, false, 'pending Woo orders do not hold stock');
    assert.equal(wo.lines[0]!.totalDiscount, '1.00');
    assert.deepEqual(wooPrices('8.00', '10.00'), { regular_price: '10.00', sale_price: '8.00' });
    assert.deepEqual(wooPrices('8.00', null), { regular_price: '8.00', sale_price: '' });
  });

  it('verifies platform webhook signatures', () => {
    const rawBody = Buffer.from('{"id":1}');
    const sig = createHmac('sha256', 's3cret').update(rawBody).digest('base64');
    assert.equal(verifyShopifyWebhook({ rawBody, headers: { 'x-shopify-hmac-sha256': sig, 'x-shopify-topic': 'orders/create' } }, 's3cret'), 'orders/create');
    assert.equal(verifyShopifyWebhook({ rawBody, headers: { 'x-shopify-hmac-sha256': sig, 'x-shopify-topic': 'orders/create' } }, 'other'), null);
    assert.equal(verifyWooWebhook({ rawBody, headers: { 'x-wc-webhook-signature': sig, 'x-wc-webhook-topic': 'order.created' } }, 's3cret'), 'order.created');
    assert.equal(verifyWooWebhook({ rawBody: Buffer.from('x'), headers: { 'x-wc-webhook-signature': sig, 'x-wc-webhook-topic': 'order.created' } }, 's3cret'), null);
  });
});

// ------------------------------------------------------------ integration

describe('channel adapters map import data (unit)', () => {
  it('shopify: the main product query nests no connections under variants (query cost)', () => {
    // Regression guard for the v1.3.0 blow-up: connections nested under
    // variants(first: 250) multiply the requested sizes - the composed
    // query measured cost 2048 against Shopify's 1000 cap on a real store,
    // while mock-based tests stayed green. Variant fields stay scalar-only
    // (the image is a single object, not a connection); product media and
    // per-location stock arrive through separate nodes(ids:) queries.
    assert.ok(!VARIANT_FIELDS.includes('('), 'variant fields must not open any connection');
    const variantBlock = PRODUCT_FIELDS.slice(PRODUCT_FIELDS.indexOf('variants('));
    assert.ok(!variantBlock.includes('media('), 'no media connection under variants');
    assert.ok(!variantBlock.includes('inventoryLevels('), 'no inventory levels under variants');
    assert.ok(!PRODUCT_FIELDS.includes('media('), 'product media is fetched separately, not in the main query');
  });

  it('shopify: taxonomy path, media with variant links, per-location stock', async () => {
    // The adapter now issues three queries per page: the main product
    // query (no media, no levels), then flat nodes(ids:) queries for
    // product media and for inventory levels. The stub dispatches on the
    // query text, like the real API would shape its answers.
    const mainPayload = {
      data: {
        products: {
          pageInfo: { hasNextPage: false, endCursor: null },
          nodes: [
            {
              id: 'gid://shopify/Product/1',
              title: 'Tee',
              descriptionHtml: '',
              vendor: 'Hound',
              productType: 'Shirts',
              status: 'ACTIVE',
              category: { fullName: 'Apparel & Accessories > Clothing > Shirts & Tops' },
              options: [],
              variants: {
                nodes: [
                  {
                    id: 'gid://shopify/ProductVariant/1',
                    sku: 'TEE-RED',
                    title: 'Red',
                    price: '10.00',
                    compareAtPrice: null,
                    barcode: null,
                    selectedOptions: [{ name: 'Color', value: 'Red' }],
                    image: { id: 'gid://shopify/ProductImage/2', url: 'https://cdn.example/tee-red.jpg' },
                    inventoryItem: {
                      id: 'gid://shopify/InventoryItem/1',
                      measurement: { weight: { value: 200, unit: 'GRAMS' } },
                    },
                  },
                  {
                    id: 'gid://shopify/ProductVariant/2',
                    sku: 'TEE-BLUE',
                    title: 'Blue',
                    price: '11.00',
                    compareAtPrice: null,
                    barcode: null,
                    selectedOptions: [{ name: 'Color', value: 'Blue' }],
                    // Not part of the product media below: appended as its own image.
                    image: { id: 'gid://shopify/ProductImage/3', url: 'https://cdn.example/tee-blue.jpg' },
                    inventoryItem: {
                      id: 'gid://shopify/InventoryItem/2',
                      measurement: { weight: { value: 210, unit: 'GRAMS' } },
                    },
                  },
                ],
              },
            },
          ],
        },
      },
    };
    const mediaPayload = {
      data: {
        nodes: [
          {
            id: 'gid://shopify/Product/1',
            media: {
              nodes: [
                { id: 'gid://shopify/MediaImage/1', alt: 'front', image: { url: 'https://cdn.example/tee.jpg' } },
                { id: 'gid://shopify/MediaImage/2', alt: null, image: { url: 'https://cdn.example/tee-red.jpg' } },
              ],
            },
          },
        ],
      },
    };
    const levelsPayload = {
      data: {
        nodes: [
          {
            id: 'gid://shopify/InventoryItem/1',
            inventoryLevels: {
              nodes: [{ location: { id: 'gid://shopify/Location/1' }, quantities: [{ name: 'available', quantity: 9 }] }],
            },
          },
          {
            id: 'gid://shopify/InventoryItem/2',
            inventoryLevels: {
              nodes: [{ location: { id: 'gid://shopify/Location/1' }, quantities: [{ name: 'available', quantity: 4 }] }],
            },
          },
        ],
      },
    };
    const respond = (payload: unknown) => ({ ok: true, status: 200, json: async () => payload, text: async () => '' });
    const fetchStub = async (_url: string, init: { body: string }) => {
      const { query } = JSON.parse(init.body) as { query: string };
      if (query.includes('media(first')) return respond(mediaPayload);
      if (query.includes('inventoryLevels')) return respond(levelsPayload);
      return respond(mainPayload);
    };
    const client = new ShopifyClient(
      { connectionId: 'c1', settings: { shopDomain: 'demo.myshopify.com' }, credentials: { accessToken: 'tok' } },
      {
        fetch: fetchStub as any,
        log: () => {},
      },
    );
    const { products } = await client.listProducts(null);
    const p = products[0]!;
    assert.deepEqual(p.categoryPath, ['Apparel & Accessories', 'Clothing', 'Shirts & Tops']);
    assert.equal(p.images!.length, 3);
    assert.deepEqual(p.images![0]!.variantExternalIds, []);
    // The variant image is a ProductImage id, the media a MediaImage id:
    // the assignment is matched by URL.
    assert.deepEqual(p.images![1]!.variantExternalIds, ['gid://shopify/ProductVariant/1']);
    assert.deepEqual(p.images![2]!.variantExternalIds, ['gid://shopify/ProductVariant/2']);
    assert.deepEqual(p.variants[0]!.stock, [{ locationExternalId: 'gid://shopify/Location/1', quantity: 9 }]);
    assert.deepEqual(p.variants[1]!.stock, [{ locationExternalId: 'gid://shopify/Location/1', quantity: 4 }]);
  });

  it('woo: category parent chain, variation image merge, default-location stock', async () => {
    const respond = (data: unknown) => ({
      ok: true,
      status: 200,
      json: async () => data,
      text: async () => JSON.stringify(data),
    });
    const fetchStub = async (url: string) => {
      const u = String(url);
      if (u.includes('/products/categories/11')) return respond({ id: 11, name: 'Clothing', parent: 10 });
      if (u.includes('/products/categories/10')) return respond({ id: 10, name: 'Apparel', parent: 0 });
      if (u.includes('/products/55/variations'))
        return respond([
          {
            id: 56,
            sku: 'WOO-HOOD-S',
            attributes: [{ name: 'Size', option: 'S' }],
            regular_price: '59.00',
            sale_price: '',
            weight: '0.5',
            stock_quantity: 20,
            image: { id: 72, src: 'https://woo.example/hoodie-s.jpg', alt: '' },
          },
        ]);
      if (u.includes('/products?'))
        return respond([
          {
            id: 55,
            name: 'Hoodie',
            description: '',
            status: 'publish',
            type: 'variable',
            sku: '',
            attributes: [{ name: 'Size', variation: true, options: ['S'] }],
            categories: [{ id: 11, name: 'Clothing', slug: 'clothing' }],
            images: [{ id: 71, src: 'https://woo.example/hoodie.jpg', alt: 'hoodie' }],
          },
        ]);
      throw new Error(`unexpected fetch ${u}`);
    };
    const client = new WooClient(
      { connectionId: 'c2', settings: { siteUrl: 'https://woo.example' }, credentials: { consumerKey: 'ck', consumerSecret: 'cs' } },
      { fetch: fetchStub as any, log: () => {} },
    );
    const { products } = await client.listProducts(null);
    const p = products[0]!;
    assert.deepEqual(p.categoryPath, ['Apparel', 'Clothing']);
    assert.equal(p.images!.length, 2);
    assert.equal(p.images![0]!.externalId, '71');
    assert.deepEqual(p.images![0]!.variantExternalIds, []);
    assert.equal(p.images![1]!.externalId, '72');
    assert.deepEqual(p.images![1]!.variantExternalIds, ['56']);
    assert.deepEqual(p.variants[0]!.stock, [{ locationExternalId: 'default', quantity: 20 }]);
    assert.equal(p.variants[0]!.weightGrams, 500);
  });
});

describe('product push', () => {
  it('lists channel locations and validates sync settings', async () => {
    const locs = await root.get(`/v1/channels/connections/${ids.conn}/remote-locations`);
    assert.deepEqual(locs.body.map((l: any) => l.id), ['L1', 'L2']);
    const bad = await root.put(`/v1/channels/connections/${ids.conn}/sync-settings`, { locationMap: { nope: 'L1' } });
    assert.equal(bad.status, 422);
    const conn = (await root.get(`/v1/channels/connections/${ids.conn}`)).body;
    assert.equal(conn.syncSettings.currency, 'USD');
  });

  it('pushes published products only and records mappings', async () => {
    const j = await job('/sync/products', { all: true });
    assert.equal(j.result.created, 1);
    assert.equal(store.products.size, 1);
    const remote = store.bySku('TEE-S')!;
    assert.equal(remote.title, 'Tee');
    assert.equal(remote.vendor, 'Hound');
    assert.deepEqual(remote.variants.map((v) => [v.sku, v.price]), [['TEE-S', '10.00'], ['TEE-M', '10.00']]);
    assert.equal(store.bySku('DRAFT-1'), undefined, 'drafts never leave the library');

    const maps = await root.get(`/v1/channels/connections/${ids.conn}/mappings`);
    assert.deepEqual(maps.body.data.map((m: any) => m.objectType).sort(), [
      'inventory_item', 'inventory_item', 'product', 'variant', 'variant',
    ]);
    const status = (await root.get(`/v1/products/${ids.tee}/channels`)).body;
    assert.equal(status[0].externalId, remote.externalId);
    assert.equal(status[0].pushedVersion, 1);

    // Pushing again with nothing changed writes nothing; forcing writes the same product.
    const upserts = store.upserts;
    const again = await job('/sync/products', { productIds: [ids.tee] });
    assert.equal(again.result.unchanged, 1);
    assert.equal(store.upserts, upserts);
    const forced = await job('/sync/products', { productIds: [ids.tee], force: true });
    assert.equal(forced.result.updated, 1);
    assert.equal(store.products.size, 1);
  });

  it('converges when the channel normalizes a value on write (blank vendor -> shop name)', async () => {
    store.blankVendorAs = 'Demo Shop';
    try {
      const p = await root.post('/v1/products', { code: 'NOVENDOR', name: 'No vendor' });
      const v = await root.post(`/v1/products/${p.body.id}/variants`, { sku: 'NOV-1' });
      await root.put(`/v1/variants/${v.body.id}/prices`, { prices: [{ currency: 'USD', amount: '3.00' }] });
      await publish(p.body.id);
      const first = await job('/sync/products', { productIds: [p.body.id] });
      assert.equal(first.result.created, 1);
      assert.equal(store.bySku('NOV-1')!.vendor, 'Demo Shop');
      const upserts = store.upserts;
      const second = await job('/sync/products', { productIds: [p.body.id] });
      assert.equal(second.result.unchanged, 1, 'the stored shop name is not taken for a channel edit');
      assert.equal(store.upserts, upserts);
      const logs = (await root.get(`/v1/jobs/${second.id}/logs`)).body.map((l: any) => l.message).join('\n');
      assert.doesNotMatch(logs, /overwritten/);
      // A real staff edit is still overwritten from the library.
      store.bySku('NOV-1')!.vendor = 'Someone';
      const third = await job('/sync/products', { productIds: [p.body.id] });
      assert.equal(third.result.updated, 1);
      assert.equal(store.bySku('NOV-1')!.vendor, 'Demo Shop');
    } finally {
      store.blankVendorAs = null;
    }
  });

  it('links to an existing channel product instead of duplicating it', async () => {
    store.products.set('P-EXIST', {
      externalId: 'P-EXIST',
      title: 'Mug (channel)',
      descriptionHtml: '',
      vendor: '',
      productType: '',
      status: 'active',
      options: [],
      variants: [{ externalId: 'V-EXIST', inventoryItemExternalId: 'II-EXIST', sku: 'MUG-1', title: '', optionValues: {}, price: '5.00', compareAtPrice: null, barcode: null, weightGrams: null }],
    });
    const size = store.products.size;
    const p = await root.post('/v1/products', { code: 'MUG', name: 'Mug' });
    ids.mug = p.body.id;
    const v = await root.post(`/v1/products/${ids.mug}/variants`, { sku: 'MUG-1' });
    await root.put(`/v1/variants/${v.body.id}/prices`, { prices: [{ currency: 'USD', amount: '6.00' }] });
    await publish(ids.mug!);
    const j = await job('/sync/products', { productIds: [ids.mug] });
    assert.equal(j.result.linked, 1);
    assert.equal(store.products.size, size, 'no duplicate created');
    assert.equal(store.products.get('P-EXIST')!.title, 'Mug');
    assert.equal(store.products.get('P-EXIST')!.variants[0]!.price, '6.00');
  });

  it('queues a conflict when both sides changed a field, and resolves it either way', async () => {
    // Channel staff renames the product, and we rename it too.
    store.bySku('TEE-S')!.title = 'Tee (channel name)';
    await edit(ids.tee!, { name: 'Tee Classic' });
    await publish(ids.tee!);
    await job('/sync/products', { productIds: [ids.tee] });
    assert.equal(store.bySku('TEE-S')!.title, 'Tee (channel name)', 'conflicting field is not overwritten');
    let open = (await root.get('/v1/sync/conflicts?status=open')).body;
    assert.equal(open.total, 1);
    assert.deepEqual([open.data[0].field, open.data[0].libraryValue, open.data[0].channelValue], ['title', 'Tee Classic', 'Tee (channel name)']);
    assert.equal((await root.get('/v1/sync/summary')).body.openConflicts, 1);

    // Pushing again keeps the single open conflict.
    await job('/sync/products', { productIds: [ids.tee] });
    assert.equal((await root.get('/v1/sync/conflicts?status=open')).body.total, 1);

    // Library wins: the next push (queued by the resolution) sends our title.
    const res = await root.post(`/v1/sync/conflicts/${open.data[0].id}/resolve`, { resolution: 'library' });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    const queued = (await root.get(`/v1/jobs?type=sync.products.push&status=queued`)).body.data[0]
      ?? (await root.get(`/v1/jobs?type=sync.products.push`)).body.data[0];
    await waitJob(root, queued.id);
    assert.equal(store.bySku('TEE-S')!.title, 'Tee Classic');

    // Price conflict, channel wins: the library price takes the channel value.
    store.edit('TEE-M', { price: '12.00' });
    await root.put(`/v1/variants/${ids.teeM}/prices`, { prices: [{ currency: 'USD', amount: '11.00' }] });
    await job('/sync/products', { productIds: [ids.tee] });
    open = (await root.get('/v1/sync/conflicts?status=open')).body;
    assert.equal(open.total, 1);
    assert.equal(open.data[0].sku, 'TEE-M');
    await root.post(`/v1/sync/conflicts/${open.data[0].id}/resolve`, { resolution: 'channel' });
    const prices = (await root.get(`/v1/variants/${ids.teeM}/prices`)).body;
    assert.equal(prices[0].amount, '12.00');
    await job('/sync/products', { productIds: [ids.tee] });
    assert.equal((await root.get('/v1/sync/conflicts?status=open')).body.total, 0);
    assert.equal(store.bySku('TEE-M')!.variants.find((v) => v.sku === 'TEE-M')!.price, '12.00');

    // Only the channel changed: the library is authoritative and overwrites it.
    store.edit('TEE-S', { barcode: 'CHANNEL-ONLY' });
    const j = await job('/sync/products', { productIds: [ids.tee] });
    assert.equal(store.bySku('TEE-S')!.variants.find((v) => v.sku === 'TEE-S')!.barcode, null);
    const logs = (await root.get(`/v1/jobs/${j.id}/logs`)).body.map((l: any) => l.message).join('\n');
    assert.match(logs, /overwritten/);
    assert.ok((await root.get('/v1/sync/conflicts?status=resolved')).body.total >= 2);
  });
});

describe('inventory and orders', () => {
  const ii = (sku: string) => store.bySku(sku)!.variants.find((v) => v.sku === sku)!.inventoryItemExternalId!;

  it('pushes available stock per mapped location', async () => {
    await root.post('/v1/inventory/movements', { action: 'receive', lines: [{ sku: 'TEE-S', locationId: ids.loc, quantity: 10 }] });
    const j = await job('/sync/inventory');
    assert.ok(j.result.pushed >= 1);
    assert.equal(store.levels.get(`${ii('TEE-S')}|L1`), 10);
  });

  it('books channel orders (commit, ship, release) idempotently', async () => {
    const o1 = order([{ sku: 'TEE-S', qty: 2 }]);
    const o2 = order([{ sku: 'TEE-S', qty: 1 }, { sku: 'UNKNOWN-SKU', qty: 1 }]);
    store.orders.push(o1, o2);
    const j = await job('/sync/orders');
    assert.equal(j.result.created, 2);
    let l = await level('TEE-S');
    assert.deepEqual([l.available, l.committed, l.onHand], [7, 3, 10]);

    // Re-pulling the same orders changes nothing.
    await job('/sync/orders');
    l = await level('TEE-S');
    assert.deepEqual([l.available, l.committed, l.onHand], [7, 3, 10]);

    // o1 ships, o2 is cancelled.
    touch(o1, { fulfillmentStatus: 'fulfilled', lines: o1.lines.map((x) => ({ ...x, fulfilledQuantity: x.quantity })) });
    touch(o2, { cancelledAt: new Date().toISOString() });
    await job('/sync/orders');
    l = await level('TEE-S');
    assert.deepEqual([l.available, l.committed, l.onHand], [8, 0, 8]);

    const list = (await root.get('/v1/orders?problems=true')).body;
    assert.equal(list.total, 1, 'order with an unknown SKU is flagged');
    const detail = (await root.get(`/v1/orders/${list.data[0].id}`)).body;
    assert.equal(detail.hasUnmatchedLines, true);
    assert.equal(detail.lineItems.length, 2);
    assert.ok(detail.movements.some((m: any) => m.action === 'release'));
    const shipped = (await root.get('/v1/orders?q=TEE-S')).body.data.find((o: any) => o.name === o1.name);
    assert.equal(shipped.fulfillmentStatus, 'fulfilled');
    assert.equal((await root.get('/v1/inventory/verify')).body.ok, true);
  });

  it('pulls orders before pushing stock and wins over unexplained channel changes', async () => {
    // Channel last got 10; since then: o1/o2 settled (8 available). A new sale on the channel
    // dropped its stock to 7 and a staff member set it to 50.
    const o3 = order([{ sku: 'TEE-S', qty: 1 }]);
    store.orders.push(o3);
    store.levels.set(`${ii('TEE-S')}|L1`, 50);
    const j = await job('/sync/inventory');
    assert.equal(store.levels.get(`${ii('TEE-S')}|L1`), 7, 'library available after booking the new order');
    const l = await level('TEE-S');
    assert.deepEqual([l.available, l.committed], [7, 1]);
    const logs = (await root.get(`/v1/jobs/${j.id}/logs`)).body.map((x: any) => x.message).join('\n');
    assert.match(logs, /channel stock was 50, set to 7/);
  });

  it('defers a sync job while another one holds the connection', async () => {
    const db = app.get(DATABASE);
    await db.updateTable('channel_connections').set({ sync_lock: 'OTHERJOB', sync_lock_at: new Date() }).where('id', '=', ids.conn!).execute();
    const res = await root.post(`/v1/channels/connections/${ids.conn}/sync/orders`);
    await new Promise((r) => setTimeout(r, 1500));
    const pending = (await root.get(`/v1/jobs/${res.body.id}`)).body;
    assert.equal(pending.status, 'queued');
    assert.equal(pending.attempts, 0);
    await db.updateTable('channel_connections').set({ sync_lock: null, sync_lock_at: null }).where('id', '=', ids.conn!).execute();
    assert.equal((await waitJob(root, res.body.id, 15_000)).status, 'succeeded');
  });
});

describe('automation', () => {
  it('turns library changes into merged sync jobs', async () => {
    await root.put(`/v1/channels/connections/${ids.conn}/sync-settings`, { autoPushProducts: true, autoPushInventory: true, pullOrders: false });
    const dispatcher = app.get(SyncDispatcher);
    await dispatcher.tick(); // drain earlier events
    await root.post('/v1/inventory/movements', { action: 'receive', lines: [{ sku: 'TEE-S', locationId: ids.loc, quantity: 1 }] });
    await root.post('/v1/inventory/movements', { action: 'receive', lines: [{ sku: 'TEE-M', locationId: ids.loc, quantity: 4 }] });
    await edit(ids.tee!, { description: '<p>New</p>' });
    await publish(ids.tee!);
    // A draft-only product is never queued.
    await edit(ids.draft!, { name: 'Still a draft' });
    await dispatcher.tick();
    const jobs = (await root.get('/v1/jobs?type=sync.')).body.data.filter((j: any) => ['queued', 'running', 'succeeded'].includes(j.status));
    const inv = jobs.find((j: any) => j.type === 'sync.inventory.push' && j.payload.inventoryItemIds);
    const prod = jobs.find((j: any) => j.type === 'sync.products.push' && j.payload.productIds && !j.payload.all && j.createdBy.name === 'sync scheduler');
    assert.ok(inv && prod, JSON.stringify(jobs.map((j: any) => [j.type, j.payload])));
    assert.equal(inv.payload.inventoryItemIds.length, 2, 'two movements merged into one job');
    assert.deepEqual(prod.payload.productIds, [ids.tee]);
    await waitJob(root, inv.id);
    await waitJob(root, prod.id);
    assert.equal(store.bySku('TEE-S')!.descriptionHtml, '<p>New</p>');
  });

  it('accepts signed webhooks and queues an order pull', async () => {
    await root.put(`/v1/channels/connections/${ids.conn}/sync-settings`, { pullOrders: true });
    const body = JSON.stringify({ id: 1 });
    const sig = createHmac('sha256', SECRET).update(body).digest('hex');
    const send = (signature: string) =>
      fetch(`${base}/v1/webhooks/channels/${ids.conn}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-fake-hmac': signature, 'x-fake-topic': 'orders/create' },
        body,
      });
    assert.equal((await send('bad')).status, 401);
    assert.equal((await send(sig)).status, 200);
    const pulls = (await root.get('/v1/jobs?type=sync.orders.pull')).body.data;
    assert.ok(pulls[0].createdBy.name === 'sync scheduler');
    await waitJob(root, pulls[0].id);

    const reg = await root.post(`/v1/channels/connections/${ids.conn}/webhooks`);
    assert.equal(reg.status, 200, JSON.stringify(reg.body));
    assert.equal(reg.body.url, `https://pim.example.test/v1/webhooks/channels/${ids.conn}`);
  });

  it('serves signed media URLs only with a valid signature', async () => {
    const form = new FormData();
    form.append('file', new Blob([Buffer.from('89504e470d0a1a0a', 'hex')], { type: 'image/png' }), 'x.png');
    const m = await root.req('POST', '/v1/media', form);
    assert.equal(m.status, 201, JSON.stringify(m.body));
    const { MediaService } = await import('../src/catalog/media.service.js');
    const url = app.get(MediaService).signedUrl(m.body.id)!;
    assert.ok(url.startsWith('https://pim.example.test/v1/media/'));
    const local = url.replace('https://pim.example.test', base);
    assert.equal((await fetch(local)).status, 200);
    assert.equal((await fetch(local.replace(/sig=[^&]+/, 'sig=forged'))).status, 404);
  });

  it('signs media URLs with the file name, and the name is covered by the signature', async () => {
    const form = new FormData();
    form.append('file', new Blob([Buffer.from('89504e470d0a1a0a11111111', 'hex')], { type: 'image/png' }), 'photo.png');
    const m = await root.req('POST', '/v1/media', form);
    assert.equal(m.status, 201, JSON.stringify(m.body));
    const { MediaService } = await import('../src/catalog/media.service.js');
    const svc = app.get(MediaService);
    const url = svc.signedUrl(m.body.id, m.body.filename)!;
    assert.match(url, /\/public\/photo\.png\?exp=\d+&sig=/);
    const local = url.replace('https://pim.example.test', base);
    assert.equal((await fetch(local)).status, 200);
    // The name is signed: swapping it, or forging the signature, fails.
    assert.equal((await fetch(local.replace('photo.png', 'other.png'))).status, 404);
    assert.equal((await fetch(local.replace(/sig=[^&]+/, 'sig=forged'))).status, 404);
    // URLs signed before names were added keep working until they expire.
    const legacy = svc.signedUrl(m.body.id)!;
    assert.equal((await fetch(legacy.replace('https://pim.example.test', base))).status, 200);
  });
});

describe('linking an existing store', () => {
  it('links by SKU and optionally imports unmatched channel products as drafts', async () => {
    store.products.set('P-NEW', {
      externalId: 'P-NEW',
      title: 'Cap',
      descriptionHtml: '<p>Cap</p>',
      vendor: 'Brand',
      productType: '',
      status: 'active',
      options: [{ name: 'Color', values: ['Red'] }],
      variants: [{ externalId: 'V-CAP', inventoryItemExternalId: 'II-CAP', sku: 'CAP-RED', title: 'Red', optionValues: { Color: 'Red' }, price: '9.50', compareAtPrice: null, barcode: null, weightGrams: 80 }],
    });
    const j = await job('/sync/link', { importUnmatched: true });
    assert.equal(j.result.imported, 1);
    assert.ok(j.result.linked >= 2);
    const found = (await root.get('/v1/products?q=CAP-RED')).body.data[0];
    assert.equal(found.status, 'draft');
    const detail = (await root.get(`/v1/products/${found.id}`)).body;
    assert.equal(detail.variants[0].prices[0].amount, '9.50');
    const status = (await root.get(`/v1/products/${found.id}/channels`)).body;
    assert.equal(status[0].externalId, 'P-NEW');
  });

  it('enforces sync permissions', async () => {
    const roles = (await root.get('/v1/roles')).body;
    const editor = roles.find((r: any) => r.code === 'editor');
    const syncer = roles.find((r: any) => r.code === 'sync_operator');
    await root.post('/v1/users', { username: 'editor1', displayName: 'Ed', password: 'Tulip48213', roleIds: [editor.id] });
    await root.post('/v1/users', { username: 'syncer1', displayName: 'Sy', password: 'Tulip48213', roleIds: [syncer.id] });
    const ed = new Client(base);
    await ed.login('editor1', 'Tulip48213');
    const sy = new Client(base);
    await sy.login('syncer1', 'Tulip48213');
    assert.equal((await ed.post(`/v1/channels/connections/${ids.conn}/sync/orders`)).status, 403);
    assert.equal((await ed.get('/v1/orders')).status, 403);
    assert.equal((await sy.get('/v1/orders')).status, 200);
    assert.equal((await sy.post(`/v1/channels/connections/${ids.conn}/sync/orders`)).status, 201);
    assert.equal((await sy.put(`/v1/channels/connections/${ids.conn}/sync-settings`, { pullOrders: false })).status, 403);
    // Restricting the connection to another user hides it from this operator.
    await root.patch(`/v1/channels/connections/${ids.conn}`, { userIds: [(await root.get('/v1/auth/me')).body.id] });
    assert.equal((await sy.post(`/v1/channels/connections/${ids.conn}/sync/orders`)).status, 404);
  });
});

describe('inventory push guard', () => {
  const mugItem = () => store.bySku('MUG-1')!.variants[0]!.inventoryItemExternalId!;

  it('keeps channel stock for items that never moved, but still pushes a real zero', async () => {
    // MUG-1 was linked from the channel and has no stock movements here:
    // pushing the library's zero would wipe the stock the channel really has.
    store.levels.set(`${mugItem()}|L1`, 33);
    const j = await job('/sync/inventory');
    assert.equal(store.levels.get(`${mugItem()}|L1`), 33, 'channel stock survives the push');
    assert.ok(j.result.skipped >= 1, JSON.stringify(j.result));
    const logs = (await root.get(`/v1/jobs/${j.id}/logs`)).body.map((l: any) => l.message).join('\n');
    assert.match(logs, /Skipped \d+ stock update\(s\).*MUG-1/);

    // Once the item has movements it is managed like any other: receive,
    // push, then correct back to zero and the zero goes out too.
    await root.post('/v1/inventory/movements', { action: 'receive', lines: [{ sku: 'MUG-1', locationId: ids.loc, quantity: 5 }] });
    await job('/sync/inventory');
    assert.equal(store.levels.get(`${mugItem()}|L1`), 5);
    await root.post('/v1/inventory/movements', { action: 'adjust', lines: [{ sku: 'MUG-1', locationId: ids.loc, quantity: -5 }] });
    store.levels.set(`${mugItem()}|L1`, 9);
    await job('/sync/inventory');
    assert.equal(store.levels.get(`${mugItem()}|L1`), 0, 'a stocked-then-emptied item still pushes zero');
  });

  it('keeps protecting an imported item that only has order commits', async () => {
    // CAP-RED was imported from the channel (see 'linking an existing
    // store') and the library holds no stock of its own for it. Selling it
    // on the channel books a commit - an order-lifecycle movement that
    // must not lift the protection, or the push below zeroes the channel
    // (the v1.2.2 boundary found in live testing).
    const capItem = () => store.bySku('CAP-RED')!.variants[0]!.inventoryItemExternalId!;
    store.levels.set(`${capItem()}|L1`, 48);
    store.orders.push(order([{ sku: 'CAP-RED', qty: 1 }]));
    await job('/sync/orders');
    const booked = await level('CAP-RED');
    assert.deepEqual([booked.available, booked.committed, booked.onHand], [-1, 1, 0], 'the sale booked a commit only');

    const j = await job('/sync/inventory');
    assert.equal(store.levels.get(`${capItem()}|L1`), 48, 'channel stock survives: a commit is not stock knowledge');
    assert.ok(j.result.skipped >= 1, JSON.stringify(j.result));
    const logs = (await root.get(`/v1/jobs/${j.id}/logs`)).body.map((l: any) => l.message).join('\n');
    assert.match(logs, /Skipped \d+ stock update\(s\).*CAP-RED/);

    // A receive establishes on-hand knowledge and lifts the protection:
    // 7 received with 1 committed leaves 6 available, which is pushed.
    await root.post('/v1/inventory/movements', { action: 'receive', lines: [{ sku: 'CAP-RED', locationId: ids.loc, quantity: 7 }] });
    await job('/sync/inventory');
    assert.equal(store.levels.get(`${capItem()}|L1`), 6);
  });

  it('ships units the library never held stock of without getting stuck (v3.0)', async () => {
    const p = await root.post('/v1/products', { code: 'NOSTOCK', name: 'No stock here' });
    await root.post(`/v1/products/${p.body.id}/variants`, { sku: 'NS-1' });
    const o = order([{ sku: 'NS-1', qty: 2 }]);
    store.orders.push(o);
    await job('/sync/orders');
    let l = await level('NS-1');
    assert.deepEqual([l.available, l.committed, l.onHand], [-2, 2, 0]);
    // Shipped on the channel: nothing on hand to ship from, so the reservation is released.
    o.lines[0]!.fulfilledQuantity = 2;
    touch(o, { fulfillmentStatus: 'fulfilled' });
    await job('/sync/orders');
    l = await level('NS-1');
    assert.deepEqual([l.available, l.committed, l.onHand], [0, 0, 0]);
    const local = (await root.get('/v1/orders?q=' + encodeURIComponent(o.name))).body.data[0];
    const d = (await root.get(`/v1/orders/${local.id}`)).body;
    assert.equal(d.inventoryError, null);
    assert.equal(d.lineItems[0].shippedQuantity, 2);
    assert.ok(d.timeline.some((e: any) => e.kind === 'stock.unbooked' && /NS-1 × 2/.test(e.message)), JSON.stringify(d.timeline));

    // Once the library holds stock of its own, a shortage is a real error again.
    await root.post('/v1/inventory/movements', { action: 'receive', lines: [{ sku: 'NS-1', locationId: ids.loc, quantity: 1 }] });
    const o2 = order([{ sku: 'NS-1', qty: 2 }]);
    store.orders.push(o2);
    await job('/sync/orders');
    o2.lines[0]!.fulfilledQuantity = 2;
    touch(o2, { fulfillmentStatus: 'fulfilled' });
    await job('/sync/orders');
    const local2 = (await root.get('/v1/orders?q=' + encodeURIComponent(o2.name))).body.data[0];
    assert.match((await root.get(`/v1/orders/${local2.id}`)).body.inventoryError ?? '', /Insufficient on_hand/);
  });
});

describe('import completeness (v1.3.0)', () => {
  it('imports images, category and opening stock; a re-import changes nothing', async () => {
    const { MediaService } = await import('../src/catalog/media.service.js');
    const svc = app.get(MediaService);
    const upload = async (bytes: string, name: string) => {
      const form = new FormData();
      form.append('file', new Blob([Buffer.from(bytes, 'hex')], { type: 'image/png' }), name);
      const m = await root.req('POST', '/v1/media', form);
      assert.equal(m.status, 201, JSON.stringify(m.body));
      return m.body as { id: string };
    };
    const front = await upload('89504e470d0a1a0a22222222', 'front.png');
    const side = await upload('89504e470d0a1a0a33333333', 'side.png');
    const urlOf = (id: string, name: string) => svc.signedUrl(id, name)!.replace('https://pim.example.test', base);
    store.products.set('P-FULL', {
      externalId: 'P-FULL',
      title: 'Full Import Tee',
      descriptionHtml: '<p>full</p>',
      vendor: 'Brand',
      productType: '',
      status: 'active',
      options: [{ name: 'Color', values: ['Red', 'Blue'] }],
      categoryPath: ['Apparel', 'Shirts'],
      images: [
        { externalId: 'IMG-1', url: urlOf(front.id, 'front.png'), alt: 'front', variantExternalIds: [] },
        { externalId: 'IMG-2', url: urlOf(side.id, 'side.png'), alt: null, variantExternalIds: ['V-FULL-B'] },
        { externalId: 'IMG-BAD', url: 'http://127.0.0.1:1/broken.png', alt: null, variantExternalIds: [] },
      ],
      variants: [
        {
          externalId: 'V-FULL-A',
          inventoryItemExternalId: 'II-FULL-A',
          sku: 'FULL-A',
          title: 'Red',
          optionValues: { Color: 'Red' },
          price: '20.00',
          compareAtPrice: null,
          barcode: null,
          weightGrams: 100,
          stock: [{ locationExternalId: 'L1', quantity: 12 }],
        },
        {
          externalId: 'V-FULL-B',
          inventoryItemExternalId: 'II-FULL-B',
          sku: 'FULL-B',
          title: 'Blue',
          optionValues: { Color: 'Blue' },
          price: '22.00',
          compareAtPrice: null,
          barcode: null,
          weightGrams: 100,
          stock: [{ locationExternalId: 'L1', quantity: 7 }],
        },
      ],
    });
    const j = await job('/sync/link', { importUnmatched: true });
    assert.ok(j.result.imported >= 1, JSON.stringify(j.result));

    const found = (await root.get('/v1/products?q=FULL-A')).body.data[0];
    const detail = (await root.get(`/v1/products/${found.id}`)).body;
    // Category: the path is created root-first and the product points at the leaf.
    const cats = (await root.get('/v1/categories')).body.data as Array<{ id: string; name: string; parentId: string | null }>;
    const apparel = cats.find((c) => c.name === 'Apparel')!;
    const shirts = cats.find((c) => c.name === 'Shirts')!;
    assert.equal(shirts.parentId, apparel.id);
    assert.equal(detail.category.id, shirts.id);
    // Media: the broken download is skipped; the two good images land in
    // channel order, deduplicated onto the already-uploaded assets.
    assert.equal(detail.media.length, 2);
    assert.equal(detail.media[0].assetId, front.id);
    assert.equal(detail.media[0].isPrimary, true);
    assert.equal(detail.media[1].assetId, side.id);
    const blue = detail.variants.find((v: any) => v.sku === 'FULL-B');
    assert.equal(detail.media[1].variantId, blue.id);
    // Opening stock is seeded as a receive with reason "import".
    const la = await level('FULL-A');
    assert.deepEqual([la!.available, la!.onHand], [12, 12]);
    const lb = await level('FULL-B');
    assert.deepEqual([lb!.available, lb!.onHand], [7, 7]);
    const moves = (await root.get('/v1/inventory/movements?sku=FULL-A&action=receive')).body;
    assert.equal(moves.total, 1);
    assert.equal(moves.data[0].reason, 'import');

    // Seeded stock behaves like normal stock: an order commits, then ships.
    store.orders.push(order([{ sku: 'FULL-A', qty: 2 }]));
    await job('/sync/orders');
    const ship = await root.post('/v1/inventory/movements', {
      action: 'ship',
      lines: [{ sku: 'FULL-A', locationId: ids.loc, quantity: 2 }],
    });
    assert.equal(ship.status, 201, JSON.stringify(ship.body));
    const after = await level('FULL-A');
    assert.deepEqual([after!.available, after!.committed, after!.onHand], [10, 0, 10]);

    // Re-running the link job must not duplicate images, categories or stock.
    const catCount = cats.length;
    await job('/sync/link', { importUnmatched: true });
    const again = (await root.get(`/v1/products/${found.id}`)).body;
    assert.equal(again.media.length, 2);
    assert.equal((await root.get('/v1/categories')).body.total, catCount);
    assert.equal((await level('FULL-A'))!.onHand, 10);
    assert.equal((await root.get('/v1/inventory/movements?sku=FULL-A&action=receive')).body.total, 1);
  });

  it('seeds stock on link, but only at mapped locations', async () => {
    const p = await root.post('/v1/products', {
      code: 'LINKP',
      name: 'Link product',
      options: [{ name: 'Kind', values: ['A', 'B'] }],
    });
    await root.post(`/v1/products/${p.body.id}/variants`, { sku: 'LINK-1', optionValues: { Kind: 'A' } });
    await root.post(`/v1/products/${p.body.id}/variants`, { sku: 'LINK-2', optionValues: { Kind: 'B' } });
    store.products.set('P-LINK', {
      externalId: 'P-LINK',
      title: 'Link product',
      descriptionHtml: '',
      vendor: '',
      productType: '',
      status: 'active',
      options: [{ name: 'Kind', values: ['A', 'B'] }],
      variants: [
        {
          externalId: 'V-LINK-1',
          inventoryItemExternalId: 'II-LINK-1',
          sku: 'LINK-1',
          title: 'A',
          optionValues: { Kind: 'A' },
          price: '5.00',
          compareAtPrice: null,
          barcode: null,
          weightGrams: null,
          stock: [{ locationExternalId: 'L1', quantity: 20 }],
        },
        {
          externalId: 'V-LINK-2',
          inventoryItemExternalId: 'II-LINK-2',
          sku: 'LINK-2',
          title: 'B',
          optionValues: { Kind: 'B' },
          price: '5.00',
          compareAtPrice: null,
          barcode: null,
          weightGrams: null,
          stock: [{ locationExternalId: 'L2', quantity: 30 }],
        },
      ],
    });
    await job('/sync/link', {});
    const l1 = await level('LINK-1');
    assert.deepEqual([l1!.available, l1!.onHand], [20, 20]);
    const l2 = await level('LINK-2');
    assert.equal(l2?.onHand ?? 0, 0, 'L2 has no location mapping: nothing seeded');
  });

  it('falls back to the product type when there is no category path', async () => {
    store.products.set('P-TYPE', {
      externalId: 'P-TYPE',
      title: 'Typed product',
      descriptionHtml: '',
      vendor: '',
      productType: 'Hoodies',
      status: 'active',
      options: [],
      variants: [
        {
          externalId: 'V-TYPE-1',
          inventoryItemExternalId: 'II-TYPE-1',
          sku: 'TYPE-1',
          title: '',
          optionValues: {},
          price: '9.00',
          compareAtPrice: null,
          barcode: null,
          weightGrams: null,
        },
      ],
    });
    await job('/sync/link', { importUnmatched: true });
    const found = (await root.get('/v1/products?q=TYPE-1')).body.data[0];
    const detail = (await root.get(`/v1/products/${found.id}`)).body;
    assert.equal(detail.category.name, 'Hoodies');
  });
});

describe('link backfill (v1.3.1)', () => {
  it('fills category and images for linked products that have none, and leaves its own alone', async () => {
    const { MediaService } = await import('../src/catalog/media.service.js');
    const svc = app.get(MediaService);
    const form = new FormData();
    form.append('file', new Blob([Buffer.from('89504e470d0a1a0a44444444', 'hex')], { type: 'image/png' }), 'backfill.png');
    const up = await root.req('POST', '/v1/media', form);
    assert.equal(up.status, 201, JSON.stringify(up.body));
    const pic = up.body as { id: string };
    const picUrl = svc.signedUrl(pic.id, 'backfill.png')!.replace('https://pim.example.test', base);

    // BACK-1: a library product with neither category nor media.
    const p1 = await root.post('/v1/products', {
      code: 'BACKP1',
      name: 'Backfill one',
      options: [{ name: 'Kind', values: ['A'] }],
    });
    await root.post(`/v1/products/${p1.body.id}/variants`, { sku: 'BACK-1', optionValues: { Kind: 'A' } });
    // BACK-2: a library product with a category of its own.
    const own = await root.post('/v1/categories', { code: 'OWN-CAT', name: 'OwnCat' });
    assert.equal(own.status, 201, JSON.stringify(own.body));
    const p2 = await root.post('/v1/products', {
      code: 'BACKP2',
      name: 'Backfill two',
      categoryId: own.body.id,
      options: [{ name: 'Kind', values: ['A'] }],
    });
    await root.post(`/v1/products/${p2.body.id}/variants`, { sku: 'BACK-2', optionValues: { Kind: 'A' } });

    const remote = (externalId: string, sku: string, extra: Partial<RemoteProduct>): RemoteProduct => ({
      externalId,
      title: sku,
      descriptionHtml: '',
      vendor: '',
      productType: '',
      status: 'active',
      options: [{ name: 'Kind', values: ['A'] }],
      variants: [
        {
          externalId: `V-${sku}`,
          inventoryItemExternalId: `II-${sku}`,
          sku,
          title: 'A',
          optionValues: { Kind: 'A' },
          price: '5.00',
          compareAtPrice: null,
          barcode: null,
          weightGrams: null,
        },
      ],
      ...extra,
    });
    store.products.set(
      'P-BACK1',
      remote('P-BACK1', 'BACK-1', {
        categoryPath: ['Gear', 'Bags'],
        images: [{ externalId: 'IMG-B1', url: picUrl, alt: null, variantExternalIds: ['V-BACK-1'] }],
      }),
    );
    store.products.set('P-BACK2', remote('P-BACK2', 'BACK-2', { categoryPath: ['Other'] }));

    const j = await job('/sync/link', {});
    assert.ok(j.result.linked >= 2, JSON.stringify(j.result));

    const d1 = (await root.get(`/v1/products/${p1.body.id}`)).body;
    assert.equal(d1.category.name, 'Bags');
    const cats = (await root.get('/v1/categories')).body.data as Array<{ id: string; name: string; parentId: string | null }>;
    const gear = cats.find((c) => c.name === 'Gear')!;
    assert.equal(cats.find((c) => c.name === 'Bags')!.parentId, gear.id);
    assert.equal(d1.media.length, 1);
    assert.equal(d1.media[0].assetId, pic.id);
    const back1 = d1.variants.find((v: any) => v.sku === 'BACK-1');
    assert.equal(d1.media[0].variantId, back1.id);

    // A category the library already has is not the channel's to overwrite.
    const d2 = (await root.get(`/v1/products/${p2.body.id}`)).body;
    assert.equal(d2.category.name, 'OwnCat');

    // A second link run changes nothing.
    await job('/sync/link', {});
    const again = (await root.get(`/v1/products/${p1.body.id}`)).body;
    assert.equal(again.media.length, 1);
    assert.equal(again.category.name, 'Bags');
  });
});
