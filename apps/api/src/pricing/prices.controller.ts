import { Body, Controller, Get, Param, Post, Put, Query } from '@nestjs/common';
import { ApiCreatedResponse, ApiOkResponse, ApiProperty, ApiPropertyOptional, ApiTags } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import { ArrayMaxSize, IsArray, IsDefined, IsOptional, IsString, ValidateNested } from 'class-validator';
import { CurrentActor, type Actor } from '../auth/actor.js';
import { RequirePermissions } from '../auth/decorators.js';
import { PageQuery } from '../common/pagination.js';
import { ApiErrorResponses, BatchPricesResultView, PageDto, PriceView, SkuPriceView } from '../common/responses.js';
import { PricesService } from './prices.service.js';

class PriceDto {
  @ApiProperty({ example: 'USD' }) @IsString() currency: string;
  @ApiProperty({ example: '19.99', description: 'Decimal string (numbers accepted)' }) @IsDefined() amount: string;
  @ApiPropertyOptional({ type: 'string', example: '29.99', nullable: true }) @IsOptional() compareAtAmount?: string | null;
}

class SetPricesDto {
  @ApiProperty({ type: [PriceDto] })
  @IsArray()
  @ArrayMaxSize(50)
  @ValidateNested({ each: true })
  @Type(() => PriceDto)
  prices: PriceDto[];
}

class SkuPriceDto extends PriceDto {
  @ApiProperty() @IsString() sku: string;
}

class BatchPricesDto {
  @ApiProperty({ type: [SkuPriceDto] })
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => SkuPriceDto)
  items: SkuPriceDto[];
}

class PriceListQuery extends PageQuery {
  @ApiPropertyOptional({ description: 'SKU prefix' }) @IsOptional() @IsString() sku?: string;
  @ApiPropertyOptional() @IsOptional() @IsString() currency?: string;
}

@ApiTags('prices')
@ApiErrorResponses()
@Controller()
export class PricesController {
  constructor(private readonly prices: PricesService) {}

  @Get('prices')
  @RequirePermissions('catalog.read')
  @ApiOkResponse({ type: PageDto(SkuPriceView, 'SkuPricePage') })
  list(@Query() q: PriceListQuery) {
    return this.prices.list(q);
  }

  /** Bulk upsert by SKU; all-or-nothing. */
  @Post('prices/batch')
  @RequirePermissions('pricing.write')
  @ApiCreatedResponse({ type: BatchPricesResultView })
  batch(@CurrentActor() actor: Actor, @Body() dto: BatchPricesDto) {
    return this.prices.batchUpsert(actor, dto.items);
  }

  @Get('variants/:id/prices')
  @RequirePermissions('catalog.read')
  @ApiOkResponse({ type: [PriceView] })
  get(@Param('id') id: string) {
    return this.prices.getForVariant(id);
  }

  /** Replace the variant's prices (currencies not listed are removed). */
  @Put('variants/:id/prices')
  @RequirePermissions('pricing.write')
  @ApiOkResponse({ type: [PriceView] })
  set(@CurrentActor() actor: Actor, @Param('id') id: string, @Body() dto: SetPricesDto) {
    return this.prices.setForVariant(actor, id, dto.prices);
  }
}
