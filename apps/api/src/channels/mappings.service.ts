import { Inject, Injectable } from '@nestjs/common';
import { type Executor } from '../audit/audit.service.js';
import { DATABASE, type Database } from '../db/database.js';
import type { ChannelMappingsTable } from '../db/schema.js';
import { conflict } from '../common/errors.js';
import { newId } from '../common/ids.js';
import { parseJson } from '../common/json.js';
import type { Page } from '../common/pagination.js';

export const MAPPED_OBJECTS = ['product', 'variant', 'location', 'inventory_item', 'order', 'category', 'collection'] as const;
export type MappedObject = (typeof MAPPED_OBJECTS)[number];

function view(m: ChannelMappingsTable) {
  return {
    id: m.id,
    connectionId: m.connection_id,
    objectType: m.object_type,
    internalId: m.internal_id,
    externalId: m.external_id,
    externalVersion: m.external_version,
    lastSyncedAt: m.last_synced_at,
    createdAt: m.created_at,
    updatedAt: m.updated_at,
  };
}

/**
 * Identity mapping between our objects and a channel's objects. Per
 * connection and object type, an internal id maps to at most one external id
 * and vice versa (both enforced by unique keys). Used by the M4 adapters.
 */
@Injectable()
export class MappingsService {
  constructor(@Inject(DATABASE) private readonly db: Database) {}

  async findByInternal(connectionId: string, objectType: MappedObject, internalId: string, executor: Executor = this.db) {
    const m = await executor
      .selectFrom('channel_mappings')
      .selectAll()
      .where('connection_id', '=', connectionId)
      .where('object_type', '=', objectType)
      .where('internal_id', '=', internalId)
      .executeTakeFirst();
    return m ? view(m) : null;
  }

  async findByExternal(connectionId: string, objectType: MappedObject, externalId: string, executor: Executor = this.db) {
    const m = await executor
      .selectFrom('channel_mappings')
      .selectAll()
      .where('connection_id', '=', connectionId)
      .where('object_type', '=', objectType)
      .where('external_id', '=', externalId)
      .executeTakeFirst();
    return m ? view(m) : null;
  }

  /**
   * Create or refresh a mapping. Re-linking an internal object to a different
   * external id replaces the old link; an external id already linked to a
   * different internal object is a conflict (it would merge two objects).
   */
  async link(
    connectionId: string,
    objectType: MappedObject,
    internalId: string,
    externalId: string,
    opts: { externalVersion?: string | null; synced?: boolean } = {},
    executor: Executor = this.db,
  ) {
    const taken = await this.findByExternal(connectionId, objectType, externalId, executor);
    if (taken && taken.internalId !== internalId) {
      throw conflict(`External ${objectType} ${externalId} is already linked to ${taken.internalId}`, {
        objectType,
        externalId,
        internalId: taken.internalId,
      });
    }
    const now = new Date();
    const existing = await this.findByInternal(connectionId, objectType, internalId, executor);
    if (existing) {
      await executor
        .updateTable('channel_mappings')
        .set({
          external_id: externalId,
          ...(opts.externalVersion !== undefined && { external_version: opts.externalVersion }),
          ...(opts.synced && { last_synced_at: now }),
          updated_at: now,
        })
        .where('id', '=', existing.id)
        .execute();
    } else {
      await executor
        .insertInto('channel_mappings')
        .values({
          id: newId(),
          connection_id: connectionId,
          object_type: objectType,
          internal_id: internalId,
          external_id: externalId,
          external_version: opts.externalVersion ?? null,
          last_synced_at: opts.synced ? now : null,
          created_at: now,
          updated_at: now,
        })
        .execute();
    }
    return (await this.findByInternal(connectionId, objectType, internalId, executor))!;
  }

  async unlink(connectionId: string, objectType: MappedObject, internalId: string, executor: Executor = this.db) {
    const r = await executor
      .deleteFrom('channel_mappings')
      .where('connection_id', '=', connectionId)
      .where('object_type', '=', objectType)
      .where('internal_id', '=', internalId)
      .executeTakeFirst();
    return Number(r.numDeletedRows) > 0;
  }

  async list(q: {
    connectionId: string;
    objectType?: string;
    internalId?: string;
    externalId?: string;
    page: number;
    pageSize: number;
  }): Promise<Page<ReturnType<typeof view>>> {
    let query = this.db.selectFrom('channel_mappings').where('connection_id', '=', q.connectionId);
    if (q.objectType) query = query.where('object_type', '=', q.objectType);
    if (q.internalId) query = query.where('internal_id', '=', q.internalId);
    if (q.externalId) query = query.where('external_id', '=', q.externalId);
    const [rows, count] = await Promise.all([
      query
        .selectAll()
        .orderBy('object_type')
        .orderBy('created_at')
        .limit(q.pageSize)
        .offset((q.page - 1) * q.pageSize)
        .execute(),
      query.select((eb) => eb.fn.countAll<number>().as('n')).executeTakeFirstOrThrow(),
    ]);
    return { data: rows.map(view), page: q.page, pageSize: q.pageSize, total: Number(count.n) };
  }

  /** Platform-specific data per object and connection (e.g. Shopify product type, Woo shipping class). */
  async getExtension<T extends Record<string, unknown>>(connectionId: string, objectType: string, internalId: string) {
    const r = await this.db
      .selectFrom('channel_extensions')
      .select('data')
      .where('connection_id', '=', connectionId)
      .where('object_type', '=', objectType)
      .where('internal_id', '=', internalId)
      .executeTakeFirst();
    return parseJson<T>(r?.data, {} as T);
  }

  async setExtension(
    connectionId: string,
    objectType: string,
    internalId: string,
    data: Record<string, unknown>,
    executor: Executor = this.db,
  ) {
    const json = JSON.stringify(data);
    if (json.length > 65_000) throw conflict('Extension data is too large');
    await executor
      .insertInto('channel_extensions')
      .values({ connection_id: connectionId, object_type: objectType, internal_id: internalId, data: json, updated_at: new Date() })
      .onDuplicateKeyUpdate({ data: json, updated_at: new Date() })
      .execute();
  }

  async listExtensions(objectType: string, internalId: string) {
    const rows = await this.db
      .selectFrom('channel_extensions')
      .selectAll()
      .where('object_type', '=', objectType)
      .where('internal_id', '=', internalId)
      .execute();
    return rows.map((r) => ({ connectionId: r.connection_id, data: parseJson(r.data, {}), updatedAt: r.updated_at }));
  }
}
