import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import type { INestApplication } from '@nestjs/common';
import { Client, resetDatabase, startApp, testEnv, waitJob } from './helpers.js';
import { AdapterRegistry } from '../src/channels/adapters.js';
import type { ChannelOrder } from '../src/channels/model.js';
import { FAKE_SECRET, fakeAdapter, store } from './fake-channel.js';
import { SyncDispatcher } from '../src/sync/dispatcher.js';
import { normaliseParams } from '../src/orders/review.js';

testEnv();

let app: INestApplication;
let root: Client;
let base: string;
const ids: Record<string, string> = {};
let seq = 0;

const ADDRESS = { name: 'Ann Buyer', address1: '1 Main St', city: 'Springfield', zip: '12345', countryCodeV2: 'US', phone: '555' };

function order(lines: Array<{ sku: string; qty: number }>, extra: Partial<ChannelOrder> = {}): ChannelOrder {
  seq++;
  const now = new Date(Date.now() + seq * 1000).toISOString();
  return {
    externalId: `R-${seq}`,
    name: `#R${seq}`,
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
    email: 'ann@example.com',
    customerName: 'Ann Buyer',
    shippingAddress: ADDRESS,
    customer: { externalId: 'CUST-1', email: 'ann@example.com', phone: null, firstName: 'Ann', lastName: 'Buyer', tags: [], acceptsMarketing: null },
    lines: lines.map((l, i) => ({
      externalId: `R-${seq}-L${i}`,
      sku: l.sku,
      variantExternalId: null,
      title: l.sku,
      quantity: l.qty,
      currentQuantity: l.qty,
      fulfilledQuantity: 0,
      price: '10.00',
      totalDiscount: '0',
    })),
    ...extra,
  };
}

async function pull(...orders: ChannelOrder[]) {
  store.orders.push(...orders);
  const res = await root.post(`/v1/channels/connections/${ids.conn}/sync/orders`);
  assert.equal(res.status, 201, JSON.stringify(res.body));
  const j = await waitJob(root, res.body.id, 30_000);
  assert.equal(j.status, 'succeeded', JSON.stringify(j));
  const out: any[] = [];
  for (const o of orders) {
    const list = await root.get(`/v1/orders?q=${encodeURIComponent(o.name)}`);
    out.push(await root.get(`/v1/orders/${list.body.data[0].id}`).then((r) => r.body));
  }
  return out;
}

async function rule(type: string, params: unknown, name?: string) {
  const r = await root.post('/v1/order-review/rules', { type, params, name });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  return r.body;
}

before(async () => {
  await resetDatabase();
  ({ app, base } = await startApp());
  app.get(AdapterRegistry).register(fakeAdapter);
  app.get(SyncDispatcher).onApplicationShutdown();
  root = new Client(base);
  await root.login('admin', 'Kestrel7413');
  ids.loc = (await root.post('/v1/locations', { code: 'SZ', name: 'Shenzhen', priority: 10 })).body.id;
  const p = await root.post('/v1/products', { code: 'MUG', name: 'Mug' });
  const v = await root.post(`/v1/products/${p.body.id}/variants`, { sku: 'MUG-1' });
  ids.mugItem = (await root.get(`/v1/inventory/skus/MUG-1`)).body.inventoryItemId ?? '';
  await root.post('/v1/inventory/movements', { action: 'receive', reason: 'received', lines: [{ sku: 'MUG-1', locationId: ids.loc, quantity: 10 }] });
  void v;
  const conn = await root.post('/v1/channels/connections', {
    platform: 'fakeshop',
    name: 'Fake store',
    settings: { url: 'https://fake.example' },
    credentials: { token: FAKE_SECRET },
  });
  ids.conn = conn.body.id;
  await root.put(`/v1/channels/connections/${ids.conn}/sync-settings`, { currency: 'USD', locationMap: { [ids.loc!]: 'L1' }, pullOrders: true });
});

after(async () => {
  await app?.close();
});

describe('order review: rules (unit)', () => {
  it('validates and completes parameters per type', () => {
    assert.deepEqual(normaliseParams('amount_over', { amount: '500', currency: 'usd' }), { amount: '500', currency: 'USD' });
    assert.equal(typeof normaliseParams('amount_over', { amount: 'x', currency: 'USD' }), 'string');
    assert.deepEqual(normaliseParams('stock_problem', {}), { unmatchedLines: true, stockErrors: true, oversold: true });
    assert.equal(typeof normaliseParams('always_review', {}), 'string');
    assert.equal(typeof normaliseParams('risk_words', { words: ['x'], fields: ['phone'] }), 'string');
    assert.equal(typeof normaliseParams('nope', {}), 'string');
  });
});

describe('order review', () => {
  it('approves automatically when no rule is enabled, and ships as before', async () => {
    const [o] = await pull(order([{ sku: 'MUG-1', qty: 1 }]));
    assert.equal(o.reviewStatus, 'auto_approved');
    assert.equal(o.canFulfill, true);
    assert.match(o.timeline[0].message, /Approved automatically/);
    const f = await root.post(`/v1/orders/${o.id}/fulfillments`, {});
    assert.equal(f.status, 201, JSON.stringify(f.body));
  });

  it('rejects invalid rules', async () => {
    const r = await root.post('/v1/order-review/rules', { type: 'amount_over', params: { amount: 'lots' } });
    assert.equal(r.status, 422);
    assert.equal((await root.post('/v1/order-review/rules', { type: 'magic' })).status, 422);
  });

  it('holds orders that hit rules, with reasons, and blocks shipping until approved', async () => {
    await rule('amount_over', { amount: '100', currency: 'USD' }, 'Big orders');
    await rule('risk_words', { words: ['test order', 'fraud'], fields: ['note', 'name'] }, 'Risk words');
    await rule('incomplete_address', { require: ['address1', 'city', 'country'] }, 'Address');
    await rule('stock_problem', {}, 'Stock');
    await rule('duplicate_order', { withinHours: 24 }, 'Duplicates');
    await rule('always_review', { customerTags: ['VIP'] }, 'VIPs');

    const [big, risky, noCity, unknown, clean, shipped] = await pull(
      order([{ sku: 'MUG-1', qty: 1 }], { totalPrice: '150.00', customer: null, email: 'big@example.com' }),
      order([{ sku: 'MUG-1', qty: 1 }], { note: 'This is a TEST ORDER please ignore', customer: null, email: 'n@example.com' }),
      order([{ sku: 'MUG-1', qty: 1 }], { shippingAddress: { ...ADDRESS, city: null }, customer: null, email: 'c@example.com' }),
      order([{ sku: 'NOPE-9', qty: 1 }], { customer: null, email: 'u@example.com' }),
      order([{ sku: 'MUG-1', qty: 2 }], { customer: null, email: 'clean@example.com' }),
      order([{ sku: 'MUG-1', qty: 1 }], { fulfillmentStatus: 'fulfilled', customer: null, email: 's@example.com' }),
    );
    assert.equal(big.reviewStatus, 'held');
    assert.match(big.reviewReasons[0].message, /Big orders: Order total 150\.00 USD is above 100\.00/);
    assert.equal(risky.reviewStatus, 'held');
    assert.match(risky.reviewReasons[0].message, /Risk word "test order" in note/);
    assert.equal(risky.note, 'This is a TEST ORDER please ignore');
    assert.equal(noCity.reviewStatus, 'held');
    assert.match(noCity.reviewReasons[0].message, /missing city/);
    assert.equal(unknown.reviewStatus, 'held');
    assert.equal(unknown.reviewReasons[0].type, 'stock_problem');
    assert.equal(clean.reviewStatus, 'auto_approved');
    assert.equal(shipped.reviewStatus, 'not_required');
    ids.big = big.id;
    ids.risky = risky.id;

    // Stock is still committed for held orders (review only gates shipping).
    const lvl = (await root.get('/v1/inventory/skus/MUG-1')).body.locations[0];
    assert.ok(lvl.committed >= 4, JSON.stringify(lvl));

    assert.equal(big.canFulfill, false);
    const blocked = await root.post(`/v1/orders/${big.id}/fulfillments`, {});
    assert.equal(blocked.status, 422);
    assert.match(blocked.body.error.message, /waiting for review/);
  });

  it('flags duplicates and always-reviewed customers', async () => {
    const [first] = await pull(order([{ sku: 'MUG-1', qty: 1 }]));
    // first order of CUST-1 with these items within 24h of an earlier identical order from the opening test
    assert.equal(first.reviewStatus, 'held');
    assert.match(first.reviewReasons.map((r: any) => r.message).join(' '), /Same buyer ordered the same items/);

    const cust = (await root.get('/v1/customers?q=ann@example.com')).body.data[0];
    await root.patch(`/v1/customers/${cust.id}`, { tags: ['vip'] });
    const [vip] = await pull(order([{ sku: 'MUG-1', qty: 3 }]));
    assert.ok(vip.reviewReasons.some((r: any) => /tagged "VIP" is always reviewed/.test(r.message)), JSON.stringify(vip.reviewReasons));
  });

  it('groups the queue by reason and approves or rejects in batches', async () => {
    const summary = (await root.get('/v1/order-review/summary')).body;
    assert.ok(summary.held >= 6, JSON.stringify(summary));
    assert.equal(summary.byType.amount_over, 1);
    const byAmount = await root.get('/v1/order-review/queue?type=amount_over');
    assert.equal(byAmount.body.total, 1);
    assert.equal(byAmount.body.data[0].id, ids.big);

    assert.equal((await root.post('/v1/order-review/reject', { orderIds: [ids.risky] })).status, 422, 'reason required');
    const rej = await root.post('/v1/order-review/reject', { orderIds: [ids.risky], note: 'Test order from staff' });
    assert.equal(rej.status, 200, JSON.stringify(rej.body));
    assert.equal((await root.post(`/v1/orders/${ids.risky}/fulfillments`, {})).body.error.message, 'The order was rejected in review; approve it before shipping');
    const risky = (await root.get(`/v1/orders/${ids.risky}`)).body;
    assert.equal(risky.reviewStatus, 'rejected');
    assert.match(risky.timeline.at(-1).message, /Rejected: Test order from staff/);
    assert.equal(risky.timeline.at(-1).actor, 'admin');

    const ok = await root.post('/v1/order-review/approve', { orderIds: [ids.big] });
    assert.equal(ok.body.updated, 1);
    const big = (await root.get(`/v1/orders/${ids.big}`)).body;
    assert.equal(big.reviewStatus, 'approved');
    assert.equal(big.canFulfill, true);
    assert.equal((await root.post(`/v1/orders/${ids.big}/fulfillments`, {})).status, 201);
    // Approving an already approved order is refused; a rejected one can still be approved.
    assert.equal((await root.post('/v1/order-review/approve', { orderIds: [ids.big] })).status, 422);
    assert.equal((await root.post('/v1/order-review/approve', { orderIds: [ids.risky], note: 'Customer confirmed' })).status, 200);

    const filtered = await root.get('/v1/orders?reviewStatus=approved');
    assert.ok(filtered.body.data.some((o: any) => o.id === ids.big));
  });

  it('manages rules and grants orders.review to the sync operator', async () => {
    const rules = (await root.get('/v1/order-review/rules')).body;
    assert.equal(rules.length, 6);
    const off = await root.patch(`/v1/order-review/rules/${rules[0].id}`, { enabled: false });
    assert.equal(off.body.enabled, false);
    assert.equal((await root.del(`/v1/order-review/rules/${rules[0].id}`)).status, 204);
    const roles = (await root.get('/v1/roles')).body as Array<{ code: string; permissions: string[] }>;
    assert.ok(roles.find((r) => r.code === 'sync_operator')!.permissions.includes('orders.review'));
  });
});
