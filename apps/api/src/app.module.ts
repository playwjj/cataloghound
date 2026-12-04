import { Controller, Get, Inject, Injectable, Logger, Module, OnApplicationBootstrap } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { sql } from 'kysely';
import { AuditModule } from './audit/audit.module.js';
import { AuthModule } from './auth/auth.module.js';
import { Public, RequirePermissions } from './auth/decorators.js';
import { CatalogModule } from './catalog/catalog.module.js';
import { APP_CONFIG, type AppConfig } from './config.js';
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
import { SyncDispatcher } from './sync/dispatcher.js';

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
  ) {}

  async onApplicationBootstrap() {
    const applied = await migrateToLatest(this.db);
    if (applied.length) this.logger.log(`Applied migrations: ${applied.join(', ')}`);
    await this.roles.ensurePresets();
    await this.ensureAdmin();
    if (this.cfg.workerEnabled) {
      this.worker.start();
      this.dispatcher.start();
    }
  }

  private async ensureAdmin() {
    const anyUser = await this.db.selectFrom('users').select('id').limit(1).executeTakeFirst();
    if (anyUser) return;
    if (!this.cfg.bootstrapAdmin) {
      this.logger.warn('No users exist. Set ADMIN_USERNAME and ADMIN_PASSWORD to create the first super admin.');
      return;
    }
    const role = await this.db
      .selectFrom('roles')
      .select('id')
      .where('code', '=', 'super_admin')
      .executeTakeFirstOrThrow();
    await this.users.create(
      SYSTEM_ACTOR,
      {
        username: this.cfg.bootstrapAdmin.username,
        displayName: 'Super admin',
        password: this.cfg.bootstrapAdmin.password,
        roleIds: [role.id],
      },
      { mustChangePassword: false },
    );
    this.logger.log(`Created super admin "${this.cfg.bootstrapAdmin.username}"`);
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
    TransferModule,
    ChannelsModule,
    MetafieldsModule,
    SyncModule,
  ],
  controllers: [SystemController],
  providers: [Bootstrap, { provide: APP_INTERCEPTOR, useClass: IdempotencyInterceptor }],
})
export class AppModule {}
