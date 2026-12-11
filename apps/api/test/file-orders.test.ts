import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import type { INestApplication } from '@nestjs/common';
import { Client, resetDatabase, startApp, testEnv, waitJob } from './helpers.js';
import { csvRecords } from '../src/transfer/csv.js';
import { decode, readXlsx } from '../src/transfer/sheet.js';
import { parseOrderDate } from '../src/transfer/orders-csv.js';
import { shopifyRows, SHOPIFY_HEADER, wooRows, WOO_HEADER, type ExportProduct } from '../src/transfer/platform-export.js';

testEnv();

let app: INestApplication;
let root: Client;
let base: string;
const ids: Record<string, string> = {};

async function job(path: string, body: unknown = {}) {
  const r = await root.post(path, body);
  assert.equal(r.status, 201, JSON.stringify(r.body));
  const j = await waitJob(root, r.body.id, 30_000);
  assert.equal(j.status, 'succeeded', JSON.stringify(j));
  return j;
}

async function session(entity: string, content: Buffer | string, filename: string) {
  const form = new FormData();
  form.append('entity', entity);
  form.append('file', new Blob([content]), filename);
  const s = await root.req('POST', '/v1/imports/sessions', form);
  assert.equal(s.status, 201, JSON.stringify(s.body));
  return s.body;
}

async function download(jobId: string) {
  const res = await fetch(`${base}/v1/jobs/${jobId}/file`, { headers: { cookie: (root as any).cookie } });
  assert.equal(res.status, 200);
  return Buffer.from(await res.arrayBuffer());
}

const level = async (sku: string) => (await root.get(`/v1/inventory/skus/${sku}`)).body.locations.find((l: any) => l.location.id === ids.loc);

before(async () => {
  await resetDatabase();
  ({ app, base } = await startApp());
  root = new Client(base);
  await root.login('admin', 'Kestrel7413');
  ids.loc = (await root.post('/v1/locations', { code: 'WH1', name: 'Warehouse 1', priority: 10 })).body.id;
  for (const sku of ['MUG-1', 'CUP-1']) {
    const p = await root.post('/v1/products', { code: sku.split('-')[0], name: `${sku} name` });
    await root.post(`/v1/products/${p.body.id}/variants`, { sku });
    await root.put(`/v1/variants/${(await root.get(`/v1/products/${p.body.id}`)).body.variants[0].id}/prices`, { prices: [{ currency: 'USD', amount: '12.00' }] });
  }
  await root.post('/v1/inventory/movements', { action: 'receive', lines: [{ sku: 'MUG-1', locationId: ids.loc, quantity: 20 }, { sku: 'CUP-1', locationId: ids.loc, quantity: 20 }] });
  await root.post('/v1/order-review/rules', { type: 'risk_words', params: { words: ['fraud'], fields: ['note'] } });
});

after(async () => {
  await app?.close();
});

describe('file channel orders (unit)', () => {
  it('parses order dates and decodes GBK files', () => {
    assert.equal(parseOrderDate('2026/12/01 10:30')!.toISOString(), '2026-12-01T10:30:00.000Z');
    assert.equal(parseOrderDate('2026-12-01T10:30:00+08:00')!.toISOString(), '2026-12-01T02:30:00.000Z');
    assert.equal(parseOrderDate('soon'), null);
    assert.equal(decode(Buffer.from([0xc9, 0xcc, 0xc6, 0xb7])), '商品');
    assert.equal(decode(Buffer.from('商品', 'utf8')), '商品');
  });

  it('writes Shopify and WooCommerce product files', () => {
    const p: ExportProduct = {
      code: 'TEE',
      name: 'Tee',
      brand: 'Hound',
      description: '<p>Soft</p>',
      status: 'published',
      published: true,
      categoryPath: ['Apparel', 'Tees'],
      options: [{ name: 'Size', values: ['S', 'M'] }],
      images: [{ url: 'https://pim/1.jpg', alt: null }],
      variants: [
        { sku: 'TEE-S', title: 'S', optionValues: { Size: 'S' }, barcode: '0012', weightGrams: 200, price: '19.90', compareAtPrice: '29.90' },
        { sku: 'TEE-M', title: 'M', optionValues: { Size: 'M' }, barcode: null, weightGrams: null, price: '19.90', compareAtPrice: null },
      ],
    };
    const s = shopifyRows([p]).map((r) => Object.fromEntries(SHOPIFY_HEADER.map((h, i) => [h, r[i]])));
    assert.equal(s.length, 2);
    assert.equal(s[0]!.Handle, 'tee');
    assert.equal(s[0]!['Option1 Name'], 'Size');
    assert.equal(s[1]!['Option1 Name'], '');
    assert.equal(s[1]!['Option1 Value'], 'M');
    assert.equal(s[0]!['Variant Compare At Price'], '29.90');
    assert.equal(s[0]!['Image Src'], 'https://pim/1.jpg');
    assert.equal(s[0]!.Status, 'active');
    const w = wooRows([p]).map((r) => Object.fromEntries(WOO_HEADER.map((h, i) => [h, r[i]])));
    assert.deepEqual(w.map((r) => [r.Type, r.SKU, r.Parent]), [['variable', 'TEE', ''], ['variation', 'TEE-S', 'TEE'], ['variation', 'TEE-M', 'TEE']]);
    assert.equal(w[0]!['Attribute 1 value(s)'], 'S, M');
    assert.deepEqual([w[1]!['Regular price'], w[1]!['Sale price']], ['29.90', '19.90']);
    assert.equal(w[1]!['Weight (kg)'], '0.2');
    assert.equal(w[0]!.Categories, 'Apparel > Tees');
  });
});

describe('file channel orders', () => {
  it('imports an orders sheet (Chinese headers) into the manual store, reserving stock and reviewing', async () => {
    const text = [
      '订单号,下单时间,商家编码,数量,单价,收货人,收货人手机,收货地址,城市,国家,买家留言',
      'WX1001,2026-12-01 10:00,MUG-1,2,10.00,张三,13800000000,人民路 1 号,上海,CN,',
      'WX1001,2026-12-01 10:00,CUP-1,1,8.00,张三,13800000000,人民路 1 号,上海,CN,',
      'WX1002,2026-12-01 11:00,MUG-1,1,,李四,13900000000,中山路 2 号,杭州,CN,fraud test',
      'WX1003,2026-12-01 12:00,NOPE-9,1,5,王五,,解放路 3 号,北京,CN,',
    ].join('\n');
    const iconvLike = (s: string) => Buffer.from(s, 'utf8');
    const s = await session('orders', iconvLike(text), '订单.csv');
    assert.deepEqual(s.mappingErrors, []);
    assert.deepEqual(
      s.columns.map((c: any) => c.target),
      ['order_number', 'placed_at', 'sku', 'quantity', 'price', 'ship_name', 'phone', 'address1', 'city', 'country', 'note'],
    );
    ids.ordersSession = s.id;
    const j = await job(`/v1/imports/sessions/${s.id}/import`);
    assert.equal(j.result.created, 2, JSON.stringify(j.result));
    assert.equal(j.result.failed, 1);
    ids.ordersJob = j.id;
    const rows = (await root.get(`/v1/imports/sessions/${s.id}/rows`)).body.data;
    assert.equal(rows[3].outcome.column, 'sku');

    const list = (await root.get('/v1/orders?q=WX100')).body.data;
    const o1 = list.find((o: any) => o.name === 'WX1001');
    const o2 = list.find((o: any) => o.name === 'WX1002');
    ids.o1 = o1.id;
    ids.o2 = o2.id;
    assert.equal(o1.connection.platform, 'manual');
    assert.equal(o1.totalPrice, '28.00');
    assert.equal(o1.reviewStatus, 'auto_approved');
    assert.equal(o2.reviewStatus, 'held');
    assert.equal(o2.totalPrice, '12.00', 'library price used when the file has none');
    assert.equal((await level('MUG-1')).committed, 3);

    // Same file again: already imported, nothing doubles.
    const again = await session('orders', iconvLike(text), 'again.csv');
    const j2 = await job(`/v1/imports/sessions/${again.id}/import`);
    assert.equal(j2.result.skipped, 2);
    assert.equal((await level('MUG-1')).committed, 3);
  });

  it('exports what is left to ship and imports tracking back', async () => {
    const r = await root.post('/v1/exports', { entity: 'shipments', format: 'xlsx' });
    const j = await waitJob(root, r.body.id, 30_000);
    assert.equal(j.result.rows, 2, 'held order WX1002 is not on the list');
    const [, sheet] = await readXlsx(await download(j.id));
    const head = sheet!.rows[0]!;
    assert.equal(sheet!.rows.length, 3);
    // Fill in the tracking columns, as the warehouse would, and import the file back.
    const filled = sheet!.rows.map((row, i) =>
      i === 0 ? row : head.map((h, c) => (h === 'tracking_company' ? 'SF' : h === 'tracking_number' ? `SF${i}0001` : row[c] ?? '')),
    );
    const csv = filled.map((r) => r.join(',')).join('\n');
    const s = await session('tracking', Buffer.from(csv), 'to-ship-filled.csv');
    assert.deepEqual(s.mappingErrors, []);
    const t = await job(`/v1/imports/sessions/${s.id}/import`);
    assert.equal(t.result.updated, 1, JSON.stringify({ result: t.result, columns: s.columns.map((c: any) => [c.header, c.target]) }));
    const o1 = (await root.get(`/v1/orders/${ids.o1}`)).body;
    assert.equal(o1.fulfillmentStatus, 'fulfilled');
    assert.equal(o1.fulfillments[0].trackingNumber, 'SF10001');
    const mug = await level('MUG-1');
    assert.equal(mug.onHand ?? mug.on_hand, 18, JSON.stringify(mug));
    assert.equal(mug.committed, 1);

    // The held order cannot ship through a tracking file either.
    const held = await session('tracking', Buffer.from('order_number,tracking_number\nWX1002,X1'), 'held.csv');
    await job(`/v1/imports/sessions/${held.id}/check`);
    const hr = (await root.get(`/v1/imports/sessions/${held.id}/rows`)).body.data[0];
    assert.match(hr.outcome.message, /waiting for review/);
  });

  it('ships an order holding the same SKU on two lines, and the check agrees with the import', async () => {
    const o = await session('orders', Buffer.from('order_number,sku,quantity,price\nDUP1,CUP-1,2,8\nDUP1,CUP-1,3,8'), 'dup.csv');
    await job(`/v1/imports/sessions/${o.id}/import`);
    // The to-ship list has one row per line; both come back with tracking.
    const tracking = 'order_number,sku,quantity,tracking_number\nDUP1,CUP-1,2,T1\nDUP1,CUP-1,3,T1';
    const s = await session('tracking', Buffer.from(tracking), 'dup-tracking.csv');
    const check = await job(`/v1/imports/sessions/${s.id}/check`);
    assert.equal(check.result.updated, 1, JSON.stringify(check.result));
    const real = await job(`/v1/imports/sessions/${s.id}/import`);
    assert.equal(real.result.updated, 1, JSON.stringify(real.result));
    assert.equal(real.result.failed, 0);
    const dup = (await root.get(`/v1/orders?q=DUP1`)).body.data[0];
    const d = (await root.get(`/v1/orders/${dup.id}`)).body;
    assert.equal(d.fulfillmentStatus, 'fulfilled');
    assert.deepEqual(d.lineItems.map((l: any) => l.fulfilledQuantity), [2, 3]);
    // Asking for more than is left fails in the check exactly as in the import.
    const over = await session('tracking', Buffer.from('order_number,sku,quantity\nWX1001,MUG-1,9'), 'over.csv');
    const oc = await job(`/v1/imports/sessions/${over.id}/check`);
    assert.equal(oc.result.failed, 1, JSON.stringify(oc.result));
  });

  it('rolls an order batch back: unshipped stock is released, shipped stays shipped, once only', async () => {
    const r = await job(`/v1/imports/${ids.ordersJob}/rollback`);
    assert.equal(r.result.reversed, 2);
    const o2 = (await root.get(`/v1/orders/${ids.o2}`)).body;
    assert.ok(o2.cancelledAt);
    const mug = await level('MUG-1');
    assert.equal(mug.committed, 0);
    assert.equal(mug.onHand ?? mug.on_hand, 18, 'shipped units stay shipped');
    const twice = await root.post(`/v1/imports/${ids.ordersJob}/rollback`);
    assert.equal(twice.status, 409);
  });

  it('rolls back stock, price and product imports', async () => {
    const before = await level('CUP-1');
    const inv = await job('/v1/imports', (() => {
      const f = new FormData();
      f.append('entity', 'inventory');
      f.append('file', new Blob(['sku,location_code,quantity,action\nCUP-1,WH1,50,count\nMUG-1,WH1,5,receive']), 'inv.csv');
      return f;
    })());
    assert.equal(inv.result.updated, 2);
    assert.equal((await level('CUP-1')).available, 50);
    await job(`/v1/imports/${inv.id}/rollback`);
    assert.equal((await level('CUP-1')).available, before.available);
    assert.equal((await level('MUG-1')).onHand ?? (await level('MUG-1')).on_hand, 18);

    const pr = await job('/v1/imports', (() => {
      const f = new FormData();
      f.append('entity', 'prices');
      f.append('file', new Blob(['sku,currency,amount\nMUG-1,USD,99.00\nMUG-1,EUR,9.00']), 'p.csv');
      return f;
    })());
    await job(`/v1/imports/${pr.id}/rollback`);
    const prices = (await root.get('/v1/prices?sku=MUG-1')).body.data;
    assert.deepEqual(prices.map((p: any) => [p.currency, p.amount]), [['USD', '12.00']]);

    const pd = await job('/v1/imports', (() => {
      const f = new FormData();
      f.append('entity', 'products');
      f.append('file', new Blob(['product_code,name\nNEW1,Brand new\nMUG,Renamed mug']), 'pd.csv');
      return f;
    })());
    // Importing the same name again changes nothing: counted as unchanged, not updated.
    const same = await job('/v1/imports', (() => {
      const f = new FormData();
      f.append('entity', 'products');
      f.append('file', new Blob(['product_code,name\nMUG,Renamed mug']), 'same.csv');
      return f;
    })());
    assert.equal(same.result.updated, 0, JSON.stringify(same.result));
    assert.equal(same.result.unchanged, 1);
    const rbSame = await job(`/v1/imports/${same.id}/rollback`);
    assert.doesNotMatch((rbSame.result.notes ?? []).join(' '), /existing products were changed/);
    const rb = await job(`/v1/imports/${pd.id}/rollback`);
    assert.equal(rb.result.reversed, 1);
    assert.match(rb.result.notes.join(' '), /1 existing products were changed/);
    const newOne = (await root.get('/v1/products?q=NEW1&includeArchived=true')).body.data[0];
    assert.equal(newOne.status, 'archived');

    const dry = await root.post('/v1/imports', (() => {
      const f = new FormData();
      f.append('entity', 'prices');
      f.append('dryRun', 'true');
      f.append('file', new Blob(['sku,currency,amount\nMUG-1,USD,1.00']), 'dry.csv');
      return f;
    })());
    await waitJob(root, dry.body.id, 30_000);
    assert.equal((await root.post(`/v1/imports/${dry.body.id}/rollback`)).status, 422);
  });

  it('exports products in Shopify and WooCommerce format', async () => {
    const r = await root.post('/v1/exports', { entity: 'products', template: 'shopify', currency: 'usd' });
    const j = await waitJob(root, r.body.id, 30_000);
    assert.equal(j.status, 'succeeded', JSON.stringify(j));
    const { header, records } = csvRecords((await download(j.id)).toString('utf8'));
    assert.deepEqual(header.slice(0, 3), ['Handle', 'Title', 'Body (HTML)']);
    const mug = records.find((x) => x['Variant SKU'] === 'MUG-1')!;
    assert.equal(mug['Variant Price'], '12.00');
    assert.equal(mug['Option1 Value'], 'Default Title');
    const w = await root.post('/v1/exports', { entity: 'products', template: 'woocommerce' });
    const wj = await waitJob(root, w.body.id, 30_000);
    const wf = csvRecords((await download(wj.id)).toString('utf8'));
    assert.equal(wf.records.find((x) => x.SKU === 'MUG-1')!.Type, 'simple');
    assert.equal((await root.post('/v1/exports', { entity: 'prices', template: 'shopify' })).status, 422);
  });
});
