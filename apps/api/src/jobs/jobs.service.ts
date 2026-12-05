import { HttpStatus, Inject, Injectable } from '@nestjs/common';
import { mkdir, unlink, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { can, type Actor } from '../auth/actor.js';
import { AuditService } from '../audit/audit.service.js';
import { APP_CONFIG, type AppConfig } from '../config.js';
import { DATABASE, type Database } from '../db/database.js';
import type { JobsTable } from '../db/schema.js';
import { ApiError, invalid, notFound } from '../common/errors.js';
import { newId } from '../common/ids.js';
import { parseJson } from '../common/json.js';
import type { Page } from '../common/pagination.js';
import type { JobHandler } from './jobs.types.js';

export function jobView(j: JobsTable) {
  return {
    id: j.id,
    type: j.type,
    status: j.status,
    payload: parseJson(j.payload, {}),
    result: parseJson(j.result, null),
    error: j.error,
    progress: { done: j.progress_done, total: j.progress_total },
    attempts: j.attempts,
    maxAttempts: j.max_attempts,
    runAfter: j.run_after,
    cancelRequested: j.cancel_requested === 1,
    connectionId: j.connection_id,
    hasFile: !!j.file_key,
    createdBy: { type: j.created_by_type, id: j.created_by_id, name: j.created_by_name },
    createdAt: j.created_at,
    startedAt: j.started_at,
    finishedAt: j.finished_at,
  };
}

@Injectable()
export class JobsService {
  readonly handlers = new Map<string, JobHandler>();
  /** Wakes the in-process worker when a job is enqueued. */
  onEnqueue: () => void = () => {};

  constructor(
    @Inject(DATABASE) private readonly db: Database,
    @Inject(APP_CONFIG) private readonly cfg: AppConfig,
    private readonly audit: AuditService,
  ) {}

  register(handler: JobHandler) {
    this.handlers.set(handler.type, handler);
  }

  filePath(fileKey: string): string {
    const base = resolve(this.cfg.filesDir);
    const full = resolve(base, fileKey);
    if (!full.startsWith(base + '/') && full !== base) throw new Error('Invalid file key');
    return full;
  }

  async saveFile(prefix: string, name: string, content: string | Buffer): Promise<string> {
    const now = new Date();
    const safe = name.replace(/[^A-Za-z0-9._-]/g, '_').slice(-80);
    const key = `${prefix}/${now.getUTCFullYear()}/${String(now.getUTCMonth() + 1).padStart(2, '0')}/${newId()}-${safe}`;
    const path = this.filePath(key);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, content);
    return key;
  }

  /**
   * Deletes the files (import uploads, exports) of jobs that finished more than
   * JOB_FILE_RETENTION_DAYS ago; the job records stay. Returns how many.
   */
  async purgeOldFiles(now = Date.now()): Promise<number> {
    const days = this.cfg.jobFileRetentionDays;
    if (!days) return 0;
    const rows = await this.db
      .selectFrom('jobs')
      .select(['id', 'file_key'])
      .where('status', 'in', ['succeeded', 'failed', 'cancelled'])
      .where('finished_at', '<', new Date(now - days * 86400_000))
      .where('file_key', 'is not', null)
      .limit(500)
      .execute();
    for (const r of rows) {
      try {
        await unlink(this.filePath(r.file_key!));
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
      }
      await this.db.updateTable('jobs').set({ file_key: null }).where('id', '=', r.id).execute();
    }
    return rows.length;
  }

  async enqueue(
    actor: Actor,
    type: string,
    payload: unknown,
    opts: { connectionId?: string; fileKey?: string; priority?: number } = {},
  ) {
    const handler = this.handlers.get(type);
    if (!handler) throw invalid(`Unknown job type ${type}`);
    const id = newId();
    const now = new Date();
    await this.db
      .insertInto('jobs')
      .values({
        id,
        type,
        status: 'queued',
        priority: opts.priority ?? 0,
        payload: JSON.stringify(payload ?? {}),
        result: null,
        error: null,
        progress_done: 0,
        progress_total: null,
        attempts: 0,
        max_attempts: handler.maxAttempts ?? 3,
        run_after: now,
        cancel_requested: 0,
        locked_by: null,
        heartbeat_at: null,
        connection_id: opts.connectionId ?? null,
        file_key: opts.fileKey ?? null,
        created_by_type: actor.kind,
        created_by_id: actor.kind === 'system' ? null : actor.id,
        created_by_name: actor.name,
        created_at: now,
        started_at: null,
        finished_at: null,
      })
      .execute();
    await this.log(id, 'info', `Queued by ${actor.name}`);
    await this.audit.record(actor, { action: 'job.created', entityType: 'job', entityId: id, changes: { type } });
    this.onEnqueue();
    return this.get(actor, id);
  }

  async log(jobId: string, level: string, message: string) {
    await this.db
      .insertInto('job_logs')
      .values({ job_id: jobId, level, message: message.slice(0, 2048), created_at: new Date() })
      .execute();
  }

  /** Jobs are visible to their creator and to sync operators / auditors. */
  private canSeeAll(actor: Actor) {
    return can(actor, 'sync.operate') || can(actor, 'audit.read');
  }

  private async row(actor: Actor, id: string) {
    const j = await this.db.selectFrom('jobs').selectAll().where('id', '=', id).executeTakeFirst();
    if (!j || (!this.canSeeAll(actor) && j.created_by_id !== actor.id)) throw notFound('Job');
    return j;
  }

  async get(actor: Actor, id: string) {
    return jobView(await this.row(actor, id));
  }

  async list(
    actor: Actor,
    q: { page: number; pageSize: number; status?: string; type?: string; connectionId?: string },
  ): Promise<Page<ReturnType<typeof jobView>>> {
    let query = this.db.selectFrom('jobs');
    if (!this.canSeeAll(actor)) query = query.where('created_by_id', '=', actor.id);
    if (q.status) query = query.where('status', '=', q.status);
    if (q.type) query = query.where('type', 'like', `${q.type}%`);
    if (q.connectionId) query = query.where('connection_id', '=', q.connectionId);
    const [rows, count] = await Promise.all([
      query
        .selectAll()
        .orderBy('created_at', 'desc')
        .orderBy('id', 'desc')
        .limit(q.pageSize)
        .offset((q.page - 1) * q.pageSize)
        .execute(),
      query.select((eb) => eb.fn.countAll<number>().as('n')).executeTakeFirstOrThrow(),
    ]);
    return { data: rows.map(jobView), page: q.page, pageSize: q.pageSize, total: Number(count.n) };
  }

  async logs(actor: Actor, id: string, afterId = 0, limit = 500) {
    await this.row(actor, id);
    const rows = await this.db
      .selectFrom('job_logs')
      .selectAll()
      .where('job_id', '=', id)
      .where('id', '>', afterId)
      .orderBy('id')
      .limit(limit)
      .execute();
    return rows.map((r) => ({ id: Number(r.id), level: r.level, message: r.message, createdAt: r.created_at }));
  }

  async file(actor: Actor, id: string) {
    const j = await this.row(actor, id);
    // Export files can carry the whole library, so downloading one is tighter
    // than seeing the job: only the creator or an admin-level user
    // (users.manage) may, even though sync operators and auditors can see
    // the job itself. 404, as for jobs the caller cannot see at all.
    if (j.created_by_id !== actor.id && !can(actor, 'users.manage')) throw notFound('Job output file');
    if (!j.file_key || !j.file_key.startsWith('exports/')) throw notFound('Job output file');
    return { path: this.filePath(j.file_key), filename: j.file_key.split('/').pop()!.replace(/^[0-9A-Z]{26}-/, '') };
  }

  private assertOperable(actor: Actor, j: JobsTable) {
    if (j.created_by_id !== actor.id && !can(actor, 'sync.operate')) {
      throw new ApiError(HttpStatus.FORBIDDEN, 'forbidden', 'Only the creator or a sync operator can do this');
    }
  }

  async cancel(actor: Actor, id: string) {
    const j = await this.row(actor, id);
    this.assertOperable(actor, j);
    if (j.status === 'queued') {
      await this.db
        .updateTable('jobs')
        .set({ status: 'cancelled', finished_at: new Date() })
        .where('id', '=', id)
        .where('status', '=', 'queued')
        .execute();
    } else if (j.status === 'running') {
      await this.db.updateTable('jobs').set({ cancel_requested: 1 }).where('id', '=', id).execute();
    } else {
      throw invalid(`A ${j.status} job cannot be cancelled`);
    }
    await this.log(id, 'warn', `Cancellation requested by ${actor.name}`);
    await this.audit.record(actor, { action: 'job.cancelled', entityType: 'job', entityId: id });
    return this.get(actor, id);
  }

  async retry(actor: Actor, id: string) {
    const j = await this.row(actor, id);
    this.assertOperable(actor, j);
    if (j.status !== 'failed' && j.status !== 'cancelled') throw invalid(`A ${j.status} job cannot be retried`);
    await this.db
      .updateTable('jobs')
      .set({
        status: 'queued',
        attempts: 0,
        error: null,
        result: null,
        cancel_requested: 0,
        run_after: new Date(),
        finished_at: null,
        progress_done: 0,
      })
      .where('id', '=', id)
      .execute();
    await this.log(id, 'info', `Retried by ${actor.name}`);
    await this.audit.record(actor, { action: 'job.retried', entityType: 'job', entityId: id });
    this.onEnqueue();
    return this.get(actor, id);
  }

  /** Test helper and CLI use: resolves once the job reaches a final state. */
  async waitFor(id: string, timeoutMs = 30_000) {
    const end = Date.now() + timeoutMs;
    while (Date.now() < end) {
      const j = await this.db.selectFrom('jobs').selectAll().where('id', '=', id).executeTakeFirstOrThrow();
      if (['succeeded', 'failed', 'cancelled'].includes(j.status)) return jobView(j);
      await new Promise((r) => setTimeout(r, 100));
    }
    throw new Error(`Job ${id} did not finish in ${timeoutMs}ms`);
  }
}
