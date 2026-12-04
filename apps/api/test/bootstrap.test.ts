import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import type { INestApplication } from '@nestjs/common';
import { runCli, temporaryPassword } from '../src/cli.js';
import { cspFor } from '../src/common/security-headers.js';
import { parseTrustProxy, secretKeyWarning } from '../src/config.js';
import { validatePasswordStrength } from '../src/auth/password.js';
import { Client, resetDatabase, startApp, testEnv } from './helpers.js';

testEnv();
// Deliberately weak: shorter than 10 characters, no digits.
process.env.ADMIN_PASSWORD = 'weakpass';
// ADMIN_USERNAME is optional and defaults to admin.
delete process.env.ADMIN_USERNAME;

let app: INestApplication;
let base: string;

before(async () => {
  await resetDatabase();
  ({ app, base } = await startApp());
});

after(async () => {
  await app?.close();
});

describe('first admin from a weak ADMIN_PASSWORD', () => {
  it('starts anyway and forces a password change at the first sign-in', async () => {
    const c = new Client(base);
    assert.equal((await c.get('/v1/health')).status, 200);
    assert.equal((await c.login('admin', 'weakpass', { raw: true })).status, 200);
    const me = (await c.get('/v1/auth/me')).body;
    assert.equal(me.mustChangePassword, true);
    // The weak password is accepted only for this bootstrap; new passwords must be strong.
    assert.equal((await c.put('/v1/auth/password', { currentPassword: 'weakpass', newPassword: 'short' })).status, 422);
  });

  it('refuses every other API call until the password is changed', async () => {
    const c = new Client(base);
    const login = await c.login('admin', 'weakpass', { raw: true });
    assert.equal(login.body.mustChangePassword, true);
    const blocked = await c.get('/v1/products');
    assert.equal(blocked.status, 403);
    assert.equal(blocked.body.error.code, 'password_change_required');
    assert.equal((await c.post('/v1/api-tokens', { name: 'script', permissions: ['catalog.read'] })).status, 403);
    assert.equal((await c.put('/v1/auth/password', { currentPassword: 'weakpass', newPassword: 'Stronger12345' })).status, 204);
    assert.equal((await c.get('/v1/products')).status, 200);
    assert.equal((await c.get('/v1/auth/me')).body.mustChangePassword, false);
  });
});

describe('secretKeyWarning', () => {
  it('flags the example value and low-variety keys, not random ones', () => {
    assert.ok(secretKeyWarning('change-me-to-a-long-random-string-of-32-chars-or-more'));
    assert.ok(secretKeyWarning('a'.repeat(40)));
    assert.equal(secretKeyWarning('q3V9xKf0Lr7ZpB2mWc8YtN4hJs6Ed1Ga5Uo'), null);
  });
});

describe('TRUST_PROXY', () => {
  it('accepts hops, lists and off, and refuses trusting everyone', () => {
    assert.deepEqual(parseTrustProxy(''), ['loopback']);
    assert.equal(parseTrustProxy('1'), 1);
    assert.equal(parseTrustProxy('false'), false);
    assert.deepEqual(parseTrustProxy('loopback, uniquelocal'), ['loopback', 'uniquelocal']);
    assert.throws(() => parseTrustProxy('true'), /fake its IP/);
  });

  it('takes the client address from a trusted proxy for the audit log', async () => {
    const c = new Client(base);
    // The test client connects over loopback, which is trusted by default.
    await c.req('POST', '/v1/auth/login', { username: 'admin', password: 'wrong-password' }, { 'x-forwarded-for': '203.0.113.7' });
    const root = new Client(base);
    await root.login('admin', 'Stronger12345');
    const log = (await root.get('/v1/audit-logs?action=auth.login_failed')).body;
    assert.equal(log.data[0].ip, '203.0.113.7');
  });
});

describe('security headers', () => {
  it('sends a CSP for the console and a sandbox for uploaded files', async () => {
    const page = await new Client(base).get('/v1/health');
    assert.match(page.headers['content-security-policy']!, /script-src 'self'(;|$)/);
    assert.equal(page.headers['x-content-type-options'], 'nosniff');
    assert.equal(page.headers['x-frame-options'], 'DENY');
    assert.equal(page.headers['strict-transport-security'], undefined, 'no HSTS over plain HTTP');
    assert.match(cspFor('/v1/media/01ABC/file'), /sandbox/);
    assert.match(cspFor('/v1/media/01ABC/public'), /sandbox/);
    assert.match(cspFor('/v1/jobs/01ABC/file'), /sandbox/);
    assert.match(cspFor('/v1/docs'), /unsafe-inline/);
    assert.match(cspFor('/products/1'), /script-src 'self';/, 'no inline scripts in the console');
  });

  it('sends HSTS when a trusted proxy reports HTTPS', async () => {
    const res = await new Client(base).req('GET', '/v1/health', undefined, { 'x-forwarded-proto': 'https' });
    assert.match(res.headers['strict-transport-security']!, /max-age=/);
  });
});

describe('password strength', () => {
  it('refuses short, letter-only and easy-to-guess passwords', () => {
    assert.match(validatePasswordStrength('weakpass')!, /10 characters/);
    assert.match(validatePasswordStrength('abcdefghijk')!, /letters and digits/);
    // The value from .env.example passes the length rule, but is public.
    assert.match(validatePasswordStrength('ChangeMe12345')!, /example value/);
    assert.match(validatePasswordStrength('Admin12345', 'admin')!, /username/);
    assert.match(validatePasswordStrength('MyPassword1')!, /easy to guess/);
    assert.match(validatePasswordStrength('aaaa111aaa1')!, /few different/);
    assert.equal(validatePasswordStrength('Admin12345'), null, 'the username is only checked when known');
    assert.equal(validatePasswordStrength('Kestrel7413', 'admin'), null);
  });
});

describe('cli', () => {
  it('makes temporary passwords that pass the strength rule', () => {
    for (let i = 0; i < 50; i++) assert.equal(validatePasswordStrength(temporaryPassword()), null);
  });

  it('resets a locked-out admin to a temporary password and re-enables them', async () => {
    const lines: string[] = [];
    const log = console.log;
    console.log = (...a: unknown[]) => void lines.push(a.join(' '));
    let code: number;
    try {
      code = await runCli(['reset-password', 'admin']);
    } finally {
      console.log = log;
    }
    assert.equal(code, 0);
    const temp = /Temporary password for "admin": (\S+)/.exec(lines.join('\n'))?.[1];
    assert.ok(temp, lines.join('\n'));
    const c = new Client(base);
    assert.equal((await c.login('admin', 'Stronger12345', { raw: true })).status, 401);
    const login = await c.login('admin', temp!, { raw: true });
    assert.equal(login.status, 200);
    assert.equal(login.body.mustChangePassword, true);
    assert.equal(await runCli(['reset-password', 'nobody']), 1);
  });
});
