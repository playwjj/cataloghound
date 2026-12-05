import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import type { INestApplication } from '@nestjs/common';
import { sql } from 'kysely';
import { Client, resetDatabase, startApp, testEnv } from './helpers.js';
import { AdapterRegistry, shopifyAdapter, wooCommerceAdapter } from '../src/channels/adapters.js';
import type { ChannelAdapter } from '../src/channels/adapter.js';
import { MappingsService } from '../src/channels/mappings.service.js';
import { ConnectionsService } from '../src/channels/connections.service.js';
import { DATABASE } from '../src/db/database.js';

testEnv();

/** Match an ApiError by its response message. */
const apiError = (re: RegExp) => (e: any) => re.test(JSON.stringify(e.getResponse?.() ?? e.message));

let app: INestApplication;
let base: string;
let root: Client;
const ids: Record<string, string> = {};
const seen: Array<{ settings: Record<string, string>; credentials: Record<string, string> }> = [];

const fakeAdapter: ChannelAdapter = {
  platform: 'fake',
  displayName: 'Fake shop',
  capabilities: ['product.push'],
  settingsFields: [{ key: 'url', label: 'URL', type: 'url', required: true }],
  credentialFields: [
    { key: 'token', label: 'Token', type: 'secret', required: true },
    { key: 'extra', label: 'Extra', type: 'secret', required: false },
  ],
  setupGuide: 'Nothing to do',
  async testConnection(config) {
    seen.push(config);
    return config.credentials.token === 'good-token-1234'
      ? { ok: true, message: 'Connected to fake', details: { shop: 'x' } }
      : { ok: false, message: 'Authentication failed' };
  },
};

before(async () => {
  await resetDatabase();
  ({ app, base } = await startApp());
  app.get(AdapterRegistry).register(fakeAdapter);
  root = new Client(base);
  await root.login('admin', 'Kestrel7413');
  const roles = (await root.get('/v1/roles')).body;
  const roleId = (code: string) => roles.find((r: any) => r.code === code).id;
  for (const [username, role] of [
    ['syncer', 'sync_operator'],
    ['syncer2', 'sync_operator'],
    ['editor1', 'editor'],
  ]) {
    const u = await root.post('/v1/users', { username, displayName: username, password: 'Tulip48213', roleIds: [roleId(role!)] });
    ids[username!] = u.body.id;
  }
});

after(async () => {
  await app?.close();
});

async function as(username: string) {
  const c = new Client(base);
  await c.login(username, 'Tulip48213');
  return c;
}

describe('channel connections', () => {
  it('lists platforms with their wizard fields', async () => {
    const res = await root.get('/v1/channels/platforms');
    assert.equal(res.status, 200);
    const platforms = res.body.map((p: any) => p.platform);
    assert.ok(platforms.includes('shopify') && platforms.includes('woocommerce') && platforms.includes('fake'));
    const shopify = res.body.find((p: any) => p.platform === 'shopify');
    assert.equal(shopify.credentialFields[0].type, 'secret');
    assert.ok(shopify.setupGuide.length > 20);
    assert.equal((await (await as('editor1')).get('/v1/channels/platforms')).status, 403);
  });

  it('creates connections with encrypted, masked credentials', async () => {
    const missing = await root.post('/v1/channels/connections', { platform: 'fake', name: 'Fake', settings: { url: 'https://x' } });
    assert.equal(missing.status, 422);
    assert.deepEqual(missing.body.error.details.missing, ['token']);
    const unknown = await root.post('/v1/channels/connections', {
      platform: 'fake',
      name: 'Fake',
      settings: { url: 'https://x', nope: '1' },
      credentials: { token: 't' },
    });
    assert.equal(unknown.status, 422);
    assert.equal((await root.post('/v1/channels/connections', { platform: 'nope', name: 'N' })).status, 422);

    const res = await root.post('/v1/channels/connections', {
      platform: 'fake',
      name: 'Fake store',
      settings: { url: 'https://fake.example' },
      credentials: { token: 'bad-token-9876' },
    });
    assert.equal(res.status, 201, JSON.stringify(res.body));
    ids.conn = res.body.id;
    assert.deepEqual(res.body.credentials, { token: '••••9876' });
    assert.equal(res.body.hasCredentials, true);
    assert.equal(JSON.stringify(res.body).includes('bad-token-9876'), false);

    const db = app.get(DATABASE);
    const row = await db.selectFrom('channel_connections').selectAll().where('id', '=', ids.conn).executeTakeFirstOrThrow();
    assert.ok(row.credentials_enc!.startsWith('v1:'));
    assert.equal(row.credentials_enc!.includes('bad-token'), false);

    const dup = await root.post('/v1/channels/connections', {
      platform: 'fake',
      name: 'Fake store',
      settings: { url: 'https://y' },
      credentials: { token: 'z' },
    });
    assert.equal(dup.status, 409);

    const audit = await root.get(`/v1/audit?entityType=channel_connection&entityId=${ids.conn}`);
    assert.equal(JSON.stringify(audit.body).includes('bad-token'), false);
  });

  it('tests the connection and keeps unchanged secrets on update', async () => {
    const fail = await root.post(`/v1/channels/connections/${ids.conn}/test`);
    assert.equal(fail.status, 200);
    assert.equal(fail.body.ok, false);
    assert.equal((await root.get(`/v1/channels/connections/${ids.conn}`)).body.lastTest.ok, false);

    // Replace only the token; extra stays unset, url stays.
    const upd = await root.patch(`/v1/channels/connections/${ids.conn}`, { credentials: { token: 'good-token-1234' } });
    assert.equal(upd.status, 200, JSON.stringify(upd.body));
    assert.equal(upd.body.lastTest, null, 'credential change clears the last test');
    const ok = await root.post(`/v1/channels/connections/${ids.conn}/test`);
    assert.equal(ok.body.ok, true);
    assert.deepEqual(seen.at(-1), { settings: { url: 'https://fake.example' }, credentials: { token: 'good-token-1234' } });

    await root.patch(`/v1/channels/connections/${ids.conn}`, { credentials: { extra: 'extra-secret' }, name: 'Fake store 2' });
    const cfg = await app.get(ConnectionsService).config(ids.conn!);
    assert.deepEqual(cfg.credentials, { token: 'good-token-1234', extra: 'extra-secret' });
    const view = (await root.get(`/v1/channels/connections/${ids.conn}`)).body;
    assert.equal(view.name, 'Fake store 2');
    assert.deepEqual(view.credentials, { token: '••••1234', extra: '••••cret' });
  });

  it('restricts connections to listed users and permissions', async () => {
    const syncer = await as('syncer');
    const syncer2 = await as('syncer2');
    assert.equal((await syncer.get('/v1/channels/connections')).body.data.length, 1);
    // sync operators cannot manage connections
    assert.equal((await syncer.post(`/v1/channels/connections/${ids.conn}/test`)).status, 403);
    assert.equal((await syncer.patch(`/v1/channels/connections/${ids.conn}`, { name: 'x' })).status, 403);

    await root.patch(`/v1/channels/connections/${ids.conn}`, { userIds: [ids.syncer] });
    assert.equal((await syncer.get('/v1/channels/connections')).body.data.length, 1);
    assert.equal((await syncer2.get('/v1/channels/connections')).body.data.length, 0);
    assert.equal((await syncer2.get(`/v1/channels/connections/${ids.conn}`)).status, 404);
    assert.deepEqual(
      (await root.get(`/v1/channels/connections/${ids.conn}`)).body.users.map((u: any) => u.username),
      ['syncer'],
    );
    assert.equal((await root.patch(`/v1/channels/connections/${ids.conn}`, { userIds: ['nope'] })).status, 422);
  });

  it('disables, enables and archives (wiping secrets)', async () => {
    const svc = app.get(ConnectionsService);
    const actor = { kind: 'user', id: ids.syncer!, userId: ids.syncer!, name: 'syncer', permissions: ['sync.operate'], ip: null } as const;
    await svc.assertCanOperate({ ...actor, permissions: [...actor.permissions] }, ids.conn!);
    assert.equal((await root.post(`/v1/channels/connections/${ids.conn}/disable`)).body.status, 'disabled');
    await assert.rejects(svc.assertCanOperate({ ...actor, permissions: [...actor.permissions] }, ids.conn!), apiError(/disabled/));
    assert.equal((await root.post(`/v1/channels/connections/${ids.conn}/enable`)).body.status, 'active');

    const archived = await root.del(`/v1/channels/connections/${ids.conn}`);
    assert.equal(archived.status, 200);
    assert.ok(archived.body.archivedAt);
    assert.equal(archived.body.hasCredentials, false);
    assert.equal((await root.get('/v1/channels/connections')).body.data.length, 0);
    assert.equal((await root.get('/v1/channels/connections?includeArchived=true')).body.data.length, 1);
    assert.equal((await root.post(`/v1/channels/connections/${ids.conn}/test`)).status, 422);
  });

  it('validates real adapter settings before any network call', async () => {
    const signal = AbortSignal.timeout(1000);
    const s = await shopifyAdapter.testConnection({ settings: { shopDomain: 'example.com' }, credentials: { accessToken: 'x' } }, signal);
    assert.equal(s.ok, false);
    assert.match(s.message, /myshopify\.com/);
    const w = await wooCommerceAdapter.testConnection(
      { settings: { siteUrl: 'http://shop.example' }, credentials: { consumerKey: 'a', consumerSecret: 'b' } },
      signal,
    );
    assert.match(w.message, /https/);
  });
});

describe('channel mappings', () => {
  it('keeps internal and external ids one-to-one per connection', async () => {
    const conn = await root.post('/v1/channels/connections', {
      platform: 'fake',
      name: 'Mapping store',
      settings: { url: 'https://m.example' },
      credentials: { token: 't' },
    });
    const c = conn.body.id;
    const m = app.get(MappingsService);
    await m.link(c, 'product', 'P1', 'gid://1', { synced: true });
    await assert.rejects(m.link(c, 'product', 'P2', 'gid://1'), apiError(/already linked/));
    // Re-linking P1 to a new external id replaces the old link.
    const relinked = await m.link(c, 'product', 'P1', 'gid://9', { externalVersion: 'v2' });
    assert.equal(relinked.externalId, 'gid://9');
    assert.equal(relinked.externalVersion, 'v2');
    assert.ok(relinked.lastSyncedAt);
    await m.link(c, 'product', 'P2', 'gid://1');
    // Same ids on another object type are independent.
    await m.link(c, 'variant', 'P1', 'gid://1');
    assert.equal((await m.findByExternal(c, 'product', 'gid://1'))!.internalId, 'P2');

    const list = await root.get(`/v1/channels/connections/${c}/mappings?objectType=product`);
    assert.equal(list.body.total, 2);
    assert.equal(await m.unlink(c, 'product', 'P2'), true);

    await m.setExtension(c, 'product', 'P1', { productType: 'Shirts' });
    await m.setExtension(c, 'product', 'P1', { productType: 'Tees' });
    assert.deepEqual(await m.getExtension(c, 'product', 'P1'), { productType: 'Tees' });
    assert.equal((await m.listExtensions('product', 'P1')).length, 1);
  });
});

describe('metafields', () => {
  it('stores typed, namespaced values with audit and permissions', async () => {
    const p = await root.post('/v1/products', { code: 'MF-1', name: 'Metafield product' });
    const owner = { ownerType: 'product', ownerId: p.body.id };
    const put = (body: object) => root.put('/v1/metafields', { ...owner, namespace: 'custom', ...body });

    const care = await put({ key: 'care_guide', type: 'multi_line_text', value: 'Wash cold\nDry flat' });
    assert.equal(care.status, 200, JSON.stringify(care.body));
    assert.equal((await put({ key: 'layers', type: 'number_integer', value: 3 })).body.value, 3);
    assert.deepEqual((await put({ key: 'specs', type: 'json', value: { a: [1, 2] } })).body.value, { a: [1, 2] });
    assert.equal((await put({ key: 'eco', type: 'boolean', value: true })).body.value, true);

    for (const [type, value] of [
      ['number_integer', 1.5],
      ['boolean', 'yes'],
      ['date', '2026-13-01'],
      ['url', 'javascript:alert(1)'],
      ['single_line_text', 'a\nb'],
      ['number_decimal', 'abc'],
    ] as const) {
      const bad = await put({ key: 'bad', type, value });
      assert.equal(bad.status, 422, `${type} ${String(value)}`);
    }
    assert.equal((await put({ key: 'Bad Key', type: 'boolean', value: true })).status, 422);
    assert.equal((await root.put('/v1/metafields', { ownerType: 'product', ownerId: 'nope', namespace: 'custom', key: 'xx', type: 'boolean', value: true })).status, 404);

    // Upsert by namespace + key
    const updated = await put({ key: 'layers', type: 'number_integer', value: 4 });
    assert.equal(updated.body.id, (await root.get(`/v1/metafields?ownerType=product&ownerId=${p.body.id}`)).body.find((m: any) => m.key === 'layers').id);
    const list = await root.get(`/v1/metafields?ownerType=product&ownerId=${p.body.id}`);
    assert.deepEqual(
      list.body.map((m: any) => m.key),
      ['care_guide', 'eco', 'layers', 'specs'],
    );

    const editor = await as('editor1');
    const syncer = await as('syncer');
    assert.equal((await editor.put('/v1/metafields', { ...owner, namespace: 'custom', key: 'by_editor', type: 'boolean', value: false })).status, 200);
    assert.equal((await syncer.put('/v1/metafields', { ...owner, namespace: 'custom', key: 'xx', type: 'boolean', value: false })).status, 403);

    assert.equal((await root.del(`/v1/metafields/${updated.body.id}`)).status, 204);
    const db = app.get(DATABASE);
    const audits = await sql<{ action: string }>`SELECT action FROM audit_logs WHERE entity_id = ${p.body.id} AND action LIKE 'metafield.%'`.execute(db);
    const actions = audits.rows.map((r) => r.action);
    assert.ok(actions.includes('metafield.created') && actions.includes('metafield.updated') && actions.includes('metafield.deleted'));
  });
});
