import { Inject, Injectable } from '@nestjs/common';
import type { Actor } from '../auth/actor.js';
import { AdapterRegistry } from '../channels/adapters.js';
import { ConnectionsService } from '../channels/connections.service.js';
import { parseDescribe } from '../channels/remote-connector.js';
import { parseJson } from '../common/json.js';
import { DATABASE, type Database } from '../db/database.js';

/** Failure messages differ by ids and numbers; group them by what remains. */
export function failureReason(error: string | null): string {
  const first = (error ?? 'Unknown error').split('\n')[0]!;
  return first
    .replace(/\b[0-9A-HJKMNP-TV-Z]{26}\b/g, '…')
    .replace(/#?\d+(\.\d+)?/g, '#')
    .replace(/"[^"]{1,80}"/g, '"…"')
    .slice(0, 160)
    .trim();
}

/**
 * Sync health (v3.2): per connection the caller can see, how its jobs went in
 * the last days, why they failed, what is waiting (conflicts, failed
 * shipments, blocked products) and whether the store / connector answers.
 * Read only: failed jobs are retried through the jobs API.
 */
@Injectable()
export class SyncHealthService {
  constructor(
    @Inject(DATABASE) private readonly db: Database,
    private readonly connections: ConnectionsService,
    private readonly registry: AdapterRegistry,
  ) {}

  async health(actor: Actor, days = 7) {
    const since = new Date(Date.now() - days * 86_400_000);
    const all = await this.db.selectFrom('channel_connections').selectAll().where('archived_at', 'is', null).orderBy('name').execute();
    const conns = [];
    for (const c of all) if (await this.connections.canSee(actor, c.id)) conns.push(c);
    if (!conns.length) return { days, connections: [] };
    const ids = conns.map((c) => c.id);

    const jobs = await this.db
      .selectFrom('jobs')
      .select(['id', 'type', 'status', 'error', 'connection_id', 'created_at', 'finished_at'])
      .where('connection_id', 'in', ids)
      .where('created_at', '>=', since)
      .orderBy('created_at', 'desc')
      .execute();
    const lastJobs = await this.db
      .selectFrom('jobs')
      .select(['connection_id', (eb) => eb.fn.max('finished_at').as('at')])
      .where('connection_id', 'in', ids)
      .where('status', '=', 'succeeded')
      .groupBy('connection_id')
      .execute();
    const conflicts = await this.db
      .selectFrom('sync_conflicts')
      .select(['connection_id', (eb) => eb.fn.countAll<number>().as('n')])
      .where('connection_id', 'in', ids)
      .where('status', '=', 'open')
      .groupBy('connection_id')
      .execute();
    const shipments = await this.db
      .selectFrom('order_fulfillments as f')
      .innerJoin('orders as o', 'o.id', 'f.order_id')
      .select(['o.connection_id', (eb) => eb.fn.count<number>('f.order_id').distinct().as('n')])
      .where('o.connection_id', 'in', ids)
      .where('f.status', '=', 'failed')
      .where('f.origin', '=', 'library')
      .groupBy('o.connection_id')
      .execute();
    const failedShipmentRows = await this.db
      .selectFrom('order_fulfillments as f')
      .innerJoin('orders as o', 'o.id', 'f.order_id')
      .select(['o.connection_id', 'o.id as order_id', 'o.name as order_name', 'f.id', 'f.error', 'f.tracking_number', 'f.updated_at'])
      .where('o.connection_id', 'in', ids)
      .where('f.status', '=', 'failed')
      .where('f.origin', '=', 'library')
      .orderBy('f.updated_at', 'desc')
      .limit(200)
      .execute();
    const blocked = await this.db
      .selectFrom('product_readiness')
      .select(['connection_id', (eb) => eb.fn.countAll<number>().as('n')])
      .where('connection_id', 'in', ids)
      .where('status', '=', 'blocked')
      .groupBy('connection_id')
      .execute();
    const count = (rows: Array<{ connection_id: string; n: number | string }>, id: string) => Number(rows.find((r) => r.connection_id === id)?.n ?? 0);

    return {
      days,
      connections: conns.map((c) => {
        const mine = jobs.filter((j) => j.connection_id === c.id);
        const finished = mine.filter((j) => j.status === 'succeeded' || j.status === 'failed');
        const succeeded = mine.filter((j) => j.status === 'succeeded').length;
        const failed = mine.filter((j) => j.status === 'failed');
        const reasons = new Map<string, { reason: string; count: number; lastJobId: string; lastAt: Date; types: Set<string> }>();
        for (const j of failed) {
          const reason = failureReason(j.error);
          const r = reasons.get(reason);
          if (r) {
            r.count++;
            r.types.add(j.type);
          } else reasons.set(reason, { reason, count: 1, lastJobId: j.id, lastAt: j.finished_at ?? j.created_at, types: new Set([j.type]) });
        }
        const profile = this.registry.has(c.platform) ? this.registry.profile(c) : null;
        const describe = c.platform === 'connector' ? parseDescribe(parseJson<Record<string, string>>(c.settings, {})) : null;
        const successRate = finished.length ? Math.round((succeeded / finished.length) * 100) : null;
        const lastTestOk = c.last_test_ok === null ? null : !!c.last_test_ok;
        const state =
          c.status !== 'active' ? 'disabled' : lastTestOk === false || (successRate !== null && successRate < 50) ? 'failing' : failed.length || count(conflicts, c.id) ? 'attention' : 'healthy';
        return {
          connectionId: c.id,
          name: c.name,
          platform: c.platform,
          displayName: profile?.displayName ?? c.platform,
          status: c.status,
          state,
          lastTest: { at: c.last_tested_at, ok: lastTestOk, message: c.last_test_message },
          connector: describe ? { protocol: describe.protocol, platform: describe.platform, displayName: describe.displayName, capabilities: describe.capabilities } : null,
          capabilities: profile?.capabilities ?? [],
          jobs: {
            total: mine.length,
            succeeded,
            failed: failed.length,
            running: mine.filter((j) => j.status === 'running' || j.status === 'queued').length,
            successRate,
          },
          lastJob: mine[0] ? { id: mine[0].id, type: mine[0].type, status: mine[0].status, at: mine[0].finished_at ?? mine[0].created_at } : null,
          lastSuccessAt: lastJobs.find((l) => l.connection_id === c.id)?.at ?? null,
          lastOrderPullAt: c.last_order_pull_at,
          failureReasons: [...reasons.values()]
            .sort((a, b) => b.count - a.count)
            .slice(0, 5)
            .map((r) => ({ reason: r.reason, count: r.count, lastJobId: r.lastJobId, lastAt: r.lastAt, jobTypes: [...r.types] })),
          failedJobs: failed.slice(0, 5).map((j) => ({ id: j.id, type: j.type, error: j.error, at: j.finished_at ?? j.created_at })),
          openConflicts: count(conflicts, c.id),
          failedShipments: count(shipments, c.id),
          /** The latest failed shipments, each retryable (POST /v1/orders/{orderId}/fulfillments/{id}/retry). */
          failedShipmentList: failedShipmentRows
            .filter((f) => f.connection_id === c.id)
            .slice(0, 5)
            .map((f) => ({ orderId: f.order_id, orderName: f.order_name, fulfillmentId: f.id, trackingNumber: f.tracking_number, error: f.error, at: f.updated_at })),
          blockedProducts: count(blocked, c.id),
        };
      }),
    };
  }
}
