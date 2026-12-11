import { Inject, Injectable, Logger } from '@nestjs/common';
import { can, type Actor } from '../auth/actor.js';
import { parseJson } from '../common/json.js';
import { DATABASE, type Database } from '../db/database.js';
import type { JobsTable } from '../db/schema.js';

export type NotificationSeverity = 'info' | 'success' | 'warning' | 'error';

export interface NotificationInput {
  kind: string;
  severity: NotificationSeverity;
  title: string;
  body?: string | null;
  link?: string | null;
  data?: Record<string, unknown> | null;
  /** One user; otherwise everyone holding `permission` (or everyone when both are null). */
  userId?: string | null;
  permission?: string | null;
  /** Skip when the same kind and title went to the same audience within this many hours. */
  dedupeHours?: number;
}

const RETENTION_DAYS = 30;

/** Jobs started by the scheduler, not a person: who should hear about them. */
function audienceFor(type: string): string {
  if (type.startsWith('sync.')) return 'sync.operate';
  if (type.startsWith('import.') || type.startsWith('export.')) return 'catalog.write';
  return 'settings.manage';
}

/** A finished job with some items not done (counts in its result). */
function partialCount(result: unknown): number {
  const r = (result ?? {}) as Record<string, unknown>;
  return ['failed', 'blocked', 'errors'].reduce((n, k) => n + (typeof r[k] === 'number' ? (r[k] as number) : 0), 0);
}

/**
 * Notification centre (v3.0): events worth telling someone about - their
 * job finished or failed, new sync conflicts, products blocked from a
 * channel, a connection that stopped working. Kept 30 days, read state per
 * user. Writing a notification never fails the work that caused it.
 */
@Injectable()
export class NotificationsService {
  private readonly logger = new Logger('Notifications');
  constructor(@Inject(DATABASE) private readonly db: Database) {}

  async notify(n: NotificationInput) {
    try {
      const userId = n.userId ?? null;
      const permission = userId ? null : (n.permission ?? null);
      if (n.dedupeHours) {
        let q = this.db
          .selectFrom('notifications')
          .select('id')
          .where('kind', '=', n.kind)
          .where('title', '=', n.title.slice(0, 255))
          .where('created_at', '>', new Date(Date.now() - n.dedupeHours * 3600_000));
        q = userId ? q.where('user_id', '=', userId) : q.where('user_id', 'is', null);
        if (await q.executeTakeFirst()) return;
      }
      await this.db
        .insertInto('notifications')
        .values({
          kind: n.kind,
          severity: n.severity,
          title: n.title.slice(0, 255),
          body: n.body ? n.body.slice(0, 4000) : null,
          link: n.link ?? null,
          data: n.data ? JSON.stringify(n.data) : null,
          user_id: userId,
          permission,
          created_at: new Date(),
        })
        .execute();
    } catch (e) {
      this.logger.warn(`Could not record a notification: ${(e as Error).message}`);
    }
  }

  /** Called by the job worker when a job ends (succeeded, or failed for good). */
  async jobFinished(job: Pick<JobsTable, 'id' | 'type' | 'created_by_type' | 'created_by_id' | 'connection_id'>, status: 'succeeded' | 'failed', result: unknown, error: string | null) {
    const byUser = job.created_by_type === 'user' && job.created_by_id ? job.created_by_id : null;
    const partial = status === 'succeeded' ? partialCount(result) : 0;
    const data = { jobId: job.id, jobType: job.type, connectionId: job.connection_id, ...(partial ? { problems: partial } : {}) };
    const link = `/jobs?job=${job.id}`;
    if (status === 'failed') {
      await this.notify({
        kind: 'job.failed',
        severity: 'error',
        title: `Job failed: ${job.type}`,
        body: error,
        link,
        data,
        ...(byUser ? { userId: byUser } : { permission: audienceFor(job.type), dedupeHours: 6 }),
      });
    } else if (partial) {
      await this.notify({
        kind: 'job.partial',
        severity: 'warning',
        title: `Job finished with ${partial} problem(s): ${job.type}`,
        link,
        data,
        ...(byUser ? { userId: byUser } : { permission: audienceFor(job.type), dedupeHours: 6 }),
      });
    } else if (byUser) {
      await this.notify({ kind: 'job.succeeded', severity: 'success', title: `Job finished: ${job.type}`, link, data, userId: byUser });
    }
  }

  private visible(actor: Actor) {
    const userId = actor.userId ?? '';
    const since = new Date(Date.now() - RETENTION_DAYS * 86400_000);
    return this.db
      .selectFrom('notifications as n')
      .leftJoin('notification_reads as r', (j) => j.onRef('r.notification_id', '=', 'n.id').on('r.user_id', '=', userId))
      .where('n.created_at', '>', since)
      .where((eb) => {
        const perms = actor.permissions.includes('*') ? null : actor.permissions;
        return eb.or([
          eb('n.user_id', '=', userId),
          eb.and([
            eb('n.user_id', 'is', null),
            perms ? eb.or([eb('n.permission', 'is', null), ...(perms.length ? [eb('n.permission', 'in', perms)] : [])]) : eb.val(true),
          ]),
        ]);
      });
  }

  async list(actor: Actor, q: { page: number; pageSize: number; unread?: boolean; kind?: string }) {
    let query = this.visible(actor);
    if (q.unread) query = query.where('r.notification_id', 'is', null);
    if (q.kind) query = query.where('n.kind', 'like', `${q.kind.replace(/[%_\\]/g, '\\$&')}%`);
    const [rows, count] = await Promise.all([
      query
        .select(['n.id', 'n.kind', 'n.severity', 'n.title', 'n.body', 'n.link', 'n.data', 'n.created_at', 'r.read_at'])
        .orderBy('n.id', 'desc')
        .limit(q.pageSize)
        .offset((q.page - 1) * q.pageSize)
        .execute(),
      query.select((eb) => eb.fn.countAll<number>().as('n')).executeTakeFirstOrThrow(),
    ]);
    return {
      data: rows.map((r) => ({
        id: Number(r.id),
        kind: r.kind,
        severity: r.severity,
        title: r.title,
        body: r.body,
        link: r.link,
        data: parseJson<Record<string, unknown> | null>(r.data, null),
        createdAt: r.created_at,
        read: !!r.read_at,
      })),
      page: q.page,
      pageSize: q.pageSize,
      total: Number(count.n),
    };
  }

  async unreadCount(actor: Actor) {
    if (!actor.userId) return 0;
    const r = await this.visible(actor).where('r.notification_id', 'is', null).select((eb) => eb.fn.countAll<number>().as('n')).executeTakeFirstOrThrow();
    return Number(r.n);
  }

  /** Mark notifications read for this user (the given ids, or everything visible). */
  async markRead(actor: Actor, input: { ids?: number[]; all?: boolean }) {
    if (!actor.userId) return { marked: 0 };
    let query = this.visible(actor).where('r.notification_id', 'is', null);
    if (!input.all) {
      const ids = [...new Set(input.ids ?? [])].filter((n) => Number.isInteger(n));
      if (!ids.length) return { marked: 0 };
      query = query.where('n.id', 'in', ids);
    }
    const rows = await query.select('n.id').limit(5000).execute();
    if (rows.length) {
      const now = new Date();
      await this.db
        .insertInto('notification_reads')
        .ignore()
        .values(rows.map((r) => ({ notification_id: Number(r.id), user_id: actor.userId!, read_at: now })))
        .execute();
    }
    return { marked: rows.length };
  }

  /** Drop notifications past retention (called by the scheduler). */
  async cleanup() {
    await this.db.deleteFrom('notifications').where('created_at', '<', new Date(Date.now() - RETENTION_DAYS * 86400_000)).execute();
  }

  static canSee(actor: Actor, permission: string) {
    return can(actor, permission);
  }
}
