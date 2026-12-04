import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import type { INestApplication } from '@nestjs/common';
import { runCli } from '../src/cli.js';
import { Client, csvForm, resetDatabase, startApp, testEnv } from './helpers.js';

testEnv();

let app: INestApplication;
let base: string;
let root: Client;

before(async () => {
  await resetDatabase();
  ({ app, base } = await startApp());
  root = new Client(base);
  await root.login('admin', 'Admin12345');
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
    assert.equal((await root.post('/v1/users', { username: 'rl_erin', displayName: 'Erin', password: 'Password123', roleIds: [role.id] })).status, 201);

    for (let i = 0; i < 5; i++) {
      assert.equal((await new Client(base).login('rl_erin', 'wrong-password', { raw: true })).status, 401);
    }
    assert.equal((await new Client(base).login('rl_erin', 'Password123', { raw: true })).status, 429);

    // A second process (another replica, or the same container after a restart) sees the lock.
    const second = await startApp();
    try {
      assert.equal((await new Client(second.base).login('rl_erin', 'Password123', { raw: true })).status, 429);
    } finally {
      await second.app.close();
    }

    const res = await quietCli(['unlock', 'rl_erin']);
    assert.equal(res.code, 0);
    assert.match(res.out, /unlocked/);
    assert.equal((await new Client(base).login('rl_erin', 'Password123', { raw: true })).status, 200);
    assert.match((await quietCli(['unlock', 'rl_erin'])).out, /was not locked/);
  });

  it('a password reset also clears the lock', async () => {
    for (let i = 0; i < 5; i++) await new Client(base).login('rl_erin', 'wrong-password', { raw: true });
    assert.equal((await new Client(base).login('rl_erin', 'Password123', { raw: true })).status, 429);
    const users = (await root.get('/v1/users?pageSize=100')).body.data;
    const erin = users.find((u: any) => u.username === 'rl_erin');
    assert.equal((await root.req('PUT', `/v1/users/${erin.id}/password`, { password: 'Fresh12345' })).status, 204);
    assert.equal((await new Client(base).login('rl_erin', 'Fresh12345', { raw: true })).status, 200);
  });
});
