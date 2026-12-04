import { Inject, Injectable } from '@nestjs/common';
import type { Actor } from '../auth/actor.js';
import { ALL_PERMISSIONS, PERMISSIONS, PRESET_ROLES, WILDCARD, isPermission } from '../auth/permissions.js';
import { AuditService, diff } from '../audit/audit.service.js';
import { DATABASE, type Database } from '../db/database.js';
import type { RolesTable } from '../db/schema.js';
import { conflict, invalid, notFound } from '../common/errors.js';

const KNOWN_PERMISSIONS_KEY = '_known_permissions';
/** Permissions shipped in M1, before upgrade tracking existed. */
const M1_PERMISSIONS = [
  'catalog.read',
  'catalog.write',
  'catalog.publish',
  'catalog.structure',
  'sync.operate',
  'users.manage',
  'roles.manage',
  'tokens.manage',
  'audit.read',
  'settings.manage',
];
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

  /**
   * Insert missing preset roles, and grant permissions introduced by an
   * upgrade to the preset roles that include them. Permissions that existed
   * before are never re-added, so an admin's edits to preset roles survive.
   */
  async ensurePresets(): Promise<void> {
    const now = new Date();
    const knownRow = await this.db
      .selectFrom('settings')
      .select('value')
      .where('key', '=', KNOWN_PERMISSIONS_KEY)
      .executeTakeFirst();
    // First boot of an install that predates tracking: treat M1 permissions as known.
    const known = new Set(parseJson<string[]>(knownRow?.value, knownRow ? [] : M1_PERMISSIONS));
    const introduced = ALL_PERMISSIONS.filter((p) => !known.has(p));

    for (const preset of PRESET_ROLES) {
      const row = await this.db
        .selectFrom('roles')
        .select(['id', 'permissions'])
        .where('code', '=', preset.code)
        .executeTakeFirst();
      if (!row) {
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
        continue;
      }
      const current = parseJson<string[]>(row.permissions, []);
      if (current.includes(WILDCARD)) continue;
      const grant = preset.permissions.filter((p) => introduced.includes(p as never) && !current.includes(p));
      if (grant.length) {
        await this.db
          .updateTable('roles')
          .set({ permissions: JSON.stringify([...current, ...grant].sort()), updated_at: now })
          .where('id', '=', row.id)
          .execute();
      }
    }
    const value = JSON.stringify(ALL_PERMISSIONS);
    await this.db
      .insertInto('settings')
      .values({ key: KNOWN_PERMISSIONS_KEY, value, updated_at: now })
      .onDuplicateKeyUpdate({ value, updated_at: now })
      .execute();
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
