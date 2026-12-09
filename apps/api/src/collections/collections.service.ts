import { HttpStatus, Inject, Injectable } from '@nestjs/common';
import { sql } from 'kysely';
import type { Actor } from '../auth/actor.js';
import { AuditService, diff, type Executor } from '../audit/audit.service.js';
import { AdapterRegistry } from '../channels/adapters.js';
import { SORT_MODES, type SortMode } from '../channels/collections-model.js';
import { readSyncSettings } from '../channels/sync-settings.js';
import { ApiError, conflict, invalid, notFound } from '../common/errors.js';
import { newId } from '../common/ids.js';
import { resolveSort, type Page } from '../common/pagination.js';
import { DATABASE, type Database } from '../db/database.js';
import type { CollectionsTable } from '../db/schema.js';
import { ChangeFeed, TOPICS } from '../events/change-feed.js';
import { SettingsService } from '../settings/settings.service.js';
import { MAX_RULES, normaliseRule, ruleSetCondition, type MatchMode, type Rule } from './rules.js';
import { deriveSyncMode, type ModeResult } from './sync-mode.js';

export const MEMBERSHIP_MODES = ['manual', 'rule'] as const;
export type MembershipMode = (typeof MEMBERSHIP_MODES)[number];
export const COLLECTION_STATUSES = ['active', 'archived'] as const;
export const MAX_MANUAL_MEMBERS = 10_000;

const versionConflict = () =>
  new ApiError(
    HttpStatus.CONFLICT,
    'version_conflict',
    'The collection was changed by someone else. Reload and apply your changes again.',
  );

export interface CollectionInput {
  code?: string;
  title?: string;
  description?: string | null;
  imageMediaId?: string | null;
  sortMode?: SortMode;
}

function view(c: CollectionsTable) {
  return {
    id: c.id,
    code: c.code,
    title: c.title,
    description: c.description,
    imageMediaId: c.image_media_id,
    membershipMode: c.membership_mode as MembershipMode,
    matchMode: (c.match_mode as MatchMode | null) ?? null,
    sortMode: c.sort_mode as SortMode,
    status: c.status,
    lockVersion: c.lock_version,
    archivedAt: c.archived_at,
    createdAt: c.created_at,
    updatedAt: c.updated_at,
  };
}

/**
 * Collections: merchandising groups defined once in the library. Orthogonal
 * to categories (a product has at most one category, but any number of
 * collections). Members are a manual list or the live result of a rule set,
 * never both. Every change is audited and goes onto the change feed so the
 * channels enrolled for the collection are pushed.
 */
@Injectable()
export class CollectionsService {
  constructor(
    @Inject(DATABASE) private readonly db: Database,
    private readonly audit: AuditService,
    private readonly feed: ChangeFeed,
    private readonly settings: SettingsService,
    private readonly registry: AdapterRegistry,
  ) {}

  // ---------------------------------------------------------------- reads

  private async row(id: string, executor: Executor = this.db) {
    const c = await executor.selectFrom('collections').selectAll().where('id', '=', id).executeTakeFirst();
    if (!c) throw notFound('Collection');
    return c;
  }

  async rules(id: string, executor: Executor = this.db): Promise<Rule[]> {
    const rows = await executor
      .selectFrom('collection_rules')
      .select(['field', 'operator', 'value'])
      .where('collection_id', '=', id)
      .orderBy('position')
      .execute();
    return rows;
  }

  async currency() {
    return (await this.settings.get()).defaultCurrency;
  }

  /** Query of the active products that are members now (manual list or rule result). */
  async memberQuery(c: Pick<CollectionsTable, 'id' | 'membership_mode' | 'match_mode'>, rules?: Rule[], executor: Executor = this.db) {
    let q = executor.selectFrom('products').where('products.status', '<>', 'archived');
    if (c.membership_mode === 'manual') {
      q = q.innerJoin('collection_members as cm', 'cm.product_id', 'products.id').where('cm.collection_id', '=', c.id);
      return { query: q, manual: true as const };
    }
    const list = rules ?? (await this.rules(c.id, executor));
    const currency = await this.currency();
    const match = (c.match_mode as MatchMode) ?? 'all';
    q = q.where((eb) => ruleSetCondition(eb, list, match, currency));
    return { query: q, manual: false as const };
  }

  /** Member product ids in collection order (manual position, else name). */
  async memberIds(c: Pick<CollectionsTable, 'id' | 'membership_mode' | 'match_mode'>, executor: Executor = this.db): Promise<string[]> {
    const { query, manual } = await this.memberQuery(c, undefined, executor);
    const rows = await (manual
      ? (query as any).select('products.id').orderBy('cm.position').orderBy('products.name')
      : query.select('products.id').orderBy('products.name').orderBy('products.id')
    ).execute();
    return rows.map((r: { id: string }) => r.id);
  }

  private async countMembers(c: Pick<CollectionsTable, 'id' | 'membership_mode' | 'match_mode'>) {
    const { query } = await this.memberQuery(c);
    const r = await query.select((eb) => eb.fn.countAll<number>().as('n')).executeTakeFirstOrThrow();
    return Number(r.n);
  }

  async list(q: { page: number; pageSize: number; sort?: string; q?: string; status?: string; membershipMode?: string }): Promise<Page<unknown>> {
    let query = this.db.selectFrom('collections');
    query = query.where('status', '=', q.status ?? 'active');
    if (q.membershipMode) query = query.where('membership_mode', '=', q.membershipMode);
    if (q.q) {
      const like = `%${q.q.replace(/[\\%_]/g, (ch) => `\\${ch}`)}%`;
      query = query.where((eb) => eb.or([eb('title', 'like', like), eb('code', 'like', like)]));
    }
    const sort = resolveSort(q.sort, { title: 'title', code: 'code', updatedAt: 'updated_at', createdAt: 'created_at' } as const, {
      column: 'updated_at',
      direction: 'desc',
    });
    const [rows, count] = await Promise.all([
      query
        .selectAll()
        .orderBy(sort.column, sort.direction)
        .orderBy('id')
        .limit(q.pageSize)
        .offset((q.page - 1) * q.pageSize)
        .execute(),
      query.select((eb) => eb.fn.countAll<number>().as('n')).executeTakeFirstOrThrow(),
    ]);
    const channels = rows.length
      ? await this.db
          .selectFrom('collection_channels as cc')
          .innerJoin('channel_connections as c', 'c.id', 'cc.connection_id')
          .select(['cc.collection_id', 'cc.connection_id', 'c.name', 'c.platform', 'cc.sync_mode', 'cc.sync_mode_reason', 'cc.last_synced_at', 'cc.last_error'])
          .where('cc.collection_id', 'in', rows.map((r) => r.id))
          .where('c.archived_at', 'is', null)
          .execute()
      : [];
    const conflicts = await this.openConflictCounts(rows.map((r) => r.id));
    const data = [];
    for (const r of rows) {
      data.push({
        ...view(r),
        memberCount: await this.countMembers(r),
        channels: channels
          .filter((ch) => ch.collection_id === r.id)
          .map((ch) => ({
            connectionId: ch.connection_id,
            connectionName: ch.name,
            platform: ch.platform,
            syncMode: ch.sync_mode,
            syncModeReason: ch.sync_mode_reason,
            lastSyncedAt: ch.last_synced_at,
            lastError: ch.last_error,
            openConflicts: conflicts.get(`${r.id}|${ch.connection_id}`) ?? 0,
          })),
      });
    }
    return { data, page: q.page, pageSize: q.pageSize, total: Number(count.n) };
  }

  private async openConflictCounts(ids: string[]) {
    if (!ids.length) return new Map<string, number>();
    const rows = await this.db
      .selectFrom('sync_conflicts')
      .select(['internal_id', 'connection_id', (eb) => eb.fn.countAll<number>().as('n')])
      .where('object_type', '=', 'collection')
      .where('status', '=', 'open')
      .where('internal_id', 'in', ids)
      .groupBy(['internal_id', 'connection_id'])
      .execute();
    return new Map(rows.map((r) => [`${r.internal_id}|${r.connection_id}`, Number(r.n)]));
  }

  async get(id: string) {
    const c = await this.row(id);
    return { ...view(c), rules: await this.rules(id), memberCount: await this.countMembers(c) };
  }

  async members(id: string, q: { page: number; pageSize: number }): Promise<Page<unknown>> {
    const c = await this.row(id);
    return this.memberPage(c, undefined, q);
  }

  private async memberPage(
    c: Pick<CollectionsTable, 'id' | 'membership_mode' | 'match_mode'>,
    rules: Rule[] | undefined,
    q: { page: number; pageSize: number },
  ): Promise<Page<unknown>> {
    const { query, manual } = await this.memberQuery(c, rules);
    const cols = ['products.id', 'products.code', 'products.name', 'products.brand', 'products.status', 'products.category_id'] as const;
    let rowsQ: any = query.select([...cols]);
    rowsQ = manual ? rowsQ.select('cm.position').orderBy('cm.position').orderBy('products.name') : rowsQ.orderBy('products.name').orderBy('products.id');
    const [rows, count] = await Promise.all([
      rowsQ.limit(q.pageSize).offset((q.page - 1) * q.pageSize).execute(),
      query.select((eb) => eb.fn.countAll<number>().as('n')).executeTakeFirstOrThrow(),
    ]);
    return {
      data: rows.map((r: any) => ({
        productId: r.id,
        code: r.code,
        name: r.name,
        brand: r.brand,
        status: r.status,
        categoryId: r.category_id,
        position: manual ? r.position : null,
      })),
      page: q.page,
      pageSize: q.pageSize,
      total: Number(count.n),
    };
  }

  /** Evaluate (possibly unsaved) rules: hit count plus a page of products. */
  async preview(id: string | null, body: { matchMode: MatchMode; rules: Rule[]; page: number; pageSize: number }) {
    if (id) await this.row(id);
    const rules = await this.checkRules(body.rules);
    return this.memberPage({ id: id ?? '', membership_mode: 'rule', match_mode: body.matchMode }, rules, body);
  }

  // --------------------------------------------------------------- writes

  private async checkImage(mediaId: string | null | undefined, executor: Executor) {
    if (!mediaId) return;
    const m = await executor.selectFrom('media_assets').select(['id', 'mime_type', 'archived_at']).where('id', '=', mediaId).executeTakeFirst();
    if (!m || m.archived_at) throw invalid('Image not found in the media library');
    if (!m.mime_type.startsWith('image/')) throw invalid('The media asset is not an image');
  }

  private async checkRules(input: Rule[], executor: Executor = this.db): Promise<Rule[]> {
    if (input.length > MAX_RULES) throw invalid(`At most ${MAX_RULES} rules`);
    const out: Rule[] = [];
    const errors: string[] = [];
    for (const [i, r] of input.entries()) {
      const n = normaliseRule(r);
      if (typeof n === 'string') errors.push(`rules[${i}]: ${n}`);
      else out.push(n);
    }
    if (errors.length) throw invalid('Invalid rules', errors);
    const categoryIds = [...new Set(out.filter((r) => r.field === 'category').map((r) => r.value))];
    if (categoryIds.length) {
      const found = await executor.selectFrom('categories').select('id').where('id', 'in', categoryIds).execute();
      const missing = categoryIds.filter((cid) => !found.some((f) => f.id === cid));
      if (missing.length) throw invalid('Unknown category in rules', { missing });
    }
    return out;
  }

  private async checkProducts(ids: string[], executor: Executor) {
    if (!ids.length) return;
    const found = await executor.selectFrom('products').select(['id', 'status']).where('id', 'in', ids).execute();
    const missing = ids.filter((pid) => !found.some((f) => f.id === pid));
    if (missing.length) throw invalid('Unknown products', { missing });
    const archived = found.filter((f) => f.status === 'archived').map((f) => f.id);
    if (archived.length) throw invalid('Archived products cannot be added', { archived });
  }

  private async touch(executor: Executor, c: CollectionsTable, lockVersion: number | null, patch: Record<string, unknown> = {}) {
    if (lockVersion !== null && c.lock_version !== lockVersion) throw versionConflict();
    const r = await executor
      .updateTable('collections')
      .set({ ...patch, lock_version: sql`lock_version + 1`, updated_at: new Date() })
      .where('id', '=', c.id)
      .where('lock_version', '=', c.lock_version)
      .executeTakeFirst();
    if (Number(r.numUpdatedRows) === 0) throw versionConflict();
  }

  private async changed(executor: Executor, id: string) {
    await this.feed.emit(executor, TOPICS.collectionChanged, 'collection', [id]);
  }

  async create(
    actor: Actor,
    dto: CollectionInput & { code: string; title: string; membershipMode?: MembershipMode; matchMode?: MatchMode; rules?: Rule[]; productIds?: string[] },
  ) {
    const id = newId();
    const mode = dto.membershipMode ?? 'manual';
    await this.db.transaction().execute(async (trx) => {
      await this.checkImage(dto.imageMediaId, trx);
      const taken = await trx.selectFrom('collections').select('id').where('code', '=', dto.code).executeTakeFirst();
      if (taken) throw conflict(`Collection code ${dto.code} is already used`);
      const rules = mode === 'rule' ? await this.checkRules(dto.rules ?? [], trx) : [];
      if (mode === 'rule' && !rules.length) throw invalid('A rule collection needs at least one rule');
      if (mode === 'manual' && dto.rules?.length) throw invalid('A manual collection has no rules; set membershipMode to "rule"');
      if (mode === 'rule' && dto.productIds?.length) throw invalid('A rule collection has no manual members');
      const now = new Date();
      await trx
        .insertInto('collections')
        .values({
          id,
          code: dto.code,
          title: dto.title,
          description: dto.description ?? null,
          image_media_id: dto.imageMediaId ?? null,
          membership_mode: mode,
          match_mode: mode === 'rule' ? (dto.matchMode ?? 'all') : null,
          sort_mode: dto.sortMode ?? (mode === 'manual' ? 'manual' : 'alpha_asc'),
          status: 'active',
          lock_version: 1,
          archived_at: null,
          created_at: now,
          updated_at: now,
        })
        .execute();
      await this.writeRules(trx, id, rules);
      if (mode === 'manual' && dto.productIds?.length) {
        const ids = [...new Set(dto.productIds)];
        await this.checkProducts(ids, trx);
        await this.writeMembers(trx, id, ids);
      }
      await this.audit.record(actor, { action: 'collection.created', entityType: 'collection', entityId: id, changes: { code: dto.code, title: dto.title, membershipMode: mode } }, trx);
      await this.changed(trx, id);
    });
    return this.get(id);
  }

  async update(actor: Actor, id: string, lockVersion: number, dto: CollectionInput) {
    await this.db.transaction().execute(async (trx) => {
      const c = await this.row(id, trx);
      if (c.status === 'archived') throw invalid('Restore the collection before editing it');
      if (dto.code !== undefined && dto.code !== c.code) throw invalid('The collection code cannot be changed');
      await this.checkImage(dto.imageMediaId, trx);
      if (dto.sortMode === 'manual' && c.membership_mode === 'rule') throw invalid('Manual order needs a manual collection');
      const patch: Record<string, unknown> = {};
      if (dto.title !== undefined) patch.title = dto.title;
      if (dto.description !== undefined) patch.description = dto.description;
      if (dto.imageMediaId !== undefined) patch.image_media_id = dto.imageMediaId;
      if (dto.sortMode !== undefined) patch.sort_mode = dto.sortMode;
      await this.touch(trx, c, lockVersion, patch);
      await this.audit.record(
        actor,
        { action: 'collection.updated', entityType: 'collection', entityId: id, changes: diff(c as any, { ...c, ...patch } as any) },
        trx,
      );
      await this.changed(trx, id);
    });
    return this.get(id);
  }

  async setArchived(actor: Actor, id: string, archived: boolean) {
    await this.db.transaction().execute(async (trx) => {
      const c = await this.row(id, trx);
      if ((c.status === 'archived') === archived) return;
      const now = new Date();
      await this.touch(trx, c, null, archived ? { status: 'archived', archived_at: now } : { status: 'active', archived_at: null });
      await this.audit.record(actor, { action: archived ? 'collection.archived' : 'collection.restored', entityType: 'collection', entityId: id }, trx);
      await this.changed(trx, id);
    });
    return this.get(id);
  }

  private async writeRules(executor: Executor, id: string, rules: Rule[]) {
    await executor.deleteFrom('collection_rules').where('collection_id', '=', id).execute();
    if (!rules.length) return;
    await executor
      .insertInto('collection_rules')
      .values(rules.map((r, i) => ({ id: newId(), collection_id: id, position: i + 1, field: r.field, operator: r.operator, value: r.value })))
      .execute();
  }

  private async writeMembers(executor: Executor, id: string, productIds: string[], startAt = 1) {
    for (let i = 0; i < productIds.length; i += 500) {
      await executor
        .insertInto('collection_members')
        .values(productIds.slice(i, i + 500).map((pid, j) => ({ collection_id: id, product_id: pid, position: startAt + i + j })))
        .execute();
    }
  }

  private requireManual(c: CollectionsTable) {
    if (c.status === 'archived') throw invalid('Restore the collection before editing it');
    if (c.membership_mode !== 'manual') throw invalid('Members of a rule collection follow its rules; convert it to manual first');
  }

  async replaceMembers(actor: Actor, id: string, productIds: string[]) {
    const ids = [...new Set(productIds)];
    if (ids.length > MAX_MANUAL_MEMBERS) throw invalid(`At most ${MAX_MANUAL_MEMBERS} members`);
    await this.db.transaction().execute(async (trx) => {
      const c = await this.row(id, trx);
      this.requireManual(c);
      await this.checkProducts(ids, trx);
      const before = await trx.selectFrom('collection_members').select('product_id').where('collection_id', '=', id).execute();
      await trx.deleteFrom('collection_members').where('collection_id', '=', id).execute();
      await this.writeMembers(trx, id, ids);
      await this.touch(trx, c, null);
      const old = new Set(before.map((b) => b.product_id));
      await this.audit.record(
        actor,
        {
          action: 'collection.members_replaced',
          entityType: 'collection',
          entityId: id,
          changes: { added: ids.filter((p) => !old.has(p)), removed: [...old].filter((p) => !ids.includes(p)) },
        },
        trx,
      );
      await this.changed(trx, id);
    });
    return { memberCount: (await this.get(id)).memberCount };
  }

  async addMembers(actor: Actor, id: string, productIds: string[]) {
    await this.db.transaction().execute(async (trx) => {
      const c = await this.row(id, trx);
      this.requireManual(c);
      const existing = await trx.selectFrom('collection_members').select(['product_id', 'position']).where('collection_id', '=', id).execute();
      const have = new Set(existing.map((e) => e.product_id));
      const add = [...new Set(productIds)].filter((p) => !have.has(p));
      if (existing.length + add.length > MAX_MANUAL_MEMBERS) throw invalid(`At most ${MAX_MANUAL_MEMBERS} members`);
      await this.checkProducts(add, trx);
      const last = existing.reduce((m, e) => Math.max(m, e.position), 0);
      await this.writeMembers(trx, id, add, last + 1);
      if (!add.length) return;
      await this.touch(trx, c, null);
      await this.audit.record(actor, { action: 'collection.members_added', entityType: 'collection', entityId: id, changes: { added: add } }, trx);
      await this.changed(trx, id);
    });
    return { memberCount: (await this.get(id)).memberCount };
  }

  async removeMember(actor: Actor, id: string, productId: string) {
    await this.db.transaction().execute(async (trx) => {
      const c = await this.row(id, trx);
      this.requireManual(c);
      const r = await trx.deleteFrom('collection_members').where('collection_id', '=', id).where('product_id', '=', productId).executeTakeFirst();
      if (Number(r.numDeletedRows) === 0) throw notFound('Member');
      await this.touch(trx, c, null);
      await this.audit.record(actor, { action: 'collection.members_removed', entityType: 'collection', entityId: id, changes: { removed: [productId] } }, trx);
      await this.changed(trx, id);
    });
  }

  /** Put the given members first, in this order; the rest keep their relative order. */
  async reorder(actor: Actor, id: string, productIds: string[]) {
    await this.db.transaction().execute(async (trx) => {
      const c = await this.row(id, trx);
      this.requireManual(c);
      const rows = await trx.selectFrom('collection_members').select('product_id').where('collection_id', '=', id).orderBy('position').execute();
      const current = rows.map((r) => r.product_id);
      const unknown = productIds.filter((p) => !current.includes(p));
      if (unknown.length) throw invalid('Not members of the collection', { unknown });
      const first = [...new Set(productIds)];
      const order = [...first, ...current.filter((p) => !first.includes(p))];
      // Two passes keep positions unique-free of collisions (no unique key, but stable).
      for (const [i, pid] of order.entries()) {
        await trx.updateTable('collection_members').set({ position: i + 1 }).where('collection_id', '=', id).where('product_id', '=', pid).execute();
      }
      await this.touch(trx, c, null);
      await this.audit.record(actor, { action: 'collection.members_reordered', entityType: 'collection', entityId: id, changes: { first } }, trx);
      await this.changed(trx, id);
    });
  }

  /**
   * Set the membership: rules (rule mode) or convert to a manual list.
   * rule -> manual materialises the current rule result as the list;
   * manual -> rule drops the list (the audit entry keeps it).
   */
  async setRules(actor: Actor, id: string, body: { membershipMode: MembershipMode; matchMode?: MatchMode; rules?: Rule[]; lockVersion?: number }) {
    await this.db.transaction().execute(async (trx) => {
      const c = await this.row(id, trx);
      if (c.status === 'archived') throw invalid('Restore the collection before editing it');
      if (body.membershipMode === 'rule') {
        const rules = await this.checkRules(body.rules ?? [], trx);
        if (!rules.length) throw invalid('A rule collection needs at least one rule');
        let dropped: string[] = [];
        if (c.membership_mode === 'manual') {
          dropped = (await trx.selectFrom('collection_members').select('product_id').where('collection_id', '=', id).orderBy('position').execute()).map((r) => r.product_id);
          await trx.deleteFrom('collection_members').where('collection_id', '=', id).execute();
        }
        await this.writeRules(trx, id, rules);
        await this.touch(trx, c, body.lockVersion ?? null, {
          membership_mode: 'rule',
          match_mode: body.matchMode ?? (c.match_mode as MatchMode | null) ?? 'all',
          ...(c.sort_mode === 'manual' && { sort_mode: 'alpha_asc' }),
        });
        await this.audit.record(
          actor,
          {
            action: c.membership_mode === 'manual' ? 'collection.converted_to_rule' : 'collection.rules_set',
            entityType: 'collection',
            entityId: id,
            changes: { matchMode: body.matchMode ?? c.match_mode ?? 'all', rules, ...(dropped.length && { droppedMembers: dropped }) },
          },
          trx,
        );
      } else {
        if (body.rules?.length) throw invalid('A manual collection has no rules');
        if (c.membership_mode === 'manual') return;
        const ids = await this.memberIds(c, trx);
        if (ids.length > MAX_MANUAL_MEMBERS) throw invalid(`The rules match ${ids.length} products; a manual list holds at most ${MAX_MANUAL_MEMBERS}`);
        const rules = await this.rules(id, trx);
        await trx.deleteFrom('collection_members').where('collection_id', '=', id).execute();
        await this.writeMembers(trx, id, ids);
        await this.writeRules(trx, id, []);
        await this.touch(trx, c, body.lockVersion ?? null, { membership_mode: 'manual', match_mode: null });
        await this.audit.record(
          actor,
          { action: 'collection.converted_to_manual', entityType: 'collection', entityId: id, changes: { rules, matchMode: c.match_mode, members: ids.length } },
          trx,
        );
      }
      await this.changed(trx, id);
    });
    return this.get(id);
  }

  // ------------------------------------------------------------- channels

  /** Inputs for the sync mode of a collection on a connection. */
  async modeFor(collectionId: string, connectionId: string): Promise<ModeResult & { enrolled: boolean }> {
    const c = await this.row(collectionId);
    const conn = await this.db.selectFrom('channel_connections').selectAll().where('id', '=', connectionId).executeTakeFirstOrThrow();
    const enrolled = !!(await this.db
      .selectFrom('collection_channels')
      .select('collection_id')
      .where('collection_id', '=', collectionId)
      .where('connection_id', '=', connectionId)
      .executeTakeFirst());
    const adapter = this.registry.has(conn.platform) ? this.registry.get(conn.platform) : null;
    const settings = readSyncSettings(conn.sync_settings);
    const { query } = await this.memberQuery(c);
    const counts = await query
      .leftJoin('channel_mappings as pm', (j) =>
        j.onRef('pm.internal_id', '=', 'products.id').on('pm.object_type', '=', 'product').on('pm.connection_id', '=', connectionId),
      )
      .select((eb) => [eb.fn.countAll<number>().as('n'), eb.fn.count<number>('pm.id').as('mapped')])
      .executeTakeFirstOrThrow();
    const result = deriveSyncMode({
      enrolled,
      archived: c.status === 'archived',
      membershipMode: c.membership_mode as MembershipMode,
      rules: await this.rules(collectionId),
      capabilities: adapter?.capabilities.includes('collection.sync') ? (adapter.collections ?? null) : null,
      libraryCurrency: await this.currency(),
      storeCurrency: settings.currency,
      channelLocations: new Set(Object.values(settings.locationMap)).size,
      memberCount: Number(counts.n),
      mappedCount: Number(counts.mapped),
    });
    return { ...result, enrolled };
  }

  /** Recompute and store the sync mode of an enrolled collection (after any input changed). */
  async refreshMode(collectionId: string, connectionId: string): Promise<ModeResult & { enrolled: boolean }> {
    const m = await this.modeFor(collectionId, connectionId);
    if (m.enrolled) {
      await this.db
        .updateTable('collection_channels')
        .set({ sync_mode: m.mode, sync_mode_reason: m.reason, updated_at: new Date() })
        .where('collection_id', '=', collectionId)
        .where('connection_id', '=', connectionId)
        .execute();
    }
    return m;
  }

  /** Per connection (as on the product page: every live connection): sync mode and reason, identity, last sync, conflicts. */
  async channels(id: string) {
    await this.row(id);
    const conns = await this.db.selectFrom('channel_connections').selectAll().where('archived_at', 'is', null).orderBy('name').execute();
    const conflicts = await this.openConflictCounts([id]);
    const out = [];
    for (const conn of conns) {
      const adapter = this.registry.has(conn.platform) ? this.registry.get(conn.platform) : null;
      const m = await this.refreshMode(id, conn.id);
      const enrollment = await this.db
        .selectFrom('collection_channels')
        .selectAll()
        .where('collection_id', '=', id)
        .where('connection_id', '=', conn.id)
        .executeTakeFirst();
      const mapping = await this.db
        .selectFrom('channel_mappings')
        .select(['external_id', 'last_synced_at'])
        .where('connection_id', '=', conn.id)
        .where('object_type', '=', 'collection')
        .where('internal_id', '=', id)
        .executeTakeFirst();
      out.push({
        connectionId: conn.id,
        connectionName: conn.name,
        platform: conn.platform,
        supported: !!adapter?.capabilities.includes('collection.sync'),
        enrolled: m.enrolled,
        origin: enrollment?.origin ?? null,
        syncMode: m.mode,
        syncModeReason: m.reason,
        externalId: mapping?.external_id ?? null,
        lastSyncedAt: enrollment?.last_synced_at ?? null,
        lastError: enrollment?.last_error ?? null,
        openConflicts: conflicts.get(`${id}|${conn.id}`) ?? 0,
      });
    }
    return out;
  }
}
