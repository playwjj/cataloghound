import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import type { INestApplication } from '@nestjs/common';
import { Client, resetDatabase, startApp, testEnv, waitJob } from './helpers.js';
import { AdapterRegistry } from '../src/channels/adapters.js';
import { FAKE_SECRET as SECRET, fakeAdapter, store } from './fake-channel.js';
import { SyncDispatcher } from '../src/sync/dispatcher.js';
import { applicableRules, evaluate, type ReadinessRule, type ReadinessSubject } from '../src/quality/readiness.js';
import { DATABASE } from '../src/db/database.js';

testEnv();

let app: INestApplication;
let base: string;
let root: Client;
const ids: Record<string, string> = {};

async function product(code: string, opts: { price?: string | null; description?: string; barcode?: string; categoryId?: string } = {}) {
  const p = await root.post('/v1/products', { code, name: code, description: opts.description, categoryId: opts.categoryId });
  assert.equal(p.status, 201, JSON.stringify(p.body));
  const v = await root.post(`/v1/products/${p.body.id}/variants`, { sku: `${code}-1`, barcode: opts.barcode });
  if (opts.price !== null) await root.put(`/v1/variants/${v.body.id}/prices`, { prices: [{ currency: 'USD', amount: opts.price ?? '10.00' }] });
  const fresh = (await root.get(`/v1/products/${p.body.id}`)).body;
  const pub = await root.post(`/v1/products/${p.body.id}/publish`, { lockVersion: fresh.lockVersion });
  assert.equal(pub.status, 201, JSON.stringify(pub.body));
  return { id: p.body.id as string, variantId: v.body.id as string };
}

async function push(productIds: string[]) {
  const res = await root.post(`/v1/channels/connections/${ids.conn}/sync/products`, { productIds });
  assert.equal(res.status, 201, JSON.stringify(res.body));
  const j = await waitJob(root, res.body.id, 30_000);
  assert.equal(j.status, 'succeeded', JSON.stringify(j));
  return j;
}

before(async () => {
  await resetDatabase();
  ({ app, base } = await startApp());
  app.get(AdapterRegistry).register(fakeAdapter);
  app.get(SyncDispatcher).onApplicationShutdown();
  root = new Client(base);
  await root.login('admin', 'Kestrel7413');
  const conn = await root.post('/v1/channels/connections', {
    platform: 'fakeshop',
    name: 'Fake store',
    settings: { url: 'https://fake.example' },
    credentials: { token: SECRET },
  });
  ids.conn = conn.body.id;
  await root.put(`/v1/channels/connections/${ids.conn}/sync-settings`, { currency: 'USD' });
});

after(async () => {
  await app?.close();
});

describe('readiness rules (unit)', () => {
  const subject = (patch: Partial<ReadinessSubject> = {}): ReadinessSubject => ({
    name: 'Tee',
    brand: null,
    description: '<p> </p>',
    categoryId: 'C2',
    categoryPath: ['C1', 'C2'],
    completeness: 60,
    imageCount: 0,
    variants: [{ id: 'v1', sku: 'T-1', barcode: null, weightGrams: 0 }, { id: 'v2', sku: 'T-2', barcode: '123', weightGrams: 200 }],
    prices: new Map([['v1', new Map([['USD', '10.00']])], ['v2', new Map([['USD', '0.00']])]]),
    ...patch,
  });
  const r = (check: ReadinessRule['check'], severity: ReadinessRule['severity'], extra: Partial<ReadinessRule> = {}): ReadinessRule => ({
    id: `${check}-${extra.categoryId ?? 'all'}`,
    categoryId: null,
    check,
    params: {},
    severity,
    enabled: true,
    ...extra,
  });

  it('reports each check with its severity; a block wins over warnings', () => {
    const out = evaluate(subject(), [r('title', 'block'), r('price', 'block'), r('description', 'warn'), r('images', 'warn', { params: { min: 2 } }), r('barcode', 'warn'), r('weight', 'warn'), r('brand', 'warn'), r('completeness', 'warn', { params: { min: 80 } })], { currency: 'USD' });
    assert.equal(out.status, 'blocked');
    const by = Object.fromEntries(out.issues.map((i) => [i.check, i]));
    assert.equal(by.title, undefined);
    assert.deepEqual(by.price!.detail!.skus, ['T-2'], 'a zero price counts as missing');
    assert.equal(by.description!.message, 'No description', 'markup alone is no description');
    assert.deepEqual(by.images!.detail, { min: 2, have: 0 });
    assert.deepEqual(by.barcode!.detail!.skus, ['T-1']);
    assert.deepEqual(by.weight!.detail!.skus, ['T-1']);
    assert.ok(by.brand);
    assert.ok(by.completeness);
    const warnOnly = evaluate(subject({ prices: new Map([['v1', new Map([['USD', '1']])], ['v2', new Map([['USD', '2']])]]) }), [r('price', 'block'), r('images', 'warn')], { currency: 'USD' });
    assert.equal(warnOnly.status, 'warning');
    assert.equal(evaluate(subject(), [r('price', 'block')], { currency: null }).issues[0]!.detail!.currency, null, 'no store currency');
  });

  it('lets the nearest category rule replace or switch off the general one', () => {
    const rules = [r('images', 'warn'), r('images', 'block', { categoryId: 'C1', params: { min: 3 } }), r('barcode', 'warn'), r('barcode', 'warn', { categoryId: 'C2', enabled: false })];
    const applied = applicableRules(rules, ['C1', 'C2']);
    assert.deepEqual(applied.map((x) => x.id), ['images-C1']);
    assert.deepEqual(applicableRules(rules, []).map((x) => x.id).sort(), ['barcode-all', 'images-all']);
    assert.equal(evaluate(subject(), rules, { currency: 'USD' }).status, 'blocked');
  });
});

describe('readiness through the API', () => {
  it('seeds the factory rules once, validates and replaces them, and resets', async () => {
    const rules = await root.get(`/v1/channels/connections/${ids.conn}/readiness-rules`);
    assert.equal(rules.status, 200);
    assert.deepEqual(rules.body.map((x: any) => [x.check, x.severity]), [['title', 'block'], ['variants', 'block'], ['price', 'block'], ['description', 'warn'], ['images', 'warn']]);
    const bad = await root.put(`/v1/channels/connections/${ids.conn}/readiness-rules`, { rules: [{ check: 'images', severity: 'warn', params: { min: 0 } }] });
    assert.equal(bad.status, 422);
    const dup = await root.put(`/v1/channels/connections/${ids.conn}/readiness-rules`, { rules: [{ check: 'title', severity: 'warn' }, { check: 'title', severity: 'block' }] });
    assert.equal(dup.status, 422);
    const cat = await root.post('/v1/categories', { code: 'shoes', name: 'Shoes' });
    ids.shoes = cat.body.id;
    const put = await root.put(`/v1/channels/connections/${ids.conn}/readiness-rules`, {
      rules: [
        { check: 'title', severity: 'block' },
        { check: 'price', severity: 'block' },
        { check: 'description', severity: 'warn' },
        { check: 'barcode', severity: 'block', categoryId: ids.shoes },
      ],
    });
    assert.equal(put.status, 200, JSON.stringify(put.body));
    assert.equal(put.body.length, 4);
    // Rules survive: not seeded again.
    assert.equal((await root.get(`/v1/channels/connections/${ids.conn}/readiness-rules`)).body.length, 4);
    const audit = await root.get('/v1/audit-logs?action=readiness.rules_updated');
    assert.ok(audit.body.data.length >= 1);
  });

  it('shows readiness per product, filters the product list, and follows changes', async () => {
    const ok = await product('OK', { description: 'Fine' });
    const warn = await product('WARN');
    const shoe = await product('SHOE', { description: 'x', categoryId: ids.shoes });
    const nop = await product('NOPRICE', { price: null, description: 'x' });
    Object.assign(ids, { ok: ok.id, warn: warn.id, shoe: shoe.id, nop: nop.id, nopVariant: nop.variantId });

    const r = await root.get(`/v1/products/${ids.nop}/readiness`);
    assert.equal(r.status, 200);
    assert.equal(r.body[0].connectionId, ids.conn);
    assert.equal(r.body[0].status, 'blocked');
    assert.equal(r.body[0].issues[0].check, 'price');

    const list = await root.get(`/v1/products?withReadiness=true&pageSize=50`);
    const status = (id: string) => list.body.data.find((p: any) => p.id === id).readiness[0].status;
    assert.deepEqual([status(ids.ok!), status(ids.warn!), status(ids.shoe!), status(ids.nop!)], ['ready', 'warning', 'blocked', 'blocked']);

    const blocked = await root.get(`/v1/products?readinessConnectionId=${ids.conn}&readiness=blocked`);
    assert.deepEqual(blocked.body.data.map((p: any) => p.code).sort(), ['NOPRICE', 'SHOE']);
    const notReady = await root.get(`/v1/products?readinessConnectionId=${ids.conn}&readiness=not_ready`);
    assert.deepEqual(notReady.body.data.map((p: any) => p.code).sort(), ['NOPRICE', 'SHOE', 'WARN']);
    assert.equal((await root.get('/v1/products?readiness=blocked')).status, 422, 'the filter needs a connection');

    // A price added later: the stored result is refreshed.
    await root.put(`/v1/variants/${ids.nopVariant}/prices`, { prices: [{ currency: 'USD', amount: '5.00' }] });
    const after = await root.get(`/v1/products?readinessConnectionId=${ids.conn}&readiness=blocked`);
    assert.deepEqual(after.body.data.map((p: any) => p.code), ['SHOE']);

    const summary = await root.get('/v1/readiness/summary');
    assert.deepEqual(summary.body.map((s: any) => [s.ready, s.warning, s.blocked]), [[2, 1, 1]]);

    // Changing the store currency re-evaluates the price check.
    await root.put(`/v1/channels/connections/${ids.conn}/sync-settings`, { currency: 'EUR' });
    const eur = await root.get(`/v1/products?readinessConnectionId=${ids.conn}&readiness=blocked&pageSize=50`);
    assert.equal(eur.body.total, 4);
    await root.put(`/v1/channels/connections/${ids.conn}/sync-settings`, { currency: 'USD' });
  });

  it('pre-checks pushes: blocked products never reach the channel and are reported with reasons', async () => {
    const shoeBlocked = await product('SHOE2', { categoryId: ids.shoes });
    const before = store.upserts;
    const j = await push([ids.ok!, shoeBlocked.id]);
    assert.equal(j.result.created, 1);
    assert.equal(j.result.blocked, 1);
    assert.equal(store.upserts, before + 1, 'only the ready product was sent');
    assert.equal(store.bySku('SHOE2-1'), undefined);
    assert.equal(j.result.blockedProducts.length, 1);
    assert.equal(j.result.blockedProducts[0].code, 'SHOE2');
    assert.deepEqual(j.result.blockedProducts[0].issues.map((i: any) => [i.check, i.severity]), [['barcode', 'block']]);
    const logs = (await root.get(`/v1/jobs/${j.id}/logs`)).body.map((l: any) => l.message).join('\n');
    assert.match(logs, /SHOE2: Blocked by readiness rules: No barcode for SHOE2-1/);
    const state = (await root.get(`/v1/products/${shoeBlocked.id}/channels`)).body;
    assert.match(state[0]?.lastError ?? '', /Blocked by readiness rules/);
  });

  it('notifies the job creator and lists open work in the inbox', async () => {
    // The scheduler keeps stored readiness current; tests run its pass by hand.
    await app.get(SyncDispatcher).tick();
    const inbox = await root.get('/v1/inbox');
    assert.equal(inbox.status, 200);
    const keys = inbox.body.todo.map((x: any) => x.key);
    assert.ok(keys.includes('readiness.blocked'), JSON.stringify(inbox.body));
    const blocked = inbox.body.todo.find((x: any) => x.key === 'readiness.blocked');
    assert.equal(blocked.data.connectionId, ids.conn);
    assert.match(blocked.link, /readiness=blocked/);
    assert.ok(inbox.body.unreadNotifications >= 1);
    const n = await root.get('/v1/notifications?unread=true');
    const partial = n.body.data.find((x: any) => x.kind === 'job.partial');
    assert.ok(partial, JSON.stringify(n.body.data));
    assert.equal(partial.data.jobType, 'sync.products.push');
    assert.equal(partial.severity, 'warning');
    const read = await root.post('/v1/notifications/read', { ids: [partial.id] });
    assert.equal(read.status, 200);
    assert.equal(read.body.marked, 1);
    assert.equal((await root.get('/v1/notifications?unread=true')).body.data.some((x: any) => x.id === partial.id), false);
    await root.post('/v1/notifications/read', { all: true });
    assert.equal((await root.get('/v1/inbox')).body.unreadNotifications, 0);

    // Someone else does not see the creator's notifications.
    const roles = (await root.get('/v1/roles')).body;
    await root.post('/v1/users', { username: 'viewer3', displayName: 'V', password: 'Tulip48213', roleIds: [roles.find((r: any) => r.code === 'readonly').id] });
    const viewer = new Client(base);
    await viewer.login('viewer3', 'Tulip48213');
    const theirs = await viewer.get('/v1/notifications');
    assert.equal(theirs.body.data.some((x: any) => x.kind.startsWith('job.')), false);
    const theirInbox = await viewer.get('/v1/inbox');
    assert.equal(theirInbox.body.todo.some((x: any) => x.key === 'conflicts'), false);
  });
});

describe('data health check', () => {
  it('reports problems without changing anything, and cleans up only what is confirmed', async () => {
    // Duplicate barcode, zero price, no category, unused media, a stale draft.
    await product('DUPA', { barcode: '4006381333931', description: 'x' });
    await product('DUPB', { barcode: '4006381333931', description: 'x' });
    await product('ZERO', { price: '0', description: 'x' });
    const form = new FormData();
    form.append('file', new Blob([Buffer.from('89504e470d0a1a0a44444444', 'hex')], { type: 'image/png' }), 'unused.png');
    const media = await root.req('POST', '/v1/media', form);
    assert.equal(media.status, 201, JSON.stringify(media.body));
    const draft = await root.post('/v1/products', { code: 'OLDDRAFT', name: 'Old draft' });
    const db = app.get(DATABASE) as any;
    await db.updateTable('products').set({ updated_at: new Date(Date.now() - 200 * 86400_000) }).where('id', '=', draft.body.id).execute();

    const h = await root.get('/v1/quality/health');
    assert.equal(h.status, 200, JSON.stringify(h.body));
    assert.equal(h.body.duplicateBarcodes.total, 1);
    assert.deepEqual(h.body.duplicateBarcodes.items[0].variants.map((v: any) => v.sku).sort(), ['DUPA-1', 'DUPB-1']);
    assert.ok(h.body.badPrices.items.some((p: any) => p.sku === 'ZERO-1' && p.amount === '0.00'));
    assert.ok(h.body.uncategorized.items.some((p: any) => p.code === 'DUPA'));
    assert.deepEqual(h.body.orphanMedia.items.map((m: any) => m.id), [media.body.id]);
    assert.deepEqual(h.body.staleDrafts.items.map((d: any) => d.code), ['OLDDRAFT']);
    assert.equal((await root.get('/v1/quality/health?staleDraftDays=365')).body.staleDrafts.total, 0);
    // Report only: nothing changed.
    assert.equal((await root.get(`/v1/products/${draft.body.id}`)).body.status, 'draft');

    const fix = await root.post('/v1/quality/fixes', { action: 'archive_drafts', ids: [draft.body.id, ids.ok] });
    assert.equal(fix.status, 200, JSON.stringify(fix.body));
    assert.equal(fix.body.done, 1);
    assert.deepEqual(fix.body.skipped, [ids.ok], 'a published product is not a stale draft');
    assert.equal((await root.get(`/v1/products/${draft.body.id}`)).body.status, 'archived');
    const m = await root.post('/v1/quality/fixes', { action: 'archive_media', ids: [media.body.id] });
    assert.equal(m.body.done, 1);
    const again = await root.get('/v1/quality/health');
    assert.equal(again.body.orphanMedia.total, 0);
    assert.equal(again.body.staleDrafts.total, 0);
    const audit = await root.get('/v1/audit-logs?action=media.archived');
    assert.equal(audit.body.data.length, 1);
  });
});
