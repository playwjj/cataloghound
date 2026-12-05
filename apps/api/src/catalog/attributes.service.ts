import { Inject, Injectable } from '@nestjs/common';
import type { Actor } from '../auth/actor.js';
import { AuditService, diff } from '../audit/audit.service.js';
import { DATABASE, type Database } from '../db/database.js';
import type { AttributesTable } from '../db/schema.js';
import { conflict, invalid, notFound } from '../common/errors.js';
import { newId } from '../common/ids.js';
import { resolveSort } from '../common/pagination.js';
import { validateDefinition, toAttributeDef, type AttributeOption, type AttributeRules } from './attribute-values.js';

export interface AttributeInput {
  code: string;
  name: string;
  type: string;
  unit?: string | null;
  options?: AttributeOption[];
  rules?: AttributeRules;
  description?: string | null;
}

function view(r: AttributesTable) {
  return {
    ...toAttributeDef(r),
    description: r.description,
    archivedAt: r.archived_at,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}

@Injectable()
export class AttributesService {
  constructor(
    @Inject(DATABASE) private readonly db: Database,
    private readonly audit: AuditService,
  ) {}

  async list(q: { page: number; pageSize: number; sort?: string; q?: string; includeArchived?: boolean }) {
    const filtered = () => {
      let query = this.db.selectFrom('attributes').selectAll();
      if (!q.includeArchived) query = query.where('archived_at', 'is', null);
      if (q.q) {
        const like = `%${q.q}%`;
        query = query.where((eb) => eb.or([eb('code', 'like', like), eb('name', 'like', like)]));
      }
      return query;
    };
    const s = resolveSort(
      q.sort,
      { code: 'code', name: 'name', createdAt: 'created_at', updatedAt: 'updated_at' },
      { column: 'code', direction: 'asc' },
    );
    const [rows, count] = await Promise.all([
      filtered()
        .orderBy(s.column, s.direction)
        .orderBy('id')
        .limit(q.pageSize)
        .offset((q.page - 1) * q.pageSize)
        .execute(),
      filtered()
        .select((eb) => eb.fn.countAll<number>().as('n'))
        .executeTakeFirstOrThrow(),
    ]);
    return { data: rows.map(view), page: q.page, pageSize: q.pageSize, total: Number(count.n) };
  }

  async get(id: string) {
    const r = await this.db.selectFrom('attributes').selectAll().where('id', '=', id).executeTakeFirst();
    if (!r) throw notFound('Attribute');
    return view(r);
  }

  async create(actor: Actor, dto: AttributeInput) {
    const err = validateDefinition(dto);
    if (err) throw invalid(err);
    const exists = await this.db.selectFrom('attributes').select('id').where('code', '=', dto.code).executeTakeFirst();
    if (exists) throw conflict('Attribute code already exists');
    const id = newId();
    const now = new Date();
    await this.db
      .insertInto('attributes')
      .values({
        id,
        code: dto.code,
        name: dto.name,
        type: dto.type,
        unit: dto.unit ?? null,
        options: dto.options?.length ? JSON.stringify(dto.options) : null,
        rules: dto.rules ? JSON.stringify(dto.rules) : null,
        description: dto.description ?? null,
        archived_at: null,
        created_at: now,
        updated_at: now,
      })
      .execute();
    await this.audit.record(actor, { action: 'attribute.created', entityType: 'attribute', entityId: id, changes: dto });
    return this.get(id);
  }

  /** Code and type are immutable: stored values depend on them. */
  async update(actor: Actor, id: string, dto: Omit<Partial<AttributeInput>, 'code' | 'type'>) {
    const before = await this.get(id);
    const merged = {
      type: before.type,
      unit: dto.unit !== undefined ? dto.unit : before.unit,
      options: dto.options ?? before.options,
      rules: dto.rules ?? before.rules,
    };
    const err = validateDefinition(merged);
    if (err) throw invalid(err);
    await this.db
      .updateTable('attributes')
      .set({
        ...(dto.name !== undefined && { name: dto.name }),
        ...(dto.unit !== undefined && { unit: dto.unit }),
        ...(dto.options !== undefined && { options: dto.options.length ? JSON.stringify(dto.options) : null }),
        ...(dto.rules !== undefined && { rules: JSON.stringify(dto.rules) }),
        ...(dto.description !== undefined && { description: dto.description }),
        updated_at: new Date(),
      })
      .where('id', '=', id)
      .execute();
    const after = await this.get(id);
    await this.audit.record(actor, {
      action: 'attribute.updated',
      entityType: 'attribute',
      entityId: id,
      changes: diff(before, after),
    });
    return after;
  }

  async setArchived(actor: Actor, id: string, archived: boolean) {
    await this.get(id);
    if (archived) {
      const bound = await this.db
        .selectFrom('category_attributes')
        .innerJoin('categories', 'categories.id', 'category_attributes.category_id')
        .select('categories.code')
        .where('attribute_id', '=', id)
        .where('categories.archived_at', 'is', null)
        .execute();
      if (bound.length) {
        throw conflict('Attribute is still bound to category templates', {
          categories: bound.map((b) => b.code),
        });
      }
    }
    await this.db
      .updateTable('attributes')
      .set({ archived_at: archived ? new Date() : null, updated_at: new Date() })
      .where('id', '=', id)
      .execute();
    await this.audit.record(actor, {
      action: archived ? 'attribute.archived' : 'attribute.restored',
      entityType: 'attribute',
      entityId: id,
    });
    return this.get(id);
  }
}
