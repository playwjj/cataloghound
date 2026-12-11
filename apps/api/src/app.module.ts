import { Controller, Get, Inject, Injectable, Logger, Module, OnApplicationBootstrap } from '@nestjs/common';
import { ApiOkResponse, ApiTags } from '@nestjs/swagger';
import { sql } from 'kysely';
import { AuditModule } from './audit/audit.module.js';
import { AuthModule } from './auth/auth.module.js';
import { Public, RequirePermissions } from './auth/decorators.js';
import { CatalogModule } from './catalog/catalog.module.js';
import { APP_CONFIG, secretKeyWarning, type AppConfig } from './config.js';
import { CoreModule } from './core.module.js';
import { DATABASE, type Database } from './db/database.js';
import { migrateToLatest } from './db/migrate.js';
import { RolesModule } from './roles/roles.module.js';
import { RolesService } from './roles/roles.service.js';
import { SettingsModule } from './settings/settings.module.js';
import { TokensModule } from './tokens/tokens.module.js';
import { UsersModule } from './users/users.module.js';
import { UsersService } from './users/users.service.js';
import { SYSTEM_ACTOR } from './auth/actor.js';
import { validatePasswordStrength } from './auth/password.js';
import { ApiError } from './common/errors.js';
import { StatsView } from './common/responses.js';
import { APP_INTERCEPTOR } from '@nestjs/core';
import { IdempotencyInterceptor } from './common/idempotency.interceptor.js';
import { InventoryModule } from './inventory/inventory.module.js';
import { PricingModule } from './pricing/pricing.module.js';
import { JobsModule } from './jobs/jobs.module.js';
import { TransferModule } from './transfer/transfer.module.js';
import { JobWorker } from './jobs/job-worker.js';
import { ChannelsModule } from './channels/channels.module.js';
import { MetafieldsModule } from './metafields/metafields.module.js';
import { ChangeFeedModule } from './events/change-feed.js';
import { SyncModule } from './sync/sync.module.js';
import { CollectionsModule } from './collections/collections.module.js';
import { PurchasingModule } from './purchasing/purchasing.module.js';
import { ReorderModule } from './reorder/reorder.module.js';
import { BulkModule } from './bulk/bulk.module.js';
import { ViewsModule } from './views/views.module.js';
import { SyncDispatcher } from './sync/dispatcher.js';
import { OrdersModule } from './orders/orders.module.js';
import { CustomersService } from './orders/customers.service.js';
import { WebhooksModule } from './webhooks/webhooks.module.js';
import { WebhooksService } from './webhooks/webhooks.service.js';
import { DashboardModule } from './dashboard/dashboard.module.js';
import { NotificationsModule } from './notifications/notifications.module.js';
import { QualityModule } from './quality/quality.module.js';

/** On start: run migrations, seed preset roles, create the first super admin. */
@Injectable()
export class Bootstrap implements OnApplicationBootstrap {
  private readonly logger = new Logger('Bootstrap');

  constructor(
    @Inject(DATABASE) private readonly db: Database,
    @Inject(APP_CONFIG) private readonly cfg: AppConfig,
    private readonly roles: RolesService,
    private readonly users: UsersService,
    private readonly worker: JobWorker,
    private readonly dispatcher: SyncDispatcher,
    private readonly webhooks: WebhooksService,
    private readonly customers: CustomersService,
  ) {}

  async onApplicationBootstrap() {
    const applied = await migrateToLatest(this.db);
    if (applied.length) this.logger.log(`Applied migrations: ${applied.join(', ')}`);
    const keyWarning = secretKeyWarning(this.cfg.secretKey);
    if (keyWarning) {
      this.logger.warn(
        `${keyWarning}. Anyone who knows it can decrypt stored channel credentials. ` +
          'Set a random value (openssl rand -base64 48) before connecting stores; ' +
          'credentials saved under the old key must then be entered again.',
      );
    }
    await this.roles.ensurePresets();
    await this.ensureAdmin();
    // Orders pulled before customers existed (upgrade from v1.0.0-beta) get their customers.
    const linked = await this.customers.backfillFromOrders();
    if (linked) this.logger.log(`Linked ${linked} existing orders to customers`);
    if (this.cfg.workerEnabled) {
      this.worker.start();
      this.dispatcher.start();
      this.webhooks.start();
    }
  }

  private async ensureAdmin() {
    const anyUser = await this.db.selectFrom('users').select('id').limit(1).executeTakeFirst();
    if (anyUser) {
      // Changing these after the first start does nothing; say so, since a
      // reused database volume otherwise looks like a wrong password.
      if (this.cfg.bootstrapAdmin) {
        this.logger.log(
          'ADMIN_USERNAME / ADMIN_PASSWORD are ignored: users already exist. They only create the first super admin ' +
            'on an empty database; sign in with the password set then (or as changed since).',
        );
      }
      return;
    }
    if (!this.cfg.bootstrapAdmin) {
      this.logger.warn('No users exist. Set ADMIN_PASSWORD (and optionally ADMIN_USERNAME, default admin) to create the first super admin.');
      return;
    }
    const { username, password } = this.cfg.bootstrapAdmin;
    const role = await this.db
      .selectFrom('roles')
      .select('id')
      .where('code', '=', 'super_admin')
      .executeTakeFirstOrThrow();
    // A weak ADMIN_PASSWORD must not stop the server from starting (a crash loop only
    // shows up in the logs). Create the admin anyway and make the first sign-in change it.
    const weak = validatePasswordStrength(password, username);
    try {
      await this.users.create(
        SYSTEM_ACTOR,
        { username, displayName: 'Super admin', password, roleIds: [role.id] },
        { mustChangePassword: !!weak, allowWeakPassword: true },
      );
    } catch (e) {
      const reason = e instanceof ApiError ? (e.getResponse() as any).error?.message : String(e);
      this.logger.error(
        `Could not create the first super admin "${username}" from ADMIN_USERNAME / ADMIN_PASSWORD: ${reason}. ` +
          'Fix the variables and restart; the server keeps running without an administrator.',
      );
      return;
    }
    if (weak) {
      this.logger.warn(
        `Created super admin "${username}", but ADMIN_PASSWORD is weak (${weak}). ` +
          'A new password must be set at the first sign-in.',
      );
    } else {
      this.logger.log(`Created super admin "${username}"`);
    }
  }
}

@ApiTags('system')
@Controller()
export class SystemController {
  constructor(@Inject(DATABASE) private readonly db: Database) {}

  @Public()
  @Get('health')
  async health() {
    await sql`SELECT 1`.execute(this.db);
    return { status: 'ok' };
  }

  /** Dashboard overview numbers. */
  @Get('stats')
  @RequirePermissions('catalog.read')
  @ApiOkResponse({ type: StatsView })
  async stats() {
    const count = (q: Promise<{ n: number | string }>) => q.then((r) => Number(r.n));
    const [products, published, unpublished, skus, categories] = await Promise.all([
      count(
        this.db
          .selectFrom('products')
          .select((eb) => eb.fn.countAll<number>().as('n'))
          .where('status', '!=', 'archived')
          .executeTakeFirstOrThrow(),
      ),
      count(
        this.db
          .selectFrom('products')
          .select((eb) => eb.fn.countAll<number>().as('n'))
          .where('status', '=', 'published')
          .executeTakeFirstOrThrow(),
      ),
      count(
        this.db
          .selectFrom('products')
          .select((eb) => eb.fn.countAll<number>().as('n'))
          .where('status', '!=', 'archived')
          .where('has_unpublished_changes', '=', 1)
          .executeTakeFirstOrThrow(),
      ),
      count(
        this.db
          .selectFrom('variants')
          .select((eb) => eb.fn.countAll<number>().as('n'))
          .where('status', '=', 'active')
          .executeTakeFirstOrThrow(),
      ),
      count(
        this.db
          .selectFrom('categories')
          .select((eb) => eb.fn.countAll<number>().as('n'))
          .where('archived_at', 'is', null)
          .executeTakeFirstOrThrow(),
      ),
    ]);
    const avg = await this.db
      .selectFrom('products')
      .select((eb) => eb.fn.avg<number>('completeness').as('a'))
      .where('status', '!=', 'archived')
      .executeTakeFirstOrThrow();
    return {
      products,
      published,
      withUnpublishedChanges: unpublished,
      skus,
      categories,
      averageCompleteness: Math.round(Number(avg.a ?? 0)),
    };
  }
}

@Module({
  imports: [
    CoreModule,
    ChangeFeedModule,
    AuditModule,
    AuthModule,
    SettingsModule,
    UsersModule,
    RolesModule,
    TokensModule,
    CatalogModule,
    InventoryModule,
    PricingModule,
    JobsModule,
    NotificationsModule,
    QualityModule,
    TransferModule,
    ChannelsModule,
    MetafieldsModule,
    CollectionsModule,
    PurchasingModule,
    ReorderModule,
    BulkModule,
    ViewsModule,
    SyncModule,
    OrdersModule,
    WebhooksModule,
    DashboardModule,
  ],
  controllers: [SystemController],
  providers: [Bootstrap, { provide: APP_INTERCEPTOR, useClass: IdempotencyInterceptor }],
})
export class AppModule {}
