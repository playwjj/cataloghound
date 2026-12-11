import { Inject, Injectable } from '@nestjs/common';
import { sql } from 'kysely';
import { DATABASE, type Database } from '../db/database.js';
import type { ChannelConnectionsTable } from '../db/schema.js';
import { AdapterRegistry } from '../channels/adapters.js';
import { ConnectionsService } from '../channels/connections.service.js';
import type { ChannelClient } from '../channels/model.js';
import { readSyncSettings, type SyncSettings } from '../channels/sync-settings.js';
import { parseJson } from '../common/json.js';
import { JobDeferred, PermanentJobError, type JobContext } from '../jobs/jobs.types.js';

const LOCK_STALE_MS = 15 * 60_000;

export interface SyncRun {
  connection: ChannelConnectionsTable;
  settings: SyncSettings;
  client: ChannelClient;
  ctx: JobContext;
  /** Counters a job collects while it runs (v3.0: conflicts newly opened). */
  stats?: { newConflicts: number; translated?: number; translationProblems?: number };
  /** Per-run memo (v3.1): the store's languages, warnings already logged. */
  memo?: { storeLocales?: Promise<string[] | null>; warned?: Set<string> };
}

/** Per-field values last sent to the channel, plus channel-side pins from conflict resolutions. */
export interface ProductSyncState {
  fields: Record<string, unknown>;
  pins: Record<string, { library: unknown; channel: unknown }>;
  mediaHash?: string | null;
  /**
   * How the channel stores what we send, per field key, when it differs
   * (Shopify fills a blank vendor with the shop name, reformats HTML...):
   * learnt by reading back after a write, so the normalized value is not
   * taken for a channel-side edit on the next push.
   */
  echoes?: Record<string, { sent: unknown; stored: unknown }>;
  /** Hash of the last payload written, to skip writes when nothing changed. */
  payloadHash?: string | null;
  /** Translations last written (v3.1): hash of what was sent, and the fields written per language. */
  translations?: { hash: string; sent: Record<string, string[]> };
}


@Injectable()
export class SyncBase {
  constructor(
    @Inject(DATABASE) readonly db: Database,
    readonly registry: AdapterRegistry,
    readonly connections: ConnectionsService,
  ) {}

  async connection(id: string) {
    const c = await this.db.selectFrom('channel_connections').selectAll().where('id', '=', id).executeTakeFirst();
    if (!c) throw new PermanentJobError('Connection not found');
    return c;
  }

  async client(connectionId: string, ctx?: JobContext): Promise<ChannelClient> {
    const c = await this.connection(connectionId);
    const adapter = this.registry.get(c.platform);
    if (!adapter.connect) throw new PermanentJobError(`${adapter.displayName} does not support sync`);
    const config = await this.connections.config(connectionId);
    return adapter.connect(
      { settings: config.settings, credentials: config.credentials, connectionId },
      {
        fetch: globalThis.fetch,
        log: (level, message) => {
          void ctx?.log(level, message);
        },
        store: {
          get: async (key) => {
            const r = await this.db
              .selectFrom('channel_extensions')
              .select('data')
              .where('connection_id', '=', connectionId)
              .where('object_type', '=', 'connection')
              .where('internal_id', '=', connectionId)
              .executeTakeFirst();
            const v = parseJson<Record<string, string>>(r?.data, {})[key];
            return v === undefined ? null : String(v);
          },
          set: async (key, value) => {
            await this.db.transaction().execute(async (trx) => {
              const r = await trx
                .selectFrom('channel_extensions')
                .select('data')
                .where('connection_id', '=', connectionId)
                .where('object_type', '=', 'connection')
                .where('internal_id', '=', connectionId)
                .forUpdate()
                .executeTakeFirst();
              const data = JSON.stringify({ ...parseJson<Record<string, string>>(r?.data, {}), [key]: value });
              await trx
                .insertInto('channel_extensions')
                .values({ connection_id: connectionId, object_type: 'connection', internal_id: connectionId, data, updated_at: new Date() })
                .onDuplicateKeyUpdate({ data, updated_at: new Date() })
                .execute();
            });
          },
        },
      },
    );
  }

  /**
   * Run a sync job for a connection. Only one sync job per connection runs at
   * a time (so two pushes never race to create the same product); others are
   * deferred until the lock is free.
   */
  async run<T>(ctx: JobContext, fn: (run: SyncRun) => Promise<T>): Promise<T> {
    const id = ctx.job.connectionId;
    if (!id) throw new PermanentJobError('Sync job without a connection');
    const connection = await this.connection(id);
    if (connection.archived_at) throw new PermanentJobError('The connection is archived');
    if (connection.status !== 'active') throw new PermanentJobError('The connection is disabled');
    const now = new Date();
    const r = await this.db
      .updateTable('channel_connections')
      .set({ sync_lock: ctx.job.id, sync_lock_at: now })
      .where('id', '=', id)
      .where((eb) =>
        eb.or([
          eb('sync_lock', 'is', null),
          eb('sync_lock', '=', ctx.job.id),
          eb('sync_lock_at', '<', new Date(now.getTime() - LOCK_STALE_MS)),
        ]),
      )
      .executeTakeFirst();
    if (Number(r.numUpdatedRows) === 0) throw new JobDeferred('Another sync job is running for this connection');
    const beat = setInterval(() => {
      this.db
        .updateTable('channel_connections')
        .set({ sync_lock_at: new Date() })
        .where('id', '=', id)
        .where('sync_lock', '=', ctx.job.id)
        .execute()
        .catch(() => {});
    }, 60_000);
    try {
      const client = await this.client(id, ctx);
      return await fn({ connection, settings: readSyncSettings(connection.sync_settings), client, ctx });
    } finally {
      clearInterval(beat);
      await this.db
        .updateTable('channel_connections')
        .set({ sync_lock: null, sync_lock_at: null })
        .where('id', '=', id)
        .where('sync_lock', '=', ctx.job.id)
        .execute();
    }
  }

  async getState(connectionId: string, objectType: string, internalId: string): Promise<ProductSyncState | null> {
    const r = await this.db
      .selectFrom('channel_sync_state')
      .select('state')
      .where('connection_id', '=', connectionId)
      .where('object_type', '=', objectType)
      .where('internal_id', '=', internalId)
      .executeTakeFirst();
    return r ? parseJson<ProductSyncState>(r.state, { fields: {}, pins: {} }) : null;
  }

  async saveState(
    connectionId: string,
    objectType: string,
    internalId: string,
    state: ProductSyncState,
    extra: { pushedVersion?: number | null; pushed?: boolean; error?: string | null } = {},
  ) {
    const now = new Date();
    const values = {
      state: JSON.stringify(state),
      ...(extra.pushedVersion !== undefined && { pushed_version: extra.pushedVersion }),
      ...(extra.pushed && { pushed_at: now }),
      last_error: extra.error ?? null,
      updated_at: now,
    };
    await this.db
      .insertInto('channel_sync_state')
      .values({
        connection_id: connectionId,
        object_type: objectType,
        internal_id: internalId,
        pushed_version: null,
        pushed_at: null,
        ...values,
      })
      .onDuplicateKeyUpdate(values)
      .execute();
  }

  async recordError(connectionId: string, objectType: string, internalId: string, error: string) {
    const now = new Date();
    await this.db
      .insertInto('channel_sync_state')
      .values({
        connection_id: connectionId,
        object_type: objectType,
        internal_id: internalId,
        state: JSON.stringify({ fields: {}, pins: {} }),
        pushed_version: null,
        pushed_at: null,
        last_error: error.slice(0, 2048),
        updated_at: now,
      })
      .onDuplicateKeyUpdate({ last_error: error.slice(0, 2048), updated_at: now })
      .execute();
  }

  /** Is a job of this type already waiting for the connection? */
  async queuedJob(connectionId: string, type: string) {
    return this.db
      .selectFrom('jobs')
      .select(['id', 'payload'])
      .where('connection_id', '=', connectionId)
      .where('type', '=', type)
      .where('status', '=', 'queued')
      .orderBy('created_at')
      .executeTakeFirst();
  }

  async setOrdersCursor(connectionId: string, cursor: string) {
    await this.db
      .updateTable('channel_connections')
      .set({ orders_cursor: cursor, last_order_pull_at: new Date() })
      .where('id', '=', connectionId)
      .execute();
  }

  async touchOrderPull(connectionId: string) {
    await sql`UPDATE channel_connections SET last_order_pull_at = ${new Date()} WHERE id = ${connectionId}`.execute(this.db);
  }
}
