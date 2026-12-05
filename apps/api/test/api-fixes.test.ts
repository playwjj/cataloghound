import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import type { INestApplication } from '@nestjs/common';
import { Client, resetDatabase, startApp, testEnv, waitJob } from './helpers.js';

/**
 * Regression tests for the API audit fix batch:
 * A) read-endpoint permission gates, B) OpenAPI document correctness and
 * docs access control, C) error/list contract consistency.
 */
testEnv();

let app: INestApplication;
let root: Client;
let base: string;
const ids: Record<string, string> = {};

async function makeUser(username: string, roleIds: string[]) {
  const u = await root.post('/v1/users', {
    username,
    displayName: username,
    password: 'Tulip48213',
    roleIds,
  });
  assert.equal(u.status, 201, JSON.stringify(u.body));
  const c = new Client(base);
  await c.login(username, 'Tulip48213');
  return c;
}

async function makeRole(code: string, permissions: string[]) {
  const r = await root.post('/v1/roles', { code, name: code, permissions });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  return r.body.id as string;
}

let editor: Client;
let syncer: Client;
let admin2: Client;
let reader: Client;
let stocker: Client;
let readToken: Client;
let settingsToken: Client;

before(async () => {
  await resetDatabase();
  ({ app, base } = await startApp());
  root = new Client(base);
  await root.login('admin', 'Kestrel7413');
  const roles = (await root.get('/v1/roles')).body;
  const roleId = (code: string) => roles.find((r: any) => r.code === code).id;
  editor = await makeUser('editor1', [roleId('editor')]);
  syncer = await makeUser('syncer', [roleId('sync_operator')]);
  admin2 = await makeUser('admin2', [roleId('super_admin')]);
  reader = await makeUser('reader', [await makeRole('fix_reader', ['catalog.read'])]);
  stocker = await makeUser('stocker', [await makeRole('fix_stocker', ['inventory.read'])]);

  const t1 = await root.post('/v1/api-tokens', { name: 'fix-read', permissions: ['catalog.read'] });
  assert.equal(t1.status, 201, JSON.stringify(t1.body));
  readToken = new Client(base, t1.body.token);
  const t2 = await root.post('/v1/api-tokens', { name: 'fix-settings', permissions: ['settings.manage'] });
  assert.equal(t2.status, 201, JSON.stringify(t2.body));
  settingsToken = new Client(base, t2.body.token);

  const loc = await root.post('/v1/locations', { code: 'WH', name: 'Warehouse' });
  ids.location = loc.body.id;
  const p = await root.post('/v1/products', { code: 'MUG', name: 'Mug' });
  ids.product = p.body.id;
  const v = await root.post(`/v1/products/${ids.product}/variants`, { sku: 'MUG-1' });
  ids.variant = v.body.id;
});

after(async () => {
  await app?.close();
});

describe('A-1 settings visibility', () => {
  it('gives the full settings (incl. the two-factor policy) to settings managers', async () => {
    const s = await root.get('/v1/settings');
    assert.equal(s.status, 200);
    assert.ok('twoFactor' in s.body);
    const st = await settingsToken.get('/v1/settings');
    assert.equal(st.status, 200);
    assert.ok('twoFactor' in st.body);
  });

  it('gives everyone else the display subset without the security policy', async () => {
    for (const c of [editor, reader, readToken]) {
      const s = await c.get('/v1/settings');
      assert.equal(s.status, 200, JSON.stringify(s.body));
      assert.ok(!('twoFactor' in s.body), 'twoFactor policy must not leak');
      assert.equal(typeof s.body.timezone, 'string');
      assert.equal(typeof s.body.defaultCurrency, 'string');
      assert.equal(typeof s.body.completenessThreshold, 'number');
    }
  });
});

describe('A-2 stats and dashboard agree', () => {
  it('dashboard is 403 (not an empty 200) when no section is visible', async () => {
    for (const c of [reader, readToken]) {
      const d = await c.get('/v1/dashboard');
      assert.equal(d.status, 403, JSON.stringify(d.body));
      assert.equal(d.body.error.code, 'forbidden');
      assert.ok(Array.isArray(d.body.error.details.missing));
    }
  });

  it('stats requires catalog.read just like the counts it returns', async () => {
    assert.equal((await stocker.get('/v1/stats')).status, 403);
    assert.equal((await readToken.get('/v1/stats')).status, 200);
    // The inventory-only user still gets a dashboard: it has a section.
    const d = await stocker.get('/v1/dashboard');
    assert.equal(d.status, 200);
    assert.ok(d.body.inventory);
    assert.equal(d.body.orders, undefined);
  });
});

describe('A-3 job file downloads', () => {
  it('only the creator or an admin-level identity can download an export file', async () => {
    const res = await root.post('/v1/exports', { entity: 'products' });
    assert.equal(res.status, 201, JSON.stringify(res.body));
    const job = await waitJob(root, res.body.id);
    assert.equal(job.status, 'succeeded', JSON.stringify(job));

    assert.equal((await root.get(`/v1/jobs/${job.id}/file`)).status, 200);
    // A sync operator can see the job but not download someone else's export.
    assert.equal((await syncer.get(`/v1/jobs/${job.id}`)).status, 200);
    const denied = await syncer.get(`/v1/jobs/${job.id}/file`);
    assert.equal(denied.status, 404);
    // An admin-level non-creator can.
    assert.equal((await admin2.get(`/v1/jobs/${job.id}/file`)).status, 200);
    // Users who cannot even see the job get the same 404 everywhere.
    assert.equal((await editor.get(`/v1/jobs/${job.id}`)).status, 404);
    assert.equal((await editor.get(`/v1/jobs/${job.id}/file`)).status, 404);
  });
});

describe('C-9 role validation details', () => {
  it('names the unknown role ids in details', async () => {
    const roles = (await root.get('/v1/roles')).body;
    const editorId = roles.find((r: any) => r.code === 'editor').id;
    const res = await root.post('/v1/users', {
      username: 'badroles',
      displayName: 'Bad',
      password: 'Tulip48213',
      roleIds: [editorId, '01ZZZZZZZZZZZZZZZZZZZZZZZZ'],
    });
    assert.equal(res.status, 422, JSON.stringify(res.body));
    assert.deepEqual(res.body.error.details.roleIds, ['01ZZZZZZZZZZZZZZZZZZZZZZZZ']);
  });
});

describe('C-10 quantity and amount leniency is aligned', () => {
  it('accepts an integer string for movement quantity, still rejects non-integers', async () => {
    const ok = await root.post('/v1/inventory/movements', {
      action: 'receive',
      lines: [{ sku: 'MUG-1', locationId: ids.location, quantity: '7' }],
    });
    assert.equal(ok.status, 201, JSON.stringify(ok.body));
    const sku = await root.get('/v1/inventory/skus/MUG-1');
    assert.equal(sku.body.totals.available, 7);
    for (const bad of ['7.5', 'seven', true]) {
      const res = await root.post('/v1/inventory/movements', {
        action: 'receive',
        lines: [{ sku: 'MUG-1', locationId: ids.location, quantity: bad }],
      });
      assert.equal(res.status, 422, `quantity ${JSON.stringify(bad)}: ${JSON.stringify(res.body)}`);
    }
    const numeric = await root.post('/v1/inventory/movements', {
      action: 'receive',
      lines: [{ sku: 'MUG-1', locationId: ids.location, quantity: 3 }],
    });
    assert.equal(numeric.status, 201);
  });

  it('keeps accepting JSON numbers for money amounts (documented behaviour)', async () => {
    const res = await root.put(`/v1/variants/${ids.variant}/prices`, {
      prices: [{ currency: 'USD', amount: 12.5 }],
    });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.equal(res.body[0].amount, '12.50');
  });
});

describe('C-8 malformed request bodies', () => {
  it('answers 400 invalid_json for broken JSON, not a 422 with parser fragments', async () => {
    const res = await fetch(`${base}/v1/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{oops',
    });
    assert.equal(res.status, 400);
    const body = (await res.json()) as any;
    assert.equal(body.error.code, 'invalid_json');
  });

  it('answers 400 invalid_json for a form-encoded body on a JSON route', async () => {
    const login = await fetch(`${base}/v1/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ username: 'admin', password: 'Kestrel7413' }),
    });
    assert.equal(login.status, 200);
    const cookie = login.headers.get('set-cookie')!.split(';')[0]!;
    const res = await fetch(`${base}/v1/products`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', cookie },
      body: 'code=%zz&name=x',
    });
    assert.equal(res.status, 400);
    const body = (await res.json()) as any;
    assert.equal(body.error.code, 'invalid_json');
  });
});

describe('B docs gate and OpenAPI document', () => {
  it('requires authentication for the document and the UI by default', async () => {
    const anon = new Client(base);
    const res = await anon.get('/v1/openapi.json');
    assert.equal(res.status, 401);
    assert.equal(res.body.error.code, 'unauthorized');
    const ui = await fetch(`${base}/v1/docs`);
    assert.equal(ui.status, 401);
    assert.equal((await root.get('/v1/openapi.json')).status, 200);
    assert.equal((await readToken.get('/v1/openapi.json')).status, 200);
  });

  it('documents reality: opaque tokens, typed nullables, response schemas, permissions', async () => {
    const doc = (await root.get('/v1/openapi.json')).body;
    const bearer = doc.components.securitySchemes.bearer;
    assert.equal(bearer.bearerFormat, undefined);
    assert.equal(bearer.scheme, 'bearer');

    const schemas = doc.components.schemas;
    assert.equal(schemas.CreateProductDto.properties.brand.type, 'string');
    assert.equal(schemas.CreateProductDto.properties.brand.nullable, true);
    assert.equal(schemas.CreateVariantDto.properties.barcode.type, 'string');
    // No currency property anywhere may degrade to a bare object.
    for (const [name, s] of Object.entries<any>(schemas)) {
      const cur = s.properties?.currency;
      if (cur) assert.equal(cur.type, 'string', `${name}.currency`);
    }

    const paths = doc.paths;
    assert.ok(paths['/v1/products'].get.responses['200'].content, 'product list response schema');
    assert.ok(paths['/v1/jobs/{id}'].get.responses['200'].content, 'job response schema');
    assert.ok(paths['/v1/auth/login'].post.responses['200'].content, 'login response schema');
    assert.ok(paths['/v1/products'].get.responses['422'].content, 'error envelope on operations');
    assert.deepEqual(paths['/v1/settings'].put['x-required-permissions'], ['settings.manage']);
    assert.equal(paths['/v1/auth/login'].post['x-public'], true);
    assert.deepEqual(paths['/v1/stats'].get['x-required-permissions'], ['catalog.read']);

    let withSchema = 0;
    let total = 0;
    for (const item of Object.values<any>(paths)) {
      for (const op of Object.values<any>(item)) {
        total += 1;
        if (Object.entries(op.responses).some(([code, r]) => code.startsWith('2') && (r as any).content)) withSchema += 1;
      }
    }
    assert.ok(withSchema >= 90, `expected >=90 operations with response schemas, got ${withSchema}/${total}`);
  });
});

describe('C-11 list conventions', () => {
  it('paginates the data lists in one envelope', async () => {
    for (const name of ['Alpha', 'Beta', 'Gamma']) {
      const r = await root.post('/v1/categories', { code: name.toLowerCase(), name });
      assert.equal(r.status, 201, JSON.stringify(r.body));
    }
    const page1 = await root.get('/v1/categories?pageSize=2');
    assert.equal(page1.status, 200);
    assert.equal(page1.body.data.length, 2);
    assert.ok(page1.body.total >= 3);
    assert.equal(page1.body.page, 1);
    assert.equal(page1.body.pageSize, 2);
    const page2 = await root.get('/v1/categories?pageSize=2&page=2');
    assert.ok(page2.body.data.length >= 1);
    for (const path of ['/v1/locations', '/v1/attributes', '/v1/channels/connections']) {
      const res = await root.get(path);
      assert.equal(res.status, 200, path);
      assert.ok(Array.isArray(res.body.data), path);
      assert.equal(typeof res.body.total, 'number', path);
    }
  });

  it('keeps the small reference lists as bare arrays', async () => {
    for (const path of ['/v1/roles', '/v1/permissions', '/v1/api-tokens', '/v1/channels/platforms', '/v1/webhook-topics', '/v1/webhook-subscriptions']) {
      const res = await root.get(path);
      assert.equal(res.status, 200, path);
      assert.ok(Array.isArray(res.body), path);
    }
  });

  it('rejects unknown query parameters on both families', async () => {
    for (const path of [
      '/v1/categories?bogus=1',
      '/v1/locations?bogus=1',
      '/v1/attributes?bogus=1',
      '/v1/channels/connections?bogus=1',
      '/v1/roles?bogus=1',
      '/v1/api-tokens?bogus=1',
      '/v1/channels/platforms?bogus=1',
      '/v1/webhook-topics?bogus=1',
      '/v1/webhook-subscriptions?bogus=1',
    ]) {
      const res = await root.get(path);
      assert.equal(res.status, 422, path);
      assert.equal(res.body.error.code, 'validation_failed', path);
    }
  });

  it('sorts paginated lists by allow-listed keys and falls back otherwise', async () => {
    // Same convention as the pre-existing paginated lists: an unknown sort
    // key falls back to the default order instead of erroring.
    const asc = await root.get('/v1/locations?sort=code');
    assert.equal(asc.status, 200);
    assert.deepEqual(
      asc.body.data.map((l: any) => l.code),
      [...asc.body.data.map((l: any) => l.code)].sort(),
    );
    assert.equal((await root.get('/v1/locations?sort=bogus')).status, 200);
  });
});
