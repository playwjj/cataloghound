import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { after, before, describe, it } from 'node:test';
import type { INestApplication } from '@nestjs/common';
import { Client, resetDatabase, startApp, testEnv, waitJob } from './helpers.js';
import { AdapterRegistry } from '../src/channels/adapters.js';
import type { ChannelOrder } from '../src/channels/model.js';
import { FAKE_SECRET as SECRET, fakeAdapter, store } from './fake-channel.js';
import { productSetInput, toChannelOrder, verifyShopifyWebhook } from '../src/channels/shopify.js';
import { toWooOrder, verifyWooWebhook, wooPrices } from '../src/channels/woocommerce.js';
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

    // Pushing again updates the same product.
    const again = await job('/sync/products', { productIds: [ids.tee] });
    assert.equal(again.result.updated, 1);
    assert.equal(store.products.size, 1);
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
    const p = await root.post('/v1/products', { code: 'MUG', name: 'Mug' });
    ids.mug = p.body.id;
    const v = await root.post(`/v1/products/${ids.mug}/variants`, { sku: 'MUG-1' });
    await root.put(`/v1/variants/${v.body.id}/prices`, { prices: [{ currency: 'USD', amount: '6.00' }] });
    await publish(ids.mug!);
    const j = await job('/sync/products', { productIds: [ids.mug] });
    assert.equal(j.result.linked, 1);
    assert.equal(store.products.size, 2);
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
});
