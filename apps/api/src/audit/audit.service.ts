import { Inject, Injectable } from '@nestjs/common';
import type { Kysely, Transaction } from 'kysely';
import type { Actor } from '../auth/actor.js';
import { DATABASE, type Database } from '../db/database.js';
import type { DB } from '../db/schema.js';
import { parseJson } from '../common/json.js';
import type { Page } from '../common/pagination.js';

export type Executor = Kysely<DB> | Transaction<DB>;

export interface AuditEntry {
  action: string;
  entityType?: string;
  entityId?: string;
  /** Free-form; for updates use { field: [before, after] }. */
  changes?: unknown;
}

/** Field-level diff: { field: [before, after] } for changed fields only. */
export function diff(
  before: Record<string, unknown>,
  after: Record<string, unknown>,
): Record<string, [unknown, unknown]> {
  const out: Record<string, [unknown, unknown]> = {};
  for (const key of Object.keys(after)) {
    if (JSON.stringify(before[key]) !== JSON.stringify(after[key])) {
      out[key] = [before[key] ?? null, after[key] ?? null];
    }
  }
  return out;
}

/** Append-only audit log. There is intentionally no update or delete. */
@Injectable()
export class AuditService {
  constructor(@Inject(DATABASE) private readonly db: Database) {}

  async record(actor: Actor, entry: AuditEntry, executor: Executor = this.db): Promise<void> {
    await executor
      .insertInto('audit_logs')
      .values({
        actor_type: actor.kind,
        actor_id: actor.kind === 'system' ? null : actor.id,
        actor_name: actor.name,
        action: entry.action,
        entity_type: entry.entityType ?? null,
        entity_id: entry.entityId ?? null,
        changes: entry.changes === undefined ? null : JSON.stringify(entry.changes),
        ip: actor.ip,
        created_at: new Date(),
      })
      .execute();
  }

  async list(q: {
    page: number;
    pageSize: number;
    entityType?: string;
    entityId?: string;
    actorId?: string;
    action?: string;
    from?: Date;
    to?: Date;
  }): Promise<Page<unknown>> {
    let query = this.db.selectFrom('audit_logs');
    if (q.entityType) query = query.where('entity_type', '=', q.entityType);
    if (q.entityId) query = query.where('entity_id', '=', q.entityId);
    if (q.actorId) query = query.where('actor_id', '=', q.actorId);
    if (q.action) query = query.where('action', 'like', `${q.action}%`);
    if (q.from) query = query.where('created_at', '>=', q.from);
    if (q.to) query = query.where('created_at', '<', q.to);
    const [rows, count] = await Promise.all([
      query
        .selectAll()
        .orderBy('id', 'desc')
        .limit(q.pageSize)
        .offset((q.page - 1) * q.pageSize)
        .execute(),
      query.select((eb) => eb.fn.countAll<number>().as('n')).executeTakeFirstOrThrow(),
    ]);
    return {
      data: rows.map((r) => ({
        id: Number(r.id),
        actorType: r.actor_type,
        actorId: r.actor_id,
        actorName: r.actor_name,
        action: r.action,
        entityType: r.entity_type,
        entityId: r.entity_id,
        changes: parseJson(r.changes, null),
        ip: r.ip,
        createdAt: r.created_at,
      })),
      page: q.page,
      pageSize: q.pageSize,
      total: Number(count.n),
    };
  }
}
