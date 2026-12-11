import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { after, before, describe, it } from 'node:test';
import type { INestApplication } from '@nestjs/common';
import { Client, resetDatabase, startApp, testEnv, waitJob } from './helpers.js';
import { connectorHandler, errorStatus } from '../src/channels/connector-server.js';
import { FakeClient, fakeAdapter, FAKE_COLLECTION_CAPS, store } from './fake-channel.js';
import { FakeWoo } from './fake-woo.js';
import { wooConnector } from '../src/connectors/woocommerce.js';
import { MappingsService } from '../src/channels/mappings.service.js';
import { SyncDispatcher } from '../src/sync/dispatcher.js';
import type { ChannelOrder } from '../src/channels/model.js';

testEnv();
process.env.PUBLIC_URL = 'https://pim.example.test';

const SECRET = 'connector-secret-0123456789';
let app: INestApplication;
let root: Client;
const ids: Record<string, string> = {};
const servers: Server[] = [];

function listen(handler: Parameters<typeof createServer>[1]): Promise<string> {
  const s = createServer(handler);
  servers.push(s);
  return new Promise((resolve) => s.listen(0, '127.0.0.1', () => resolve(`http://127.0.0.1:${(s.address() as any).port}`)));
}

async function job(path: string, body: unknown = {}) {
  const r = await root.post(path, body);
  assert.equal(r.status, 201, JSON.stringify(r.body));
  const j = await waitJob(root, r.body.id, 30_000);
  assert.equal(j.status, 'succeeded', JSON.stringify(j));
  return j;
}

before(async () => {
  await resetDatabase();
  let base: string;
  ({ app, base } = await startApp());
  app.get(SyncDispatcher).onApplicationShutdown();
  root = new Client(base);
  await root.login('admin', 'Kestrel7413');
  ids.loc = (await root.post('/v1/locations', { code: 'WH', name: 'Main', priority: 10 })).body.id;
});

after(async () => {
  for (const s of servers) s.close();
  await app?.close();
});

describe('connector protocol (unit)', () => {
  it('classifies platform errors', () => {
    assert.equal(errorStatus({ status: 401 }), 401);
    assert.equal(errorStatus({ status: 429 }), 503);
    assert.equal(errorStatus({ status: 502 }), 503);
    assert.equal(errorStatus({ status: 400 }), 422);
    assert.equal(errorStatus(new Error('x')), 422);
    assert.equal(errorStatus(Object.assign(new Error('fetch failed'), { cause: { code: 'ECONNREFUSED' } })), 503);
  });
});

describe('a store driven through a connector process', () => {
  it('reads what the connector can do when the connection is created, and refuses a wrong secret', async () => {
    ids.endpoint = await listen(
      connectorHandler({
        client: new FakeClient(),
        secret: SECRET,
        describe: { platform: 'fakeshop', displayName: 'Fake shop', capabilities: fakeAdapter.capabilities, comparableFields: [...new FakeClient().comparableFields], collections: FAKE_COLLECTION_CAPS as never },
      }),
    );
    const bad = await root.post('/v1/channels/connections', { platform: 'connector', name: 'Wrong secret', settings: { endpoint: ids.endpoint }, credentials: { secret: 'nope' } });
    assert.equal(bad.status, 201);
    assert.equal(bad.body.lastTest.ok, false);
    assert.deepEqual(bad.body.capabilities, []);
    assert.equal((await root.post('/v1/channels/connections', { platform: 'connector', name: 'x', settings: { endpoint: ids.endpoint, describe: '{}' }, credentials: { secret: SECRET } })).status, 422, 'the description is not settable');

    const c = await root.post('/v1/channels/connections', { platform: 'connector', name: 'Remote store', settings: { endpoint: ids.endpoint }, credentials: { secret: SECRET } });
    assert.equal(c.status, 201, JSON.stringify(c.body));
    assert.equal(c.body.lastTest.ok, true);
    assert.equal(c.body.platformName, 'Fake shop (connector)');
    assert.ok(c.body.capabilities.includes('collection.sync'));
    ids.conn = c.body.id;
    await root.put(`/v1/channels/connections/${ids.conn}/sync-settings`, { currency: 'USD', locationMap: { [ids.loc]: 'L1' }, pullOrders: true });
    // Editing the connection keeps the description.
    const ed = await root.patch(`/v1/channels/connections/${ids.conn}`, { settings: { endpoint: ids.endpoint } });
    assert.equal(ed.status, 200, JSON.stringify(ed.body));
    assert.ok(ed.body.capabilities.includes('product.push'));
  });

  it('pushes products and stock, pulls orders and sends shipments through the protocol', async () => {
    const p = await root.post('/v1/products', { code: 'REMOTE', name: 'Remote tee', options: [{ name: 'Size', values: ['S'] }] });
    const v = await root.post(`/v1/products/${p.body.id}/variants`, { sku: 'REMOTE-S', optionValues: { Size: 'S' } });
    await root.put(`/v1/variants/${v.body.id}/prices`, { prices: [{ currency: 'USD', amount: '15.00' }] });
    const cur = (await root.get(`/v1/products/${p.body.id}`)).body;
    await root.post(`/v1/products/${p.body.id}/publish`, { lockVersion: cur.lockVersion });
    ids.product = p.body.id;
    const push = await job(`/v1/channels/connections/${ids.conn}/sync/products`, { productIds: [p.body.id] });
    assert.equal(push.result.created, 1, JSON.stringify(push.result));
    const remote = store.bySku('REMOTE-S')!;
    assert.equal(remote.title, 'Remote tee');
    assert.equal(remote.variants[0]!.price, '15.00');

    await root.post('/v1/inventory/movements', { action: 'receive', lines: [{ sku: 'REMOTE-S', locationId: ids.loc, quantity: 9 }] });
    await job(`/v1/channels/connections/${ids.conn}/sync/inventory`);
    assert.equal(store.levels.get(`${remote.variants[0]!.inventoryItemExternalId}|L1`), 9);

    const now = new Date(Date.now() + 5000).toISOString();
    const order: ChannelOrder = {
      externalId: 'R-1', name: '#R1', placedAt: now, updatedAt: now, currency: 'USD', financialStatus: 'paid', fulfillmentStatus: 'unfulfilled', cancelledAt: null,
      reservesStock: true, subtotalPrice: '15.00', totalDiscounts: '0', totalTax: '0', totalPrice: '15.00', email: 'r@example.com', customerName: 'R', shippingAddress: null,
      lines: [{ externalId: 'R-1-L1', sku: 'REMOTE-S', variantExternalId: null, title: 'Remote tee', quantity: 2, currentQuantity: 2, fulfilledQuantity: 0, price: '15.00', totalDiscount: '0' }],
    };
    store.orders.push(order);
    await job(`/v1/channels/connections/${ids.conn}/sync/orders`);
    const o = (await root.get('/v1/orders?q=%23R1')).body.data[0];
    assert.equal(o.connection.platform, 'connector');
    const f = await root.post(`/v1/orders/${o.id}/fulfillments`, { trackingNumber: 'TRK-1' });
    assert.equal(f.status, 201, JSON.stringify(f.body));
    await waitJob(root, (await root.get(`/v1/jobs?type=sync.orders.fulfill`)).body.data[0].id, 30_000);
    assert.equal(store.fulfillRequests.at(-1)!.request.tracking!.number, 'TRK-1');
    const after = (await root.get(`/v1/orders/${o.id}`)).body;
    assert.equal(after.fulfillmentStatus, 'fulfilled');
  });

  it('syncs collections through the protocol', async () => {
    const c = await root.post('/v1/collections', { code: 'remote-picks', title: 'Remote picks', productIds: [ids.product] });
    const en = await root.post(`/v1/collections/${c.body.id}/channels/${ids.conn}`);
    assert.equal(en.status, 201, JSON.stringify(en.body));
    await waitJob(root, en.body.jobId, 30_000);
    const remote = [...store.collections.values()].find((x) => x.title === 'Remote picks')!;
    assert.deepEqual(remote.members, [store.bySku('REMOTE-S')!.externalId]);
  });

  it('accepts change events from the connector with an API token', async () => {
    const tok = await root.post('/v1/api-tokens', { name: 'connector', permissions: ['sync.operate'] });
    assert.equal(tok.status, 201, JSON.stringify(tok.body));
    const res = await fetch(`${(root as any).base}/v1/channels/connections/${ids.conn}/events`, {
      method: 'POST',
      headers: { authorization: `Bearer ${tok.body.token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ type: 'orders.changed' }),
    });
    assert.equal(res.status, 202);
    const queued = await root.get('/v1/jobs?type=sync.orders.pull');
    assert.ok(queued.body.data.some((j: any) => j.connectionId === ids.conn));
    const bad = await fetch(`${(root as any).base}/v1/channels/connections/${ids.conn}/events`, {
      method: 'POST',
      headers: { authorization: `Bearer ${tok.body.token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ type: 'everything.changed' }),
    });
    assert.equal(bad.status, 422);
  });
});

describe('the reference WooCommerce connector', () => {
  it('serves WooCommerce over the protocol: collections under the reserved root', async () => {
    const woo = new FakeWoo();
    const endpoint = await listen(
      wooConnector(
        { CONNECTOR_SECRET: SECRET, WOO_SITE_URL: 'https://woo.example', WOO_CONSUMER_KEY: 'ck', WOO_CONSUMER_SECRET: 'cs', CONNECTOR_STATE_FILE: `${process.env.TMPDIR ?? '/tmp'}/woo-connector-test-${Date.now()}.json` },
        woo.fetch as typeof fetch,
      ),
    );
    const describe = await fetch(`${endpoint}/chp/v1/describe`, { headers: { authorization: `Bearer ${SECRET}` } });
    const d = (await describe.json()) as any;
    assert.equal(d.protocol, '1.1', 'protocol 1, revision 1.1');
    assert.ok(!d.capabilities.includes('product.translations'), 'the WooCommerce connector does not take translations');
    assert.equal(d.platform, 'woocommerce');
    assert.equal((await fetch(`${endpoint}/chp/v1/describe`)).status, 401);

    // Not through "create" (its test call needs a real WooCommerce): store the description as a test would.
    const c = await root.post('/v1/channels/connections', { platform: 'connector', name: 'Woo via connector', settings: { endpoint }, credentials: { secret: SECRET } });
    const db = app.get((await import('../src/db/database.js')).DATABASE);
    await db.updateTable('channel_connections').set({ settings: JSON.stringify({ endpoint, describe: JSON.stringify(d) }) }).where('id', '=', c.body.id).execute();
    await root.put(`/v1/channels/connections/${c.body.id}/sync-settings`, { currency: 'USD' });
    await app.get(MappingsService).link(c.body.id, 'product', ids.product, '101');
    const coll = await root.post('/v1/collections', { code: 'woo-remote', title: 'Woo remote', productIds: [ids.product] });
    const en = await root.post(`/v1/collections/${coll.body.id}/channels/${c.body.id}`);
    assert.equal(en.status, 201, JSON.stringify(en.body));
    assert.equal(en.body.syncMode, 'materialized');
    const j = await waitJob(root, en.body.jobId, 30_000);
    assert.equal(j.status, 'succeeded', JSON.stringify(j));
    const term = [...woo.terms.values()].find((t) => t.name === 'Woo remote')!;
    assert.equal(term.parent, woo.root()!.id);
    assert.deepEqual(woo.members(term.id), [101]);
  });
});

describe('idempotency and retries', () => {
  it('replays a write retried with the same key; a new key writes again', async () => {
    let upserts = 0;
    const client = new FakeClient();
    const orig = client.upsertProduct.bind(client);
    client.upsertProduct = async (p: any, id: string | null) => (upserts++, orig(p, id));
    const endpoint = await listen(connectorHandler({ client, secret: SECRET, describe: { platform: 'fakeshop', displayName: 'Fake', capabilities: ['product.push'], comparableFields: [] } }));
    const product = { title: 'Replay', descriptionHtml: '', vendor: null, productType: null, status: 'active', tags: [], options: [{ name: 'Size', values: ['S'] }], variants: [{ sku: 'REPLAY-S', price: '1.00', compareAtPrice: null, barcode: null, weightGrams: null, optionValues: { Size: 'S' } }], images: [] };
    const post = (key: string) =>
      fetch(`${endpoint}/chp/v1/products.upsert`, {
        method: 'POST',
        headers: { authorization: `Bearer ${SECRET}`, 'content-type': 'application/json', 'idempotency-key': key },
        body: JSON.stringify({ product, externalId: null }),
      }).then(async (r) => ({ status: r.status, body: (await r.json()) as any }));
    const [a, b] = await Promise.all([post('k1'), post('k1')]);
    const c = await post('k1');
    assert.equal(upserts, 1, 'concurrent and later replays reach the platform once');
    assert.equal(a.status, 200);
    assert.deepEqual(b.body, a.body);
    assert.deepEqual(c.body, a.body);
    await post('k2');
    assert.equal(upserts, 2, 'a new key is a new write');
  });

  it('retries temporary failures and fails at once on a refused secret', async () => {
    let calls = 0;
    const flaky = await listen((req, res) => {
      calls++;
      if (calls <= 2) {
        res.writeHead(calls === 1 ? 503 : 429, { 'content-type': 'application/json' }).end('{"error":{"code":"unavailable","message":"busy"}}');
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' }).end('[{"id":"L1","name":"Main"}]');
    });
    const { RemoteClient } = await import('../src/channels/remote-connector.js');
    const describe = JSON.stringify({ protocol: '1', platform: 'x', displayName: 'X', capabilities: [], comparableFields: [] });
    const env = { fetch, log: () => undefined, store: { get: async () => null, set: async () => undefined } } as any;
    const ok = new RemoteClient({ settings: { endpoint: flaky, describe }, credentials: { secret: 's' }, connectionId: 'c' }, env);
    assert.deepEqual(await ok.listLocations(), [{ id: 'L1', name: 'Main' }]);
    assert.equal(calls, 3);

    let denied = 0;
    const refusing = await listen((req, res) => {
      denied++;
      res.writeHead(401, { 'content-type': 'application/json' }).end('{"error":{"code":"unauthorized","message":"Bad connector secret"}}');
    });
    const bad = new RemoteClient({ settings: { endpoint: refusing, describe }, credentials: { secret: 's' }, connectionId: 'c' }, env);
    await assert.rejects(bad.listLocations(), (e: any) => e.name === 'PermanentJobError' || /refused/.test(e.message));
    assert.equal(denied, 1);
  });

  it('the reference connector refuses to start without a writable state file', () => {
    // A path below a regular file can never be created (ENOTDIR on every platform).
    const blocker = `${process.env.TMPDIR ?? '/tmp'}/woo-connector-blocker-${Date.now()}`;
    writeFileSync(blocker, '');
    assert.throws(
      () => wooConnector({ CONNECTOR_SECRET: SECRET, CONNECTOR_STATE_FILE: `${blocker}/state.json` }),
      /Cannot write the connector state file/,
    );
  });
});
