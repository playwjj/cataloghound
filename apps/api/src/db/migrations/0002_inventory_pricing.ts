import { sql, type Kysely } from 'kysely';
import { newId } from '../../common/ids.js';

/**
 * M2 trading layer: locations, inventory (Shopify state model + append-only
 * ledger), prices, and idempotency keys for write requests.
 *
 * Inventory invariant per (item, location):
 *   on_hand = available + committed + unavailable;  incoming is tracked separately.
 * Every change to a level writes ledger lines in the same transaction, so each
 * level can be recomputed from the ledger at any time.
 */
const statements = [
  `CREATE TABLE locations (
    id CHAR(26) NOT NULL PRIMARY KEY,
    code VARCHAR(64) NOT NULL,
    name VARCHAR(255) NOT NULL,
    address LONGTEXT NULL,
    priority INT NOT NULL DEFAULT 0,
    archived_at DATETIME(3) NULL,
    created_at DATETIME(3) NOT NULL,
    updated_at DATETIME(3) NOT NULL,
    UNIQUE KEY uq_locations_code (code)
  )`,
  `CREATE TABLE inventory_items (
    id CHAR(26) NOT NULL PRIMARY KEY,
    variant_id CHAR(26) NOT NULL,
    tracked TINYINT(1) NOT NULL DEFAULT 1,
    unit_cost DECIMAL(19,4) NULL,
    cost_currency CHAR(3) NULL,
    created_at DATETIME(3) NOT NULL,
    updated_at DATETIME(3) NOT NULL,
    UNIQUE KEY uq_inventory_items_variant (variant_id),
    CONSTRAINT fk_inventory_items_variant FOREIGN KEY (variant_id) REFERENCES variants(id)
  )`,
  `CREATE TABLE inventory_levels (
    inventory_item_id CHAR(26) NOT NULL,
    location_id CHAR(26) NOT NULL,
    available INT NOT NULL DEFAULT 0,
    on_hand INT NOT NULL DEFAULT 0,
    committed INT NOT NULL DEFAULT 0,
    incoming INT NOT NULL DEFAULT 0,
    unavailable INT NOT NULL DEFAULT 0,
    updated_at DATETIME(3) NOT NULL,
    PRIMARY KEY (inventory_item_id, location_id),
    KEY ix_inventory_levels_location (location_id),
    CONSTRAINT fk_levels_item FOREIGN KEY (inventory_item_id) REFERENCES inventory_items(id),
    CONSTRAINT fk_levels_location FOREIGN KEY (location_id) REFERENCES locations(id)
  )`,
  `CREATE TABLE inventory_movements (
    id CHAR(26) NOT NULL PRIMARY KEY,
    action VARCHAR(32) NOT NULL,
    reason VARCHAR(32) NOT NULL,
    reference_type VARCHAR(64) NULL,
    reference_id VARCHAR(128) NULL,
    note VARCHAR(1024) NULL,
    idempotency_key VARCHAR(200) NULL,
    actor_type VARCHAR(16) NOT NULL,
    actor_id CHAR(26) NULL,
    actor_name VARCHAR(128) NULL,
    created_at DATETIME(3) NOT NULL,
    UNIQUE KEY uq_movements_idempotency (idempotency_key),
    KEY ix_movements_reference (reference_type, reference_id),
    KEY ix_movements_created (created_at)
  )`,
  `CREATE TABLE inventory_ledger (
    id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
    movement_id CHAR(26) NOT NULL,
    inventory_item_id CHAR(26) NOT NULL,
    location_id CHAR(26) NOT NULL,
    state VARCHAR(16) NOT NULL,
    delta INT NOT NULL,
    quantity_after INT NOT NULL,
    created_at DATETIME(3) NOT NULL,
    KEY ix_ledger_item_location (inventory_item_id, location_id, id),
    KEY ix_ledger_movement (movement_id),
    CONSTRAINT fk_ledger_movement FOREIGN KEY (movement_id) REFERENCES inventory_movements(id),
    CONSTRAINT fk_ledger_item FOREIGN KEY (inventory_item_id) REFERENCES inventory_items(id),
    CONSTRAINT fk_ledger_location FOREIGN KEY (location_id) REFERENCES locations(id)
  )`,
  `CREATE TABLE prices (
    id CHAR(26) NOT NULL PRIMARY KEY,
    price_list VARCHAR(32) NOT NULL DEFAULT 'default',
    variant_id CHAR(26) NOT NULL,
    currency CHAR(3) NOT NULL,
    amount DECIMAL(19,4) NOT NULL,
    compare_at_amount DECIMAL(19,4) NULL,
    updated_at DATETIME(3) NOT NULL,
    UNIQUE KEY uq_prices (price_list, variant_id, currency),
    KEY ix_prices_variant (variant_id),
    CONSTRAINT fk_prices_variant FOREIGN KEY (variant_id) REFERENCES variants(id)
  )`,
  `CREATE TABLE idempotency_keys (
    actor_key VARCHAR(64) NOT NULL,
    \`key\` VARCHAR(128) NOT NULL,
    method VARCHAR(8) NOT NULL,
    path VARCHAR(512) NOT NULL,
    request_hash CHAR(64) NOT NULL,
    state VARCHAR(16) NOT NULL,
    response_status INT NULL,
    response_body LONGTEXT NULL,
    created_at DATETIME(3) NOT NULL,
    PRIMARY KEY (actor_key, \`key\`),
    KEY ix_idempotency_created (created_at)
  )`,
];

const tableOptions = ' ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci';

export async function up(db: Kysely<any>): Promise<void> {
  for (const stmt of statements) await sql.raw(stmt + tableOptions).execute(db);
  // Every existing variant gets its inventory item (1:1 with SKU).
  const variants = await db.selectFrom('variants').select('id').execute();
  const now = new Date();
  for (const v of variants) {
    await db
      .insertInto('inventory_items')
      .values({ id: newId(), variant_id: v.id, tracked: 1, created_at: now, updated_at: now })
      .execute();
  }
}

export async function down(db: Kysely<any>): Promise<void> {
  for (const t of [
    'idempotency_keys',
    'prices',
    'inventory_ledger',
    'inventory_movements',
    'inventory_levels',
    'inventory_items',
    'locations',
  ]) {
    await sql.raw(`DROP TABLE IF EXISTS ${t}`).execute(db);
  }
}
