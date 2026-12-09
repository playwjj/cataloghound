import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import type { INestApplication } from '@nestjs/common';
import { Client, resetDatabase, startApp, testEnv, waitJob } from './helpers.js';
import { addressKey } from '../src/sync/shipping.js';
import { normaliseGiftParams } from '../src/orders/gifts.js';

testEnv();

let app: INestApplication;
let root: Client;
const ids: Record<string, string> = {};

async function importOrders(csv: string) {
  const f = new FormData();
  f.append('entity', 'orders');
  f.append('file', new Blob([csv]), 'orders.csv');
  const r = await root.req('POST', '/v1/imports', f);
  assert.equal(r.status, 201, JSON.stringify(r.body));
  const j = await waitJob(root, r.body.id, 30_000);
  assert.equal(j.status, 'succeeded', JSON.stringify(j));
  assert.equal(j.result.failed, 0, JSON.stringify(j.result.errors));
  return j;
}

async function level(sku: string, loc: string) {
  const r = await root.get(`/v1/inventory/skus/${sku}`);
  return r.body.locations.find((l: any) => l.location.id === ids[loc]) ?? { available: 0, committed: 0, onHand: 0 };
}

async function order(name: string) {
  const o = (await root.get(`/v1/orders?q=${name}`)).body.data.find((x: any) => x.name === name);
  return (await root.get(`/v1/orders/${o.id}`)).body;
}

before(async () => {
  await resetDatabase();
  let base: string;
  ({ app, base } = await startApp());
  root = new Client(base);
  await root.login('admin', 'Kestrel7413');
  ids.A = (await root.post('/v1/locations', { code: 'A', name: 'Main', priority: 10 })).body.id;
  ids.B = (await root.post('/v1/locations', { code: 'B', name: 'Overflow', priority: 5 })).body.id;
  for (const sku of ['MUG-1', 'CUP-1', 'GIFT-1']) {
    const p = await root.post('/v1/products', { code: sku.split('-')[0], name: sku });
    await root.post(`/v1/products/${p.body.id}/variants`, { sku });
  }
  await root.post('/v1/inventory/movements', {
    action: 'receive',
    lines: [
      { sku: 'MUG-1', locationId: ids.A, quantity: 1 },
      { sku: 'MUG-1', locationId: ids.B, quantity: 10 },
      { sku: 'CUP-1', locationId: ids.A, quantity: 10 },
      { sku: 'GIFT-1', locationId: ids.A, quantity: 5 },
    ],
  });
});

after(async () => {
  await app?.close();
});

describe('shipping (unit)', () => {
  it('merges on buyer and address, case and spacing aside', () => {
    const a = { name: 'Ann', address1: '1 Main St', city: 'X', zip: '1', countryCode: 'CN' };
    assert.equal(addressKey('c1', a), addressKey('c1', { ...a, address1: '1  main st' }));
    assert.notEqual(addressKey('c1', a), addressKey('c1', { ...a, zip: '2' }));
    assert.notEqual(addressKey('c1', a), addressKey('c2', a));
    assert.equal(typeof normaliseGiftParams('contains_sku', { skus: [] }), 'string');
    assert.deepEqual(normaliseGiftParams('order_total_over', { amount: '50', currency: 'usd' }), { amount: '50.00', currency: 'USD' });
  });
});

describe('shipping', () => {
  it('adds gifts by rule when an order arrives, reserving their stock', async () => {
    const g = await root.post('/v1/gift-rules', { name: 'Over 50', trigger: 'order_total_over', params: { amount: '50', currency: 'USD' }, giftSku: 'GIFT-1' });
    assert.equal(g.status, 201, JSON.stringify(g.body));
    assert.equal((await root.post('/v1/gift-rules', { trigger: 'contains_sku', params: { skus: ['X'] }, giftSku: 'NOPE' })).status, 422);
    await importOrders(
      [
        'order_number,currency,sku,quantity,price,email,ship_name,address1,city,country',
        'O1,USD,MUG-1,2,30.00,ann@example.com,Ann,1 Main St,Springfield,US',
        'O2,USD,CUP-1,1,10.00,ann@example.com,Ann,1 Main St,Springfield,US',
        'O3,USD,CUP-1,1,10.00,bob@example.com,Bob,9 Elm St,Shelbyville,US',
      ].join('\n'),
    );
    const o1 = await order('O1');
    assert.equal(o1.gifts.length, 1);
    assert.equal(o1.gifts[0].sku, 'GIFT-1');
    assert.equal(o1.gifts[0].committedQuantity, 1);
    assert.ok(o1.timeline.some((e: any) => e.kind === 'gift.added'));
    assert.equal((await order('O2')).gifts.length, 0);
    assert.equal((await level('GIFT-1', 'A')).committed, 1);
    ids.o1 = o1.id;
    ids.o1mug = o1.lineItems[0].id;
  });

  it('suggests the warehouse that can cover a line and moves the reservation there', async () => {
    const s = (await root.get(`/v1/shipping/suggestions?orderIds=${ids.o1}`)).body;
    const mug = s.find((x: any) => x.sku === 'MUG-1');
    assert.equal(mug.locationId, ids.A);
    assert.equal(mug.suggestedLocationId, ids.B);
    assert.equal(mug.options.find((o: any) => o.locationId === ids.A).canCover, false);
    assert.equal((await level('MUG-1', 'A')).committed, 2);
    const r = await root.post(`/v1/orders/${ids.o1}/lines/${ids.o1mug}/location`, { locationId: ids.B });
    assert.equal(r.status, 204, JSON.stringify(r.body));
    assert.equal((await level('MUG-1', 'A')).committed, 0);
    assert.equal((await level('MUG-1', 'B')).committed, 2);
    assert.equal((await order('O1')).lineItems[0].locationId, ids.B);
  });

  it('plans batches: one buyer merged per warehouse, an order split across warehouses', async () => {
    const r = await root.post('/v1/shipping/batches/plan', {});
    assert.equal(r.status, 201, JSON.stringify(r.body));
    const batches = r.body as any[];
    assert.equal(batches.length, 3);
    const annA = batches.find((b) => b.location.code === 'A' && b.orders.some((o: any) => o.name === 'O2'))!;
    assert.deepEqual(annA.orders.map((o: any) => o.name).sort(), ['O1', 'O2'], 'O1 gift + O2 merged');
    assert.deepEqual(annA.lines.map((l: any) => l.sku).sort(), ['CUP-1', 'GIFT-1']);
    const annB = batches.find((b) => b.location.code === 'B')!;
    assert.deepEqual(annB.lines.map((l: any) => [l.orderName, l.sku, l.quantity]), [['O1', 'MUG-1', 2]]);
    const bob = batches.find((b) => b.orders.some((o: any) => o.name === 'O3'))!;
    Object.assign(ids, { annA: annA.id, annB: annB.id, bob: bob.id });
    // Lines in open batches are not batched twice, nor moved.
    assert.equal((await root.post('/v1/shipping/batches/plan', {})).status, 422);
    assert.equal((await root.post(`/v1/orders/${ids.o1}/lines/${ids.o1mug}/location`, { locationId: ids.A })).status, 409);
  });

  it('ships a batch as fulfillments of each of its orders, gifts included', async () => {
    const r = await root.post(`/v1/shipping/batches/${ids.annA}/ship`, { trackingCompany: 'SF', trackingNumber: 'SF100' });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.status, 'shipped');
    const o2 = await order('O2');
    assert.equal(o2.fulfillmentStatus, 'fulfilled');
    assert.equal(o2.fulfillments[0].trackingNumber, 'SF100');
    const o1 = await order('O1');
    assert.equal(o1.fulfillmentStatus, 'unfulfilled', 'its mug ships from B');
    assert.equal(o1.gifts[0].shippedQuantity, 1);
    assert.equal((await level('GIFT-1', 'A')).onHand, 4);

    await root.post(`/v1/shipping/batches/${ids.annB}/ship`, { trackingNumber: 'SF200' });
    assert.equal((await order('O1')).fulfillmentStatus, 'fulfilled');
    const mugB = await level('MUG-1', 'B');
    assert.equal(mugB.onHand, 8);
    assert.equal(mugB.committed, 0);
    assert.equal((await root.post(`/v1/shipping/batches/${ids.annB}/ship`, {})).status, 422, 'not twice');
  });

  it('cancels a batch, freeing its lines for the next plan', async () => {
    const c = await root.del(`/v1/shipping/batches/${ids.bob}`);
    assert.equal(c.body.status, 'cancelled');
    const again = await root.post('/v1/shipping/batches/plan', {});
    assert.equal(again.body.length, 1);
    assert.deepEqual(again.body[0].orders.map((o: any) => o.name), ['O3']);
    const open = await root.get('/v1/shipping/batches?status=open');
    assert.equal(open.body.total, 1);
  });

  it('releases a gift when its order is cancelled', async () => {
    const j = await importOrders('order_number,currency,sku,quantity,price,email\nO9,USD,CUP-1,6,10.00,carl@example.com');
    assert.equal((await order('O9')).gifts[0].committedQuantity, 1);
    assert.equal((await level('GIFT-1', 'A')).committed, 1);
    const rb = await root.post(`/v1/imports/${j.id}/rollback`);
    await waitJob(root, rb.body.id, 30_000);
    assert.equal((await order('O9')).gifts[0].committedQuantity, 0);
    assert.equal((await level('GIFT-1', 'A')).committed, 0);
  });
});
