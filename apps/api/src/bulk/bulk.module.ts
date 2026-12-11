import { Body, Controller, Get, HttpCode, Module, Param, Post, Query } from '@nestjs/common';
import { ApiOkResponse, ApiOperation, ApiProperty, ApiPropertyOptional, ApiTags } from '@nestjs/swagger';
import { ArrayMaxSize, IsArray, IsIn, IsObject, IsOptional, IsString } from 'class-validator';
import { CurrentActor, type Actor } from '../auth/actor.js';
import { RequirePermissions } from '../auth/decorators.js';
import { CatalogModule } from '../catalog/catalog.module.js';
import { ChannelsModule } from '../channels/channels.module.js';
import { CollectionsModule } from '../collections/collections.module.js';
import { PageQuery } from '../common/pagination.js';
import { ApiErrorResponses } from '../common/responses.js';
import { InventoryModule } from '../inventory/inventory.module.js';
import { PricingModule } from '../pricing/pricing.module.js';
import { BulkService, MAX_PRODUCTS, OPERATIONS, type Operation } from './bulk.service.js';

const OPERATION_DOC =
  'One of: ' +
  '{type:"edit", currency?, rows:[{productId, name?, brand?, categoryId?, tags?, prices?:[{variantId, amount}]}]} (grid edit); ' +
  '{type:"price", currency, field?: price|compareAt, mode: percent|amount|set, value, rounding?: none|00|99|95}; ' +
  '{type:"stock", locationId, mode: add|subtract|set, quantity, reason, note?}; ' +
  '{type:"fields", categoryId?, brand?, addTags?, removeTags?, attributes?, replace?:{field: name|description, find, replace, matchCase?}}; ' +
  '{type:"status", action: publish|archive|restore, note?}; ' +
  '{type:"collection", collectionId, action: add|remove}; ' +
  '{type:"push", connectionId}';

class BulkDto {
  @ApiProperty({ type: 'object', additionalProperties: true, description: OPERATION_DOC }) @IsObject() operation: Operation;
  @ApiPropertyOptional({ type: [String], description: `Products to change (at most ${MAX_PRODUCTS}); not used by edit, whose rows name them` })
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(MAX_PRODUCTS)
  @IsString({ each: true })
  productIds?: string[];
}

class BulkApplyDto extends BulkDto {
  @ApiPropertyOptional({
    type: 'object',
    additionalProperties: { type: 'string' },
    description: 'Item key -> its `fingerprint` from the preview: items changed since (value or product lock version) are refused and reported',
  })
  @IsOptional()
  @IsObject()
  expected?: Record<string, string>;
}

class BatchQuery extends PageQuery {
  @ApiPropertyOptional({ enum: OPERATIONS }) @IsOptional() @IsIn(OPERATIONS as unknown as string[]) operation?: string;
}

@ApiTags('bulk')
@ApiErrorResponses()
@Controller('bulk')
export class BulkController {
  constructor(private readonly bulk: BulkService) {}

  @Post('preview')
  @HttpCode(200)
  @ApiOperation({ summary: 'Plan a bulk change without writing: each item with its value before and after, and why an item would be skipped or fail' })
  preview(@CurrentActor() actor: Actor, @Body() dto: BulkDto) {
    return this.bulk.preview(actor, dto.operation, dto.productIds ?? []);
  }

  @Post('apply')
  @HttpCode(200)
  @ApiOperation({ summary: 'Apply a bulk change and record it as a batch (permission depends on the operation)' })
  apply(@CurrentActor() actor: Actor, @Body() dto: BulkApplyDto) {
    return this.bulk.apply(actor, dto.operation, dto.productIds ?? [], dto.expected);
  }

  @Get('batches')
  @RequirePermissions('catalog.read')
  list(@Query() q: BatchQuery) {
    return this.bulk.list(q);
  }

  @Get('batches/:id')
  @RequirePermissions('catalog.read')
  get(@Param('id') id: string) {
    return this.bulk.get(id);
  }

  @Post('batches/:id/retry')
  @HttpCode(200)
  @ApiOperation({ summary: 'Apply the batch again to the products whose items failed (a new batch)' })
  retry(@CurrentActor() actor: Actor, @Param('id') id: string) {
    return this.bulk.retry(actor, id);
  }

  @Post('batches/:id/undo')
  @HttpCode(200)
  @ApiOkResponse({ description: 'The batch with undoResult {undone, kept, failed}' })
  @ApiOperation({ summary: 'Put every written item back to its value before; items changed again since are left alone and reported' })
  undo(@CurrentActor() actor: Actor, @Param('id') id: string) {
    return this.bulk.undo(actor, id);
  }
}

@Module({
  imports: [CatalogModule, PricingModule, InventoryModule, CollectionsModule, ChannelsModule],
  controllers: [BulkController],
  providers: [BulkService],
})
export class BulkModule {}
