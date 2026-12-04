import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import type { INestApplication } from '@nestjs/common';
import { secretKeyWarning } from '../src/config.js';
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
