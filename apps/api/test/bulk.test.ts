import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import type { INestApplication } from '@nestjs/common';
import { Client, resetDatabase, startApp, testEnv, waitJob } from './helpers.js';
import { AdapterRegistry } from '../src/channels/adapters.js';
import { FAKE_SECRET as SECRET, fakeAdapter } from './fake-channel.js';
import { SyncDispatcher } from '../src/sync/dispatcher.js';
import { adjustAmount } from '../src/bulk/bulk.service.js';
import { failureReason } from '../src/sync/sync-health.js';

testEnv();

let app: INestApplication;
let base: string;
let root: Client;
const ids: Record<string, string> = {};
const p: Record<string, string> = {};

async function product(code: string, price = '10.00', extra: { noBarcode?: boolean } = {}) {
  const res = await root.post('/v1/products', { code, name: `${code} tee`, description: '<p>Soft cotton</p>' });
  assert.equal(res.status, 201, JSON.stringify(res.body));
  const v = await root.post(`/v1/products/${res.body.id}/variants`, { sku: `${code}-1`, barcode: extra.noBarcode ? undefined : `400${code.replace(/\D/g, '')}1` });
  assert.equal(v.status, 201, JSON.stringify(v.body));
  await root.put(`/v1/variants/${v.body.id}/prices`, { prices: [{ currency: 'USD', amount: price }] });
  return res.body.id as string;
}

const detail = async (id: string) => (await root.get(`/v1/products/${id}`)).body;
const priceOf = async (id: string) => (await detail(id)).variants[0].prices.find((x: any) => x.currency === 'USD')?.amount;
const qs = (path: string, params: Record<string, unknown>) => `${path}?${new URLSearchParams(Object.entries(params).map(([k, v]): [string, string] => [k, String(v)]))}`;
const level = async (sku: string) => (await root.get(`/v1/inventory/skus/${sku}`)).body;

async function preview(operation: Record<string, unknown>, productIds: string[] = []) {
  const res = await root.post('/v1/bulk/preview', { operation, productIds });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  return res.body;
}

async function apply(operation: Record<string, unknown>, productIds: string[] = [], expected?: Record<string, string>) {
  const res = await root.post('/v1/bulk/apply', { operation, productIds, expected });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  return res.body;
}

before(async () => {
  await resetDatabase();
  ({ app, base } = await startApp());
  app.get(AdapterRegistry).register(fakeAdapter);
  app.get(SyncDispatcher).onApplicationShutdown();
  root = new Client(base);
  await root.login('admin', 'Kestrel7413');
  ids.loc = (await root.post('/v1/locations', { code: 'WH1', name: 'Warehouse 1', priority: 10 })).body.id;
  p.a = await product('B-1', '10.00');
  p.b = await product('B-2', '24.50');
  p.c = await product('B-3', '5.00', { noBarcode: true });
});

after(async () => {
  await app?.close();
});

describe('tags and list filters', () => {
  it('keeps tags as library metadata: no unpublished changes, filterable', async () => {
    const cur = await detail(p.a);
    const pub = await root.post(`/v1/products/${p.a}/publish`, { lockVersion: cur.lockVersion });
    assert.equal(pub.status, 201);
    const res = await root.patch(`/v1/products/${p.a}`, { lockVersion: pub.body.lockVersion, tags: ['Summer', ' summer ', 'sale'] });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.deepEqual(res.body.tags, ['sale', 'Summer']);
    assert.equal(res.body.hasUnpublishedChanges, false, 'tags alone do not make a new draft');
    const list = (await root.get(qs('/v1/products', { tag: 'sale' }))).body;
    assert.deepEqual(list.data.map((r: any) => r.code), ['B-1']);
    assert.deepEqual(list.data[0].tags, ['sale', 'Summer']);
    assert.deepEqual((await root.get('/v1/products/tags')).body, [
      { tag: 'sale', count: 1 },
      { tag: 'Summer', count: 1 },
    ]);
    assert.equal((await root.patch(`/v1/products/${p.a}`, { lockVersion: res.body.lockVersion, tags: ['x'.repeat(65)] })).status, 422);
  });

  it('finds a product by its exact SKU (command palette search)', async () => {
    const res = await root.post('/v1/products', { code: 'PAL9', name: 'Palette tee' });
    const id = res.body.id as string;
    const v = await root.post(`/v1/products/${id}/variants`, { sku: 'ABC-12345-XL', barcode: '4006381333931' });
    assert.equal(v.status, 201, JSON.stringify(v.body));
    // Also as typed by a Chinese input method: full-width letters / hyphen, an en dash, a zero-width space.
    for (const term of ['ABC-12345-XL', 'abc-12345-xl', 'ABC-12345', '12345', 'ＡＢＣ－12345－ＸＬ', 'ABC\u201312345', 'ABC-12345\u200B-XL']) {
      const r = await root.get(qs('/v1/products', { q: term, pageSize: 6 }));
      assert.equal(r.status, 200, JSON.stringify(r.body));
      assert.ok(r.body.data.some((p: any) => p.id === id), `${term}: ${JSON.stringify(r.body.data.map((p: any) => p.code))}`);
    }
  });

  it('finds products with a SKU without barcode', async () => {
    const list = (await root.get(qs('/v1/products', { missingBarcode: true }))).body;
    assert.deepEqual(list.data.map((r: any) => r.code), ['B-3']);
  });
});

describe('bulk price changes', () => {
  it('rounds prices', () => {
    assert.equal(adjustAmount('10.00', { mode: 'percent', value: 10 }), '11.00');
    assert.equal(adjustAmount('10.00', { mode: 'percent', value: 10, rounding: '99' }), '10.99');
    assert.equal(adjustAmount('24.50', { mode: 'amount', value: -0.5, rounding: '00' }), '24.00');
    assert.equal(adjustAmount('12.20', { mode: 'set', value: 12.2, rounding: '95' }), '11.95');
    assert.equal(adjustAmount(null, { mode: 'percent', value: 5 }), null);
  });

  it('previews old and new prices, applies them as a batch and undoes it', async () => {
    const op = { type: 'price', currency: 'USD', mode: 'percent', value: 10, rounding: '99' };
    const pv = await preview(op, [p.a, p.b]);
    assert.equal(pv.summary.changes, 2);
    const a = pv.items.find((i: any) => i.productId === p.a);
    assert.deepEqual(a.before, { amount: '10.00', compareAt: null });
    assert.equal(a.after.amount, '10.99');
    assert.equal(await priceOf(p.a), '10.00', 'preview writes nothing');

    const expected = Object.fromEntries(pv.items.map((i: any) => [i.key, i.fingerprint]));
    const batch = await apply(op, [p.a, p.b], expected);
    assert.equal(batch.status, 'done');
    assert.equal(batch.succeeded, 2);
    assert.equal(batch.undoable, true);
    assert.equal(await priceOf(p.a), '10.99');
    assert.equal(await priceOf(p.b), '26.99');

    // Someone changes one price by hand: undo leaves that one alone.
    const vb = (await detail(p.b)).variants[0];
    await root.put(`/v1/variants/${vb.id}/prices`, { prices: [{ currency: 'USD', amount: '30.00' }] });
    const undo = await root.post(`/v1/bulk/batches/${batch.id}/undo`);
    assert.equal(undo.status, 200, JSON.stringify(undo.body));
    assert.deepEqual(undo.body.undoResult, { undone: 1, kept: 1, failed: 0 });
    assert.equal(await priceOf(p.a), '10.00');
    assert.equal(await priceOf(p.b), '30.00');
    assert.equal(undo.body.status, 'partly_undone');
    assert.equal((await root.post(`/v1/bulk/batches/${batch.id}/undo`)).status, 422, 'only once');
  });

  it('refuses items that changed since the preview and errors such as a compare-at below the price', async () => {
    const op = { type: 'price', currency: 'USD', mode: 'amount', value: -1 };
    const pv = await preview(op, [p.a]);
    const expected = Object.fromEntries(pv.items.map((i: any) => [i.key, i.fingerprint]));
    const va = (await detail(p.a)).variants[0];
    await root.put(`/v1/variants/${va.id}/prices`, { prices: [{ currency: 'USD', amount: '12.00', compareAtAmount: '12.50' }] });
    const batch = await apply(op, [p.a], expected);
    assert.equal(batch.status, 'failed');
    assert.match(batch.items[0].message, /Changed since the preview/);
    assert.equal(await priceOf(p.a), '12.00');

    const up = await preview({ type: 'price', currency: 'USD', mode: 'amount', value: 1 }, [p.a]);
    assert.equal(up.items[0].status, 'error');
    assert.match(up.items[0].message, /compare-at price 12.50 would not be above/);
    const none = await preview({ type: 'price', currency: 'EUR', mode: 'percent', value: 5 }, [p.a]);
    assert.equal(none.items[0].status, 'same');
    assert.match(none.items[0].message, /No EUR price/);
  });
});

describe('grid edit', () => {
  it('edits names, tags and prices together; a product changed meanwhile is refused', async () => {
    const a = await detail(p.a);
    const c = await detail(p.c);
    const rows = [
      { productId: p.a, name: 'Organic tee', tags: ['sale'], prices: [{ variantId: a.variants[0].id, amount: '11.5' }] },
      { productId: p.c, brand: 'Hound' },
    ];
    const pv = await preview({ type: 'edit', rows });
    assert.deepEqual(
      pv.items.map((i: any) => [i.kind, i.status]),
      [
        ['product', 'change'],
        ['price', 'change'],
        ['product', 'change'],
      ],
    );
    assert.deepEqual(pv.items[0].before, { name: 'B-1 tee', tags: ['sale', 'Summer'] });
    // Someone saves B-3 meanwhile: its lock version moves on.
    await root.patch(`/v1/products/${p.c}`, { lockVersion: c.lockVersion, name: 'B-3 renamed' });
    const expected = Object.fromEntries(pv.items.map((i: any) => [i.key, i.fingerprint]));
    const batch = await apply({ type: 'edit', rows }, [], expected);
    assert.equal(batch.status, 'partial');
    const failed = batch.items.find((i: any) => i.status === 'failed');
    assert.equal(failed.productId, p.c);
    assert.match(failed.message, /Changed (since the preview|by someone else)/);
    const after = await detail(p.a);
    assert.equal(after.name, 'Organic tee');
    assert.deepEqual(after.tags, ['sale']);
    assert.equal(after.variants[0].prices[0].amount, '11.50');

    // Retry the failed one: a new batch, now with the current lock version.
    const retry = await root.post(`/v1/bulk/batches/${batch.id}/retry`);
    assert.equal(retry.status, 200, JSON.stringify(retry.body));
    assert.equal(retry.body.retryOf, batch.id);
    assert.equal(retry.body.succeeded, 1);
    assert.equal((await detail(p.c)).brand, 'Hound');

    const undo = await root.post(`/v1/bulk/batches/${batch.id}/undo`);
    assert.deepEqual(undo.body.undoResult, { undone: 2, kept: 0, failed: 0 });
    const back = await detail(p.a);
    assert.equal(back.name, 'B-1 tee');
    assert.deepEqual(back.tags, ['sale', 'Summer']);
    assert.equal(back.variants[0].prices[0].amount, '12.00');
  });
});

describe('bulk stock, fields, status, collections and push', () => {
  it('adjusts stock through the ledger with a reason and undoes it with a correction', async () => {
    assert.equal((await root.post('/v1/bulk/preview', { operation: { type: 'stock', locationId: ids.loc, mode: 'add', quantity: 5 }, productIds: [p.a] })).status, 422, 'reason required');
    const batch = await apply({ type: 'stock', locationId: ids.loc, mode: 'add', quantity: 5, reason: 'received' }, [p.a, p.b]);
    assert.equal(batch.succeeded, 2);
    const lv = await level('B-1-1');
    assert.equal(lv.locations.find((l: any) => l.location.id === ids.loc).onHand, 5);
    const over = await preview({ type: 'stock', locationId: ids.loc, mode: 'subtract', quantity: 9, reason: 'damaged' }, [p.a]);
    assert.equal(over.items[0].status, 'error');
    const set = await preview({ type: 'stock', locationId: ids.loc, mode: 'set', quantity: 2, reason: 'cycle_count' }, [p.a]);
    assert.equal(set.items[0].after.delta, -3);
    await root.post(`/v1/bulk/batches/${batch.id}/undo`);
    assert.equal((await level('B-1-1')).locations.find((l: any) => l.location.id === ids.loc).onHand, 0);
    const moves = (await root.get(qs('/v1/inventory/movements', { sku: 'B-1-1' }))).body.data;
    assert.ok(moves.some((m: any) => m.reason === 'correction' && /Undo of bulk change/.test(m.note ?? '')), JSON.stringify(moves));
  });

  it('changes fields with find and replace and tags, archives with undo, refuses to undo a publish', async () => {
    const pv = await preview({ type: 'fields', addTags: ['new'], replace: { field: 'name', find: 'TEE', replace: 'Shirt' } }, [p.a, p.b]);
    assert.equal(pv.items.find((i: any) => i.productId === p.b).after.name, 'B-2 Shirt');
    const batch = await apply({ type: 'fields', addTags: ['new'], replace: { field: 'name', find: 'TEE', replace: 'Shirt' } }, [p.a, p.b]);
    assert.equal(batch.succeeded, 2);
    assert.deepEqual((await detail(p.b)).tags, ['new']);
    await root.post(`/v1/bulk/batches/${batch.id}/undo`);
    assert.equal((await detail(p.b)).name, 'B-2 tee');
    assert.deepEqual((await detail(p.b)).tags, []);

    const arch = await apply({ type: 'status', action: 'archive' }, [p.b]);
    assert.equal((await detail(p.b)).status, 'archived');
    await root.post(`/v1/bulk/batches/${arch.id}/undo`);
    assert.notEqual((await detail(p.b)).status, 'archived');

    const pub = await apply({ type: 'status', action: 'publish' }, [p.b, p.c]);
    assert.equal(pub.succeeded, 2);
    const undo = await root.post(`/v1/bulk/batches/${pub.id}/undo`);
    assert.deepEqual(undo.body.undoResult, { undone: 0, kept: 2, failed: 0 });
  });

  it('adds products to a manual collection and pushes them to a store', async () => {
    const col = await root.post('/v1/collections', { code: 'SUMMER', title: 'Summer', membershipMode: 'manual' });
    assert.equal(col.status, 201, JSON.stringify(col.body));
    const batch = await apply({ type: 'collection', collectionId: col.body.id, action: 'add' }, [p.b, p.c]);
    assert.equal(batch.succeeded, 2);
    assert.equal((await root.get(`/v1/collections/${col.body.id}`)).body.memberCount, 2);
    await root.post(`/v1/bulk/batches/${batch.id}/undo`);
    assert.equal((await root.get(`/v1/collections/${col.body.id}`)).body.memberCount, 0);

    const conn = await root.post('/v1/channels/connections', { platform: 'fakeshop', name: 'Fake store', settings: { url: 'https://fake.example' }, credentials: { token: SECRET } });
    ids.conn = conn.body.id;
    await root.put(`/v1/channels/connections/${ids.conn}/sync-settings`, { currency: 'USD' });
    const push = await apply({ type: 'push', connectionId: ids.conn }, [p.b, p.c, p.a]);
    assert.equal(push.undoable, false);
    const jobId = push.items.find((i: any) => i.status === 'ok').after.jobId;
    assert.ok(jobId);
    const unpublished = push.items.find((i: any) => i.productId === p.a);
    assert.equal(unpublished.status, 'ok', 'B-1 was published in the tags test');
    const j = await waitJob(root, jobId, 30_000);
    assert.equal(j.status, 'succeeded', JSON.stringify(j));
    const list = (await root.get(qs('/v1/bulk/batches', { operation: 'push' }))).body;
    assert.equal(list.total, 1);
  });
});

describe('saved views', () => {
  it('keeps named filters per user with one default per list', async () => {
    const a = await root.post('/v1/views', { list: 'products', name: 'No barcode', query: { missingBarcode: true, page: 3 }, isDefault: true });
    assert.equal(a.status, 201, JSON.stringify(a.body));
    assert.deepEqual(a.body.query, { missingBarcode: true });
    const b = await root.post('/v1/views', { list: 'products', name: 'Sale', query: { tag: 'sale' }, columns: { hidden: ['brand'] }, isDefault: true });
    assert.equal((await root.post('/v1/views', { list: 'products', name: 'Sale', query: {} })).status, 409);
    assert.equal((await root.post('/v1/views', { list: 'products', name: 'Bad', query: { q: { $gt: 1 } } })).status, 422);
    const views = (await root.get(qs('/v1/views', { list: 'products' }))).body;
    assert.deepEqual(
      views.map((v: any) => [v.name, v.isDefault]),
      [
        ['No barcode', false],
        ['Sale', true],
      ],
    );
    const upd = await root.patch(`/v1/views/${b.body.id}`, { name: 'On sale' });
    assert.equal(upd.body.name, 'On sale');
    const del = await root.del(`/v1/views/${a.body.id}`);
    assert.equal(del.status, 200);
    assert.equal(del.body.name, 'No barcode');
    assert.equal((await root.get(qs('/v1/views', { list: 'products' }))).body.length, 1);
  });
});

describe('reorder points', () => {
  it('lists SKUs to reorder, filters products by it and drafts purchase orders per supplier', async () => {
    await root.post('/v1/inventory/movements', { action: 'receive', lines: [{ sku: 'B-2-1', locationId: ids.loc, quantity: 3 }, { sku: 'B-3-1', locationId: ids.loc, quantity: 20 }] });
    const sup = (await root.post('/v1/suppliers', { code: 'ACME', name: 'Acme', currency: 'USD' })).body;
    const set = await root.put('/v1/reorder-points', {
      items: [
        { sku: 'B-2-1', locationId: ids.loc, minQuantity: 5, supplierId: sup.id },
        { sku: 'B-3-1', locationId: ids.loc, minQuantity: 5, reorderQuantity: 12 },
      ],
    });
    assert.equal(set.status, 200, JSON.stringify(set.body));
    assert.equal((await root.put('/v1/reorder-points', { items: [{ sku: 'NOPE', locationId: ids.loc, minQuantity: 1 }] })).status, 422);

    const alerts = (await root.get(qs('/v1/reorder-points', { below: true }))).body;
    assert.equal(alerts.total, 1);
    const row = alerts.data[0];
    assert.equal(row.sku, 'B-2-1');
    assert.equal(row.projected, 3);
    assert.equal(row.suggestedQuantity, 7, 'twice the point minus what is there');
    assert.equal(row.supplierName, 'Acme');
    assert.deepEqual((await root.get(qs('/v1/products', { belowReorderPoint: true }))).body.data.map((r: any) => r.code), ['B-2']);
    const todo = (await root.get('/v1/inbox')).body.todo;
    assert.equal(todo.find((t: any) => t.key === 'reorder')?.count, 1);

    const draft = await root.post('/v1/reorder/purchase-orders', { items: [{ sku: 'B-2-1', locationId: ids.loc, quantity: 7, supplierId: sup.id }] });
    assert.equal(draft.status, 200, JSON.stringify(draft.body));
    const po = (await root.get(`/v1/purchase-orders/${draft.body.purchaseOrders[0].id}`)).body;
    assert.equal(po.status, 'draft', 'only drafted; a person places it');
    assert.equal(po.lines[0].quantity, 7);
    // Placing it makes the stock incoming: no longer to reorder.
    await root.post(`/v1/purchase-orders/${po.id}/order`, { lockVersion: po.lockVersion });
    assert.equal((await root.get(qs('/v1/reorder-points', { below: true }))).body.total, 0);

    const remove = await root.put('/v1/reorder-points', { items: [{ sku: 'B-3-1', locationId: ids.loc, minQuantity: null }] });
    assert.deepEqual(remove.body, { set: 0, removed: 1 });
  });
});

describe('sync health', () => {
  it('groups failure reasons and summarises each connection', async () => {
    assert.equal(failureReason('Product 01HV0000000000000000000000 failed: HTTP 502 after 3 tries'), 'Product … failed: HTTP # after # tries');
    const h = (await root.get('/v1/sync/health')).body;
    const c = h.connections.find((x: any) => x.connectionId === ids.conn);
    assert.equal(h.days, 7);
    assert.equal(c.jobs.succeeded >= 1, true);
    assert.equal(c.jobs.successRate, 100);
    assert.equal(c.state, 'healthy');
    assert.ok(c.capabilities.includes('product.push'));
    assert.equal(c.openConflicts, 0);
  });
});
