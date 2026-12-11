import { Inject, Injectable } from '@nestjs/common';
import { sql } from 'kysely';
import { can, type Actor } from '../auth/actor.js';
import { ConnectionsService } from '../channels/connections.service.js';
import { DATABASE, type Database } from '../db/database.js';

export interface InboxItem {
  key: string;
  count: number;
  severity: 'info' | 'warning' | 'error';
  link: string;
  data: Record<string, unknown> | null;
}

const FAILED_JOB_DAYS = 7;

/**
 * "To do" (v3.0): open work across the console in one list - products
 * blocked from a channel by readiness rules, sync conflicts, failed jobs and
 * shipments, orders waiting for review or with stock problems, connections
 * that fail their test. Only what the caller may act on; counts only, each
 * with the console page that lists the items.
 */
@Injectable()
export class InboxService {
  constructor(
    @Inject(DATABASE) private readonly db: Database,
    private readonly connections: ConnectionsService,
  ) {}

  private async visibleConnections(actor: Actor) {
    const rows = await this.db.selectFrom('channel_connections').select(['id', 'name', 'last_test_ok', 'status']).where('archived_at', 'is', null).orderBy('name').execute();
    const out = [];
    for (const r of rows) if (await this.connections.canSee(actor, r.id)) out.push(r);
    return out;
  }

  async todo(actor: Actor): Promise<InboxItem[]> {
    const items: InboxItem[] = [];
    const conns = can(actor, 'catalog.read') || can(actor, 'sync.operate') ? await this.visibleConnections(actor) : [];
    const connIds = conns.map((c) => c.id);
    const nameOf = (id: string) => conns.find((c) => c.id === id)?.name ?? id;

    if (can(actor, 'catalog.read') && connIds.length) {
      const rows = await this.db
        .selectFrom('product_readiness')
        .innerJoin('products', 'products.id', 'product_readiness.product_id')
        .select(['product_readiness.connection_id', (eb) => eb.fn.countAll<number>().as('n')])
        .where('product_readiness.status', '=', 'blocked')
        .where('products.status', '!=', 'archived')
        .where('product_readiness.connection_id', 'in', connIds)
        .groupBy('product_readiness.connection_id')
        .execute();
      for (const r of rows) {
        items.push({
          key: 'readiness.blocked',
          count: Number(r.n),
          severity: 'warning',
          link: `/products?readinessConnectionId=${r.connection_id}&readiness=blocked`,
          data: { connectionId: r.connection_id, connectionName: nameOf(r.connection_id) },
        });
      }
    }
    if (can(actor, 'sync.operate') && connIds.length) {
      const r = await this.db
        .selectFrom('sync_conflicts')
        .select((eb) => eb.fn.countAll<number>().as('n'))
        .where('status', '=', 'open')
        .where('connection_id', 'in', connIds)
        .executeTakeFirstOrThrow();
      if (Number(r.n)) items.push({ key: 'conflicts', count: Number(r.n), severity: 'warning', link: '/sync/conflicts', data: null });
    }
    {
      let q = this.db
        .selectFrom('jobs')
        .select((eb) => eb.fn.countAll<number>().as('n'))
        .where('status', '=', 'failed')
        .where('finished_at', '>', new Date(Date.now() - FAILED_JOB_DAYS * 86400_000));
      // Operators see every failed job; others their own.
      if (!can(actor, 'sync.operate')) q = q.where('created_by_id', '=', actor.userId ?? '');
      const r = await q.executeTakeFirstOrThrow();
      if (Number(r.n)) items.push({ key: 'jobs.failed', count: Number(r.n), severity: 'error', link: '/jobs?status=failed', data: { days: FAILED_JOB_DAYS } });
    }
    if (can(actor, 'orders.fulfill')) {
      const r = await this.db
        .selectFrom('order_fulfillments')
        .select((eb) => eb.fn.count<number>('order_id').distinct().as('n'))
        .where('status', '=', 'failed')
        .where('origin', '=', 'library')
        .executeTakeFirstOrThrow();
      if (Number(r.n)) items.push({ key: 'shipments.failed', count: Number(r.n), severity: 'error', link: '/orders?shipmentFailed=true', data: null });
    }
    if (can(actor, 'orders.review')) {
      const r = await this.db.selectFrom('orders').select((eb) => eb.fn.countAll<number>().as('n')).where('review_status', '=', 'held').executeTakeFirstOrThrow();
      if (Number(r.n)) items.push({ key: 'orders.held', count: Number(r.n), severity: 'info', link: '/orders/review', data: null });
    }
    if (can(actor, 'orders.read')) {
      const r = await this.db
        .selectFrom('orders')
        .select((eb) => eb.fn.countAll<number>().as('n'))
        .where('cancelled_at', 'is', null)
        .where((eb) => eb.or([eb('has_unmatched_lines', '=', 1), eb('inventory_error', 'is not', null)]))
        .executeTakeFirstOrThrow();
      if (Number(r.n)) items.push({ key: 'orders.problems', count: Number(r.n), severity: 'warning', link: '/orders?problems=true', data: null });
    }
    if (can(actor, 'inventory.read')) {
      // v3.2: SKU × warehouse at or below the reorder point (available + incoming).
      const r = await this.db
        .selectFrom('reorder_points as rp')
        .innerJoin('variants as v', 'v.id', 'rp.variant_id')
        .innerJoin('products as p', 'p.id', 'v.product_id')
        .leftJoin('inventory_items as ii', 'ii.variant_id', 'v.id')
        .leftJoin('inventory_levels as il', (j) => j.onRef('il.inventory_item_id', '=', 'ii.id').onRef('il.location_id', '=', 'rp.location_id'))
        .select((eb) => eb.fn.countAll<number>().as('n'))
        .where('v.status', '=', 'active')
        .where('p.status', '!=', 'archived')
        .where(sql<boolean>`COALESCE(il.available, 0) + COALESCE(il.incoming, 0) <= rp.min_quantity`)
        .executeTakeFirstOrThrow();
      if (Number(r.n)) items.push({ key: 'reorder', count: Number(r.n), severity: 'warning', link: '/reorder', data: null });
    }
    if (can(actor, 'channels.manage')) {
      const failing = conns.filter((c) => c.status === 'active' && c.last_test_ok === 0);
      for (const c of failing) {
        items.push({ key: 'connections.failing', count: 1, severity: 'error', link: '/channels', data: { connectionId: c.id, connectionName: c.name } });
      }
    }
    return items;
  }
}
