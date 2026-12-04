import { Inject, Injectable } from '@nestjs/common';
import type { Actor } from '../auth/actor.js';
import { ALL_PERMISSIONS, PERMISSIONS, PRESET_ROLES, WILDCARD, isPermission } from '../auth/permissions.js';
import { AuditService, diff } from '../audit/audit.service.js';
import { DATABASE, type Database } from '../db/database.js';
import type { RolesTable } from '../db/schema.js';
import { conflict, invalid, notFound } from '../common/errors.js';
import { newId } from '../common/ids.js';
import { parseJson } from '../common/json.js';
import { toBool } from '../common/pagination.js';

function view(r: RolesTable & { user_count?: number | string }) {
  return {
    id: r.id,
    code: r.code,
    name: r.name,
    description: r.description,
    isSystem: toBool(r.is_system),
    permissions: parseJson<string[]>(r.permissions, []),
    userCount: r.user_count === undefined ? undefined : Number(r.user_count),
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}

function checkPermissions(perms: string[]) {
  const bad = perms.filter((p) => !isPermission(p));
  if (bad.length) throw invalid('Unknown permission codes', { unknown: bad });
}

@Injectable()
export class RolesService {
  constructor(
    @Inject(DATABASE) private readonly db: Database,
    private readonly audit: AuditService,
  ) {}

  catalog() {
    return ALL_PERMISSIONS.map((code) => ({ code, description: PERMISSIONS[code] }));
  }

  /** Insert preset roles that do not exist yet. Existing ones are left as edited. */
  async ensurePresets(): Promise<void> {
    const now = new Date();
    for (const preset of PRESET_ROLES) {
      const exists = await this.db.selectFrom('roles').select('id').where('code', '=', preset.code).executeTakeFirst();
      if (exists) continue;
      await this.db
        .insertInto('roles')
        .values({
          id: newId(),
          code: preset.code,
          name: preset.name,
          description: preset.description,
          is_system: 1,
          permissions: JSON.stringify(preset.permissions),
          created_at: now,
          updated_at: now,
        })
        .execute();
    }
  }

  async list() {
    const rows = await this.db
      .selectFrom('roles')
      .selectAll('roles')
      .select((eb) =>
        eb
          .selectFrom('user_roles')
          .select(eb.fn.countAll<number>().as('n'))
          .whereRef('user_roles.role_id', '=', 'roles.id')
          .as('user_count'),
      )
      .orderBy('is_system', 'desc')
      .orderBy('created_at', 'asc')
      .execute();
    return rows.map((r) => view(r as RolesTable & { user_count: number }));
  }

  async get(id: string) {
    const r = await this.db.selectFrom('roles').selectAll().where('id', '=', id).executeTakeFirst();
    if (!r) throw notFound('Role');
    return view(r);
  }

  async create(actor: Actor, dto: { code: string; name: string; description?: string; permissions: string[] }) {
    checkPermissions(dto.permissions);
    const exists = await this.db.selectFrom('roles').select('id').where('code', '=', dto.code).executeTakeFirst();
    if (exists) throw conflict('Role code already exists');
    const id = newId();
    const now = new Date();
    await this.db
      .insertInto('roles')
      .values({
        id,
        code: dto.code,
        name: dto.name,
        description: dto.description ?? null,
        is_system: 0,
        permissions: JSON.stringify([...new Set(dto.permissions)].sort()),
        created_at: now,
        updated_at: now,
      })
      .execute();
    await this.audit.record(actor, { action: 'role.created', entityType: 'role', entityId: id, changes: dto });
    return this.get(id);
  }

  async update(actor: Actor, id: string, dto: { name?: string; description?: string; permissions?: string[] }) {
    const before = await this.get(id);
    if (before.permissions.includes(WILDCARD)) throw invalid('The super admin role cannot be modified');
    if (dto.permissions) checkPermissions(dto.permissions);
    const permissions = dto.permissions ? [...new Set(dto.permissions)].sort() : undefined;
    await this.db
      .updateTable('roles')
      .set({
        ...(dto.name !== undefined && { name: dto.name }),
        ...(dto.description !== undefined && { description: dto.description }),
        ...(permissions && { permissions: JSON.stringify(permissions) }),
        updated_at: new Date(),
      })
      .where('id', '=', id)
      .execute();
    await this.audit.record(actor, {
      action: 'role.updated',
      entityType: 'role',
      entityId: id,
      changes: diff(before, { ...dto, ...(permissions && { permissions }) }),
    });
    return this.get(id);
  }

  async remove(actor: Actor, id: string) {
    const role = await this.get(id);
    if (role.isSystem) throw invalid('Preset roles cannot be deleted');
    const used = await this.db.selectFrom('user_roles').select('user_id').where('role_id', '=', id).executeTakeFirst();
    if (used) throw conflict('Role is still assigned to users');
    await this.db.deleteFrom('roles').where('id', '=', id).execute();
    await this.audit.record(actor, { action: 'role.deleted', entityType: 'role', entityId: id, changes: role });
  }
}
