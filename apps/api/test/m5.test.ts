import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import { after, before, describe, it } from 'node:test';
import type { INestApplication } from '@nestjs/common';
import { Client, resetDatabase, startApp, testEnv, waitJob } from './helpers.js';
import { AdapterRegistry } from '../src/channels/adapters.js';
import type { ChannelOrder } from '../src/channels/model.js';
import { planShopifyFulfillment, toChannelOrder } from '../src/channels/shopify.js';
import { toWooOrder } from '../src/channels/woocommerce.js';
import { DATABASE } from '../src/db/database.js';
import { CustomersService, normalizePhone } from '../src/orders/customers.service.js';
import { SyncDispatcher } from '../src/sync/dispatcher.js';
import { WebhooksService } from '../src/webhooks/webhooks.service.js';
import { FAKE_SECRET, fakeAdapter, store } from './fake-channel.js';

testEnv();

let app: INestApplication;
let base: string;
let root: Client;
const ids: Record<string, string> = {};
let seq = 0;

// ------------------------------------------------------- webhook receiver

interface Received {
  headers: IncomingMessage['headers'];
  body: string;
}
const received: Received[] = [];
let respondWith = 200;
let receiver: Server;
let receiverUrl = '';

function order(lines: Array<{ sku: string; qty: number }>, extra: Partial<ChannelOrder> = {}): ChannelOrder {
  seq++;
  const now = new Date(Date.now() + seq * 1000).toISOString();
  return {
    externalId: `M5-O-${seq}`,
    name: `#20${seq}`,
    placedAt: now,
    updatedAt: now,
    currency: 'USD',
    financialStatus: 'paid',
    fulfillmentStatus: 'unfulfilled',
    cancelledAt: null,
    reservesStock: true,
    subtotalPrice: '10.00',
    totalDiscounts: '0',
    totalTax: '0',
    totalPrice: '10.00',
    email: null,
    customerName: null,
    shippingAddress: null,
    customer: null,
    fulfillments: [],
    lines: lines.map((l, i) => ({
      externalId: `M5-O-${seq}-L${i}`,
      sku: l.sku,
      variantExternalId: null,
      title: l.sku,
      quantity: l.qty,
      currentQuantity: l.qty,
      fulfilledQuantity: 0,
      price: '5.00',
      totalDiscount: '0',
    })),
    ...extra,
  };
}

const buyer = (over: Partial<NonNullable<ChannelOrder['customer']>> = {}) => ({
  externalId: null,
  email: null,
  phone: null,
  firstName: null,
  lastName: null,
  tags: [],
  acceptsMarketing: null,
  ...over,
});

async function pullOrders() {
  const res = await root.post(`/v1/channels/connections/${ids.conn}/sync/orders`);
  assert.equal(res.status, 201, JSON.stringify(res.body));
  const j = await waitJob(root, res.body.id, 30_000);
  assert.equal(j.status, 'succeeded', JSON.stringify(j));
}

async function level(sku: string) {
  const r = await root.get(`/v1/inventory/skus/${sku}`);
  return r.body.totals;
}

function verify(r: Received, secret: string) {
  const sig = String(r.headers['x-cataloghound-signature']);
  const m = /^t=(\d+),v1=([0-9a-f]{64})$/.exec(sig);
  assert.ok(m, sig);
  const expected = createHmac('sha256', secret).update(`${m![1]}.${r.body}`).digest('hex');
  return expected === m![2];
}

before(async () => {
  receiver = createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      received.push({ headers: req.headers, body });
      res.statusCode = respondWith;
      res.end(respondWith === 200 ? 'ok' : 'nope');
    });
  });
  await new Promise<void>((r) => receiver.listen(0, '127.0.0.1', r));
  receiverUrl = `http://127.0.0.1:${(receiver.address() as { port: number }).port}/hook`;

  await resetDatabase();
  ({ app, base } = await startApp());
  app.get(AdapterRegistry).register(fakeAdapter);
  // Tests drive the background loops by hand.
  app.get(SyncDispatcher).onApplicationShutdown();
  app.get(WebhooksService).onApplicationShutdown();
  root = new Client(base);
  await root.login('admin', 'Kestrel7413');

  ids.loc = (await root.post('/v1/locations', { code: 'WH', name: 'Warehouse', priority: 10 })).body.id;
  const p = await root.post('/v1/products', { code: 'CUP', name: 'Cup', options: [{ name: 'Size', values: ['1', '2'] }] });
  ids.cup = p.body.id;
  for (const n of ['1', '2']) {
    const v = await root.post(`/v1/products/${ids.cup}/variants`, { sku: `CUP-${n}`, optionValues: { Size: n } });
    assert.equal(v.status, 201, JSON.stringify(v.body));
  }
  const rec = await root.post('/v1/inventory/movements', {
    action: 'receive',
    lines: [
      { sku: 'CUP-1', locationId: ids.loc, quantity: 20 },
      { sku: 'CUP-2', locationId: ids.loc, quantity: 20 },
    ],
  });
  assert.equal(rec.status, 201, JSON.stringify(rec.body));
  const conn = await root.post('/v1/channels/connections', {
    platform: 'fakeshop',
    name: 'Fake store',
    settings: { url: 'https://fake.example' },
    credentials: { token: FAKE_SECRET },
  });
  ids.conn = conn.body.id;
  await root.put(`/v1/channels/connections/${ids.conn}/sync-settings`, { currency: 'USD', locationMap: { [ids.loc!]: 'L1' } });
});

after(async () => {
  await app?.close();
  receiver?.close();
});

// ------------------------------------------------------------------ units

describe('M5 mapping rules (unit)', () => {
  it('normalizes phone numbers', () => {
    assert.equal(normalizePhone('+1 (555) 010-2030'), '+15550102030');
    assert.equal(normalizePhone('0755 1234 5678'), '075512345678');
    assert.equal(normalizePhone('123'), null);
  });

  it('maps Shopify and WooCommerce buyers and shipments', () => {
    const so = toChannelOrder({
      id: 'gid://shopify/Order/9',
      name: '#9',
      createdAt: '2026-12-01T00:00:00Z',
      updatedAt: '2026-12-01T00:00:00Z',
      currencyCode: 'USD',
      email: 'A@Example.com',
      customer: { id: 'gid://shopify/Customer/1', firstName: 'Ann', lastName: 'Lee', email: 'a@example.com', tags: ['vip'], emailMarketingConsent: { marketingState: 'SUBSCRIBED' } },
      billingAddress: { firstName: 'Ann', address1: '1 Main', city: 'Town', countryCodeV2: 'US' },
      fulfillments: [{ id: 'gid://shopify/Fulfillment/5', status: 'SUCCESS', createdAt: '2026-12-02T00:00:00Z', trackingInfo: [{ company: 'UPS', number: '1Z', url: null }] }],
      lineItems: { nodes: [] },
    });
    assert.equal(so.customer!.externalId, 'gid://shopify/Customer/1');
    assert.equal(so.customer!.acceptsMarketing, true);
    assert.deepEqual(so.customer!.tags, ['vip']);
    assert.equal(so.billingAddress!.countryCode, 'US');
    assert.deepEqual(so.fulfillments![0], {
      externalId: 'gid://shopify/Fulfillment/5',
      status: 'success',
      createdAt: '2026-12-02T00:00:00Z',
      trackingCompany: 'UPS',
      trackingNumber: '1Z',
      trackingUrl: null,
    });
    const guest = toWooOrder({ id: 3, status: 'processing', customer_id: 0, billing: { email: 'g@example.com', first_name: 'G' }, line_items: [] });
    assert.equal(guest.customer!.externalId, null);
    assert.equal(guest.customer!.email, 'g@example.com');
    assert.equal(toWooOrder({ id: 4, status: 'processing', customer_id: 12, billing: { email: 'x@example.com' }, line_items: [] }).customer!.externalId, '12');
  });

  it('spreads a Shopify fulfillment over open fulfillment orders', () => {
    const plan = planShopifyFulfillment(
      [
        { id: 'FO1', status: 'CLOSED', lineItems: { nodes: [{ id: 'FOL0', remainingQuantity: 5, lineItem: { id: 'L1' } }] } },
        { id: 'FO2', status: 'OPEN', lineItems: { nodes: [{ id: 'FOL1', remainingQuantity: 1, lineItem: { id: 'L1' } }] } },
        { id: 'FO3', status: 'IN_PROGRESS', lineItems: { nodes: [{ id: 'FOL2', remainingQuantity: 2, lineItem: { id: 'L1' } }, { id: 'FOL3', remainingQuantity: 1, lineItem: { id: 'L2' } }] } },
      ],
      [
        { lineExternalId: 'L1', quantity: 2 },
        { lineExternalId: 'L2', quantity: 1 },
      ],
    );
    assert.deepEqual(plan, [
      { fulfillmentOrderId: 'FO2', fulfillmentOrderLineItems: [{ id: 'FOL1', quantity: 1 }] },
      { fulfillmentOrderId: 'FO3', fulfillmentOrderLineItems: [{ id: 'FOL2', quantity: 1 }, { id: 'FOL3', quantity: 1 }] },
    ]);
    assert.throws(() => planShopifyFulfillment([], [{ lineExternalId: 'L9', quantity: 1 }]), /nothing left/);
  });
});

// ------------------------------------------------------------ customers

describe('customers', () => {
  it('merges buyers across orders by channel id, email and phone', async () => {
    const addr = { name: 'Ann Lee', address1: '1 Main St', city: 'Town', zip: '111', countryCode: 'US' };
    store.orders.push(
      order([{ sku: 'CUP-1', qty: 1 }], {
        email: 'ann@example.com',
        customerName: 'Ann Lee',
        shippingAddress: addr,
        customer: buyer({ externalId: 'C-1', email: 'Ann@Example.com', firstName: 'Ann', lastName: 'Lee', tags: ['vip'], acceptsMarketing: true }),
      }),
      // Same person, guest checkout with the same email and a second address.
      order([{ sku: 'CUP-1', qty: 1 }], {
        email: 'ann@example.com',
        shippingAddress: { ...addr, address1: '2 Side St' },
        customer: buyer({ email: 'ann@example.com', phone: '+1 555 010 2030', tags: ['wholesale'] }),
      }),
      // Same channel customer id, email changed on the channel: still the same customer.
      order([{ sku: 'CUP-2', qty: 1 }], { shippingAddress: addr, customer: buyer({ externalId: 'C-1', email: 'ann.new@example.com' }) }),
      // A phone-only guest.
      order([{ sku: 'CUP-2', qty: 1 }], { customer: buyer({ phone: '555-777-8888', firstName: 'Bo' }) }),
      order([{ sku: 'CUP-2', qty: 1 }], { customer: buyer({ phone: '(555) 777 8888' }) }),
    );
    await pullOrders();
    const list = (await root.get('/v1/customers')).body;
    assert.equal(list.total, 2, JSON.stringify(list.data.map((c: any) => c.email ?? c.phone)));
    const ann = list.data.find((c: any) => c.email === 'ann@example.com');
    ids.ann = ann.id;
    assert.equal(ann.displayName, 'Ann Lee');
    assert.equal(ann.ordersCount, 3);
    assert.equal(ann.phone, '+15550102030');
    assert.deepEqual(ann.tags, ['vip', 'wholesale']);
    assert.equal(ann.acceptsMarketing, true);
    assert.equal(ann.addresses.length, 2, 'address book is de-duplicated');
    const bo = list.data.find((c: any) => c.phone === '5557778888');
    assert.equal(bo.ordersCount, 2);

    const detail = (await root.get(`/v1/customers/${ids.ann}`)).body;
    assert.deepEqual(detail.sources.map((s: any) => s.externalId), ['C-1']);
    assert.deepEqual(detail.totalSpent, [{ currency: 'USD', amount: '30.00', orders: 3 }]);
    const orders = (await root.get(`/v1/orders?customerId=${ids.ann}`)).body;
    assert.equal(orders.total, 3);
    assert.equal((await root.get('/v1/customers?q=555777')).body.total, 1);
    assert.equal((await root.get('/v1/customers?tag=vip')).body.total, 1);
  });

  it('edits tags and notes with an audit record', async () => {
    const r = await root.patch(`/v1/customers/${ids.ann}`, { tags: ['vip', ' VIP ', 'b2b'], note: 'Prefers email' });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.deepEqual(r.body.tags, ['vip', 'b2b']);
    assert.equal(r.body.note, 'Prefers email');
    const audit = (await root.get('/v1/audit-logs?action=customer.updated')).body.data;
    assert.equal(audit.length, 1);
    // Channel data never removes tags added here.
    store.orders.push(order([{ sku: 'CUP-1', qty: 1 }], { customer: buyer({ externalId: 'C-1', tags: ['new'] }) }));
    await pullOrders();
    assert.deepEqual((await root.get(`/v1/customers/${ids.ann}`)).body.tags, ['vip', 'b2b', 'new']);
  });

  it('links orders pulled before customers existed', async () => {
    const db = app.get(DATABASE);
    const o = (await root.get('/v1/orders?q=%2320')).body.data.find((x: any) => x.customerId === ids.ann);
    await db.updateTable('orders').set({ customer_id: null, email: 'ann@example.com' }).where('id', '=', o.id).execute();
    const n = await app.get(CustomersService).backfillFromOrders();
    assert.ok(n >= 1);
    assert.equal((await root.get(`/v1/orders/${o.id}`)).body.customerId, ids.ann);
  });

  it('keeps customer contact data behind customers.read', async () => {
    const roles = (await root.get('/v1/roles')).body;
    const role = (code: string) => roles.find((r: any) => r.code === code).id;
    await root.post('/v1/users', { username: 'warehouse1', displayName: 'W', password: 'Tulip48213', roleIds: [role('warehouse')] });
    await root.post('/v1/users', { username: 'syncop1', displayName: 'S', password: 'Tulip48213', roleIds: [role('sync_operator')] });
    const wh = new Client(base);
    await wh.login('warehouse1', 'Tulip48213');
    const so = new Client(base);
    await so.login('syncop1', 'Tulip48213');
    assert.equal((await wh.get('/v1/customers')).status, 403);
    assert.equal((await so.get('/v1/customers')).status, 200);
    assert.equal((await so.patch(`/v1/customers/${ids.ann}`, { note: 'x' })).status, 403);
    const anOrder = (await root.get(`/v1/orders?customerId=${ids.ann}`)).body.data[0].id;
    const seen = (await wh.get(`/v1/orders/${anOrder}`)).body.customer;
    assert.deepEqual(Object.keys(seen).sort(), ['displayName', 'id']);
  });
});

// ---------------------------------------------------------- fulfillments

describe('fulfillment write-back', () => {
  it('sends a shipment with tracking to the store and books the stock when the store confirms', async () => {
    const o = order([{ sku: 'CUP-1', qty: 3 }, { sku: 'CUP-2', qty: 1 }]);
    store.orders.push(o);
    await pullOrders();
    const local = (await root.get('/v1/orders?q=' + encodeURIComponent(o.name))).body.data[0];
    ids.ship = local.id;
    let detail = (await root.get(`/v1/orders/${local.id}`)).body;
    assert.equal(detail.canFulfill, true);
    const before1 = await level('CUP-1');

    // Part of line 1 first.
    const line1 = detail.lineItems.find((l: any) => l.sku === 'CUP-1');
    const tooMany = await root.post(`/v1/orders/${local.id}/fulfillments`, { lines: [{ lineItemId: line1.id, quantity: 4 }] });
    assert.equal(tooMany.status, 422);
    // Nor after the store accepted it but before the order was read back. The
    // hook is set before the shipment exists: the job may run at once.
    let between: { status: number; shipment?: string } | null = null;
    store.beforeFetchOrder = async () => {
      const d = (await root.get(`/v1/orders/${local.id}`)).body;
      const r = await root.post(`/v1/orders/${local.id}/fulfillments`, { lines: [{ lineItemId: line1.id, quantity: 2 }] });
      between = { status: r.status, shipment: d.fulfillments.find((x: any) => x.origin === 'library')?.status };
    };
    const f1 = await root.post(`/v1/orders/${local.id}/fulfillments`, {
      lines: [{ lineItemId: line1.id, quantity: 2 }],
      trackingCompany: 'UPS',
      trackingNumber: '1Z999',
      trackingUrl: 'https://ups.example/1Z999',
      notifyCustomer: true,
    });
    assert.equal(f1.status, 201, JSON.stringify(f1.body));
    assert.equal(f1.body.status, 'pending');
    // While it is on its way, the same units cannot be fulfilled twice.
    const dup = await root.post(`/v1/orders/${local.id}/fulfillments`, { lines: [{ lineItemId: line1.id, quantity: 2 }] });
    assert.equal(dup.status, 422);
    assert.equal((await waitJob(root, f1.body.jobId, 30_000)).status, 'succeeded');
    assert.deepEqual(between, { status: 422, shipment: 'sent' });

    const req = store.fulfillRequests.at(-1)!;
    assert.equal(req.order, o.externalId);
    assert.deepEqual(req.request.lines, [{ lineExternalId: o.lines[0]!.externalId, quantity: 2 }]);
    assert.deepEqual(req.request.tracking, { company: 'UPS', number: '1Z999', url: 'https://ups.example/1Z999' });
    assert.equal(req.request.notifyCustomer, true);
    assert.equal(req.request.complete, false);

    detail = (await root.get(`/v1/orders/${local.id}`)).body;
    assert.equal(detail.fulfillmentStatus, 'partially_fulfilled');
    assert.equal(detail.fulfillments.length, 1, 'the store copy of the shipment is not duplicated');
    assert.equal(detail.fulfillments[0].status, 'success');
    assert.equal(detail.fulfillments[0].origin, 'library');
    assert.ok(detail.fulfillments[0].externalId);
    const after1 = await level('CUP-1');
    assert.equal(after1.onHand, before1.onHand - 2, 'shipped units leave stock');
    assert.equal(after1.committed, before1.committed - 2);

    // Then everything else (no lines = all remaining).
    const f2 = await root.post(`/v1/orders/${local.id}/fulfillments`, { trackingNumber: '1Z1000' });
    assert.equal(f2.status, 201, JSON.stringify(f2.body));
    assert.deepEqual(f2.body.lineItems.map((l: any) => l.quantity).sort(), [1, 1]);
    await waitJob(root, f2.body.jobId, 30_000);
    assert.equal(store.fulfillRequests.at(-1)!.request.complete, true);
    detail = (await root.get(`/v1/orders/${local.id}`)).body;
    assert.equal(detail.fulfillmentStatus, 'fulfilled');
    assert.equal(detail.canFulfill, false);
    assert.equal((await root.post(`/v1/orders/${local.id}/fulfillments`, {})).status, 422);
    assert.equal((await root.get('/v1/inventory/verify')).body.ok, true);
  });

  it('records a failure when the store rejects the shipment', async () => {
    const o = order([{ sku: 'CUP-2', qty: 1 }]);
    store.orders.push(o);
    await pullOrders();
    const local = (await root.get('/v1/orders?q=' + encodeURIComponent(o.name))).body.data[0];
    store.rejectFulfillment = 'Fulfillment order is on hold';
    const f = await root.post(`/v1/orders/${local.id}/fulfillments`, {});
    const job = await waitJob(root, f.body.jobId, 30_000);
    assert.equal(job.status, 'failed');
    assert.equal(job.attempts, 1, 'a rejection is not retried');
    const detail = (await root.get(`/v1/orders/${local.id}`)).body;
    assert.equal(detail.fulfillments[0].status, 'failed');
    assert.match(detail.fulfillments[0].error, /on hold/);
    // A failed attempt frees the units again.
    const retry = await root.post(`/v1/orders/${local.id}/fulfillments`, {});
    assert.equal(retry.status, 201);
    assert.equal((await waitJob(root, retry.body.jobId, 30_000)).status, 'succeeded');
  });

  it('revives a failed shipment from the order page or by retrying its job (v3.0)', async () => {
    const shipFailed = async () => {
      const o = order([{ sku: 'CUP-2', qty: 1 }]);
      store.orders.push(o);
      await pullOrders();
      const local = (await root.get('/v1/orders?q=' + encodeURIComponent(o.name))).body.data[0];
      store.rejectFulfillment = 'Fulfillment order is on hold';
      const f = await root.post(`/v1/orders/${local.id}/fulfillments`, {});
      assert.equal((await waitJob(root, f.body.jobId, 30_000)).status, 'failed');
      store.rejectFulfillment = null;
      return { orderId: local.id as string, f: f.body };
    };
    // From the order page: a new job sends the same shipment.
    const a = await shipFailed();
    const r = await root.post(`/v1/orders/${a.orderId}/fulfillments/${a.f.id}/retry`, {});
    assert.equal(r.status, 201, JSON.stringify(r.body));
    assert.equal(r.body.status, 'pending');
    assert.notEqual(r.body.jobId, a.f.jobId);
    assert.equal((await waitJob(root, r.body.jobId, 30_000)).status, 'succeeded');
    let d = (await root.get(`/v1/orders/${a.orderId}`)).body;
    assert.equal(d.fulfillments.length, 1, 'no second shipment');
    assert.equal(d.fulfillments[0].status, 'success');
    assert.equal((await root.post(`/v1/orders/${a.orderId}/fulfillments/${a.f.id}/retry`, {})).status, 422, 'only failed shipments');

    // Retrying the shipment's own job from the jobs page revives it too.
    const b = await shipFailed();
    assert.equal((await root.post(`/v1/jobs/${b.f.jobId}/retry`, {})).status, 200);
    assert.equal((await waitJob(root, b.f.jobId, 30_000)).status, 'succeeded');
    d = (await root.get(`/v1/orders/${b.orderId}`)).body;
    assert.equal(d.fulfillments[0].status, 'success');

    // Units shipped another way meanwhile: the failed one says to record a new shipment.
    const c = await shipFailed();
    const again = await root.post(`/v1/orders/${c.orderId}/fulfillments`, {});
    assert.equal((await waitJob(root, again.body.jobId, 30_000)).status, 'succeeded');
    const refused = await root.post(`/v1/orders/${c.orderId}/fulfillments/${c.f.id}/retry`, {});
    assert.equal(refused.status, 422);
    assert.match(refused.body.error.message, /record a new shipment/);
  });

  it('refuses cancelled orders and users without orders.fulfill', async () => {
    const o = order([{ sku: 'CUP-2', qty: 1 }], { cancelledAt: new Date().toISOString() });
    store.orders.push(o);
    await pullOrders();
    const local = (await root.get('/v1/orders?q=' + encodeURIComponent(o.name))).body.data[0];
    assert.equal((await root.post(`/v1/orders/${local.id}/fulfillments`, {})).status, 422);
    const roles = (await root.get('/v1/roles')).body;
    await root.post('/v1/users', { username: 'readonly1', displayName: 'R', password: 'Tulip48213', roleIds: [roles.find((r: any) => r.code === 'readonly').id] });
    const ro = new Client(base);
    await ro.login('readonly1', 'Tulip48213');
    assert.equal((await ro.post(`/v1/orders/${ids.ship}/fulfillments`, {})).status, 403);
    assert.equal((await ro.get(`/v1/orders/${ids.ship}`)).body.canFulfill, false);
  });
});

// ------------------------------------------------------------- webhooks

describe('outbound webhooks', () => {
  const hooks = () => app.get(WebhooksService);
  let secret = '';

  it('creates a subscription and shows the secret once', async () => {
    assert.equal((await root.post('/v1/webhook-subscriptions', { name: 'x', url: 'ftp://nope', topics: ['order.created'] })).status, 422);
    assert.equal((await root.post('/v1/webhook-subscriptions', { name: 'x', url: receiverUrl, topics: ['nope'] })).status, 422);
    const r = await root.post('/v1/webhook-subscriptions', {
      name: 'ERP',
      url: receiverUrl,
      topics: ['inventory.changed', 'order.created', 'order.updated', 'product.published'],
    });
    assert.equal(r.status, 201, JSON.stringify(r.body));
    assert.match(r.body.secret, /^whsec_/);
    secret = r.body.secret;
    ids.hook = r.body.id;
    const got = (await root.get(`/v1/webhook-subscriptions/${ids.hook}`)).body;
    assert.equal(got.secret, undefined);
    assert.ok(!JSON.stringify((await root.get('/v1/webhook-subscriptions')).body).includes(secret));
  });

  it('pings with a verifiable signature', async () => {
    const r = await root.post(`/v1/webhook-subscriptions/${ids.hook}/test`);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.status, 'delivered');
    const ping = received.at(-1)!;
    assert.equal(ping.headers['x-cataloghound-topic'], 'ping');
    assert.ok(verify(ping, secret));
    assert.ok(!verify(ping, 'whsec_wrong'));
  });

  it('delivers library changes as signed events with current data', async () => {
    received.length = 0;
    await root.post('/v1/inventory/movements', { action: 'receive', lines: [{ sku: 'CUP-2', locationId: ids.loc, quantity: 5 }] });
    const o = order([{ sku: 'CUP-1', qty: 1 }], { email: 'cara@example.com', customer: buyer({ email: 'cara@example.com' }) });
    store.orders.push(o);
    await pullOrders();
    await hooks().tick();
    const topics = received.map((r) => r.headers['x-cataloghound-topic']);
    assert.ok(topics.includes('inventory.changed'), JSON.stringify(topics));
    assert.ok(topics.includes('order.created'));
    assert.ok(!topics.includes('customer.created'), 'only subscribed topics are sent');
    for (const r of received) assert.ok(verify(r, secret));
    const inv = received.map((r) => JSON.parse(r.body)).find((b) => b.topic === 'inventory.changed' && b.data.sku === 'CUP-2');
    assert.ok(inv, 'CUP-2 event');
    assert.match(inv.id, /^evt_\d+$/);
    assert.equal(typeof inv.data.totals.available, 'number');
    const created = received.map((r) => JSON.parse(r.body)).find((b) => b.topic === 'order.created');
    assert.equal(created.data.name, o.name);
    assert.equal(created.data.lineItems[0].sku, 'CUP-1');
    assert.equal(created.data.movements, undefined);

    // Each event is delivered once, even when ticking again.
    const n = received.length;
    await hooks().tick();
    assert.equal(received.length, n);
    // Re-pulling an unchanged order emits nothing new.
    await pullOrders();
    await hooks().tick();
    assert.equal(received.filter((r) => r.headers['x-cataloghound-topic'] === 'order.updated').length, 0);
  });

  it('retries failed deliveries with backoff, then disables a hook that keeps failing', async () => {
    received.length = 0;
    respondWith = 500;
    await root.post('/v1/inventory/movements', { action: 'receive', lines: [{ sku: 'CUP-1', locationId: ids.loc, quantity: 1 }] });
    await hooks().tick();
    assert.equal(received.length, 1);
    let list = (await root.get(`/v1/webhook-subscriptions/${ids.hook}/deliveries?status=pending`)).body;
    assert.equal(list.total, 1);
    const d = list.data[0];
    assert.equal(d.attempts, 1);
    assert.equal(d.responseStatus, 500);
    assert.ok(new Date(d.nextAttemptAt).getTime() > Date.now() + 30_000, 'next try is backed off');
    // Not due yet: nothing is sent.
    await hooks().tick();
    assert.equal(received.length, 1);

    // Make it due; the receiver is back.
    respondWith = 200;
    const db = app.get(DATABASE);
    await db.updateTable('webhook_deliveries').set({ next_attempt_at: new Date(Date.now() - 1000) }).where('id', '=', d.id).execute();
    await hooks().tick();
    assert.equal(received.length, 2);
    const done = (await root.get(`/v1/webhook-deliveries/${d.id}`)).body;
    assert.equal(done.status, 'delivered');
    assert.equal(done.attempts, 2);
    assert.equal(done.payload.topic, 'inventory.changed');
    assert.equal((await root.get(`/v1/webhook-subscriptions/${ids.hook}`)).body.consecutiveFailures, 0);

    // Redeliver queues the same payload again.
    const again = await root.post(`/v1/webhook-deliveries/${d.id}/redeliver`);
    assert.equal(again.status, 201);
    await hooks().tick();
    assert.equal(received.at(-1)!.body, received.at(-2)!.body);

    // Ten final failures in a row disable the subscription.
    respondWith = 500;
    await db.updateTable('webhook_subscriptions').set({ consecutive_failures: 9 }).where('id', '=', ids.hook!).execute();
    await root.post('/v1/inventory/movements', { action: 'receive', lines: [{ sku: 'CUP-1', locationId: ids.loc, quantity: 1 }] });
    await hooks().tick();
    await db.updateTable('webhook_deliveries').set({ attempts: 7, next_attempt_at: new Date(Date.now() - 1000) }).where('status', '=', 'pending').execute();
    await hooks().tick();
    const sub = (await root.get(`/v1/webhook-subscriptions/${ids.hook}`)).body;
    assert.equal(sub.status, 'disabled');
    assert.match(sub.disabledReason, /10 deliveries/);
    // Disabled: new events are not queued for it.
    const count = received.length;
    await root.post('/v1/inventory/movements', { action: 'receive', lines: [{ sku: 'CUP-1', locationId: ids.loc, quantity: 1 }] });
    await hooks().tick();
    assert.equal(received.length, count);
    respondWith = 200;
    const re = await root.patch(`/v1/webhook-subscriptions/${ids.hook}`, { status: 'active' });
    assert.equal(re.body.status, 'active');
    assert.equal(re.body.consecutiveFailures, 0);
  });

  it('rotates the secret and requires webhooks.manage', async () => {
    const r = await root.post(`/v1/webhook-subscriptions/${ids.hook}/rotate-secret`);
    assert.equal(r.status, 200);
    assert.notEqual(r.body.secret, secret);
    await root.post(`/v1/webhook-subscriptions/${ids.hook}/test`);
    assert.ok(verify(received.at(-1)!, r.body.secret));
    const so = new Client(base);
    await so.login('syncop1', 'Tulip48213');
    assert.equal((await so.get('/v1/webhook-subscriptions')).status, 403);
    assert.equal((await root.del(`/v1/webhook-subscriptions/${ids.hook}`)).status, 204);
    assert.equal((await root.get(`/v1/webhook-subscriptions/${ids.hook}`)).status, 404);
  });
});

// ------------------------------------------------------------ dashboard

describe('dashboard', () => {
  it('shows each section only to those who may see it', async () => {
    const all = (await root.get('/v1/dashboard')).body;
    assert.equal(all.orders.days.length, 14);
    assert.ok(all.orders.days.at(-1).orders >= 1);
    assert.ok(all.orders.days.at(-1).revenue.USD);
    assert.ok(all.orders.recent.length >= 1);
    assert.equal(typeof all.inventory.available, 'number');
    assert.ok(all.customers.total >= 2);
    assert.equal(all.channels[0].name, 'Fake store');
    assert.equal(typeof all.webhooks.failedDeliveries7d, 'number');
    // The test SECRET_KEY looks like a placeholder; admins are told on the dashboard.
    assert.deepEqual(all.system.warnings, ['secret_key_placeholder']);
    const wh = new Client(base);
    await wh.login('warehouse1', 'Tulip48213');
    const limited = (await wh.get('/v1/dashboard')).body;
    assert.deepEqual(Object.keys(limited).sort(), ['inventory', 'orders']);
  });
});
