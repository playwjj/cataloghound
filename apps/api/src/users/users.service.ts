import { Inject, Injectable } from '@nestjs/common';
import type { Actor } from '../auth/actor.js';
import { hashPassword, validatePasswordStrength } from '../auth/password.js';
import { WILDCARD } from '../auth/permissions.js';
import { AuditService, diff, type Executor } from '../audit/audit.service.js';
import { DATABASE, type Database } from '../db/database.js';
import { conflict, invalid, notFound } from '../common/errors.js';
import { newId } from '../common/ids.js';
import { parseJson } from '../common/json.js';
import { toBool, type Page } from '../common/pagination.js';

export interface UserView {
  id: string;
  username: string;
  displayName: string;
  email: string | null;
  isActive: boolean;
  mustChangePassword: boolean;
  twoFactorEnabled: boolean;
  lastLoginAt: Date | null;
  roles: Array<{ id: string; code: string; name: string }>;
  createdAt: Date;
  updatedAt: Date;
}

@Injectable()
export class UsersService {
  constructor(
    @Inject(DATABASE) private readonly db: Database,
    private readonly audit: AuditService,
  ) {}

  async list(q: { page: number; pageSize: number; q?: string }): Promise<Page<UserView>> {
    let query = this.db.selectFrom('users');
    if (q.q) {
      const like = `%${q.q}%`;
      query = query.where((eb) =>
        eb.or([eb('username', 'like', like), eb('display_name', 'like', like), eb('email', 'like', like)]),
      );
    }
    const [rows, count] = await Promise.all([
      query
        .select('id')
        .orderBy('created_at', 'asc')
        .limit(q.pageSize)
        .offset((q.page - 1) * q.pageSize)
        .execute(),
      query.select((eb) => eb.fn.countAll<number>().as('n')).executeTakeFirstOrThrow(),
    ]);
    const data = await Promise.all(rows.map((r) => this.get(r.id)));
    return { data, page: q.page, pageSize: q.pageSize, total: Number(count.n) };
  }

  async get(id: string): Promise<UserView> {
    const u = await this.db.selectFrom('users').selectAll().where('id', '=', id).executeTakeFirst();
    if (!u) throw notFound('User');
    const roles = await this.db
      .selectFrom('user_roles')
      .innerJoin('roles', 'roles.id', 'user_roles.role_id')
      .select(['roles.id', 'roles.code', 'roles.name'])
      .where('user_roles.user_id', '=', id)
      .execute();
    return {
      id: u.id,
      username: u.username,
      displayName: u.display_name,
      email: u.email,
      isActive: toBool(u.is_active),
      mustChangePassword: toBool(u.must_change_password),
      twoFactorEnabled: !!u.totp_secret,
      lastLoginAt: u.last_login_at,
      roles,
      createdAt: u.created_at,
      updatedAt: u.updated_at,
    };
  }

  private async assertRoles(roleIds: string[]) {
    if (!roleIds.length) return;
    const found = await this.db.selectFrom('roles').select('id').where('id', 'in', roleIds).execute();
    const unknown = [...new Set(roleIds)].filter((id) => !found.some((f) => f.id === id));
    if (unknown.length) throw invalid('Unknown role id', { roleIds: unknown });
  }

  /** Assigning a super admin role requires being super admin. */
  private async assertCanAssign(actor: Actor, roleIds: string[]) {
    if (actor.permissions.includes(WILDCARD) || !roleIds.length) return;
    const roles = await this.db.selectFrom('roles').select('permissions').where('id', 'in', roleIds).execute();
    for (const r of roles) {
      const perms = parseJson<string[]>(r.permissions, []);
      if (perms.some((p) => !actor.permissions.includes(p))) {
        throw invalid('Cannot assign a role with permissions you do not have');
      }
    }
  }

  async create(
    actor: Actor,
    dto: { username: string; displayName: string; email?: string; password: string; roleIds: string[] },
    opts: { mustChangePassword?: boolean; allowWeakPassword?: boolean } = {},
  ): Promise<UserView> {
    const weak = validatePasswordStrength(dto.password, dto.username);
    if (weak && !opts.allowWeakPassword) throw invalid(weak);
    await this.assertRoles(dto.roleIds);
    await this.assertCanAssign(actor, dto.roleIds);
    const exists = await this.db.selectFrom('users').select('id').where('username', '=', dto.username).executeTakeFirst();
    if (exists) throw conflict('Username already taken');
    const id = newId();
    const now = new Date();
    await this.db.transaction().execute(async (trx) => {
      await trx
        .insertInto('users')
        .values({
          id,
          username: dto.username,
          display_name: dto.displayName,
          email: dto.email ?? null,
          password_hash: await hashPassword(dto.password),
          is_active: 1,
          must_change_password: opts.mustChangePassword === false ? 0 : 1,
          last_login_at: null,
          created_at: now,
          updated_at: now,
        })
        .execute();
      if (dto.roleIds.length) {
        await trx
          .insertInto('user_roles')
          .values([...new Set(dto.roleIds)].map((role_id) => ({ user_id: id, role_id })))
          .execute();
      }
      await this.audit.record(
        actor,
        {
          action: 'user.created',
          entityType: 'user',
          entityId: id,
          changes: { username: dto.username, displayName: dto.displayName, roleIds: dto.roleIds },
        },
        trx,
      );
    });
    return this.get(id);
  }

  async update(
    actor: Actor,
    id: string,
    dto: { displayName?: string; email?: string | null; isActive?: boolean; roleIds?: string[] },
  ): Promise<UserView> {
    const before = await this.get(id);
    if (dto.roleIds) {
      await this.assertRoles(dto.roleIds);
      await this.assertCanAssign(actor, dto.roleIds);
    }
    if (actor.id === id && dto.isActive === false) throw invalid('You cannot disable your own account');
    await this.db.transaction().execute(async (trx) => {
      await trx
        .updateTable('users')
        .set({
          ...(dto.displayName !== undefined && { display_name: dto.displayName }),
          ...(dto.email !== undefined && { email: dto.email }),
          ...(dto.isActive !== undefined && { is_active: dto.isActive ? 1 : 0 }),
          updated_at: new Date(),
        })
        .where('id', '=', id)
        .execute();
      if (dto.roleIds) {
        await trx.deleteFrom('user_roles').where('user_id', '=', id).execute();
        if (dto.roleIds.length) {
          await trx
            .insertInto('user_roles')
            .values([...new Set(dto.roleIds)].map((role_id) => ({ user_id: id, role_id })))
            .execute();
        }
      }
      if (dto.isActive === false) await trx.deleteFrom('sessions').where('user_id', '=', id).execute();
      await this.assertSuperAdminRemains(trx);
      await this.audit.record(
        actor,
        {
          action: 'user.updated',
          entityType: 'user',
          entityId: id,
          changes: diff(
            {
              displayName: before.displayName,
              email: before.email,
              isActive: before.isActive,
              roleIds: before.roles.map((r) => r.id).sort(),
            },
            {
              ...(dto.displayName !== undefined && { displayName: dto.displayName }),
              ...(dto.email !== undefined && { email: dto.email }),
              ...(dto.isActive !== undefined && { isActive: dto.isActive }),
              ...(dto.roleIds && { roleIds: [...dto.roleIds].sort() }),
            },
          ),
        },
        trx,
      );
    });
    return this.get(id);
  }

  /** There must always be at least one active super admin. */
  private async assertSuperAdminRemains(trx: Executor) {
    const row = await trx
      .selectFrom('users')
      .innerJoin('user_roles', 'user_roles.user_id', 'users.id')
      .innerJoin('roles', 'roles.id', 'user_roles.role_id')
      .select((eb) => eb.fn.countAll<number>().as('n'))
      .where('roles.code', '=', 'super_admin')
      .where('users.is_active', '=', 1)
      .executeTakeFirstOrThrow();
    if (Number(row.n) < 1) throw invalid('At least one active super admin is required');
  }

  async resetPassword(actor: Actor, id: string, password: string): Promise<void> {
    const user = await this.get(id);
    const weak = validatePasswordStrength(password, user.username);
    if (weak) throw invalid(weak);
    await this.db
      .updateTable('users')
      .set({ password_hash: await hashPassword(password), must_change_password: 1, updated_at: new Date() })
      .where('id', '=', id)
      .execute();
    await this.db.deleteFrom('sessions').where('user_id', '=', id).execute();
    // A fresh password should not stay locked out by earlier failed attempts.
    await this.db.deleteFrom('login_failures').where('username', '=', user.username.toLowerCase()).execute();
    await this.audit.record(actor, { action: 'user.password_reset', entityType: 'user', entityId: id });
  }
}
