import { Inject, Injectable } from '@nestjs/common';
import { readFile } from 'node:fs/promises';
import type { Actor } from '../auth/actor.js';
import { AuditService } from '../audit/audit.service.js';
import { ProductsService } from '../catalog/products.service.js';
import { conflict, invalid, notFound } from '../common/errors.js';
import { parseJson } from '../common/json.js';
import { DATABASE, type Database } from '../db/database.js';
import { InventoryService } from '../inventory/inventory.service.js';
import { JobsService } from '../jobs/jobs.service.js';
import { PermanentJobError, type JobContext, type JobHandler } from '../jobs/jobs.types.js';
import { ManualOrdersService } from '../orders/manual-orders.js';
import { PricesService } from '../pricing/prices.service.js';
import type { Entity } from './mapping.js';
import type { UndoRecord } from './orders-csv.js';
import { errorMessage } from './products-csv.js';
import { requirePermission, WRITE_PERMISSION } from './sessions.js';

/** Import kinds whose batches can be rolled back. */
export const ROLLBACK_KINDS = ['inventory', 'prices', 'orders', 'products'] as const;

/**
 * Rolling back an import batch (v2.4). History is never rewritten: every
 * reversal is a new, audited change that refers to the batch.
 * - inventory: each stock movement of the batch is reversed from its ledger
 *   deltas (hold/unhold for the unavailable part, adjust for on hand, incoming
 *   for expected stock), so the ledger invariant holds and later movements
 *   stay intact; movements that touched order reservations are not reversed;
 * - prices: each price goes back to its value before the batch (or is removed
 *   if it did not exist);
 * - orders: the batch's orders are cancelled (reserved stock is released;
 *   units already shipped stay shipped);
 * - products: products the batch created are archived if they were never
 *   published; changes it made to existing products are not reverted.
 * Tracking imports cannot be rolled back (shipments may already be in the store).
 */
@Injectable()
export class ImportRollbackService {
  constructor(
    @Inject(DATABASE) private readonly db: Database,
    private readonly jobs: JobsService,
    private readonly audit: AuditService,
    private readonly inventory: InventoryService,
    private readonly prices: PricesService,
    private readonly products: ProductsService,
    private readonly manual: ManualOrdersService,
  ) {}

  /** Start rolling back an import job (once). */
  async request(actor: Actor, jobId: string) {
    const job = await this.db.selectFrom('jobs').selectAll().where('id', '=', jobId).executeTakeFirst();
    if (!job || !job.type.startsWith('import.') || job.type === 'import.rollback') throw notFound('Import job');
    const entity = job.type.slice('import.'.length) as Entity;
    if (!(ROLLBACK_KINDS as readonly string[]).includes(entity)) throw invalid(`${entity} imports cannot be rolled back`);
    requirePermission(actor, WRITE_PERMISSION[entity]);
    if (job.status !== 'succeeded') throw invalid('Only a finished import can be rolled back');
    const payload = parseJson<{ dryRun?: boolean }>(job.payload, {});
    if (payload.dryRun) throw invalid('A check (dry run) saved nothing; there is nothing to roll back');
    const existing = await this.db.selectFrom('import_rollbacks').select('rollback_job_id').where('job_id', '=', jobId).executeTakeFirst();
    if (existing) throw conflict('This import was already rolled back', { rollbackJobId: existing.rollback_job_id });
    const rb = await this.jobs.enqueue(actor, 'import.rollback', { jobId });
    try {
      await this.db.insertInto('import_rollbacks').values({ job_id: jobId, rollback_job_id: rb.id, created_by_name: actor.name, created_at: new Date() }).execute();
    } catch (e) {
      await this.jobs.cancel(actor, rb.id).catch(() => {});
      if ((e as { code?: string }).code === 'ER_DUP_ENTRY') throw conflict('This import was already rolled back');
      throw e;
    }
    await this.audit.record(actor, { action: 'import.rollback_requested', entityType: 'job', entityId: jobId, changes: { rollbackJobId: rb.id, entity } });
    return rb;
  }

  handler(): JobHandler<{ jobId: string }> {
    return { type: 'import.rollback', maxAttempts: 3, run: (ctx) => this.run(ctx) };
  }

  private async undo(job: { result: string | null }): Promise<UndoRecord | null> {
    const key = parseJson<{ undoKey?: string }>(job.result, {}).undoKey;
    if (!key) return null;
    try {
      return JSON.parse(await readFile(this.jobs.filePath(key), 'utf8')) as UndoRecord;
    } catch {
      throw new PermanentJobError('The rollback record of this import is gone (files are kept for JOB_FILE_RETENTION_DAYS)');
    }
  }

  private async run(ctx: JobContext<{ jobId: string }>) {
    const job = await this.db.selectFrom('jobs').selectAll().where('id', '=', ctx.job.payload.jobId).executeTakeFirst();
    if (!job) throw new PermanentJobError('Import job not found');
    const entity = job.type.slice('import.'.length);
    const result = { reversed: 0, skipped: 0, failed: 0, notes: [] as string[] };
    const note = (s: string) => {
      if (result.notes.length < 500) result.notes.push(s);
    };
    const actor = { ...ctx.actor, name: `${ctx.actor.name} (rollback of import ${job.id})` };

    if (entity === 'inventory') {
      const movements = await this.db
        .selectFrom('inventory_movements')
        .select(['id', 'action'])
        .where('reference_type', '=', 'job')
        .where('reference_id', '=', job.id)
        .orderBy('created_at', 'desc')
        .execute();
      await ctx.progress(0, movements.length);
      for (const [i, m] of movements.entries()) {
        const ledger = await this.db.selectFrom('inventory_ledger').select(['inventory_item_id', 'location_id', 'state', 'delta']).where('movement_id', '=', m.id).execute();
        const byPlace = new Map<string, Record<string, number>>();
        for (const l of ledger) {
          const k = `${l.inventory_item_id}|${l.location_id}`;
          const d = byPlace.get(k) ?? {};
          d[l.state] = (d[l.state] ?? 0) + Number(l.delta);
          byPlace.set(k, d);
        }
        for (const [place, d] of byPlace) {
          const [inventoryItemId, locationId] = place.split('|') as [string, string];
          if (d.committed) {
            result.skipped++;
            note(`Movement ${m.id} (${m.action}) touched order reservations; not reversed`);
            continue;
          }
          const a = d.available ?? 0;
          const u = d.unavailable ?? 0;
          const inc = d.incoming ?? 0;
          const steps: Array<[string, number]> = [];
          if (u > 0) steps.push(['unhold', u]);
          if (u < 0) steps.push(['hold', -u]);
          if (a + u !== 0) steps.push(['adjust', -(a + u)]);
          if (inc !== 0) steps.push(['incoming', -inc]);
          try {
            for (const [n, [action, quantity]] of steps.entries()) {
              await this.inventory.move(
                actor,
                {
                  action: action as never,
                  reason: 'correction',
                  reference: { type: 'rollback', id: job.id },
                  note: `Rollback of import ${job.id} (${m.action})`,
                  lines: [{ inventoryItemId, locationId, quantity }],
                },
                `rollback:${job.id}:${m.id}:${place}:${n}`,
              );
            }
            result.reversed++;
          } catch (e) {
            result.failed++;
            note(`Movement ${m.id}: ${errorMessage(e)}`);
          }
        }
        await ctx.progress(i + 1);
      }
    } else if (entity === 'prices') {
      const undo = await this.undo(job);
      const list = undo?.prices ?? [];
      await ctx.progress(0, list.length);
      const bySku = new Map<string, typeof list>();
      for (const p of list) bySku.set(p.sku, [...(bySku.get(p.sku) ?? []), p]);
      let n = 0;
      for (const [sku, entries] of bySku) {
        try {
          const v = await this.db.selectFrom('variants').select('id').where('sku', '=', sku).executeTakeFirst();
          if (!v) throw new Error(`SKU ${sku} no longer exists`);
          const current = await this.prices.getForVariant(v.id);
          const next = new Map(current.map((p) => [p.currency, { currency: p.currency, amount: p.amount, compareAtAmount: p.compareAtAmount }]));
          for (const e of entries) {
            if (e.before) next.set(e.currency, { currency: e.currency, amount: e.before.amount, compareAtAmount: e.before.compareAtAmount });
            else next.delete(e.currency);
          }
          await this.prices.setForVariant(actor, v.id, [...next.values()]);
          result.reversed += entries.length;
        } catch (e) {
          result.failed += entries.length;
          note(`${sku}: ${errorMessage(e)}`);
        }
        n += entries.length;
        await ctx.progress(n);
      }
    } else if (entity === 'orders') {
      const ids = (await this.undo(job))?.orderIds ?? [];
      await ctx.progress(0, ids.length);
      for (const [i, id] of ids.entries()) {
        try {
          if (await this.manual.cancel(actor, id)) result.reversed++;
          else result.skipped++;
        } catch (e) {
          result.failed++;
          note(`Order ${id}: ${errorMessage(e)}`);
        }
        await ctx.progress(i + 1);
      }
    } else if (entity === 'products') {
      const ids = (await this.undo(job))?.productIds ?? [];
      await ctx.progress(0, ids.length);
      for (const [i, id] of ids.entries()) {
        try {
          const p = await this.db.selectFrom('products').select(['code', 'status', 'published_version']).where('id', '=', id).executeTakeFirst();
          if (!p || p.status === 'archived') result.skipped++;
          else if (p.published_version) {
            result.skipped++;
            note(`${p.code} was published since; archive it yourself if it should go`);
          } else {
            await this.products.setArchived(actor, id, true);
            result.reversed++;
          }
        } catch (e) {
          result.failed++;
          note(`Product ${id}: ${errorMessage(e)}`);
        }
        await ctx.progress(i + 1);
      }
      const report = parseJson<{ updated?: number }>(job.result, {});
      if (report.updated) note(`${report.updated} existing products were changed by the import; those changes are not reverted`);
    } else {
      throw new PermanentJobError(`${entity} imports cannot be rolled back`);
    }
    await ctx.log(result.failed ? 'warn' : 'info', `Rolled back ${result.reversed}, skipped ${result.skipped}, failed ${result.failed}`);
    await this.audit.record(ctx.actor, { action: 'import.rolled_back', entityType: 'job', entityId: job.id, changes: { ...result, notes: result.notes.slice(0, 20) } });
    return result;
  }
}
