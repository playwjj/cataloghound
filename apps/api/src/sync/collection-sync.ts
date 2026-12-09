import { Injectable } from '@nestjs/common';
import type { Actor } from '../auth/actor.js';
import { AuditService } from '../audit/audit.service.js';
import { MediaService, MAX_UPLOAD_BYTES } from '../catalog/media.service.js';
import type { ChannelCollection, CollectionClient, RemoteCollection } from '../channels/collections-model.js';
import { SORT_MODES } from '../channels/collections-model.js';
import { ConnectionsService } from '../channels/connections.service.js';
import { MappingsService } from '../channels/mappings.service.js';
import { CollectionsService, MAX_MANUAL_MEMBERS } from '../collections/collections.service.js';
import { normaliseRule, type MatchMode, type Rule } from '../collections/rules.js';
import { conflict, invalid, notFound } from '../common/errors.js';
import { newId } from '../common/ids.js';
import type { CollectionsTable } from '../db/schema.js';
import { ChangeFeed, TOPICS } from '../events/change-feed.js';
import { JobsService } from '../jobs/jobs.service.js';
import { PermanentJobError, type JobHandler } from '../jobs/jobs.types.js';
import { decideField, sameValue } from './product-sync.js';
import { SyncBase, type ProductSyncState, type SyncRun } from './sync-base.js';

export const COLLECTION_JOB = {
  push: 'sync.collections.push',
  discover: 'sync.collections.discover',
  adopt: 'sync.collections.adopt',
  deleteRemote: 'sync.collections.delete_remote',
} as const;

export interface PushCollectionsPayload {
  collectionIds?: string[];
  all?: boolean;
}
export interface AdoptPayload {
  items: Array<{ externalId: string; collectionId?: string | null }>;
}

/** Fields compared three-way (library / channel / last agreed). */
const FIELDS = ['title', 'descriptionHtml', 'sortMode', 'rules'] as const;
type Field = (typeof FIELDS)[number];

/** HTML as plain text, for platforms whose collection description is text (WooCommerce terms). */
export function htmlToText(html: string): string {
  return html
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|li|h[1-6])>/gi, '\n')
    .replace(/<[^>]*>/g, '')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#0?39;/g, "'")
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/** Rules as one comparable value: '' = no rules (members listed), else a canonical string. */
export function rulesValue(r: { matchMode: MatchMode; rules: Rule[] } | null, untranslatable: string[] = []): string {
  if (untranslatable.length) return `untranslatable: ${untranslatable.join('; ')}`;
  if (!r) return '';
  return JSON.stringify({ match: r.matchMode, rules: r.rules.map((x) => [x.field, x.operator, x.value]) });
}

export function parseRulesValue(v: string): { matchMode: MatchMode; rules: Rule[] } | null {
  if (!v) return null;
  const o = JSON.parse(v) as { match: MatchMode; rules: Array<[string, string, string]> };
  return { matchMode: o.match, rules: o.rules.map(([field, operator, value]) => ({ field, operator, value })) };
}

/** Normalise rules a platform reported, so they compare equal to ours. */
function normaliseRemote(remote: RemoteCollection): { rules: { matchMode: MatchMode; rules: Rule[] } | null; untranslatable: string[] } {
  if (!remote.rules) return { rules: null, untranslatable: remote.untranslatable };
  const out: Rule[] = [];
  const bad = [...remote.untranslatable];
  for (const r of remote.rules.rules) {
    const n = normaliseRule(r);
    if (typeof n === 'string') bad.push(n);
    else out.push(n);
  }
  return { rules: { matchMode: remote.rules.matchMode, rules: out }, untranslatable: bad };
}

function message(e: unknown) {
  if (e && typeof e === 'object' && 'getResponse' in e) {
    const body = (e as { getResponse(): any }).getResponse();
    return body?.error?.message ?? String(e);
  }
  return e instanceof Error ? e.message : String(e);
}

export type CollectionOutcome = 'created' | 'updated' | 'unchanged' | 'skipped';

/**
 * Collection sync (v2.0). The library is authoritative, exactly as for
 * products: a change on one side only is applied (channel-only changes are
 * overwritten and logged); a field changed on both sides to different values
 * opens a conflict. Members of materialized collections are diffed against
 * the last agreed member set; rule-synced collections leave membership to the
 * platform and compare only the rules.
 *
 * Only collections enrolled on the connection are touched (created here and
 * pushed, or explicitly taken over); other platform collections are never
 * read or written. Platform products that are not linked to library products
 * are outside the library's view of a collection and are left alone.
 */
@Injectable()
export class CollectionSync {
  constructor(
    private readonly base: SyncBase,
    private readonly collections: CollectionsService,
    private readonly mappings: MappingsService,
    private readonly media: MediaService,
    private readonly audit: AuditService,
    private readonly jobs: JobsService,
    private readonly connections: ConnectionsService,
    private readonly feed: ChangeFeed,
  ) {}

  private get db() {
    return this.base.db;
  }

  handlers(): JobHandler[] {
    return [
      { type: COLLECTION_JOB.push, maxAttempts: 5, run: (ctx) => this.base.run(ctx, (r) => this.push(r)) },
      { type: COLLECTION_JOB.discover, maxAttempts: 2, run: (ctx) => this.base.run(ctx, (r) => this.discover(r)) },
      { type: COLLECTION_JOB.adopt, maxAttempts: 2, run: (ctx) => this.base.run(ctx, (r) => this.adopt(r)) },
      { type: COLLECTION_JOB.deleteRemote, maxAttempts: 3, run: (ctx) => this.base.run(ctx, (r) => this.deleteRemote(r)) },
    ];
  }

  private client(run: SyncRun): CollectionClient {
    if (!run.client.collections) throw new PermanentJobError('This channel does not support collections yet');
    return run.client.collections;
  }

  // ------------------------------------------------------------ enrolment

  private async requireConnection(actor: Actor, connectionId: string) {
    const conn = await this.db.selectFrom('channel_connections').selectAll().where('id', '=', connectionId).executeTakeFirst();
    if (!conn || conn.archived_at || !(await this.connections.canSee(actor, connectionId))) throw notFound('Connection');
    return conn;
  }

  /** Start syncing a library collection to a connection (the platform collection is created on the next push). */
  async enroll(actor: Actor, collectionId: string, connectionId: string) {
    await this.requireConnection(actor, connectionId);
    const c = await this.db.selectFrom('collections').selectAll().where('id', '=', collectionId).executeTakeFirst();
    if (!c) throw notFound('Collection');
    if (c.status === 'archived') throw invalid('Restore the collection first');
    const now = new Date();
    const r = await this.db
      .insertInto('collection_channels')
      .ignore()
      .values({
        collection_id: collectionId,
        connection_id: connectionId,
        origin: 'library',
        sync_mode: 'none',
        sync_mode_reason: 'Waiting for the first push',
        last_synced_at: null,
        last_error: null,
        created_at: now,
        updated_at: now,
      })
      .executeTakeFirst();
    if (Number(r.numInsertedOrUpdatedRows ?? 0) === 0) throw conflict('The collection is already synced to this channel');
    const mode = await this.collections.refreshMode(collectionId, connectionId);
    await this.audit.record(actor, { action: 'collection.channel_enrolled', entityType: 'collection', entityId: collectionId, changes: { connectionId, syncMode: mode.mode } });
    const job = await this.jobs.enqueue(actor, COLLECTION_JOB.push, { collectionIds: [collectionId] }, { connectionId });
    return { syncMode: mode.mode, syncModeReason: mode.reason, jobId: job.id };
  }

  /**
   * Stop syncing (release a takeover): the platform collection stays as it
   * is; identity, baseline and open conflicts are dropped. Optionally archive
   * the library collection as well.
   */
  async release(actor: Actor, collectionId: string, connectionId: string, archiveLocal: boolean) {
    await this.requireConnection(actor, connectionId);
    const r = await this.db.deleteFrom('collection_channels').where('collection_id', '=', collectionId).where('connection_id', '=', connectionId).executeTakeFirst();
    if (Number(r.numDeletedRows) === 0) throw notFound('Collection sync');
    await this.forget(connectionId, collectionId);
    await this.db
      .updateTable('sync_conflicts')
      .set({ status: 'resolved', open_flag: null, resolution: 'released', resolved_by_name: actor.name, resolved_at: new Date(), updated_at: new Date() })
      .where('connection_id', '=', connectionId)
      .where('object_type', '=', 'collection')
      .where('internal_id', '=', collectionId)
      .where('status', '=', 'open')
      .execute();
    await this.audit.record(actor, { action: 'collection.channel_released', entityType: 'collection', entityId: collectionId, changes: { connectionId, archiveLocal } });
    if (archiveLocal) await this.collections.setArchived(actor, collectionId, true);
  }

  async requestDeleteRemote(actor: Actor, collectionId: string, connectionId: string) {
    await this.requireConnection(actor, connectionId);
    const m = await this.mappings.findByInternal(connectionId, 'collection', collectionId);
    if (!m) throw invalid('The collection is not on this channel');
    await this.audit.record(actor, { action: 'collection.channel_delete_requested', entityType: 'collection', entityId: collectionId, changes: { connectionId, externalId: m.externalId } });
    return this.jobs.enqueue(actor, COLLECTION_JOB.deleteRemote, { collectionId }, { connectionId });
  }

  /** Drop identity, field state and member baseline for one collection on one connection. */
  private async forget(connectionId: string, collectionId: string) {
    await this.mappings.unlink(connectionId, 'collection', collectionId);
    await this.db.deleteFrom('collection_member_baseline').where('connection_id', '=', connectionId).where('collection_id', '=', collectionId).execute();
    await this.db
      .deleteFrom('channel_sync_state')
      .where('connection_id', '=', connectionId)
      .where('object_type', '=', 'collection')
      .where('internal_id', '=', collectionId)
      .execute();
  }

  // ----------------------------------------------------------------- push

  private async push(run: SyncRun) {
    const payload = run.ctx.job.payload as PushCollectionsPayload;
    this.client(run);
    let q = this.db.selectFrom('collection_channels').select('collection_id').where('connection_id', '=', run.connection.id);
    if (!payload.all) {
      const ids = [...new Set(payload.collectionIds ?? [])];
      if (!ids.length) return { created: 0, updated: 0, unchanged: 0, skipped: 0, failed: 0 };
      q = q.where('collection_id', 'in', ids);
    }
    const ids = (await q.execute()).map((r) => r.collection_id);
    const counts: Record<CollectionOutcome | 'failed', number> = { created: 0, updated: 0, unchanged: 0, skipped: 0, failed: 0 };
    const errors: Array<{ collectionId: string; message: string }> = [];
    const skippedProducts: Array<{ collectionId: string; productId: string; code: string }> = [];
    await run.ctx.progress(0, ids.length);
    for (const [i, id] of ids.entries()) {
      try {
        counts[await this.pushOne(run, id, skippedProducts)]++;
        await this.db
          .updateTable('collection_channels')
          .set({ last_error: null, updated_at: new Date() })
          .where('collection_id', '=', id)
          .where('connection_id', '=', run.connection.id)
          .execute();
      } catch (e) {
        if (e instanceof PermanentJobError) throw e;
        counts.failed++;
        const msg = message(e);
        if (errors.length < 200) errors.push({ collectionId: id, message: msg });
        await this.db
          .updateTable('collection_channels')
          .set({ last_error: msg.slice(0, 2048), updated_at: new Date() })
          .where('collection_id', '=', id)
          .where('connection_id', '=', run.connection.id)
          .execute();
        await run.ctx.log('error', `Collection ${id}: ${msg}`);
      }
      await run.ctx.progress(i + 1);
    }
    await run.ctx.log(
      counts.failed ? 'warn' : 'info',
      `Collections: created ${counts.created}, updated ${counts.updated}, unchanged ${counts.unchanged}, skipped ${counts.skipped}, failed ${counts.failed}`,
    );
    return { ...counts, errors, skippedProducts: skippedProducts.slice(0, 500) };
  }

  /** Members of the collection with their platform ids; unlinked products are reported and left out. */
  private async desiredMembers(run: SyncRun, c: CollectionsTable) {
    const ids = await this.collections.memberIds(c);
    const ext = await this.productExternalIds(run.connection.id, ids);
    const mapped: Array<{ id: string; ext: string }> = [];
    const unmapped: string[] = [];
    for (const id of ids) {
      const e = ext.get(id);
      if (e) mapped.push({ id, ext: e });
      else unmapped.push(id);
    }
    return { mapped, unmapped };
  }

  private async productExternalIds(connectionId: string, productIds: string[]) {
    const out = new Map<string, string>();
    for (let i = 0; i < productIds.length; i += 1000) {
      const rows = await this.db
        .selectFrom('channel_mappings')
        .select(['internal_id', 'external_id'])
        .where('connection_id', '=', connectionId)
        .where('object_type', '=', 'product')
        .where('internal_id', 'in', productIds.slice(i, i + 1000))
        .execute();
      for (const r of rows) out.set(r.internal_id, r.external_id);
    }
    return out;
  }

  private async productInternalIds(connectionId: string, externalIds: string[]) {
    const out = new Map<string, string>();
    for (let i = 0; i < externalIds.length; i += 1000) {
      const rows = await this.db
        .selectFrom('channel_mappings')
        .select(['internal_id', 'external_id'])
        .where('connection_id', '=', connectionId)
        .where('object_type', '=', 'product')
        .where('external_id', 'in', externalIds.slice(i, i + 1000))
        .execute();
      for (const r of rows) out.set(r.external_id, r.internal_id);
    }
    return out;
  }

  private async baseline(connectionId: string, collectionId: string) {
    const rows = await this.db
      .selectFrom('collection_member_baseline')
      .select('product_id')
      .where('connection_id', '=', connectionId)
      .where('collection_id', '=', collectionId)
      .execute();
    return new Set(rows.map((r) => r.product_id));
  }

  private async saveBaseline(connectionId: string, collectionId: string, productIds: string[]) {
    await this.db.transaction().execute(async (trx) => {
      await trx.deleteFrom('collection_member_baseline').where('connection_id', '=', connectionId).where('collection_id', '=', collectionId).execute();
      for (let i = 0; i < productIds.length; i += 1000) {
        const chunk = productIds.slice(i, i + 1000);
        if (chunk.length) {
          await trx
            .insertInto('collection_member_baseline')
            .values(chunk.map((p) => ({ connection_id: connectionId, collection_id: collectionId, product_id: p })))
            .execute();
        }
      }
    });
  }

  /** Image to send: undefined = leave the platform alone. */
  private async desiredImage(run: SyncRun, c: CollectionsTable, state: ProductSyncState) {
    if (!c.image_media_id) return { image: state.mediaHash ? null : undefined, hash: null };
    if (state.mediaHash === c.image_media_id) return { image: undefined, hash: c.image_media_id };
    const asset = await this.db.selectFrom('media_assets').select(['filename', 'alt']).where('id', '=', c.image_media_id).executeTakeFirst();
    const url = asset ? this.media.signedUrl(c.image_media_id, asset.filename) : null;
    if (!url) {
      await run.ctx.log('warn', `${c.code}: image not pushed (set PUBLIC_URL so the channel can download it)`);
      return { image: undefined, hash: state.mediaHash ?? null };
    }
    return { image: { url, alt: asset?.alt ?? null }, hash: c.image_media_id };
  }

  async pushOne(run: SyncRun, collectionId: string, skipped: Array<{ collectionId: string; productId: string; code: string }> = []): Promise<CollectionOutcome> {
    const client = this.client(run);
    const conn = run.connection.id;
    const c = await this.db.selectFrom('collections').selectAll().where('id', '=', collectionId).executeTakeFirst();
    if (!c) return 'skipped';
    const mode = await this.collections.refreshMode(collectionId, conn);
    if (mode.mode === 'none') {
      await run.ctx.log('info', `${c.code}: not synced (${mode.reason})`);
      return 'skipped';
    }
    const rules = mode.mode === 'rules' ? { matchMode: (c.match_mode as MatchMode) ?? 'all', rules: await this.collections.rules(collectionId) } : null;
    let state: ProductSyncState = (await this.base.getState(conn, 'collection', collectionId)) ?? { fields: {}, pins: {} };
    const img = await this.desiredImage(run, c, state);
    const desired: ChannelCollection = {
      title: c.title,
      // Compared and sent in the form the platform keeps, so a text-only platform never shows false drift.
      descriptionHtml: client.capabilities.descriptionFormat === 'text' ? htmlToText(c.description ?? '') : (c.description ?? ''),
      sortMode: c.sort_mode as ChannelCollection['sortMode'],
      rules,
      image: img.image,
    };
    const members = rules ? null : await this.desiredMembers(run, c);
    if (members?.unmapped.length) {
      const codes = await this.db.selectFrom('products').select(['id', 'code']).where('id', 'in', members.unmapped.slice(0, 200)).execute();
      for (const p of codes) if (skipped.length < 500) skipped.push({ collectionId, productId: p.id, code: p.code });
      await run.ctx.log('warn', `${c.code}: ${members.unmapped.length} member products are not on this channel and were skipped (${codes.slice(0, 10).map((p) => p.code).join(', ')}${members.unmapped.length > 10 ? ', ...' : ''})`);
    }

    let mapping = await this.mappings.findByInternal(conn, 'collection', collectionId);
    let remote: RemoteCollection | null = null;
    if (mapping) {
      remote = await client.fetchCollection(mapping.externalId);
      if (!remote) {
        await run.ctx.log('warn', `${c.code}: the channel collection ${mapping.externalId} no longer exists; creating it again`);
        await this.forget(conn, collectionId);
        mapping = null;
        state = { fields: {}, pins: {} };
        if (c.image_media_id) Object.assign(desired, { image: (await this.desiredImage(run, c, state)).image });
      }
    }

    const fieldValues = (d: ChannelCollection): Record<Field, string> => ({
      title: d.title,
      descriptionHtml: d.descriptionHtml,
      sortMode: d.sortMode,
      rules: rulesValue(d.rules ?? null),
    });

    if (!remote) {
      const { externalId } = await client.createCollection(desired, members?.mapped.map((m) => m.ext) ?? []);
      await this.mappings.link(conn, 'collection', collectionId, externalId, { synced: true });
      await this.saveBaseline(conn, collectionId, members?.mapped.map((m) => m.id) ?? []);
      await this.base.saveState(conn, 'collection', collectionId, { fields: fieldValues(desired), pins: {}, mediaHash: img.hash }, { pushed: true });
      await this.markSynced(conn, collectionId);
      await run.ctx.log('info', `${c.code}: created on the channel (${mode.mode === 'rules' ? 'rules' : `${members?.mapped.length ?? 0} members`})`);
      return 'created';
    }

    // ---- fields, three-way
    const norm = normaliseRemote(remote);
    const remoteValues: Record<Field, string> = {
      title: remote.title,
      descriptionHtml: remote.descriptionHtml,
      sortMode: remote.sortMode,
      rules: remote.ruleBased ? rulesValue(norm.rules, norm.untranslatable) : '',
    };
    const want = fieldValues(desired);
    const send: Record<Field, string> = { ...want };
    const nextFields: Record<string, unknown> = {};
    const pins = { ...state.pins };
    const converged: string[] = [];
    let changed = false;
    for (const f of FIELDS) {
      if (f === 'sortMode' && !client.capabilities.sortOrder) {
        send.sortMode = want.sortMode;
        continue;
      }
      const pin = pins[f];
      if (pin && !sameValue(f, pin.library, want[f])) delete pins[f];
      let d = decideField(f, want[f], remoteValues[f], state.fields[f], f in state.fields, pins[f]);
      // A remote value the library cannot represent is never silently replaced.
      const unsupported = (f === 'sortMode' && remoteValues.sortMode.startsWith('unsupported:')) || (f === 'rules' && remoteValues.rules.startsWith('untranslatable:'));
      if (unsupported && !pins[f] && !sameValue(f, remoteValues[f], state.fields[f])) {
        d = { send: remoteValues[f], base: state.fields[f] ?? want[f], conflict: { base: state.fields[f] ?? null, library: want[f], channel: remoteValues[f] } };
      }
      send[f] = String(d.send ?? '');
      nextFields[f] = d.base;
      if (d.conflict) await this.openConflict(run, collectionId, f, d.conflict);
      else converged.push(f);
      if (d.overwroteChannel) await run.ctx.log('warn', `${c.code}: channel change to ${f} overwritten (library is authoritative)`);
      if (!sameValue(f, send[f], remoteValues[f])) changed = true;
    }
    await this.closeConverged(run, collectionId, converged);

    if (changed || desired.image !== undefined) {
      const out: ChannelCollection = {
        title: send.title,
        descriptionHtml: send.descriptionHtml,
        sortMode: send.sortMode as ChannelCollection['sortMode'],
        // undefined leaves the remote membership source alone: unchanged rules, or a
        // rule set we cannot translate (its conflict is open).
        rules:
          send.rules.startsWith('untranslatable:') || sameValue('rules', send.rules, remoteValues.rules) ? undefined : parseRulesValue(send.rules),
        image: desired.image,
      };
      await client.updateCollection(remote.externalId, out);
    }

    // ---- members (materialized only)
    let memberChanges = 0;
    const effectiveRules = send.rules;
    if (members && effectiveRules === '') {
      const remoteExt = await client.listMembers(remote.externalId);
      const internalOf = await this.productInternalIds(conn, remoteExt);
      // Platform products not linked to library products are outside our view: never touched.
      const R = new Set(remoteExt.filter((e) => internalOf.has(e)).map((e) => internalOf.get(e)!));
      const B = await this.baseline(conn, collectionId);
      const L = new Set(members.mapped.map((m) => m.id));
      const extOf = new Map(members.mapped.map((m) => [m.id, m.ext]));
      for (const [e, i] of internalOf) extOf.set(i, e);
      const add = [...L].filter((p) => !R.has(p));
      const remove = [...R].filter((p) => !L.has(p));
      const driftAdded = remove.filter((p) => !B.has(p));
      const driftRemoved = add.filter((p) => B.has(p));
      if (driftAdded.length || driftRemoved.length) {
        await run.ctx.log(
          'warn',
          `${c.code}: channel member changes overwritten (library is authoritative): ${driftAdded.length} added there, ${driftRemoved.length} removed there`,
        );
      }
      for (let i = 0; i < add.length; i += 250) await client.addMembers(remote.externalId, add.slice(i, i + 250).map((p) => extOf.get(p)!));
      for (let i = 0; i < remove.length; i += 250) await client.removeMembers(remote.externalId, remove.slice(i, i + 250).map((p) => extOf.get(p)!));
      memberChanges = add.length + remove.length;
      if (c.sort_mode === 'manual' && client.capabilities.memberOrder && client.reorderMembers) {
        const remoteOrder = remoteExt.filter((e) => internalOf.has(e) && L.has(internalOf.get(e)!));
        const wanted = members.mapped.map((m) => m.ext);
        const after = [...remoteOrder, ...wanted.filter((e) => !remoteOrder.includes(e))];
        if (memberChanges || after.join('|') !== wanted.join('|')) {
          if (after.join('|') !== wanted.join('|')) await client.reorderMembers(remote.externalId, wanted);
        }
      }
      await this.saveBaseline(conn, collectionId, [...L]);
    } else if (!members) {
      await this.saveBaseline(conn, collectionId, []);
    }

    await this.base.saveState(conn, 'collection', collectionId, { fields: nextFields, pins, mediaHash: img.hash }, { pushed: changed || memberChanges > 0 });
    await this.mappings.link(conn, 'collection', collectionId, remote.externalId, { synced: true });
    await this.markSynced(conn, collectionId);
    if (memberChanges) await run.ctx.log('info', `${c.code}: ${memberChanges} member changes sent`);
    return changed || memberChanges || desired.image !== undefined ? 'updated' : 'unchanged';
  }

  private async markSynced(connectionId: string, collectionId: string) {
    await this.db
      .updateTable('collection_channels')
      .set({ last_synced_at: new Date(), updated_at: new Date() })
      .where('collection_id', '=', collectionId)
      .where('connection_id', '=', connectionId)
      .execute();
  }

  private async openConflict(run: SyncRun, collectionId: string, field: string, c: { base: unknown; library: unknown; channel: unknown }) {
    const now = new Date();
    const values = {
      base_value: JSON.stringify(c.base ?? null),
      library_value: JSON.stringify(c.library ?? null),
      channel_value: JSON.stringify(c.channel ?? null),
      updated_at: now,
    };
    await this.db
      .insertInto('sync_conflicts')
      .values({
        id: newId(),
        connection_id: run.connection.id,
        object_type: 'collection',
        internal_id: collectionId,
        product_id: null,
        field,
        status: 'open',
        open_flag: 1,
        resolution: null,
        resolved_by_name: null,
        resolved_at: null,
        created_at: now,
        ...values,
      })
      .onDuplicateKeyUpdate(values)
      .execute();
  }

  private async closeConverged(run: SyncRun, collectionId: string, fields: string[]) {
    if (!fields.length) return;
    await this.db
      .updateTable('sync_conflicts')
      .set({ status: 'resolved', open_flag: null, resolution: 'converged', resolved_at: new Date(), updated_at: new Date() })
      .where('connection_id', '=', run.connection.id)
      .where('object_type', '=', 'collection')
      .where('internal_id', '=', collectionId)
      .where('field', 'in', fields)
      .where('status', '=', 'open')
      .execute();
  }

  // -------------------------------------------------------- discover/adopt

  /** List the platform's collections and which of them are already taken over (read-only). */
  private async discover(run: SyncRun) {
    const client = this.client(run);
    const out: Array<Record<string, unknown>> = [];
    let cursor: string | null = null;
    let pages = 0;
    do {
      const page = await client.listCollections(cursor);
      for (const r of page.collections) {
        const m = await this.mappings.findByExternal(run.connection.id, 'collection', r.externalId);
        const local = m ? await this.db.selectFrom('collections').select(['id', 'code', 'title']).where('id', '=', m.internalId).executeTakeFirst() : null;
        const norm = normaliseRemote(r);
        out.push({
          externalId: r.externalId,
          title: r.title,
          handle: r.handle,
          ruleBased: r.ruleBased,
          rulesTranslatable: r.ruleBased ? norm.untranslatable.length === 0 && !!norm.rules?.rules.length : null,
          untranslatable: norm.untranslatable,
          productsCount: r.productsCount,
          takenOverBy: local ?? null,
        });
      }
      cursor = page.next;
      await run.ctx.progress(out.length);
    } while (cursor && ++pages < 100);
    await run.ctx.log('info', `Found ${out.length} channel collections, ${out.filter((o) => o.takenOverBy).length} taken over`);
    return { collections: out };
  }

  private async uniqueCode(handle: string | null, title: string) {
    const base = (handle || title)
      .toLowerCase()
      .replace(/[^a-z0-9_.-]+/g, '-')
      .replace(/^[^a-z0-9]+/, '')
      .slice(0, 56) || 'collection';
    for (let i = 0; ; i++) {
      const code = i ? `${base}-${i + 1}` : base;
      const taken = await this.db.selectFrom('collections').select('id').where('code', '=', code).executeTakeFirst();
      if (!taken) return code;
    }
  }

  /** Download the platform image into the media library (best effort). */
  private async importImage(run: SyncRun, actor: Actor, remote: RemoteCollection): Promise<string | null> {
    if (!remote.imageUrl) return null;
    try {
      const res = await fetch(remote.imageUrl, { signal: AbortSignal.timeout(20_000) });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const mime = (res.headers.get('content-type') ?? '').split(';')[0]!.trim().toLowerCase();
      const buffer = Buffer.from(await res.arrayBuffer());
      if (buffer.length > MAX_UPLOAD_BYTES) throw new Error('image is too large');
      const filename = remote.imageUrl.split('?')[0]!.split('/').pop() || 'collection-image';
      const asset = await this.media.upload(actor, { originalname: filename, mimetype: mime, size: buffer.length, buffer });
      return asset.id;
    } catch (e) {
      await run.ctx.log('warn', `${remote.title}: image not imported: ${message(e)}`);
      return null;
    }
  }

  /**
   * Take platform collections over: per collection, claim a library
   * collection (or create one), make the library content equal to the
   * platform's, and record the platform state as the agreed baseline - so
   * taking over never opens conflicts and the first push changes nothing.
   * Rule collections whose conditions have no library equivalent are taken
   * over as manual lists of their current members.
   */
  private async adopt(run: SyncRun) {
    const client = this.client(run);
    const payload = run.ctx.job.payload as AdoptPayload;
    const conn = run.connection.id;
    const actor: Actor = { ...run.ctx.actor, name: `${run.ctx.actor.name} (take over from ${run.connection.name})` };
    const report: Array<Record<string, unknown>> = [];
    await run.ctx.progress(0, payload.items.length);
    for (const [i, item] of payload.items.entries()) {
      const entry: Record<string, unknown> = { externalId: item.externalId };
      report.push(entry);
      try {
        const existing = await this.mappings.findByExternal(conn, 'collection', item.externalId);
        if (existing) {
          Object.assign(entry, { outcome: 'already', collectionId: existing.internalId });
          continue;
        }
        const remote = await client.fetchCollection(item.externalId);
        if (!remote) {
          Object.assign(entry, { outcome: 'missing' });
          continue;
        }
        const memberExt = await client.listMembers(remote.externalId);
        const internalOf = await this.productInternalIds(conn, memberExt);
        const memberIds = memberExt.filter((e) => internalOf.has(e)).map((e) => internalOf.get(e)!);
        const unmapped = memberExt.filter((e) => !internalOf.has(e));
        const norm = normaliseRemote(remote);
        const asRules = remote.ruleBased && !norm.untranslatable.length && !!norm.rules?.rules.length;
        if (!asRules && memberIds.length > MAX_MANUAL_MEMBERS) throw new Error(`More than ${MAX_MANUAL_MEMBERS} members`);
        // Rule collections have no library-held order, so a platform MANUAL order is kept as is.
        const sortSupported = (SORT_MODES as readonly string[]).includes(remote.sortMode) && !(asRules && remote.sortMode === 'manual');
        const localSort = sortSupported ? remote.sortMode : asRules ? 'alpha_asc' : 'manual';

        let collectionId = item.collectionId ?? null;
        if (collectionId) {
          const c = await this.db.selectFrom('collections').selectAll().where('id', '=', collectionId).executeTakeFirst();
          if (!c || c.status === 'archived') throw new Error('The library collection to claim was not found or is archived');
          const mappedHere = await this.mappings.findByInternal(conn, 'collection', collectionId);
          if (mappedHere) throw new Error('The library collection is already synced with another collection on this channel');
        } else {
          const created = await this.collections.create(actor, {
            code: await this.uniqueCode(remote.handle, remote.title),
            title: remote.title,
            membershipMode: 'manual',
          });
          collectionId = created.id;
        }
        // Library content := platform content.
        const imageId = await this.importImage(run, actor, remote);
        const cur = await this.collections.get(collectionId);
        if (asRules) {
          await this.collections.setRules(actor, collectionId, { membershipMode: 'rule', matchMode: norm.rules!.matchMode, rules: norm.rules!.rules });
        } else {
          if (cur.membershipMode === 'rule') await this.collections.setRules(actor, collectionId, { membershipMode: 'manual' });
          await this.collections.replaceMembers(actor, collectionId, memberIds);
        }
        const fresh = await this.collections.get(collectionId);
        await this.collections.update(actor, collectionId, fresh.lockVersion, {
          title: remote.title,
          description: remote.descriptionHtml || null,
          sortMode: localSort as never,
          ...(imageId && { imageMediaId: imageId }),
        });

        const now = new Date();
        await this.db
          .insertInto('collection_channels')
          .values({
            collection_id: collectionId,
            connection_id: conn,
            origin: 'channel',
            sync_mode: 'none',
            sync_mode_reason: null,
            last_synced_at: now,
            last_error: null,
            created_at: now,
            updated_at: now,
          })
          .onDuplicateKeyUpdate({ origin: 'channel', last_synced_at: now, updated_at: now })
          .execute();
        await this.mappings.link(conn, 'collection', collectionId, remote.externalId, { synced: true });
        await this.saveBaseline(conn, collectionId, asRules ? [] : memberIds);
        const fields: Record<string, unknown> = {
          title: remote.title,
          descriptionHtml: remote.descriptionHtml,
          sortMode: remote.sortMode,
          rules: asRules ? rulesValue(norm.rules) : remote.ruleBased ? rulesValue(norm.rules, norm.untranslatable) : '',
        };
        const pins: ProductSyncState['pins'] = {};
        // Values the library cannot hold stay as the platform has them until the library value changes.
        if (!sortSupported) pins.sortMode = { library: localSort, channel: remote.sortMode };
        await this.base.saveState(conn, 'collection', collectionId, { fields, pins, mediaHash: imageId });
        const mode = await this.collections.refreshMode(collectionId, conn);
        await this.audit.record(actor, {
          action: 'collection.taken_over',
          entityType: 'collection',
          entityId: collectionId,
          changes: { connectionId: conn, externalId: remote.externalId, asRules, unmappedMembers: unmapped.length },
        });
        Object.assign(entry, {
          outcome: item.collectionId ? 'claimed' : 'created',
          collectionId,
          membershipMode: asRules ? 'rule' : 'manual',
          syncMode: mode.mode,
          convertedToManual: remote.ruleBased && !asRules ? norm.untranslatable : undefined,
          unmappedProducts: unmapped.slice(0, 200),
          unmappedCount: unmapped.length,
        });
        if (remote.ruleBased && !asRules) {
          await run.ctx.log('warn', `${remote.title}: rule collection taken over as a manual list (${norm.untranslatable.join('; ') || 'no rules'})`);
        }
        if (unmapped.length) {
          await run.ctx.log('warn', `${remote.title}: ${unmapped.length} member products are not linked to library products (import or link them, then take over again to complete the members)`);
        }
      } catch (e) {
        Object.assign(entry, { outcome: 'failed', message: message(e) });
        await run.ctx.log('error', `${item.externalId}: ${message(e)}`);
      }
      await run.ctx.progress(i + 1);
    }
    return { items: report };
  }

  private async deleteRemote(run: SyncRun) {
    const client = this.client(run);
    const { collectionId } = run.ctx.job.payload as { collectionId: string };
    const m = await this.mappings.findByInternal(run.connection.id, 'collection', collectionId);
    if (!m) return { deleted: false };
    await client.deleteCollection(m.externalId);
    await this.forget(run.connection.id, collectionId);
    await this.db.deleteFrom('collection_channels').where('collection_id', '=', collectionId).where('connection_id', '=', run.connection.id).execute();
    await this.audit.record(run.ctx.actor, {
      action: 'collection.channel_deleted',
      entityType: 'collection',
      entityId: collectionId,
      changes: { connectionId: run.connection.id, externalId: m.externalId },
    });
    await run.ctx.log('info', `Deleted channel collection ${m.externalId}`);
    return { deleted: true, externalId: m.externalId };
  }

  /** Emit a feed event telling the dispatcher that products got linked on a connection. */
  async productsLinked(connectionId: string) {
    await this.feed.emit(this.db, TOPICS.channelProductsLinked, 'connection', [connectionId]);
  }
}

