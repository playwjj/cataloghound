import { Body, Controller, Get, HttpCode, Module, Param, Post, Put, Query } from '@nestjs/common';
import { ApiOkResponse, ApiProperty, ApiPropertyOptional, ApiTags } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import { ArrayMaxSize, IsArray, IsBoolean, IsIn, IsInt, IsObject, IsOptional, IsString, Max, Min, ValidateNested } from 'class-validator';
import { CurrentActor, type Actor } from '../auth/actor.js';
import { RequirePermissions } from '../auth/decorators.js';
import { ChannelsModule } from '../channels/channels.module.js';
import { ApiErrorResponses } from '../common/responses.js';
import { FIX_ACTIONS, HealthService, type FixAction } from './health.service.js';
import { CHECK_TYPES, SEVERITIES, type CheckType, type Severity } from './readiness.js';
import { ReadinessService, ruleView } from './readiness.service.js';

const SN = { type: 'string', nullable: true } as const;

class RuleParamsDto {
  @ApiPropertyOptional({ description: 'description: minimum plain-text length' }) @IsOptional() @IsInt() minLength?: number;
  @ApiPropertyOptional({ description: 'images: minimum count; completeness: minimum score' }) @IsOptional() @IsInt() min?: number;
  @ApiPropertyOptional({ description: 'price: currency to require (default: the store currency)' }) @IsOptional() @IsString() currency?: string;
  @ApiPropertyOptional({ type: [String], description: 'translations: languages to require (default: every content language)' })
  @IsOptional()
  @IsArray()
  @IsString({ each: true })
  locales?: string[];
}

class RuleDto {
  @ApiProperty({ enum: CHECK_TYPES }) @IsIn(CHECK_TYPES) check: CheckType;
  @ApiProperty({ enum: SEVERITIES }) @IsIn(SEVERITIES) severity: Severity;
  @ApiPropertyOptional({ ...SN, description: 'Only products in this category and below; overrides the general rule of the same check' })
  @IsOptional()
  @IsString()
  categoryId?: string | null;
  @ApiPropertyOptional({ type: RuleParamsDto }) @IsOptional() @IsObject() @ValidateNested() @Type(() => RuleParamsDto) params?: RuleParamsDto;
  @ApiPropertyOptional({ default: true, description: 'false switches the check off (for a category: overrides the general rule)' })
  @IsOptional()
  @IsBoolean()
  enabled?: boolean;
}

class ReplaceRulesDto {
  @ApiProperty({ type: [RuleDto] }) @IsArray() @ArrayMaxSize(200) @ValidateNested({ each: true }) @Type(() => RuleDto) rules: RuleDto[];
}

class ScanQuery {
  @ApiPropertyOptional({ default: 90, description: 'Drafts untouched for this many days count as stale' })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(3650)
  staleDraftDays?: number;
}

class FixDto {
  @ApiProperty({ enum: FIX_ACTIONS }) @IsIn(FIX_ACTIONS) action: FixAction;
  @ApiProperty({ type: [String] }) @IsArray() @ArrayMaxSize(500) @IsString({ each: true }) ids: string[];
  @ApiPropertyOptional({ default: 90 }) @IsOptional() @IsInt() @Min(1) @Max(3650) staleDraftDays?: number;
}

export class ReadinessRuleView {
  @ApiProperty() id: string;
  @ApiProperty({ enum: CHECK_TYPES }) check: string;
  @ApiProperty({ enum: SEVERITIES }) severity: string;
  @ApiProperty(SN) categoryId: string | null;
  @ApiProperty({ type: RuleParamsDto }) params: RuleParamsDto;
  @ApiProperty() enabled: boolean;
}

export class ReadinessIssueView {
  @ApiProperty(SN) ruleId: string | null;
  @ApiProperty({ enum: CHECK_TYPES }) check: string;
  @ApiProperty({ enum: SEVERITIES }) severity: string;
  @ApiProperty({ description: 'English; the console renders check + detail' }) message: string;
  @ApiPropertyOptional({ type: 'object', additionalProperties: true }) detail?: Record<string, unknown>;
}

export class ProductReadinessView {
  @ApiProperty() connectionId: string;
  @ApiProperty() connectionName: string;
  @ApiProperty() platform: string;
  @ApiProperty({ enum: ['ready', 'warning', 'blocked'], nullable: true }) status: string | null;
  @ApiProperty({ type: [ReadinessIssueView] }) issues: ReadinessIssueView[];
}

export class ReadinessSummaryView {
  @ApiProperty() connectionId: string;
  @ApiProperty() connectionName: string;
  @ApiProperty() platform: string;
  @ApiProperty() ready: number;
  @ApiProperty() warning: number;
  @ApiProperty() blocked: number;
}

export class HealthReportView {
  @ApiProperty({ type: 'string', format: 'date-time' }) scannedAt: string;
  @ApiProperty({ type: 'object', additionalProperties: true, description: '{ total, items: [{ barcode, variants: [{ sku, productId, productCode, productName }] }] }' })
  duplicateBarcodes: unknown;
  @ApiProperty({ type: 'object', additionalProperties: true, description: '{ total, items: [{ id, filename, sizeBytes, createdAt }] }' }) orphanMedia: unknown;
  @ApiProperty({ type: 'object', additionalProperties: true, description: '{ total, days, items: [{ id, code, name, updatedAt }] }' }) staleDrafts: unknown;
  @ApiProperty({ type: 'object', additionalProperties: true, description: '{ total, items: [{ sku, currency, amount, productId, productCode }] }' }) badPrices: unknown;
  @ApiProperty({ type: 'object', additionalProperties: true, description: '{ total, items: [{ id, code, name }] }' }) uncategorized: unknown;
}

export class FixResultView {
  @ApiProperty({ enum: FIX_ACTIONS }) action: string;
  @ApiProperty() done: number;
  @ApiProperty({ type: [String], description: 'Ids that no longer qualified and were left alone' }) skipped: string[];
}

@ApiTags('quality')
@ApiErrorResponses()
@Controller()
export class QualityController {
  constructor(
    private readonly readiness: ReadinessService,
    private readonly health: HealthService,
  ) {}

  @Get('readiness/summary')
  @RequirePermissions('catalog.read')
  @ApiOkResponse({ type: [ReadinessSummaryView] })
  summary() {
    return this.readiness.summary();
  }

  @Get('products/:id/readiness')
  @RequirePermissions('catalog.read')
  @ApiOkResponse({ type: [ProductReadinessView] })
  product(@Param('id') id: string) {
    return this.readiness.forProduct(id);
  }

  @Get('channels/connections/:id/readiness-rules')
  @RequirePermissions('catalog.read')
  @ApiOkResponse({ type: [ReadinessRuleView] })
  async rules(@Param('id') id: string) {
    return (await this.readiness.rules(id)).map(ruleView);
  }

  @Put('channels/connections/:id/readiness-rules')
  @RequirePermissions('channels.manage')
  @ApiOkResponse({ type: [ReadinessRuleView] })
  replace(@CurrentActor() actor: Actor, @Param('id') id: string, @Body() dto: ReplaceRulesDto) {
    return this.readiness.replaceRules(actor, id, dto.rules);
  }

  @Post('channels/connections/:id/readiness-rules/reset')
  @HttpCode(200)
  @RequirePermissions('channels.manage')
  @ApiOkResponse({ type: [ReadinessRuleView] })
  reset(@CurrentActor() actor: Actor, @Param('id') id: string) {
    return this.readiness.resetRules(actor, id);
  }

  @Get('quality/health')
  @RequirePermissions('catalog.read')
  @ApiOkResponse({ type: HealthReportView })
  scan(@Query() q: ScanQuery) {
    return this.health.scan(q);
  }

  @Post('quality/fixes')
  @HttpCode(200)
  @RequirePermissions('catalog.write')
  @ApiOkResponse({ type: FixResultView })
  fix(@CurrentActor() actor: Actor, @Body() dto: FixDto) {
    return this.health.fix(actor, dto.action, dto.ids, { staleDraftDays: dto.staleDraftDays });
  }
}

@Module({
  imports: [ChannelsModule],
  controllers: [QualityController],
  providers: [ReadinessService, HealthService],
  exports: [ReadinessService],
})
export class QualityModule {}
