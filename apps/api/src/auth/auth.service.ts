import { HttpStatus, Inject, Injectable } from '@nestjs/common';
import { APP_CONFIG, type AppConfig } from '../config.js';
import { DATABASE, type Database } from '../db/database.js';
import { ApiError } from '../common/errors.js';
import { randomToken, sha256 } from '../common/ids.js';
import { parseJson } from '../common/json.js';
import { toBool } from '../common/pagination.js';
import { AuditService } from '../audit/audit.service.js';
import type { Actor } from './actor.js';
import { LoginRateLimiter } from './rate-limit.js';
import { hashPassword, validatePasswordStrength, verifyPassword } from './password.js';
import { WILDCARD } from './permissions.js';

export const SESSION_COOKIE = 'ch_session';
export const TOKEN_PREFIX = 'chk_';

/** A hash to compare against when the user does not exist (constant-ish timing). */
const DUMMY_HASH =
  'scrypt$16384$8$1$AAAAAAAAAAAAAAAAAAAAAA==$' + Buffer.alloc(64).toString('base64');

@Injectable()
export class AuthService {
  private readonly limiter = new LoginRateLimiter();

  constructor(
    @Inject(DATABASE) private readonly db: Database,
    @Inject(APP_CONFIG) private readonly cfg: AppConfig,
    private readonly audit: AuditService,
  ) {}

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

  async login(username: string, password: string, ip: string | null, userAgent: string | null) {
    const key = `${ip ?? '-'}|${username.toLowerCase()}`;
    const wait = this.limiter.blockedFor(key);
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
      this.limiter.fail(key);
      await this.audit.record(
        { kind: 'system', id: 'system', name: username, userId: null, permissions: [], ip },
        { action: 'auth.login_failed', entityType: 'user', entityId: user?.id },
      );
      throw new ApiError(HttpStatus.UNAUTHORIZED, 'invalid_credentials', 'Invalid username or password');
    }
    this.limiter.reset(key);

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
      { action: 'auth.login', entityType: 'user', entityId: user.id },
    );
    return { token, expiresAt: this.sessionExpiry(now), mustChangePassword: toBool(user.must_change_password) };
  }

  private sessionExpiry(from: Date): Date {
    return new Date(from.getTime() + this.cfg.sessionTtlHours * 3600_000);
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
      .select(['id', 'username', 'display_name', 'email', 'must_change_password'])
      .where('id', '=', actor.id)
      .executeTakeFirstOrThrow();
    return {
      kind: 'user',
      id: user.id,
      username: user.username,
      displayName: user.display_name,
      email: user.email,
      mustChangePassword: toBool(user.must_change_password),
      permissions: actor.permissions,
    };
  }

  async changePassword(actor: Actor, current: string, next: string) {
    if (actor.kind !== 'user') {
      throw new ApiError(HttpStatus.FORBIDDEN, 'forbidden', 'Only users can change passwords');
    }
    const user = await this.db
      .selectFrom('users')
      .select(['password_hash'])
      .where('id', '=', actor.id)
      .executeTakeFirstOrThrow();
    if (!(await verifyPassword(current, user.password_hash))) {
      throw new ApiError(HttpStatus.UNPROCESSABLE_ENTITY, 'validation_failed', 'Current password is incorrect');
    }
    const weak = validatePasswordStrength(next);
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
