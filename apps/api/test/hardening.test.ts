import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import type { INestApplication } from '@nestjs/common';
import { runCli } from '../src/cli.js';
import { existsSync } from 'node:fs';
import { DATABASE } from '../src/db/database.js';
import { JobsService } from '../src/jobs/jobs.service.js';
import { Client, csvForm, resetDatabase, startApp, testEnv, waitJob } from './helpers.js';

testEnv();

let app: INestApplication;
let base: string;
let root: Client;

before(async () => {
  await resetDatabase();
  ({ app, base } = await startApp());
  root = new Client(base);
  await root.login('admin', 'Kestrel7413');
});

after(async () => {
  await app?.close();
});

async function quietCli(args: string[]) {
  const lines: string[] = [];
  const log = console.log;
  console.log = (...a: unknown[]) => void lines.push(a.join(' '));
  try {
    return { code: await runCli(args), out: lines.join('\n') };
  } finally {
    console.log = log;
  }
}

describe('idempotent uploads', () => {
  const csv = 'code,name\nIDEM-1,Idempotent product\n';
  const upload = (body: string, key: string, filename = 'data.csv') =>
    root.req('POST', '/v1/imports', csvForm({ entity: 'products', dryRun: 'true' }, body, filename), { 'idempotency-key': key });

  it('replays a retried upload of the same file', async () => {
    const first = await upload(csv, 'imp-1');
    assert.equal(first.status, 201, JSON.stringify(first.body));
    const again = await upload(csv, 'imp-1');
    assert.equal(again.status, 201);
    assert.equal(again.headers['idempotent-replayed'], 'true');
    assert.equal(again.body.id, first.body.id, 'no second job');
  });

  it('rejects the same key with a different file, even with the same form fields', async () => {
    const other = await upload('code,name\nIDEM-2,Another product\n', 'imp-1');
    assert.equal(other.status, 422);
    assert.equal(other.body.error.code, 'idempotency_key_reused');
    const renamed = await upload(csv, 'imp-1', 'renamed.csv');
    assert.equal(renamed.body.error.code, 'idempotency_key_reused');
  });

  it('leaves uploads without a key alone', async () => {
    const a = await root.req('POST', '/v1/imports', csvForm({ entity: 'products', dryRun: 'true' }, csv));
    const b = await root.req('POST', '/v1/imports', csvForm({ entity: 'products', dryRun: 'true' }, csv));
    assert.equal(a.status, 201);
    assert.notEqual(a.body.id, b.body.id);
  });
});

describe('sign-in rate limit', () => {
  it('is shared by every api process and survives restarts; unlock clears it', async () => {
    const roles = (await root.get('/v1/roles')).body;
    const role = roles.find((r: any) => r.code === 'editor');
    assert.equal((await root.post('/v1/users', { username: 'rl_erin', displayName: 'Erin', password: 'Tulip48213', roleIds: [role.id] })).status, 201);

    for (let i = 0; i < 5; i++) {
      assert.equal((await new Client(base).login('rl_erin', 'wrong-password', { raw: true })).status, 401);
    }
    assert.equal((await new Client(base).login('rl_erin', 'Tulip48213', { raw: true })).status, 429);

    // A second process (another replica, or the same container after a restart) sees the lock.
    const second = await startApp();
    try {
      assert.equal((await new Client(second.base).login('rl_erin', 'Tulip48213', { raw: true })).status, 429);
    } finally {
      await second.app.close();
    }

    const res = await quietCli(['unlock', 'rl_erin']);
    assert.equal(res.code, 0);
    assert.match(res.out, /unlocked/);
    assert.equal((await new Client(base).login('rl_erin', 'Tulip48213', { raw: true })).status, 200);
    assert.match((await quietCli(['unlock', 'rl_erin'])).out, /was not locked/);
  });

  it('a password reset also clears the lock', async () => {
    for (let i = 0; i < 5; i++) await new Client(base).login('rl_erin', 'wrong-password', { raw: true });
    assert.equal((await new Client(base).login('rl_erin', 'Tulip48213', { raw: true })).status, 429);
    const users = (await root.get('/v1/users?pageSize=100')).body.data;
    const erin = users.find((u: any) => u.username === 'rl_erin');
    assert.equal((await root.req('PUT', `/v1/users/${erin.id}/password`, { password: 'Fresh12345' })).status, 204);
    assert.equal((await new Client(base).login('rl_erin', 'Fresh12345', { raw: true })).status, 200);
  });
});

describe('signed-in sessions', () => {
  it('lists your sessions and signs out the others, one or all', async () => {
    const roles = (await root.get('/v1/roles')).body;
    const role = roles.find((r: any) => r.code === 'editor');
    await root.post('/v1/users', { username: 'ss_fay', displayName: 'Fay', password: 'Tulip48213', roleIds: [role.id] });
    const [laptop, phone, tablet] = [new Client(base), new Client(base), new Client(base)];
    // Accounts made by an administrator set their own password first.
    await laptop.login('ss_fay', 'Tulip48213');
    assert.equal((await laptop.put('/v1/auth/password', { currentPassword: 'Tulip48213', newPassword: 'Marigold5174' })).status, 204);
    for (const c of [phone, tablet]) assert.equal((await c.login('ss_fay', 'Marigold5174', { raw: true })).status, 200);

    const res = await laptop.get('/v1/auth/sessions');
    assert.equal(res.status, 200, JSON.stringify(res.body));
    const list = res.body;
    assert.equal(list.length, 3);
    assert.equal(list.filter((s: any) => s.current).length, 1);
    assert.equal(list[0].userAgent !== undefined, true);
    const others = list.filter((s: any) => !s.current);

    const current = list.find((s: any) => s.current);
    assert.equal((await laptop.del(`/v1/auth/sessions/${current.id}`)).status, 422, 'not the current one');
    assert.equal((await laptop.del(`/v1/auth/sessions/${others[0].id}`)).status, 204);
    assert.equal((await laptop.del(`/v1/auth/sessions/${others[0].id}`)).status, 404);
    // Someone else's session id is not found either.
    const rootSession = (await root.get('/v1/auth/sessions')).body.find((s: any) => s.current);
    assert.equal((await laptop.del(`/v1/auth/sessions/${rootSession.id}`)).status, 404);

    const all = await laptop.del('/v1/auth/sessions');
    assert.equal(all.status, 200);
    assert.equal(all.body.signedOut, 1);
    assert.equal((await phone.get('/v1/auth/me')).status, 401);
    assert.equal((await tablet.get('/v1/auth/me')).status, 401);
    assert.equal((await laptop.get('/v1/auth/me')).status, 200);
    assert.equal((await laptop.get('/v1/auth/sessions')).body.length, 1);
  });
});

describe('job file retention', () => {
  it('removes the files of long-finished jobs and keeps the jobs', async () => {
    const exp = await root.post('/v1/exports', { entity: 'products' });
    assert.equal(exp.status, 201, JSON.stringify(exp.body));
    const job = await waitJob(root, exp.body.id);
    assert.equal(job.status, 'succeeded');
    assert.equal((await root.get(`/v1/jobs/${job.id}/file`)).status, 200);

    const jobs = app.get(JobsService);
    const db = app.get(DATABASE);
    const { file_key } = await db.selectFrom('jobs').select('file_key').where('id', '=', job.id).executeTakeFirstOrThrow();
    const path = jobs.filePath(file_key!);
    assert.ok(existsSync(path));

    assert.equal(await jobs.purgeOldFiles(), 0, 'recent files are kept');
    await db.updateTable('jobs').set({ finished_at: new Date(Date.now() - 31 * 86400_000) }).where('id', '=', job.id).execute();
    assert.ok((await jobs.purgeOldFiles()) >= 1);
    assert.equal(existsSync(path), false);
    const after = await root.get(`/v1/jobs/${job.id}`);
    assert.equal(after.status, 200);
    assert.equal(after.body.hasFile, false);
    assert.equal((await root.get(`/v1/jobs/${job.id}/file`)).status, 404);
  });
});
