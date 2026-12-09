import { Inject, Injectable } from '@nestjs/common';
import type { Actor } from '../auth/actor.js';
import { AuditService } from '../audit/audit.service.js';
import { ProductsService } from '../catalog/products.service.js';
import { ConnectionsService } from '../channels/connections.service.js';
import { MappingsService } from '../channels/mappings.service.js';
import { DATABASE, type Database } from '../db/database.js';
import type { SyncConflictsTable } from '../db/schema.js';
import { invalid, notFound } from '../common/errors.js';
import { parseJson } from '../common/json.js';
import type { Page } from '../common/pagination.js';
import { JobsService } from '../jobs/jobs.service.js';
import { PricesService } from '../pricing/prices.service.js';
import { SyncBase } from './sync-base.js';
import { SYNC_JOB } from './sync-jobs.js';
import { CollectionsService } from '../collections/collections.service.js';
import { COLLECTION_JOB, parseRulesValue } from './collection-sync.js';

export const RESOLUTIONS = ['library', 'channel'] as const;
export type Resolution = (typeof RESOLUTIONS)[number];

const PRODUCT_FIELD_TO_DRAFT: Record<string, 'name' | 'description' | 'brand'> = {
  title: 'name',
  descriptionHtml: 'description',
  vendor: 'brand',
};

function view(c: SyncConflictsTable & Record<string, any>) {
  return {
    id: c.id,
    connection: { id: c.connection_id, name: c.connection_name, platform: c.platform },
    objectType: c.object_type,
    internalId: c.internal_id,
    product: c.product_id ? { id: c.product_id, code: c.product_code, name: c.product_name } : null,
    collection: c.object_type === 'collection' && c.collection_code ? { id: c.internal_id, code: c.collection_code, title: c.collection_title } : null,
    sku: c.sku ?? null,
    field: c.field,
    baseValue: parseJson(c.base_value, null),
    libraryValue: parseJson(c.library_value, null),
    channelValue: parseJson(c.channel_value, null),
    status: c.status,
    resolution: c.resolution,
    resolvedBy: c.resolved_by_name,
    resolvedAt: c.resolved_at,
    createdAt: c.created_at,
    updatedAt: c.updated_at,
  };
}

/**
 * Conflicts: the same field changed both in the library and on a channel.
 * Nothing is overwritten until a sync operator decides which side wins.
 */
@Injectable()
export class ConflictsService {
  constructor(
    @Inject(DATABASE) private readonly db: Database,
    private readonly base: SyncBase,
    private readonly audit: AuditService,
    private readonly jobs: JobsService,
    private readonly products: ProductsService,
    private readonly prices: PricesService,
    private readonly mappings: MappingsService,
    private readonly connections: ConnectionsService,
    private readonly collections: CollectionsService,
  ) {}

  private query() {
    return this.db
      .selectFrom('sync_conflicts as c')
      .innerJoin('channel_connections as cc', 'cc.id', 'c.connection_id')
      .leftJoin('products as p', 'p.id', 'c.product_id')
      .leftJoin('variants as v', (j) => j.onRef('v.id', '=', 'c.internal_id').on('c.object_type', '=', 'variant'))
      .leftJoin('collections as col', (j) => j.onRef('col.id', '=', 'c.internal_id').on('c.object_type', '=', 'collection'))
      .selectAll('c')
      .select([
        'cc.name as connection_name',
        'cc.platform',
        'p.code as product_code',
        'p.name as product_name',
        'v.sku',
        'col.code as collection_code',
        'col.title as collection_title',
      ]);
  }

  async list(
    actor: Actor,
    q: { page: number; pageSize: number; status?: string; connectionId?: string; productId?: string },
  ): Promise<Page<ReturnType<typeof view>>> {
    let query = this.query();
    if (q.status) query = query.where('c.status', '=', q.status);
    if (q.connectionId) query = query.where('c.connection_id', '=', q.connectionId);
    if (q.productId) query = query.where('c.product_id', '=', q.productId);
    const rows = await query.orderBy('c.created_at', 'desc').execute();
    const visible = [];
    for (const r of rows) if (await this.connections.canSee(actor, r.connection_id)) visible.push(r);
    const start = (q.page - 1) * q.pageSize;
    return { data: visible.slice(start, start + q.pageSize).map(view), page: q.page, pageSize: q.pageSize, total: visible.length };
  }

  async openCount(actor: Actor) {
    return (await this.list(actor, { page: 1, pageSize: 1, status: 'open' })).total;
  }

  async resolve(actor: Actor, id: string, resolution: Resolution) {
    const c = await this.query().where('c.id', '=', id).executeTakeFirst();
    if (!c || !(await this.connections.canSee(actor, c.connection_id))) throw notFound('Conflict');
    if (c.status !== 'open') throw invalid('The conflict is already resolved');
    if (c.object_type === 'collection') {
      await this.resolveCollection(actor, c, resolution);
      return view((await this.query().where('c.id', '=', id).executeTakeFirst())!);
    }
    if (!c.product_id) throw invalid('Conflict without a product');
    const key = c.object_type === 'variant' ? `variant:${c.internal_id}:${c.field}` : c.field;
    const channel = parseJson<unknown>(c.channel_value, null);
    const library = parseJson<unknown>(c.library_value, null);
    const state = (await this.base.getState(c.connection_id, 'product', c.product_id)) ?? { fields: {}, pins: {} };

    if (resolution === 'library') {
      // Treat the channel value as the agreed base: the next push sends ours.
      state.fields[key] = channel;
    } else {
      state.fields[key] = channel;
      state.pins[key] = { library, channel };
      await this.applyChannelValue(actor, c, channel);
    }
    await this.base.saveState(c.connection_id, 'product', c.product_id, state);
    await this.db
      .updateTable('sync_conflicts')
      .set({
        status: 'resolved',
        open_flag: null,
        resolution,
        resolved_by_name: actor.name,
        resolved_at: new Date(),
        updated_at: new Date(),
      })
      .where('id', '=', id)
      .execute();
    await this.audit.record(actor, {
      action: 'sync.conflict_resolved',
      entityType: c.object_type,
      entityId: c.internal_id,
      changes: { connectionId: c.connection_id, field: c.field, resolution, library, channel },
    });
    if (resolution === 'library') {
      await this.jobs.enqueue(actor, SYNC_JOB.pushProducts, { productIds: [c.product_id] }, { connectionId: c.connection_id });
    }
    return view((await this.query().where('c.id', '=', id).executeTakeFirst())!);
  }

  /**
   * Collection field conflicts (title, descriptionHtml, sortMode, rules).
   * "library": the next push sends ours. "channel": the channel value is
   * written into the collection (rules from the channel replace ours; a
   * channel that now lists members by hand turns the collection manual).
   */
  private async resolveCollection(actor: Actor, c: SyncConflictsTable, resolution: Resolution) {
    const channel = parseJson<unknown>(c.channel_value, null);
    const library = parseJson<unknown>(c.library_value, null);
    const state = (await this.base.getState(c.connection_id, 'collection', c.internal_id)) ?? { fields: {}, pins: {} };
    if (resolution === 'channel') {
      const v = String(channel ?? '');
      if (c.field === 'sortMode' && v.startsWith('unsupported:')) {
        throw invalid(`The channel sort order ${v.slice('unsupported:'.length)} has no library equivalent; resolve with the library value`);
      }
      if (c.field === 'rules' && v.startsWith('untranslatable:')) {
        throw invalid('The channel rules use conditions the library cannot hold; resolve with the library value');
      }
      const cur = await this.collections.get(c.internal_id);
      if (c.field === 'title') await this.collections.update(actor, c.internal_id, cur.lockVersion, { title: v });
      else if (c.field === 'descriptionHtml') await this.collections.update(actor, c.internal_id, cur.lockVersion, { description: v || null });
      else if (c.field === 'sortMode') await this.collections.update(actor, c.internal_id, cur.lockVersion, { sortMode: v as never });
      else if (c.field === 'rules') {
        const rules = parseRulesValue(v);
        if (rules) await this.collections.setRules(actor, c.internal_id, { membershipMode: 'rule', matchMode: rules.matchMode, rules: rules.rules });
        else await this.collections.setRules(actor, c.internal_id, { membershipMode: 'manual' });
      }
      state.pins[c.field] = { library, channel };
    }
    state.fields[c.field] = channel;
    await this.base.saveState(c.connection_id, 'collection', c.internal_id, state);
    await this.db
      .updateTable('sync_conflicts')
      .set({ status: 'resolved', open_flag: null, resolution, resolved_by_name: actor.name, resolved_at: new Date(), updated_at: new Date() })
      .where('id', '=', c.id)
      .execute();
    await this.audit.record(actor, {
      action: 'sync.conflict_resolved',
      entityType: 'collection',
      entityId: c.internal_id,
      changes: { connectionId: c.connection_id, field: c.field, resolution, library, channel },
    });
    if (resolution === 'library') {
      await this.jobs.enqueue(actor, COLLECTION_JOB.push, { collectionIds: [c.internal_id] }, { connectionId: c.connection_id });
    }
  }

  /** "Channel wins": write the channel value into the library (drafts for product data, live for prices). */
  private async applyChannelValue(actor: Actor, c: SyncConflictsTable, value: unknown) {
    if (c.object_type === 'product') {
      const draftField = PRODUCT_FIELD_TO_DRAFT[c.field];
      if (draftField) {
        await this.products.update(actor, c.internal_id, null, { [draftField]: value === '' ? null : value } as never);
      } else if (c.field === 'productType') {
        const ext = await this.mappings.getExtension(c.connection_id, 'product', c.internal_id);
        await this.mappings.setExtension(c.connection_id, 'product', c.internal_id, { ...ext, productType: value });
      }
      return;
    }
    if (c.field === 'barcode') {
      await this.products.updateVariant(actor, c.internal_id, { barcode: (value as string) || null });
      return;
    }
    if (c.field === 'price' || c.field === 'compareAtPrice') {
      const conn = await this.base.connection(c.connection_id);
      const currency = (parseJson<{ currency?: string }>(conn.sync_settings, {}).currency) ?? null;
      if (!currency) throw invalid('The connection has no currency set');
      const current = await this.prices.getForVariant(c.internal_id);
      const list = current.map((p) => ({ currency: p.currency, amount: p.amount, compareAtAmount: p.compareAtAmount }));
      let entry = list.find((p) => p.currency === currency);
      if (!entry) {
        if (c.field !== 'price') throw invalid(`No ${currency} price to attach a compare-at price to`);
        entry = { currency, amount: String(value), compareAtAmount: null };
        list.push(entry);
      }
      if (c.field === 'price') entry.amount = String(value);
      else entry.compareAtAmount = value === null || value === '' ? null : String(value);
      await this.prices.setForVariant(actor, c.internal_id, list);
    }
  }
}
