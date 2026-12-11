import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import type { INestApplication } from '@nestjs/common';
import { Client, csvForm, resetDatabase, startApp, testEnv, waitJob } from './helpers.js';
import { AdapterRegistry } from '../src/channels/adapters.js';
import { FAKE_SECRET as SECRET, fakeAdapter, store } from './fake-channel.js';
import { SyncDispatcher } from '../src/sync/dispatcher.js';
import { evaluate, type ReadinessSubject } from '../src/quality/readiness.js';
import { canonicalLocale } from '../src/common/locales.js';
import { suggestMapping } from '../src/transfer/mapping.js';
import { productSetInput } from '../src/channels/shopify.js';

testEnv();

let app: INestApplication;
let base: string;
let root: Client;
const ids: Record<string, string> = {};

async function product(code: string, extra: Record<string, unknown> = {}) {
  const p = await root.post('/v1/products', { code, name: `${code} name`, description: '<p>Soft cotton</p>', ...extra });
  assert.equal(p.status, 201, JSON.stringify(p.body));
  const v = await root.post(`/v1/products/${p.body.id}/variants`, { sku: `${code}-1` });
  await root.put(`/v1/variants/${v.body.id}/prices`, { prices: [{ currency: 'USD', amount: '10.00' }] });
  return p.body.id as string;
}

async function edit(id: string, body: Record<string, unknown>) {
  const cur = (await root.get(`/v1/products/${id}`)).body;
  const res = await root.patch(`/v1/products/${id}`, { lockVersion: cur.lockVersion, ...body });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  return res.body;
}

async function publish(id: string) {
  const cur = (await root.get(`/v1/products/${id}`)).body;
  const res = await root.post(`/v1/products/${id}/publish`, { lockVersion: cur.lockVersion });
  assert.equal(res.status, 201, JSON.stringify(res.body));
}

async function job(path: string, body: unknown = {}) {
  const res = await root.post(path, body);
  assert.equal(res.status, 201, JSON.stringify(res.body));
  const j = await waitJob(root, res.body.id, 30_000);
  assert.equal(j.status, 'succeeded', JSON.stringify(j));
  return j;
}

const push = (productIds: string[], force = false) => job(`/v1/channels/connections/${ids.conn}/sync/products`, { productIds, force });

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

describe('content languages (settings)', () => {
  it('normalises language codes and keeps the main language out of the list', async () => {
    assert.equal(canonicalLocale('pt_br'), 'pt-BR');
    assert.equal(canonicalLocale('zh-hant-tw'), 'zh-Hant-TW');
    assert.equal(canonicalLocale('not a code'), null);
    assert.equal((await root.put('/v1/settings', { contentLocales: ['fr', 'xx-!!'] })).status, 422);
    assert.equal((await root.put('/v1/settings', { contentLocales: ['fr', 'en'] })).status, 422, 'en is the main language');
    const ok = await root.put('/v1/settings', { contentLocales: ['fr', 'pt_br', 'FR', 'it'] });
    assert.equal(ok.status, 200, JSON.stringify(ok.body));
    assert.deepEqual(ok.body.contentLocales, ['fr', 'pt-BR', 'it']);
    assert.equal(ok.body.defaultLocale, 'en');
    assert.equal((await root.put('/v1/settings', { defaultLocale: 'fr' })).status, 422, 'fr is a translation language');
    // Display settings carry the languages for every signed-in user.
    assert.deepEqual((await root.get('/v1/settings')).body.contentLocales, ['fr', 'pt-BR', 'it']);
  });
});

describe('product translations', () => {
  it('stores translations in the draft, publishes them and audits the change', async () => {
    ids.p1 = await product('TR-1', { seoTitle: 'Cotton tee | Brand' });
    const body = await edit(ids.p1, { translations: { fr: { name: 'T-shirt coton', description: '<p>Coton doux</p>' }, 'pt-br': { name: 'Camiseta' } } });
    assert.deepEqual(body.translations.fr, { name: 'T-shirt coton', description: '<p>Coton doux</p>', seoTitle: null, seoDescription: null });
    assert.equal(body.translations['pt-BR'].name, 'Camiseta', 'the locale is stored in its configured form');
    assert.equal(body.seoTitle, 'Cotton tee | Brand');
    assert.equal(body.hasUnpublishedChanges, true);

    const bad = await root.patch(`/v1/products/${ids.p1}`, { lockVersion: body.lockVersion, translations: { ja: { name: 'x' } } });
    assert.equal(bad.status, 422, 'not a content language');
    const main = await root.patch(`/v1/products/${ids.p1}`, { lockVersion: body.lockVersion, translations: { en: { name: 'x' } } });
    assert.equal(main.status, 422);
    assert.match(main.body.error.message, /main content language/);

    // Only the fields given change: the French description stays.
    const merged = await edit(ids.p1, { translations: { fr: { seoTitle: 'T-shirt | Marque' } } });
    assert.deepEqual(merged.translations.fr, { name: 'T-shirt coton', description: '<p>Coton doux</p>', seoTitle: 'T-shirt | Marque', seoDescription: null });
    const cleared = await edit(ids.p1, { translations: { fr: { seoTitle: null } } });
    assert.equal(cleared.translations.fr.seoTitle, null, 'null clears one field');
    assert.equal(cleared.translations.fr.name, 'T-shirt coton');

    // Empty content removes a language.
    const removed = await edit(ids.p1, { translations: { 'pt-BR': { name: '  ' } } });
    assert.equal(removed.translations['pt-BR'], undefined);

    await publish(ids.p1);
    const v = await root.get(`/v1/products/${ids.p1}/versions/1`);
    assert.equal(v.status, 200, JSON.stringify(v.body));
    assert.equal(v.body.translations.fr.name, 'T-shirt coton');
    assert.equal(v.body.seoTitle, 'Cotton tee | Brand');

    const audit = await root.get('/v1/audit-logs?action=product.updated&pageSize=20');
    assert.ok(audit.body.data.some((a: any) => a.changes?.translations?.fr?.to?.name === 'T-shirt coton'));
  });
});

describe('pushing translations to a store', () => {
  it('sends published translations for the store languages, once, with the main SEO fields', async () => {
    const j = await push([ids.p1]);
    assert.equal(j.result.created, 1);
    assert.equal(j.result.translationsSent, 1);
    const ext = store.bySku('TR-1-1')!.externalId;
    ids.ext1 = ext;
    assert.deepEqual(store.lastUpsert!.seo, { title: 'Cotton tee | Brand', description: null });
    assert.deepEqual(store.translations.get(ext)!.fr, { title: 'T-shirt coton', descriptionHtml: '<p>Coton doux</p>' });

    // Pushing again changes nothing.
    const writes = store.translationWrites.length;
    const again = await push([ids.p1]);
    assert.equal(again.result.unchanged, 1);
    assert.equal(store.translationWrites.length, writes, 'no translation write when nothing changed');
  });

  it('sends a changed translation and removes one cleared in the library', async () => {
    await edit(ids.p1, { translations: { fr: { name: 'T-shirt en coton', description: null } } });
    await publish(ids.p1);
    await push([ids.p1]);
    assert.deepEqual(store.translations.get(ids.ext1)!.fr, { title: 'T-shirt en coton' }, 'the description translation was cleared and removed');
    const last = store.translationWrites.at(-1)!.content.fr!;
    assert.equal(last.descriptionHtml, null);
  });

  it('re-sends translations when the main content changes (the store keys them to it)', async () => {
    const writes = store.translationWrites.length;
    await edit(ids.p1, { name: 'Cotton tee v2' });
    await publish(ids.p1);
    await push([ids.p1]);
    assert.equal(store.translationWrites.length, writes + 1);
  });

  it('leaves out languages the store does not have, and reports a store that refuses one', async () => {
    await edit(ids.p1, { translations: { it: { name: 'Maglietta' } } });
    await publish(ids.p1);
    const skipped = await push([ids.p1]);
    assert.equal(store.translations.get(ids.ext1)!.it, undefined);
    const skippedLogs = (await root.get(`/v1/jobs/${skipped.id}/logs`)).body as any[];
    assert.ok(skippedLogs.some((l) => /it is not a language of this store/.test(l.message)), JSON.stringify(skippedLogs));

    store.storeLocales = null; // cannot say which languages it has: every language is tried
    const j = await push([ids.p1], true);
    assert.equal(j.result.translationProblems, 1);
    const logs = (await root.get(`/v1/jobs/${j.id}/logs`)).body as any[];
    assert.ok(logs.some((l) => /translations not fully sent - it: Locale it is not enabled/.test(l.message)), JSON.stringify(logs));
    assert.ok(logs.some((l) => /languages could not be read/.test(l.message)), 'the locale error says why every language was tried');
    assert.equal(logs.filter((l) => /did not let CatalogHound read its languages/.test(l.message)).length, 1, 'said once per job');
    const writes = store.translationWrites.length;
    await push([ids.p1]);
    assert.equal(store.translationWrites.length, writes + 1, 'retried');
    store.storeLocales = [
      { locale: 'en', primary: true, published: true },
      { locale: 'fr', primary: false, published: true },
      { locale: 'de', primary: false, published: false },
    ];
  });
});

describe('pulling translations from a store', () => {
  it('fills only what the library has not translated', async () => {
    await root.put('/v1/settings', { contentLocales: ['fr', 'de'] });
    store.translations.set(ids.ext1, {
      fr: { title: 'Store title fr', descriptionHtml: '<p>Store fr</p>' },
      de: { title: 'Baumwoll-T-Shirt', seoTitle: 'T-Shirt | Marke' },
    });
    const j = await job(`/v1/channels/connections/${ids.conn}/sync/translations`);
    assert.equal(j.result.checked, 1);
    assert.equal(j.result.updated, 1);
    assert.equal(j.result.fieldsFilled, 3, 'fr description, de title, de SEO title');
    const p = (await root.get(`/v1/products/${ids.p1}`)).body;
    assert.equal(p.translations.fr.name, 'T-shirt en coton', 'the library translation is kept');
    assert.equal(p.translations.fr.description, '<p>Store fr</p>');
    assert.equal(p.translations.de.name, 'Baumwoll-T-Shirt');
    assert.equal(p.translations.de.seoTitle, 'T-Shirt | Marke');
    assert.equal(p.hasUnpublishedChanges, true, 'lands in the draft');
  });

  it('is refused without content languages', async () => {
    await root.put('/v1/settings', { contentLocales: [] });
    const res = await root.post(`/v1/channels/connections/${ids.conn}/sync/translations`, {});
    const j = await waitJob(root, res.body.id, 30_000);
    assert.equal(j.status, 'failed');
    assert.match(j.error, /No content languages/);
    await root.put('/v1/settings', { contentLocales: ['fr', 'de'] });
  });
});

describe('translation readiness', () => {
  it('flags languages without a title or description', () => {
    const subject: ReadinessSubject = {
      name: 'Tee',
      brand: null,
      description: '<p>Soft</p>',
      categoryId: null,
      categoryPath: [],
      completeness: 100,
      imageCount: 1,
      variants: [],
      prices: new Map(),
      translations: { fr: { name: 'T-shirt', description: null }, de: { name: 'T-Shirt', description: '<p>Weich</p>' } },
    };
    const rule = { id: 'r', categoryId: null, check: 'translations' as const, params: {}, severity: 'warn' as const, enabled: true };
    const r = evaluate(subject, [rule], { currency: 'USD', locales: ['fr', 'de', 'it'] });
    assert.equal(r.status, 'warning');
    assert.deepEqual(r.issues[0]!.detail!.missing, [
      { locale: 'fr', fields: ['description'] },
      { locale: 'it', fields: ['title', 'description'] },
    ]);
    const only = evaluate(subject, [{ ...rule, params: { locales: ['de'] } }], { currency: 'USD', locales: ['fr', 'de', 'it'] });
    assert.equal(only.status, 'ready');
  });

  it('can be a channel rule', async () => {
    const rules = (await root.get(`/v1/channels/connections/${ids.conn}/readiness-rules`)).body.map(({ check, severity, categoryId, params, enabled }: any) => ({ check, severity, categoryId, params, enabled }));
    const res = await root.put(`/v1/channels/connections/${ids.conn}/readiness-rules`, {
      rules: [...rules, { check: 'translations', severity: 'warn', categoryId: null, params: { locales: ['de'] }, enabled: true }],
    });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    const bad = await root.put(`/v1/channels/connections/${ids.conn}/readiness-rules`, {
      rules: [...rules, { check: 'translations', severity: 'warn', categoryId: null, params: { locales: ['??'] }, enabled: true }],
    });
    assert.equal(bad.status, 422);
    const p2 = await product('TR-2');
    const r = (await root.get(`/v1/products/${p2}/readiness`)).body;
    const issue = r[0].issues.find((i: any) => i.check === 'translations');
    assert.deepEqual(issue.detail.missing, [{ locale: 'de', fields: ['title', 'description'] }]);
  });
});

describe('translations in files', () => {
  it('exports and imports SEO and translation columns', async () => {
    const exp = await job('/v1/exports', { entity: 'products' });
    const csv = (await root.get(`/v1/jobs/${exp.id}/file`)).body as string;
    const header = csv.split(/\r?\n/)[0]!.split(',');
    for (const h of ['seo_title', 'name@fr', 'description@fr', 'name@de', 'seo_title@de']) assert.ok(header.includes(h), `${h} in ${csv}`);
    assert.ok(header.indexOf('seo_title') > header.indexOf('compare_at_price'));

    const file = 'product_code,name,name@de,description@de,seo_title\nTR-2,,Zweites,<p>Zwei</p>,Second | Brand\n';
    const res = await root.req('POST', '/v1/imports', csvForm({ entity: 'products' }, file));
    assert.equal(res.status, 201, JSON.stringify(res.body));
    const imp = await waitJob(root, res.body.id);
    assert.equal(imp.status, 'succeeded', JSON.stringify(imp));
    assert.equal(imp.result.failed, 0, JSON.stringify(imp.result));
    const p = (await root.get(`/v1/products?q=TR-2`)).body.data[0];
    const d = (await root.get(`/v1/products/${p.id}`)).body;
    assert.deepEqual(d.translations.de, { name: 'Zweites', description: '<p>Zwei</p>', seoTitle: null, seoDescription: null });
    assert.equal(d.seoTitle, 'Second | Brand');

    // Empty cells leave a translation as it is.
    const res2 = await root.req('POST', '/v1/imports', csvForm({ entity: 'products' }, 'product_code,description@de\nTR-2,<p>Zwei neu</p>\n'));
    await waitJob(root, res2.body.id);
    const d2 = (await root.get(`/v1/products/${p.id}`)).body;
    assert.equal(d2.translations.de.name, 'Zweites');
    assert.equal(d2.translations.de.description, '<p>Zwei neu</p>');
  });

  it('suggests translated columns when mapping a sheet', () => {
    const m = suggestMapping('products', ['Handle', 'Title', 'Title (fr)', 'Description [pt-BR]', 'SEO Title@de', 'Size (EU)'], [], []);
    const t = Object.fromEntries(m.map((c) => [c.header, c.target]));
    assert.equal(t['Title'], 'name');
    assert.equal(t['Title (fr)'], 'name@fr');
    assert.equal(t['Description [pt-BR]'], 'description@pt-BR');
    assert.equal(t['SEO Title@de'], 'seo_title@de');
    assert.notEqual(t['Size (EU)'], 'name@eu');
  });
});

describe('Shopify payload', () => {
  it('sends SEO fields only when the product has them', () => {
    const p = { title: 'T', descriptionHtml: '', vendor: '', productType: '', status: 'active' as const, options: [], variants: [] };
    assert.equal('seo' in productSetInput(p), false);
    assert.deepEqual(productSetInput({ ...p, seo: { title: 'S', description: null } }).seo, { title: 'S', description: '' });
  });
});

describe('connector protocol 1.1', () => {
  it('carries translations for connectors that declare them, and leaves others alone', async () => {
    const { createServer } = await import('node:http');
    const { connectorHandler } = await import('../src/channels/connector-server.js');
    const { RemoteClient, describeConnector } = await import('../src/channels/remote-connector.js');
    const { FakeClient } = await import('./fake-channel.js');
    const servers: Array<{ close(): void }> = [];
    const listen = (handler: any) =>
      new Promise<string>((resolve) => {
        const s = createServer(handler);
        servers.push(s);
        s.listen(0, '127.0.0.1', () => resolve(`http://127.0.0.1:${(s.address() as any).port}`));
      });
    try {
      const secret = 'connector-secret-0123456789';
      const endpoint = await listen(
        connectorHandler({ client: new FakeClient(), secret, describe: { platform: 'fakeshop', displayName: 'Fake', capabilities: ['product.push', 'product.translations'], comparableFields: [] } }),
      );
      const d = await describeConnector({ settings: { endpoint }, credentials: { secret } });
      assert.equal(d.protocol, '1.1');
      const client = new RemoteClient({ settings: { endpoint, describe: JSON.stringify(d) }, credentials: { secret }, connectionId: 'c1' }, { fetch, log: () => {} });
      assert.ok(client.translations);
      assert.deepEqual((await client.translations!.locales())!.map((l) => l.locale), ['en', 'fr', 'de']);
      const problems = await client.translations!.setProductTranslations('P-REMOTE', { fr: { title: 'Bonjour' }, it: { title: 'Ciao' } });
      assert.deepEqual(problems, [{ locale: 'it', message: 'Locale it is not enabled' }]);
      assert.deepEqual(await client.translations!.getProductTranslations('P-REMOTE', ['fr', 'de']), { fr: { title: 'Bonjour' } });

      // A 1.0 connector (no capability): no translations client, nothing is called.
      const old = await listen(connectorHandler({ client: new FakeClient(), secret, describe: { platform: 'fakeshop', displayName: 'Old', capabilities: ['product.push'], comparableFields: [] } }));
      const d0 = { ...(await describeConnector({ settings: { endpoint: old }, credentials: { secret } })), protocol: '1' };
      const c0 = new RemoteClient({ settings: { endpoint: old, describe: JSON.stringify(d0) }, credentials: { secret }, connectionId: 'c2' }, { fetch, log: () => {} });
      assert.equal(c0.translations, undefined);
    } finally {
      for (const s of servers) s.close();
    }
  });
});

describe('Shopify translation problems', () => {
  it('reports a refused locale once, not once per field', async () => {
    const { ShopifyTranslations } = await import('../src/channels/shopify-translations.js');
    const gql = async (query: string) => {
      if (query.includes('translatableResource')) {
        return { translatableResource: { translatableContent: ['title', 'body_html', 'meta_title', 'meta_description'].map((key) => ({ key, digest: `d-${key}` })) } };
      }
      return { translationsRegister: { userErrors: ['title', 'body_html', 'meta_title', 'meta_description'].map((f) => ({ field: [f], message: 'Locale is not a valid locale', code: 'INVALID_LOCALE' })) } };
    };
    const problems = await new ShopifyTranslations(gql).setProductTranslations('gid://shopify/Product/1', {
      it: { title: 'Maglietta', descriptionHtml: '<p>x</p>', seoTitle: 'a', seoDescription: 'b' },
    });
    assert.deepEqual(problems, [{ locale: 'it', message: 'Locale is not a valid locale' }]);
  });
});
