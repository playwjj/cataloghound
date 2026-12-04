import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import type { INestApplication } from '@nestjs/common';
import { Client, resetDatabase, startApp, testEnv } from './helpers.js';

testEnv();
// Deliberately weak: shorter than 10 characters, no digits.
process.env.ADMIN_PASSWORD = 'weakpass';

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
    assert.equal((await c.login('admin', 'weakpass')).status, 200);
    const me = (await c.get('/v1/auth/me')).body;
    assert.equal(me.mustChangePassword, true);
    // The weak password is accepted only for this bootstrap; new passwords must be strong.
    assert.equal((await c.put('/v1/auth/password', { currentPassword: 'weakpass', newPassword: 'short' })).status, 422);
  });
});
