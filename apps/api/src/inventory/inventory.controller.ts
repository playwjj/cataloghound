import { Body, Controller, Get, Headers, Param, Patch, Post, Query } from '@nestjs/common';
import { ApiCreatedResponse, ApiHeader, ApiOkResponse, ApiProperty, ApiPropertyOptional, ApiTags } from '@nestjs/swagger';
import { Transform, Type } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
  IsBoolean,
  IsIn,
  IsInt,
  IsObject,
  IsOptional,
  IsString,
  Length,
  Matches,
  MaxLength,
  MinLength,
  ValidateNested,
} from 'class-validator';
import { CurrentActor, type Actor } from '../auth/actor.js';
import { RequirePermissions } from '../auth/decorators.js';
import { PageQuery } from '../common/pagination.js';
import { ACTIONS, REASONS, type Action } from './actions.js';
import { InventoryService } from './inventory.service.js';
import { toIntValue } from '../common/transforms.js';
import {
  ApiErrorResponses,
  InventoryLevelView,
  LocationView,
  MovementView,
  PageDto,
  SkuStockView,
  VerifyResultView,
} from '../common/responses.js';
import { LocationsService } from './locations.service.js';

const toBoolean = ({ value }: { value: unknown }) =>
  value === undefined ? undefined : value === true || value === 'true' || value === '1';

class AddressDto {
  @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(255) line1?: string;
  @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(255) line2?: string;
  @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(128) city?: string;
  @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(128) province?: string;
  @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(32) postalCode?: string;
  @ApiPropertyOptional({ description: 'ISO 3166-1 alpha-2' }) @IsOptional() @IsString() @Length(2, 2) country?: string;
  @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(64) phone?: string;
}

class CreateLocationDto {
  @ApiProperty() @IsString() @Matches(/^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/) code: string;
  @ApiProperty() @IsString() @MinLength(1) @MaxLength(255) name: string;
  @ApiPropertyOptional({ type: AddressDto }) @IsOptional() @ValidateNested() @Type(() => AddressDto) address?: AddressDto;
  @ApiPropertyOptional({ description: 'Higher = preferred for allocation' }) @IsOptional() @IsInt() priority?: number;
}

class UpdateLocationDto {
  @ApiPropertyOptional() @IsOptional() @IsString() @MinLength(1) @MaxLength(255) name?: string;
  @ApiPropertyOptional({ type: AddressDto, nullable: true })
  @IsOptional()
  @ValidateNested()
  @Type(() => AddressDto)
  address?: AddressDto | null;
  @ApiPropertyOptional() @IsOptional() @IsInt() priority?: number;
}

class LocationListQuery extends PageQuery {
  @ApiPropertyOptional() @IsOptional() @Transform(toBoolean) @IsBoolean() includeArchived?: boolean;
}

class MovementLineDto {
  @ApiPropertyOptional({ description: 'SKU, or use inventoryItemId' }) @IsOptional() @IsString() sku?: string;
  @ApiPropertyOptional() @IsOptional() @IsString() inventoryItemId?: string;
  @ApiProperty() @IsString() locationId: string;
  @ApiPropertyOptional({ description: 'Transfer target' }) @IsOptional() @IsString() toLocationId?: string;
  @ApiProperty({
    description: 'Signed for adjust/incoming; counted on_hand for count; positive otherwise. An integer string is accepted and converted.',
  })
  @Transform(toIntValue)
  @IsInt()
  quantity: number;
}

class ReferenceDto {
  @ApiProperty({ example: 'purchase_order' }) @IsString() @MaxLength(64) type: string;
  @ApiProperty() @IsString() @MaxLength(128) id: string;
}

class MovementDto {
  @ApiProperty({ enum: Object.keys(ACTIONS) }) @IsIn(Object.keys(ACTIONS)) action: Action;
  @ApiPropertyOptional({ enum: REASONS }) @IsOptional() @IsIn(REASONS) reason?: string;
  @ApiPropertyOptional({ type: ReferenceDto }) @IsOptional() @ValidateNested() @Type(() => ReferenceDto) reference?: ReferenceDto;
  @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(1024) note?: string;
  @ApiPropertyOptional({ description: 'receive: take the quantity out of incoming' })
  @IsOptional()
  @IsBoolean()
  fromIncoming?: boolean;
  @ApiPropertyOptional({ description: 'commit: allow available to go negative' })
  @IsOptional()
  @IsBoolean()
  allowOversell?: boolean;
  @ApiProperty({ type: [MovementLineDto] })
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(500)
  @ValidateNested({ each: true })
  @Type(() => MovementLineDto)
  lines: MovementLineDto[];
}

class LevelsQuery extends PageQuery {
  @ApiPropertyOptional({ description: 'SKU, product name or code' }) @IsOptional() @IsString() q?: string;
  @ApiPropertyOptional() @IsOptional() @IsString() locationId?: string;
  @ApiPropertyOptional() @IsOptional() @Type(() => Number) @IsInt() availableBelow?: number;
}

class MovementsQuery extends PageQuery {
  @ApiPropertyOptional() @IsOptional() @IsString() sku?: string;
  @ApiPropertyOptional() @IsOptional() @IsString() locationId?: string;
  @ApiPropertyOptional() @IsOptional() @IsString() action?: string;
  @ApiPropertyOptional() @IsOptional() @IsString() referenceType?: string;
  @ApiPropertyOptional() @IsOptional() @IsString() referenceId?: string;
}

class UpdateItemDto {
  @ApiPropertyOptional() @IsOptional() @IsBoolean() tracked?: boolean;
  @ApiPropertyOptional({ type: 'string', nullable: true, description: 'Decimal string' })
  @IsOptional()
  @Matches(/^\d{1,15}(\.\d{1,4})?$/)
  unitCost?: string | null;
  @ApiPropertyOptional({ type: 'string', nullable: true }) @IsOptional() @Matches(/^[A-Z]{3}$/) costCurrency?: string | null;
}

@ApiTags('locations')
@ApiErrorResponses()
@Controller('locations')
export class LocationsController {
  constructor(private readonly locations: LocationsService) {}

  @Get()
  @RequirePermissions('inventory.read')
  @ApiOkResponse({ type: PageDto(LocationView, 'LocationPage') })
  list(@Query() q: LocationListQuery) {
    return this.locations.list(q);
  }

  @Get(':id')
  @RequirePermissions('inventory.read')
  @ApiOkResponse({ type: LocationView })
  get(@Param('id') id: string) {
    return this.locations.get(id);
  }

  @Post()
  @RequirePermissions('inventory.locations')
  @ApiCreatedResponse({ type: LocationView })
  create(@CurrentActor() actor: Actor, @Body() dto: CreateLocationDto) {
    return this.locations.create(actor, dto);
  }

  @Patch(':id')
  @RequirePermissions('inventory.locations')
  @ApiOkResponse({ type: LocationView })
  update(@CurrentActor() actor: Actor, @Param('id') id: string, @Body() dto: UpdateLocationDto) {
    return this.locations.update(actor, id, dto);
  }

  @Post(':id/archive')
  @RequirePermissions('inventory.locations')
  @ApiCreatedResponse({ type: LocationView })
  archive(@CurrentActor() actor: Actor, @Param('id') id: string) {
    return this.locations.setArchived(actor, id, true);
  }

  @Post(':id/restore')
  @RequirePermissions('inventory.locations')
  @ApiCreatedResponse({ type: LocationView })
  restore(@CurrentActor() actor: Actor, @Param('id') id: string) {
    return this.locations.setArchived(actor, id, false);
  }
}

@ApiTags('inventory')
@ApiErrorResponses()
@Controller('inventory')
export class InventoryController {
  constructor(private readonly inventory: InventoryService) {}

  /**
   * The only way to change stock. Send an Idempotency-Key header so a retried
   * request is applied exactly once.
   */
  @Post('movements')
  @RequirePermissions('inventory.write')
  @ApiCreatedResponse({ type: MovementView })
  @ApiHeader({ name: 'Idempotency-Key', required: false })
  move(
    @CurrentActor() actor: Actor,
    @Body() dto: MovementDto,
    @Headers('idempotency-key') idempotencyKey?: string,
  ) {
    return this.inventory.move(actor, dto, idempotencyKey);
  }

  @Get('movements')
  @RequirePermissions('inventory.read')
  @ApiOkResponse({ type: PageDto(MovementView, 'MovementPage') })
  movements(@Query() q: MovementsQuery) {
    return this.inventory.listMovements(q);
  }

  @Get('movements/:id')
  @RequirePermissions('inventory.read')
  @ApiOkResponse({ type: MovementView })
  movement(@Param('id') id: string) {
    return this.inventory.getMovement(id);
  }

  @Get('levels')
  @RequirePermissions('inventory.read')
  @ApiOkResponse({ type: PageDto(InventoryLevelView, 'InventoryLevelPage') })
  levels(@Query() q: LevelsQuery) {
    return this.inventory.levels(q);
  }

  /** Per-location levels and totals for one SKU. */
  @Get('skus/:sku')
  @RequirePermissions('inventory.read')
  @ApiOkResponse({ type: SkuStockView })
  bySku(@Param('sku') sku: string) {
    return this.inventory.bySku(sku);
  }

  @Patch('items/:id')
  @RequirePermissions('inventory.write')
  @ApiOkResponse({ type: SkuStockView })
  updateItem(@CurrentActor() actor: Actor, @Param('id') id: string, @Body() dto: UpdateItemDto) {
    return this.inventory.updateItem(actor, id, dto);
  }

  /** Recompute all levels from the ledger; ok=false means something bypassed the ledger. */
  @Get('verify')
  @RequirePermissions('inventory.read')
  @ApiOkResponse({ type: VerifyResultView })
  verify() {
    return this.inventory.verify();
  }
}
