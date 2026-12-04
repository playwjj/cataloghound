import { HttpStatus, Inject, Injectable } from '@nestjs/common';
import { can, type Actor } from '../auth/actor.js';
import { TOKEN_PREFIX } from '../auth/auth.service.js';
import { isPermission } from '../auth/permissions.js';
import { AuditService } from '../audit/audit.service.js';
import { DATABASE, type Database } from '../db/database.js';
import { ApiError, invalid, notFound } from '../common/errors.js';
import { newId, randomToken, sha256 } from '../common/ids.js';
import { parseJson } from '../common/json.js';

@Injectable()
export class TokensService {
  constructor(
    @Inject(DATABASE) private readonly db: Database,
    private readonly audit: AuditService,
  ) {}

  async list() {
    const rows = await this.db
      .selectFrom('api_tokens')
      .innerJoin('users', 'users.id', 'api_tokens.created_by')
      .selectAll('api_tokens')
      .select('users.username as creator')
      .orderBy('api_tokens.created_at', 'desc')
      .execute();
    return rows.map((r) => ({
      id: r.id,
      name: r.name,
      prefix: r.token_prefix,
      permissions: parseJson<string[]>(r.permissions, []),
      createdBy: { id: r.created_by, username: r.creator },
      expiresAt: r.expires_at,
      revokedAt: r.revoked_at,
      lastUsedAt: r.last_used_at,
      lastUsedIp: r.last_used_ip,
      createdAt: r.created_at,
    }));
  }

  /** The plaintext token is returned once, here, and never stored. */
  async create(actor: Actor, dto: { name: string; permissions: string[]; expiresAt?: Date }) {
    if (actor.kind !== 'user') {
      throw new ApiError(HttpStatus.FORBIDDEN, 'forbidden', 'API tokens cannot create tokens');
    }
    const bad = dto.permissions.filter((p) => !isPermission(p));
    if (bad.length) throw invalid('Unknown permission codes', { unknown: bad });
    const beyond = dto.permissions.filter((p) => !can(actor, p));
    if (beyond.length) throw invalid('Token cannot exceed your own permissions', { beyond });
    if (dto.expiresAt && dto.expiresAt <= new Date()) throw invalid('expiresAt must be in the future');

    const token = TOKEN_PREFIX + randomToken();
    const id = newId();
    const permissions = [...new Set(dto.permissions)].sort();
    await this.db
      .insertInto('api_tokens')
      .values({
        id,
        name: dto.name,
        token_hash: sha256(token),
        token_prefix: token.slice(0, 12),
        permissions: JSON.stringify(permissions),
        created_by: actor.id,
        expires_at: dto.expiresAt ?? null,
        revoked_at: null,
        last_used_at: null,
        last_used_ip: null,
        created_at: new Date(),
      })
      .execute();
    await this.audit.record(actor, {
      action: 'token.created',
      entityType: 'api_token',
      entityId: id,
      changes: { name: dto.name, permissions, expiresAt: dto.expiresAt ?? null },
    });
    return { id, name: dto.name, token, permissions, expiresAt: dto.expiresAt ?? null };
  }

  async revoke(actor: Actor, id: string) {
    const row = await this.db.selectFrom('api_tokens').select(['id', 'revoked_at']).where('id', '=', id).executeTakeFirst();
    if (!row) throw notFound('API token');
    if (row.revoked_at) return;
    await this.db.updateTable('api_tokens').set({ revoked_at: new Date() }).where('id', '=', id).execute();
    await this.audit.record(actor, { action: 'token.revoked', entityType: 'api_token', entityId: id });
  }
}
