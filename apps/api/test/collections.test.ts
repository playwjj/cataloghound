import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import type { INestApplication } from '@nestjs/common';
import { Client, resetDatabase, startApp, testEnv, waitJob } from './helpers.js';
import { AdapterRegistry } from '../src/channels/adapters.js';
import { FAKE_COLLECTION_CAPS, FAKE_SECRET, fakeAdapter, store } from './fake-channel.js';
import { SyncDispatcher } from '../src/sync/dispatcher.js';
import { deriveSyncMode } from '../src/collections/sync-mode.js';
import { normaliseRule } from '../src/collections/rules.js';
import { shopifySortOrder, sortModeFromShopify, toRemoteCollection, toShopifyCondition } from '../src/channels/shopify-collections.js';

process.env.PUBLIC_URL = 'https://pim.example.test';
testEnv();

let app: INestApplication;
let root: Client;
let base: string;
const ids: Record<string, string> = {};

async function publish(productId: string) {
  const p = (await root.get(`/v1/products/${productId}`)).body;
  const r = await root.post(`/v1/products/${productId}/publish`, { lockVersion: p.lockVersion });
  assert.equal(r.status, 201, JSON.stringify(r.body));
}

async function product(code: string, brand: string, price: string, opts: { categoryId?: string; compareAt?: string } = {}) {
  const p = await root.post('/v1/products', { code, name: `${code} name`, brand, categoryId: opts.categoryId ?? null });
  assert.equal(p.status, 201, JSON.stringify(p.body));
  const v = await root.post(`/v1/products/${p.body.id}/variants`, { sku: `${code}-1` });
  await root.put(`/v1/variants/${v.body.id}/prices`, { prices: [{ currency: 'USD', amount: price, compareAtAmount: opts.compareAt ?? null }] });
  await publish(p.body.id);
  return p.body.id as string;
}

async function job(path: string, body: unknown = {}) {
  const res = await root.post(path, body);
  assert.equal(res.status, 201, JSON.stringify(res.body));
  const j = await waitJob(root, res.body.id ?? res.body.jobId, 30_000);
  assert.equal(j.status, 'succeeded', JSON.stringify(j));
  return j;
}

async function waitFor(id: string) {
  const j = await waitJob(root, id, 30_000);
  assert.equal(j.status, 'succeeded', JSON.stringify(j));
  return j;
}

const push = (collectionIds: string[]) => job(`/v1/channels/connections/${ids.conn}/sync/collections`, { collectionIds });

async function extOf(productId: string) {
  const r = await root.get(`/v1/channels/connections/${ids.conn}/mappings?objectType=product&internalId=${productId}`);
  return r.body.data[0]?.externalId as string | undefined;
}

async function remoteOf(collectionId: string) {
  const ch = (await root.get(`/v1/collections/${collectionId}/channels`)).body.find((c: any) => c.connectionId === ids.conn);
  return { ch, remote: ch?.externalId ? store.collections.get(ch.externalId) : undefined };
}

before(async () => {
  await resetDatabase();
  ({ app, base } = await startApp());
  app.get(AdapterRegistry).register(fakeAdapter);
  app.get(SyncDispatcher).onApplicationShutdown();
  root = new Client(base);
  await root.login('admin', 'Kestrel7413');

  ids.loc = (await root.post('/v1/locations', { code: 'SZ', name: 'Shenzhen', priority: 10 })).body.id;
  ids.apparel = (await root.post('/v1/categories', { code: 'apparel', name: 'Apparel' })).body.id;
  ids.tees = (await root.post('/v1/categories', { code: 'tees', name: 'Tees', parentId: ids.apparel })).body.id;
  ids.a = await product('A', 'Hound', '10.00', { categoryId: ids.tees });
  ids.b = await product('B', 'Hound', '60.00', { compareAt: '80.00' });
  ids.c = await product('C', 'Other', '25.00', { categoryId: ids.apparel });
  ids.d = await product('D', 'Other', '5.00');
  // E stays draft: never on the channel.
  const e = await root.post('/v1/products', { code: 'E', name: 'E name', brand: 'Hound' });
  ids.e = e.body.id;
  await root.post(`/v1/products/${ids.e}/variants`, { sku: 'E-1' });

  const conn = await root.post('/v1/channels/connections', {
    platform: 'fakeshop',
    name: 'Fake store',
    settings: { url: 'https://fake.example' },
    credentials: { token: FAKE_SECRET },
  });
  ids.conn = conn.body.id;
  await root.put(`/v1/channels/connections/${ids.conn}/sync-settings`, { currency: 'USD', locationMap: { [ids.loc!]: 'L1' } });
  await job(`/v1/channels/connections/${ids.conn}/sync/products`, { productIds: [ids.a, ids.b, ids.c, ids.d] });
});

after(async () => {
  await app?.close();
});

describe('collections: sync mode and rules (unit)', () => {
  const baseInput = {
    enrolled: true,
    archived: false,
    membershipMode: 'rule' as const,
    rules: [{ field: 'brand', operator: 'equals', value: 'Hound' }],
    capabilities: FAKE_COLLECTION_CAPS,
    libraryCurrency: 'USD',
    storeCurrency: 'USD',
    channelLocations: 1,
    memberCount: 2,
    mappedCount: 2,
  };
  it('derives rules / materialized / none with reasons', () => {
    assert.equal(deriveSyncMode(baseInput).mode, 'rules');
    assert.equal(deriveSyncMode({ ...baseInput, enrolled: false }).mode, 'none');
    const cat = deriveSyncMode({ ...baseInput, rules: [{ field: 'category', operator: 'equals', value: 'x' }] });
    assert.equal(cat.mode, 'materialized');
    assert.match(cat.reason!, /library category/);
    assert.equal(deriveSyncMode({ ...baseInput, storeCurrency: 'EUR', rules: [{ field: 'price', operator: 'greater_than', value: '1' }] }).mode, 'materialized');
    assert.equal(deriveSyncMode({ ...baseInput, channelLocations: 2, rules: [{ field: 'inventory_available', operator: 'greater_than', value: '0' }] }).mode, 'materialized');
    assert.equal(deriveSyncMode({ ...baseInput, membershipMode: 'manual', mappedCount: 0 }).mode, 'none');
    assert.equal(deriveSyncMode({ ...baseInput, membershipMode: 'manual', memberCount: 0, mappedCount: 0 }).mode, 'materialized');
    assert.equal(deriveSyncMode({ ...baseInput, capabilities: null }).mode, 'none');
    const op = deriveSyncMode({ ...baseInput, rules: [{ field: 'inventory_available', operator: 'not_equals', value: '0' }] });
    assert.equal(op.mode, 'materialized');
    assert.match(op.reason!, /not equals/);
  });
  it('validates and normalises rules', () => {
    assert.deepEqual(normaliseRule({ field: 'price', operator: 'greater_than', value: '19.9' }), { field: 'price', operator: 'greater_than', value: '19.90' });
    assert.equal(typeof normaliseRule({ field: 'tag', operator: 'equals', value: 'x' }), 'string');
    assert.equal(typeof normaliseRule({ field: 'title', operator: 'greater_than', value: 'x' }), 'string');
    assert.equal(typeof normaliseRule({ field: 'on_sale', operator: 'equals', value: 'yes' }), 'string');
  });
});

describe('collections: Shopify 2026-10 mapping (unit, shapes from the demo store)', () => {
  const src = (inclusion: any, extra: any = {}) => ({
    id: 'gid://shopify/Collection/1',
    title: 'T',
    handle: 't',
    descriptionHtml: '<p>x</p>',
    sortOrder: 'ALPHA_ASC',
    image: null,
    productsCount: { count: 3 },
    sources: [{ __typename: 'CollectionConditionsSource', id: 'S1', targetType: 'PRODUCTS', exclusion: null, inclusion, ...extra }],
  });
  it('reads conditions back as library rules', () => {
    const r = toRemoteCollection(
      src({
        matchType: 'ALL',
        conditions: [
          { __typename: 'CollectionSourceInclusionConditionProductVendor', relation: 'EQUALS', values: ['Hound'], matchType: 'ANY' },
          { __typename: 'CollectionSourceInclusionConditionVariantPrice', relation: 'GREATER_THAN', value: { amount: '50.0', currencyCode: 'SGD' } },
          { __typename: 'CollectionSourceInclusionConditionProductTitle', relation: 'DOES_NOT_CONTAIN', values: ['Gift'], matchType: 'ANY' },
        ],
        selections: { nodes: [] },
      }),
    );
    assert.equal(r.ruleBased, true);
    assert.deepEqual(r.untranslatable, []);
    assert.deepEqual(r.rules!.rules.map((x) => normaliseRule(x)), [
      { field: 'brand', operator: 'equals', value: 'Hound' },
      { field: 'price', operator: 'greater_than', value: '50.00' },
      { field: 'title', operator: 'not_contains', value: 'Gift' },
    ]);
    assert.equal(r.sortMode, 'alpha_asc');
  });
  it('flags what the library cannot hold', () => {
    const tag = toRemoteCollection(src({ matchType: 'ALL', conditions: [{ __typename: 'CollectionSourceInclusionConditionProductTag' }], selections: { nodes: [] } }));
    assert.deepEqual(tag.untranslatable, ['product tag']);
    const mixed = toRemoteCollection(
      src({
        matchType: 'ANY',
        conditions: [{ __typename: 'CollectionSourceInclusionConditionProductTitle', relation: 'CONTAINS', values: ['a'], matchType: 'ANY' }],
        selections: { nodes: [{ product: { id: 'P1' } }] },
      }),
    );
    assert.ok(mixed.untranslatable.includes('hand-picked products combined with conditions'));
    const multi = toRemoteCollection(src({ matchType: 'ALL', conditions: [], selections: { nodes: [] } }, { exclusion: { conditions: [{ __typename: 'X' }], selections: { nodes: [] } } }));
    assert.deepEqual(multi.untranslatable, ['exclusions']);
    const manual = toRemoteCollection(src({ matchType: null, conditions: [], selections: { nodes: [{ product: { id: 'P1' } }] } }));
    assert.equal(manual.ruleBased, false);
    assert.equal(manual.rules, null);
    const none = toRemoteCollection({ ...src({}), sources: [] });
    assert.equal(none.ruleBased, false);
  });
  it('writes conditions and sort orders', () => {
    assert.deepEqual(toShopifyCondition({ field: 'compare_at_price', operator: 'less_than', value: '9.90' }, 'SGD'), {
      variantCompareAtPrice: { relation: 'LESS_THAN', value: { amount: '9.90', currencyCode: 'SGD' } },
    });
    assert.deepEqual(toShopifyCondition({ field: 'inventory_available', operator: 'equals', value: '0' }, 'SGD'), {
      variantInventory: { relation: 'EQUALS', value: 0 },
    });
    assert.throws(() => toShopifyCondition({ field: 'category', operator: 'equals', value: 'x' }, 'SGD'));
    assert.equal(sortModeFromShopify('BEST_SELLING'), 'unsupported:BEST_SELLING');
    assert.equal(shopifySortOrder('unsupported:BEST_SELLING'), 'BEST_SELLING');
    assert.equal(shopifySortOrder('created_desc'), 'CREATED_DESC');
  });
});

describe('collections: permissions', () => {
  it('grants collections.read/write per the design', async () => {
    const roles = (await root.get('/v1/roles')).body as Array<{ code: string; permissions: string[] }>;
    const perms = (code: string) => roles.find((r) => r.code === code)!.permissions;
    assert.ok(perms('editor').includes('collections.write'));
    assert.ok(perms('sync_operator').includes('collections.read'));
    assert.ok(!perms('sync_operator').includes('collections.write'));
    assert.ok(perms('readonly').includes('collections.read'));
    assert.ok(perms('admin').includes('collections.write'));
  });
});

describe('collections: library', () => {
  it('creates a manual collection, edits it with optimistic locking, and archives it', async () => {
    const r = await root.post('/v1/collections', { code: 'picks', title: 'Staff picks', productIds: [ids.a, ids.c] });
    assert.equal(r.status, 201, JSON.stringify(r.body));
    assert.equal(r.body.membershipMode, 'manual');
    assert.equal(r.body.memberCount, 2);
    ids.picks = r.body.id;
    assert.equal((await root.post('/v1/collections', { code: 'picks', title: 'Dup' })).status, 409);

    const ok = await root.patch(`/v1/collections/${ids.picks}`, { lockVersion: r.body.lockVersion, title: 'Our picks' });
    assert.equal(ok.status, 200);
    const stale = await root.patch(`/v1/collections/${ids.picks}`, { lockVersion: r.body.lockVersion, title: 'Lost' });
    assert.equal(stale.status, 409);
    assert.equal(stale.body.error.code, 'version_conflict');

    const list = await root.get('/v1/collections?q=pick');
    assert.equal(list.body.total, 1);
    assert.equal(list.body.data[0].memberCount, 2);
  });

  it('keeps a manual list: add, reorder, remove, replace', async () => {
    assert.equal((await root.post(`/v1/collections/${ids.picks}/members`, { productIds: [ids.b, ids.a] })).body.memberCount, 3);
    assert.equal((await root.post(`/v1/collections/${ids.picks}/members/reorder`, { productIds: [ids.b] })).status, 204);
    let m = await root.get(`/v1/collections/${ids.picks}/members`);
    assert.deepEqual(m.body.data.map((x: any) => x.code), ['B', 'A', 'C']);
    assert.equal((await root.del(`/v1/collections/${ids.picks}/members/${ids.c}`)).status, 204);
    assert.equal((await root.put(`/v1/collections/${ids.picks}/members`, { productIds: [ids.a, ids.b, ids.e] })).body.memberCount, 3);
    m = await root.get(`/v1/collections/${ids.picks}/members`);
    assert.deepEqual(m.body.data.map((x: any) => x.code), ['A', 'B', 'E']);
    const bad = await root.post(`/v1/collections/${ids.picks}/members`, { productIds: ['nope'] });
    assert.equal(bad.status, 422);
  });

  it('evaluates rules in SQL: text, price, compare-at, on sale, category subtree, stock', async () => {
    const preview = async (rules: any[], matchMode = 'all') =>
      (await root.post('/v1/collections/preview', { matchMode, rules })).body.data.map((x: any) => x.code).sort();
    assert.deepEqual(await preview([{ field: 'brand', operator: 'equals', value: 'hound' }]), ['A', 'B', 'E']);
    assert.deepEqual(await preview([{ field: 'price', operator: 'greater_than', value: '20' }]), ['B', 'C']);
    assert.deepEqual(await preview([{ field: 'on_sale', operator: 'equals', value: 'true' }]), ['B']);
    assert.deepEqual(await preview([{ field: 'category', operator: 'within', value: ids.apparel }]), ['A', 'C']);
    assert.deepEqual(await preview([{ field: 'category', operator: 'equals', value: ids.apparel }]), ['C']);
    assert.deepEqual(
      await preview([{ field: 'brand', operator: 'equals', value: 'Other' }, { field: 'price', operator: 'less_than', value: '6' }], 'all'),
      ['D'],
    );
    assert.deepEqual(
      await preview([{ field: 'brand', operator: 'equals', value: 'Other' }, { field: 'on_sale', operator: 'equals', value: 'true' }], 'any'),
      ['B', 'C', 'D'],
    );
    assert.deepEqual(await preview([{ field: 'inventory_available', operator: 'greater_than', value: '0' }]), []);
    assert.deepEqual(await preview([{ field: 'title', operator: 'contains', value: '100%' }]), []);
    const bad = await root.post('/v1/collections/preview', { matchMode: 'all', rules: [{ field: 'tag', operator: 'equals', value: 'x' }] });
    assert.equal(bad.status, 422);
  });

  it('switches modes only by explicit conversion', async () => {
    const r = await root.post('/v1/collections', {
      code: 'hound',
      title: 'Hound',
      membershipMode: 'rule',
      rules: [{ field: 'brand', operator: 'equals', value: 'Hound' }],
    });
    assert.equal(r.status, 201, JSON.stringify(r.body));
    ids.hound = r.body.id;
    assert.equal(r.body.memberCount, 3);
    // Rule collections refuse manual member edits.
    assert.equal((await root.post(`/v1/collections/${ids.hound}/members`, { productIds: [ids.c] })).status, 422);
    // rule -> manual keeps the current result as the list
    const conv = await root.put(`/v1/collections/${ids.hound}/rules`, { membershipMode: 'manual' });
    assert.equal(conv.body.membershipMode, 'manual');
    assert.equal(conv.body.memberCount, 3);
    assert.deepEqual(conv.body.rules, []);
    // manual -> rule drops the list
    const back = await root.put(`/v1/collections/${ids.hound}/rules`, {
      membershipMode: 'rule',
      matchMode: 'all',
      rules: [{ field: 'brand', operator: 'equals', value: 'Hound' }],
    });
    assert.equal(back.body.membershipMode, 'rule');
    const audit = await root.get(`/v1/audit-logs?entityType=collection&entityId=${ids.hound}`);
    const actions = audit.body.data.map((a: any) => a.action);
    assert.ok(actions.includes('collection.converted_to_manual'));
    assert.ok(actions.includes('collection.converted_to_rule'));
  });
});

describe('collections: channel sync', () => {
  it('is not synced until enrolled, then materializes a manual list (skipping unlinked products)', async () => {
    let { ch } = await remoteOf(ids.picks!);
    assert.equal(ch.syncMode, 'none');
    assert.equal(ch.enrolled, false);
    const en = await root.post(`/v1/collections/${ids.picks}/channels/${ids.conn}`);
    assert.equal(en.status, 201, JSON.stringify(en.body));
    const j = await waitFor(en.body.jobId);
    assert.equal(j.result.created, 1);
    assert.deepEqual(j.result.skippedProducts.map((s: any) => s.code), ['E']);
    const r = await remoteOf(ids.picks!);
    assert.equal(r.ch.syncMode, 'materialized');
    assert.equal(r.remote!.ruleBased, false);
    assert.deepEqual(r.remote!.members, [await extOf(ids.a!), await extOf(ids.b!)]);
    assert.equal((await root.post(`/v1/collections/${ids.picks}/channels/${ids.conn}`)).status, 409);
  });

  it('pushes rules when the platform can evaluate them', async () => {
    const en = await root.post(`/v1/collections/${ids.hound}/channels/${ids.conn}`);
    await waitFor(en.body.jobId);
    const { ch, remote } = await remoteOf(ids.hound!);
    assert.equal(ch.syncMode, 'rules');
    assert.equal(remote!.ruleBased, true);
    assert.deepEqual(remote!.rules, { matchMode: 'all', rules: [{ field: 'brand', operator: 'equals', value: 'Hound' }] });
    assert.deepEqual(remote!.members, []);
  });

  it('materializes category rules, and moves mode when the rules change', async () => {
    const r = await root.post('/v1/collections', {
      code: 'apparel',
      title: 'Apparel',
      membershipMode: 'rule',
      rules: [{ field: 'category', operator: 'within', value: ids.apparel }],
    });
    ids.apparelColl = r.body.id;
    await waitFor((await root.post(`/v1/collections/${ids.apparelColl}/channels/${ids.conn}`)).body.jobId);
    let { ch, remote } = await remoteOf(ids.apparelColl!);
    assert.equal(ch.syncMode, 'materialized');
    assert.match(ch.syncModeReason, /library category/);
    assert.equal(remote!.ruleBased, false);
    assert.deepEqual([...remote!.members].sort(), [await extOf(ids.a!), await extOf(ids.c!)].sort());

    // Change to an expressible rule: the same platform collection turns rule-based.
    await root.put(`/v1/collections/${ids.apparelColl}/rules`, { membershipMode: 'rule', rules: [{ field: 'brand', operator: 'equals', value: 'Other' }] });
    await push([ids.apparelColl!]);
    ({ ch, remote } = await remoteOf(ids.apparelColl!));
    assert.equal(ch.syncMode, 'rules');
    assert.equal(remote!.ruleBased, true);
  });

  it('reverts channel-only member changes but leaves unlinked platform products alone', async () => {
    const { remote } = await remoteOf(ids.picks!);
    const extA = (await extOf(ids.a!))!;
    const extC = (await extOf(ids.c!))!;
    remote!.members = [extC, 'P-foreign-999', ...remote!.members.filter((m) => m !== extA)];
    const j = await push([ids.picks!]);
    assert.equal(j.result.updated, 1);
    const after = (await remoteOf(ids.picks!)).remote!;
    assert.ok(after.members.includes(extA), 'removed member restored');
    assert.ok(!after.members.includes(extC), 'added member removed');
    assert.ok(after.members.includes('P-foreign-999'), 'unlinked product untouched');
    // Manual order follows the library (A, B), unlinked product left after them.
    assert.deepEqual(after.members.slice(0, 2), [extA, (await extOf(ids.b!))!]);
    const logs = await root.get(`/v1/jobs/${j.id}/logs`);
    assert.ok(JSON.stringify(logs.body).includes('channel member changes overwritten'));
  });

  it('sends nothing when nothing changed', async () => {
    store.collectionWrites = [];
    const j = await push([ids.picks!, ids.hound!]);
    assert.equal(j.result.unchanged, 2);
    assert.deepEqual(store.collectionWrites, []);
  });

  it('opens a conflict when both sides change a field, and resolves it', async () => {
    const { remote } = await remoteOf(ids.picks!);
    remote!.title = 'Channel title';
    const cur = (await root.get(`/v1/collections/${ids.picks}`)).body;
    await root.patch(`/v1/collections/${ids.picks}`, { lockVersion: cur.lockVersion, title: 'Library title' });
    await push([ids.picks!]);
    const open = await root.get(`/v1/sync/conflicts?status=open&connectionId=${ids.conn}`);
    const c = open.body.data.find((x: any) => x.objectType === 'collection');
    assert.ok(c, JSON.stringify(open.body));
    assert.equal(c.field, 'title');
    assert.equal(c.collection.code, 'picks');
    assert.equal(remote!.title, 'Channel title', 'channel value kept while in conflict');
    const list = await root.get('/v1/collections?q=picks');
    assert.equal(list.body.data[0].channels[0].openConflicts, 1);

    const res = await root.post(`/v1/sync/conflicts/${c.id}/resolve`, { resolution: 'channel' });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.equal((await root.get(`/v1/collections/${ids.picks}`)).body.title, 'Channel title');
    store.collectionWrites = [];
    await push([ids.picks!]);
    assert.equal((await remoteOf(ids.picks!)).remote!.title, 'Channel title');
  });

  it('overwrites a channel-only field change', async () => {
    const { remote } = await remoteOf(ids.hound!);
    remote!.descriptionHtml = '<p>edited on the channel</p>';
    await push([ids.hound!]);
    assert.equal((await remoteOf(ids.hound!)).remote!.descriptionHtml, '');
  });

  it('dispatches pushes from collection changes and newly linked products', async () => {
    await root.put(`/v1/channels/connections/${ids.conn}/sync-settings`, { autoPushProducts: true });
    const before = (await root.get('/v1/jobs?type=sync.collections.push')).body.total;
    await root.post(`/v1/collections/${ids.picks}/members`, { productIds: [ids.d] });
    await app.get(SyncDispatcher).tick();
    const jobs = await root.get('/v1/jobs?type=sync.collections.push');
    assert.equal(jobs.body.total, before + 1, JSON.stringify(jobs.body.data[0]));
    const newest = [...jobs.body.data].sort((a: any, b: any) => String(b.createdAt).localeCompare(String(a.createdAt)))[0];
    assert.ok(newest.payload.collectionIds.includes(ids.picks));
    await waitFor(newest.id);
    assert.ok((await remoteOf(ids.picks!)).remote!.members.includes((await extOf(ids.d!))!));
    await root.put(`/v1/channels/connections/${ids.conn}/sync-settings`, { autoPushProducts: false });
  });

  it('archiving keeps the platform collection; release and delete are explicit', async () => {
    await root.del(`/v1/collections/${ids.apparelColl}`);
    let { ch, remote } = await remoteOf(ids.apparelColl!);
    assert.equal(ch.syncMode, 'none');
    assert.match(ch.syncModeReason, /still exists/);
    assert.ok(remote, 'platform collection still there');

    const rel = await root.del(`/v1/collections/${ids.hound}/channels/${ids.conn}`);
    assert.equal(rel.status, 204);
    ({ ch } = await remoteOf(ids.hound!));
    assert.equal(ch.enrolled, false);
    assert.equal(ch.externalId, null);
    assert.equal([...store.collections.values()].filter((c) => c.title === 'Hound').length, 1, 'released collection stays on the platform');

    const del = await root.post(`/v1/collections/${ids.apparelColl}/channels/${ids.conn}/delete-remote`);
    assert.equal(del.status, 201, JSON.stringify(del.body));
    await waitFor(del.body.id);
    ({ ch } = await remoteOf(ids.apparelColl!));
    assert.equal(ch.externalId, null);
    assert.ok(![...store.collections.values()].some((c) => c.title === 'Apparel'));
  });
});

describe('collections: taking over platform collections', () => {
  it('discovers, then takes over without conflicts or writes', async () => {
    const extA = (await extOf(ids.a!))!;
    const extB = (await extOf(ids.b!))!;
    store.collections.set('C-native', {
      externalId: 'C-native',
      title: 'Summer',
      descriptionHtml: '<p>Sun</p>',
      handle: 'summer',
      sortMode: 'unsupported:BEST_SELLING',
      imageId: null,
      imageUrl: null,
      ruleBased: false,
      rules: null,
      untranslatable: [],
      members: [extB, 'P-not-linked', extA],
    });
    store.collections.set('C-smart', {
      externalId: 'C-smart',
      title: 'Heavy',
      descriptionHtml: '',
      handle: 'heavy',
      sortMode: 'alpha_asc',
      imageId: null,
      imageUrl: null,
      ruleBased: true,
      rules: { matchMode: 'all', rules: [] },
      untranslatable: ['variant weight greater than 2 kg'],
      members: [extA],
    });
    store.collections.set('C-untouched', {
      externalId: 'C-untouched',
      title: 'Leave me',
      descriptionHtml: '',
      handle: 'leave-me',
      sortMode: 'manual',
      imageId: null,
      imageUrl: null,
      ruleBased: false,
      rules: null,
      untranslatable: [],
      members: [extA],
    });

    const d = await job(`/v1/channels/connections/${ids.conn}/collections/discover`);
    const found = d.result.collections as any[];
    assert.equal(found.find((c) => c.externalId === 'C-native').takenOverBy, null);
    assert.equal(found.find((c) => c.externalId === 'C-smart').rulesTranslatable, false);
    assert.ok(found.find((c) => c.title === 'Our picks' || c.title === 'Channel title')?.takenOverBy);

    store.collectionWrites = [];
    const a = await job(`/v1/channels/connections/${ids.conn}/collections/adopt`, {
      items: [{ externalId: 'C-native' }, { externalId: 'C-smart' }],
    });
    const items = a.result.items as any[];
    const native = items.find((i) => i.externalId === 'C-native');
    assert.equal(native.outcome, 'created');
    assert.equal(native.unmappedCount, 1);
    const smart = items.find((i) => i.externalId === 'C-smart');
    assert.equal(smart.membershipMode, 'manual');
    assert.deepEqual(smart.convertedToManual, ['variant weight greater than 2 kg']);
    assert.deepEqual(store.collectionWrites, [], 'taking over writes nothing to the platform');

    const local = (await root.get(`/v1/collections/${native.collectionId}`)).body;
    assert.equal(local.title, 'Summer');
    assert.equal(local.code, 'summer');
    const members = (await root.get(`/v1/collections/${native.collectionId}/members`)).body.data.map((m: any) => m.code);
    assert.deepEqual(members, ['B', 'A']);

    // The first push after taking over is a no-op for the native collection; no conflicts.
    const j = await push([native.collectionId]);
    assert.equal(j.result.unchanged, 1);
    assert.deepEqual(store.collectionWrites, []);
    const conflicts = await root.get(`/v1/sync/conflicts?status=open&connectionId=${ids.conn}`);
    assert.equal(conflicts.body.data.filter((c: any) => c.objectType === 'collection').length, 0);
    assert.equal(store.collections.get('C-native')!.sortMode, 'unsupported:BEST_SELLING', 'unsupported sort order kept');
    assert.ok(store.collections.get('C-native')!.members.includes('P-not-linked'));

    // The untranslatable rule collection becomes a library-managed list on its first push.
    await push([smart.collectionId]);
    assert.equal(store.collections.get('C-smart')!.ruleBased, false);
    assert.deepEqual(store.collections.get('C-smart')!.members, [extA]);
    // Never taken over: never touched.
    assert.deepEqual(store.collections.get('C-untouched')!.members, [extA]);
    assert.equal(store.collections.get('C-untouched')!.title, 'Leave me');

    const again = await job(`/v1/channels/connections/${ids.conn}/collections/adopt`, { items: [{ externalId: 'C-native' }] });
    assert.equal(again.result.items[0].outcome, 'already');
  });
});

