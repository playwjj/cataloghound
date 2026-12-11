import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import type { INestApplication } from '@nestjs/common';
import { Client, csvForm, resetDatabase, startApp, testEnv, waitJob } from './helpers.js';
import { csvRecords, parseCsv, toCsv } from '../src/transfer/csv.js';
import { backoffMs } from '../src/jobs/job-worker.js';
import { maskSecret, SecretBox } from '../src/common/secrets.js';
import { JobsService } from '../src/jobs/jobs.service.js';
import { PermanentJobError } from '../src/jobs/jobs.types.js';
import { SYSTEM_ACTOR } from '../src/auth/actor.js';

testEnv();

let app: INestApplication;
let root: Client;
let base: string;
const ids: Record<string, string> = {};

async function runImport(c: Client, entity: string, csv: string, extra: Record<string, string> = {}) {
  const res = await c.req('POST', '/v1/imports', csvForm({ entity, ...extra }, csv));
  assert.equal(res.status, 201, JSON.stringify(res.body));
  return waitJob(c, res.body.id);
}
async function runExport(c: Client, entity: string, filters?: Record<string, string>) {
  const res = await c.post('/v1/exports', { entity, filters });
  assert.equal(res.status, 201, JSON.stringify(res.body));
  const job = await waitJob(c, res.body.id);
  assert.equal(job.status, 'succeeded', JSON.stringify(job));
  const file = await c.get(`/v1/jobs/${job.id}/file`);
  assert.equal(file.status, 200);
  return { job, csv: file.body as string, headers: file.headers };
}

before(async () => {
  await resetDatabase();
  ({ app, base } = await startApp());
  root = new Client(base);
  await root.login('admin', 'Kestrel7413');
  const material = await root.post('/v1/attributes', { code: 'material', name: 'Material', type: 'text' });
  const tags = await root.post('/v1/attributes', {
    code: 'tags',
    name: 'Tags',
    type: 'enum_multi',
    options: [
      { code: 'eco', label: 'Eco' },
      { code: 'new', label: 'New' },
    ],
  });
  const weight = await root.post('/v1/attributes', { code: 'net_weight', name: 'Net weight', type: 'measure', unit: 'g' });
  const cat = await root.post('/v1/categories', { code: 'shirts', name: 'Shirts' });
  ids.category = cat.body.id;
  const tpl = await root.put(`/v1/categories/${ids.category}/attributes`, {
    attributes: [material, tags, weight].map((a) => ({ attributeId: a.body.id, required: false })),
  });
  assert.equal(tpl.status, 200, JSON.stringify(tpl.body));
  const loc = await root.post('/v1/locations', { code: 'SZ', name: 'Shenzhen' });
  ids.location = loc.body.id;
});

after(async () => {
  await app?.close();
});

describe('csv (unit)', () => {
  it('round-trips quotes, newlines, BOM and guards formulas', () => {
    const out = toCsv(['a', 'b'], [['x,"y"', 'line1\nline2'], ['=SUM(A1)', '-5'], ['-x', '']]);
    assert.ok(out.startsWith('﻿'));
    assert.ok(out.includes("'=SUM(A1)"), 'formula is guarded');
    assert.ok(out.includes("'-x"));
    const rows = parseCsv(out);
    assert.deepEqual(rows, [
      ['a', 'b'],
      ['x,"y"', 'line1\nline2'],
      ['=SUM(A1)', '-5'],
      ['-x', ''],
    ]);
    assert.throws(() => csvRecords('a,a\n1,2'), /Duplicate/);
  });

  it('encrypts secrets and backs off exponentially', () => {
    const box = new SecretBox('k'.repeat(40));
    const enc = box.encrypt('shpat_secret');
    assert.notEqual(enc, 'shpat_secret');
    assert.equal(box.decrypt(enc), 'shpat_secret');
    assert.throws(() => new SecretBox('x'.repeat(40)).decrypt(enc));
    assert.equal(maskSecret('shpat_abcd1234'), '••••1234');
    assert.equal(backoffMs(1), 10_000);
    assert.equal(backoffMs(2), 40_000);
    assert.equal(backoffMs(20), 3600_000);
  });
});

describe('product import / export', () => {
  const csv = [
    'product_code,name,brand,category_code,description,sku,variant_title,barcode,weight_grams,option:Size,attr:material,attr:tags,attr:net_weight',
    'SHIRT,Oxford shirt,Hound,shirts,Soft,SHIRT-S,,111,200,S,Cotton,eco|new,250 g',
    'SHIRT,,,,,SHIRT-M,,112,210,M,,,',
    'MUG,Mug,,,,MUG-1,,,,,,,',
    'BAD,Bad,,nope,,BAD-1,,,,,,,',
    ',Orphan,,,,,,,,,,,',
  ].join('\n');

  it('dry run reports without saving', async () => {
    const job = await runImport(root, 'products', csv, { dryRun: 'true' });
    assert.equal(job.status, 'succeeded', JSON.stringify(job));
    assert.equal(job.result.dryRun, true, JSON.stringify(job.result));
    assert.equal(job.result.created, 2, JSON.stringify(job.result));
    assert.equal(job.result.failed, 2);
    assert.equal((await root.get('/v1/products')).body.total, 0);
  });

  it('imports products, variants, options and attributes; reports row errors', async () => {
    const job = await runImport(root, 'products', csv);
    assert.equal(job.status, 'succeeded');
    assert.equal(job.result.created, 2);
    assert.equal(job.result.variantsCreated, 3);
    assert.equal(job.result.failed, 2);
    const rows = job.result.errors.map((e: any) => e.row).sort();
    assert.deepEqual(rows, [5, 6]);
    assert.match(job.result.errors.find((e: any) => e.row === 5).message, /Unknown category_code/);

    const list = (await root.get('/v1/products?q=SHIRT')).body.data;
    const shirt = (await root.get(`/v1/products/${list[0].id}`)).body;
    ids.shirt = shirt.id;
    assert.equal(shirt.brand, 'Hound');
    assert.equal(shirt.categoryId, ids.category);
    assert.deepEqual(shirt.options, [{ name: 'Size', values: ['S', 'M'] }]);
    assert.deepEqual(shirt.variants.map((v: any) => [v.sku, v.barcode, v.weightGrams]), [
      ['SHIRT-S', '111', 200],
      ['SHIRT-M', '112', 210],
    ]);
    const attrs = Object.fromEntries(shirt.attributes.map((a: any) => [a.code, a.value]));
    assert.equal(attrs.material, 'Cotton');
    assert.deepEqual(attrs.tags, ['eco', 'new']);
    assert.deepEqual(attrs.net_weight, { amount: 250, unit: 'g' });

    const logs = await root.get(`/v1/jobs/${job.id}/logs`);
    assert.ok(logs.body.length >= 2);
    // Upload is not downloadable as an output file.
    assert.equal((await root.get(`/v1/jobs/${job.id}/file`)).status, 404);
  });

  it('exports and re-imports the same file without changes', async () => {
    const { csv: out, headers } = await runExport(root, 'products');
    assert.match(headers['content-disposition'] ?? '', /products\.csv/);
    const { header, records } = csvRecords(out);
    assert.ok(header.includes('attr:tags') && header.includes('option:Size'));
    assert.equal(records.length, 3);
    assert.equal(records.find((r) => r.sku === 'SHIRT-S')!['attr:tags'], 'eco|new');

    const before = (await root.get(`/v1/products/${ids.shirt}`)).body;
    const job = await runImport(root, 'products', out);
    assert.equal(job.status, 'succeeded');
    // Nothing differs from the library: both products count as unchanged (v3.2.1).
    assert.equal(job.result.unchanged, 2, JSON.stringify(job.result));
    assert.equal(job.result.updated, 0);
    assert.equal(job.result.failed, 0, JSON.stringify(job.result.errors));
    const afterImport = (await root.get(`/v1/products/${ids.shirt}`)).body;
    assert.deepEqual(afterImport.attributes, before.attributes);
    assert.deepEqual(afterImport.options, before.options);
  });

  it('honours create_only / update_only and keeps a product atomic', async () => {
    const createOnly = await runImport(root, 'products', 'product_code,name\nSHIRT,X\nNEW1,New one', { mode: 'create_only' });
    assert.equal(createOnly.result.created, 1);
    assert.equal(createOnly.result.skipped, 1);
    const updateOnly = await runImport(root, 'products', 'product_code,name\nNOPE,X', { mode: 'update_only' });
    assert.equal(updateOnly.result.skipped, 1);

    // Second row fails (SKU belongs to another product): the whole product is rolled back.
    const atomic = await runImport(root, 'products', 'product_code,name,sku\nPAIR,Pair,PAIR-1\nPAIR,,MUG-1');
    assert.equal(atomic.result.failed, 1);
    assert.match(atomic.result.errors[0].message, /belongs to another product/);
    assert.equal((await root.get('/v1/products?q=PAIR')).body.total, 0);
  });

  it('fails permanently on a bad file', async () => {
    const job = await runImport(root, 'products', 'name,sku\nX,Y');
    assert.equal(job.status, 'failed');
    assert.equal(job.attempts, 1);
    assert.match(job.error, /product_code/);
  });
});

describe('inventory and price import / export', () => {
  it('imports stock counts idempotently and exports levels', async () => {
    const csv = 'sku,location_code,quantity,action\nSHIRT-S,SZ,10,\nSHIRT-M,SZ,5,receive\nNOPE,SZ,1,\nSHIRT-S,XX,1,\nSHIRT-S,SZ,abc,';
    const job = await runImport(root, 'inventory', csv);
    assert.equal(job.status, 'succeeded');
    assert.equal(job.result.updated, 2);
    assert.equal(job.result.failed, 3);

    // Only failed / cancelled jobs can be retried.
    assert.equal((await root.post(`/v1/jobs/${job.id}/retry`)).status, 422);
    const lvl = (await root.get('/v1/inventory/skus/SHIRT-M')).body;
    assert.equal(lvl.totals.onHand, 5);

    const { csv: out } = await runExport(root, 'inventory');
    const recs = csvRecords(out).records;
    assert.deepEqual(
      recs.map((r) => [r.sku, r.location_code, r.on_hand]),
      [
        ['MUG-1', 'SZ', '0'],
        ['SHIRT-M', 'SZ', '5'],
        ['SHIRT-S', 'SZ', '10'],
      ].filter((r) => recs.some((x) => x.sku === r[0])),
    );
    // Re-importing the export as a count changes nothing.
    const again = await runImport(root, 'inventory', out);
    assert.equal(again.result.failed, 0, JSON.stringify(again.result.errors));
    assert.equal(again.result.updated, 0);
    assert.equal((await root.get('/v1/inventory/verify')).body.ok, true);
  });

  it('imports valid prices and reports bad rows', async () => {
    const csv = 'sku,currency,amount,compare_at_amount\nSHIRT-S,usd,19.99,29.99\nSHIRT-M,USD,21,\nSHIRT-M,USD,22,\nNOPE,USD,1,\nMUG-1,EUR,-1,';
    const job = await runImport(root, 'prices', csv);
    assert.equal(job.status, 'succeeded');
    assert.equal(job.result.updated, 2);
    assert.equal(job.result.failed, 3);
    const { csv: out } = await runExport(root, 'prices');
    assert.deepEqual(csvRecords(out).records, [
      { sku: 'SHIRT-M', currency: 'USD', amount: '21.00', compare_at_amount: '' },
      { sku: 'SHIRT-S', currency: 'USD', amount: '19.99', compare_at_amount: '29.99' },
    ]);
  });
});

describe('jobs', () => {
  it('cancels queued jobs, retries them and checks permissions', async () => {
    // A warehouse user can import stock but not products.
    const roles = (await root.get('/v1/roles')).body;
    const wh = roles.find((r: any) => r.code === 'warehouse');
    await root.post('/v1/users', { username: 'whuser', displayName: 'WH', password: 'Warehouse123', roleIds: [wh.id] });
    const c = new Client(base);
    await c.login('whuser', 'Warehouse123');
    const denied = await c.req('POST', '/v1/imports', csvForm({ entity: 'products' }, 'product_code\nX'));
    assert.equal(denied.status, 403);
    const ok = await runImport(c, 'inventory', 'sku,location_code,quantity\nSHIRT-S,SZ,10');
    assert.equal(ok.status, 'succeeded');
    // Users only see their own jobs (warehouse has no sync.operate / audit.read).
    const mine = (await c.get('/v1/jobs')).body;
    assert.equal(mine.total, 1);
    assert.equal((await root.get('/v1/jobs')).body.total > 1, true);

    const bad = await root.post('/v1/exports', { entity: 'products', filters: { nope: 'x' } });
    assert.equal(bad.status, 422);
    const cancel = await root.post(`/v1/jobs/${ok.id}/cancel`);
    assert.equal(cancel.status, 422);
  });

  it('cancels a running job at its next progress checkpoint', async () => {
    const jobs = app.get(JobsService);
    jobs.register({
      type: 'test.slow',
      run: async (ctx) => {
        for (let i = 0; i < 200; i++) {
          await ctx.progress(i, 200);
          await new Promise((r) => setTimeout(r, 25));
        }
        return { done: true };
      },
    });
    const job = await root.post('/v1/jobs/__none__/cancel');
    assert.equal(job.status, 404);
    const created = await jobs.enqueue(SYSTEM_ACTOR, 'test.slow', {});
    for (let i = 0; i < 100 && (await root.get(`/v1/jobs/${created.id}`)).body.status !== 'running'; i++) {
      await new Promise((r) => setTimeout(r, 20));
    }
    assert.equal((await root.post(`/v1/jobs/${created.id}/cancel`)).status, 200);
    const final = await waitJob(root, created.id);
    assert.equal(final.status, 'cancelled');
    assert.ok(final.progress.done < 200);
  });

  it('retries failures with backoff, fails permanent errors at once, and can be retried by hand', async () => {
    const jobs = app.get(JobsService);
    let calls = 0;
    jobs.register({
      type: 'test.flaky',
      maxAttempts: 3,
      run: async () => {
        calls++;
        throw new Error('temporary outage');
      },
    });
    jobs.register({
      type: 'test.bad',
      run: async () => {
        throw new PermanentJobError('bad input');
      },
    });
    const flaky = await jobs.enqueue(SYSTEM_ACTOR, 'test.flaky', {});
    for (let i = 0; i < 100 && calls === 0; i++) await new Promise((r) => setTimeout(r, 20));
    await new Promise((r) => setTimeout(r, 100));
    const queued = (await root.get(`/v1/jobs/${flaky.id}`)).body;
    assert.equal(queued.status, 'queued', 'requeued for a later attempt');
    assert.equal(queued.attempts, 1);
    assert.ok(new Date(queued.runAfter).getTime() > Date.now() + 5_000, 'backoff delays the next attempt');

    const bad = await jobs.enqueue(SYSTEM_ACTOR, 'test.bad', {});
    const failed = await waitJob(root, bad.id);
    assert.equal(failed.status, 'failed');
    assert.equal(failed.attempts, 1);
    assert.equal(failed.error, 'bad input');
    const retried = await root.post(`/v1/jobs/${bad.id}/retry`);
    assert.equal(retried.status, 200);
    assert.equal((await waitJob(root, bad.id)).status, 'failed');
    const logs = (await root.get(`/v1/jobs/${bad.id}/logs`)).body.map((l: any) => l.message).join('\n');
    assert.match(logs, /Retried by admin/);
    // Clean up the backoff job so it does not linger.
    assert.equal((await root.post(`/v1/jobs/${flaky.id}/cancel`)).status, 200);
  });
});
