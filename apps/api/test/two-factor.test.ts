import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import type { INestApplication } from '@nestjs/common';
import { base32Decode, base32Encode, currentStep, totpAt, verifyTotp } from '../src/auth/totp.js';
import { runCli } from '../src/cli.js';
import { Client, resetDatabase, startApp, testEnv } from './helpers.js';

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

const policy = (twoFactor: string) => root.req('PUT', '/v1/settings', { twoFactor });

async function newUser(username: string, roleCode = 'editor') {
  const roles = (await root.get('/v1/roles')).body;
  const role = roles.find((r: any) => r.code === roleCode);
  const u = await root.post('/v1/users', { username, displayName: username, password: 'Password123', roleIds: [role.id] });
  assert.equal(u.status, 201, JSON.stringify(u.body));
  return u.body.id as string;
}

/** Sets up the authenticator for a signed-in client and returns its secret. */
async function enroll(c: Client) {
  const setup = await c.post('/v1/auth/two-factor/setup');
  assert.equal(setup.status, 200, JSON.stringify(setup.body));
  assert.match(setup.body.otpauthUrl, /^otpauth:\/\/totp\/CatalogHound(:|%3A)/);
  const secret = setup.body.secret as string;
  const wrong = await c.post('/v1/auth/two-factor/enable', { code: '000000' === totpAt(secret, currentStep()) ? '111111' : '000000' });
  assert.equal(wrong.status, 422);
  const ok = await c.post('/v1/auth/two-factor/enable', { code: totpAt(secret, currentStep()) });
  assert.equal(ok.status, 200, JSON.stringify(ok.body));
  assert.equal(ok.body.enabled, true);
  assert.equal(ok.body.recoveryCodes, undefined, 'no recovery codes: a lost phone is reset by an administrator');
  return { secret };
}

describe('totp', () => {
  it('matches the RFC 6238 test vector and round-trips base32', () => {
    // RFC 6238 appendix B, SHA-1 secret "12345678901234567890", T = 59s -> 94287082 (8 digits); 6 digits: 287082.
    const secret = base32Encode(Buffer.from('12345678901234567890'));
    assert.equal(totpAt(secret, Math.floor(59 / 30)), '287082');
    assert.equal(totpAt(secret, Math.floor(1111111109 / 30)), '081804');
    assert.equal(base32Decode(secret).toString(), '12345678901234567890');
  });

  it('accepts one step of drift and never the same step twice', () => {
    const secret = base32Encode(Buffer.from('12345678901234567890'));
    const now = 1_700_000_000_000;
    const step = currentStep(now);
    assert.equal(verifyTotp(secret, totpAt(secret, step - 1), null, now), step - 1);
    assert.equal(verifyTotp(secret, totpAt(secret, step + 1), null, now), step + 1);
    assert.equal(verifyTotp(secret, totpAt(secret, step - 2), null, now), null);
    assert.equal(verifyTotp(secret, totpAt(secret, step), step, now), null);
    assert.equal(verifyTotp(secret, 'abcdef', null, now), null);
  });
});

describe('two-factor sign-in', () => {
  it('is not offered while the setting is off', async () => {
    assert.equal((await root.get('/v1/settings')).body.twoFactor, 'off');
    assert.equal((await root.post('/v1/auth/two-factor/setup')).status, 422);
    assert.equal((await root.get('/v1/auth/me')).body.twoFactor.policy, 'off');
  });

  it('asks for a code after the password once a user turns it on', async () => {
    assert.equal((await policy('optional')).status, 200);
    await newUser('tf_alice');
    const alice = new Client(base);
    await alice.login('tf_alice', 'Password123');
    const { secret } = await enroll(alice);

    // Password alone no longer signs in.
    const c = new Client(base);
    const step1 = await c.login('tf_alice', 'Password123', { raw: true });
    assert.equal(step1.status, 200);
    assert.equal(step1.body.twoFactorRequired, true);
    assert.equal(step1.headers['set-cookie'], undefined, 'no session before the code');
    assert.equal((await c.get('/v1/auth/me')).status, 401);

    const bad = await c.post('/v1/auth/login/second-factor', { challenge: step1.body.challenge, code: '000000' });
    assert.equal(bad.status, 401);
    // The code used to confirm the setup cannot be replayed; the next one works.
    const replay = await c.post('/v1/auth/login/second-factor', { challenge: step1.body.challenge, code: totpAt(secret, currentStep()) });
    assert.equal(replay.status, 401);
    const good = await c.post('/v1/auth/login/second-factor', { challenge: step1.body.challenge, code: totpAt(secret, currentStep() + 1) });
    assert.equal(good.status, 200, JSON.stringify(good.body));
    assert.equal((await c.get('/v1/auth/me')).body.twoFactor.enabled, true);
    // A used challenge is gone.
    const again = await c.post('/v1/auth/login/second-factor', { challenge: step1.body.challenge, code: totpAt(secret, currentStep() + 1) });
    assert.equal(again.body.error.code, 'challenge_expired');

    const audit = (await root.get('/v1/audit-logs?action=auth.login')).body.data;
    assert.ok(audit.some((e: any) => e.changes?.secondFactor === 'totp'));
  });

  it('drops the challenge after five wrong codes', async () => {
    // Its own user: wrong codes also count toward the sign-in rate limit.
    await newUser('tf_dan');
    const dan = new Client(base);
    await dan.login('tf_dan', 'Password123');
    await enroll(dan);
    const c = new Client(base);
    const s = await c.login('tf_dan', 'Password123', { raw: true });
    for (let i = 0; i < 4; i++) {
      assert.equal((await c.post('/v1/auth/login/second-factor', { challenge: s.body.challenge, code: '000001' })).body.error.code, 'invalid_code');
    }
    const fifth = await c.post('/v1/auth/login/second-factor', { challenge: s.body.challenge, code: '000001' });
    assert.equal(fifth.body.error.code, 'challenge_expired');
  });

  it('when required, makes users without it set it up before anything else', async () => {
    await newUser('tf_carol');
    await newUser('tf_bob');
    const bob = new Client(base);
    await bob.login('tf_bob', 'Password123');
    await enroll(bob);
    assert.equal((await policy('required')).status, 200);
    // The admin has no authenticator yet either: only account setup is reachable.
    assert.equal((await root.get('/v1/products')).body.error.code, 'two_factor_setup_required');
    const rootSecret = (await enroll(root)).secret;
    assert.ok(rootSecret);
    assert.equal((await root.get('/v1/products')).status, 200);

    const carol = new Client(base);
    const login = await carol.login('tf_carol', 'Password123');
    assert.equal(login.body.twoFactorRequired, undefined, 'no code yet: nothing to check');
    assert.equal((await carol.get('/v1/auth/me')).body.twoFactor.setupRequired, true);
    assert.equal((await carol.get('/v1/products')).status, 403);
    await enroll(carol);
    assert.equal((await carol.get('/v1/products')).status, 200);
    // Cannot turn it off while required.
    assert.equal((await carol.req('DELETE', '/v1/auth/two-factor', { password: 'Password123' })).status, 422);
  });

  it('lets an administrator or the CLI reset a lost authenticator', async () => {
    const users = (await root.get('/v1/users?pageSize=100')).body.data;
    const carol = users.find((u: any) => u.username === 'tf_carol');
    assert.equal(carol.twoFactorEnabled, true);
    assert.equal((await root.del(`/v1/users/${carol.id}/two-factor`)).status, 204);
    const c = new Client(base);
    const login = await c.login('tf_carol', 'Password123', { raw: true });
    assert.equal(login.body.twoFactorRequired, undefined);
    assert.equal((await c.get('/v1/auth/me')).body.twoFactor.setupRequired, true, 'required again at next sign-in');

    const log = console.log;
    console.log = () => {};
    try {
      assert.equal(await runCli(['reset-2fa', 'tf_alice']), 0);
    } finally {
      console.log = log;
    }
    const a = new Client(base);
    // Required policy: Alice signs in with the password, then must set it up again.
    assert.equal((await a.login('tf_alice', 'Password123', { raw: true })).body.twoFactorRequired, undefined);
  });

  it('turning the setting off signs in with the password alone, and keeps setups', async () => {
    assert.equal((await policy('off')).status, 200);
    const b = new Client(base);
    const login = await b.login('tf_bob', 'Password123', { raw: true });
    assert.equal(login.body.twoFactorRequired, undefined);
    assert.equal((await b.get('/v1/auth/two-factor')).body.enabled, true, 'still set up for when it is turned on again');
    assert.equal((await policy('optional')).status, 200);
    assert.equal((await new Client(base).login('tf_bob', 'Password123', { raw: true })).body.twoFactorRequired, true);
  });

  it('lets users turn it off themselves when optional, with their password', async () => {
    const b = new Client(base);
    const users = (await root.get('/v1/users?pageSize=100')).body.data;
    const bob = users.find((u: any) => u.username === 'tf_bob');
    // Bob's authenticator: reset by admin, then sign in and test self-service off with a fresh setup.
    await root.del(`/v1/users/${bob.id}/two-factor`);
    await b.login('tf_bob', 'Password123');
    await enroll(b);
    assert.equal((await b.req('DELETE', '/v1/auth/two-factor', { password: 'wrong-password' })).status, 422);
    assert.equal((await b.req('DELETE', '/v1/auth/two-factor', { password: 'Password123' })).status, 204);
    assert.equal((await b.get('/v1/auth/two-factor')).body.enabled, false);
  });
});
