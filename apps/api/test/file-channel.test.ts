import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import type { INestApplication } from '@nestjs/common';
import ExcelJS from 'exceljs';
import { Client, csvForm, resetDatabase, startApp, testEnv, waitJob } from './helpers.js';
import { cellText, decode, readXlsx } from '../src/transfer/sheet.js';
import { utf8FileName } from '../src/common/idempotency.interceptor.js';
import { applyMapping, detectHeaderRow, suggestMapping } from '../src/transfer/mapping.js';

testEnv();

let app: INestApplication;
let root: Client;
let base: string;
const ids: Record<string, string> = {};

async function xlsx(build: (ws: ExcelJS.Worksheet) => void): Promise<Buffer> {
  const wb = new ExcelJS.Workbook();
  build(wb.addWorksheet('Sheet1'));
  return Buffer.from(await wb.xlsx.writeBuffer());
}

function upload(entity: string, content: Buffer | string, filename: string) {
  const form = new FormData();
  form.append('entity', entity);
  form.append('file', new Blob([content]), filename);
  return root.req('POST', '/v1/imports/sessions', form);
}

async function run(path: string, body: unknown = {}) {
  const r = await root.post(path, body);
  assert.equal(r.status, 201, JSON.stringify(r.body));
  const j = await waitJob(root, r.body.id, 30_000);
  assert.equal(j.status, 'succeeded', JSON.stringify(j));
  return j;
}

before(async () => {
  await resetDatabase();
  ({ app, base } = await startApp());
  root = new Client(base);
  await root.login('admin', 'Kestrel7413');
  await root.post('/v1/categories', { code: 'tees', name: 'Tees' });
  ids.loc = (await root.post('/v1/locations', { code: 'WH1', name: 'Warehouse 1', priority: 10 })).body.id;
});

after(async () => {
  await app?.close();
});

describe('file channel: reading and mapping (unit)', () => {
  it('reads every cell as text, never as a number', () => {
    assert.deepEqual(cellText(6901234567890), { text: '6901234567890', numeric: true });
    assert.equal(cellText(1e20).text, '100000000000000000000');
    assert.equal(cellText(19.9).text, '19.9');
    assert.equal(cellText({ formula: 'A1*2', result: 42 }).text, '42');
    assert.equal(cellText({ richText: [{ text: 'Ab' }, { text: 'c' }] }).text, 'Abc');
    assert.equal(cellText(new Date('2026-12-01T00:00:00Z')).text, '2026-12-01');
  });

  it('repairs UTF-8 upload names read as Latin-1', () => {
    assert.equal(utf8FileName(Buffer.from('12月商品.xlsx', 'utf8').toString('latin1')), '12月商品.xlsx');
    assert.equal(utf8FileName('café.csv'), 'café.csv');
    assert.equal(utf8FileName('plain.csv'), 'plain.csv');
  });

  it('finds the header under a title row and guesses Chinese and Shopify headers', () => {
    const rows = [['2026 年 12 月商品清单'], [], ['商品编码', '商品名称', '品牌', '条码', '售价'], ['T1', 'Tee', 'H', '0012345678905', '19.90']];
    assert.equal(detectHeaderRow('products', rows), 2);
    const m = suggestMapping('products', rows[2]!, rows.slice(3), []);
    assert.deepEqual(m.map((c) => c.target), ['product_code', 'name', 'brand', 'barcode', 'price']);
    const shop = suggestMapping('products', ['Handle', 'Title', 'Body (HTML)', 'Vendor', 'Option1 Name', 'Option1 Value', 'Variant SKU', 'Variant Grams', 'Variant Price', 'Variant Compare At Price', 'Variant Barcode', 'Image Src'], [], []);
    assert.deepEqual(shop.map((c) => c.target), ['product_code', 'name', 'description', 'brand', 'option_name:1', 'option_value:1', 'sku', 'weight_grams', 'price', 'compare_at_price', 'barcode', null]);
  });

  it('maps a bare 编码 header from a GBK file to the code (v3.0)', () => {
    // "编码,名称,售价" saved by Excel on Chinese Windows.
    const gbk = Buffer.from([0xb1, 0xe0, 0xc2, 0xeb, 0x2c, 0xc3, 0xfb, 0xb3, 0xc6, 0x2c, 0xca, 0xdb, 0xbc, 0xdb]);
    const header = decode(gbk).split(',');
    assert.deepEqual(header, ['编码', '名称', '售价']);
    assert.deepEqual(suggestMapping('products', header, [], []).map((c) => c.target), ['product_code', 'name', 'price']);
    assert.equal(suggestMapping('inventory', ['编码', '仓库', '数量'], [], [])[0]!.target, 'sku');
    assert.equal(suggestMapping('prices', ['编码', '币种', '价格'], [], [])[0]!.target, 'sku');
  });

  it('carries Shopify option names over a product\'s rows and drops Default Title', () => {
    const cols = suggestMapping('products', ['Handle', 'Option1 Name', 'Option1 Value', 'Variant SKU'], [], []);
    const t = applyMapping('products', cols, [['Handle', 'Option1 Name', 'Option1 Value', 'Variant SKU'], ['tee', 'Size', 'S', 'TEE-S'], ['tee', '', 'M', 'TEE-M'], ['mug', 'Title', 'Default Title', 'MUG']], 1);
    assert.deepEqual(t.header, ['product_code', 'sku', 'option:Size']);
    assert.deepEqual(t.rows, [['tee', 'TEE-S', 'S'], ['tee', 'TEE-M', 'M'], ['mug', 'MUG', '']]);
  });
});

describe('file channel: sessions', () => {
  it('maps an .xlsx with a title row, keeps leading zeros, and flags codes Excel stored as numbers', async () => {
    const file = await xlsx((ws) => {
      ws.addRow(['December catalogue']);
      ws.addRow([]);
      ws.addRow(['商品编码', '商品名称', '品牌', '类目编码', '商家编码', '条码', '售价', '尺码']);
      ws.addRow(['TEE', 'Basic tee', 'Hound', 'tees', 'TEE-0001', '0012345678905', '19.90', 'S']);
      ws.addRow(['TEE', 'Basic tee', 'Hound', 'tees', 'TEE-0002', '0098765432109', '19.90', 'M']);
      ws.addRow(['CAP', 'Cap', 'Hound', 'nope', 'CAP-1', 4006381333931, '9.50', '']);
    });
    const s = await upload('products', file, '12月商品.xlsx');
    assert.equal(s.status, 201, JSON.stringify(s.body));
    assert.equal(s.body.filename, '12月商品.xlsx');
    ids.session = s.body.id;
    assert.equal(s.body.headerRow, 2);
    assert.deepEqual(s.body.mappingErrors, []);
    assert.deepEqual(s.body.columns.map((c: any) => c.target), ['product_code', 'name', 'brand', 'category_code', 'sku', 'barcode', 'price', 'option']);
    assert.equal(s.body.dataRows, 3);
    assert.equal(s.body.warnings.length, 1, JSON.stringify(s.body.warnings));
    assert.match(s.body.warnings[0], /stored by Excel as numbers/);
  });

  it('checks every row without saving and points errors at the column', async () => {
    const j = await run(`/v1/imports/sessions/${ids.session}/check`);
    assert.equal(j.result.dryRun, true);
    const rows = (await root.get(`/v1/imports/sessions/${ids.session}/rows`)).body;
    assert.deepEqual(rows.data.map((r: any) => r.outcome.status), ['created', 'created', 'error']);
    assert.equal(rows.data[2].outcome.column, 'category_code');
    assert.equal(rows.data[2].line, 6);
    assert.equal((await root.get('/v1/products?q=TEE')).body.total, 0, 'a check saves nothing');
    const errors = (await root.get(`/v1/imports/sessions/${ids.session}/rows?filter=errors`)).body;
    assert.equal(errors.total, 1);
    const session = (await root.get(`/v1/imports/sessions/${ids.session}`)).body;
    assert.deepEqual(session.lastCheck.counts, { created: 2, updated: 0, unchanged: 0, skipped: 0, error: 1, applied: 0 });
  });

  it('exports the error rows with the reason', async () => {
    const res = await fetch(`${base}/v1/imports/sessions/${ids.session}/errors`, { headers: { cookie: (root as any).cookie } });
    assert.equal(res.status, 200);
    const [sheet] = await readXlsx(Buffer.from(await res.arrayBuffer()));
    assert.equal(sheet!.rows[0]!.at(-1), 'Error');
    assert.equal(sheet!.rows[1]![0], 'CAP');
    assert.match(sheet!.rows[1]!.at(-1)!, /category_code/);
  });

  it('imports, then re-imports only the fixed rows', async () => {
    const first = await run(`/v1/imports/sessions/${ids.session}/import`);
    assert.equal(first.result.created, 1);
    assert.equal(first.result.failed, 1);
    const tee = (await root.get('/v1/products?q=TEE')).body.data[0];
    const detail = (await root.get(`/v1/products/${tee.id}`)).body;
    assert.deepEqual(detail.variants.map((v: any) => v.barcode).sort(), ['0012345678905', '0098765432109']);
    const prices = (await root.get('/v1/inventory/skus/TEE-0001')).status;
    assert.ok([200, 404].includes(prices));

    // Fix the category cell online (source row 5, column 3) and import what is still pending.
    const ed = await root.patch(`/v1/imports/sessions/${ids.session}/rows`, { edits: [{ row: 5, index: 3, value: 'tees' }] });
    assert.equal(ed.body.edited, 1);
    const pending = (await root.get(`/v1/imports/sessions/${ids.session}/rows?filter=pending`)).body;
    assert.equal(pending.total, 1);
    const second = await run(`/v1/imports/sessions/${ids.session}/import`, { only: 'pending' });
    assert.equal(second.result.rows, 1);
    assert.equal(second.result.created, 1);
    const session = (await root.get(`/v1/imports/sessions/${ids.session}`)).body;
    assert.equal(session.status, 'committed');
    const cap = (await root.get('/v1/products?q=CAP')).body.data[0];
    assert.equal((await root.get(`/v1/products/${cap.id}`)).body.variants[0].barcode, '4006381333931');
    // Prices came in with the products (library default currency).
    const p = await root.get('/v1/prices?sku=TEE-0001');
    assert.equal(p.body.data[0].amount, '19.90');
  });

  it('checks a re-import field by field: what changes, old and new, and rows that change nothing (v3.2)', async () => {
    const file = await xlsx((ws) => {
      ws.addRow(['商品编码', '商品名称', '品牌', '类目编码', '商家编码', '条码', '售价', '尺码']);
      ws.addRow(['TEE', 'Basic tee v2', 'Hound', 'tees', 'TEE-0001', '0012345678905', '21.00', 'S']);
      ws.addRow(['TEE', 'Basic tee v2', 'Hound', 'tees', 'TEE-0002', '0098765432109', '19.90', 'M']);
      ws.addRow(['CAP', 'Cap', 'Hound', 'tees', 'CAP-1', '4006381333931', '9.50', '']);
    });
    const s = await upload('products', file, 'again.xlsx');
    assert.equal(s.status, 201, JSON.stringify(s.body));
    await run(`/v1/imports/sessions/${s.body.id}/check`);
    const rows = (await root.get(`/v1/imports/sessions/${s.body.id}/rows`)).body.data;
    assert.deepEqual(rows.map((r: any) => r.outcome.status), ['updated', 'updated', 'unchanged']);
    assert.deepEqual(rows[0].outcome.changes, [
      { field: 'name', from: 'Basic tee', to: 'Basic tee v2' },
      { field: 'TEE-0001 price USD', from: '19.90', to: '21.00' },
    ]);
    assert.equal(rows[1].outcome.changes, undefined, 'shown once per product');
    const changed = (await root.get(`/v1/imports/sessions/${s.body.id}/rows?filter=changes`)).body;
    assert.equal(changed.total, 2);
    assert.equal((await root.get('/v1/prices?sku=TEE-0001')).body.data[0].amount, '19.90', 'a check saves nothing');
  });

  it('maps a raw Shopify product export with no manual changes', async () => {
    const csv = [
      'Handle,Title,Body (HTML),Vendor,Option1 Name,Option1 Value,Variant SKU,Variant Grams,Variant Price,Variant Compare At Price,Variant Barcode,Image Src',
      'linen-shirt,Linen Shirt,<p>Cool</p>,Studio,Size,S,LIN-S,220,59.00,79.00,0400000000017,https://cdn.example/1.jpg',
      'linen-shirt,,,,,M,LIN-M,230,59.00,79.00,0400000000024,',
      'linen-shirt,,,,,,,,,,,https://cdn.example/2.jpg',
      'gift-card,Gift Card,,Studio,Title,Default Title,GIFT-1,0,10.00,,,',
    ].join('\n');
    const s = await upload('products', Buffer.from(csv), 'products_export.csv');
    assert.equal(s.status, 201, JSON.stringify(s.body));
    assert.deepEqual(s.body.mappingErrors, []);
    const j = await run(`/v1/imports/sessions/${s.body.id}/import`);
    assert.equal(j.result.created, 2, JSON.stringify(j.result));
    assert.equal(j.result.failed, 0, JSON.stringify(j.result.errors));
    const shirt = (await root.get('/v1/products?q=linen-shirt')).body.data[0];
    const d = (await root.get(`/v1/products/${shirt.id}`)).body;
    assert.equal(d.name, 'Linen Shirt');
    assert.deepEqual(d.options, [{ name: 'Size', values: ['S', 'M'] }]);
    assert.deepEqual(d.variants.map((v: any) => [v.sku, v.optionValues.Size, v.barcode, v.weightGrams]), [
      ['LIN-S', 'S', '0400000000017', 220],
      ['LIN-M', 'M', '0400000000024', 230],
    ]);
    const gift = (await root.get('/v1/products?q=gift-card')).body.data[0];
    assert.deepEqual((await root.get(`/v1/products/${gift.id}`)).body.options, []);
    ids.shopifyHeader = 'ok';
  });

  it('saves a template and applies it to the next file with the same layout', async () => {
    const tsv = 'Our ref\tOur label\n' + 'X1\tThing one';
    const s = await root.post('/v1/imports/sessions/paste', { entity: 'products', text: tsv });
    assert.equal(s.status, 201, JSON.stringify(s.body));
    assert.deepEqual(s.body.mappingErrors.length > 0, true, 'unknown headers need mapping');
    const mapped = await root.patch(`/v1/imports/sessions/${s.body.id}`, { columns: [{ index: 0, target: 'product_code' }, { index: 1, target: 'name' }] });
    assert.deepEqual(mapped.body.mappingErrors, []);
    const t = await root.post(`/v1/imports/sessions/${s.body.id}/template`, { name: 'Our ERP' });
    assert.equal(t.status, 201, JSON.stringify(t.body));
    const again = await root.post('/v1/imports/sessions/paste', { entity: 'products', text: 'Our ref\tOur label\nX2\tThing two' });
    assert.equal(again.body.templateId, t.body.id);
    assert.deepEqual(again.body.columns.map((c: any) => c.target), ['product_code', 'name']);
    assert.equal((await root.get('/v1/import-templates?entity=products')).body.length, 1);
    assert.equal((await root.del(`/v1/import-templates/${t.body.id}`)).status, 204);
  });

  it('pastes stock counts and books them through the ledger', async () => {
    const tsv = '仓库\t商家编码\t盘点数量\nWH1\tTEE-0001\t7\nWH1\tNOPE\t3';
    const s = await root.post('/v1/imports/sessions/paste', { entity: 'inventory', text: tsv });
    assert.deepEqual(s.body.columns.map((c: any) => c.target), ['location_code', 'sku', 'quantity']);
    await run(`/v1/imports/sessions/${s.body.id}/import`);
    const rows = (await root.get(`/v1/imports/sessions/${s.body.id}/rows`)).body.data;
    assert.deepEqual(rows.map((r: any) => r.outcome.status), ['updated', 'error']);
    assert.equal(rows[1].outcome.column, 'sku');
    const lvl = (await root.get('/v1/inventory/skus/TEE-0001')).body.locations[0];
    assert.equal(lvl.onHand ?? lvl.on_hand ?? lvl.available, 7);
  });

  it('exports .xlsx with codes as text and reads it back unchanged', async () => {
    const r = await root.post('/v1/exports', { entity: 'products', format: 'xlsx' });
    const j = await waitJob(root, r.body.id, 30_000);
    assert.equal(j.status, 'succeeded', JSON.stringify(j));
    const res = await fetch(`${base}/v1/jobs/${j.id}/file`, { headers: { cookie: (root as any).cookie } });
    assert.match(res.headers.get('content-type')!, /spreadsheetml/);
    const sheets = await readXlsx(Buffer.from(await res.arrayBuffer()));
    assert.deepEqual(sheets.map((s) => s.name), ['Instructions', 'Products']);
    const data = sheets[1]!;
    const bc = data.rows[0]!.indexOf('barcode');
    assert.ok(data.rows.some((row) => row[bc] === '0012345678905'));
    const codeCols = ['product_code', 'sku', 'barcode', 'category_code'].map((h) => data.rows[0]!.indexOf(h));
    const numericCodes = [...data.numericCells].filter((k) => codeCols.includes(Number(k.split(':')[1])));
    assert.deepEqual(numericCodes, [], 'no code was written as a number');
  });

  it('accepts an .xlsx on the plain import endpoint', async () => {
    const file = await xlsx((ws) => {
      ws.addRow(['sku', 'currency', 'amount']);
      ws.addRow(['LIN-S', 'EUR', 49.5]);
    });
    const form = csvForm({ entity: 'prices' }, '', 'x.csv');
    form.set('file', new Blob([file]), 'prices.xlsx');
    const r = await root.req('POST', '/v1/imports', form);
    assert.equal(r.status, 201, JSON.stringify(r.body));
    const j = await waitJob(root, r.body.id, 30_000);
    assert.equal(j.result.updated, 1, JSON.stringify(j.result));
    const p = (await root.get('/v1/prices?sku=LIN-S&currency=EUR')).body.data[0];
    assert.equal(p.amount, '49.50');
  });
});
