import { HttpStatus, Inject, Injectable } from '@nestjs/common';
import { sql } from 'kysely';
import type { Actor } from '../auth/actor.js';
import { AuditService, type Executor } from '../audit/audit.service.js';
import { ApiError, conflict, invalid, notFound } from '../common/errors.js';
import { newId } from '../common/ids.js';
import type { Page } from '../common/pagination.js';
import { DATABASE, type Database } from '../db/database.js';
import type { PurchaseOrdersTable, SuppliersTable } from '../db/schema.js';
import { InventoryService } from '../inventory/inventory.service.js';
import { formatMoney, parseMoney } from '../pricing/money.js';

export const PO_STATUSES = ['draft', 'ordered', 'partially_received', 'received', 'cancelled'] as const;
export type PoStatus = (typeof PO_STATUSES)[number];
const OPEN: readonly string[] = ['ordered', 'partially_received'];

const versionConflict = () =>
  new ApiError(HttpStatus.CONFLICT, 'version_conflict', 'The purchase order was changed by someone else. Reload and apply your changes again.');

export interface SupplierInput {
  code?: string;
  name?: string;
  contactName?: string | null;
  email?: string | null;
  phone?: string | null;
  address?: string | null;
  currency?: string;
  leadTimeDays?: number | null;
  note?: string | null;
}

export interface LineInput {
  /** Existing line (updates); omit for a new line. */
  id?: string;
  sku: string;
  quantity: number;
  unitCost?: string | null;
}

function supplierView(s: SuppliersTable) {
  return {
    id: s.id,
    code: s.code,
    name: s.name,
    contactName: s.contact_name,
    email: s.email,
    phone: s.phone,
    address: s.address,
    currency: s.currency,
    leadTimeDays: s.lead_time_days,
    note: s.note,
    archivedAt: s.archived_at,
    createdAt: s.created_at,
    updatedAt: s.updated_at,
  };
}

function dateOnly(d: string | Date | null): string | null {
  if (!d) return null;
  return typeof d === 'string' ? d.slice(0, 10) : d.toISOString().slice(0, 10);
}

/**
 * Purchasing (v2.6): suppliers and purchase orders - where stock comes from.
 * Documents only (no payables, payments, invoices or tax; unit costs are
 * recorded for later reporting). Stock goes through the ledger only:
 * ordering records the open quantity as incoming at the receiving warehouse,
 * each delivery is a "receive" movement turning incoming into on-hand stock,
 * cancelling releases what has not arrived. Receiving more than is open
 * needs the order changed first.
 */
@Injectable()
export class PurchasingService {
  constructor(
    @Inject(DATABASE) private readonly db: Database,
    private readonly inventory: InventoryService,
    private readonly audit: AuditService,
  ) {}

  // ------------------------------------------------------------ suppliers

  async listSuppliers(q: { page: number; pageSize: number; q?: string; includeArchived?: boolean }): Promise<Page<unknown>> {
    let query = this.db.selectFrom('suppliers');
    if (!q.includeArchived) query = query.where('archived_at', 'is', null);
    if (q.q) {
      const like = `%${q.q.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
      query = query.where((eb) => eb.or([eb('name', 'like', like), eb('code', 'like', like), eb('contact_name', 'like', like)]));
    }
    const [rows, count] = await Promise.all([
      query.selectAll().orderBy('name').limit(q.pageSize).offset((q.page - 1) * q.pageSize).execute(),
      query.select((eb) => eb.fn.countAll<number>().as('n')).executeTakeFirstOrThrow(),
    ]);
    return { data: rows.map(supplierView), page: q.page, pageSize: q.pageSize, total: Number(count.n) };
  }

  private async supplier(id: string, executor: Executor = this.db) {
    const s = await executor.selectFrom('suppliers').selectAll().where('id', '=', id).executeTakeFirst();
    if (!s) throw notFound('Supplier');
    return s;
  }

  async getSupplier(id: string) {
    return supplierView(await this.supplier(id));
  }

  private supplierFields(dto: SupplierInput) {
    const out: Record<string, unknown> = {};
    const text = (v: string | null | undefined, n: number) => (v === null ? null : (v ?? '').trim().slice(0, n) || null);
    if (dto.name !== undefined) {
      if (!dto.name.trim()) throw invalid('name is required');
      out.name = dto.name.trim().slice(0, 255);
    }
    if (dto.contactName !== undefined) out.contact_name = text(dto.contactName, 128);
    if (dto.email !== undefined) out.email = text(dto.email, 255);
    if (dto.phone !== undefined) out.phone = text(dto.phone, 64);
    if (dto.address !== undefined) out.address = text(dto.address, 2000);
    if (dto.note !== undefined) out.note = text(dto.note, 5000);
    if (dto.currency !== undefined) {
      const c = String(dto.currency).toUpperCase();
      if (!/^[A-Z]{3}$/.test(c)) throw invalid('currency must be a 3-letter ISO code');
      out.currency = c;
    }
    if (dto.leadTimeDays !== undefined) {
      if (dto.leadTimeDays !== null && (!Number.isInteger(dto.leadTimeDays) || dto.leadTimeDays < 0 || dto.leadTimeDays > 3650)) throw invalid('leadTimeDays must be a whole number of days');
      out.lead_time_days = dto.leadTimeDays;
    }
    return out;
  }

  async createSupplier(actor: Actor, dto: SupplierInput & { code: string; name: string; currency: string }) {
    // The DTO inherits @IsOptional from the update shape, so check here (was a database error).
    if (!dto.currency) throw invalid('currency is required (3-letter ISO code)');
    const fields = this.supplierFields(dto);
    if (await this.db.selectFrom('suppliers').select('id').where('code', '=', dto.code).executeTakeFirst()) throw conflict(`Supplier code ${dto.code} is already used`);
    const id = newId();
    const now = new Date();
    await this.db
      .insertInto('suppliers')
      .values({ id, code: dto.code, contact_name: null, email: null, phone: null, address: null, lead_time_days: null, note: null, archived_at: null, created_at: now, updated_at: now, ...(fields as any) })
      .execute();
    await this.audit.record(actor, { action: 'supplier.created', entityType: 'supplier', entityId: id, changes: { code: dto.code, name: dto.name } });
    return this.getSupplier(id);
  }

  async updateSupplier(actor: Actor, id: string, dto: SupplierInput) {
    const before = await this.supplier(id);
    if (dto.code !== undefined && dto.code !== before.code) throw invalid('The supplier code cannot be changed');
    const fields = this.supplierFields(dto);
    await this.db.updateTable('suppliers').set({ ...fields, updated_at: new Date() }).where('id', '=', id).execute();
    await this.audit.record(actor, { action: 'supplier.updated', entityType: 'supplier', entityId: id, changes: fields });
    return this.getSupplier(id);
  }

  async setSupplierArchived(actor: Actor, id: string, archived: boolean) {
    await this.supplier(id);
    await this.db.updateTable('suppliers').set({ archived_at: archived ? new Date() : null, updated_at: new Date() }).where('id', '=', id).execute();
    await this.audit.record(actor, { action: archived ? 'supplier.archived' : 'supplier.restored', entityType: 'supplier', entityId: id });
    return this.getSupplier(id);
  }

  // ------------------------------------------------------ purchase orders

  private async po(id: string, executor: Executor = this.db, lock = false) {
    let q = executor.selectFrom('purchase_orders').selectAll().where('id', '=', id);
    if (lock) q = q.forUpdate();
    const p = await q.executeTakeFirst();
    if (!p) throw notFound('Purchase order');
    return p;
  }

  async get(id: string) {
    const p = await this.po(id);
    const [supplier, location, lines, receipts] = await Promise.all([
      this.db.selectFrom('suppliers').select(['id', 'code', 'name', 'currency']).where('id', '=', p.supplier_id).executeTakeFirst(),
      this.db.selectFrom('locations').select(['id', 'code', 'name']).where('id', '=', p.location_id).executeTakeFirst(),
      this.db
        .selectFrom('purchase_order_lines as l')
        .innerJoin('variants as v', 'v.id', 'l.variant_id')
        .innerJoin('products as pr', 'pr.id', 'v.product_id')
        .select(['l.id', 'l.variant_id', 'v.sku', 'v.title', 'pr.name as product_name', 'l.quantity', 'l.received_quantity', 'l.unit_cost', 'l.position'])
        .where('l.purchase_order_id', '=', id)
        .orderBy('l.position')
        .execute(),
      this.db.selectFrom('purchase_receipts').selectAll().where('purchase_order_id', '=', id).orderBy('received_at').execute(),
    ]);
    const receiptLines = receipts.length
      ? await this.db.selectFrom('purchase_receipt_lines').selectAll().where('receipt_id', 'in', receipts.map((r) => r.id)).execute()
      : [];
    let total = 0;
    const lineViews = lines.map((l) => {
      const cost = l.unit_cost === null ? null : formatMoney(l.unit_cost);
      if (cost !== null) total += Number(cost) * l.quantity;
      return {
        id: l.id,
        variantId: l.variant_id,
        sku: l.sku,
        title: l.title && l.title !== l.sku && l.title !== l.product_name ? `${l.product_name} - ${l.title}` : l.product_name,
        quantity: l.quantity,
        receivedQuantity: l.received_quantity,
        openQuantity: OPEN.includes(p.status) || p.status === 'draft' ? Math.max(0, l.quantity - l.received_quantity) : 0,
        unitCost: cost,
      };
    });
    return {
      id: p.id,
      number: p.number,
      status: p.status,
      supplier: supplier ?? null,
      location: location ?? null,
      currency: p.currency,
      expectedAt: dateOnly(p.expected_at),
      note: p.note,
      lockVersion: p.lock_version,
      lines: lineViews,
      totalCost: formatMoney(total.toFixed(4)),
      receipts: receipts.map((r) => ({
        id: r.id,
        movementId: r.movement_id,
        note: r.note,
        receivedAt: r.received_at,
        createdBy: r.created_by_name,
        lines: receiptLines.filter((x) => x.receipt_id === r.id).map((x) => ({ lineId: x.purchase_order_line_id, quantity: x.quantity })),
      })),
      orderedAt: p.ordered_at,
      closedAt: p.closed_at,
      createdBy: p.created_by_name,
      createdAt: p.created_at,
      updatedAt: p.updated_at,
    };
  }

  async list(q: { page: number; pageSize: number; status?: string; supplierId?: string; q?: string }): Promise<Page<unknown>> {
    let query = this.db.selectFrom('purchase_orders as p').innerJoin('suppliers as s', 's.id', 'p.supplier_id').innerJoin('locations as l', 'l.id', 'p.location_id');
    if (q.status === 'open') query = query.where('p.status', 'in', [...OPEN]);
    else if (q.status) query = query.where('p.status', '=', q.status);
    if (q.supplierId) query = query.where('p.supplier_id', '=', q.supplierId);
    if (q.q) {
      const like = `%${q.q.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
      query = query.where((eb) =>
        eb.or([
          eb('p.number', 'like', like),
          eb('s.name', 'like', like),
          eb('p.id', 'in', eb.selectFrom('purchase_order_lines as pl').innerJoin('variants as v', 'v.id', 'pl.variant_id').select('pl.purchase_order_id').where('v.sku', 'like', like)),
        ]),
      );
    }
    const [rows, count] = await Promise.all([
      query
        .select(['p.id', 'p.number', 'p.status', 'p.currency', 'p.expected_at', 'p.ordered_at', 'p.created_at', 's.id as supplier_id', 's.name as supplier_name', 'l.code as location_code'])
        .select((eb) => [
          eb.selectFrom('purchase_order_lines as x').whereRef('x.purchase_order_id', '=', 'p.id').select((e) => e.fn.sum<number>('x.quantity').as('n')).as('quantity'),
          eb.selectFrom('purchase_order_lines as x').whereRef('x.purchase_order_id', '=', 'p.id').select((e) => e.fn.sum<number>('x.received_quantity').as('n')).as('received'),
        ])
        .orderBy('p.created_at', 'desc')
        .limit(q.pageSize)
        .offset((q.page - 1) * q.pageSize)
        .execute(),
      query.select((eb) => eb.fn.countAll<number>().as('n')).executeTakeFirstOrThrow(),
    ]);
    return {
      data: rows.map((r) => ({
        id: r.id,
        number: r.number,
        status: r.status,
        supplier: { id: r.supplier_id, name: r.supplier_name },
        locationCode: r.location_code,
        currency: r.currency,
        quantity: Number(r.quantity ?? 0),
        receivedQuantity: Number(r.received ?? 0),
        expectedAt: dateOnly(r.expected_at as never),
        orderedAt: r.ordered_at,
        createdAt: r.created_at,
      })),
      page: q.page,
      pageSize: q.pageSize,
      total: Number(count.n),
    };
  }

  /** Resolve and validate lines (SKUs, quantities, costs). */
  private async resolveLines(executor: Executor, lines: LineInput[]) {
    if (lines.length > 500) throw invalid('At most 500 lines per purchase order');
    const skus = [...new Set(lines.map((l) => String(l.sku ?? '').trim()))];
    const variants = skus.length ? await executor.selectFrom('variants').select(['id', 'sku', 'status']).where('sku', 'in', skus).execute() : [];
    const errors: string[] = [];
    const out = lines.map((l, i) => {
      const v = variants.find((x) => x.sku === String(l.sku ?? '').trim());
      if (!v) errors.push(`lines[${i}]: unknown SKU ${l.sku}`);
      if (!Number.isInteger(l.quantity) || l.quantity < 1) errors.push(`lines[${i}]: quantity must be a whole number of at least 1`);
      let cost: string | null = null;
      if (l.unitCost !== undefined && l.unitCost !== null && l.unitCost !== '') {
        cost = parseMoney(l.unitCost);
        if (cost === null) errors.push(`lines[${i}]: unitCost "${l.unitCost}" is not an amount`);
      }
      return { id: l.id, variantId: v?.id ?? '', sku: v?.sku ?? l.sku, quantity: l.quantity, unitCost: cost };
    });
    if (new Set(out.map((l) => l.variantId)).size !== out.length && !errors.length) errors.push('A SKU is listed twice; put the whole quantity on one line');
    if (errors.length) throw invalid('Invalid lines', errors);
    return out;
  }

  private async nextNumber(executor: Executor) {
    const day = new Date().toISOString().slice(2, 10).replace(/-/g, '');
    const prefix = `PO-${day}-`;
    const last = await executor.selectFrom('purchase_orders').select('number').where('number', 'like', `${prefix}%`).orderBy('number', 'desc').executeTakeFirst();
    const n = last ? Number(last.number.slice(prefix.length)) + 1 : 1;
    return `${prefix}${String(n).padStart(3, '0')}`;
  }

  private async location(executor: Executor, id?: string | null) {
    if (id) {
      const l = await executor.selectFrom('locations').select(['id', 'archived_at']).where('id', '=', id).executeTakeFirst();
      if (!l || l.archived_at) throw invalid('Unknown warehouse');
      return l.id;
    }
    const l = await executor.selectFrom('locations').select('id').where('archived_at', 'is', null).orderBy('priority', 'desc').orderBy('code').executeTakeFirst();
    if (!l) throw invalid('Create a warehouse (location) first');
    return l.id;
  }

  async create(actor: Actor, dto: { supplierId: string; locationId?: string | null; currency?: string; expectedAt?: string | null; note?: string | null; lines?: LineInput[] }) {
    let id = '';
    for (let attempt = 1; ; attempt++) {
      try {
        id = await this.db.transaction().execute(async (trx) => {
          const s = await this.supplier(dto.supplierId, trx);
          if (s.archived_at) throw invalid('The supplier is archived');
          const currency = (dto.currency ?? s.currency).toUpperCase();
          if (!/^[A-Z]{3}$/.test(currency)) throw invalid('currency must be a 3-letter ISO code');
          const lines = await this.resolveLines(trx, dto.lines ?? []);
          const poId = newId();
          const now = new Date();
          await trx
            .insertInto('purchase_orders')
            .values({
              id: poId,
              number: await this.nextNumber(trx),
              supplier_id: s.id,
              location_id: await this.location(trx, dto.locationId),
              currency,
              status: 'draft',
              expected_at: dto.expectedAt ? this.checkDate(dto.expectedAt) : null,
              note: dto.note?.trim() || null,
              lock_version: 1,
              ordered_at: null,
              closed_at: null,
              created_by_name: actor.name,
              created_at: now,
              updated_at: now,
            })
            .execute();
          if (lines.length) {
            await trx
              .insertInto('purchase_order_lines')
              .values(lines.map((l, i) => ({ id: newId(), purchase_order_id: poId, variant_id: l.variantId, quantity: l.quantity, received_quantity: 0, unit_cost: l.unitCost, position: i + 1 })))
              .execute();
          }
          await this.audit.record(actor, { action: 'purchase_order.created', entityType: 'purchase_order', entityId: poId, changes: { supplierId: s.id, lines: lines.length } }, trx);
          return poId;
        });
        break;
      } catch (e) {
        if ((e as { code?: string }).code === 'ER_DUP_ENTRY' && attempt < 5) continue;
        throw e;
      }
    }
    return this.get(id);
  }

  private checkDate(d: string) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(d) || Number.isNaN(Date.parse(d))) throw invalid('expectedAt must be a date (YYYY-MM-DD)');
    return d;
  }

  private async incoming(trx: Executor, actor: Actor, po: PurchaseOrdersTable, lines: Array<{ variantId: string; quantity: number }>, note: string) {
    const moves = await this.stockLines(trx, lines.filter((l) => l.quantity !== 0), po.location_id);
    if (!moves.length) return;
    await this.inventory.moveInTransaction(trx, actor, {
      action: 'incoming',
      reason: 'purchase_order',
      reference: { type: 'purchase_order', id: po.id },
      note: `${po.number}: ${note}`,
      lines: moves,
    });
  }

  /** Inventory lines for tracked items; untracked items have no stock to book. */
  private async stockLines(trx: Executor, lines: Array<{ variantId: string; quantity: number }>, locationId: string) {
    if (!lines.length) return [];
    const items = await trx.selectFrom('inventory_items').select(['id', 'variant_id', 'tracked']).where('variant_id', 'in', lines.map((l) => l.variantId)).execute();
    return lines
      .map((l) => ({ item: items.find((i) => i.variant_id === l.variantId), quantity: l.quantity }))
      .filter((x) => x.item?.tracked)
      .map((x) => ({ inventoryItemId: x.item!.id, locationId, quantity: x.quantity }));
  }

  /**
   * Edit a purchase order. Draft: everything, lines replaced. Ordered: the
   * expected date, note and lines - a quantity change books the difference
   * as incoming (never below what has arrived), new lines become incoming,
   * lines can be removed only if nothing of them arrived.
   */
  async update(actor: Actor, id: string, lockVersion: number, dto: { locationId?: string; currency?: string; expectedAt?: string | null; note?: string | null; lines?: LineInput[] }) {
    await this.db.transaction().execute(async (trx) => {
      const p = await this.po(id, trx, true);
      if (p.lock_version !== lockVersion) throw versionConflict();
      const draft = p.status === 'draft';
      if (!draft && !OPEN.includes(p.status)) throw invalid(`A ${p.status} purchase order cannot be changed`);
      const patch: Record<string, unknown> = {};
      if (dto.locationId !== undefined && dto.locationId !== p.location_id) {
        if (!draft) throw invalid('The warehouse can only be changed on a draft');
        patch.location_id = await this.location(trx, dto.locationId);
      }
      if (dto.currency !== undefined && dto.currency.toUpperCase() !== p.currency) {
        if (!draft) throw invalid('The currency can only be changed on a draft');
        if (!/^[A-Z]{3}$/i.test(dto.currency)) throw invalid('currency must be a 3-letter ISO code');
        patch.currency = dto.currency.toUpperCase();
      }
      if (dto.expectedAt !== undefined) patch.expected_at = dto.expectedAt ? this.checkDate(dto.expectedAt) : null;
      if (dto.note !== undefined) patch.note = dto.note?.trim() || null;
      if (dto.lines) {
        const lines = await this.resolveLines(trx, dto.lines);
        const existing = await trx.selectFrom('purchase_order_lines').selectAll().where('purchase_order_id', '=', id).execute();
        if (draft) {
          await trx.deleteFrom('purchase_order_lines').where('purchase_order_id', '=', id).execute();
          if (lines.length) {
            await trx
              .insertInto('purchase_order_lines')
              .values(lines.map((l, i) => ({ id: newId(), purchase_order_id: id, variant_id: l.variantId, quantity: l.quantity, received_quantity: 0, unit_cost: l.unitCost, position: i + 1 })))
              .execute();
          }
        } else {
          const deltas: Array<{ variantId: string; quantity: number }> = [];
          for (const [i, l] of lines.entries()) {
            const old = l.id ? existing.find((e) => e.id === l.id) : existing.find((e) => e.variant_id === l.variantId);
            if (l.id && !old) throw invalid(`Line ${l.id} is not on this purchase order`);
            if (old) {
              if (old.variant_id !== l.variantId) throw invalid(`Line ${old.id}: the SKU of an ordered line cannot change; add a new line`);
              if (l.quantity < old.received_quantity) throw invalid(`${l.sku}: ${old.received_quantity} already arrived; the quantity cannot be lower`);
              deltas.push({ variantId: l.variantId, quantity: l.quantity - old.quantity });
              await trx.updateTable('purchase_order_lines').set({ quantity: l.quantity, unit_cost: l.unitCost, position: i + 1 }).where('id', '=', old.id).execute();
            } else {
              deltas.push({ variantId: l.variantId, quantity: l.quantity });
              await trx.insertInto('purchase_order_lines').values({ id: newId(), purchase_order_id: id, variant_id: l.variantId, quantity: l.quantity, received_quantity: 0, unit_cost: l.unitCost, position: i + 1 }).execute();
            }
          }
          const kept = new Set(lines.map((l) => (l.id ? l.id : existing.find((e) => e.variant_id === l.variantId)?.id)));
          for (const old of existing) {
            if (kept.has(old.id)) continue;
            if (old.received_quantity > 0) throw invalid('A line with arrived stock cannot be removed; lower its quantity to what arrived');
            deltas.push({ variantId: old.variant_id, quantity: -old.quantity });
            await trx.deleteFrom('purchase_order_lines').where('id', '=', old.id).execute();
          }
          if (!lines.length) throw invalid('An ordered purchase order needs at least one line; cancel it instead');
          await this.incoming(trx, actor, p, deltas, 'order changed');
          await this.refreshStatus(trx, id);
        }
      }
      const r = await trx
        .updateTable('purchase_orders')
        .set({ ...patch, lock_version: sql`lock_version + 1`, updated_at: new Date() })
        .where('id', '=', id)
        .where('lock_version', '=', lockVersion)
        .executeTakeFirst();
      if (Number(r.numUpdatedRows) === 0) throw versionConflict();
      await this.audit.record(actor, { action: 'purchase_order.updated', entityType: 'purchase_order', entityId: id, changes: { ...patch, lines: dto.lines?.length } }, trx);
    });
    return this.get(id);
  }

  /** Place the order: draft -> ordered; every line's quantity becomes incoming stock. */
  async order(actor: Actor, id: string, lockVersion: number) {
    await this.db.transaction().execute(async (trx) => {
      const p = await this.po(id, trx, true);
      if (p.lock_version !== lockVersion) throw versionConflict();
      if (p.status !== 'draft') throw invalid('Only a draft can be ordered');
      const lines = await trx.selectFrom('purchase_order_lines').select(['variant_id', 'quantity']).where('purchase_order_id', '=', id).execute();
      if (!lines.length) throw invalid('Add at least one line first');
      const s = await this.supplier(p.supplier_id, trx);
      if (s.archived_at) throw invalid('The supplier is archived');
      await this.incoming(trx, actor, p, lines.map((l) => ({ variantId: l.variant_id, quantity: l.quantity })), 'ordered');
      await trx.updateTable('purchase_orders').set({ status: 'ordered', ordered_at: new Date(), lock_version: sql`lock_version + 1`, updated_at: new Date() }).where('id', '=', id).execute();
      await this.audit.record(actor, { action: 'purchase_order.ordered', entityType: 'purchase_order', entityId: id, changes: { lines: lines.length } }, trx);
    });
    return this.get(id);
  }

  /**
   * Record a delivery (part or all of the open quantities). One "receive"
   * movement turns incoming into on-hand stock; if incoming was lowered by
   * hand meanwhile, the rest is received directly. Receiving more than is
   * still open needs the order changed first.
   */
  async receive(actor: Actor, id: string, dto: { lines: Array<{ lineId?: string; sku?: string; quantity: number }>; note?: string | null; receivedAt?: string | null }) {
    if (!dto.lines?.length) throw invalid('Give at least one line');
    let receiptId = '';
    await this.db.transaction().execute(async (trx) => {
      const p = await this.po(id, trx, true);
      if (!OPEN.includes(p.status)) throw invalid(p.status === 'draft' ? 'Order the purchase order before receiving' : `A ${p.status} purchase order cannot receive stock`);
      const existing = await trx
        .selectFrom('purchase_order_lines as l')
        .innerJoin('variants as v', 'v.id', 'l.variant_id')
        .select(['l.id', 'l.variant_id', 'l.quantity', 'l.received_quantity', 'v.sku'])
        .where('l.purchase_order_id', '=', id)
        .execute();
      const take = new Map<string, number>();
      for (const [i, r] of dto.lines.entries()) {
        const line = r.lineId ? existing.find((e) => e.id === r.lineId) : existing.find((e) => e.sku === r.sku);
        if (!line) throw invalid(`lines[${i}]: not on this purchase order`);
        if (!Number.isInteger(r.quantity) || r.quantity < 0) throw invalid(`lines[${i}]: quantity must be a whole number`);
        take.set(line.id, (take.get(line.id) ?? 0) + r.quantity);
      }
      const receipt: Array<{ line: (typeof existing)[number]; quantity: number }> = [];
      for (const [lineId, qty] of take) {
        if (!qty) continue;
        const line = existing.find((e) => e.id === lineId)!;
        const open = line.quantity - line.received_quantity;
        if (qty > open) throw invalid(`${line.sku}: only ${open} still to arrive; change the order to receive more`, { sku: line.sku, open });
        receipt.push({ line, quantity: qty });
      }
      if (!receipt.length) throw invalid('Nothing to receive');
      // Split each line into what incoming still covers and the rest.
      const items = await this.stockLines(trx, receipt.map((r) => ({ variantId: r.line.variant_id, quantity: r.quantity })), p.location_id);
      const levels = items.length
        ? await trx.selectFrom('inventory_levels').select(['inventory_item_id', 'incoming']).where('location_id', '=', p.location_id).where('inventory_item_id', 'in', items.map((i) => i.inventoryItemId)).execute()
        : [];
      const fromIncoming: typeof items = [];
      const direct: typeof items = [];
      for (const it of items) {
        const inc = Math.max(0, Number(levels.find((l) => l.inventory_item_id === it.inventoryItemId)?.incoming ?? 0));
        const a = Math.min(inc, it.quantity);
        if (a > 0) fromIncoming.push({ ...it, quantity: a });
        if (it.quantity - a > 0) direct.push({ ...it, quantity: it.quantity - a });
      }
      receiptId = newId();
      const note = `${p.number}: received${dto.note ? ` - ${dto.note}` : ''}`;
      let movementId: string | null = null;
      if (fromIncoming.length) {
        movementId = await this.inventory.moveInTransaction(trx, actor, { action: 'receive', reason: 'received', fromIncoming: true, reference: { type: 'purchase_order', id }, note, lines: fromIncoming });
      }
      if (direct.length) {
        const m = await this.inventory.moveInTransaction(trx, actor, { action: 'receive', reason: 'received', reference: { type: 'purchase_order', id }, note, lines: direct });
        movementId ??= m;
      }
      const at = dto.receivedAt ? new Date(dto.receivedAt) : new Date();
      if (Number.isNaN(at.getTime())) throw invalid('receivedAt is not a date');
      await trx.insertInto('purchase_receipts').values({ id: receiptId, purchase_order_id: id, movement_id: movementId, note: dto.note?.trim() || null, received_at: at, created_by_name: actor.name, created_at: new Date() }).execute();
      await trx.insertInto('purchase_receipt_lines').values(receipt.map((r) => ({ receipt_id: receiptId, purchase_order_line_id: r.line.id, quantity: r.quantity }))).execute();
      for (const r of receipt) {
        await trx.updateTable('purchase_order_lines').set({ received_quantity: r.line.received_quantity + r.quantity }).where('id', '=', r.line.id).execute();
      }
      await this.refreshStatus(trx, id);
      await trx.updateTable('purchase_orders').set({ lock_version: sql`lock_version + 1`, updated_at: new Date() }).where('id', '=', id).execute();
      await this.audit.record(actor, { action: 'purchase_order.received', entityType: 'purchase_order', entityId: id, changes: { receiptId, lines: receipt.map((r) => ({ sku: r.line.sku, quantity: r.quantity })) } }, trx);
    });
    return this.get(id);
  }

  /** ordered / partially_received / received from the line quantities. */
  private async refreshStatus(trx: Executor, id: string) {
    const lines = await trx.selectFrom('purchase_order_lines').select(['quantity', 'received_quantity']).where('purchase_order_id', '=', id).execute();
    const done = lines.length > 0 && lines.every((l) => l.received_quantity >= l.quantity);
    const any = lines.some((l) => l.received_quantity > 0);
    await trx
      .updateTable('purchase_orders')
      .set({ status: done ? 'received' : any ? 'partially_received' : 'ordered', closed_at: done ? new Date() : null })
      .where('id', '=', id)
      .execute();
  }

  /** Cancel: nothing more will arrive. What has not arrived leaves incoming; received stock stays. */
  async cancel(actor: Actor, id: string, note?: string | null) {
    await this.db.transaction().execute(async (trx) => {
      const p = await this.po(id, trx, true);
      if (p.status !== 'draft' && !OPEN.includes(p.status)) throw invalid(`A ${p.status} purchase order cannot be cancelled`);
      if (p.status !== 'draft') {
        const lines = await trx.selectFrom('purchase_order_lines').select(['variant_id', 'quantity', 'received_quantity']).where('purchase_order_id', '=', id).execute();
        const open = lines.map((l) => ({ variantId: l.variant_id, quantity: l.quantity - l.received_quantity })).filter((l) => l.quantity > 0);
        // Release at most what is still incoming (it may have been lowered by hand).
        const items = await this.stockLines(trx, open, p.location_id);
        const levels = items.length
          ? await trx.selectFrom('inventory_levels').select(['inventory_item_id', 'incoming']).where('location_id', '=', p.location_id).where('inventory_item_id', 'in', items.map((i) => i.inventoryItemId)).execute()
          : [];
        const release = items
          .map((it) => ({ ...it, quantity: -Math.min(it.quantity, Math.max(0, Number(levels.find((l) => l.inventory_item_id === it.inventoryItemId)?.incoming ?? 0))) }))
          .filter((it) => it.quantity < 0);
        if (release.length) {
          await this.inventory.moveInTransaction(trx, actor, { action: 'incoming', reason: 'purchase_order', reference: { type: 'purchase_order', id }, note: `${p.number}: cancelled`, lines: release });
        }
      }
      await trx.updateTable('purchase_orders').set({ status: 'cancelled', closed_at: new Date(), lock_version: sql`lock_version + 1`, updated_at: new Date(), ...(note && { note: `${p.note ? `${p.note}\n` : ''}Cancelled: ${note}`.slice(0, 5000) }) }).where('id', '=', id).execute();
      await this.audit.record(actor, { action: 'purchase_order.cancelled', entityType: 'purchase_order', entityId: id, changes: { from: p.status, note } }, trx);
    });
    return this.get(id);
  }
}
