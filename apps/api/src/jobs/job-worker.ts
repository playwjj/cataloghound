import { Inject, Injectable, Logger, OnApplicationShutdown, Optional } from '@nestjs/common';
import { hostname } from 'node:os';
import { sql } from 'kysely';
import type { Actor } from '../auth/actor.js';
import { APP_CONFIG, type AppConfig } from '../config.js';
import { DATABASE, type Database } from '../db/database.js';
import type { JobsTable } from '../db/schema.js';
import { randomToken } from '../common/ids.js';
import { parseJson } from '../common/json.js';
import { JobsService } from './jobs.service.js';
import { NotificationsService } from '../notifications/notifications.service.js';
import { JobCancelled, JobDeferred, PermanentJobError, type JobContext } from './jobs.types.js';

const POLL_MS = 1000;
const STALE_AFTER_MS = 5 * 60_000;
const HEARTBEAT_EVERY_MS = 5_000;

/** Exponential backoff: 10s, 40s, 160s, ... capped at 1h. */
export function backoffMs(attempt: number): number {
  return Math.min(3600_000, 10_000 * 4 ** Math.max(0, attempt - 1));
}

/**
 * Polls the jobs table and runs jobs with registered handlers. Several
 * workers (in-process or WORKER processes) can run side by side: jobs are
 * claimed with SELECT ... FOR UPDATE SKIP LOCKED. A job whose worker died is
 * re-queued once its heartbeat is older than 5 minutes.
 */
@Injectable()
export class JobWorker implements OnApplicationShutdown {
  private readonly logger = new Logger('JobWorker');
  readonly workerId = `${hostname()}:${process.pid}:${randomToken(4)}`;
  private running = false;
  private active = new Set<Promise<void>>();
  private wake: (() => void) | null = null;
  private loop: Promise<void> | null = null;
  private lastRecovery = 0;
  private lastPurge = 0;

  constructor(
    @Inject(DATABASE) private readonly db: Database,
    @Inject(APP_CONFIG) private readonly cfg: AppConfig,
    private readonly jobs: JobsService,
    @Optional() private readonly notifications?: NotificationsService,
  ) {}

  async onApplicationShutdown() {
    await this.stop();
  }

  /** Started by Bootstrap after migrations when WORKER_ENABLED is on. */
  start() {
    if (this.running) return;
    this.running = true;
    this.jobs.onEnqueue = () => this.wake?.();
    this.loop = this.run();
    this.logger.log(`Worker ${this.workerId} started (concurrency ${this.cfg.workerConcurrency})`);
  }

  async stop() {
    if (!this.running) return;
    this.running = false;
    this.wake?.();
    await this.loop;
    await Promise.allSettled([...this.active]);
  }

  private async run() {
    while (this.running) {
      try {
        await this.recoverStale();
        await this.purgeFiles();
        while (this.running && this.active.size < this.cfg.workerConcurrency) {
          const job = await this.claim();
          if (!job) break;
          const p = this.execute(job).finally(() => {
            this.active.delete(p);
            this.wake?.();
          });
          this.active.add(p);
        }
      } catch (e) {
        this.logger.error(e);
      }
      if (!this.running) break;
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, POLL_MS);
        this.wake = () => {
          clearTimeout(timer);
          resolve();
        };
      });
      this.wake = null;
    }
  }

  private async claim(): Promise<JobsTable | null> {
    const types = [...this.jobs.handlers.keys()];
    if (!types.length) return null;
    return this.db.transaction().execute(async (trx) => {
      const now = new Date();
      const found = await sql<{ id: string }>`
        SELECT id FROM jobs
        WHERE status = 'queued' AND run_after <= ${now} AND type IN (${sql.join(types)})
        ORDER BY priority DESC, created_at
        LIMIT 1
        FOR UPDATE SKIP LOCKED`.execute(trx);
      const id = found.rows[0]?.id;
      if (!id) return null;
      await trx
        .updateTable('jobs')
        .set({
          status: 'running',
          locked_by: this.workerId,
          attempts: sql`attempts + 1`,
          heartbeat_at: now,
          started_at: sql`COALESCE(started_at, ${now})`,
        })
        .where('id', '=', id)
        .execute();
      return trx.selectFrom('jobs').selectAll().where('id', '=', id).executeTakeFirstOrThrow();
    });
  }

  /** Hourly: remove files of long-finished jobs (JOB_FILE_RETENTION_DAYS). */
  private async purgeFiles() {
    const now = Date.now();
    if (now - this.lastPurge < 3600_000) return;
    this.lastPurge = now;
    try {
      const n = await this.jobs.purgeOldFiles(now);
      if (n) this.logger.log(`Removed the files of ${n} finished job(s) older than ${this.cfg.jobFileRetentionDays} days`);
    } catch (e) {
      this.logger.warn(`Could not remove old job files: ${e instanceof Error ? e.message : e}`);
    }
  }

  /** Re-queue jobs whose worker stopped sending heartbeats (crash, kill -9). */
  private async recoverStale() {
    const now = Date.now();
    if (now - this.lastRecovery < 60_000) return;
    this.lastRecovery = now;
    const stale = await this.db
      .selectFrom('jobs')
      .select(['id', 'attempts', 'max_attempts'])
      .where('status', '=', 'running')
      .where('heartbeat_at', '<', new Date(now - STALE_AFTER_MS))
      .execute();
    for (const j of stale) {
      const exhausted = j.attempts >= j.max_attempts;
      await this.db
        .updateTable('jobs')
        .set(
          exhausted
            ? { status: 'failed', error: 'Worker stopped responding', finished_at: new Date(), locked_by: null }
            : { status: 'queued', run_after: new Date(), locked_by: null },
        )
        .where('id', '=', j.id)
        .where('status', '=', 'running')
        .execute();
      await this.jobs.log(j.id, 'warn', exhausted ? 'Worker stopped responding; giving up' : 'Worker stopped responding; re-queued');
    }
  }

  private async execute(job: JobsTable) {
    const handler = this.jobs.handlers.get(job.type)!;
    let lastBeat = Date.now();
    const actor: Actor = {
      kind: (job.created_by_type as Actor['kind']) ?? 'system',
      id: job.created_by_id ?? 'system',
      name: job.created_by_name ?? 'system',
      userId: job.created_by_type === 'user' ? job.created_by_id : null,
      permissions: [],
      ip: null,
    };
    const ctx: JobContext = {
      job: {
        id: job.id,
        type: job.type,
        payload: parseJson(job.payload, {}),
        attempt: job.attempts,
        connectionId: job.connection_id,
        fileKey: job.file_key,
      },
      actor,
      log: (level, message) => this.jobs.log(job.id, level, message),
      progress: async (done, total) => {
        const now = Date.now();
        const force = total !== undefined;
        if (!force && now - lastBeat < 500) return;
        lastBeat = now;
        await this.db
          .updateTable('jobs')
          .set({ progress_done: done, ...(total !== undefined && { progress_total: total }), heartbeat_at: new Date() })
          .where('id', '=', job.id)
          .execute();
        const row = await this.db.selectFrom('jobs').select('cancel_requested').where('id', '=', job.id).executeTakeFirst();
        if (row?.cancel_requested) throw new JobCancelled();
      },
      filePath: (key) => this.jobs.filePath(key),
      writeOutput: async (filename, content) => {
        const key = await this.jobs.saveFile('exports', filename, content);
        await this.db.updateTable('jobs').set({ file_key: key }).where('id', '=', job.id).execute();
        return key;
      },
    };
    const heartbeat = setInterval(() => {
      this.db
        .updateTable('jobs')
        .set({ heartbeat_at: new Date() })
        .where('id', '=', job.id)
        .execute()
        .catch(() => {});
    }, HEARTBEAT_EVERY_MS);

    try {
      await ctx.log('info', `Started (attempt ${job.attempts}/${job.max_attempts}) on ${this.workerId}`);
      const result = await handler.run(ctx);
      await this.db
        .updateTable('jobs')
        .set({
          status: 'succeeded',
          result: result === undefined ? null : JSON.stringify(result),
          error: null,
          finished_at: new Date(),
          locked_by: null,
          progress_done: sql`COALESCE(progress_total, progress_done)`,
        })
        .where('id', '=', job.id)
        .execute();
      await ctx.log('info', 'Succeeded');
      await this.notifications?.jobFinished(job, 'succeeded', result, null);
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      if (e instanceof JobDeferred) {
        await this.db
          .updateTable('jobs')
          .set({
            status: 'queued',
            attempts: sql`GREATEST(attempts - 1, 0)`,
            run_after: new Date(Date.now() + e.delayMs),
            locked_by: null,
          })
          .where('id', '=', job.id)
          .execute();
        await ctx.log('info', `Deferred: ${message}`);
        return;
      }
      if (e instanceof JobCancelled) {
        await this.finish(job.id, 'cancelled', null);
        await ctx.log('warn', 'Cancelled');
      } else if (e instanceof PermanentJobError || job.attempts >= job.max_attempts) {
        await this.finish(job.id, 'failed', message);
        await ctx.log('error', `Failed: ${message}`);
        await this.notifications?.jobFinished(job, 'failed', null, message);
      } else {
        const delay = backoffMs(job.attempts);
        await this.db
          .updateTable('jobs')
          .set({ status: 'queued', error: message.slice(0, 2048), run_after: new Date(Date.now() + delay), locked_by: null })
          .where('id', '=', job.id)
          .execute();
        await ctx.log('warn', `Attempt ${job.attempts} failed: ${message}. Retrying in ${Math.round(delay / 1000)}s`);
      }
      if (!(e instanceof JobCancelled) && !(e instanceof PermanentJobError)) this.logger.warn(`Job ${job.id} (${job.type}): ${message}`);
    } finally {
      clearInterval(heartbeat);
    }
  }

  private async finish(id: string, status: 'failed' | 'cancelled', error: string | null) {
    await this.db
      .updateTable('jobs')
      .set({ status, error: error?.slice(0, 2048) ?? null, finished_at: new Date(), locked_by: null })
      .where('id', '=', id)
      .execute();
  }
}
