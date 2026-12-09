import { Body, Controller, Get, HttpCode, HttpStatus, Module, Param, Patch, Post, Query } from '@nestjs/common';
import { ApiCreatedResponse, ApiOkResponse, ApiProperty, ApiPropertyOptional, ApiTags } from '@nestjs/swagger';
import { Transform, Type } from 'class-transformer';
import { ArrayMaxSize, IsArray, IsBoolean, IsIn, IsInt, IsOptional, IsString, Matches, MaxLength, Min, MinLength, ValidateNested } from 'class-validator';
import { can, CurrentActor, type Actor } from '../auth/actor.js';
import { RequirePermissions } from '../auth/decorators.js';
import { ApiError } from '../common/errors.js';
import { PageQuery } from '../common/pagination.js';
import { ApiErrorResponses, PageDto, PurchaseOrderListItemView, PurchaseOrderView, SupplierView } from '../common/responses.js';
import { InventoryModule } from '../inventory/inventory.module.js';
import { PO_STATUSES, PurchasingService } from './purchasing.service.js';

const CODE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/;
const toBoolean = ({ value }: { value: unknown }) => value === true || value === 'true' || value === '1';

class SupplierQuery extends PageQuery {
  @ApiPropertyOptional({ description: 'Name, code or contact' }) @IsOptional() @IsString() q?: string;
  @ApiPropertyOptional() @IsOptional() @Transform(toBoolean) @IsBoolean() includeArchived?: boolean;
}

class SupplierDto {
  @ApiPropertyOptional({ description: 'Unique, immutable' }) @IsOptional() @IsString() @Matches(CODE) code?: string;
  @ApiPropertyOptional() @IsOptional() @IsString() @MinLength(1) @MaxLength(255) name?: string;
  @ApiPropertyOptional({ type: 'string', nullable: true }) @IsOptional() @IsString() contactName?: string | null;
  @ApiPropertyOptional({ type: 'string', nullable: true }) @IsOptional() @IsString() email?: string | null;
  @ApiPropertyOptional({ type: 'string', nullable: true }) @IsOptional() @IsString() phone?: string | null;
  @ApiPropertyOptional({ type: 'string', nullable: true }) @IsOptional() @IsString() address?: string | null;
  @ApiPropertyOptional({ description: 'Purchasing currency (3-letter)' }) @IsOptional() @IsString() currency?: string;
  @ApiPropertyOptional({ type: 'integer', nullable: true, description: 'Default lead time in days' }) @IsOptional() @IsInt() leadTimeDays?: number | null;
  @ApiPropertyOptional({ type: 'string', nullable: true }) @IsOptional() @IsString() note?: string | null;
}

class CreateSupplierDto extends SupplierDto {
  @ApiProperty() @IsString() @Matches(CODE) declare code: string;
  @ApiProperty() @IsString() @MinLength(1) @MaxLength(255) declare name: string;
  @ApiProperty() @IsString() declare currency: string;
}

class PoLineDto {
  @ApiPropertyOptional({ description: 'Existing line id (ordered purchase orders)' }) @IsOptional() @IsString() id?: string;
  @ApiProperty() @IsString() sku: string;
  @ApiProperty() @IsInt() @Min(1) quantity: number;
  @ApiPropertyOptional({ type: 'string', nullable: true, description: 'Unit cost in the order currency (decimal)' }) @IsOptional() @IsString() unitCost?: string | null;
}

class PoQuery extends PageQuery {
  @ApiPropertyOptional({ enum: [...PO_STATUSES, 'open'], description: 'open = ordered or partially received' }) @IsOptional() @IsIn([...PO_STATUSES, 'open']) status?: string;
  @ApiPropertyOptional() @IsOptional() @IsString() supplierId?: string;
  @ApiPropertyOptional({ description: 'Number, supplier or SKU' }) @IsOptional() @IsString() q?: string;
}

class CreatePoDto {
  @ApiProperty() @IsString() supplierId: string;
  @ApiPropertyOptional({ description: 'Receiving warehouse (default: highest priority)' }) @IsOptional() @IsString() locationId?: string;
  @ApiPropertyOptional({ description: 'Default: the supplier currency' }) @IsOptional() @IsString() currency?: string;
  @ApiPropertyOptional({ type: 'string', nullable: true, description: 'YYYY-MM-DD' }) @IsOptional() @IsString() expectedAt?: string | null;
  @ApiPropertyOptional({ type: 'string', nullable: true }) @IsOptional() @IsString() note?: string | null;
  @ApiPropertyOptional({ type: [PoLineDto] }) @IsOptional() @IsArray() @ArrayMaxSize(500) @ValidateNested({ each: true }) @Type(() => PoLineDto) lines?: PoLineDto[];
}

class UpdatePoDto {
  @ApiProperty() @IsInt() lockVersion: number;
  @ApiPropertyOptional() @IsOptional() @IsString() locationId?: string;
  @ApiPropertyOptional() @IsOptional() @IsString() currency?: string;
  @ApiPropertyOptional({ type: 'string', nullable: true }) @IsOptional() @IsString() expectedAt?: string | null;
  @ApiPropertyOptional({ type: 'string', nullable: true }) @IsOptional() @IsString() note?: string | null;
  @ApiPropertyOptional({ type: [PoLineDto], description: 'All lines (replaces the list)' }) @IsOptional() @IsArray() @ArrayMaxSize(500) @ValidateNested({ each: true }) @Type(() => PoLineDto) lines?: PoLineDto[];
}

class LockDto {
  @ApiProperty() @IsInt() lockVersion: number;
}

class ReceiveLineDto {
  @ApiPropertyOptional() @IsOptional() @IsString() lineId?: string;
  @ApiPropertyOptional({ description: 'Instead of lineId' }) @IsOptional() @IsString() sku?: string;
  @ApiProperty() @IsInt() @Min(0) quantity: number;
}

class ReceiveDto {
  @ApiProperty({ type: [ReceiveLineDto] }) @IsArray() @ArrayMaxSize(500) @ValidateNested({ each: true }) @Type(() => ReceiveLineDto) lines: ReceiveLineDto[];
  @ApiPropertyOptional({ type: 'string', nullable: true }) @IsOptional() @IsString() @MaxLength(2000) note?: string | null;
  @ApiPropertyOptional({ type: 'string', nullable: true, description: 'When it arrived (default now)' }) @IsOptional() @IsString() receivedAt?: string | null;
}

class CancelDto {
  @ApiPropertyOptional({ type: 'string', nullable: true }) @IsOptional() @IsString() @MaxLength(1000) note?: string | null;
}

@ApiTags('purchasing')
@ApiErrorResponses()
@Controller('suppliers')
export class SuppliersController {
  constructor(private readonly purchasing: PurchasingService) {}

  @Get()
  @RequirePermissions('purchasing.read')
  @ApiOkResponse({ type: PageDto(SupplierView, 'SupplierPage') })
  list(@Query() q: SupplierQuery) {
    return this.purchasing.listSuppliers(q);
  }

  @Post()
  @RequirePermissions('purchasing.write')
  @ApiCreatedResponse({ type: SupplierView })
  create(@CurrentActor() actor: Actor, @Body() dto: CreateSupplierDto) {
    return this.purchasing.createSupplier(actor, dto);
  }

  @Get(':id')
  @RequirePermissions('purchasing.read')
  @ApiOkResponse({ type: SupplierView })
  get(@Param('id') id: string) {
    return this.purchasing.getSupplier(id);
  }

  @Patch(':id')
  @RequirePermissions('purchasing.write')
  @ApiOkResponse({ type: SupplierView })
  update(@CurrentActor() actor: Actor, @Param('id') id: string, @Body() dto: SupplierDto) {
    return this.purchasing.updateSupplier(actor, id, dto);
  }

  @Post(':id/archive')
  @HttpCode(200)
  @RequirePermissions('purchasing.write')
  @ApiOkResponse({ type: SupplierView })
  archive(@CurrentActor() actor: Actor, @Param('id') id: string) {
    return this.purchasing.setSupplierArchived(actor, id, true);
  }

  @Post(':id/restore')
  @HttpCode(200)
  @RequirePermissions('purchasing.write')
  @ApiOkResponse({ type: SupplierView })
  restore(@CurrentActor() actor: Actor, @Param('id') id: string) {
    return this.purchasing.setSupplierArchived(actor, id, false);
  }
}

/**
 * Purchase orders (v2.6): documents only - no payables, payments or invoices.
 * Ordering records incoming stock; receiving turns it into on-hand stock;
 * cancelling releases what has not arrived. All through the stock ledger.
 */
@ApiTags('purchasing')
@ApiErrorResponses()
@Controller('purchase-orders')
export class PurchaseOrdersController {
  constructor(private readonly purchasing: PurchasingService) {}

  @Get()
  @RequirePermissions('purchasing.read')
  @ApiOkResponse({ type: PageDto(PurchaseOrderListItemView, 'PurchaseOrderPage') })
  list(@Query() q: PoQuery) {
    return this.purchasing.list(q);
  }

  @Post()
  @RequirePermissions('purchasing.write')
  @ApiCreatedResponse({ type: PurchaseOrderView })
  create(@CurrentActor() actor: Actor, @Body() dto: CreatePoDto) {
    return this.purchasing.create(actor, dto);
  }

  @Get(':id')
  @RequirePermissions('purchasing.read')
  @ApiOkResponse({ type: PurchaseOrderView })
  get(@Param('id') id: string) {
    return this.purchasing.get(id);
  }

  @Patch(':id')
  @RequirePermissions('purchasing.write')
  @ApiOkResponse({ type: PurchaseOrderView })
  update(@CurrentActor() actor: Actor, @Param('id') id: string, @Body() dto: UpdatePoDto) {
    const { lockVersion, ...rest } = dto;
    return this.purchasing.update(actor, id, lockVersion, rest);
  }

  /** Draft -> ordered: the quantities become incoming stock at the receiving warehouse. */
  @Post(':id/order')
  @HttpCode(200)
  @RequirePermissions('purchasing.write')
  @ApiOkResponse({ type: PurchaseOrderView })
  order(@CurrentActor() actor: Actor, @Param('id') id: string, @Body() dto: LockDto) {
    return this.purchasing.order(actor, id, dto.lockVersion);
  }

  /** Record a delivery (purchasing.write or inventory.write). */
  @Post(':id/receive')
  @HttpCode(200)
  @ApiOkResponse({ type: PurchaseOrderView })
  receive(@CurrentActor() actor: Actor, @Param('id') id: string, @Body() dto: ReceiveDto) {
    if (!can(actor, 'purchasing.write') && !can(actor, 'inventory.write')) {
      throw new ApiError(HttpStatus.FORBIDDEN, 'forbidden', 'Missing permission purchasing.write or inventory.write', { missing: ['purchasing.write', 'inventory.write'] });
    }
    return this.purchasing.receive(actor, id, dto);
  }

  @Post(':id/cancel')
  @HttpCode(200)
  @RequirePermissions('purchasing.write')
  @ApiOkResponse({ type: PurchaseOrderView })
  cancel(@CurrentActor() actor: Actor, @Param('id') id: string, @Body() dto: CancelDto) {
    return this.purchasing.cancel(actor, id, dto.note);
  }
}

@Module({
  imports: [InventoryModule],
  controllers: [SuppliersController, PurchaseOrdersController],
  providers: [PurchasingService],
  exports: [PurchasingService],
})
export class PurchasingModule {}
