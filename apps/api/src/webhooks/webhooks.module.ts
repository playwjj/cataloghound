import { Body, Controller, Delete, Get, HttpCode, Module, Param, Patch, Post, Query } from '@nestjs/common';
import { ApiProperty, ApiPropertyOptional, ApiTags } from '@nestjs/swagger';
import { ArrayMaxSize, IsArray, IsIn, IsOptional, IsString, MaxLength, MinLength } from 'class-validator';
import { CurrentActor, type Actor } from '../auth/actor.js';
import { RequirePermissions } from '../auth/decorators.js';
import { CatalogModule } from '../catalog/catalog.module.js';
import { EmptyQuery, PageQuery } from '../common/pagination.js';
import { InventoryModule } from '../inventory/inventory.module.js';
import { OrdersModule } from '../orders/orders.module.js';
import { PricingModule } from '../pricing/pricing.module.js';
import { WEBHOOK_TOPICS, WebhooksService } from './webhooks.service.js';

class CreateWebhookDto {
  @ApiProperty() @IsString() @MinLength(1) @MaxLength(120) name: string;
  @ApiProperty({ example: 'https://erp.example.com/hooks/cataloghound' }) @IsString() @MaxLength(2048) url: string;
  @ApiProperty({ enum: WEBHOOK_TOPICS, isArray: true })
  @IsArray()
  @ArrayMaxSize(20)
  @IsString({ each: true })
  topics: string[];
}

class UpdateWebhookDto {
  @ApiPropertyOptional() @IsOptional() @IsString() @MinLength(1) @MaxLength(120) name?: string;
  @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(2048) url?: string;
  @ApiPropertyOptional({ enum: WEBHOOK_TOPICS, isArray: true })
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(20)
  @IsString({ each: true })
  topics?: string[];
  @ApiPropertyOptional({ enum: ['active', 'disabled'] }) @IsOptional() @IsIn(['active', 'disabled']) status?: 'active' | 'disabled';
}

class DeliveryQuery extends PageQuery {
  @ApiPropertyOptional({ enum: ['pending', 'delivered', 'failed'] })
  @IsOptional()
  @IsIn(['pending', 'delivered', 'failed'])
  status?: string;
}

@ApiTags('webhooks')
@Controller()
export class OutboundWebhooksController {
  constructor(private readonly webhooks: WebhooksService) {}

  @Get('webhook-topics')
  @RequirePermissions('webhooks.manage')
  topics(@Query() _q: EmptyQuery) {
    return WEBHOOK_TOPICS;
  }

  @Get('webhook-subscriptions')
  @RequirePermissions('webhooks.manage')
  list(@Query() _q: EmptyQuery) {
    return this.webhooks.list();
  }

  /** The signing secret is returned once, here and on rotation. */
  @Post('webhook-subscriptions')
  @RequirePermissions('webhooks.manage')
  create(@CurrentActor() actor: Actor, @Body() dto: CreateWebhookDto) {
    return this.webhooks.create(actor, dto);
  }

  @Get('webhook-subscriptions/:id')
  @RequirePermissions('webhooks.manage')
  get(@Param('id') id: string) {
    return this.webhooks.get(id);
  }

  @Patch('webhook-subscriptions/:id')
  @RequirePermissions('webhooks.manage')
  update(@CurrentActor() actor: Actor, @Param('id') id: string, @Body() dto: UpdateWebhookDto) {
    return this.webhooks.update(actor, id, dto);
  }

  @Delete('webhook-subscriptions/:id')
  @HttpCode(204)
  @RequirePermissions('webhooks.manage')
  remove(@CurrentActor() actor: Actor, @Param('id') id: string) {
    return this.webhooks.remove(actor, id);
  }

  @Post('webhook-subscriptions/:id/rotate-secret')
  @HttpCode(200)
  @RequirePermissions('webhooks.manage')
  rotate(@CurrentActor() actor: Actor, @Param('id') id: string) {
    return this.webhooks.rotateSecret(actor, id);
  }

  /** Send a ping now and return the delivery result. */
  @Post('webhook-subscriptions/:id/test')
  @HttpCode(200)
  @RequirePermissions('webhooks.manage')
  test(@CurrentActor() actor: Actor, @Param('id') id: string) {
    return this.webhooks.test(actor, id);
  }

  @Get('webhook-subscriptions/:id/deliveries')
  @RequirePermissions('webhooks.manage')
  deliveries(@Param('id') id: string, @Query() q: DeliveryQuery) {
    return this.webhooks.deliveries(id, q);
  }

  @Get('webhook-deliveries/:id')
  @RequirePermissions('webhooks.manage')
  delivery(@Param('id') id: string) {
    return this.webhooks.delivery(id);
  }

  @Post('webhook-deliveries/:id/redeliver')
  @RequirePermissions('webhooks.manage')
  redeliver(@CurrentActor() actor: Actor, @Param('id') id: string) {
    return this.webhooks.redeliver(actor, id);
  }
}

@Module({
  imports: [CatalogModule, InventoryModule, PricingModule, OrdersModule],
  controllers: [OutboundWebhooksController],
  providers: [WebhooksService],
  exports: [WebhooksService],
})
export class WebhooksModule {}
