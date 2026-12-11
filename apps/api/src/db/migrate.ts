import type { Kysely } from 'kysely';
import { Migrator, type Migration, type MigrationProvider } from 'kysely/migration';
import * as m0001 from './migrations/0001_init.js';
import * as m0002 from './migrations/0002_inventory_pricing.js';
import * as m0003 from './migrations/0003_jobs_channels.js';
import * as m0004 from './migrations/0004_sync_orders.js';
import * as m0005 from './migrations/0005_customers_webhooks.js';
import * as m0006 from './migrations/0006_two_factor.js';
import * as m0007 from './migrations/0007_login_failures.js';
import * as m0008 from './migrations/0008_collections.js';
import * as m0009 from './migrations/0009_order_review.js';
import * as m0010 from './migrations/0010_import_sessions.js';
import * as m0011 from './migrations/0011_import_rollbacks.js';
import * as m0012 from './migrations/0012_shipping.js';
import * as m0013 from './migrations/0013_purchasing.js';
import * as m0014 from './migrations/0014_quality.js';
import * as m0015 from './migrations/0015_i18n.js';
import * as m0016 from './migrations/0016_bulk.js';

/** Migrations are registered statically so the build output is self-contained. */
const migrations: Record<string, Migration> = {
  '0001_init': m0001,
  '0002_inventory_pricing': m0002,
  '0003_jobs_channels': m0003,
  '0004_sync_orders': m0004,
  '0005_customers_webhooks': m0005,
  '0006_two_factor': m0006,
  '0007_login_failures': m0007,
  '0008_collections': m0008,
  '0009_order_review': m0009,
  '0010_import_sessions': m0010,
  '0011_import_rollbacks': m0011,
  '0012_shipping': m0012,
  '0013_purchasing': m0013,
  '0014_quality': m0014,
  '0015_i18n': m0015,
  '0016_bulk': m0016,
};

class StaticProvider implements MigrationProvider {
  async getMigrations() {
    return migrations;
  }
}

export async function migrateToLatest(db: Kysely<any>): Promise<string[]> {
  const migrator = new Migrator({ db, provider: new StaticProvider() });
  const { error, results } = await migrator.migrateToLatest();
  if (error) throw error;
  return (results ?? []).filter((r) => r.status === 'Success').map((r) => r.migrationName);
}
