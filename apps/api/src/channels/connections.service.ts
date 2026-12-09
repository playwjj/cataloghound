import { CONNECTOR_PLATFORM, describeConnector } from './remote-connector.js';
import { HttpStatus, Inject, Injectable } from '@nestjs/common';
import { can, type Actor } from '../auth/actor.js';
import { AuditService, diff, type Executor } from '../audit/audit.service.js';
import { APP_CONFIG, type AppConfig } from '../config.js';
import { DATABASE, type Database } from '../db/database.js';
import type { ChannelConnectionsTable } from '../db/schema.js';
import { ApiError, conflict, invalid, notFound } from '../common/errors.js';
import { newId } from '../common/ids.js';
import { parseJson } from '../common/json.js';
import { maskSecret, SecretBox } from '../common/secrets.js';
import type { ChannelAdapter, ConnectionConfig, FieldSpec } from './adapter.js';
import { AdapterRegistry } from './adapters.js';
import { ChangeFeed } from '../events/change-feed.js';
import { DEFAULT_SYNC_SETTINGS, readSyncSettings } from './sync-settings.js';

export const CONNECTION_STATUSES = ['active', 'disabled'] as const;
const TEST_TIMEOUT_MS = 15_000;

export interface CreateConnectionInput {
  platform: string;
  name: string;
  settings?: Record<string, string>;
  credentials?: Record<string, string>;
  /** Restrict who may operate this connection (sync.operate holders); empty = everyone. */
  userIds?: string[];
}

export interface UpdateConnectionInput {
  name?: string;
  settings?: Record<string, string>;
  /** Only the keys given are replaced; omit a key to keep the stored secret. */
  credentials?: Record<string, string>;
  userIds?: string[];
}

function pick(fields: FieldSpec[], input: Record<string, unknown> | undefined, what: string) {
  const out: Record<string, string> = {};
  const allowed = new Set(fields.filter((f) => !f.hidden).map((f) => f.key));
  for (const [k, v] of Object.entries(input ?? {})) {
    if (!allowed.has(k)) throw invalid(`Unknown ${what} field ${k}`, { allowed: [...allowed] });
    if (v === undefined || v === null || v === '') continue;
    if (typeof v !== 'string') throw invalid(`${what} field ${k} must be a string`);
    if (v.length > 2000) throw invalid(`${what} field ${k} is too long`);
    out[k] = v.trim();
  }
  return out;
}

function missing(fields: FieldSpec[], values: Record<string, string>) {
  return fields.filter((f) => f.required && !values[f.key]).map((f) => f.key);
}

/**
 * Channel connections: one row per store. Secrets are encrypted with
 * SECRET_KEY (AES-256-GCM) and never leave the server; the API shows only a
 * masked hint (last 4 characters).
 */
@Injectable()
export class ConnectionsService {
  private readonly box: SecretBox;

  constructor(
    @Inject(DATABASE) private readonly db: Database,
    @Inject(APP_CONFIG) cfg: AppConfig,
    private readonly audit: AuditService,
    private readonly registry: AdapterRegistry,
    private readonly feed: ChangeFeed,
  ) {
    this.box = new SecretBox(cfg.secretKey);
  }

  private async view(c: ChannelConnectionsTable) {
    const users = await this.db
      .selectFrom('channel_connection_users')
      .innerJoin('users', 'users.id', 'channel_connection_users.user_id')
      .select(['users.id', 'users.username', 'users.display_name'])
      .where('connection_id', '=', c.id)
      .orderBy('users.username')
      .execute();
    return {
      id: c.id,
      platform: c.platform,
      platformName: this.registry.profile(c).displayName,
      name: c.name,
      status: c.status,
      settings: parseJson<Record<string, string>>(c.settings, {}),
      credentials: parseJson<Record<string, string>>(c.credentials_hint, {}),
      hasCredentials: !!c.credentials_enc,
      lastTest: c.last_tested_at
        ? { at: c.last_tested_at, ok: c.last_test_ok === 1, message: c.last_test_message }
        : null,
      users: users.map((u) => ({ id: u.id, username: u.username, displayName: u.display_name })),
      capabilities: this.registry.profile(c).capabilities,
      syncSettings: readSyncSettings(c.sync_settings),
      lastOrderPullAt: c.last_order_pull_at,
      archivedAt: c.archived_at,
      createdAt: c.created_at,
      updatedAt: c.updated_at,
    };
  }

  private async row(id: string, executor: Executor = this.db) {
    const c = await executor.selectFrom('channel_connections').selectAll().where('id', '=', id).executeTakeFirst();
    if (!c) throw notFound('Connection');
    return c;
  }

  private async restrictedTo(id: string) {
    return (
      await this.db.selectFrom('channel_connection_users').select('user_id').where('connection_id', '=', id).execute()
    ).map((r) => r.user_id);
  }

  /** channels.manage sees everything; sync.operate sees unrestricted connections and those they are listed on. */
  async canSee(actor: Actor, id: string) {
    if (can(actor, 'channels.manage')) return true;
    if (!can(actor, 'sync.operate')) return false;
    const users = await this.restrictedTo(id);
    return !users.length || (!!actor.userId && users.includes(actor.userId));
  }

  /** Throws unless the actor may trigger work (sync jobs) on this connection. */
  async assertCanOperate(actor: Actor, id: string) {
    const c = await this.row(id);
    if (!(await this.canSee(actor, id))) throw notFound('Connection');
    if (c.archived_at) throw invalid('The connection is archived');
    if (c.status !== 'active') throw invalid('The connection is disabled');
    return c;
  }

  /** Paginated; visibility (canSee) is applied before paging, so total counts only what the caller may see. */
  async list(actor: Actor, q: { page: number; pageSize: number; sort?: string; platform?: string; includeArchived?: boolean }) {
    let query = this.db.selectFrom('channel_connections').selectAll().orderBy('name');
    if (q.platform) query = query.where('platform', '=', q.platform);
    if (!q.includeArchived) query = query.where('archived_at', 'is', null);
    const rows = await query.execute();
    const out = [];
    for (const r of rows) if (await this.canSee(actor, r.id)) out.push(await this.view(r));
    if (q.sort) {
      const desc = q.sort.startsWith('-');
      const key = (desc ? q.sort.slice(1) : q.sort) as 'name' | 'createdAt' | 'updatedAt';
      if (key === 'name' || key === 'createdAt' || key === 'updatedAt') {
        out.sort((a, b) => {
          const d = String(a[key] ?? '').localeCompare(String(b[key] ?? ''));
          return desc ? -d : d;
        });
      }
    }
    return {
      data: out.slice((q.page - 1) * q.pageSize, q.page * q.pageSize),
      page: q.page,
      pageSize: q.pageSize,
      total: out.length,
    };
  }

  async get(actor: Actor, id: string) {
    const c = await this.row(id);
    if (!(await this.canSee(actor, id))) throw notFound('Connection');
    return this.view(c);
  }

  private async validateUsers(userIds: string[]) {
    const unique = [...new Set(userIds)];
    if (!unique.length) return unique;
    const found = await this.db.selectFrom('users').select('id').where('id', 'in', unique).execute();
    const unknown = unique.filter((id) => !found.some((f) => f.id === id));
    if (unknown.length) throw invalid('Unknown users', { userIds: unknown });
    return unique;
  }

  private seal(adapter: ChannelAdapter, credentials: Record<string, string>) {
    const hint: Record<string, string> = {};
    for (const f of adapter.credentialFields) if (credentials[f.key]) hint[f.key] = maskSecret(credentials[f.key]!);
    return {
      credentials_enc: Object.keys(credentials).length ? this.box.encrypt(JSON.stringify(credentials)) : null,
      credentials_hint: JSON.stringify(hint),
    };
  }

  async create(actor: Actor, input: CreateConnectionInput) {
    const adapter = this.registry.get(input.platform);
    const name = (input.name ?? '').trim();
    if (!name || name.length > 120) throw invalid('name must be 1-120 characters');
    const settings = pick(adapter.settingsFields, input.settings, 'settings');
    const credentials = pick(adapter.credentialFields, input.credentials, 'credentials');
    const absent = [...missing(adapter.settingsFields, settings), ...missing(adapter.credentialFields, credentials)];
    if (absent.length) throw invalid('Missing required fields', { missing: absent });
    const credError = adapter.validateCredentials?.(credentials);
    if (credError) throw invalid(credError);
    const userIds = await this.validateUsers(input.userIds ?? []);
    const dup = await this.db
      .selectFrom('channel_connections')
      .select('id')
      .where('name', '=', name)
      .where('archived_at', 'is', null)
      .executeTakeFirst();
    if (dup) throw conflict(`A connection named "${name}" already exists`);

    const id = newId();
    const now = new Date();
    await this.db.transaction().execute(async (trx) => {
      await trx
        .insertInto('channel_connections')
        .values({
          id,
          platform: adapter.platform,
          name,
          status: 'active',
          settings: JSON.stringify(settings),
          ...this.seal(adapter, credentials),
          last_tested_at: null,
          last_test_ok: null,
          last_test_message: null,
          archived_at: null,
          sync_settings: JSON.stringify(DEFAULT_SYNC_SETTINGS),
          // Sync starts now: earlier changes and orders are not replayed.
          feed_cursor: await this.feed.head(),
          orders_cursor: now.toISOString(),
          last_order_pull_at: null,
          sync_lock: null,
          sync_lock_at: null,
          created_by: actor.userId,
          created_at: now,
          updated_at: now,
        })
        .execute();
      if (userIds.length) {
        await trx
          .insertInto('channel_connection_users')
          .values(userIds.map((u) => ({ connection_id: id, user_id: u })))
          .execute();
      }
      await this.audit.record(
        actor,
        {
          action: 'channel.connection_created',
          entityType: 'channel_connection',
          entityId: id,
          // Secrets are never audited: only which credential fields were set.
          changes: { platform: adapter.platform, name, settings, credentialFields: Object.keys(credentials), userIds },
        },
        trx,
      );
    });
    if (adapter.platform === CONNECTOR_PLATFORM) await this.test(actor, id).catch(() => undefined);
    return this.get(actor, id);
  }

  async update(actor: Actor, id: string, input: UpdateConnectionInput) {
    const c = await this.row(id);
    if (c.archived_at) throw invalid('The connection is archived');
    const adapter = this.registry.get(c.platform);
    const patch: Partial<ChannelConnectionsTable> = {};
    const changes: Record<string, unknown> = {};

    if (input.name !== undefined) {
      const name = input.name.trim();
      if (!name || name.length > 120) throw invalid('name must be 1-120 characters');
      if (name !== c.name) {
        const dup = await this.db
          .selectFrom('channel_connections')
          .select('id')
          .where('name', '=', name)
          .where('archived_at', 'is', null)
          .where('id', '!=', id)
          .executeTakeFirst();
        if (dup) throw conflict(`A connection named "${name}" already exists`);
        patch.name = name;
      }
    }
    if (input.settings !== undefined) {
      const settings = pick(adapter.settingsFields, input.settings, 'settings');
      // Values CatalogHound keeps itself (e.g. a connector's description) survive edits.
      for (const f of adapter.settingsFields) if (f.hidden && parseJson<Record<string, string>>(c.settings, {})[f.key]) settings[f.key] = parseJson<Record<string, string>>(c.settings, {})[f.key]!;
      const absent = missing(adapter.settingsFields, settings);
      if (absent.length) throw invalid('Missing required fields', { missing: absent });
      patch.settings = JSON.stringify(settings);
    }
    let credentialsChanged: string[] = [];
    if (input.credentials !== undefined) {
      const given = pick(adapter.credentialFields, input.credentials, 'credentials');
      credentialsChanged = Object.keys(given);
      if (credentialsChanged.length) {
        const merged = { ...this.credentialsOf(c), ...given };
        const credError = adapter.validateCredentials?.(merged);
        if (credError) throw invalid(credError);
        Object.assign(patch, this.seal(adapter, merged));
      }
    }
    if (patch.settings !== undefined || credentialsChanged.length) {
      // The last test result no longer describes this configuration.
      Object.assign(patch, { last_tested_at: null, last_test_ok: null, last_test_message: null });
    }
    Object.assign(changes, diff({ name: c.name, settings: parseJson(c.settings, {}) }, {
      name: patch.name ?? c.name,
      settings: patch.settings ? parseJson(patch.settings, {}) : parseJson(c.settings, {}),
    }));
    if (credentialsChanged.length) changes.credentialFields = credentialsChanged;

    const userIds = input.userIds !== undefined ? await this.validateUsers(input.userIds) : null;
    if (userIds) {
      const before = await this.restrictedTo(id);
      if ([...before].sort().join() !== [...userIds].sort().join()) changes.userIds = [before, userIds];
    }
    if (!Object.keys(changes).length) return this.get(actor, id);

    await this.db.transaction().execute(async (trx) => {
      await trx
        .updateTable('channel_connections')
        .set({ ...patch, updated_at: new Date() })
        .where('id', '=', id)
        .execute();
      if (userIds) {
        await trx.deleteFrom('channel_connection_users').where('connection_id', '=', id).execute();
        if (userIds.length) {
          await trx
            .insertInto('channel_connection_users')
            .values(userIds.map((u) => ({ connection_id: id, user_id: u })))
            .execute();
        }
      }
      await this.audit.record(
        actor,
        { action: 'channel.connection_updated', entityType: 'channel_connection', entityId: id, changes },
        trx,
      );
    });
    return this.get(actor, id);
  }

  async setStatus(actor: Actor, id: string, status: (typeof CONNECTION_STATUSES)[number]) {
    const c = await this.row(id);
    if (c.archived_at) throw invalid('The connection is archived');
    if (c.status !== status) {
      await this.db.transaction().execute(async (trx) => {
        await trx.updateTable('channel_connections').set({ status, updated_at: new Date() }).where('id', '=', id).execute();
        await this.audit.record(
          actor,
          {
            action: status === 'active' ? 'channel.connection_enabled' : 'channel.connection_disabled',
            entityType: 'channel_connection',
            entityId: id,
          },
          trx,
        );
      });
    }
    return this.get(actor, id);
  }

  /** Archive: keeps mappings and history, wipes the stored secrets. */
  async archive(actor: Actor, id: string) {
    const c = await this.row(id);
    if (c.archived_at) return this.get(actor, id);
    const running = await this.db
      .selectFrom('jobs')
      .select('id')
      .where('connection_id', '=', id)
      .where('status', 'in', ['queued', 'running'])
      .executeTakeFirst();
    if (running) {
      throw new ApiError(HttpStatus.CONFLICT, 'jobs_pending', 'Cancel or finish the queued and running jobs of this connection first');
    }
    await this.db.transaction().execute(async (trx) => {
      await trx
        .updateTable('channel_connections')
        .set({ archived_at: new Date(), status: 'disabled', credentials_enc: null, credentials_hint: '{}', updated_at: new Date() })
        .where('id', '=', id)
        .execute();
      await this.audit.record(
        actor,
        { action: 'channel.connection_archived', entityType: 'channel_connection', entityId: id },
        trx,
      );
    });
    return this.get(actor, id);
  }

  private credentialsOf(c: ChannelConnectionsTable): Record<string, string> {
    if (!c.credentials_enc) return {};
    try {
      return JSON.parse(this.box.decrypt(c.credentials_enc)) as Record<string, string>;
    } catch {
      throw new ApiError(
        HttpStatus.UNPROCESSABLE_ENTITY,
        'credentials_unreadable',
        'Stored credentials cannot be decrypted (was SECRET_KEY changed?). Enter them again.',
      );
    }
  }

  /** Store an internal secret (e.g. a generated webhook secret) next to the user's credentials. */
  async setInternalCredential(id: string, key: string, value: string) {
    const c = await this.row(id);
    const adapter = this.registry.get(c.platform);
    const merged = { ...this.credentialsOf(c), [key]: value };
    await this.db
      .updateTable('channel_connections')
      .set({ ...this.seal(adapter, merged), updated_at: new Date() })
      .where('id', '=', id)
      .execute();
  }

  /** Decrypted configuration for adapters. Internal use only: never return it from the API. */
  async config(id: string): Promise<ConnectionConfig & { platform: string }> {
    const c = await this.row(id);
    return { platform: c.platform, settings: parseJson(c.settings, {}), credentials: this.credentialsOf(c) };
  }

  async test(actor: Actor, id: string) {
    const c = await this.row(id);
    if (c.archived_at) throw invalid('The connection is archived');
    const adapter = this.registry.get(c.platform);
    const { settings, credentials } = await this.config(id);
    const result = await adapter
      .testConnection({ settings, credentials }, AbortSignal.timeout(TEST_TIMEOUT_MS))
      .catch((e: unknown) => ({ ok: false, message: `Adapter error: ${(e as Error).message}`, details: undefined }));
    const now = new Date();
    // A connector describes itself: remember what it can do with the connection.
    let describe: string | undefined;
    if (result.ok && c.platform === CONNECTOR_PLATFORM) {
      describe = JSON.stringify(await describeConnector({ settings, credentials }, AbortSignal.timeout(TEST_TIMEOUT_MS)).catch(() => null)) ?? undefined;
      if (describe === 'null') describe = undefined;
    }
    await this.db
      .updateTable('channel_connections')
      .set({
        last_tested_at: now,
        last_test_ok: result.ok ? 1 : 0,
        last_test_message: result.message.slice(0, 500),
        ...(describe && { settings: JSON.stringify({ ...settings, describe }) }),
      })
      .where('id', '=', id)
      .execute();
    await this.audit.record(actor, {
      action: 'channel.connection_tested',
      entityType: 'channel_connection',
      entityId: id,
      changes: { ok: result.ok, message: result.message },
    });
    return { ...result, testedAt: now };
  }
}
