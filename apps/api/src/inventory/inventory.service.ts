import { HttpStatus, Inject, Injectable } from '@nestjs/common';
import { sql } from 'kysely';
import type { Actor } from '../auth/actor.js';
import { AuditService, type Executor } from '../audit/audit.service.js';
import { DATABASE, type Database } from '../db/database.js';
import { ChangeFeed, TOPICS } from '../events/change-feed.js';
import { ApiError, invalid, notFound } from '../common/errors.js';
import { newId } from '../common/ids.js';
import { toBool, type Page } from '../common/pagination.js';
import {
  ACTIONS,
  apply,
  deltasFor,
  emptyQuantities,
  MovementError,
  STATES,
  type Action,
  type Quantities,
  type State,
} from './actions.js';

export interface MovementLineInput {
  sku?: string;
  inventoryItemId?: string;
  locationId: string;
  /** Target location, transfer only. */
  toLocationId?: string;
  quantity: number;
}

export interface MovementInput {
  action: Action;
  reason?: string;
  reference?: { type: string; id: string };
  note?: string;
  /** receive: take the quantity out of incoming. */
  fromIncoming?: boolean;
  /** commit: allow available to go negative (oversell). */
  allowOversell?: boolean;
  lines: MovementLineInput[];
}

const MAX_DEADLOCK_RETRIES = 5;

function levelView(r: {
  available: number;
  on_hand: number;
  committed: number;
  incoming: number;
  unavailable: number;
}) {
  return {
    available: Number(r.available),
    onHand: Number(r.on_hand),
    committed: Number(r.committed),
    incoming: Number(r.incoming),
    unavailable: Number(r.unavailable),
  };
}

type Key = `${string}|${string}`;
const keyOf = (itemId: string, locationId: string): Key => `${itemId}|${locationId}`;

@Injectable()
export class InventoryService {
  constructor(
    @Inject(DATABASE) private readonly db: Database,
    private readonly audit: AuditService,
    private readonly feed: ChangeFeed,
  ) {}

  /** Called when a variant is created: one inventory item per SKU. */
  async createItemForVariant(variantId: string, executor: Executor): Promise<void> {
    const now = new Date();
    await executor
      .insertInto('inventory_items')
      .values({ id: newId(), variant_id: variantId, tracked: 1, created_at: now, updated_at: now })
      .execute();
  }

  // -------------------------------------------------------------- movements

  /**
   * Record a business action. All lines are applied atomically: level rows are
   * locked in a fixed order, quantities validated, levels updated and ledger
   * lines appended in one transaction.
   */
  async move(actor: Actor, input: MovementInput, idempotencyKey?: string) {
    if (!(input.action in ACTIONS)) throw invalid(`Unknown action ${input.action}`);
    if (!input.lines.length) throw invalid('lines must not be empty');
    if (input.lines.length > 500) throw invalid('At most 500 lines per movement');
    const scopedKey = idempotencyKey ? `${actor.kind}:${actor.id}:${idempotencyKey}` : null;

    for (let attempt = 1; ; attempt++) {
      try {
        const id = await this.db.transaction().execute((trx) => this.moveInTrx(trx, actor, input, scopedKey));
        return this.getMovement(id);
      } catch (e) {
        const code = (e as { code?: string }).code;
        if (code === 'ER_DUP_ENTRY' && scopedKey) {
          // Same idempotency key already applied: return the original movement.
          const existing = await this.db
            .selectFrom('inventory_movements')
            .select('id')
            .where('idempotency_key', '=', scopedKey)
            .executeTakeFirst();
          if (existing) return this.getMovement(existing.id);
        }
        if (code === 'ER_LOCK_DEADLOCK' && attempt < MAX_DEADLOCK_RETRIES) continue;
        if (e instanceof MovementError) {
          throw new ApiError(HttpStatus.UNPROCESSABLE_ENTITY, 'inventory_rejected', e.message, e.details);
        }
        throw e;
      }
    }
  }

  /** Movements that establish on-hand knowledge (the library counted or received stock itself). */
  static readonly ON_HAND_ACTIONS = ['receive', 'adjust', 'count', 'transfer'] as const;

  /** Has the library ever established on-hand stock for this item at this location? */
  async hasOnHandHistory(trx: Executor, inventoryItemId: string, locationId: string): Promise<boolean> {
    const r = await trx
      .selectFrom('inventory_ledger')
      .innerJoin('inventory_movements', 'inventory_movements.id', 'inventory_ledger.movement_id')
      .select('inventory_ledger.id')
      .where('inventory_ledger.inventory_item_id', '=', inventoryItemId)
      .where('inventory_ledger.location_id', '=', locationId)
      .where('inventory_movements.action', 'in', [...InventoryService.ON_HAND_ACTIONS])
      .limit(1)
      .executeTakeFirst();
    return !!r;
  }

  /**
   * Book shipped order units (v3.0). Normally a plain ship movement. Items
   * the library never held stock of at this location (linked or imported
   * from a store, never received or counted here) have nothing on hand to
   * ship from: the units the library does not hold are released from the
   * reservation instead, so the order is not stuck on "Insufficient
   * on_hand". Returns how many units were shipped without stock booked.
   * Items with stock history keep the strict check: a real shortage shows.
   */
  async shipOrderUnits(
    trx: Executor,
    actor: Actor,
    input: { inventoryItemId: string; locationId: string; quantity: number; reference: { type: string; id: string }; note: string },
  ): Promise<{ unbooked: number }> {
    const level = await trx
      .selectFrom('inventory_levels')
      .select(['on_hand'])
      .where('inventory_item_id', '=', input.inventoryItemId)
      .where('location_id', '=', input.locationId)
      .executeTakeFirst();
    const onHand = Math.max(0, Number(level?.on_hand ?? 0));
    const short = input.quantity - Math.min(onHand, input.quantity);
    const fallback = short > 0 && !(await this.hasOnHandHistory(trx, input.inventoryItemId, input.locationId));
    const ship = fallback ? input.quantity - short : input.quantity;
    const line = (quantity: number) => [{ inventoryItemId: input.inventoryItemId, locationId: input.locationId, quantity }];
    if (ship > 0) {
      await this.moveInTransaction(trx, actor, { action: 'ship', reference: input.reference, note: input.note, lines: line(ship) });
    }
    if (fallback) {
      await this.moveInTransaction(trx, actor, {
        action: 'release',
        reference: input.reference,
        note: `${input.note}: shipped without stock in the library (never received or counted here)`,
        lines: line(short),
      });
    }
    return { unbooked: fallback ? short : 0 };
  }

  /**
   * Apply a movement inside the caller's transaction (e.g. order import, which
   * must update its own rows atomically with the stock change). The caller
   * handles deadlock retries. Returns the movement id.
   */
  async moveInTransaction(trx: Executor, actor: Actor, input: MovementInput): Promise<string> {
    try {
      return await this.moveInTrx(trx, actor, input, null);
    } catch (e) {
      if (e instanceof MovementError) {
        throw new ApiError(HttpStatus.UNPROCESSABLE_ENTITY, 'inventory_rejected', e.message, e.details);
      }
      throw e;
    }
  }

  private async moveInTrx(
    trx: Executor,
    actor: Actor,
    input: MovementInput,
    scopedKey: string | null,
  ): Promise<string> {
    const action = input.action;
    // Resolve items (by SKU or id) and locations.
    const skus = [...new Set(input.lines.map((l) => l.sku).filter((s): s is string => !!s))];
    const itemIds = [...new Set(input.lines.map((l) => l.inventoryItemId).filter((s): s is string => !!s))];
    const items = await trx
      .selectFrom('inventory_items')
      .innerJoin('variants', 'variants.id', 'inventory_items.variant_id')
      .select(['inventory_items.id', 'inventory_items.tracked', 'variants.sku'])
      .where((eb) =>
        eb.or([
          ...(skus.length ? [eb('variants.sku', 'in', skus)] : []),
          ...(itemIds.length ? [eb('inventory_items.id', 'in', itemIds)] : []),
          sql<boolean>`FALSE`,
        ]),
      )
      .execute();
    const bySku = new Map(items.map((i) => [i.sku, i]));
    const byId = new Map(items.map((i) => [i.id, i]));

    const locationIds = [
      ...new Set(input.lines.flatMap((l) => [l.locationId, ...(l.toLocationId ? [l.toLocationId] : [])])),
    ];
    const locations = await trx
      .selectFrom('locations')
      .select(['id', 'archived_at'])
      .where('id', 'in', locationIds)
      .execute();
    const activeLocations = new Set(locations.filter((l) => !l.archived_at).map((l) => l.id));

    const errors: Array<{ line: number; message: string }> = [];
    const resolved = input.lines.map((line, i) => {
      const item = line.inventoryItemId ? byId.get(line.inventoryItemId) : line.sku ? bySku.get(line.sku) : undefined;
      if (!item) errors.push({ line: i, message: `Unknown SKU or inventory item` });
      else if (!toBool(item.tracked)) errors.push({ line: i, message: `${item.sku} is not inventory-tracked` });
      for (const loc of [line.locationId, line.toLocationId]) {
        if (loc && !activeLocations.has(loc)) errors.push({ line: i, message: `Unknown or archived location ${loc}` });
      }
      if (action === 'transfer') {
        if (!line.toLocationId) errors.push({ line: i, message: 'toLocationId is required for transfer' });
        else if (line.toLocationId === line.locationId) errors.push({ line: i, message: 'Cannot transfer to the same location' });
      } else if (line.toLocationId) {
        errors.push({ line: i, message: 'toLocationId is only allowed for transfer' });
      }
      return { ...line, item };
    });
    if (errors.length) throw new MovementError('Invalid movement lines', { lines: errors });

    // Lock every affected level row in a deterministic order to avoid deadlocks.
    const keys = new Set<Key>();
    for (const l of resolved) {
      keys.add(keyOf(l.item!.id, l.locationId));
      if (l.toLocationId) keys.add(keyOf(l.item!.id, l.toLocationId));
    }
    const sorted = [...keys].sort();
    const now = new Date();
    const levels = new Map<Key, Quantities>();
    for (const k of sorted) {
      const [itemId, locationId] = k.split('|') as [string, string];
      const lock = () =>
        trx
          .selectFrom('inventory_levels')
          .selectAll()
          .where('inventory_item_id', '=', itemId)
          .where('location_id', '=', locationId)
          .forUpdate()
          .executeTakeFirst();
      // Lock first; only create the row when missing. (INSERT IGNORE on an existing
      // row takes a shared lock, and upgrading it to FOR UPDATE deadlocks under load.)
      let row = await lock();
      if (!row) {
        await trx
          .insertInto('inventory_levels')
          .ignore()
          .values({ inventory_item_id: itemId, location_id: locationId, ...emptyLevel(), updated_at: now })
          .execute();
        row = await lock();
      }
      if (!row) throw new Error(`Inventory level ${k} could not be locked`);
      levels.set(k, {
        available: row.available,
        on_hand: row.on_hand,
        committed: row.committed,
        incoming: row.incoming,
        unavailable: row.unavailable,
      });
    }

    // Apply lines in order against the locked quantities.
    const ledger: Array<{ key: Key; state: State; delta: number; after: number }> = [];
    const applyAt = (k: Key, deltas: Partial<Quantities>, allowNegativeAvailable: boolean, line: number) => {
      try {
        const next = apply(levels.get(k)!, deltas, { allowNegativeAvailable });
        for (const s of STATES) {
          const d = deltas[s] ?? 0;
          if (d !== 0) ledger.push({ key: k, state: s, delta: d, after: next[s] });
        }
        levels.set(k, next);
      } catch (e) {
        if (e instanceof MovementError) {
          throw new MovementError(e.message, { ...e.details, line, sku: resolved[line]!.item!.sku });
        }
        throw e;
      }
    };
    resolved.forEach((l, i) => {
      const src = keyOf(l.item!.id, l.locationId);
      let deltas;
      try {
        deltas = deltasFor(action, l.quantity, levels.get(src)!, { fromIncoming: input.fromIncoming });
      } catch (e) {
        if (e instanceof MovementError) throw new MovementError(e.message, { line: i });
        throw e;
      }
      const allowNegative = action === 'count' || (action === 'commit' && !!input.allowOversell);
      applyAt(src, deltas, allowNegative, i);
      if (action === 'transfer') {
        applyAt(keyOf(l.item!.id, l.toLocationId!), { available: l.quantity, on_hand: l.quantity }, false, i);
      }
    });

    const movementId = newId();
    await trx
      .insertInto('inventory_movements')
      .values({
        id: movementId,
        action,
        reason: input.reason ?? ACTIONS[action].defaultReason,
        reference_type: input.reference?.type ?? null,
        reference_id: input.reference?.id ?? null,
        note: input.note ?? null,
        idempotency_key: scopedKey,
        actor_type: actor.kind,
        actor_id: actor.kind === 'system' ? null : actor.id,
        actor_name: actor.name,
        created_at: now,
      })
      .execute();
    if (ledger.length) {
      await trx
        .insertInto('inventory_ledger')
        .values(
          ledger.map((e) => {
            const [itemId, locationId] = e.key.split('|') as [string, string];
            return {
              movement_id: movementId,
              inventory_item_id: itemId,
              location_id: locationId,
              state: e.state,
              delta: e.delta,
              quantity_after: e.after,
              created_at: now,
            };
          }),
        )
        .execute();
    }
    for (const k of new Set(ledger.map((e) => e.key))) {
      const [itemId, locationId] = k.split('|') as [string, string];
      await trx
        .updateTable('inventory_levels')
        .set({ ...levels.get(k)!, updated_at: now })
        .where('inventory_item_id', '=', itemId)
        .where('location_id', '=', locationId)
        .execute();
    }
    await this.feed.emit(
      trx,
      TOPICS.inventoryChanged,
      'inventory_item',
      ledger.map((e) => e.key.split('|')[0]!),
    );
    await this.audit.record(
      actor,
      {
        action: `inventory.${action}`,
        entityType: 'inventory_movement',
        entityId: movementId,
        changes: {
          reason: input.reason ?? ACTIONS[action].defaultReason,
          reference: input.reference ?? null,
          lines: resolved.map((l) => ({
            sku: l.item!.sku,
            locationId: l.locationId,
            toLocationId: l.toLocationId,
            quantity: l.quantity,
          })),
        },
      },
      trx,
    );
    return movementId;
  }

  async getMovement(id: string) {
    const m = await this.db.selectFrom('inventory_movements').selectAll().where('id', '=', id).executeTakeFirst();
    if (!m) throw notFound('Movement');
    const lines = await this.db
      .selectFrom('inventory_ledger')
      .innerJoin('inventory_items', 'inventory_items.id', 'inventory_ledger.inventory_item_id')
      .innerJoin('variants', 'variants.id', 'inventory_items.variant_id')
      .select([
        'inventory_ledger.inventory_item_id',
        'inventory_ledger.location_id',
        'inventory_ledger.state',
        'inventory_ledger.delta',
        'inventory_ledger.quantity_after',
        'variants.sku',
      ])
      .where('movement_id', '=', id)
      .orderBy('inventory_ledger.id')
      .execute();
    return {
      id: m.id,
      action: m.action,
      reason: m.reason,
      reference: m.reference_type ? { type: m.reference_type, id: m.reference_id } : null,
      note: m.note,
      actor: { type: m.actor_type, id: m.actor_id, name: m.actor_name },
      createdAt: m.created_at,
      changes: lines.map((l) => ({
        sku: l.sku,
        inventoryItemId: l.inventory_item_id,
        locationId: l.location_id,
        state: l.state,
        delta: l.delta,
        quantityAfter: l.quantity_after,
      })),
    };
  }

  async listMovements(q: {
    page: number;
    pageSize: number;
    sku?: string;
    locationId?: string;
    action?: string;
    referenceType?: string;
    referenceId?: string;
  }): Promise<Page<Awaited<ReturnType<InventoryService['getMovement']>>>> {
    let query = this.db.selectFrom('inventory_movements');
    if (q.action) query = query.where('action', '=', q.action);
    if (q.referenceType) query = query.where('reference_type', '=', q.referenceType);
    if (q.referenceId) query = query.where('reference_id', '=', q.referenceId);
    if (q.sku || q.locationId) {
      query = query.where('id', 'in', (eb) => {
        let sub = eb
          .selectFrom('inventory_ledger')
          .innerJoin('inventory_items', 'inventory_items.id', 'inventory_ledger.inventory_item_id')
          .innerJoin('variants', 'variants.id', 'inventory_items.variant_id')
          .select('inventory_ledger.movement_id');
        if (q.sku) sub = sub.where('variants.sku', '=', q.sku);
        if (q.locationId) sub = sub.where('inventory_ledger.location_id', '=', q.locationId);
        return sub;
      });
    }
    const [rows, count] = await Promise.all([
      query
        .select('id')
        .orderBy('created_at', 'desc')
        .orderBy('id', 'desc')
        .limit(q.pageSize)
        .offset((q.page - 1) * q.pageSize)
        .execute(),
      query.select((eb) => eb.fn.countAll<number>().as('n')).executeTakeFirstOrThrow(),
    ]);
    const data = await Promise.all(rows.map((r) => this.getMovement(r.id)));
    return { data, page: q.page, pageSize: q.pageSize, total: Number(count.n) };
  }

  // ---------------------------------------------------------------- queries

  /** One row per SKU x location. */
  async levels(q: { page: number; pageSize: number; q?: string; locationId?: string; availableBelow?: number }) {
    let query = this.db
      .selectFrom('inventory_levels')
      .innerJoin('inventory_items', 'inventory_items.id', 'inventory_levels.inventory_item_id')
      .innerJoin('variants', 'variants.id', 'inventory_items.variant_id')
      .innerJoin('products', 'products.id', 'variants.product_id')
      .innerJoin('locations', 'locations.id', 'inventory_levels.location_id');
    if (q.locationId) query = query.where('inventory_levels.location_id', '=', q.locationId);
    if (q.availableBelow !== undefined) query = query.where('inventory_levels.available', '<', q.availableBelow);
    if (q.q) {
      const like = `%${q.q}%`;
      query = query.where((eb) =>
        eb.or([eb('variants.sku', 'like', like), eb('products.name', 'like', like), eb('products.code', 'like', like)]),
      );
    }
    const [rows, count] = await Promise.all([
      query
        .select([
          'inventory_levels.inventory_item_id',
          'inventory_levels.location_id',
          'inventory_levels.available',
          'inventory_levels.on_hand',
          'inventory_levels.committed',
          'inventory_levels.incoming',
          'inventory_levels.unavailable',
          'inventory_levels.updated_at',
          'variants.sku',
          'variants.title as variant_title',
          'products.id as product_id',
          'products.name as product_name',
          'locations.code as location_code',
          'locations.name as location_name',
        ])
        .orderBy('variants.sku')
        .orderBy('locations.priority', 'desc')
        .orderBy('locations.code')
        .limit(q.pageSize)
        .offset((q.page - 1) * q.pageSize)
        .execute(),
      query.select((eb) => eb.fn.countAll<number>().as('n')).executeTakeFirstOrThrow(),
    ]);
    return {
      data: rows.map((r) => ({
        inventoryItemId: r.inventory_item_id,
        sku: r.sku,
        variantTitle: r.variant_title,
        product: { id: r.product_id, name: r.product_name },
        location: { id: r.location_id, code: r.location_code, name: r.location_name },
        ...levelView(r),
        updatedAt: r.updated_at,
      })),
      page: q.page,
      pageSize: q.pageSize,
      total: Number(count.n),
    };
  }

  /** Multi-location summary for one SKU: per-location levels plus totals. */
  async bySku(sku: string) {
    const item = await this.db
      .selectFrom('inventory_items')
      .innerJoin('variants', 'variants.id', 'inventory_items.variant_id')
      .select([
        'inventory_items.id',
        'inventory_items.tracked',
        'inventory_items.unit_cost',
        'inventory_items.cost_currency',
        'variants.id as variant_id',
        'variants.sku',
        'variants.product_id',
      ])
      .where('variants.sku', '=', sku)
      .executeTakeFirst();
    if (!item) throw notFound('SKU');
    const rows = await this.db
      .selectFrom('inventory_levels')
      .innerJoin('locations', 'locations.id', 'inventory_levels.location_id')
      .selectAll('inventory_levels')
      .select(['locations.code', 'locations.name', 'locations.priority'])
      .where('inventory_item_id', '=', item.id)
      .orderBy('locations.priority', 'desc')
      .orderBy('locations.code')
      .execute();
    const locations = rows.map((r) => ({
      location: { id: r.location_id, code: r.code, name: r.name, priority: r.priority },
      ...levelView(r),
    }));
    const totals = { available: 0, onHand: 0, committed: 0, incoming: 0, unavailable: 0 };
    for (const l of locations) for (const k of Object.keys(totals) as Array<keyof typeof totals>) totals[k] += l[k];
    return {
      inventoryItemId: item.id,
      sku: item.sku,
      variantId: item.variant_id,
      productId: item.product_id,
      tracked: toBool(item.tracked),
      unitCost: item.unit_cost === null ? null : String(Number(item.unit_cost)),
      costCurrency: item.cost_currency,
      totals,
      locations,
    };
  }

  /** Totals per variant, for product views. */
  async totalsForVariants(variantIds: string[]) {
    if (!variantIds.length) return new Map<string, { available: number; onHand: number }>();
    const rows = await this.db
      .selectFrom('inventory_items')
      .leftJoin('inventory_levels', 'inventory_levels.inventory_item_id', 'inventory_items.id')
      .select((eb) => [
        'inventory_items.variant_id',
        'inventory_items.id',
        eb.fn.coalesce(eb.fn.sum<number>('inventory_levels.available'), sql<number>`0`).as('available'),
        eb.fn.coalesce(eb.fn.sum<number>('inventory_levels.on_hand'), sql<number>`0`).as('on_hand'),
      ])
      .where('inventory_items.variant_id', 'in', variantIds)
      .groupBy(['inventory_items.variant_id', 'inventory_items.id'])
      .execute();
    return new Map(
      rows.map((r) => [
        r.variant_id,
        { inventoryItemId: r.id, available: Number(r.available), onHand: Number(r.on_hand) },
      ]),
    );
  }

  async updateItem(actor: Actor, id: string, dto: { tracked?: boolean; unitCost?: string | null; costCurrency?: string | null }) {
    const item = await this.db.selectFrom('inventory_items').selectAll().where('id', '=', id).executeTakeFirst();
    if (!item) throw notFound('Inventory item');
    await this.db
      .updateTable('inventory_items')
      .set({
        ...(dto.tracked !== undefined && { tracked: dto.tracked ? 1 : 0 }),
        ...(dto.unitCost !== undefined && { unit_cost: dto.unitCost }),
        ...(dto.costCurrency !== undefined && { cost_currency: dto.costCurrency }),
        updated_at: new Date(),
      })
      .where('id', '=', id)
      .execute();
    await this.audit.record(actor, { action: 'inventory.item_updated', entityType: 'inventory_item', entityId: id, changes: dto });
    const v = await this.db.selectFrom('variants').select('sku').where('id', '=', item.variant_id).executeTakeFirstOrThrow();
    return this.bySku(v.sku);
  }

  /**
   * Recompute every level from the ledger and check the state invariant.
   * Any mismatch means a level was changed outside a business action.
   */
  async verify() {
    const sums = await this.db
      .selectFrom('inventory_ledger')
      .select((eb) => ['inventory_item_id', 'location_id', 'state', eb.fn.sum<number>('delta').as('total')])
      .groupBy(['inventory_item_id', 'location_id', 'state'])
      .execute();
    const expected = new Map<Key, Quantities>();
    for (const s of sums) {
      const k = keyOf(s.inventory_item_id, s.location_id);
      const q = expected.get(k) ?? emptyQuantities();
      q[s.state as State] = Number(s.total);
      expected.set(k, q);
    }
    const levels = await this.db.selectFrom('inventory_levels').selectAll().execute();
    const mismatches: unknown[] = [];
    for (const l of levels) {
      const k = keyOf(l.inventory_item_id, l.location_id);
      const exp = expected.get(k) ?? emptyQuantities();
      const actual: Quantities = {
        available: l.available,
        on_hand: l.on_hand,
        committed: l.committed,
        incoming: l.incoming,
        unavailable: l.unavailable,
      };
      const diffStates = STATES.filter((s) => exp[s] !== actual[s]);
      const invariantOk = actual.on_hand === actual.available + actual.committed + actual.unavailable;
      if (diffStates.length || !invariantOk) {
        mismatches.push({
          inventoryItemId: l.inventory_item_id,
          locationId: l.location_id,
          fromLedger: exp,
          actual,
          invariantOk,
        });
      }
      expected.delete(k);
    }
    for (const [k, exp] of expected) {
      const [itemId, locationId] = k.split('|');
      mismatches.push({ inventoryItemId: itemId, locationId, fromLedger: exp, actual: null, invariantOk: false });
    }
    return { ok: mismatches.length === 0, checkedLevels: levels.length, mismatches };
  }
}

function emptyLevel() {
  return { available: 0, on_hand: 0, committed: 0, incoming: 0, unavailable: 0 };
}
