import { HttpStatus, Inject, Injectable } from '@nestjs/common';
import { APP_CONFIG, type AppConfig } from '../config.js';
import { DATABASE, type Database } from '../db/database.js';
import { ApiError, invalid, notFound } from '../common/errors.js';
import { randomToken, sha256 } from '../common/ids.js';
import { parseJson } from '../common/json.js';
import { toBool } from '../common/pagination.js';
import { AuditService } from '../audit/audit.service.js';
import type { Actor } from './actor.js';
import { LoginRateLimiter } from './rate-limit.js';
import { hashPassword, validatePasswordStrength, verifyPassword } from './password.js';
import { SecretBox } from '../common/secrets.js';
import { SettingsService } from '../settings/settings.service.js';
import { verifyTotp } from './totp.js';
import { WILDCARD } from './permissions.js';

export const SESSION_COOKIE = 'ch_session';
export const TOKEN_PREFIX = 'chk_';

/** How long the code step may follow the password step, and how many wrong codes it allows. */
const CHALLENGE_MS = 5 * 60_000;
const CHALLENGE_ATTEMPTS = 5;

export type LoginResult =
  | { token: string; expiresAt: Date; mustChangePassword: boolean; twoFactorRequired?: undefined }
  | { twoFactorRequired: true; challenge: string; challengeExpiresAt: Date };

/** A hash to compare against when the user does not exist (constant-ish timing). */
const DUMMY_HASH =
  'scrypt$16384$8$1$AAAAAAAAAAAAAAAAAAAAAA==$' + Buffer.alloc(64).toString('base64');

@Injectable()
export class AuthService {
  private readonly limiter: LoginRateLimiter;
  private readonly box: SecretBox;

  constructor(
    @Inject(DATABASE) private readonly db: Database,
    @Inject(APP_CONFIG) private readonly cfg: AppConfig,
    private readonly audit: AuditService,
    private readonly settings: SettingsService,
  ) {
    this.box = new SecretBox(cfg.secretKey);
    this.limiter = new LoginRateLimiter(db);
  }

  /** Clears failed sign-in locks for a username (CLI unlock, password reset). */
  unlockSignIn(username: string): Promise<number> {
    return this.limiter.unlock(username);
  }

  async permissionsForUser(userId: string): Promise<string[]> {
    const rows = await this.db
      .selectFrom('user_roles')
      .innerJoin('roles', 'roles.id', 'user_roles.role_id')
      .select('roles.permissions')
      .where('user_roles.user_id', '=', userId)
      .execute();
    const set = new Set<string>();
    for (const r of rows) for (const p of parseJson<string[]>(r.permissions, [])) set.add(p);
    return [...set].sort();
  }

  async login(username: string, password: string, ip: string | null, userAgent: string | null): Promise<LoginResult> {
    const wait = await this.limiter.blockedFor(ip, username);
    if (wait > 0) {
      throw new ApiError(
        HttpStatus.TOO_MANY_REQUESTS,
        'too_many_requests',
        `Too many failed attempts, retry in ${wait}s`,
      );
    }
    const user = await this.db
      .selectFrom('users')
      .selectAll()
      .where('username', '=', username)
      .executeTakeFirst();
    const ok = await verifyPassword(password, user?.password_hash ?? DUMMY_HASH);
    if (!user || !ok || !toBool(user.is_active)) {
      await this.limiter.fail(ip, username);
      await this.audit.record(
        { kind: 'system', id: 'system', name: username, userId: null, permissions: [], ip },
        { action: 'auth.login_failed', entityType: 'user', entityId: user?.id },
      );
      throw new ApiError(HttpStatus.UNAUTHORIZED, 'invalid_credentials', 'Invalid username or password');
    }
    const { twoFactor } = await this.settings.get();
    if (twoFactor !== 'off' && user.totp_secret) {
      // Password is right; the session waits for the authenticator code.
      const challenge = randomToken();
      const now = new Date();
      const challengeExpiresAt = new Date(now.getTime() + CHALLENGE_MS);
      await this.db.deleteFrom('login_challenges').where('expires_at', '<', now).execute();
      await this.db
        .insertInto('login_challenges')
        .values({
          id: sha256(challenge),
          user_id: user.id,
          ip,
          user_agent: userAgent?.slice(0, 255) ?? null,
          attempts: 0,
          created_at: now,
          expires_at: challengeExpiresAt,
        })
        .execute();
      return { twoFactorRequired: true, challenge, challengeExpiresAt };
    }
    await this.limiter.reset(ip, username);
    return this.startSession(user, ip, userAgent, 'password');
  }

  /**
   * Second sign-in step: a code from the authenticator app. Wrong codes count
   * toward the same limit as wrong passwords. A lost phone is reset by an
   * administrator (or the CLI).
   */
  async loginSecondFactor(challenge: string, code: string, ip: string | null, userAgent: string | null): Promise<LoginResult> {
    const now = new Date();
    const row = await this.db
      .selectFrom('login_challenges')
      .innerJoin('users', 'users.id', 'login_challenges.user_id')
      .select(['login_challenges.id as cid', 'login_challenges.attempts', 'login_challenges.expires_at', 'users.username'])
      .where('login_challenges.id', '=', sha256(challenge))
      .executeTakeFirst();
    if (!row || row.expires_at <= now) {
      throw new ApiError(HttpStatus.UNAUTHORIZED, 'challenge_expired', 'Sign-in timed out. Enter your password again.');
    }
    const wait = await this.limiter.blockedFor(ip, row.username);
    if (wait > 0) {
      throw new ApiError(HttpStatus.TOO_MANY_REQUESTS, 'too_many_requests', `Too many failed attempts, retry in ${wait}s`);
    }
    const user = await this.db.selectFrom('users').selectAll().where('username', '=', row.username).executeTakeFirstOrThrow();
    const method = toBool(user.is_active) && user.totp_secret ? await this.checkSecondFactor(user, code) : null;
    if (!method) {
      await this.limiter.fail(ip, row.username);
      const attempts = row.attempts + 1;
      if (attempts >= CHALLENGE_ATTEMPTS) await this.db.deleteFrom('login_challenges').where('id', '=', row.cid).execute();
      else await this.db.updateTable('login_challenges').set({ attempts }).where('id', '=', row.cid).execute();
      await this.audit.record(
        { kind: 'system', id: 'system', name: row.username, userId: null, permissions: [], ip },
        { action: 'auth.login_failed', entityType: 'user', entityId: user.id, changes: { step: 'second_factor' } },
      );
      throw new ApiError(
        HttpStatus.UNAUTHORIZED,
        attempts >= CHALLENGE_ATTEMPTS ? 'challenge_expired' : 'invalid_code',
        attempts >= CHALLENGE_ATTEMPTS ? 'Too many wrong codes. Enter your password again.' : 'Invalid code',
      );
    }
    await this.db.deleteFrom('login_challenges').where('id', '=', row.cid).execute();
    await this.limiter.reset(ip, row.username);
    return this.startSession(user, ip, userAgent, method);
  }

  /** Accepts a current authenticator code, once. */
  private async checkSecondFactor(
    user: { id: string; totp_secret: string | null; totp_last_step: number | null },
    code: string,
  ): Promise<'totp' | null> {
    const step = verifyTotp(this.box.decrypt(user.totp_secret!), code, user.totp_last_step);
    if (step === null) return null;
    // Only one request can claim a step: the condition makes replays lose.
    const res = await this.db
      .updateTable('users')
      .set({ totp_last_step: step })
      .where('id', '=', user.id)
      .where((eb) => eb.or([eb('totp_last_step', 'is', null), eb('totp_last_step', '<', step)]))
      .executeTakeFirst();
    return Number(res.numUpdatedRows) === 1 ? 'totp' : null;
  }

  private async startSession(
    user: { id: string; username: string; must_change_password: number },
    ip: string | null,
    userAgent: string | null,
    method: 'password' | 'totp',
  ): Promise<LoginResult> {
    const token = randomToken();
    const now = new Date();
    await this.db
      .insertInto('sessions')
      .values({
        id: sha256(token),
        user_id: user.id,
        ip,
        user_agent: userAgent?.slice(0, 255) ?? null,
        created_at: now,
        last_seen_at: now,
        expires_at: this.sessionExpiry(now),
      })
      .execute();
    await this.db.updateTable('users').set({ last_login_at: now }).where('id', '=', user.id).execute();
    await this.audit.record(
      { kind: 'user', id: user.id, name: user.username, userId: user.id, permissions: [], ip },
      { action: 'auth.login', entityType: 'user', entityId: user.id, ...(method !== 'password' && { changes: { secondFactor: method } }) },
    );
    return { token, expiresAt: this.sessionExpiry(now), mustChangePassword: toBool(user.must_change_password) };
  }

  private sessionExpiry(from: Date): Date {
    return new Date(from.getTime() + this.cfg.sessionTtlHours * 3600_000);
  }

  /** The signed-in user's sessions (devices), most recently used first. */
  async sessions(actor: Actor) {
    if (actor.kind !== 'user') throw new ApiError(HttpStatus.FORBIDDEN, 'forbidden', 'Only signed-in users have sessions');
    const rows = await this.db
      .selectFrom('sessions')
      .select(['id', 'ip', 'user_agent', 'created_at', 'last_seen_at'])
      .where('user_id', '=', actor.id)
      .where('expires_at', '>', new Date())
      .orderBy('last_seen_at', 'desc')
      .execute();
    return rows.map((r) => ({
      id: r.id,
      ip: r.ip,
      userAgent: r.user_agent,
      createdAt: r.created_at,
      lastSeenAt: r.last_seen_at,
      current: r.id === actor.sessionId,
    }));
  }

  /** Signs out one of the user's other sessions, or all of them (id omitted). Returns how many. */
  async revokeSessions(actor: Actor, id?: string): Promise<number> {
    if (actor.kind !== 'user') throw new ApiError(HttpStatus.FORBIDDEN, 'forbidden', 'Only signed-in users have sessions');
    if (id && id === actor.sessionId) throw invalid('This is the current session; sign out instead');
    let q = this.db.deleteFrom('sessions').where('user_id', '=', actor.id).where('id', '!=', actor.sessionId ?? '');
    if (id) q = q.where('id', '=', id);
    const n = Number((await q.executeTakeFirst()).numDeletedRows);
    if (id && n === 0) throw notFound('Session');
    if (n > 0) {
      await this.audit.record(actor, { action: 'user.sessions_revoked', entityType: 'user', entityId: actor.id, changes: { count: n } });
    }
    return n;
  }

  async logout(sessionId: string): Promise<void> {
    await this.db.deleteFrom('sessions').where('id', '=', sessionId).execute();
  }

  async actorFromSession(token: string, ip: string | null): Promise<Actor | null> {
    const id = sha256(token);
    const row = await this.db
      .selectFrom('sessions')
      .innerJoin('users', 'users.id', 'sessions.user_id')
      .select([
        'sessions.id as sid',
        'sessions.expires_at',
        'sessions.last_seen_at',
        'users.id as uid',
        'users.username',
        'users.is_active',
        'users.must_change_password',
        'users.totp_secret',
      ])
      .where('sessions.id', '=', id)
      .executeTakeFirst();
    const now = new Date();
    if (!row || row.expires_at <= now || !toBool(row.is_active)) return null;
    // Sliding expiry, written at most once a minute.
    if (now.getTime() - row.last_seen_at.getTime() > 60_000) {
      await this.db
        .updateTable('sessions')
        .set({ last_seen_at: now, expires_at: this.sessionExpiry(now) })
        .where('id', '=', id)
        .execute();
    }
    return {
      kind: 'user',
      id: row.uid,
      name: row.username,
      userId: row.uid,
      permissions: await this.permissionsForUser(row.uid),
      sessionId: row.sid,
      mustChangePassword: toBool(row.must_change_password),
      twoFactorSetupRequired: !row.totp_secret && (await this.settings.get()).twoFactor === 'required',
      ip,
    };
  }

  async actorFromApiToken(token: string, ip: string | null): Promise<Actor | null> {
    if (!token.startsWith(TOKEN_PREFIX)) return null;
    const row = await this.db
      .selectFrom('api_tokens')
      .innerJoin('users', 'users.id', 'api_tokens.created_by')
      .select([
        'api_tokens.id',
        'api_tokens.name',
        'api_tokens.permissions',
        'api_tokens.expires_at',
        'api_tokens.revoked_at',
        'api_tokens.created_by',
        'api_tokens.last_used_at',
        'users.is_active',
      ])
      .where('api_tokens.token_hash', '=', sha256(token))
      .executeTakeFirst();
    const now = new Date();
    if (!row || row.revoked_at || (row.expires_at && row.expires_at <= now) || !toBool(row.is_active)) {
      return null;
    }
    // A token can never exceed its creator's current permissions.
    const owner = await this.permissionsForUser(row.created_by);
    const granted = parseJson<string[]>(row.permissions, []);
    const effective = owner.includes(WILDCARD) ? granted : granted.filter((p) => owner.includes(p));
    if (!row.last_used_at || now.getTime() - row.last_used_at.getTime() > 60_000) {
      await this.db
        .updateTable('api_tokens')
        .set({ last_used_at: now, last_used_ip: ip })
        .where('id', '=', row.id)
        .execute();
    }
    return {
      kind: 'token',
      id: row.id,
      name: `token:${row.name}`,
      userId: row.created_by,
      permissions: effective,
      ip,
    };
  }

  async me(actor: Actor) {
    if (actor.kind !== 'user') {
      return { kind: actor.kind, id: actor.id, name: actor.name, permissions: actor.permissions };
    }
    const user = await this.db
      .selectFrom('users')
      .select(['id', 'username', 'display_name', 'email', 'must_change_password', 'totp_secret'])
      .where('id', '=', actor.id)
      .executeTakeFirstOrThrow();
    const { twoFactor } = await this.settings.get();
    return {
      kind: 'user',
      id: user.id,
      username: user.username,
      displayName: user.display_name,
      email: user.email,
      mustChangePassword: toBool(user.must_change_password),
      twoFactor: {
        policy: twoFactor,
        enabled: !!user.totp_secret,
        setupRequired: !user.totp_secret && twoFactor === 'required',
      },
      permissions: actor.permissions,
    };
  }

  async changePassword(actor: Actor, current: string, next: string) {
    if (actor.kind !== 'user') {
      throw new ApiError(HttpStatus.FORBIDDEN, 'forbidden', 'Only users can change passwords');
    }
    const user = await this.db
      .selectFrom('users')
      .select(['password_hash', 'username'])
      .where('id', '=', actor.id)
      .executeTakeFirstOrThrow();
    if (!(await verifyPassword(current, user.password_hash))) {
      throw new ApiError(HttpStatus.UNPROCESSABLE_ENTITY, 'validation_failed', 'Current password is incorrect');
    }
    const weak = validatePasswordStrength(next, user.username);
    if (weak) throw new ApiError(HttpStatus.UNPROCESSABLE_ENTITY, 'validation_failed', weak);
    await this.db
      .updateTable('users')
      .set({ password_hash: await hashPassword(next), must_change_password: 0, updated_at: new Date() })
      .where('id', '=', actor.id)
      .execute();
    // Sign out every other session of this user.
    await this.db
      .deleteFrom('sessions')
      .where('user_id', '=', actor.id)
      .where('id', '!=', actor.sessionId ?? '')
      .execute();
    await this.audit.record(actor, { action: 'user.password_changed', entityType: 'user', entityId: actor.id });
  }
}
