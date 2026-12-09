import { Body, Controller, Delete, Get, HttpCode, Module, Param, Patch, Post, Put, Query } from '@nestjs/common';
import { ApiCreatedResponse, ApiNoContentResponse, ApiOkResponse, ApiProperty, ApiPropertyOptional, ApiTags } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  IsArray,
  IsIn,
  IsInt,
  IsOptional,
  IsString,
  Matches,
  Max,
  MaxLength,
  Min,
  MinLength,
  ValidateNested,
} from 'class-validator';
import { CurrentActor, type Actor } from '../auth/actor.js';
import { RequirePermissions } from '../auth/decorators.js';
import { ChannelsModule } from '../channels/channels.module.js';
import { SORT_MODES, type SortMode } from '../channels/collections-model.js';
import { PageQuery } from '../common/pagination.js';
import {
  ApiErrorResponses,
  CollectionChannelView,
  CollectionDetailView,
  CollectionListItemView,
  CollectionMemberCountView,
  CollectionMemberView,
  PageDto,
} from '../common/responses.js';
import { COLLECTION_STATUSES, CollectionsService, MAX_MANUAL_MEMBERS, MEMBERSHIP_MODES, type MembershipMode } from './collections.service.js';
import { ALL_OPERATORS, MATCH_MODES, MAX_RULES, RULE_FIELD_NAMES, type MatchMode } from './rules.js';

const CODE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/;

export class RuleDto {
  @ApiProperty({ enum: RULE_FIELD_NAMES }) @IsString() field: string;
  @ApiProperty({ enum: ALL_OPERATORS, description: 'Allowed operators depend on the field' }) @IsString() operator: string;
  @ApiProperty({
    description: 'Text; category id; decimal amount (library default currency); whole number; or "true"/"false" for on_sale',
  })
  @IsString()
  @MaxLength(255)
  value: string;
}

class CollectionListQuery extends PageQuery {
  @ApiPropertyOptional({ description: 'Search title and code' }) @IsOptional() @IsString() q?: string;
  @ApiPropertyOptional({ enum: COLLECTION_STATUSES, default: 'active' }) @IsOptional() @IsIn(COLLECTION_STATUSES) status?: string;
  @ApiPropertyOptional({ enum: MEMBERSHIP_MODES }) @IsOptional() @IsIn(MEMBERSHIP_MODES) membershipMode?: string;
}

class CreateCollectionDto {
  @ApiProperty({ description: 'Unique, immutable' }) @IsString() @Matches(CODE) code: string;
  @ApiProperty() @IsString() @MinLength(1) @MaxLength(255) title: string;
  @ApiPropertyOptional({ type: 'string', nullable: true, description: 'Rich text (HTML)' }) @IsOptional() @IsString() description?: string | null;
  @ApiPropertyOptional({ type: 'string', nullable: true, description: 'Media asset id (image)' }) @IsOptional() @IsString() imageMediaId?: string | null;
  @ApiPropertyOptional({ enum: SORT_MODES }) @IsOptional() @IsIn(SORT_MODES) sortMode?: SortMode;
  @ApiPropertyOptional({ enum: MEMBERSHIP_MODES, default: 'manual' }) @IsOptional() @IsIn(MEMBERSHIP_MODES) membershipMode?: MembershipMode;
  @ApiPropertyOptional({ enum: MATCH_MODES, default: 'all' }) @IsOptional() @IsIn(MATCH_MODES) matchMode?: MatchMode;
  @ApiPropertyOptional({ type: [RuleDto] })
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(MAX_RULES)
  @ValidateNested({ each: true })
  @Type(() => RuleDto)
  rules?: RuleDto[];
  @ApiPropertyOptional({ type: [String], description: 'Manual members, in order' })
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(MAX_MANUAL_MEMBERS)
  @IsString({ each: true })
  productIds?: string[];
}

class UpdateCollectionDto {
  @ApiProperty({ description: 'Optimistic lock: the lockVersion you read' }) @IsInt() lockVersion: number;
  @ApiPropertyOptional() @IsOptional() @IsString() @MinLength(1) @MaxLength(255) title?: string;
  @ApiPropertyOptional({ type: 'string', nullable: true }) @IsOptional() @IsString() description?: string | null;
  @ApiPropertyOptional({ type: 'string', nullable: true }) @IsOptional() @IsString() imageMediaId?: string | null;
  @ApiPropertyOptional({ enum: SORT_MODES }) @IsOptional() @IsIn(SORT_MODES) sortMode?: SortMode;
}

class ProductIdsDto {
  @ApiProperty({ type: [String] }) @IsArray() @ArrayMaxSize(MAX_MANUAL_MEMBERS) @IsString({ each: true }) productIds: string[];
}

class SetRulesDto {
  @ApiProperty({ enum: MEMBERSHIP_MODES, description: 'rule: set the rules (a manual list is dropped); manual: convert, keeping the current rule result as the list' })
  @IsIn(MEMBERSHIP_MODES)
  membershipMode: MembershipMode;
  @ApiPropertyOptional({ enum: MATCH_MODES }) @IsOptional() @IsIn(MATCH_MODES) matchMode?: MatchMode;
  @ApiPropertyOptional({ type: [RuleDto] })
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(MAX_RULES)
  @ValidateNested({ each: true })
  @Type(() => RuleDto)
  rules?: RuleDto[];
  @ApiPropertyOptional() @IsOptional() @IsInt() lockVersion?: number;
}

class PreviewDto {
  @ApiProperty({ enum: MATCH_MODES }) @IsIn(MATCH_MODES) matchMode: MatchMode;
  @ApiProperty({ type: [RuleDto] })
  @IsArray()
  @ArrayMaxSize(MAX_RULES)
  @ValidateNested({ each: true })
  @Type(() => RuleDto)
  rules: RuleDto[];
  @ApiPropertyOptional({ default: 1 }) @IsOptional() @IsInt() @Min(1) page: number = 1;
  @ApiPropertyOptional({ default: 20 }) @IsOptional() @IsInt() @Min(1) @Max(200) pageSize: number = 20;
}

@ApiTags('collections')
@ApiErrorResponses()
@Controller('collections')
export class CollectionsController {
  constructor(private readonly collections: CollectionsService) {}

  @Get()
  @RequirePermissions('collections.read')
  @ApiOkResponse({ type: PageDto(CollectionListItemView, 'CollectionPage') })
  list(@Query() q: CollectionListQuery) {
    return this.collections.list(q);
  }

  @Post()
  @RequirePermissions('collections.write')
  @ApiCreatedResponse({ type: CollectionDetailView })
  create(@CurrentActor() actor: Actor, @Body() dto: CreateCollectionDto) {
    return this.collections.create(actor, dto);
  }

  /** Evaluate rules that are not saved yet (new collection). */
  @Post('preview')
  @HttpCode(200)
  @RequirePermissions('collections.read')
  @ApiOkResponse({ type: PageDto(CollectionMemberView, 'CollectionPreviewPage') })
  previewNew(@Body() dto: PreviewDto) {
    return this.collections.preview(null, dto);
  }

  @Get(':id')
  @RequirePermissions('collections.read')
  @ApiOkResponse({ type: CollectionDetailView })
  get(@Param('id') id: string) {
    return this.collections.get(id);
  }

  @Patch(':id')
  @RequirePermissions('collections.write')
  @ApiOkResponse({ type: CollectionDetailView })
  update(@CurrentActor() actor: Actor, @Param('id') id: string, @Body() dto: UpdateCollectionDto) {
    const { lockVersion, ...rest } = dto;
    return this.collections.update(actor, id, lockVersion, rest);
  }

  /** Archive (soft delete). Platform collections are not deleted. */
  @Delete(':id')
  @RequirePermissions('collections.write')
  @ApiOkResponse({ type: CollectionDetailView })
  archive(@CurrentActor() actor: Actor, @Param('id') id: string) {
    return this.collections.setArchived(actor, id, true);
  }

  @Post(':id/restore')
  @HttpCode(200)
  @RequirePermissions('collections.write')
  @ApiOkResponse({ type: CollectionDetailView })
  restore(@CurrentActor() actor: Actor, @Param('id') id: string) {
    return this.collections.setArchived(actor, id, false);
  }

  /** Manual list, or the current rule result. */
  @Get(':id/members')
  @RequirePermissions('collections.read')
  @ApiOkResponse({ type: PageDto(CollectionMemberView, 'CollectionMemberPage') })
  members(@Param('id') id: string, @Query() q: PageQuery) {
    return this.collections.members(id, q);
  }

  @Put(':id/members')
  @RequirePermissions('collections.write')
  @ApiOkResponse({ type: CollectionMemberCountView })
  replaceMembers(@CurrentActor() actor: Actor, @Param('id') id: string, @Body() dto: ProductIdsDto) {
    return this.collections.replaceMembers(actor, id, dto.productIds);
  }

  @Post(':id/members')
  @HttpCode(200)
  @RequirePermissions('collections.write')
  @ApiOkResponse({ type: CollectionMemberCountView })
  addMembers(@CurrentActor() actor: Actor, @Param('id') id: string, @Body() dto: ProductIdsDto) {
    return this.collections.addMembers(actor, id, dto.productIds);
  }

  @Delete(':id/members/:productId')
  @HttpCode(204)
  @RequirePermissions('collections.write')
  @ApiNoContentResponse()
  async removeMember(@CurrentActor() actor: Actor, @Param('id') id: string, @Param('productId') productId: string) {
    await this.collections.removeMember(actor, id, productId);
  }

  /** Put these members first, in this order. */
  @Post(':id/members/reorder')
  @HttpCode(204)
  @RequirePermissions('collections.write')
  @ApiNoContentResponse()
  async reorder(@CurrentActor() actor: Actor, @Param('id') id: string, @Body() dto: ProductIdsDto) {
    await this.collections.reorder(actor, id, dto.productIds);
  }

  @Put(':id/rules')
  @RequirePermissions('collections.write')
  @ApiOkResponse({ type: CollectionDetailView })
  setRules(@CurrentActor() actor: Actor, @Param('id') id: string, @Body() dto: SetRulesDto) {
    return this.collections.setRules(actor, id, dto);
  }

  @Post(':id/preview')
  @HttpCode(200)
  @RequirePermissions('collections.read')
  @ApiOkResponse({ type: PageDto(CollectionMemberView, 'CollectionRulePreviewPage') })
  preview(@Param('id') id: string, @Body() dto: PreviewDto) {
    return this.collections.preview(id, dto);
  }

  @Get(':id/channels')
  @RequirePermissions('collections.read')
  @ApiOkResponse({ type: [CollectionChannelView] })
  channels(@Param('id') id: string) {
    return this.collections.channels(id);
  }
}

@Module({
  imports: [ChannelsModule],
  controllers: [CollectionsController],
  providers: [CollectionsService],
  exports: [CollectionsService],
})
export class CollectionsModule {}
