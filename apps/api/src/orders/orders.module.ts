import { Body, Controller, Delete, Get, HttpCode, Inject, Module, Param, Patch, Post, Query } from '@nestjs/common';
import { ApiCreatedResponse, ApiNoContentResponse, ApiOkResponse, ApiProperty, ApiPropertyOptional, ApiTags } from '@nestjs/swagger';
import { Transform } from 'class-transformer';
import { ArrayMaxSize, ArrayMinSize, IsArray, IsBoolean, IsIn, IsInt, IsObject, IsOptional, IsString, MaxLength } from 'class-validator';
import { can, CurrentActor, type Actor } from '../auth/actor.js';
import { RequirePermissions } from '../auth/decorators.js';
import { AdapterRegistry } from '../channels/adapters.js';
import { ChannelsModule } from '../channels/channels.module.js';
import { PageQuery } from '../common/pagination.js';
import { DATABASE, type Database } from '../db/database.js';
import { InventoryModule } from '../inventory/inventory.module.js';
import {
  ApiErrorResponses,
  CustomerView,
  OrderDetailView,
  OrderView,
  PageDto,
  ReviewDecisionView,
  ReviewQueueItemView,
  ReviewRuleView,
  ReviewSummaryView,
  GiftRuleView,
} from '../common/responses.js';
import { REVIEW_STATUSES, RULE_TYPES, ReviewService, SHIPPABLE } from './review.js';
import { MANUAL_PLATFORM, ManualOrdersService } from './manual-orders.js';
import { GIFT_TRIGGERS, GiftsService } from './gifts.js';
import { CustomersService } from './customers.service.js';
import { OrdersService } from './orders.service.js';

const toBoolean = ({ value }: { value: unknown }) => value === true || value === 'true' || value === '1';

class OrderQuery extends PageQuery {
  @ApiPropertyOptional({ description: 'Order name, email, phone, customer or SKU' }) @IsOptional() @IsString() q?: string;
  @ApiPropertyOptional() @IsOptional() @IsString() connectionId?: string;
  @ApiPropertyOptional() @IsOptional() @IsString() customerId?: string;
  @ApiPropertyOptional() @IsOptional() @IsString() financialStatus?: string;
  @ApiPropertyOptional() @IsOptional() @IsString() fulfillmentStatus?: string;
  @ApiPropertyOptional({ description: 'Only orders with unmatched lines or stock problems' })
  @IsOptional()
  @Transform(toBoolean)
  @IsBoolean()
  problems?: boolean;
  @ApiPropertyOptional({ description: 'Only orders with a shipment that failed to reach the store' })
  @IsOptional()
  @Transform(toBoolean)
  @IsBoolean()
  shipmentFailed?: boolean;
  @ApiPropertyOptional({ enum: REVIEW_STATUSES }) @IsOptional() @IsIn(REVIEW_STATUSES) reviewStatus?: string;
}

class CustomerQuery extends PageQuery {
  @ApiPropertyOptional({ description: 'Name, email or phone' }) @IsOptional() @IsString() q?: string;
  @ApiPropertyOptional() @IsOptional() @IsString() tag?: string;
}

class UpdateCustomerDto {
  @ApiPropertyOptional({ type: [String] })
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(50)
  @IsString({ each: true })
  @MaxLength(64, { each: true })
  tags?: string[];
  @ApiPropertyOptional({ type: 'string', nullable: true }) @IsOptional() @IsString() @MaxLength(5000) note?: string | null;
}

@ApiTags('orders')
@ApiErrorResponses()
@Controller('orders')
export class OrdersController {
  constructor(
    private readonly orders: OrdersService,
    private readonly registry: AdapterRegistry,
    @Inject(DATABASE) private readonly db: Database,
  ) {}

  @Get()
  @RequirePermissions('orders.read')
  @ApiOkResponse({ type: PageDto(OrderView, 'OrderPage') })
  list(@Query() q: OrderQuery) {
    return this.orders.list(q);
  }

  @Get(':id')
  @RequirePermissions('orders.read')
  @ApiOkResponse({ type: OrderDetailView })
  async get(@CurrentActor() actor: Actor, @Param('id') id: string) {
    const o = await this.orders.get(id);
    const c = await this.db.selectFrom('channel_connections').select(['platform', 'status', 'archived_at', 'settings']).where('id', '=', o.connectionId).executeTakeFirst();
    // Manual (file) orders are shipped locally; channel orders need a store that accepts fulfillments.
    const supports = !!c && (c.platform === MANUAL_PLATFORM || this.registry.profile(c).capabilities.includes('fulfillment.push'));
    const open = o.lineItems.some((l) => l.currentQuantity > l.fulfilledQuantity);
    return {
      ...o,
      // Customer contact details beyond what the order itself carries need customers.read.
      customer: o.customer && !can(actor, 'customers.read') ? { id: o.customer.id, displayName: o.customer.displayName } : o.customer,
      canFulfill:
        can(actor, 'orders.fulfill') && supports && c?.status === 'active' && !c.archived_at && !o.cancelledAt && open && SHIPPABLE.includes(o.reviewStatus),
    };
  }
}

@ApiTags('customers')
@ApiErrorResponses()
@Controller('customers')
export class CustomersController {
  constructor(private readonly customers: CustomersService) {}

  @Get()
  @RequirePermissions('customers.read')
  @ApiOkResponse({ type: PageDto(CustomerView, 'CustomerPage') })
  list(@Query() q: CustomerQuery) {
    return this.customers.list(q);
  }

  @Get(':id')
  @RequirePermissions('customers.read')
  @ApiOkResponse({ type: CustomerView })
  get(@Param('id') id: string) {
    return this.customers.get(id);
  }

  @Patch(':id')
  @RequirePermissions('customers.write')
  @ApiOkResponse({ type: CustomerView })
  update(@CurrentActor() actor: Actor, @Param('id') id: string, @Body() dto: UpdateCustomerDto) {
    return this.customers.update(actor, id, dto);
  }
}

class ReviewRuleDto {
  @ApiProperty({ enum: RULE_TYPES }) @IsIn(RULE_TYPES) type: string;
  @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(120) name?: string;
  @ApiPropertyOptional({ default: true }) @IsOptional() @IsBoolean() enabled?: boolean;
  @ApiPropertyOptional({
    type: 'object',
    additionalProperties: true,
    description:
      'amount_over {amount, currency}; risk_words {words[], fields[name|address|note|email]}; incomplete_address {require[name|address1|city|zip|country|phone], allowNoAddress}; duplicate_order {withinHours}; stock_problem {unmatchedLines, stockErrors, oversold}; always_review {connectionIds[], customerIds[], customerTags[]}',
  })
  @IsOptional()
  @IsObject()
  params?: Record<string, unknown>;
}

class UpdateReviewRuleDto {
  @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(120) name?: string;
  @ApiPropertyOptional() @IsOptional() @IsBoolean() enabled?: boolean;
  @ApiPropertyOptional({ type: 'object', additionalProperties: true }) @IsOptional() @IsObject() params?: Record<string, unknown>;
  @ApiPropertyOptional() @IsOptional() @IsInt() position?: number;
}

class ReviewQueueQuery extends PageQuery {
  @ApiPropertyOptional({ enum: RULE_TYPES, description: 'Only orders held by this rule type' }) @IsOptional() @IsIn(RULE_TYPES) type?: string;
  @ApiPropertyOptional({ enum: ['held', 'rejected'], default: 'held' }) @IsOptional() @IsIn(['held', 'rejected']) status?: string;
}

class ReviewDecisionDto {
  @ApiProperty({ type: [String] }) @IsArray() @ArrayMinSize(1) @ArrayMaxSize(500) @IsString({ each: true }) orderIds: string[];
  @ApiPropertyOptional({ description: 'Required when rejecting; written to the order timeline' }) @IsOptional() @IsString() @MaxLength(900) note?: string;
}

/**
 * Order review (v2.1): orders held by review rules wait here before they may
 * ship. Approving releases them to shipping; rejecting records why (cancel the
 * order in the store - stock is released when the cancellation is pulled).
 */
@ApiTags('order review')
@ApiErrorResponses()
@Controller('order-review')
export class ReviewController {
  constructor(private readonly review: ReviewService) {}

  @Get('rules')
  @RequirePermissions('orders.review')
  @ApiOkResponse({ type: [ReviewRuleView] })
  rules() {
    return this.review.listRules();
  }

  @Post('rules')
  @RequirePermissions('orders.review')
  @ApiCreatedResponse({ type: ReviewRuleView })
  createRule(@CurrentActor() actor: Actor, @Body() dto: ReviewRuleDto) {
    return this.review.createRule(actor, dto);
  }

  @Patch('rules/:id')
  @RequirePermissions('orders.review')
  @ApiOkResponse({ type: ReviewRuleView })
  updateRule(@CurrentActor() actor: Actor, @Param('id') id: string, @Body() dto: UpdateReviewRuleDto) {
    return this.review.updateRule(actor, id, dto);
  }

  @Delete('rules/:id')
  @HttpCode(204)
  @RequirePermissions('orders.review')
  @ApiNoContentResponse()
  async deleteRule(@CurrentActor() actor: Actor, @Param('id') id: string) {
    await this.review.deleteRule(actor, id);
  }

  @Get('queue')
  @RequirePermissions('orders.review')
  @ApiOkResponse({ type: PageDto(ReviewQueueItemView, 'ReviewQueuePage') })
  queue(@Query() q: ReviewQueueQuery) {
    return this.review.queue(q);
  }

  @Get('summary')
  @RequirePermissions('orders.read')
  @ApiOkResponse({ type: ReviewSummaryView })
  summary() {
    return this.review.summary();
  }

  @Post('approve')
  @HttpCode(200)
  @RequirePermissions('orders.review')
  @ApiOkResponse({ type: ReviewDecisionView })
  approve(@CurrentActor() actor: Actor, @Body() dto: ReviewDecisionDto) {
    return this.review.decide(actor, dto.orderIds, 'approve', dto.note);
  }

  @Post('reject')
  @HttpCode(200)
  @RequirePermissions('orders.review')
  @ApiOkResponse({ type: ReviewDecisionView })
  reject(@CurrentActor() actor: Actor, @Body() dto: ReviewDecisionDto) {
    return this.review.decide(actor, dto.orderIds, 'reject', dto.note);
  }
}

class GiftRuleDto {
  @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(120) name?: string;
  @ApiPropertyOptional({ default: true }) @IsOptional() @IsBoolean() enabled?: boolean;
  @ApiProperty({ enum: GIFT_TRIGGERS }) @IsIn(GIFT_TRIGGERS) trigger: string;
  @ApiPropertyOptional({ type: 'object', additionalProperties: true, description: 'order_total_over {amount, currency}; contains_sku {skus[], minQuantity}' })
  @IsOptional()
  @IsObject()
  params?: Record<string, unknown>;
  @ApiProperty({ description: 'SKU given away' }) @IsString() giftSku: string;
  @ApiPropertyOptional({ default: 1 }) @IsOptional() @IsInt() giftQuantity?: number;
}

class UpdateGiftRuleDto {
  @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(120) name?: string;
  @ApiPropertyOptional() @IsOptional() @IsBoolean() enabled?: boolean;
  @ApiPropertyOptional({ type: 'object', additionalProperties: true }) @IsOptional() @IsObject() params?: Record<string, unknown>;
  @ApiPropertyOptional() @IsOptional() @IsString() giftSku?: string;
  @ApiPropertyOptional() @IsOptional() @IsInt() giftQuantity?: number;
}

/** Gift rules (v2.5): free items added to qualifying orders; local only, never written to the store. */
@ApiTags('order review')
@ApiErrorResponses()
@Controller('gift-rules')
export class GiftRulesController {
  constructor(private readonly gifts: GiftsService) {}

  @Get()
  @RequirePermissions('orders.review')
  @ApiOkResponse({ type: [GiftRuleView] })
  list() {
    return this.gifts.listRules();
  }

  @Post()
  @RequirePermissions('orders.review')
  @ApiCreatedResponse({ type: GiftRuleView })
  create(@CurrentActor() actor: Actor, @Body() dto: GiftRuleDto) {
    return this.gifts.createRule(actor, dto);
  }

  @Patch(':id')
  @RequirePermissions('orders.review')
  @ApiOkResponse({ type: GiftRuleView })
  update(@CurrentActor() actor: Actor, @Param('id') id: string, @Body() dto: UpdateGiftRuleDto) {
    return this.gifts.updateRule(actor, id, dto);
  }

  @Delete(':id')
  @HttpCode(204)
  @RequirePermissions('orders.review')
  @ApiNoContentResponse()
  async remove(@CurrentActor() actor: Actor, @Param('id') id: string) {
    await this.gifts.deleteRule(actor, id);
  }
}

@Module({
  imports: [InventoryModule, ChannelsModule],
  controllers: [OrdersController, CustomersController, ReviewController, GiftRulesController],
  providers: [OrdersService, CustomersService, ReviewService, ManualOrdersService, GiftsService],
  exports: [OrdersService, CustomersService, ReviewService, ManualOrdersService, GiftsService],
})
export class OrdersModule {}

