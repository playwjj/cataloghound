import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import type { INestApplication } from '@nestjs/common';
import { Client, resetDatabase, startApp, testEnv, waitJob } from './helpers.js';
import { AdapterRegistry } from '../src/channels/adapters.js';
import type { ChannelAdapter } from '../src/channels/adapter.js';
import { WooClient } from '../src/channels/woocommerce.js';
import { COLLECTIONS_ROOT_SLUG, WOO_COLLECTION_CAPS } from '../src/channels/woo-collections.js';
import { MappingsService } from '../src/channels/mappings.service.js';
import { htmlToText } from '../src/sync/collection-sync.js';
import { SyncDispatcher } from '../src/sync/dispatcher.js';

testEnv();

/** In-memory WooCommerce REST v3: just the category and product endpoints collections use. */
class FakeWoo {
  terms = new Map<number, { id: number; name: string; slug: string; parent: number; description: string; image: any; count: number }>();
  products = new Map<number, { id: number; name: string; status: string; categories: Array<{ id: number }> }>();
  calls: string[] = [];
  seq = 500;

  constructor() {
    this.terms.set(15, { id: 15, name: 'Uncategorized', slug: 'uncategorized', parent: 0, description: '', image: null, count: 0 });
    this.terms.set(20, { id: 20, name: 'Shirts', slug: 'shirts', parent: 0, description: '', image: null, count: 0 });
    for (const id of [101, 102, 103]) this.products.set(id, { id, name: `P${id}`, status: 'publish', categories: [{ id: 20 }] });
  }

  private json(status: number, body: unknown) {
    return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
  }

  fetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = new URL(String(input));
    const path = url.pathname.replace(/^.*\/wp-json\/wc\/v3\//, '');
    const method = init?.method ?? 'GET';
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    this.calls.push(`${method} ${path}`);
    const q = url.searchParams;
    let m: RegExpExecArray | null;
    if (path === 'products/categories' && method === 'GET') {
      let list = [...this.terms.values()];
      if (q.get('slug')) list = list.filter((t) => t.slug === q.get('slug'));
      if (q.get('parent')) list = list.filter((t) => t.parent === Number(q.get('parent')));
      const page = Number(q.get('page') ?? 1);
      return this.json(200, list.slice((page - 1) * 100, page * 100));
    }
    if (path === 'products/categories' && method === 'POST') {
      const id = ++this.seq;
      const slug = body.slug ?? String(body.name).toLowerCase().replace(/\W+/g, '-');
      const t = { id, name: body.name, slug, parent: body.parent ?? 0, description: body.description ?? '', image: body.image ? { id: ++this.seq, src: body.image.src } : null, count: 0 };
      this.terms.set(id, t);
      return this.json(201, t);
    }
    if ((m = /^products\/categories\/(\d+)$/.exec(path))) {
      const t = this.terms.get(Number(m[1]));
      if (!t) return this.json(404, { code: 'woocommerce_rest_term_invalid', message: 'Resource does not exist.' });
      if (method === 'GET') return this.json(200, t);
      if (method === 'PUT') {
        Object.assign(t, { name: body.name ?? t.name, description: body.description ?? t.description, parent: body.parent ?? t.parent });
        if (body.image !== undefined) t.image = body.image ? { id: ++this.seq, src: body.image.src } : null;
        return this.json(200, t);
      }
      if (method === 'DELETE') {
        this.terms.delete(t.id);
        for (const p of this.products.values()) p.categories = p.categories.filter((c) => c.id !== t.id);
        return this.json(200, t);
      }
    }
    if (path === 'products' && method === 'GET') {
      let list = [...this.products.values()];
      if (q.get('category')) list = list.filter((p) => p.categories.some((c) => c.id === Number(q.get('category'))));
      if (q.get('include')) list = list.filter((p) => q.get('include')!.split(',').map(Number).includes(p.id));
      const page = Number(q.get('page') ?? 1);
      return this.json(200, list.slice((page - 1) * 100, page * 100));
    }
    if (path === 'products/batch' && method === 'POST') {
      const update = (body.update ?? []).map((u: any) => {
        const p = this.products.get(u.id)!;
        p.categories = u.categories.map((c: { id: number }) => ({ id: c.id }));
        return p;
      });
      return this.json(200, { update });
    }
    return this.json(404, { message: `fake woo: no route ${method} ${path}` });
  };

  members(term: number) {
    return [...this.products.values()].filter((p) => p.categories.some((c) => c.id === term)).map((p) => p.id).sort();
  }
  root() {
    return [...this.terms.values()].find((t) => t.slug === COLLECTIONS_ROOT_SLUG);
  }
}

const woo = new FakeWoo();
const kv = new Map<string, string>();
const store = { get: async (k: string) => kv.get(k) ?? null, set: async (k: string, v: string) => void kv.set(k, v) };
const client = () => new WooClient({ settings: { siteUrl: 'https://woo.example' }, credentials: { consumerKey: 'ck', consumerSecret: 'cs' }, connectionId: 'x' }, { fetch: woo.fetch as typeof fetch, log: () => {}, store });

describe('WooCommerce collections adapter (unit)', () => {
  it('creates the reserved root once and finds it again by id or slug', async () => {
    const c = client();
    const root = await c.collections.root();
    assert.equal(woo.root()!.id, root);
    assert.equal(kv.get('wooCollectionsRootId'), String(root));
    // A fresh client finds it by the remembered id, even after a slug change.
    woo.root()!.slug = 'renamed-by-merchant';
    assert.equal(await client().collections.root(), root);
    woo.terms.get(root)!.slug = COLLECTIONS_ROOT_SLUG;
    // Lost id: found by slug, not duplicated.
    kv.clear();
    assert.equal(await client().collections.root(), root);
    assert.equal([...woo.terms.values()].filter((t) => t.slug === COLLECTIONS_ROOT_SLUG).length, 1);
  });

  it('keeps members in a child term and leaves the product\'s own categories alone', async () => {
    const c = client().collections;
    const { externalId } = await c.createCollection({ title: 'Summer', descriptionHtml: 'Sun', sortMode: 'manual', rules: null }, ['101', '102']);
    const term = Number(externalId);
    assert.equal(woo.terms.get(term)!.parent, await c.root());
    assert.deepEqual(woo.members(term), [101, 102]);
    assert.deepEqual(woo.products.get(101)!.categories.map((x) => x.id).sort(), [20, term].sort());
    await c.removeMembers(externalId, ['101']);
    await c.addMembers(externalId, ['103']);
    assert.deepEqual(woo.members(term), [102, 103]);
    assert.deepEqual(woo.products.get(101)!.categories, [{ id: 20 }], 'own category kept');
    assert.deepEqual((await c.listMembers(externalId)).sort(), ['102', '103']);
    const listed = await c.listCollections(null);
    assert.deepEqual(listed.collections.map((x) => x.title), ['Summer']);
    // Moved out of the root in WordPress: moved back (same term, same slug, same products).
    woo.terms.get(term)!.parent = 0;
    assert.equal((await c.fetchCollection(externalId))!.externalId, externalId);
    assert.equal(woo.terms.get(term)!.parent, await c.root());
  });

  it('never imports collections as categories', async () => {
    const c = client() as any;
    const term = [...woo.terms.values()].find((t) => t.parent === woo.root()!.id)!;
    assert.deepEqual(await c.categoryPath({ categories: [{ id: term.id }, { id: 20 }] }), ['Shirts']);
    assert.equal(await c.categoryPath({ categories: [{ id: term.id }] }), undefined);
  });

  it('sends descriptions as text', () => {
    assert.equal(htmlToText('<p>Soft &amp; light</p><p>Line two<br>three</p>'), 'Soft & light\nLine two\nthree');
  });
});

describe('WooCommerce collections through the sync engine', () => {
  let app: INestApplication;
  let root: Client;
  const ids: Record<string, string> = {};
  const fakeWooAdapter: ChannelAdapter = {
    platform: 'fakewoo',
    displayName: 'Fake Woo',
    capabilities: ['product.push', 'collection.sync'],
    collections: WOO_COLLECTION_CAPS,
    settingsFields: [{ key: 'siteUrl', label: 'URL', type: 'url', required: true }],
    credentialFields: [{ key: 'consumerKey', label: 'Key', type: 'secret', required: true }],
    setupGuide: '-',
    async testConnection() {
      return { ok: true, message: 'ok' };
    },
    connect(config, env) {
      return new WooClient(config, { ...env, fetch: woo.fetch as typeof fetch });
    },
  };

  before(async () => {
    await resetDatabase();
    let base: string;
    ({ app, base } = await startApp());
    app.get(AdapterRegistry).register(fakeWooAdapter);
    app.get(SyncDispatcher).onApplicationShutdown();
    root = new Client(base);
    await root.login('admin', 'Kestrel7413');
    const conn = await root.post('/v1/channels/connections', { platform: 'fakewoo', name: 'Woo', settings: { siteUrl: 'https://woo.example' }, credentials: { consumerKey: 'ck' } });
    ids.conn = conn.body.id;
    await root.put(`/v1/channels/connections/${ids.conn}/sync-settings`, { currency: 'USD' });
    const mappings = app.get(MappingsService);
    for (const [code, ext] of [['A', '101'], ['B', '102'], ['C', '103']] as const) {
      const p = await root.post('/v1/products', { code, name: `${code} name`, brand: code === 'C' ? 'Other' : 'Hound' });
      ids[code] = p.body.id;
      await mappings.link(ids.conn!, 'product', p.body.id, ext);
    }
  });

  after(async () => {
    await app?.close();
  });

  async function push(collectionId: string) {
    const r = await root.post(`/v1/channels/connections/${ids.conn}/sync/collections`, { collectionIds: [collectionId] });
    const j = await waitJob(root, r.body.id, 30_000);
    assert.equal(j.status, 'succeeded', JSON.stringify(j));
    return j;
  }
  const ext = async (id: string) => (await root.get(`/v1/collections/${id}/channels`)).body[0];

  it('materializes rule collections under the root, as text, without sort order', async () => {
    const c = await root.post('/v1/collections', {
      code: 'hound',
      title: 'Hound & friends',
      description: '<p>All <b>Hound</b> products</p>',
      membershipMode: 'rule',
      rules: [{ field: 'brand', operator: 'equals', value: 'Hound' }],
    });
    ids.coll = c.body.id;
    const en = await root.post(`/v1/collections/${ids.coll}/channels/${ids.conn}`);
    assert.equal(en.body.syncMode, 'materialized');
    await waitJob(root, en.body.jobId, 30_000);
    const ch = await ext(ids.coll!);
    assert.equal(ch.syncMode, 'materialized');
    assert.match(ch.syncModeReason, /cannot evaluate brand rules/);
    const term = woo.terms.get(Number(ch.externalId))!;
    assert.equal(term.parent, woo.root()!.id);
    assert.equal(term.description, 'All Hound products');
    assert.deepEqual(woo.members(term.id), [101, 102]);

    // Nothing changed: no writes at all (text description and missing sort order cause no drift).
    woo.calls = [];
    const j = await push(ids.coll!);
    assert.equal(j.result.unchanged, 1, JSON.stringify(j.result));
    assert.deepEqual(woo.calls.filter((c) => !c.startsWith('GET')), []);
    const conflicts = await root.get(`/v1/sync/conflicts?status=open&connectionId=${ids.conn}`);
    assert.equal(conflicts.body.total, 0);
  });

  it('follows rule changes and reverts changes made in WordPress', async () => {
    await root.put(`/v1/collections/${ids.coll}/rules`, { membershipMode: 'rule', rules: [{ field: 'brand', operator: 'equals', value: 'Other' }] });
    await push(ids.coll!);
    const ch = await ext(ids.coll!);
    const term = Number(ch.externalId);
    assert.deepEqual(woo.members(term), [103]);
    woo.products.get(101)!.categories.push({ id: term });
    woo.terms.get(term)!.name = 'Renamed in WP';
    await push(ids.coll!);
    assert.deepEqual(woo.members(term), [103]);
    assert.equal(woo.terms.get(term)!.name, 'Hound & friends');
  });

  it('recovers when the root is deleted in WordPress: same collection terms, moved under a new root', async () => {
    // WordPress moves the sub-categories of a deleted category to the top level.
    const oldRoot = woo.root()!.id;
    const term = Number((await ext(ids.coll!)).externalId);
    woo.terms.delete(oldRoot);
    for (const t of woo.terms.values()) if (t.parent === oldRoot) t.parent = 0;
    const slug = woo.terms.get(term)!.slug;
    const j = await push(ids.coll!);
    assert.equal(j.result.created, 0, JSON.stringify((await root.get(`/v1/jobs/${j.id}/logs`)).body));
    const ch = await ext(ids.coll!);
    assert.equal(Number(ch.externalId), term, 'the same term, not a new one');
    assert.notEqual(woo.root()!.id, oldRoot);
    assert.equal(woo.terms.get(term)!.parent, woo.root()!.id);
    assert.equal(woo.terms.get(term)!.slug, slug);
    assert.deepEqual(woo.members(term), [103]);
    assert.equal([...woo.terms.values()].filter((t) => t.name === 'Hound & friends').length, 1, 'no second term, no orphan');
  });

  it('recreates a collection whose term was deleted', async () => {
    const term = Number((await ext(ids.coll!)).externalId);
    woo.terms.delete(term);
    for (const p of woo.products.values()) p.categories = p.categories.filter((c) => c.id !== term);
    const j = await push(ids.coll!);
    assert.equal(j.result.created, 1, JSON.stringify(j.result));
    assert.deepEqual(woo.members(Number((await ext(ids.coll!)).externalId)), [103]);
  });
});
