import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Inject,
  Module,
  OnModuleInit,
  Param,
  Post,
  Put,
  Query,
  Req,
} from '@nestjs/common';
import { ApiCreatedResponse, ApiOkResponse, ApiProperty, ApiPropertyOptional, ApiTags } from '@nestjs/swagger';
import { Transform, Type } from 'class-transformer';
import { IsArray, IsBoolean, IsIn, IsInt, IsObject, IsOptional, IsString, Max, MaxLength, Min, ValidateNested } from 'class-validator';
import type { Request } from 'express';
import { can, CurrentActor, type Actor } from '../auth/actor.js';
import { Public, RequirePermissions } from '../auth/decorators.js';
import { AuditService } from '../audit/audit.service.js';
import { QualityModule } from '../quality/quality.module.js';
import { ReadinessService } from '../quality/readiness.service.js';
import { CatalogModule } from '../catalog/catalog.module.js';
import { AdapterRegistry } from '../channels/adapters.js';
import { ChannelsModule } from '../channels/channels.module.js';
import { ConnectionsService } from '../channels/connections.service.js';
import { readSyncSettings, validateSyncSettings, type SyncSettings } from '../channels/sync-settings.js';
import { APP_CONFIG, type AppConfig } from '../config.js';
import { DATABASE, type Database } from '../db/database.js';
import { ApiError, invalid, notFound } from '../common/errors.js';
import { randomToken } from '../common/ids.js';
import { PageQuery } from '../common/pagination.js';
import { SyncHealthService } from './sync-health.js';
import { toIntValue } from '../common/transforms.js';
import { InventoryModule } from '../inventory/inventory.module.js';
import { JobsService } from '../jobs/jobs.service.js';
import { MetafieldsModule } from '../metafields/metafields.module.js';
import { OrdersModule } from '../orders/orders.module.js';
import { FulfillmentView } from '../common/responses.js';
import { FulfillmentsService } from './fulfillments.service.js';
import { PricingModule } from '../pricing/pricing.module.js';
import { ConflictsService, RESOLUTIONS, type Resolution } from './conflicts.service.js';
import { SyncDispatcher } from './dispatcher.js';
import { ProductSync } from './product-sync.js';
import { SyncBase } from './sync-base.js';
import { SYNC_JOB, SyncJobs } from './sync-jobs.js';
import { CollectionsModule } from '../collections/collections.module.js';
import { COLLECTION_JOB, CollectionSync } from './collection-sync.js';
import { JobView, PageDto, ShipBatchView, ShippingSuggestionView } from '../common/responses.js';
import { ShippingService } from './shipping.js';
import { EVENT_TYPES } from '../channels/connector-protocol.js';

const toBoolean = ({ value }: { value: unknown }) => value === true || value === 'true' || value === '1';

function requireAny(actor: Actor, ...perms: string[]) {
  if (!perms.some((p) => can(actor, p))) {
    throw new ApiError(HttpStatus.FORBIDDEN, 'forbidden', `Missing permission ${perms.join(' or ')}`, { missing: perms });
  }
}

class SyncSettingsDto {
  @ApiPropertyOptional() @IsOptional() @IsBoolean() autoPushProducts?: boolean;
  @ApiPropertyOptional() @IsOptional() @IsBoolean() autoPushInventory?: boolean;
  @ApiPropertyOptional() @IsOptional() @IsBoolean() pullOrders?: boolean;
  @ApiPropertyOptional() @IsOptional() @IsInt() @Min(1) @Max(1440) orderPullMinutes?: number;
  @ApiPropertyOptional({ type: 'string', nullable: true }) @IsOptional() @IsString() currency?: string | null;
  @ApiPropertyOptional({ enum: ['active', 'draft'] }) @IsOptional() @IsIn(['active', 'draft']) productStatus?: 'active' | 'draft';
  @ApiPropertyOptional({ type: 'object', additionalProperties: { type: 'string' }, description: 'internal location id -> channel location id' })
  @IsOptional()
  @IsObject()
  locationMap?: Record<string, string>;
  @ApiPropertyOptional({ type: 'string', nullable: true }) @IsOptional() @IsString() orderLocationId?: string | null;
  @ApiPropertyOptional() @IsOptional() @IsBoolean() pushImages?: boolean;
}

class ConnectorEventDto {
  @ApiProperty({ enum: EVENT_TYPES }) @IsIn(EVENT_TYPES) type!: (typeof EVENT_TYPES)[number];
}

class PushProductsDto {
  @ApiPropertyOptional({ type: [String] }) @IsOptional() @IsArray() @IsString({ each: true }) productIds?: string[];
  @ApiPropertyOptional({ description: 'All published products plus everything already on the channel' })
  @IsOptional()
  @IsBoolean()
  all?: boolean;
  @ApiPropertyOptional({ description: 'Write every product even when nothing differs from the channel' })
  @IsOptional()
  @IsBoolean()
  force?: boolean;
}

class LinkDto {
  @ApiPropertyOptional({ description: 'Create draft products for channel products without matching SKUs' })
  @IsOptional()
  @IsBoolean()
  importUnmatched?: boolean;
}

class ConflictQuery extends PageQuery {
  @ApiPropertyOptional({ enum: ['open', 'resolved'] }) @IsOptional() @IsIn(['open', 'resolved']) status?: string;
  @ApiPropertyOptional() @IsOptional() @IsString() connectionId?: string;
  @ApiPropertyOptional() @IsOptional() @IsString() productId?: string;
}

class ResolveDto {
  @ApiProperty({ enum: RESOLUTIONS, description: 'library = push our value; channel = take the channel value into the library' })
  @IsIn(RESOLUTIONS)
  resolution!: Resolution;
}

class FulfillmentLineDto {
  @ApiProperty() @IsString() lineItemId: string;
  @ApiProperty({ description: 'An integer string is accepted and converted' })
  @Transform(toIntValue)
  @IsInt()
  @Min(1)
  quantity: number;
}

class CreateFulfillmentDto {
  @ApiPropertyOptional({ type: [FulfillmentLineDto], description: 'Omit to fulfill everything still to ship' })
  @IsOptional()
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => FulfillmentLineDto)
  lines?: FulfillmentLineDto[];
  @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(128) trackingCompany?: string;
  @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(128) trackingNumber?: string;
  @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(1024) trackingUrl?: string;
  @ApiPropertyOptional() @IsOptional() @IsBoolean() notifyCustomer?: boolean;
}

@ApiTags('sync')
@Controller()
export class SyncController {
  constructor(
    @Inject(DATABASE) private readonly db: Database,
    @Inject(APP_CONFIG) private readonly cfg: AppConfig,
    private readonly base: SyncBase,
    private readonly connections: ConnectionsService,
    private readonly registry: AdapterRegistry,
    private readonly jobs: JobsService,
    private readonly conflicts: ConflictsService,
    private readonly audit: AuditService,
    private readonly dispatcher: SyncDispatcher,
    private readonly readiness: ReadinessService,
    private readonly syncHealth: SyncHealthService,
  ) {}

  /** v3.2: per connection, jobs and their failure reasons, what is waiting, connector state. */
  @Get('sync/health')
  async health(@CurrentActor() actor: Actor, @Query('days') days?: string) {
    requireAny(actor, 'sync.operate', 'channels.manage');
    const d = Math.min(90, Math.max(1, Number(days) || 7));
    return this.syncHealth.health(actor, d);
  }

  private async operate(actor: Actor, id: string, capability?: string) {
    requireAny(actor, 'sync.operate');
    const c = await this.connections.assertCanOperate(actor, id);
    const adapter = this.registry.get(c.platform);
    if (!adapter.connect) throw invalid(`${adapter.displayName} does not support sync yet`);
    if (capability && !this.registry.profile(c).capabilities.includes(capability as never)) {
      throw invalid(`${adapter.displayName} does not support ${capability}`);
    }
    return c;
  }

  @Get('channels/connections/:id/remote-locations')
  async remoteLocations(@CurrentActor() actor: Actor, @Param('id') id: string) {
    requireAny(actor, 'channels.manage', 'sync.operate');
    await this.connections.get(actor, id);
    const client = await this.base.client(id);
    try {
      return await client.listLocations();
    } catch (e) {
      throw invalid(`Could not read locations from the channel: ${(e as Error).message}`);
    }
  }

  @Put('channels/connections/:id/sync-settings')
  @RequirePermissions('channels.manage')
  async setSettings(@CurrentActor() actor: Actor, @Param('id') id: string, @Body() dto: SyncSettingsDto) {
    const c = await this.base.connection(id);
    if (c.archived_at) throw invalid('The connection is archived');
    const current = readSyncSettings(c.sync_settings);
    const next = validateSyncSettings(dto as Partial<SyncSettings>, current);
    const locIds = [...Object.keys(next.locationMap), ...(next.orderLocationId ? [next.orderLocationId] : [])];
    if (locIds.length) {
      const found = await this.db.selectFrom('locations').select('id').where('id', 'in', locIds).execute();
      const unknown = locIds.filter((l) => !found.some((f) => f.id === l));
      if (unknown.length) throw invalid('Unknown locations', { locationIds: unknown });
    }
    await this.db
      .updateTable('channel_connections')
      .set({ sync_settings: JSON.stringify(next), updated_at: new Date() })
      .where('id', '=', id)
      .execute();
    // The price check uses the store currency.
    if (next.currency !== current.currency) await this.readiness.invalidate(id);
    await this.audit.record(actor, {
      action: 'channel.sync_settings_updated',
      entityType: 'channel_connection',
      entityId: id,
      changes: { before: current, after: next },
    });
    return this.connections.get(actor, id);
  }

  @Post('channels/connections/:id/sync/products')
  async pushProducts(@CurrentActor() actor: Actor, @Param('id') id: string, @Body() dto: PushProductsDto) {
    await this.operate(actor, id, 'product.push');
    if (!dto.all && !dto.productIds?.length) throw invalid('Give productIds or all: true');
    return this.jobs.enqueue(actor, SYNC_JOB.pushProducts, { productIds: dto.productIds, all: !!dto.all, ...(dto.force ? { force: true } : {}) }, { connectionId: id });
  }

  @Post('channels/connections/:id/sync/inventory')
  async pushInventory(@CurrentActor() actor: Actor, @Param('id') id: string) {
    await this.operate(actor, id, 'inventory.push');
    return this.jobs.enqueue(actor, SYNC_JOB.pushInventory, { all: true }, { connectionId: id });
  }

  @Post('channels/connections/:id/sync/orders')
  async pullOrders(@CurrentActor() actor: Actor, @Param('id') id: string) {
    await this.operate(actor, id, 'order.pull');
    return this.jobs.enqueue(actor, SYNC_JOB.pullOrders, {}, { connectionId: id });
  }

  @Post('channels/connections/:id/sync/link')
  async link(@CurrentActor() actor: Actor, @Param('id') id: string, @Body() dto: LinkDto) {
    await this.operate(actor, id, 'product.pull');
    return this.jobs.enqueue(actor, SYNC_JOB.linkProducts, { importUnmatched: !!dto.importUnmatched }, { connectionId: id });
  }

  /**
   * Connectors (v2.7) report changes here with an API token holding
   * sync.operate; CatalogHound then pulls (orders.changed -> an order pull).
   */
  /** Copy translations the store has into the library where the library has none (v3.1). */
  @Post('channels/connections/:id/sync/translations')
  async pullTranslations(@CurrentActor() actor: Actor, @Param('id') id: string) {
    await this.operate(actor, id, 'product.translations');
    return this.jobs.enqueue(actor, SYNC_JOB.pullTranslations, {}, { connectionId: id });
  }

  @Post('channels/connections/:id/events')
  @HttpCode(202)
  @RequirePermissions('sync.operate')
  @ApiOkResponse({ description: 'Accepted' })
  async event(@CurrentActor() actor: Actor, @Param('id') id: string, @Body() dto: ConnectorEventDto) {
    const c = await this.connections.assertCanOperate(actor, id);
    if (dto.type === 'orders.changed') {
      if (!this.registry.profile(c).capabilities.includes('order.pull')) throw invalid('This store does not pull orders');
      await this.dispatcher.requestOrderPull(id);
    }
    return { accepted: true };
  }

  /** Register order webhooks on the channel (needs PUBLIC_URL). */
  @Post('channels/connections/:id/webhooks')
  @HttpCode(200)
  @RequirePermissions('channels.manage')
  async registerWebhooks(@CurrentActor() actor: Actor, @Param('id') id: string) {
    if (!this.cfg.publicUrl) throw invalid('Set PUBLIC_URL (the https address of this server) to receive webhooks');
    const c = await this.base.connection(id);
    const adapter = this.registry.get(c.platform);
    if (!adapter.connect || !adapter.webhookSecret) throw invalid(`${adapter.displayName} webhooks are not supported`);
    const config = await this.connections.config(id);
    let secret = adapter.webhookSecret(config);
    if (!secret && c.platform === 'woocommerce') {
      secret = randomToken(24);
      await this.connections.setInternalCredential(id, 'webhookSecret', secret);
    }
    if (!secret) throw invalid('Enter the app client secret (API secret key) in the connection credentials first');
    const client = await this.base.client(id);
    const url = `${this.cfg.publicUrl}/v1/webhooks/channels/${id}`;
    let result: string[];
    try {
      result = await client.registerWebhooks(url, secret);
    } catch (e) {
      throw invalid(`Webhook registration failed: ${(e as Error).message}`);
    }
    await this.audit.record(actor, {
      action: 'channel.webhooks_registered',
      entityType: 'channel_connection',
      entityId: id,
      changes: { url, result },
    });
    return { url, result };
  }

  /** Sync status of one product on every channel (product page). */
  @Get('products/:id/channels')
  @RequirePermissions('catalog.read')
  async productChannels(@CurrentActor() actor: Actor, @Param('id') id: string) {
    const rows = await this.db
      .selectFrom('channel_connections as c')
      .leftJoin('channel_mappings as m', (j) =>
        j.onRef('m.connection_id', '=', 'c.id').on('m.object_type', '=', 'product').on('m.internal_id', '=', id),
      )
      .leftJoin('channel_sync_state as s', (j) =>
        j.onRef('s.connection_id', '=', 'c.id').on('s.object_type', '=', 'product').on('s.internal_id', '=', id),
      )
      .select([
        'c.id',
        'c.name',
        'c.platform',
        'c.status',
        'm.external_id',
        'm.last_synced_at',
        's.pushed_version',
        's.pushed_at',
        's.last_error',
      ])
      .where('c.archived_at', 'is', null)
      .orderBy('c.name')
      .execute();
    const open = await this.db
      .selectFrom('sync_conflicts')
      .select(['connection_id', (eb) => eb.fn.countAll<number>().as('n')])
      .where('product_id', '=', id)
      .where('status', '=', 'open')
      .groupBy('connection_id')
      .execute();
    const canOperate = can(actor, 'sync.operate');
    return rows.map((r) => ({
      connection: { id: r.id, name: r.name, platform: r.platform, status: r.status },
      externalId: r.external_id,
      lastSyncedAt: r.last_synced_at,
      pushedVersion: r.pushed_version,
      pushedAt: r.pushed_at,
      lastError: r.last_error,
      openConflicts: Number(open.find((o) => o.connection_id === r.id)?.n ?? 0),
      canPush: canOperate && r.status === 'active',
    }));
  }

  @Get('sync/conflicts')
  conflictList(@CurrentActor() actor: Actor, @Query() q: ConflictQuery) {
    requireAny(actor, 'sync.operate', 'channels.manage');
    return this.conflicts.list(actor, q);
  }

  @Post('sync/conflicts/:id/resolve')
  @HttpCode(200)
  @RequirePermissions('sync.operate')
  resolve(@CurrentActor() actor: Actor, @Param('id') id: string, @Body() dto: ResolveDto) {
    return this.conflicts.resolve(actor, id, dto.resolution);
  }

  /** Counts for the console badge and dashboard. */
  @Get('sync/summary')
  async summary(@CurrentActor() actor: Actor) {
    const canSee = can(actor, 'sync.operate') || can(actor, 'channels.manage');
    const failedJobs = canSee
      ? await this.db
          .selectFrom('jobs')
          .select((eb) => eb.fn.countAll<number>().as('n'))
          .where('type', 'like', 'sync.%')
          .where('status', '=', 'failed')
          .where('created_at', '>', new Date(Date.now() - 7 * 86400_000))
          .executeTakeFirstOrThrow()
      : { n: 0 };
    return {
      openConflicts: canSee ? await this.conflicts.openCount(actor) : 0,
      failedSyncJobs7d: Number(failedJobs.n),
    };
  }
}

/** Incoming platform webhooks: verified by signature, then turned into an order pull. */
@ApiTags('webhooks')
@Controller('webhooks')
export class WebhooksController {
  constructor(
    private readonly base: SyncBase,
    private readonly registry: AdapterRegistry,
    private readonly connections: ConnectionsService,
    private readonly dispatcher: SyncDispatcher,
  ) {}

  @Post('channels/:id')
  @Public()
  @HttpCode(200)
  async receive(@Param('id') id: string, @Req() req: Request & { rawBody?: Buffer }) {
    const raw = req.rawBody ?? Buffer.from('');
    let c;
    try {
      c = await this.base.connection(id);
    } catch {
      throw notFound('Connection');
    }
    const adapter = this.registry.has(c.platform) ? this.registry.get(c.platform) : null;
    if (!adapter?.connect || !adapter.webhookSecret) throw notFound('Connection');
    // WooCommerce pings a new webhook with a form body and no signature.
    if (c.platform === 'woocommerce' && raw.toString('utf8').startsWith('webhook_id=')) return { ok: true };
    const config = await this.connections.config(id);
    const secret = adapter.webhookSecret(config);
    const client = adapter.connect({ ...config, connectionId: id }, { fetch, log: () => {} });
    const topic = secret ? client.verifyWebhook({ headers: req.headers, rawBody: raw }, secret) : null;
    if (!topic) throw new ApiError(HttpStatus.UNAUTHORIZED, 'invalid_signature', 'Invalid webhook signature');
    if (c.archived_at || c.status !== 'active') return { ok: true, ignored: 'connection inactive' };
    if (/order/i.test(topic) && readSyncSettings(c.sync_settings).pullOrders) {
      await this.dispatcher.requestOrderPull(id);
    }
    return { ok: true };
  }
}

class PushCollectionsDto {
  @ApiPropertyOptional({ type: [String] }) @IsOptional() @IsArray() @IsString({ each: true }) collectionIds?: string[];
  @ApiPropertyOptional({ description: 'Every collection synced to the connection' }) @IsOptional() @IsBoolean() all?: boolean;
}

class AdoptItemDto {
  @ApiProperty({ description: 'Platform collection id' }) @IsString() externalId: string;
  @ApiPropertyOptional({ type: 'string', nullable: true, description: 'Library collection to claim it with; omit to create one' })
  @IsOptional()
  @IsString()
  collectionId?: string | null;
}

class AdoptDto {
  @ApiProperty({ type: [AdoptItemDto] })
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => AdoptItemDto)
  items: AdoptItemDto[];
}

class ReleaseQuery {
  @ApiPropertyOptional({ description: 'Also archive the library collection' }) @IsOptional() @Transform(toBoolean) @IsBoolean() archiveLocal?: boolean;
}

class EnrollResultView {
  @ApiProperty({ enum: ['rules', 'materialized', 'none'] }) syncMode: string;
  @ApiProperty({ type: 'string', nullable: true }) syncModeReason: string | null;
  @ApiProperty() jobId: string;
}

/**
 * Collections on channels. Only collections enrolled here are ever synced:
 * library collections are pushed once enrolled; platform collections are
 * synced only after an explicit take-over. Others are never read or written.
 */
@ApiTags('collections')
@Controller()
export class CollectionSyncController {
  constructor(
    private readonly sync: CollectionSync,
    private readonly connections: ConnectionsService,
    private readonly registry: AdapterRegistry,
    private readonly jobs: JobsService,
  ) {}

  private async operate(actor: Actor, id: string) {
    requireAny(actor, 'sync.operate');
    const c = await this.connections.assertCanOperate(actor, id);
    const adapter = this.registry.get(c.platform);
    if (!adapter.connect || !this.registry.profile(c).capabilities.includes('collection.sync')) throw invalid(`${this.registry.profile(c).displayName} does not support collections yet`);
    return c;
  }

  @Post('collections/:id/channels/:connectionId')
  @ApiCreatedResponse({ type: EnrollResultView })
  async enroll(@CurrentActor() actor: Actor, @Param('id') id: string, @Param('connectionId') connectionId: string) {
    await this.operate(actor, connectionId);
    return this.sync.enroll(actor, id, connectionId);
  }

  /** Stop syncing (release): the platform collection is left as it is. */
  @Delete('collections/:id/channels/:connectionId')
  @HttpCode(204)
  async release(@CurrentActor() actor: Actor, @Param('id') id: string, @Param('connectionId') connectionId: string, @Query() q: ReleaseQuery) {
    requireAny(actor, 'sync.operate');
    if (q.archiveLocal) requireAny(actor, 'collections.write');
    await this.sync.release(actor, id, connectionId, !!q.archiveLocal);
  }

  /** Dangerous: delete the platform collection (never done automatically). */
  @Post('collections/:id/channels/:connectionId/delete-remote')
  @RequirePermissions('channels.manage')
  @ApiCreatedResponse({ type: JobView })
  async deleteRemote(@CurrentActor() actor: Actor, @Param('id') id: string, @Param('connectionId') connectionId: string) {
    await this.operate(actor, connectionId);
    return this.sync.requestDeleteRemote(actor, id, connectionId);
  }

  @Post('channels/connections/:id/sync/collections')
  @ApiCreatedResponse({ type: JobView })
  async push(@CurrentActor() actor: Actor, @Param('id') id: string, @Body() dto: PushCollectionsDto) {
    await this.operate(actor, id);
    if (!dto.all && !dto.collectionIds?.length) throw invalid('Give collectionIds or all: true');
    return this.jobs.enqueue(actor, COLLECTION_JOB.push, { collectionIds: dto.collectionIds, all: !!dto.all }, { connectionId: id });
  }

  /** List the platform's collections (job result) to choose what to take over. */
  @Post('channels/connections/:id/collections/discover')
  @ApiCreatedResponse({ type: JobView })
  async discover(@CurrentActor() actor: Actor, @Param('id') id: string) {
    await this.operate(actor, id);
    return this.jobs.enqueue(actor, COLLECTION_JOB.discover, {}, { connectionId: id });
  }

  /** Take platform collections over (claim a library collection, or create one). */
  @Post('channels/connections/:id/collections/adopt')
  @ApiCreatedResponse({ type: JobView })
  async adopt(@CurrentActor() actor: Actor, @Param('id') id: string, @Body() dto: AdoptDto) {
    requireAny(actor, 'collections.write');
    await this.operate(actor, id);
    if (!dto.items.length) throw invalid('Choose at least one collection');
    return this.jobs.enqueue(actor, COLLECTION_JOB.adopt, { items: dto.items }, { connectionId: id });
  }
}

class SuggestionQuery {
  @ApiPropertyOptional({ description: 'Comma-separated order ids (default: every order with lines to ship)' }) @IsOptional() @IsString() orderIds?: string;
}

class AllocateDto {
  @ApiProperty() @IsString() locationId!: string;
}

class PlanDto {
  @ApiPropertyOptional({ type: [String], description: 'Only these orders (default: every order released for shipping)' })
  @IsOptional()
  @IsArray()
  @IsString({ each: true })
  orderIds?: string[];
}

class BatchQuery extends PageQuery {
  @ApiPropertyOptional({ enum: ['open', 'shipped', 'partially_shipped', 'cancelled'] }) @IsOptional() @IsIn(['open', 'shipped', 'partially_shipped', 'cancelled']) status?: string;
}

class ShipBatchDto {
  @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(128) trackingCompany?: string;
  @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(128) trackingNumber?: string;
  @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(1024) trackingUrl?: string;
  @ApiPropertyOptional() @IsOptional() @IsBoolean() notifyCustomer?: boolean;
}

/**
 * Shipping (v2.5): warehouse suggestions and shipment batches. Local only -
 * a batch ships as (partial) fulfillments of its orders through the usual
 * write-back; the orders in the stores are never merged or split.
 */
@ApiTags('shipping')
@Controller()
export class ShippingController {
  constructor(private readonly shipping: ShippingService) {}

  @Get('shipping/suggestions')
  @RequirePermissions('orders.read')
  @ApiOkResponse({ type: [ShippingSuggestionView] })
  suggestions(@Query() q: SuggestionQuery) {
    return this.shipping.suggestions(q.orderIds ? q.orderIds.split(',').filter(Boolean) : undefined);
  }

  /** Reserve and ship an order line from another warehouse (its reservation moves). */
  @Post('orders/:id/lines/:lineId/location')
  @HttpCode(204)
  @RequirePermissions('orders.fulfill')
  async allocateLine(@CurrentActor() actor: Actor, @Param('id') id: string, @Param('lineId') lineId: string, @Body() dto: AllocateDto) {
    await this.shipping.allocate(actor, id, { lineId }, dto.locationId);
  }

  @Post('orders/:id/gifts/:giftId/location')
  @HttpCode(204)
  @RequirePermissions('orders.fulfill')
  async allocateGift(@CurrentActor() actor: Actor, @Param('id') id: string, @Param('giftId') giftId: string, @Body() dto: AllocateDto) {
    await this.shipping.allocate(actor, id, { giftId }, dto.locationId);
  }

  /** Batch everything still to ship: by warehouse and buyer/address. */
  @Post('shipping/batches/plan')
  @RequirePermissions('orders.fulfill')
  @ApiCreatedResponse({ type: [ShipBatchView] })
  plan(@CurrentActor() actor: Actor, @Body() dto: PlanDto) {
    return this.shipping.plan(actor, dto.orderIds);
  }

  @Get('shipping/batches')
  @RequirePermissions('orders.read')
  @ApiOkResponse({ type: PageDto(ShipBatchView, 'ShipBatchPage') })
  batches(@Query() q: BatchQuery) {
    return this.shipping.list(q);
  }

  @Get('shipping/batches/:id')
  @RequirePermissions('orders.read')
  @ApiOkResponse({ type: ShipBatchView })
  batch(@Param('id') id: string) {
    return this.shipping.get(id);
  }

  @Post('shipping/batches/:id/ship')
  @HttpCode(200)
  @RequirePermissions('orders.fulfill')
  @ApiOkResponse({ type: ShipBatchView })
  ship(@CurrentActor() actor: Actor, @Param('id') id: string, @Body() dto: ShipBatchDto) {
    return this.shipping.ship(actor, id, dto);
  }

  @Delete('shipping/batches/:id')
  @RequirePermissions('orders.fulfill')
  @ApiOkResponse({ type: ShipBatchView })
  cancel(@CurrentActor() actor: Actor, @Param('id') id: string) {
    return this.shipping.cancel(actor, id);
  }
}

/** Status write-back: shipments recorded here are sent to the order's store. */
@ApiTags('orders')
@Controller('orders')
export class FulfillmentsController {
  constructor(private readonly fulfillments: FulfillmentsService) {}

  @Post(':id/fulfillments')
  @RequirePermissions('orders.fulfill')
  @ApiCreatedResponse({ type: FulfillmentView })
  create(@CurrentActor() actor: Actor, @Param('id') id: string, @Body() dto: CreateFulfillmentDto) {
    return this.fulfillments.create(actor, id, dto);
  }

  @Post(':id/fulfillments/:fulfillmentId/retry')
  @RequirePermissions('orders.fulfill')
  @ApiCreatedResponse({ type: FulfillmentView })
  retry(@CurrentActor() actor: Actor, @Param('id') id: string, @Param('fulfillmentId') fulfillmentId: string) {
    return this.fulfillments.retry(actor, id, fulfillmentId);
  }
}

@Module({
  imports: [CatalogModule, ChannelsModule, InventoryModule, PricingModule, MetafieldsModule, OrdersModule, CollectionsModule, QualityModule],
  controllers: [SyncController, WebhooksController, FulfillmentsController, CollectionSyncController, ShippingController],
  providers: [SyncBase, ProductSync, SyncJobs, ConflictsService, SyncDispatcher, FulfillmentsService, CollectionSync, ShippingService, SyncHealthService],
  exports: [SyncDispatcher, SyncBase, FulfillmentsService],
})
export class SyncModule implements OnModuleInit {
  constructor(
    private readonly jobs: JobsService,
    private readonly syncJobs: SyncJobs,
    private readonly fulfillments: FulfillmentsService,
    private readonly collectionSync: CollectionSync,
  ) {}

  onModuleInit() {
    for (const h of this.syncJobs.handlers()) this.jobs.register(h);
    for (const h of this.collectionSync.handlers()) this.jobs.register(h);
    this.jobs.register(this.fulfillments.handler());
  }
}
