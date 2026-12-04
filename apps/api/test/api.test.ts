import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import type { INestApplication } from '@nestjs/common';
import { Client, resetDatabase, startApp, testEnv } from './helpers.js';

testEnv();

let app: INestApplication;
let base: string;
const admin = () => new Client(base);
let root: Client;

before(async () => {
  await resetDatabase();
  ({ app, base } = await startApp());
  root = admin();
  const res = await root.login('admin', 'Kestrel7413');
  assert.equal(res.status, 200);
});

after(async () => {
  await app?.close();
});

describe('auth', () => {
  it('health is public, everything else needs auth', async () => {
    const anon = new Client(base);
    assert.equal((await anon.get('/v1/health')).status, 200);
    const res = await anon.get('/v1/products');
    assert.equal(res.status, 401);
    assert.equal(res.body.error.code, 'unauthorized');
  });

  it('rejects bad credentials and returns the bootstrap admin profile', async () => {
    const c = new Client(base);
    const bad = await c.login('admin', 'wrong-password1');
    assert.equal(bad.status, 401);
    assert.equal(bad.body.error.code, 'invalid_credentials');
    const me = await root.get('/v1/auth/me');
    assert.equal(me.status, 200);
    assert.equal(me.body.username, 'admin');
    assert.deepEqual(me.body.permissions, ['*']);
  });

  it('rate-limits repeated login failures', async () => {
    const c = new Client(base);
    for (let i = 0; i < 5; i++) await c.login('nobody', 'wrong-password1');
    const res = await c.login('nobody', 'wrong-password1');
    assert.equal(res.status, 429);
  });

  it('validates request bodies with 422', async () => {
    const res = await root.post('/v1/attributes', { code: '', name: 'x', type: 'nope' });
    assert.equal(res.status, 422);
    assert.equal(res.body.error.code, 'validation_failed');
  });
});

describe('catalog', () => {
  const ids: Record<string, string> = {};

  it('builds attributes and a category tree with inherited templates', async () => {
    const material = await root.post('/v1/attributes', {
      code: 'material',
      name: 'Material',
      type: 'text',
      rules: { maxLength: 20 },
    });
    assert.equal(material.status, 201, JSON.stringify(material.body));
    const color = await root.post('/v1/attributes', {
      code: 'color',
      name: 'Color',
      type: 'enum_single',
      options: [
        { code: 'red', label: 'Red' },
        { code: 'blue', label: 'Blue' },
      ],
    });
    const weight = await root.post('/v1/attributes', {
      code: 'net_weight',
      name: 'Net weight',
      type: 'measure',
      unit: 'g',
      rules: { units: ['g', 'kg'], min: 0 },
    });
    const enumNoOptions = await root.post('/v1/attributes', { code: 'bad', name: 'Bad', type: 'enum_multi' });
    assert.equal(enumNoOptions.status, 422);
    ids.material = material.body.id;
    ids.color = color.body.id;
    ids.weight = weight.body.id;

    const apparel = await root.post('/v1/categories', { code: 'apparel', name: 'Apparel' });
    const shirts = await root.post('/v1/categories', {
      code: 'shirts',
      name: '衬衫',
      parentId: apparel.body.id,
    });
    assert.equal(shirts.body.depth, 1);
    ids.apparel = apparel.body.id;
    ids.shirts = shirts.body.id;

    assert.equal(
      (await root.put(`/v1/categories/${ids.apparel}/attributes`, {
        attributes: [{ attributeId: ids.material, required: true, weight: 2 }],
      })).status,
      200,
    );
    await root.put(`/v1/categories/${ids.shirts}/attributes`, {
      attributes: [
        { attributeId: ids.color, required: true },
        { attributeId: ids.weight, required: false },
      ],
    });
    const tpl = await root.get(`/v1/categories/${ids.shirts}/template`);
    assert.deepEqual(
      tpl.body.map((t: any) => t.attribute.code),
      ['material', 'color', 'net_weight'],
    );
    assert.equal(tpl.body[0].inheritedFrom, ids.apparel);

    // Cannot move a category under its own child.
    const cycle = await root.patch(`/v1/categories/${ids.apparel}`, { parentId: ids.shirts });
    assert.equal(cycle.status, 422);
  });

  it('validates attribute values against the template', async () => {
    const bad = await root.post('/v1/products', {
      code: 'SHIRT-001',
      name: '牛津纺衬衫',
      categoryId: ids.shirts,
      attributes: { color: 'green', material: 'x'.repeat(30), unknown: 1 },
    });
    assert.equal(bad.status, 422);
    assert.deepEqual(Object.keys(bad.body.error.details.attributes).sort(), ['color', 'material', 'unknown']);

    const ok = await root.post('/v1/products', {
      code: 'SHIRT-001',
      name: '牛津纺衬衫',
      brand: 'Hound',
      categoryId: ids.shirts,
      options: [
        { name: 'Size', values: ['S', 'M', 'L'] },
        { name: 'Color', values: ['White', 'Blue'] },
      ],
      attributes: { material: 'Cotton', net_weight: { amount: 0.3, unit: 'kg' } },
    });
    assert.equal(ok.status, 201, JSON.stringify(ok.body));
    assert.equal(ok.body.status, 'draft');
    assert.ok(ok.body.completeness < 100);
    assert.deepEqual(
      ok.body.attributes.find((a: any) => a.code === 'net_weight').value,
      { amount: 0.3, unit: 'kg' },
    );
    ids.product = ok.body.id;

    const dupCode = await root.post('/v1/products', { code: 'SHIRT-001', name: 'dup' });
    assert.equal(dupCode.status, 409);
  });

  it('enforces variants, unique SKUs and option combinations', async () => {
    const noOpts = await root.post(`/v1/products/${ids.product}/variants`, { sku: 'SH-001-S-W' });
    assert.equal(noOpts.status, 422);
    const v1 = await root.post(`/v1/products/${ids.product}/variants`, {
      sku: 'SH-001-S-W',
      optionValues: { Size: 'S', Color: 'White' },
    });
    assert.equal(v1.status, 201, JSON.stringify(v1.body));
    assert.equal(v1.body.title, 'S / White');
    ids.variant = v1.body.id;
    const dupSku = await root.post(`/v1/products/${ids.product}/variants`, {
      sku: 'SH-001-S-W',
      optionValues: { Size: 'M', Color: 'White' },
    });
    assert.equal(dupSku.status, 409);
    const dupCombo = await root.post(`/v1/products/${ids.product}/variants`, {
      sku: 'SH-001-S-W2',
      optionValues: { Size: 'S', Color: 'White' },
    });
    assert.equal(dupCombo.status, 409);
    await root.post(`/v1/products/${ids.product}/variants`, {
      sku: 'SH-001-M-B',
      optionValues: { Size: 'M', Color: 'Blue' },
    });
    const bySku = await root.get('/v1/variants/by-sku/SH-001-M-B');
    assert.equal(bySku.body.productId, ids.product);
  });

  it('blocks option changes that would orphan active variants', async () => {
    const p = (await root.get(`/v1/products/${ids.product}`)).body;
    const res = await root.patch(`/v1/products/${ids.product}`, {
      lockVersion: p.lockVersion,
      options: [{ name: 'Size', values: ['S', 'M'] }],
    });
    assert.equal(res.status, 422);
    assert.deepEqual(res.body.error.details.skus.sort(), ['SH-001-M-B', 'SH-001-S-W']);
  });

  it('publishes snapshots only when required data is present', async () => {
    let p = (await root.get(`/v1/products/${ids.product}`)).body;
    const blocked = await root.post(`/v1/products/${ids.product}/publish`, { lockVersion: p.lockVersion });
    assert.equal(blocked.status, 422);
    assert.deepEqual(blocked.body.error.details.missing, ['attributes.color']);

    const saved = await root.patch(`/v1/products/${ids.product}`, {
      lockVersion: p.lockVersion,
      attributes: { color: 'blue' },
      description: '<p>Classic oxford shirt</p>',
    });
    assert.equal(saved.status, 200, JSON.stringify(saved.body));
    p = saved.body;

    const stale = await root.patch(`/v1/products/${ids.product}`, {
      lockVersion: p.lockVersion - 1,
      name: 'Overwrite attempt',
    });
    assert.equal(stale.status, 409);
    assert.equal(stale.body.error.code, 'version_conflict');

    const pub = await root.post(`/v1/products/${ids.product}/publish`, { lockVersion: p.lockVersion });
    assert.equal(pub.status, 201, JSON.stringify(pub.body));
    assert.equal(pub.body.status, 'published');
    assert.equal(pub.body.publishedVersion, 1);
    assert.equal(pub.body.hasUnpublishedChanges, false);

    // Draft edits do not leak into the published snapshot.
    await root.patch(`/v1/products/${ids.product}`, { lockVersion: pub.body.lockVersion, name: '牛津纺衬衫（新版）' });
    const snap = (await root.get(`/v1/products/${ids.product}/published`)).body;
    assert.equal(snap.name, '牛津纺衬衫');
    assert.equal(snap.versionNo, 1);
    assert.equal(snap.attributes.color, 'blue');
    assert.equal(snap.variants.length, 2);
    const draft = (await root.get(`/v1/products/${ids.product}`)).body;
    assert.equal(draft.hasUnpublishedChanges, true);

    const pub2 = await root.post(`/v1/products/${ids.product}/publish`, { lockVersion: draft.lockVersion });
    assert.equal(pub2.body.publishedVersion, 2);
    const versions = (await root.get(`/v1/products/${ids.product}/versions`)).body;
    assert.deepEqual(versions.map((v: any) => v.versionNo), [2, 1]);
    assert.equal((await root.get(`/v1/products/${ids.product}/versions/1`)).body.name, '牛津纺衬衫');
  });

  it('archives variants without freeing the SKU', async () => {
    const res = await root.post(`/v1/variants/${ids.variant}/archive`);
    assert.equal(res.body.status, 'archived');
    const reuse = await root.post(`/v1/products/${ids.product}/variants`, {
      sku: 'SH-001-S-W',
      optionValues: { Size: 'S', Color: 'White' },
    });
    assert.equal(reuse.status, 409);
    await root.post(`/v1/variants/${ids.variant}/restore`);
  });

  it('uploads media and counts the primary image in completeness', async () => {
    const before = (await root.get(`/v1/products/${ids.product}`)).body;
    const png = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
      'base64',
    );
    const form = new FormData();
    form.append('file', new Blob([png], { type: 'image/png' }), 'pixel.png');
    const up = await root.req('POST', '/v1/media', form);
    assert.equal(up.status, 201, JSON.stringify(up.body));
    const set = await root.put(`/v1/products/${ids.product}/media`, { items: [{ assetId: up.body.id }] });
    assert.equal(set.status, 200, JSON.stringify(set.body));
    assert.equal(set.body.media[0].isPrimary, true);
    assert.ok(set.body.completeness > before.completeness);
    const file = await fetch(`${base}${up.body.url}`, {
      headers: { cookie: (root as any).cookie },
    });
    assert.equal(file.status, 200);
    assert.equal(file.headers.get('content-type'), 'image/png');
  });

  it('searches by name (CJK), code and SKU, and filters by category subtree', async () => {
    await root.post('/v1/products', { code: 'MUG-01', name: 'Ceramic mug', brand: 'Other' });
    const cjk = (await root.get(`/v1/products?q=${encodeURIComponent('牛津')}`)).body;
    assert.deepEqual(cjk.data.map((p: any) => p.code), ['SHIRT-001']);
    const sku = (await root.get('/v1/products?q=SH-001-M')).body;
    assert.deepEqual(sku.data.map((p: any) => p.code), ['SHIRT-001']);
    const ft = (await root.get('/v1/products?q=ceramic')).body;
    assert.deepEqual(ft.data.map((p: any) => p.code), ['MUG-01']);
    const sub = (await root.get(`/v1/products?categoryId=${ids.apparel}`)).body;
    assert.equal(sub.total, 1);
    const all = (await root.get('/v1/products?sort=code&pageSize=1')).body;
    assert.equal(all.total, 2);
    assert.equal(all.data[0].code, 'MUG-01');
  });

  it('batch-updates products and reports per-item failures', async () => {
    const list = (await root.get('/v1/products')).body.data;
    const res = await root.post('/v1/products/batch-update', {
      ids: [...list.map((p: any) => p.id), 'missing-id'],
      brand: 'Hound Basics',
    });
    assert.equal(res.status, 201);
    assert.equal(res.body.updated, 2);
    assert.equal(res.body.failed, 1);
    const brands = (await root.get('/v1/products')).body.data.map((p: any) => p.brand);
    assert.deepEqual(brands, ['Hound Basics', 'Hound Basics']);
  });

  it('recomputes completeness when a template changes', async () => {
    const before = (await root.get(`/v1/products/${ids.product}`)).body.completeness;
    assert.equal(before, 100);
    const fit = await root.post('/v1/attributes', { code: 'fit', name: 'Fit', type: 'text' });
    await root.put(`/v1/categories/${ids.apparel}/attributes`, {
      attributes: [
        { attributeId: ids.material, required: true, weight: 2 },
        { attributeId: fit.body.id, required: false, weight: 5 },
      ],
    });
    const after = (await root.get(`/v1/products/${ids.product}`)).body;
    assert.ok(after.completeness < 100);
    assert.ok(after.missing.some((m: any) => m.field === 'attributes.fit'));
  });
});

describe('rbac, tokens and audit', () => {
  it('limits an editor to catalog work', async () => {
    const roles = (await root.get('/v1/roles')).body;
    const editor = roles.find((r: any) => r.code === 'editor');
    const created = await root.post('/v1/users', {
      username: 'alice',
      displayName: 'Alice',
      password: 'Ibis24680x',
      roleIds: [editor.id],
    });
    assert.equal(created.status, 201, JSON.stringify(created.body));
    assert.equal(created.body.mustChangePassword, true);

    const alice = new Client(base);
    assert.equal((await alice.login('alice', 'Ibis24680x', { raw: true })).status, 200);
    assert.equal((await alice.get('/v1/products')).body.error.code, 'password_change_required');
    assert.equal(
      (await alice.put('/v1/auth/password', { currentPassword: 'Ibis24680x', newPassword: 'Heron13579' })).status,
      204,
    );
    assert.equal((await alice.get('/v1/auth/me')).body.mustChangePassword, false);
    assert.equal((await alice.get('/v1/products')).status, 200);
    const denied = await alice.get('/v1/users');
    assert.equal(denied.status, 403);
    assert.deepEqual(denied.body.error.details.missing, ['users.manage']);
    assert.equal((await alice.post('/v1/attributes', { code: 'x', name: 'x', type: 'text' })).status, 403);

    // Disabling the user kills the session immediately.
    await root.patch(`/v1/users/${created.body.id}`, { isActive: false });
    assert.equal((await alice.get('/v1/products')).status, 401);
  });

  it('keeps at least one active super admin', async () => {
    const me = (await root.get('/v1/auth/me')).body;
    assert.equal((await root.patch(`/v1/users/${me.id}`, { isActive: false })).status, 422);
    assert.equal((await root.patch(`/v1/users/${me.id}`, { roleIds: [] })).status, 422);
  });

  it('issues scoped API tokens shown once, and revokes them', async () => {
    const created = await root.post('/v1/api-tokens', { name: 'erp', permissions: ['catalog.read'] });
    assert.equal(created.status, 201);
    assert.match(created.body.token, /^chk_/);
    const list = (await root.get('/v1/api-tokens')).body;
    assert.ok(!JSON.stringify(list).includes(created.body.token));

    const erp = new Client(base, created.body.token);
    assert.equal((await erp.get('/v1/products')).status, 200);
    assert.equal((await erp.post('/v1/products', { code: 'X-1', name: 'x' })).status, 403);
    assert.equal((await erp.post('/v1/api-tokens', { name: 'y', permissions: [] })).status, 403);

    assert.equal((await root.del(`/v1/api-tokens/${created.body.id}`)).status, 204);
    assert.equal((await erp.get('/v1/products')).status, 401);
  });

  it('records an append-only audit trail', async () => {
    const res = await root.get('/v1/audit-logs?action=product.&pageSize=100');
    assert.equal(res.status, 200);
    const actions = res.body.data.map((e: any) => e.action);
    assert.ok(actions.includes('product.created'));
    assert.ok(actions.includes('product.published'));
    const upd = res.body.data.find((e: any) => e.action === 'product.updated' && e.changes['attributes.color']);
    assert.deepEqual(upd.changes['attributes.color'], [null, 'blue']);
    assert.equal(upd.actorName, 'admin');
  });
});
