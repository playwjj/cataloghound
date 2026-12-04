import { sql, type Kysely } from 'kysely';

/**
 * M4: change feed (drives channel sync now, outbound webhooks later), per
 * channel sync state and conflict queue, channel inventory state, and orders
 * pulled from channels (Shopify-shaped subset).
 */
const tables = [
  `CREATE TABLE change_events (
    id BIGINT NOT NULL AUTO_INCREMENT PRIMARY KEY,
    topic VARCHAR(64) NOT NULL,
    object_type VARCHAR(32) NOT NULL,
    object_id CHAR(26) NOT NULL,
    created_at DATETIME(3) NOT NULL,
    KEY ix_change_events_created (created_at)
  )`,
  `CREATE TABLE channel_sync_state (
    connection_id CHAR(26) NOT NULL,
    object_type VARCHAR(32) NOT NULL,
    internal_id CHAR(26) NOT NULL,
    state LONGTEXT NOT NULL,
    pushed_version INT NULL,
    pushed_at DATETIME(3) NULL,
    last_error VARCHAR(2048) NULL,
    updated_at DATETIME(3) NOT NULL,
    PRIMARY KEY (connection_id, object_type, internal_id),
    CONSTRAINT fk_sync_state_conn FOREIGN KEY (connection_id) REFERENCES channel_connections (id)
  )`,
  `CREATE TABLE sync_conflicts (
    id CHAR(26) NOT NULL PRIMARY KEY,
    connection_id CHAR(26) NOT NULL,
    object_type VARCHAR(32) NOT NULL,
    internal_id CHAR(26) NOT NULL,
    product_id CHAR(26) NULL,
    field VARCHAR(64) NOT NULL,
    base_value LONGTEXT NULL,
    library_value LONGTEXT NULL,
    channel_value LONGTEXT NULL,
    status VARCHAR(16) NOT NULL,
    open_flag TINYINT(1) NULL,
    resolution VARCHAR(16) NULL,
    resolved_by_name VARCHAR(128) NULL,
    resolved_at DATETIME(3) NULL,
    created_at DATETIME(3) NOT NULL,
    updated_at DATETIME(3) NOT NULL,
    UNIQUE KEY uq_sync_conflicts_open (connection_id, object_type, internal_id, field, open_flag),
    KEY ix_sync_conflicts_status (status, created_at),
    CONSTRAINT fk_conflicts_conn FOREIGN KEY (connection_id) REFERENCES channel_connections (id)
  )`,
  `CREATE TABLE channel_inventory_state (
    connection_id CHAR(26) NOT NULL,
    inventory_item_id CHAR(26) NOT NULL,
    external_location_id VARCHAR(255) NOT NULL,
    quantity INT NOT NULL,
    pushed_at DATETIME(3) NOT NULL,
    PRIMARY KEY (connection_id, inventory_item_id, external_location_id),
    CONSTRAINT fk_inv_state_conn FOREIGN KEY (connection_id) REFERENCES channel_connections (id)
  )`,
  `CREATE TABLE orders (
    id CHAR(26) NOT NULL PRIMARY KEY,
    connection_id CHAR(26) NOT NULL,
    name VARCHAR(64) NOT NULL,
    currency CHAR(3) NOT NULL,
    financial_status VARCHAR(32) NOT NULL,
    fulfillment_status VARCHAR(32) NOT NULL,
    cancelled_at DATETIME(3) NULL,
    subtotal_price DECIMAL(19,4) NOT NULL,
    total_discounts DECIMAL(19,4) NOT NULL,
    total_tax DECIMAL(19,4) NOT NULL,
    total_price DECIMAL(19,4) NOT NULL,
    email VARCHAR(255) NULL,
    customer_name VARCHAR(255) NULL,
    shipping_address LONGTEXT NULL,
    location_id CHAR(26) NULL,
    has_unmatched_lines TINYINT(1) NOT NULL DEFAULT 0,
    inventory_error VARCHAR(1024) NULL,
    placed_at DATETIME(3) NOT NULL,
    channel_updated_at DATETIME(3) NOT NULL,
    created_at DATETIME(3) NOT NULL,
    updated_at DATETIME(3) NOT NULL,
    KEY ix_orders_placed (placed_at),
    KEY ix_orders_conn (connection_id, placed_at),
    KEY ix_orders_name (name),
    CONSTRAINT fk_orders_conn FOREIGN KEY (connection_id) REFERENCES channel_connections (id),
    CONSTRAINT fk_orders_location FOREIGN KEY (location_id) REFERENCES locations (id)
  )`,
  `CREATE TABLE order_line_items (
    id CHAR(26) NOT NULL PRIMARY KEY,
    order_id CHAR(26) NOT NULL,
    external_id VARCHAR(255) NOT NULL,
    variant_id CHAR(26) NULL,
    sku VARCHAR(64) NULL,
    title VARCHAR(512) NOT NULL,
    quantity INT NOT NULL,
    current_quantity INT NOT NULL,
    fulfilled_quantity INT NOT NULL,
    price DECIMAL(19,4) NOT NULL,
    total_discount DECIMAL(19,4) NOT NULL,
    committed_quantity INT NOT NULL DEFAULT 0,
    shipped_quantity INT NOT NULL DEFAULT 0,
    position INT NOT NULL,
    UNIQUE KEY uq_order_lines_ext (order_id, external_id),
    KEY ix_order_lines_variant (variant_id),
    CONSTRAINT fk_order_lines_order FOREIGN KEY (order_id) REFERENCES orders (id),
    CONSTRAINT fk_order_lines_variant FOREIGN KEY (variant_id) REFERENCES variants (id)
  )`,
];

const tableOptions = ' ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci';

export async function up(db: Kysely<any>): Promise<void> {
  for (const stmt of tables) await sql.raw(stmt + tableOptions).execute(db);
  await sql`ALTER TABLE channel_connections
    ADD COLUMN sync_settings LONGTEXT NULL,
    ADD COLUMN feed_cursor BIGINT NOT NULL DEFAULT 0,
    ADD COLUMN orders_cursor VARCHAR(64) NULL,
    ADD COLUMN last_order_pull_at DATETIME(3) NULL,
    ADD COLUMN sync_lock CHAR(26) NULL,
    ADD COLUMN sync_lock_at DATETIME(3) NULL`.execute(db);
}

export async function down(db: Kysely<any>): Promise<void> {
  await sql`ALTER TABLE channel_connections
    DROP COLUMN sync_settings, DROP COLUMN feed_cursor, DROP COLUMN orders_cursor,
    DROP COLUMN last_order_pull_at, DROP COLUMN sync_lock, DROP COLUMN sync_lock_at`.execute(db);
  for (const t of ['order_line_items', 'orders', 'channel_inventory_state', 'sync_conflicts', 'channel_sync_state', 'change_events']) {
    await sql.raw(`DROP TABLE IF EXISTS ${t}`).execute(db);
  }
}
