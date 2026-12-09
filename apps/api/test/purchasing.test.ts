import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import type { INestApplication } from '@nestjs/common';
import { Client, resetDatabase, startApp, testEnv } from './helpers.js';

testEnv();

let app: INestApplication;
let root: Client;
let base: string;
const ids: Record<string, string> = {};

async function level(sku: string) {
  const r = await root.get(`/v1/inventory/skus/${sku}`);
  return r.body.locations.find((l: any) => l.location.id === ids.loc) ?? { available: 0, onHand: 0, incoming: 0 };
}

before(async () => {
  await resetDatabase();
  ({ app, base } = await startApp());
  root = new Client(base);
  await root.login('admin', 'Kestrel7413');
  ids.loc = (await root.post('/v1/locations', { code: 'WH1', name: 'Warehouse 1', priority: 10 })).body.id;
  for (const sku of ['MUG-1', 'CUP-1', 'BOWL-1']) {
    const p = await root.post('/v1/products', { code: sku.split('-')[0], name: sku });
    await root.post(`/v1/products/${p.body.id}/variants`, { sku });
  }
});

after(async () => {
  await app?.close();
});

describe('purchasing', () => {
  it('keeps a supplier file', async () => {
    const s = await root.post('/v1/suppliers', { code: 'ACME', name: 'Acme Ceramics', currency: 'cny', leadTimeDays: 14, email: 'sales@acme.example' });
    assert.equal(s.status, 201, JSON.stringify(s.body));
    assert.equal(s.body.currency, 'CNY');
    ids.supplier = s.body.id;
    assert.equal((await root.post('/v1/suppliers', { code: 'ACME', name: 'Again', currency: 'CNY' })).status, 409);
    assert.equal((await root.get('/v1/suppliers?q=ceramics')).body.total, 1);
    assert.equal((await root.patch(`/v1/suppliers/${ids.supplier}`, { phone: '021-1234' })).body.phone, '021-1234');
  });

  it('drafts a purchase order and validates its lines', async () => {
    assert.equal((await root.post('/v1/purchase-orders', { supplierId: ids.supplier, lines: [{ sku: 'NOPE', quantity: 1 }] })).status, 422);
    assert.equal((await root.post('/v1/purchase-orders', { supplierId: ids.supplier, lines: [{ sku: 'MUG-1', quantity: 1 }, { sku: 'MUG-1', quantity: 2 }] })).status, 422);
    const po = await root.post('/v1/purchase-orders', {
      supplierId: ids.supplier,
      expectedAt: '2026-12-20',
      lines: [
        { sku: 'MUG-1', quantity: 10, unitCost: '3.5' },
        { sku: 'CUP-1', quantity: 5, unitCost: '2.00' },
      ],
    });
    assert.equal(po.status, 201, JSON.stringify(po.body));
    assert.match(po.body.number, /^PO-\d{6}-001$/);
    assert.equal(po.body.status, 'draft');
    assert.equal(po.body.currency, 'CNY');
    assert.equal(po.body.totalCost, '45.00');
    assert.equal((await level('MUG-1')).incoming, 0, 'a draft books nothing');
    ids.po = po.body.id;
    assert.equal((await root.post(`/v1/purchase-orders/${ids.po}/receive`, { lines: [{ sku: 'MUG-1', quantity: 1 }] })).status, 422, 'order first');
  });

  it('ordering records incoming stock', async () => {
    const cur = (await root.get(`/v1/purchase-orders/${ids.po}`)).body;
    const o = await root.post(`/v1/purchase-orders/${ids.po}/order`, { lockVersion: cur.lockVersion });
    assert.equal(o.status, 200, JSON.stringify(o.body));
    assert.equal(o.body.status, 'ordered');
    assert.equal((await level('MUG-1')).incoming, 10);
    assert.equal((await level('CUP-1')).incoming, 5);
    assert.equal((await root.post(`/v1/purchase-orders/${ids.po}/order`, { lockVersion: o.body.lockVersion })).status, 422);
  });

  it('receives in parts, never more than is open', async () => {
    const r = await root.post(`/v1/purchase-orders/${ids.po}/receive`, { lines: [{ sku: 'MUG-1', quantity: 4 }], note: 'first pallet' });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.status, 'partially_received');
    const mug = await level('MUG-1');
    assert.deepEqual([mug.onHand, mug.available, mug.incoming], [4, 4, 6]);
    assert.equal(r.body.receipts.length, 1);
    assert.ok(r.body.receipts[0].movementId);
    const over = await root.post(`/v1/purchase-orders/${ids.po}/receive`, { lines: [{ sku: 'MUG-1', quantity: 7 }] });
    assert.equal(over.status, 422);
    assert.match(over.body.error.message, /only 6 still to arrive/);
  });

  it('changes an ordered purchase order through incoming, within what arrived', async () => {
    const cur = (await root.get(`/v1/purchase-orders/${ids.po}`)).body;
    const mugLine = cur.lines.find((l: any) => l.sku === 'MUG-1');
    const cupLine = cur.lines.find((l: any) => l.sku === 'CUP-1');
    const tooLow = await root.patch(`/v1/purchase-orders/${ids.po}`, { lockVersion: cur.lockVersion, lines: [{ id: mugLine.id, sku: 'MUG-1', quantity: 3 }, { id: cupLine.id, sku: 'CUP-1', quantity: 5 }] });
    assert.equal(tooLow.status, 422);
    const upd = await root.patch(`/v1/purchase-orders/${ids.po}`, {
      lockVersion: cur.lockVersion,
      lines: [
        { id: mugLine.id, sku: 'MUG-1', quantity: 12, unitCost: '3.50' },
        { sku: 'BOWL-1', quantity: 2 },
      ],
    });
    assert.equal(upd.status, 200, JSON.stringify(upd.body));
    assert.equal((await level('MUG-1')).incoming, 8);
    assert.equal((await level('CUP-1')).incoming, 0, 'removed line released');
    assert.equal((await level('BOWL-1')).incoming, 2);
    const stale = await root.patch(`/v1/purchase-orders/${ids.po}`, { lockVersion: cur.lockVersion, note: 'x' });
    assert.equal(stale.status, 409);
  });

  it('completes when everything arrived', async () => {
    const r = await root.post(`/v1/purchase-orders/${ids.po}/receive`, { lines: [{ sku: 'MUG-1', quantity: 8 }, { sku: 'BOWL-1', quantity: 2 }] });
    assert.equal(r.body.status, 'received');
    assert.ok(r.body.closedAt);
    const mug = await level('MUG-1');
    assert.deepEqual([mug.onHand, mug.incoming], [12, 0]);
    assert.equal((await root.post(`/v1/purchase-orders/${ids.po}/cancel`, {})).status, 422);
    const list = await root.get('/v1/purchase-orders?status=received');
    assert.equal(list.body.data[0].receivedQuantity, 14);
  });

  it('cancels: what has not arrived leaves incoming, received stock stays', async () => {
    const po = (await root.post('/v1/purchase-orders', { supplierId: ids.supplier, lines: [{ sku: 'CUP-1', quantity: 10 }] })).body;
    const o = (await root.post(`/v1/purchase-orders/${po.id}/order`, { lockVersion: po.lockVersion })).body;
    await root.post(`/v1/purchase-orders/${po.id}/receive`, { lines: [{ lineId: o.lines[0].id, quantity: 3 }] });
    const c = await root.post(`/v1/purchase-orders/${po.id}/cancel`, { note: 'supplier short' });
    assert.equal(c.body.status, 'cancelled');
    const cup = await level('CUP-1');
    assert.deepEqual([cup.onHand, cup.incoming], [3, 0]);
    assert.match(c.body.note, /supplier short/);
  });

  it('still receives when incoming was lowered by hand meanwhile', async () => {
    const po = (await root.post('/v1/purchase-orders', { supplierId: ids.supplier, lines: [{ sku: 'BOWL-1', quantity: 5 }] })).body;
    await root.post(`/v1/purchase-orders/${po.id}/order`, { lockVersion: po.lockVersion });
    await root.post('/v1/inventory/movements', { action: 'incoming', lines: [{ sku: 'BOWL-1', locationId: ids.loc, quantity: -4 }] });
    const r = await root.post(`/v1/purchase-orders/${po.id}/receive`, { lines: [{ sku: 'BOWL-1', quantity: 5 }] });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    const bowl = await level('BOWL-1');
    assert.deepEqual([bowl.onHand, bowl.incoming], [7, 0]);
  });

  it('lets the warehouse receive but not edit; preset roles get the new permissions', async () => {
    const roles = (await root.get('/v1/roles')).body as any[];
    const perms = (code: string) => roles.find((r) => r.code === code).permissions as string[];
    assert.ok(perms('editor').includes('purchasing.write'));
    assert.ok(perms('readonly').includes('purchasing.read'));
    assert.ok(!perms('sync_operator').includes('purchasing.write'));
    const wh = roles.find((r) => r.code === 'warehouse');
    await root.post('/v1/users', { username: 'wh2', displayName: 'WH', password: 'Wh12345678x', roleIds: [wh.id] });
    const w = new Client(base);
    await w.login('wh2', 'Wh12345678x');
    const po = (await root.post('/v1/purchase-orders', { supplierId: ids.supplier, lines: [{ sku: 'MUG-1', quantity: 2 }] })).body;
    await root.post(`/v1/purchase-orders/${po.id}/order`, { lockVersion: po.lockVersion });
    assert.equal((await w.get(`/v1/purchase-orders/${po.id}`)).status, 200);
    assert.equal((await w.post(`/v1/purchase-orders/${po.id}/receive`, { lines: [{ sku: 'MUG-1', quantity: 2 }] })).status, 200);
    assert.equal((await w.post('/v1/purchase-orders', { supplierId: ids.supplier })).status, 403);
  });
});
