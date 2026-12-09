import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import type { INestApplication } from '@nestjs/common';
import { sql } from 'kysely';
import { Client, resetDatabase, startApp, testEnv } from './helpers.js';
import { apply, deltasFor, emptyQuantities, MovementError } from '../src/inventory/actions.js';
import { compareMoney, formatMoney, parseMoney } from '../src/pricing/money.js';

testEnv();

let app: INestApplication;
let base: string;
let root: Client;
const ids: Record<string, string> = {};

async function move(c: Client, body: unknown, key?: string) {
  return c.req('POST', '/v1/inventory/movements', body, key ? { 'idempotency-key': key } : undefined);
}
async function level(sku: string, locationId: string) {
  const res = await root.get(`/v1/inventory/skus/${sku}`);
  return res.body.locations.find((l: any) => l.location.id === locationId);
}

before(async () => {
  await resetDatabase();
  ({ app, base } = await startApp());
  root = new Client(base);
  await root.login('admin', 'Kestrel7413');
  const p = await root.post('/v1/products', {
    code: 'TEE',
    name: 'Tee',
    options: [{ name: 'Size', values: ['S', 'M'] }],
  });
  ids.product = p.body.id;
  const s = await root.post(`/v1/products/${ids.product}/variants`, { sku: 'TEE-S', optionValues: { Size: 'S' } });
  const m = await root.post(`/v1/products/${ids.product}/variants`, { sku: 'TEE-M', optionValues: { Size: 'M' } });
  ids.variantS = s.body.id;
  ids.variantM = m.body.id;
});

after(async () => {
  await app?.close();
});

describe('inventory rules (unit)', () => {
  it('keeps on_hand = available + committed + unavailable for every action', () => {
    let q = emptyQuantities();
    q = apply(q, deltasFor('receive', 10, q));
    q = apply(q, deltasFor('commit', 3, q));
    q = apply(q, deltasFor('hold', 2, q));
    q = apply(q, deltasFor('ship', 1, q));
    q = apply(q, deltasFor('discard', 1, q));
    assert.deepEqual(q, { available: 5, on_hand: 8, committed: 2, incoming: 0, unavailable: 1 });
    assert.throws(() => apply(q, deltasFor('ship', 3, q)), MovementError);
    assert.throws(() => deltasFor('receive', 0, q), MovementError);
    assert.throws(() => deltasFor('adjust', 1.5, q), MovementError);
  });

  it('handles money as decimal strings', () => {
    assert.equal(parseMoney('19.99'), '19.99');
    assert.equal(parseMoney(19.9), '19.9');
    assert.equal(parseMoney(0.1 + 0.2), null);
    assert.equal(parseMoney('-1'), null);
    assert.equal(formatMoney('19.9000'), '19.90');
    assert.equal(formatMoney('5.1250'), '5.125');
    assert.equal(compareMoney('10', '9.9999'), 1);
  });
});

describe('locations', () => {
  it('creates locations and requires inventory.locations', async () => {
    const a = await root.post('/v1/locations', { code: 'SZ', name: 'Shenzhen DC', priority: 10 });
    const b = await root.post('/v1/locations', { code: 'LA', name: 'Los Angeles', address: { country: 'US' } });
    assert.equal(a.status, 201, JSON.stringify(a.body));
    ids.sz = a.body.id;
    ids.la = b.body.id;
    const list = (await root.get('/v1/locations')).body;
    assert.deepEqual(list.data.map((l: any) => l.code), ['SZ', 'LA']);
    assert.equal(list.total, 2);
  });
});

describe('movements', () => {
  it('creates an inventory item per variant automatically', async () => {
    const res = await root.get('/v1/inventory/skus/TEE-S');
    assert.equal(res.status, 200);
    assert.equal(res.body.tracked, true);
    assert.deepEqual(res.body.totals, { available: 0, onHand: 0, committed: 0, incoming: 0, unavailable: 0 });
  });

  it('receives, plans incoming and receives against it', async () => {
    const r = await move(root, { action: 'receive', lines: [{ sku: 'TEE-S', locationId: ids.sz, quantity: 10 }] });
    assert.equal(r.status, 201, JSON.stringify(r.body));
    assert.equal(r.body.reason, 'received');
    assert.deepEqual(
      r.body.changes.map((c: any) => [c.state, c.delta, c.quantityAfter]).sort(),
      [['available', 10, 10], ['on_hand', 10, 10]],
    );
    await move(root, {
      action: 'incoming',
      reference: { type: 'purchase_order', id: 'PO-1' },
      lines: [{ sku: 'TEE-S', locationId: ids.sz, quantity: 5 }],
    });
    await move(root, { action: 'receive', fromIncoming: true, lines: [{ sku: 'TEE-S', locationId: ids.sz, quantity: 5 }] });
    const l = await level('TEE-S', ids.sz);
    assert.deepEqual([l.available, l.onHand, l.incoming], [15, 15, 0]);
  });

  it('commits, ships, releases and rejects insufficient stock', async () => {
    await move(root, {
      action: 'commit',
      reference: { type: 'order', id: 'SO-1' },
      lines: [{ sku: 'TEE-S', locationId: ids.sz, quantity: 4 }],
    });
    await move(root, { action: 'ship', lines: [{ sku: 'TEE-S', locationId: ids.sz, quantity: 3 }] });
    await move(root, { action: 'release', lines: [{ sku: 'TEE-S', locationId: ids.sz, quantity: 1 }] });
    let l = await level('TEE-S', ids.sz);
    assert.deepEqual([l.available, l.onHand, l.committed], [12, 12, 0]);

    const tooMuch = await move(root, { action: 'commit', lines: [{ sku: 'TEE-S', locationId: ids.sz, quantity: 13 }] });
    assert.equal(tooMuch.status, 422);
    assert.equal(tooMuch.body.error.code, 'inventory_rejected');
    assert.equal(tooMuch.body.error.details.state, 'available');
    const shipUncommitted = await move(root, { action: 'ship', lines: [{ sku: 'TEE-S', locationId: ids.sz, quantity: 1 }] });
    assert.equal(shipUncommitted.status, 422);
    l = await level('TEE-S', ids.sz);
    assert.equal(l.available, 12);
  });

  it('applies multi-line movements atomically', async () => {
    const res = await move(root, {
      action: 'commit',
      lines: [
        { sku: 'TEE-S', locationId: ids.sz, quantity: 2 },
        { sku: 'TEE-M', locationId: ids.sz, quantity: 1 },
      ],
    });
    assert.equal(res.status, 422);
    const l = await level('TEE-S', ids.sz);
    assert.equal(l.committed, 0, 'first line must be rolled back');
  });

  it('transfers between locations and counts physical stock', async () => {
    const t = await move(root, {
      action: 'transfer',
      lines: [{ sku: 'TEE-S', locationId: ids.sz, toLocationId: ids.la, quantity: 2 }],
    });
    assert.equal(t.status, 201, JSON.stringify(t.body));
    assert.equal((await level('TEE-S', ids.la)).available, 2);

    await move(root, { action: 'commit', lines: [{ sku: 'TEE-S', locationId: ids.sz, quantity: 5 }] });
    // Count finds only 3 on the shelf while 5 are committed: available goes negative (reality wins).
    const c = await move(root, { action: 'count', lines: [{ sku: 'TEE-S', locationId: ids.sz, quantity: 3 }] });
    assert.equal(c.status, 201);
    const l = await level('TEE-S', ids.sz);
    assert.deepEqual([l.onHand, l.committed, l.available], [3, 5, -2]);
    // Restore a sane state for later tests.
    await move(root, { action: 'release', lines: [{ sku: 'TEE-S', locationId: ids.sz, quantity: 5 }] });
    await move(root, { action: 'receive', lines: [{ sku: 'TEE-S', locationId: ids.sz, quantity: 7 }] });

    const totals = (await root.get('/v1/inventory/skus/TEE-S')).body.totals;
    assert.deepEqual([totals.available, totals.onHand], [12, 12]);
  });

  it('never over-commits under concurrent requests', async () => {
    await move(root, { action: 'receive', lines: [{ sku: 'TEE-M', locationId: ids.la, quantity: 5 }] });
    const results = await Promise.all(
      Array.from({ length: 12 }, () =>
        move(root, { action: 'commit', lines: [{ sku: 'TEE-M', locationId: ids.la, quantity: 1 }] }),
      ),
    );
    assert.equal(results.filter((r) => r.status === 201).length, 5);
    assert.equal(results.filter((r) => r.status === 422).length, 7);
    const l = await level('TEE-M', ids.la);
    assert.deepEqual([l.available, l.committed, l.onHand], [0, 5, 5]);
  });

  it('creates a missing level row safely when concurrent requests race for it', async () => {
    const hk = await root.post('/v1/locations', { code: 'HK', name: 'Hong Kong' });
    const results = await Promise.all(
      Array.from({ length: 10 }, () =>
        move(root, { action: 'receive', lines: [{ sku: 'TEE-M', locationId: hk.body.id, quantity: 1 }] }),
      ),
    );
    assert.deepEqual(results.map((r) => r.status), Array(10).fill(201));
    assert.equal((await level('TEE-M', hk.body.id)).onHand, 10);
  });

  it('rejects movements on unknown SKUs, archived locations and bad lines', async () => {
    const res = await move(root, {
      action: 'transfer',
      lines: [
        { sku: 'NOPE', locationId: ids.sz, quantity: 1 },
        { sku: 'TEE-S', locationId: ids.sz, quantity: 1 },
      ],
    });
    assert.equal(res.status, 422);
    assert.equal(res.body.error.details.lines.length, 3);
    const archive = await root.post(`/v1/locations/${ids.la}/archive`);
    assert.equal(archive.status, 409, 'location with stock cannot be archived');
  });

  it('replays the ledger to exactly the current levels', async () => {
    const res = await root.get('/v1/inventory/verify');
    assert.equal(res.body.ok, true, JSON.stringify(res.body.mismatches));
    assert.ok(res.body.checkedLevels >= 3);

    // Tamper with a level directly: verification must catch it.
    const { DATABASE } = await import('../src/db/database.js');
    const kysely = app.get(DATABASE);
    await sql`UPDATE inventory_levels SET available = available + 1, on_hand = on_hand + 1 LIMIT 1`.execute(kysely);
    const bad = await root.get('/v1/inventory/verify');
    assert.equal(bad.body.ok, false);
    await sql`UPDATE inventory_levels SET available = available - 1, on_hand = on_hand - 1 LIMIT 1`.execute(kysely);
    assert.equal((await root.get('/v1/inventory/verify')).body.ok, true);
  });

  it('lists movements by SKU and reference', async () => {
    const res = await root.get('/v1/inventory/movements?referenceType=purchase_order&referenceId=PO-1');
    assert.equal(res.body.total, 1);
    assert.equal(res.body.data[0].action, 'incoming');
    const bySku = await root.get('/v1/inventory/movements?sku=TEE-M&pageSize=100');
    assert.ok(bySku.body.data.every((m: any) => m.changes.some((c: any) => c.sku === 'TEE-M')));
    const levels = await root.get(`/v1/inventory/levels?locationId=${ids.la}`);
    assert.deepEqual(levels.body.data.map((l: any) => l.sku).sort(), ['TEE-M', 'TEE-S']);
  });
});

describe('idempotency', () => {
  it('applies a retried movement exactly once and replays the response', async () => {
    const body = { action: 'receive', lines: [{ sku: 'TEE-M', locationId: ids.sz, quantity: 3 }] };
    const first = await move(root, body, 'recv-001');
    const second = await move(root, body, 'recv-001');
    assert.equal(first.status, 201);
    assert.equal(second.status, 201);
    assert.equal(second.headers['idempotent-replayed'], 'true');
    assert.equal(second.body.id, first.body.id);
    assert.equal((await level('TEE-M', ids.sz)).onHand, 3);

    const different = await move(root, { ...body, lines: [{ ...body.lines[0], quantity: 4 }] }, 'recv-001');
    assert.equal(different.status, 422);
    assert.equal(different.body.error.code, 'idempotency_key_reused');
  });

  it('replays stored client errors and scopes keys per caller', async () => {
    const bad = { action: 'ship', lines: [{ sku: 'TEE-M', locationId: ids.sz, quantity: 99 }] };
    const a = await move(root, bad, 'ship-err');
    const b = await move(root, bad, 'ship-err');
    assert.equal(a.status, 422);
    assert.equal(b.status, 422);
    assert.equal(b.headers['idempotent-replayed'], 'true');

    const token = await root.post('/v1/api-tokens', { name: 'wms', permissions: ['inventory.read', 'inventory.write'] });
    const wms = new Client(base, token.body.token);
    const body = { action: 'receive', lines: [{ sku: 'TEE-M', locationId: ids.sz, quantity: 1 }] };
    const r = await move(wms, body, 'recv-001'); // same key as root used, different caller
    assert.equal(r.status, 201);
    assert.equal(r.headers['idempotent-replayed'], undefined);
  });

  it('works on other write endpoints too', async () => {
    const body = { code: 'IDEM-1', name: 'Idempotent product' };
    const a = await root.req('POST', '/v1/products', body, { 'idempotency-key': 'prod-1' });
    const b = await root.req('POST', '/v1/products', body, { 'idempotency-key': 'prod-1' });
    assert.equal(a.status, 201);
    assert.equal(b.status, 201);
    assert.equal(a.body.id, b.body.id);
  });
});

describe('prices', () => {
  it('sets variant prices with validation', async () => {
    const bad = await root.put(`/v1/variants/${ids.variantS}/prices`, {
      prices: [{ currency: 'usd', amount: '19.99', compareAtAmount: '9.99' }],
    });
    assert.equal(bad.status, 422);
    const ok = await root.put(`/v1/variants/${ids.variantS}/prices`, {
      prices: [
        { currency: 'usd', amount: '19.99', compareAtAmount: '29.99' },
        { currency: 'CNY', amount: 139 },
      ],
    });
    assert.equal(ok.status, 200, JSON.stringify(ok.body));
    assert.deepEqual(
      ok.body.map((p: any) => [p.currency, p.amount, p.compareAtAmount]),
      [['CNY', '139.00', null], ['USD', '19.99', '29.99']],
    );
    const replaced = await root.put(`/v1/variants/${ids.variantS}/prices`, { prices: [{ currency: 'USD', amount: '18' }] });
    assert.deepEqual(replaced.body.map((p: any) => p.currency), ['USD']);
  });

  it('batch-updates prices all-or-nothing', async () => {
    const bad = await root.post('/v1/prices/batch', {
      items: [
        { sku: 'TEE-S', currency: 'USD', amount: '17' },
        { sku: 'NOPE', currency: 'USD', amount: '1' },
      ],
    });
    assert.equal(bad.status, 422);
    assert.equal((await root.get(`/v1/variants/${ids.variantS}/prices`)).body[0].amount, '18.00');
    const ok = await root.post('/v1/prices/batch', {
      items: [
        { sku: 'TEE-S', currency: 'USD', amount: '17' },
        { sku: 'TEE-M', currency: 'USD', amount: '17.5' },
      ],
    });
    assert.equal(ok.body.updated, 2);
    const list = (await root.get('/v1/prices?sku=TEE&currency=USD')).body;
    assert.deepEqual(list.data.map((p: any) => [p.sku, p.amount]), [['TEE-M', '17.50'], ['TEE-S', '17.00']]);
  });

  it('shows prices and stock on the product, but keeps them out of published snapshots', async () => {
    const p = (await root.get(`/v1/products/${ids.product}`)).body;
    const s = p.variants.find((v: any) => v.sku === 'TEE-S');
    assert.equal(s.prices[0].amount, '17.00');
    assert.equal(s.inventory.available, 12);
    const pub = await root.post(`/v1/products/${ids.product}/publish`, { lockVersion: p.lockVersion });
    assert.equal(pub.status, 201, JSON.stringify(pub.body));
    const snap = (await root.get(`/v1/products/${ids.product}/published`)).body;
    assert.equal(snap.variants[0].prices, undefined);
    assert.equal(snap.variants[0].inventory, undefined);
  });
});

describe('permissions', () => {
  it('lets the warehouse role move stock but not edit prices or products', async () => {
    const roles = (await root.get('/v1/roles')).body;
    const warehouse = roles.find((r: any) => r.code === 'warehouse');
    assert.ok(warehouse, 'warehouse preset role exists');
    await root.post('/v1/users', { username: 'whouse', displayName: 'WH', password: 'Wh12345678', roleIds: [warehouse.id] });
    const wh = new Client(base);
    await wh.login('whouse', 'Wh12345678');
    const r = await move(wh, { action: 'receive', lines: [{ sku: 'TEE-S', locationId: ids.sz, quantity: 1 }] });
    assert.equal(r.status, 201);
    assert.equal(r.body.actor.name, 'whouse');
    assert.equal((await wh.put(`/v1/variants/${ids.variantS}/prices`, { prices: [] })).status, 403);
    assert.equal((await wh.post('/v1/locations', { code: 'X', name: 'X' })).status, 403);
  });

  it('grants newly introduced permissions to preset roles on upgrade without undoing edits', async () => {
    const { DATABASE } = await import('../src/db/database.js');
    const { RolesService } = await import('../src/roles/roles.service.js');
    const db = app.get(DATABASE);
    // Simulate an M1 install: inventory permissions unknown, readonly role as shipped in M1,
    // and an admin who removed catalog.write from the editor role.
    await sql`UPDATE settings SET value = ${JSON.stringify([
      'catalog.read', 'catalog.write', 'catalog.publish', 'catalog.structure', 'sync.operate',
      'users.manage', 'roles.manage', 'tokens.manage', 'audit.read', 'settings.manage',
    ])} WHERE \`key\` = '_known_permissions'`.execute(db);
    await sql`UPDATE roles SET permissions = '["catalog.read"]' WHERE code = 'readonly'`.execute(db);
    await sql`UPDATE roles SET permissions = '["catalog.publish","catalog.read"]' WHERE code = 'editor'`.execute(db);

    await app.get(RolesService).ensurePresets();
    const roles = (await root.get('/v1/roles')).body;
    const perms = (code: string) => roles.find((r: any) => r.code === code).permissions;
    assert.deepEqual(perms('readonly'), ['catalog.read', 'collections.read', 'inventory.read', 'orders.read', 'purchasing.read']);
    assert.deepEqual(perms('editor'), ['catalog.publish', 'catalog.read', 'collections.read', 'collections.write', 'inventory.read', 'pricing.write', 'purchasing.read', 'purchasing.write']);
    assert.ok(perms('admin').includes('inventory.locations'));
  });
});
