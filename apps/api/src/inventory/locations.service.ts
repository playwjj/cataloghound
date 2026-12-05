import { Inject, Injectable } from '@nestjs/common';
import type { Actor } from '../auth/actor.js';
import { AuditService, diff } from '../audit/audit.service.js';
import { DATABASE, type Database } from '../db/database.js';
import type { LocationsTable } from '../db/schema.js';
import { conflict, notFound } from '../common/errors.js';
import { newId } from '../common/ids.js';
import { parseJson } from '../common/json.js';
import { resolveSort } from '../common/pagination.js';

export interface Address {
  line1?: string;
  line2?: string;
  city?: string;
  province?: string;
  postalCode?: string;
  country?: string;
  phone?: string;
}

function view(l: LocationsTable) {
  return {
    id: l.id,
    code: l.code,
    name: l.name,
    address: parseJson<Address | null>(l.address, null),
    priority: l.priority,
    archivedAt: l.archived_at,
    createdAt: l.created_at,
    updatedAt: l.updated_at,
  };
}

@Injectable()
export class LocationsService {
  constructor(
    @Inject(DATABASE) private readonly db: Database,
    private readonly audit: AuditService,
  ) {}

  /** Paginated; the default order is allocation priority, then code. */
  async list(q: { page: number; pageSize: number; sort?: string; includeArchived?: boolean }) {
    const filtered = () => {
      let query = this.db.selectFrom('locations').selectAll();
      if (!q.includeArchived) query = query.where('archived_at', 'is', null);
      return query;
    };
    let rows = filtered();
    if (q.sort) {
      const s = resolveSort(
        q.sort,
        { code: 'code', name: 'name', priority: 'priority', createdAt: 'created_at', updatedAt: 'updated_at' },
        { column: 'code', direction: 'asc' },
      );
      rows = rows.orderBy(s.column, s.direction).orderBy('id');
    } else {
      rows = rows.orderBy('priority', 'desc').orderBy('code');
    }
    const [page, count] = await Promise.all([
      rows.limit(q.pageSize).offset((q.page - 1) * q.pageSize).execute(),
      filtered()
        .select((eb) => eb.fn.countAll<number>().as('n'))
        .executeTakeFirstOrThrow(),
    ]);
    return { data: page.map(view), page: q.page, pageSize: q.pageSize, total: Number(count.n) };
  }

  async get(id: string) {
    const l = await this.db.selectFrom('locations').selectAll().where('id', '=', id).executeTakeFirst();
    if (!l) throw notFound('Location');
    return view(l);
  }

  async create(actor: Actor, dto: { code: string; name: string; address?: Address; priority?: number }) {
    const exists = await this.db.selectFrom('locations').select('id').where('code', '=', dto.code).executeTakeFirst();
    if (exists) throw conflict('Location code already exists');
    const id = newId();
    const now = new Date();
    await this.db
      .insertInto('locations')
      .values({
        id,
        code: dto.code,
        name: dto.name,
        address: dto.address ? JSON.stringify(dto.address) : null,
        priority: dto.priority ?? 0,
        archived_at: null,
        created_at: now,
        updated_at: now,
      })
      .execute();
    await this.audit.record(actor, { action: 'location.created', entityType: 'location', entityId: id, changes: dto });
    return this.get(id);
  }

  async update(actor: Actor, id: string, dto: { name?: string; address?: Address | null; priority?: number }) {
    const before = await this.get(id);
    await this.db
      .updateTable('locations')
      .set({
        ...(dto.name !== undefined && { name: dto.name }),
        ...(dto.address !== undefined && { address: dto.address ? JSON.stringify(dto.address) : null }),
        ...(dto.priority !== undefined && { priority: dto.priority }),
        updated_at: new Date(),
      })
      .where('id', '=', id)
      .execute();
    const after = await this.get(id);
    await this.audit.record(actor, {
      action: 'location.updated',
      entityType: 'location',
      entityId: id,
      changes: diff(before, after),
    });
    return after;
  }

  /** A location can only be archived once it holds no stock in any state. */
  async setArchived(actor: Actor, id: string, archived: boolean) {
    await this.get(id);
    if (archived) {
      const stock = await this.db
        .selectFrom('inventory_levels')
        .select('inventory_item_id')
        .where('location_id', '=', id)
        .where((eb) =>
          eb.or([
            eb('on_hand', '!=', 0),
            eb('available', '!=', 0),
            eb('committed', '!=', 0),
            eb('incoming', '!=', 0),
            eb('unavailable', '!=', 0),
          ]),
        )
        .executeTakeFirst();
      if (stock) throw conflict('Location still holds inventory; transfer or adjust it to zero first');
    }
    await this.db
      .updateTable('locations')
      .set({ archived_at: archived ? new Date() : null, updated_at: new Date() })
      .where('id', '=', id)
      .execute();
    await this.audit.record(actor, {
      action: archived ? 'location.archived' : 'location.restored',
      entityType: 'location',
      entityId: id,
    });
    return this.get(id);
  }
}
