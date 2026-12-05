import { Inject, Injectable } from '@nestjs/common';
import { sql } from 'kysely';
import type { Actor } from '../auth/actor.js';
import { AuditService } from '../audit/audit.service.js';
import { DATABASE, type Database } from '../db/database.js';
import type { CategoriesTable } from '../db/schema.js';
import { conflict, invalid, notFound } from '../common/errors.js';
import { newId } from '../common/ids.js';
import { resolveSort, toBool } from '../common/pagination.js';
import { toAttributeDef, type AttributeDef } from './attribute-values.js';
import type { Executor } from '../audit/audit.service.js';

export interface TemplateEntry {
  attribute: AttributeDef;
  required: boolean;
  weight: number;
  position: number;
  /** Category that defines this binding (self or an ancestor). */
  inheritedFrom: string | null;
}

function view(r: CategoriesTable) {
  return {
    id: r.id,
    parentId: r.parent_id,
    code: r.code,
    name: r.name,
    path: r.path,
    depth: r.depth,
    position: r.position,
    archivedAt: r.archived_at,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}

/** Ancestor ids (root first) including self, from a materialised path "/a/b/c/". */
export function pathIds(path: string): string[] {
  return path.split('/').filter(Boolean);
}

@Injectable()
export class CategoriesService {
  constructor(
    @Inject(DATABASE) private readonly db: Database,
    private readonly audit: AuditService,
  ) {}

  /** Paginated; the default order is the tree order (depth, position, name). */
  async list(q: { page: number; pageSize: number; sort?: string; includeArchived?: boolean }) {
    const filtered = () => {
      let query = this.db.selectFrom('categories').selectAll('categories');
      if (!q.includeArchived) query = query.where('archived_at', 'is', null);
      return query;
    };
    let rows = filtered().select((eb) =>
      eb
        .selectFrom('products')
        .select(eb.fn.countAll<number>().as('n'))
        .whereRef('products.category_id', '=', 'categories.id')
        .where('products.archived_at', 'is', null)
        .as('product_count'),
    );
    if (q.sort) {
      const s = resolveSort(
        q.sort,
        { name: 'name', code: 'code', position: 'position', createdAt: 'created_at', updatedAt: 'updated_at' },
        { column: 'position', direction: 'asc' },
      );
      rows = rows.orderBy(s.column, s.direction).orderBy('id');
    } else {
      rows = rows.orderBy('depth').orderBy('position').orderBy('name');
    }
    const [page, count] = await Promise.all([
      rows.limit(q.pageSize).offset((q.page - 1) * q.pageSize).execute(),
      filtered()
        .select((eb) => eb.fn.countAll<number>().as('n'))
        .executeTakeFirstOrThrow(),
    ]);
    return {
      data: page.map((r) => ({ ...view(r), productCount: Number(r.product_count ?? 0) })),
      page: q.page,
      pageSize: q.pageSize,
      total: Number(count.n),
    };
  }

  async get(id: string) {
    const r = await this.db.selectFrom('categories').selectAll().where('id', '=', id).executeTakeFirst();
    if (!r) throw notFound('Category');
    return view(r);
  }

  async create(actor: Actor, dto: { code: string; name: string; parentId?: string | null; position?: number }) {
    const exists = await this.db.selectFrom('categories').select('id').where('code', '=', dto.code).executeTakeFirst();
    if (exists) throw conflict('Category code already exists');
    const parent = dto.parentId ? await this.get(dto.parentId) : null;
    if (parent?.archivedAt) throw invalid('Parent category is archived');
    const id = newId();
    const now = new Date();
    await this.db
      .insertInto('categories')
      .values({
        id,
        parent_id: parent?.id ?? null,
        code: dto.code,
        name: dto.name,
        path: `${parent?.path ?? '/'}${id}/`,
        depth: parent ? parent.depth + 1 : 0,
        position: dto.position ?? 0,
        archived_at: null,
        created_at: now,
        updated_at: now,
      })
      .execute();
    await this.audit.record(actor, { action: 'category.created', entityType: 'category', entityId: id, changes: dto });
    return this.get(id);
  }

  /**
   * Find-or-create a category by a root-to-leaf name path (channel import):
   * each segment matches an existing category by name under the same parent,
   * or is created with a slug code. Returns the leaf category.
   */
  async ensurePath(actor: Actor, names: string[]) {
    let parentId: string | null = null;
    let leaf: Awaited<ReturnType<CategoriesService['get']>> | null = null;
    for (const raw of names) {
      const name = raw.trim();
      if (!name) continue;
      const found = await this.db
        .selectFrom('categories')
        .selectAll()
        .where('name', '=', name)
        .where('archived_at', 'is', null)
        .$if(parentId === null, (qb) => qb.where('parent_id', 'is', null))
        .$if(parentId !== null, (qb) => qb.where('parent_id', '=', parentId!))
        .executeTakeFirst();
      if (found) {
        leaf = view(found);
      } else {
        const base =
          name
            .toLowerCase()
            .replace(/[^a-z0-9]+/g, '-')
            .replace(/^-+|-+$/g, '')
            .slice(0, 60) || 'category';
        let code = base;
        for (let n = 2; await this.db.selectFrom('categories').select('id').where('code', '=', code).executeTakeFirst(); n++) {
          code = `${base}-${n}`;
        }
        leaf = await this.create(actor, { code, name, parentId });
      }
      parentId = leaf.id;
    }
    if (!leaf) throw invalid('Category path is empty');
    return leaf;
  }

  async update(
    actor: Actor,
    id: string,
    dto: { name?: string; parentId?: string | null; position?: number },
    onTemplateChanged: (categoryPath: string, trx: Executor) => Promise<void>,
  ) {
    const before = await this.get(id);
    const moving = dto.parentId !== undefined && dto.parentId !== before.parentId;
    await this.db.transaction().execute(async (trx) => {
      if (moving) {
        const parent = dto.parentId ? await this.get(dto.parentId) : null;
        if (parent && pathIds(parent.path).includes(id)) {
          throw invalid('A category cannot be moved under itself or its descendants');
        }
        const newPath = `${parent?.path ?? '/'}${id}/`;
        const depthDelta = (parent ? parent.depth + 1 : 0) - before.depth;
        // Rewrite the path prefix of the whole subtree.
        await trx
          .updateTable('categories')
          .set({
            path: sql`CONCAT(${newPath}, SUBSTRING(path, ${before.path.length + 1}))`,
            depth: sql`depth + ${depthDelta}`,
          })
          .where('path', 'like', `${before.path}%`)
          .execute();
        await trx.updateTable('categories').set({ parent_id: parent?.id ?? null }).where('id', '=', id).execute();
      }
      await trx
        .updateTable('categories')
        .set({
          ...(dto.name !== undefined && { name: dto.name }),
          ...(dto.position !== undefined && { position: dto.position }),
          updated_at: new Date(),
        })
        .where('id', '=', id)
        .execute();
      await this.audit.record(
        actor,
        { action: 'category.updated', entityType: 'category', entityId: id, changes: dto },
        trx,
      );
      if (moving) {
        // Inherited template changed for the whole subtree.
        const moved = await trx.selectFrom('categories').select('path').where('id', '=', id).executeTakeFirstOrThrow();
        await onTemplateChanged(moved.path, trx);
      }
    });
    return this.get(id);
  }

  async setArchived(actor: Actor, id: string, archived: boolean) {
    const cat = await this.get(id);
    if (archived) {
      const child = await this.db
        .selectFrom('categories')
        .select('id')
        .where('parent_id', '=', id)
        .where('archived_at', 'is', null)
        .executeTakeFirst();
      if (child) throw conflict('Category has active sub-categories');
      const product = await this.db
        .selectFrom('products')
        .select('id')
        .where('category_id', '=', id)
        .where('archived_at', 'is', null)
        .executeTakeFirst();
      if (product) throw conflict('Category still has active products');
    } else if (cat.parentId) {
      const parent = await this.get(cat.parentId);
      if (parent.archivedAt) throw invalid('Restore the parent category first');
    }
    await this.db
      .updateTable('categories')
      .set({ archived_at: archived ? new Date() : null, updated_at: new Date() })
      .where('id', '=', id)
      .execute();
    await this.audit.record(actor, {
      action: archived ? 'category.archived' : 'category.restored',
      entityType: 'category',
      entityId: id,
    });
    return this.get(id);
  }

  /**
   * Effective template: bindings of the category and all its ancestors.
   * A closer category overrides required/weight/position of an inherited one.
   */
  async template(categoryId: string, executor: Executor = this.db): Promise<TemplateEntry[]> {
    const cat = await executor.selectFrom('categories').select('path').where('id', '=', categoryId).executeTakeFirst();
    if (!cat) throw notFound('Category');
    const ids = pathIds(cat.path);
    const rows = await executor
      .selectFrom('category_attributes')
      .innerJoin('attributes', 'attributes.id', 'category_attributes.attribute_id')
      .innerJoin('categories', 'categories.id', 'category_attributes.category_id')
      .selectAll('attributes')
      .select([
        'category_attributes.category_id',
        'category_attributes.required',
        'category_attributes.weight',
        'category_attributes.position',
        'categories.depth',
      ])
      .where('category_attributes.category_id', 'in', ids)
      .where('attributes.archived_at', 'is', null)
      .orderBy('categories.depth')
      .execute();
    const byAttr = new Map<string, TemplateEntry & { depth: number }>();
    for (const r of rows) {
      const prev = byAttr.get(r.id);
      if (prev && prev.depth > r.depth) continue;
      byAttr.set(r.id, {
        attribute: toAttributeDef(r),
        required: toBool(r.required),
        weight: r.weight,
        position: r.position,
        inheritedFrom: r.category_id === categoryId ? null : r.category_id,
        depth: r.depth,
      });
    }
    return [...byAttr.values()]
      .sort((a, b) => a.depth - b.depth || a.position - b.position)
      .map(({ depth: _d, ...e }) => e);
  }

  /** The category's own bindings (not inherited). */
  async ownBindings(categoryId: string) {
    return this.db
      .selectFrom('category_attributes')
      .select(['attribute_id as attributeId', 'required', 'weight', 'position'])
      .where('category_id', '=', categoryId)
      .orderBy('position')
      .execute()
      .then((rows) => rows.map((r) => ({ ...r, required: toBool(r.required) })));
  }

  async setBindings(
    actor: Actor,
    categoryId: string,
    bindings: Array<{ attributeId: string; required: boolean; weight?: number; position?: number }>,
    onTemplateChanged: (categoryPath: string, trx: Executor) => Promise<void>,
  ) {
    const cat = await this.get(categoryId);
    const ids = bindings.map((b) => b.attributeId);
    if (new Set(ids).size !== ids.length) throw invalid('Duplicate attribute in template');
    if (ids.length) {
      const found = await this.db
        .selectFrom('attributes')
        .select('id')
        .where('id', 'in', ids)
        .where('archived_at', 'is', null)
        .execute();
      if (found.length !== ids.length) throw invalid('Unknown or archived attribute id');
    }
    const before = await this.ownBindings(categoryId);
    await this.db.transaction().execute(async (trx) => {
      await trx.deleteFrom('category_attributes').where('category_id', '=', categoryId).execute();
      if (bindings.length) {
        await trx
          .insertInto('category_attributes')
          .values(
            bindings.map((b, i) => ({
              category_id: categoryId,
              attribute_id: b.attributeId,
              required: b.required ? 1 : 0,
              weight: b.weight ?? 1,
              position: b.position ?? i,
            })),
          )
          .execute();
      }
      await this.audit.record(
        actor,
        {
          action: 'category.template_updated',
          entityType: 'category',
          entityId: categoryId,
          changes: { before, after: bindings },
        },
        trx,
      );
      await onTemplateChanged(cat.path, trx);
    });
    return this.ownBindings(categoryId);
  }
}
