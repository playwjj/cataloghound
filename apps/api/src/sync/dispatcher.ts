import { Inject, Injectable, Logger, OnApplicationShutdown } from '@nestjs/common';
import { SYSTEM_ACTOR } from '../auth/actor.js';
import { AdapterRegistry } from '../channels/adapters.js';
import { readSyncSettings } from '../channels/sync-settings.js';
import { DATABASE, type Database } from '../db/database.js';
import { ChangeFeed, TOPICS } from '../events/change-feed.js';
import { JobsService } from '../jobs/jobs.service.js';
import { parseJson } from '../common/json.js';
import { SYNC_JOB } from './sync-jobs.js';
import { COLLECTION_JOB } from './collection-sync.js';
import { ReadinessService } from '../quality/readiness.service.js';
import { NotificationsService } from '../notifications/notifications.service.js';

const TICK_MS = 5000;
const FEED_RETENTION_DAYS = 30;

/**
 * Turns library changes into sync jobs. Runs next to the job worker:
 * - reads the change feed per connection (cursor moved with a compare-and-set,
 *   so several worker processes never enqueue the same changes twice);
 * - schedules order pulls.
 * Pending jobs of the same kind are merged instead of piling up.
 */
@Injectable()
export class SyncDispatcher implements OnApplicationShutdown {
  private readonly logger = new Logger('SyncDispatcher');
  private timer: ReturnType<typeof setInterval> | null = null;
  private busy = false;
  private lastCleanup = 0;
  private readonly actor = { ...SYSTEM_ACTOR, name: 'sync scheduler' };

  constructor(
    @Inject(DATABASE) private readonly db: Database,
    private readonly feed: ChangeFeed,
    private readonly jobs: JobsService,
    private readonly registry: AdapterRegistry,
    private readonly readiness: ReadinessService,
    private readonly notifications: NotificationsService,
  ) {}

  start() {
    if (this.timer) return;
    this.timer = setInterval(() => void this.tick(), TICK_MS);
  }

  onApplicationShutdown() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /** One pass; exported for tests. */
  async tick() {
    if (this.busy) return;
    this.busy = true;
    try {
      const connections = await this.db
        .selectFrom('channel_connections')
        .selectAll()
        .where('archived_at', 'is', null)
        .where('status', '=', 'active')
        .execute();
      for (const c of connections) {
        if (!this.registry.has(c.platform) || !this.registry.get(c.platform).connect) continue;
        try {
          await this.dispatchFeed(c.id, Number(c.feed_cursor), readSyncSettings(c.sync_settings));
          const s = readSyncSettings(c.sync_settings);
          if (s.pullOrders) {
            const due = !c.last_order_pull_at || Date.now() - c.last_order_pull_at.getTime() >= s.orderPullMinutes * 60_000;
            if (due) await this.requestOrderPull(c.id);
          }
        } catch (e) {
          this.logger.warn(`Connection ${c.id}: ${(e as Error).message}`);
        }
      }
      // Keep channel readiness current as products and prices change (bounded per pass).
      try {
        await this.readiness.refreshStale(500);
      } catch (e) {
        this.logger.warn(`Readiness refresh: ${(e as Error).message}`);
      }
      if (Date.now() - this.lastCleanup > 3600_000) {
        this.lastCleanup = Date.now();
        await this.notifications.cleanup();
        await this.db
          .deleteFrom('change_events')
          .where('created_at', '<', new Date(Date.now() - FEED_RETENTION_DAYS * 86400_000))
          .execute();
      }
    } catch (e) {
      this.logger.error(e);
    } finally {
      this.busy = false;
    }
  }

  private async dispatchFeed(connectionId: string, cursor: number, settings: ReturnType<typeof readSyncSettings>) {
    const events = await this.feed.after(cursor, 2000);
    if (!events.length) return;
    const next = events[events.length - 1]!.id;
    // Claim this slice of the feed; another dispatcher that got here first wins.
    const claimed = await this.db
      .updateTable('channel_connections')
      .set({ feed_cursor: next })
      .where('id', '=', connectionId)
      .where('feed_cursor', '=', cursor)
      .executeTakeFirst();
    if (Number(claimed.numUpdatedRows) === 0) return;

    const productIds = new Set<string>();
    const variantIds = new Set<string>();
    const itemIds = new Set<string>();
    const collectionIds = new Set<string>();
    let linkedHere = false;
    for (const e of events) {
      if (e.topic === TOPICS.collectionChanged) collectionIds.add(e.objectId);
      else if (e.topic === TOPICS.channelProductsLinked) linkedHere ||= e.objectId === connectionId;
      else if (e.topic === TOPICS.inventoryChanged) itemIds.add(e.objectId);
      else if (e.topic === TOPICS.priceChanged || (e.topic === TOPICS.metafieldChanged && e.objectType === 'variant')) {
        variantIds.add(e.objectId);
      } else if (e.objectType === 'product') productIds.add(e.objectId);
    }
    if (settings.autoPushProducts) {
      if (variantIds.size) {
        const rows = await this.db.selectFrom('variants').select('product_id').where('id', 'in', [...variantIds]).execute();
        for (const r of rows) productIds.add(r.product_id);
      }
      // Only published products (or ones already on the channel, e.g. archived) are pushed.
      const ids = [...productIds];
      if (ids.length) {
        const eligible = await this.db
          .selectFrom('products')
          .select('id')
          .where('id', 'in', ids)
          .where((eb) =>
            eb.or([
              eb('published_version', 'is not', null),
              eb('id', 'in', eb.selectFrom('channel_mappings').select('internal_id').where('connection_id', '=', connectionId).where('object_type', '=', 'product')),
            ]),
          )
          .execute();
        if (eligible.length) await this.enqueueMerged(connectionId, SYNC_JOB.pushProducts, 'productIds', eligible.map((e) => e.id));
      }
    }
    if (settings.autoPushProducts) {
      await this.dispatchCollections(connectionId, {
        collectionIds,
        products: productIds.size > 0 || linkedHere,
        prices: variantIds.size > 0,
        inventory: itemIds.size > 0,
      });
    }
    if (settings.autoPushInventory && itemIds.size) {
      const mapped = await this.db
        .selectFrom('channel_mappings')
        .select('internal_id')
        .where('connection_id', '=', connectionId)
        .where('object_type', '=', 'inventory_item')
        .where('internal_id', 'in', [...itemIds])
        .execute();
      if (mapped.length) {
        await this.enqueueMerged(connectionId, SYNC_JOB.pushInventory, 'inventoryItemIds', mapped.map((m) => m.internal_id));
      }
    }
  }

  /**
   * Collections enrolled on the connection that these changes may affect:
   * the changed collections themselves; materialized ones when products were
   * published, archived or linked (members may appear or leave); and rule
   * collections whose rules read prices or stock when those moved.
   */
  private async dispatchCollections(
    connectionId: string,
    changed: { collectionIds: Set<string>; products: boolean; prices: boolean; inventory: boolean },
  ) {
    if (!changed.collectionIds.size && !changed.products && !changed.prices && !changed.inventory) return;
    const enrolled = await this.db
      .selectFrom('collection_channels as cc')
      .innerJoin('collections as c', 'c.id', 'cc.collection_id')
      .select(['cc.collection_id', 'cc.sync_mode', 'c.membership_mode'])
      .where('cc.connection_id', '=', connectionId)
      .execute();
    if (!enrolled.length) return;
    const ids = new Set(enrolled.filter((e) => changed.collectionIds.has(e.collection_id)).map((e) => e.collection_id));
    if (changed.products) {
      for (const e of enrolled) if (e.sync_mode !== 'rules') ids.add(e.collection_id);
    }
    if (changed.prices || changed.inventory) {
      const fields = [...(changed.prices ? ['price', 'compare_at_price', 'on_sale'] : []), ...(changed.inventory ? ['inventory_available'] : [])];
      const ruleIds = enrolled.filter((e) => e.membership_mode === 'rule' && e.sync_mode !== 'rules').map((e) => e.collection_id);
      if (ruleIds.length) {
        const hits = await this.db
          .selectFrom('collection_rules')
          .select('collection_id')
          .distinct()
          .where('collection_id', 'in', ruleIds)
          .where('field', 'in', fields)
          .execute();
        for (const h of hits) ids.add(h.collection_id);
      }
    }
    if (ids.size) await this.enqueueMerged(connectionId, COLLECTION_JOB.push, 'collectionIds', [...ids]);
  }

  /** Add ids to a queued job of the same type, or enqueue a new one. */
  async enqueueMerged(connectionId: string, type: string, key: string, ids: string[]) {
    const queued = await this.db
      .selectFrom('jobs')
      .select(['id', 'payload'])
      .where('connection_id', '=', connectionId)
      .where('type', '=', type)
      .where('status', '=', 'queued')
      .where('attempts', '=', 0)
      .orderBy('created_at')
      .executeTakeFirst();
    if (queued) {
      const payload = parseJson<Record<string, unknown>>(queued.payload, {});
      if (payload.all) return;
      const merged = [...new Set([...((payload[key] as string[]) ?? []), ...ids])];
      const r = await this.db
        .updateTable('jobs')
        .set({ payload: JSON.stringify({ ...payload, [key]: merged }) })
        .where('id', '=', queued.id)
        .where('status', '=', 'queued')
        .executeTakeFirst();
      if (Number(r.numUpdatedRows) > 0) return;
    }
    await this.jobs.enqueue(this.actor, type, { [key]: ids }, { connectionId });
  }

  /** Enqueue an order pull unless one is already waiting (webhooks call this too). */
  async requestOrderPull(connectionId: string) {
    const pending = await this.db
      .selectFrom('jobs')
      .select('id')
      .where('connection_id', '=', connectionId)
      .where('type', '=', SYNC_JOB.pullOrders)
      .where('status', 'in', ['queued'])
      .executeTakeFirst();
    // Mark the pull as requested so the scheduler does not ask again every tick.
    await this.db.updateTable('channel_connections').set({ last_order_pull_at: new Date() }).where('id', '=', connectionId).execute();
    if (pending) return null;
    return this.jobs.enqueue(this.actor, SYNC_JOB.pullOrders, {}, { connectionId });
  }
}
