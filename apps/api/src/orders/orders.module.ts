import { Body, Controller, Get, Inject, Module, Param, Patch, Query } from '@nestjs/common';
import { ApiOkResponse, ApiPropertyOptional, ApiTags } from '@nestjs/swagger';
import { Transform } from 'class-transformer';
import { ArrayMaxSize, IsArray, IsBoolean, IsOptional, IsString, MaxLength } from 'class-validator';
import { can, CurrentActor, type Actor } from '../auth/actor.js';
import { RequirePermissions } from '../auth/decorators.js';
import { AdapterRegistry } from '../channels/adapters.js';
import { ChannelsModule } from '../channels/channels.module.js';
import { PageQuery } from '../common/pagination.js';
import { DATABASE, type Database } from '../db/database.js';
import { InventoryModule } from '../inventory/inventory.module.js';
import { ApiErrorResponses, CustomerView, OrderDetailView, OrderView, PageDto } from '../common/responses.js';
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
    const c = await this.db.selectFrom('channel_connections').select(['platform', 'status', 'archived_at']).where('id', '=', o.connectionId).executeTakeFirst();
    const supports = !!c && this.registry.has(c.platform) && this.registry.get(c.platform).capabilities.includes('fulfillment.push');
    const open = o.lineItems.some((l) => l.currentQuantity > l.fulfilledQuantity);
    return {
      ...o,
      // Customer contact details beyond what the order itself carries need customers.read.
      customer: o.customer && !can(actor, 'customers.read') ? { id: o.customer.id, displayName: o.customer.displayName } : o.customer,
      canFulfill: can(actor, 'orders.fulfill') && supports && c?.status === 'active' && !c.archived_at && !o.cancelledAt && open,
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

@Module({
  imports: [InventoryModule, ChannelsModule],
  controllers: [OrdersController, CustomersController],
  providers: [OrdersService, CustomersService],
  exports: [OrdersService, CustomersService],
})
export class OrdersModule {}

