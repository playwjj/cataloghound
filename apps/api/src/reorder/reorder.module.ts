import { Body, Controller, Get, HttpCode, Inject, Injectable, Module, Post, Put, Query } from '@nestjs/common';
import { ApiOperation, ApiProperty, ApiPropertyOptional, ApiTags } from '@nestjs/swagger';
import { Transform, Type } from 'class-transformer';
import { ArrayMaxSize, IsArray, IsBoolean, IsInt, IsOptional, IsString, Max, Min, ValidateNested } from 'class-validator';
import { sql } from 'kysely';
import { CurrentActor, type Actor } from '../auth/actor.js';
import { RequirePermissions } from '../auth/decorators.js';
import { AuditService } from '../audit/audit.service.js';
import { invalid } from '../common/errors.js';
import { PageQuery } from '../common/pagination.js';
import { ApiErrorResponses } from '../common/responses.js';
import { toBoolean } from '../common/transforms.js';
import { DATABASE, type Database } from '../db/database.js';
import { PurchasingModule } from '../purchasing/purchasing.module.js';
import { PurchasingService } from '../purchasing/purchasing.service.js';

/**
 * Reorder points (v3.2): per SKU and warehouse, the stock level at which to
 * order more. A SKU is "to reorder" when what is available plus what is
 * already on order (incoming) is at or below its reorder point. CatalogHound
 * only reminds and drafts purchase orders; a person checks and places them.
 */

class PointDto {
  @ApiProperty() @IsString() sku: string;
  @ApiProperty() @IsString() locationId: string;
  @ApiProperty({ type: 'integer', nullable: true, description: 'Reorder point; null removes it' }) @IsOptional() @IsInt() @Min(0) @Max(10_000_000) minQuantity: number | null;
  @ApiPropertyOptional({ type: 'integer', nullable: true, description: 'Quantity to order each time (default: enough to reach twice the reorder point)' })
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(10_000_000)
  reorderQuantity?: number | null;
  @ApiPropertyOptional({ type: 'string', nullable: true, description: 'Usual supplier (default: the last one it was ordered from)' }) @IsOptional() @IsString() supplierId?: string | null;
}

class PointsDto {
  @ApiProperty({ type: [PointDto] }) @IsArray() @ArrayMaxSize(1000) @ValidateNested({ each: true }) @Type(() => PointDto) items: PointDto[];
}

class PointQuery extends PageQuery {
  @ApiPropertyOptional({ description: 'SKU, product code or name' }) @IsOptional() @IsString() q?: string;
  @ApiPropertyOptional() @IsOptional() @IsString() locationId?: string;
  @ApiPropertyOptional({ description: 'Only SKUs at or below their reorder point' }) @IsOptional() @Transform(toBoolean) @IsBoolean() below?: boolean;
}

class DraftLineDto {
  @ApiProperty() @IsString() sku: string;
  @ApiProperty() @IsString() locationId: string;
  @ApiProperty() @IsInt() @Min(1) quantity: number;
  @ApiProperty() @IsString() supplierId: string;
}

class DraftDto {
  @ApiProperty({ type: [DraftLineDto] }) @IsArray() @ArrayMaxSize(500) @ValidateNested({ each: true }) @Type(() => DraftLineDto) items: DraftLineDto[];
}

@Injectable()
export class ReorderService {
  constructor(
    @Inject(DATABASE) private readonly db: Database,
    private readonly audit: AuditService,
    private readonly purchasing: PurchasingService,
  ) {}

  private base() {
    return this.db
      .selectFrom('reorder_points as rp')
      .innerJoin('variants as v', 'v.id', 'rp.variant_id')
      .innerJoin('products as p', 'p.id', 'v.product_id')
      .innerJoin('locations as l', 'l.id', 'rp.location_id')
      .leftJoin('inventory_items as ii', 'ii.variant_id', 'v.id')
      .leftJoin('inventory_levels as il', (j) => j.onRef('il.inventory_item_id', '=', 'ii.id').onRef('il.location_id', '=', 'rp.location_id'))
      .leftJoin('suppliers as s', 's.id', 'rp.supplier_id')
      .where('v.status', '=', 'active')
      .where('p.status', '!=', 'archived');
  }

  private static readonly projected = sql<number>`COALESCE(il.available, 0) + COALESCE(il.incoming, 0)`;

  async list(q: PointQuery) {
    let query = this.base();
    if (q.locationId) query = query.where('rp.location_id', '=', q.locationId);
    if (q.q?.trim()) {
      const like = `%${q.q.trim()}%`;
      query = query.where((eb) => eb.or([eb('v.sku', 'like', like), eb('p.code', 'like', like), eb('p.name', 'like', like)]));
    }
    if (q.below) query = query.where(sql<boolean>`${ReorderService.projected} <= rp.min_quantity`);
    const [rows, count] = await Promise.all([
      query
        .select([
          'v.id as variantId',
          'v.sku',
          'p.id as productId',
          'p.code as productCode',
          'p.name as productName',
          'l.id as locationId',
          'l.name as locationName',
          'rp.min_quantity',
          'rp.reorder_quantity',
          'rp.supplier_id',
          's.name as supplierName',
          'il.available',
          'il.incoming',
          'rp.updated_at',
        ])
        .orderBy(sql`${ReorderService.projected} - rp.min_quantity`)
        .orderBy('v.sku')
        .limit(q.pageSize)
        .offset((q.page - 1) * q.pageSize)
        .execute(),
      query.select((eb) => eb.fn.countAll<number>().as('n')).executeTakeFirstOrThrow(),
    ]);
    const lastSupplier = await this.lastSuppliers(rows.map((r) => r.variantId));
    return {
      data: rows.map((r) => {
        const available = Number(r.available ?? 0);
        const incoming = Number(r.incoming ?? 0);
        const projected = available + incoming;
        const below = projected <= r.min_quantity;
        const suggested = r.reorder_quantity ?? Math.max(1, r.min_quantity * 2 - projected);
        const fallback = lastSupplier.get(r.variantId);
        return {
          variantId: r.variantId,
          sku: r.sku,
          productId: r.productId,
          productCode: r.productCode,
          productName: r.productName,
          locationId: r.locationId,
          locationName: r.locationName,
          minQuantity: r.min_quantity,
          reorderQuantity: r.reorder_quantity,
          supplierId: r.supplier_id ?? fallback?.id ?? null,
          supplierName: r.supplierName ?? fallback?.name ?? null,
          supplierFromHistory: !r.supplier_id && !!fallback,
          available,
          incoming,
          projected,
          below,
          suggestedQuantity: below ? suggested : 0,
          updatedAt: r.updated_at,
        };
      }),
      page: q.page,
      pageSize: q.pageSize,
      total: Number(count.n),
    };
  }

  /** Number of SKU × warehouse at or below their reorder point (for the to-do list). */
  async belowCount() {
    const r = await this.base()
      .where(sql<boolean>`${ReorderService.projected} <= rp.min_quantity`)
      .select((eb) => eb.fn.countAll<number>().as('n'))
      .executeTakeFirstOrThrow();
    return Number(r.n);
  }

  /** The supplier each variant was last ordered from (not cancelled orders). */
  private async lastSuppliers(variantIds: string[]) {
    const out = new Map<string, { id: string; name: string; unitCost: string | null }>();
    if (!variantIds.length) return out;
    const rows = await this.db
      .selectFrom('purchase_order_lines as pl')
      .innerJoin('purchase_orders as po', 'po.id', 'pl.purchase_order_id')
      .innerJoin('suppliers as s', 's.id', 'po.supplier_id')
      .select(['pl.variant_id', 's.id', 's.name', 'pl.unit_cost', 'po.created_at', 'po.supplier_id'])
      .where('pl.variant_id', 'in', variantIds)
      .where('po.status', '!=', 'cancelled')
      .where('s.archived_at', 'is', null)
      .orderBy('po.created_at', 'desc')
      .execute();
    for (const r of rows) if (!out.has(r.variant_id)) out.set(r.variant_id, { id: r.id, name: r.name, unitCost: r.unit_cost === null ? null : String(r.unit_cost) });
    return out;
  }

  async upsert(actor: Actor, items: PointDto[]) {
    if (!items.length) throw invalid('items must not be empty');
    const skus = [...new Set(items.map((i) => i.sku))];
    const variants = await this.db.selectFrom('variants').select(['id', 'sku']).where('sku', 'in', skus).execute();
    const bySku = new Map(variants.map((v) => [v.sku, v.id]));
    const locations = new Set((await this.db.selectFrom('locations').select('id').where('archived_at', 'is', null).execute()).map((l) => l.id));
    const supplierIds = [...new Set(items.map((i) => i.supplierId).filter((s): s is string => !!s))];
    const suppliers = new Set(supplierIds.length ? (await this.db.selectFrom('suppliers').select('id').where('id', 'in', supplierIds).execute()).map((s) => s.id) : []);
    const errors: Array<{ index: number; sku: string; message: string }> = [];
    items.forEach((i, index) => {
      if (!bySku.has(i.sku)) errors.push({ index, sku: i.sku, message: 'Unknown SKU' });
      else if (!locations.has(i.locationId)) errors.push({ index, sku: i.sku, message: 'Unknown or archived warehouse' });
      else if (i.supplierId && !suppliers.has(i.supplierId)) errors.push({ index, sku: i.sku, message: 'Unknown supplier' });
    });
    if (errors.length) throw invalid('Invalid reorder points; nothing was changed', { rows: errors });
    let set = 0;
    let removed = 0;
    await this.db.transaction().execute(async (trx) => {
      for (const i of items) {
        const variantId = bySku.get(i.sku)!;
        if (i.minQuantity === null || i.minQuantity === undefined) {
          const r = await trx.deleteFrom('reorder_points').where('variant_id', '=', variantId).where('location_id', '=', i.locationId).executeTakeFirst();
          removed += Number(r.numDeletedRows);
          continue;
        }
        const values = { min_quantity: i.minQuantity, reorder_quantity: i.reorderQuantity ?? null, supplier_id: i.supplierId ?? null, updated_at: new Date() };
        await trx
          .insertInto('reorder_points')
          .values({ variant_id: variantId, location_id: i.locationId, ...values })
          .onDuplicateKeyUpdate(values)
          .execute();
        set++;
      }
      await this.audit.record(actor, { action: 'reorder_points.updated', entityType: 'reorder_point', changes: { set, removed, items: items.slice(0, 50) } }, trx);
    });
    return { set, removed };
  }

  /**
   * Draft purchase orders for the given lines: one per supplier and receiving
   * warehouse, at the last unit cost paid to that supplier. Nothing is ordered:
   * the drafts are checked and placed on the purchasing page.
   */
  async draftPurchaseOrders(actor: Actor, items: DraftLineDto[]) {
    if (!items.length) throw invalid('items must not be empty');
    const groups = new Map<string, DraftLineDto[]>();
    for (const i of items) {
      const k = `${i.supplierId}|${i.locationId}`;
      groups.set(k, [...(groups.get(k) ?? []), i]);
    }
    const variants = await this.db.selectFrom('variants').select(['id', 'sku']).where('sku', 'in', items.map((i) => i.sku)).execute();
    const idBySku = new Map(variants.map((v) => [v.sku, v.id]));
    const costs = await this.db
      .selectFrom('purchase_order_lines as pl')
      .innerJoin('purchase_orders as po', 'po.id', 'pl.purchase_order_id')
      .select(['pl.variant_id', 'po.supplier_id', 'pl.unit_cost'])
      .where('pl.variant_id', 'in', variants.map((v) => v.id).concat(['-']))
      .where('po.status', '!=', 'cancelled')
      .where('pl.unit_cost', 'is not', null)
      .orderBy('po.created_at', 'desc')
      .execute();
    const created: Array<{ id: string; number: string; supplierId: string; lines: number }> = [];
    for (const [k, lines] of groups) {
      const [supplierId, locationId] = k.split('|') as [string, string];
      const merged = new Map<string, number>();
      for (const l of lines) merged.set(l.sku, (merged.get(l.sku) ?? 0) + l.quantity);
      const po = await this.purchasing.create(actor, {
        supplierId,
        locationId,
        note: 'Drafted from reorder alerts',
        lines: [...merged].map(([sku, quantity]) => {
          const cost = costs.find((c) => c.variant_id === idBySku.get(sku) && c.supplier_id === supplierId);
          return { sku, quantity, unitCost: cost ? String(cost.unit_cost) : null };
        }),
      });
      created.push({ id: (po as { id: string }).id, number: (po as { number: string }).number, supplierId, lines: merged.size });
    }
    return { purchaseOrders: created };
  }
}

@ApiTags('reorder')
@ApiErrorResponses()
@Controller()
export class ReorderController {
  constructor(private readonly reorder: ReorderService) {}

  @Get('reorder-points')
  @RequirePermissions('inventory.read')
  @ApiOperation({ summary: 'Reorder points with current stock; below=true lists only the SKUs to reorder (alerts)' })
  list(@Query() q: PointQuery) {
    return this.reorder.list(q);
  }

  @Put('reorder-points')
  @RequirePermissions('inventory.write')
  @ApiOperation({ summary: 'Set or remove (minQuantity null) reorder points, all or nothing' })
  set(@CurrentActor() actor: Actor, @Body() dto: PointsDto) {
    return this.reorder.upsert(actor, dto.items);
  }

  @Post('reorder/purchase-orders')
  @HttpCode(200)
  @RequirePermissions('purchasing.write')
  @ApiOperation({ summary: 'Draft purchase orders (one per supplier and warehouse) for SKUs to reorder; nothing is ordered until placed' })
  draft(@CurrentActor() actor: Actor, @Body() dto: DraftDto) {
    return this.reorder.draftPurchaseOrders(actor, dto.items);
  }
}

@Module({
  imports: [PurchasingModule],
  controllers: [ReorderController],
  providers: [ReorderService],
  exports: [ReorderService],
})
export class ReorderModule {}
