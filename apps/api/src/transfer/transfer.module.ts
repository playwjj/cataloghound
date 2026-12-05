import { Body, Controller, Module, OnModuleInit, Post, UploadedFile } from '@nestjs/common';
import { ApiBody, ApiConsumes, ApiCreatedResponse, ApiProperty, ApiPropertyOptional, ApiTags } from '@nestjs/swagger';
import { Transform } from 'class-transformer';
import { IsBoolean, IsIn, IsObject, IsOptional } from 'class-validator';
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

const ENTITIES = ['products', 'inventory', 'prices'] as const;
type Entity = (typeof ENTITIES)[number];
const MODES = ['upsert', 'create_only', 'update_only'] as const;
const MAX_FILE_BYTES = 20 * 1024 * 1024;

const WRITE_PERMISSION: Record<Entity, string> = {
  products: 'catalog.write',
  inventory: 'inventory.write',
  prices: 'pricing.write',
};
const READ_PERMISSION: Record<Entity, string> = {
  products: 'catalog.read',
  inventory: 'inventory.read',
  prices: 'catalog.read',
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
  @ApiProperty({ enum: ENTITIES }) @IsIn(ENTITIES) entity!: Entity;
  @ApiPropertyOptional({
    type: 'object',
    additionalProperties: { type: 'string' },
    description: 'products: {status, categoryId}; inventory: {locationId}; prices: {currency}',
  })
  @IsOptional()
  @IsObject()
  filters?: Record<string, string>;
}

const FILTER_KEYS: Record<Entity, string[]> = {
  products: ['status', 'categoryId'],
  inventory: ['locationId'],
  prices: ['currency'],
};

/** CSV import and export. Both run as background jobs; poll /v1/jobs/{id}. */
@ApiTags('import-export')
@Controller()
export class TransferController {
  constructor(private readonly jobs: JobsService) {}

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
    return this.jobs.enqueue(actor, `export.${dto.entity}`, filters);
  }
}

@Module({
  imports: [CatalogModule, InventoryModule, PricingModule],
  controllers: [TransferController],
  providers: [ProductsCsv, InventoryCsv, PricesCsv],
})
export class TransferModule implements OnModuleInit {
  constructor(
    private readonly jobs: JobsService,
    private readonly products: ProductsCsv,
    private readonly inventory: InventoryCsv,
    private readonly prices: PricesCsv,
  ) {}

  onModuleInit() {
    for (const h of [
      this.products.importHandler(),
      this.products.exportHandler(),
      this.inventory.importHandler(),
      this.inventory.exportHandler(),
      this.prices.importHandler(),
      this.prices.exportHandler(),
    ]) {
      this.jobs.register(h);
    }
  }
}
