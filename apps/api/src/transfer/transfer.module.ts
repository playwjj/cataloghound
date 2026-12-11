import { Body, Controller, Delete, Get, HttpCode, Module, OnModuleInit, Param, Patch, Post, Query, Res, UploadedFile } from '@nestjs/common';
import type { Response } from 'express';
import { ApiBody, ApiConsumes, ApiCreatedResponse, ApiNoContentResponse, ApiOkResponse, ApiProduces, ApiProperty, ApiPropertyOptional, ApiTags } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import { Transform } from 'class-transformer';
import { ArrayMaxSize, IsArray, IsBoolean, IsIn, IsInt, IsObject, IsOptional, IsString, MaxLength, Min, ValidateNested } from 'class-validator';
import { PageQuery } from '../common/pagination.js';
import { ImportSessionView, ImportTemplateView } from '../common/responses.js';
import { ImportSessionsService } from './sessions.js';
import { SettingsModule } from '../settings/settings.module.js';
import { can, CurrentActor, type Actor } from '../auth/actor.js';
import { CatalogModule } from '../catalog/catalog.module.js';
import { ApiError, invalid } from '../common/errors.js';
import { IdempotentUpload } from '../common/idempotency.interceptor.js';
import { InventoryModule } from '../inventory/inventory.module.js';
import { JobView } from '../common/responses.js';
import { JobsService } from '../jobs/jobs.service.js';
import { PricingModule } from '../pricing/pricing.module.js';
import { HttpStatus } from '@nestjs/common';
import { ProductsCsv, type ImportPayload } from './products-csv.js';
import { InventoryCsv, PricesCsv } from './trading-csv.js';

import { ENTITIES, type Entity } from './mapping.js';
import { OrdersCsv, ShipmentsExport, TrackingCsv } from './orders-csv.js';
import { ImportRollbackService } from './rollback.js';
import { EXPORT_TEMPLATES } from './platform-export.js';
import { WRITE_PERMISSION } from './sessions.js';
import { OrdersModule } from '../orders/orders.module.js';
import { SyncModule } from '../sync/sync.module.js';
import { CollectionsModule } from '../collections/collections.module.js';
const MODES = ['upsert', 'create_only', 'update_only'] as const;
const MAX_FILE_BYTES = 50 * 1024 * 1024;

const EXPORT_ENTITIES = ['products', 'inventory', 'prices', 'shipments'] as const;
type ExportEntity = (typeof EXPORT_ENTITIES)[number];
const READ_PERMISSION: Record<ExportEntity, string> = {
  products: 'catalog.read',
  inventory: 'inventory.read',
  prices: 'catalog.read',
  shipments: 'orders.read',
};

function requirePermission(actor: Actor, permission: string) {
  if (!can(actor, permission)) {
    throw new ApiError(HttpStatus.FORBIDDEN, 'forbidden', `Missing permission ${permission}`, { missing: [permission] });
  }
}

class ImportDto {
  @ApiProperty({ enum: ENTITIES }) @IsIn(ENTITIES) entity!: Entity;
  @ApiPropertyOptional({ enum: MODES, default: 'upsert', description: 'products only' })
  @IsOptional()
  @IsIn(MODES)
  mode?: (typeof MODES)[number];
  @ApiPropertyOptional({ description: 'Validate and report without saving' })
  @IsOptional()
  @Transform(({ value }) => value === true || value === 'true' || value === '1')
  @IsBoolean()
  dryRun?: boolean;
}

class ExportDto {
  @ApiProperty({ enum: EXPORT_ENTITIES, description: 'shipments: order lines still to ship (fill in tracking, import back as tracking)' })
  @IsIn(EXPORT_ENTITIES)
  entity!: ExportEntity;
  @ApiPropertyOptional({
    type: 'object',
    additionalProperties: { type: 'string' },
    description: 'products: {status, categoryId, collectionId}; inventory: {locationId}; prices: {currency}; shipments: {connectionId}',
  })
  @IsOptional()
  @IsObject()
  filters?: Record<string, string>;
  @ApiPropertyOptional({ enum: ['csv', 'xlsx'], default: 'csv', description: 'xlsx: codes stored as text, an instructions sheet, column notes and dropdowns' })
  @IsOptional()
  @IsIn(['csv', 'xlsx'])
  format?: 'csv' | 'xlsx';
  @ApiPropertyOptional({ enum: EXPORT_TEMPLATES, default: 'generic', description: 'products: shopify / woocommerce = that platform\'s product CSV (always CSV)' })
  @IsOptional()
  @IsIn(EXPORT_TEMPLATES)
  template?: (typeof EXPORT_TEMPLATES)[number];
  @ApiPropertyOptional({ description: 'products with a platform template: price currency (default: library default currency)' })
  @IsOptional()
  @IsString()
  @MaxLength(3)
  currency?: string;
  @ApiPropertyOptional({ type: [String], description: 'products, generic format: columns to include ("options", "attributes" for those groups); product_code is always included' })
  @IsOptional()
  @IsArray()
  @IsString({ each: true })
  columns?: string[];
}

class PasteDto {
  @ApiProperty({ enum: ENTITIES }) @IsIn(ENTITIES) entity!: Entity;
  @ApiProperty({ description: 'Cells copied from Excel / Google Sheets (tab separated), header row included' })
  @IsString()
  @MaxLength(1_900_000)
  text!: string;
}

class SessionColumnDto {
  @ApiProperty() @IsInt() @Min(0) index!: number;
  @ApiPropertyOptional({ type: 'string', nullable: true, description: 'Field key, "option", "option_name:N" / "option_value:N", "attr:<code>", or null' })
  @IsOptional()
  @IsString()
  target?: string | null;
}

class UpdateSessionDto {
  @ApiPropertyOptional() @IsOptional() @IsInt() @Min(0) sheetIndex?: number;
  @ApiPropertyOptional({ description: '0-based row holding the column names' }) @IsOptional() @IsInt() @Min(0) headerRow?: number;
  @ApiPropertyOptional({ type: [SessionColumnDto] })
  @IsOptional()
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => SessionColumnDto)
  columns?: SessionColumnDto[];
  @ApiPropertyOptional({ type: 'string', nullable: true }) @IsOptional() @IsString() templateId?: string | null;
}

class RowsQuery extends PageQuery {
  @ApiPropertyOptional({ enum: ['all', 'errors', 'pending', 'changes'] }) @IsOptional() @IsIn(['all', 'errors', 'pending', 'changes']) filter?: string;
}

class CellEditDto {
  @ApiProperty({ description: 'Source row (0-based)' }) @IsInt() @Min(0) row!: number;
  @ApiProperty({ description: 'Source column (0-based)' }) @IsInt() @Min(0) index!: number;
  @ApiProperty() @IsString() @MaxLength(10_000) value!: string;
}

class EditRowsDto {
  @ApiProperty({ type: [CellEditDto] })
  @IsArray()
  @ArrayMaxSize(5000)
  @ValidateNested({ each: true })
  @Type(() => CellEditDto)
  edits!: CellEditDto[];
}

class RunSessionDto {
  @ApiPropertyOptional({ enum: ['all', 'pending'], default: 'all', description: 'pending: only rows not imported yet (e.g. after fixing errors)' })
  @IsOptional()
  @IsIn(['all', 'pending'])
  only?: 'all' | 'pending';
  @ApiPropertyOptional({ enum: MODES, default: 'upsert', description: 'products only' }) @IsOptional() @IsIn(MODES) mode?: (typeof MODES)[number];
}

class TemplateNameDto {
  @ApiProperty() @IsString() @MaxLength(120) name!: string;
}

class TemplateQuery {
  @ApiPropertyOptional({ enum: ENTITIES }) @IsOptional() @IsIn(ENTITIES) entity?: string;
}

class ErrorFileQuery {
  @ApiPropertyOptional({ enum: ['xlsx', 'csv'], default: 'xlsx' }) @IsOptional() @IsIn(['xlsx', 'csv']) format?: 'xlsx' | 'csv';
}

const FILTER_KEYS: Record<ExportEntity, string[]> = {
  products: ['status', 'categoryId', 'collectionId'],
  inventory: ['locationId'],
  prices: ['currency'],
  shipments: ['connectionId'],
};

/** CSV import and export. Both run as background jobs; poll /v1/jobs/{id}. */
@ApiTags('import-export')
@Controller()
export class TransferController {
  constructor(
    private readonly jobs: JobsService,
    private readonly rollback: ImportRollbackService,
  ) {}

  @Post('imports')
  @ApiCreatedResponse({ type: JobView })
  @ApiConsumes('multipart/form-data')
  @ApiBody({
    schema: {
      type: 'object',
      required: ['file', 'entity'],
      properties: {
        file: { type: 'string', format: 'binary' },
        entity: { type: 'string', enum: [...ENTITIES] },
        mode: { type: 'string', enum: [...MODES] },
        dryRun: { type: 'boolean' },
      },
    },
  })
  @IdempotentUpload('file', { limits: { fileSize: MAX_FILE_BYTES } })
  async import(
    @CurrentActor() actor: Actor,
    @UploadedFile() file: { originalname: string; size: number; buffer: Buffer } | undefined,
    @Body() dto: ImportDto,
  ) {
    requirePermission(actor, WRITE_PERMISSION[dto.entity]);
    if (!file) throw invalid('Missing file field "file"');
    if (!file.size) throw invalid('The file is empty');
    const fileKey = await this.jobs.saveFile('imports', file.originalname || `${dto.entity}.csv`, file.buffer);
    const payload: ImportPayload = {
      fileKey,
      filename: file.originalname,
      mode: dto.mode ?? 'upsert',
      dryRun: !!dto.dryRun,
    };
    return this.jobs.enqueue(actor, `import.${dto.entity}`, payload, { fileKey });
  }

  @Post('exports')
  @ApiCreatedResponse({ type: JobView })
  async export(@CurrentActor() actor: Actor, @Body() dto: ExportDto) {
    requirePermission(actor, READ_PERMISSION[dto.entity]);
    const filters: Record<string, string> = {};
    for (const [k, v] of Object.entries(dto.filters ?? {})) {
      if (!FILTER_KEYS[dto.entity].includes(k)) throw invalid(`Unknown filter ${k} for ${dto.entity}`);
      if (v !== undefined && v !== null && v !== '') filters[k] = String(v);
    }
    if (dto.template && dto.template !== 'generic' && dto.entity !== 'products') throw invalid('Platform templates are for product exports');
    return this.jobs.enqueue(actor, `export.${dto.entity}`, {
      ...filters,
      ...(dto.format === 'xlsx' && (!dto.template || dto.template === 'generic') && { format: 'xlsx' }),
      ...(dto.template && dto.template !== 'generic' && { template: dto.template }),
      ...(dto.currency && { currency: dto.currency.toUpperCase() }),
      ...(dto.columns?.length && { columns: dto.columns }),
    });
  }

  /**
   * Roll back a finished import (once): stock movements reversed through the
   * ledger, prices restored, imported orders cancelled, created products
   * archived. Runs as a job.
   */
  @Post('imports/:jobId/rollback')
  @ApiCreatedResponse({ type: JobView })
  rollbackImport(@CurrentActor() actor: Actor, @Param('jobId') jobId: string) {
    return this.rollback.request(actor, jobId);
  }
}

/**
 * File channel (v2.2): upload a spreadsheet (.xlsx / .csv) or paste cells,
 * map its columns (guessed, or a saved template), check every row online,
 * fix cells, then import - only the rows not imported yet, if you like.
 */
@ApiTags('import-export')
@Controller()
export class ImportSessionsController {
  constructor(private readonly sessions: ImportSessionsService) {}

  @Post('imports/sessions')
  @ApiCreatedResponse({ type: ImportSessionView })
  @ApiConsumes('multipart/form-data')
  @ApiBody({
    schema: {
      type: 'object',
      required: ['file', 'entity'],
      properties: { file: { type: 'string', format: 'binary', description: '.xlsx or .csv' }, entity: { type: 'string', enum: [...ENTITIES] } },
    },
  })
  @IdempotentUpload('file', { limits: { fileSize: MAX_FILE_BYTES } })
  create(
    @CurrentActor() actor: Actor,
    @UploadedFile() file: { originalname: string; size: number; buffer: Buffer } | undefined,
    @Body() dto: { entity: string },
  ) {
    if (!(ENTITIES as readonly string[]).includes(dto.entity)) throw invalid(`entity must be one of ${ENTITIES.join(', ')}`);
    if (!file?.size) throw invalid('Missing or empty file field "file"');
    return this.sessions.create(actor, dto.entity as Entity, { filename: file.originalname || 'upload', buffer: file.buffer });
  }

  @Post('imports/sessions/paste')
  @ApiCreatedResponse({ type: ImportSessionView })
  paste(@CurrentActor() actor: Actor, @Body() dto: PasteDto) {
    return this.sessions.create(actor, dto.entity, { filename: 'pasted.tsv', text: dto.text });
  }

  @Get('imports/sessions/:id')
  @ApiOkResponse({ type: ImportSessionView })
  get(@CurrentActor() actor: Actor, @Param('id') id: string) {
    return this.sessions.view(actor, id);
  }

  @Patch('imports/sessions/:id')
  @ApiOkResponse({ type: ImportSessionView })
  update(@CurrentActor() actor: Actor, @Param('id') id: string, @Body() dto: UpdateSessionDto) {
    return this.sessions.update(actor, id, dto);
  }

  @Get('imports/sessions/:id/rows')
  rows(@CurrentActor() actor: Actor, @Param('id') id: string, @Query() q: RowsQuery) {
    return this.sessions.rows(actor, id, q);
  }

  @Patch('imports/sessions/:id/rows')
  editRows(@CurrentActor() actor: Actor, @Param('id') id: string, @Body() dto: EditRowsDto) {
    return this.sessions.edit(actor, id, dto.edits);
  }

  /** Check every mapped row without saving (a dry-run import job). */
  @Post('imports/sessions/:id/check')
  @ApiCreatedResponse({ type: JobView })
  check(@CurrentActor() actor: Actor, @Param('id') id: string, @Body() dto: RunSessionDto) {
    return this.sessions.run(actor, id, { dryRun: true, only: dto.only, mode: dto.mode });
  }

  @Post('imports/sessions/:id/import')
  @ApiCreatedResponse({ type: JobView })
  commit(@CurrentActor() actor: Actor, @Param('id') id: string, @Body() dto: RunSessionDto) {
    return this.sessions.run(actor, id, { dryRun: false, only: dto.only, mode: dto.mode });
  }

  /** The rows with errors: your own columns plus the reason (xlsx marks the problem cells). */
  @Get('imports/sessions/:id/errors')
  @ApiProduces('application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', 'text/csv')
  async errors(@CurrentActor() actor: Actor, @Param('id') id: string, @Query() q: ErrorFileQuery, @Res() res: Response) {
    const f = await this.sessions.errorFile(actor, id, q.format ?? 'xlsx');
    res.setHeader('content-type', f.type);
    res.setHeader('content-disposition', `attachment; filename="${f.filename.replace(/[^\w.-]/g, '_')}"`);
    res.send(f.content);
  }

  @Post('imports/sessions/:id/template')
  @ApiCreatedResponse({ type: ImportTemplateView })
  saveTemplate(@CurrentActor() actor: Actor, @Param('id') id: string, @Body() dto: TemplateNameDto) {
    return this.sessions.saveTemplate(actor, id, dto.name);
  }

  @Get('import-templates')
  @ApiOkResponse({ type: [ImportTemplateView] })
  templates(@Query() q: TemplateQuery) {
    return this.sessions.listTemplates(q.entity);
  }

  @Delete('import-templates/:id')
  @HttpCode(204)
  @ApiNoContentResponse()
  async deleteTemplate(@CurrentActor() actor: Actor, @Param('id') id: string) {
    await this.sessions.deleteTemplate(actor, id);
  }
}

@Module({
  imports: [CatalogModule, InventoryModule, PricingModule, SettingsModule, OrdersModule, SyncModule, CollectionsModule],
  controllers: [TransferController, ImportSessionsController],
  providers: [ProductsCsv, InventoryCsv, PricesCsv, ImportSessionsService, OrdersCsv, TrackingCsv, ShipmentsExport, ImportRollbackService],
})
export class TransferModule implements OnModuleInit {
  constructor(
    private readonly jobs: JobsService,
    private readonly products: ProductsCsv,
    private readonly inventory: InventoryCsv,
    private readonly prices: PricesCsv,
    private readonly orders: OrdersCsv,
    private readonly tracking: TrackingCsv,
    private readonly shipments: ShipmentsExport,
    private readonly rollback: ImportRollbackService,
  ) {}

  onModuleInit() {
    for (const h of [
      this.products.importHandler(),
      this.products.exportHandler(),
      this.inventory.importHandler(),
      this.inventory.exportHandler(),
      this.prices.importHandler(),
      this.prices.exportHandler(),
      this.orders.importHandler(),
      this.tracking.importHandler(),
      this.shipments.exportHandler(),
      this.rollback.handler(),
    ]) {
      this.jobs.register(h);
    }
  }
}
