import { sql, type Kysely } from 'kysely';

/**
 * v2.5 shipping (B2), all local - channel orders are never changed:
 * - order_line_items.location_id: the warehouse a line is reserved and shipped
 *   from (null = the order's location). Re-allocating moves the reservation.
 * - gift_rules / order_gifts: gifts added to orders by rule; local lines that
 *   reserve and ship stock but are never written back to the store.
 * - ship_batches / ship_batch_lines: shipment batches - several orders of one
 *   buyer to one address merged, or one order split by warehouse.
 */
const tableOptions = ' ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci';

export async function up(db: Kysely<any>): Promise<void> {
  await sql`ALTER TABLE order_line_items
    ADD COLUMN location_id CHAR(26) NULL,
    ADD CONSTRAINT fk_order_lines_location FOREIGN KEY (location_id) REFERENCES locations (id)`.execute(db);
  for (const stmt of [
    `CREATE TABLE gift_rules (
      id CHAR(26) NOT NULL PRIMARY KEY,
      name VARCHAR(120) NOT NULL,
      enabled TINYINT(1) NOT NULL DEFAULT 1,
      \`trigger\` VARCHAR(32) NOT NULL,
      params LONGTEXT NOT NULL,
      gift_variant_id CHAR(26) NOT NULL,
      gift_quantity INT NOT NULL,
      position INT NOT NULL,
      created_at DATETIME(3) NOT NULL,
      updated_at DATETIME(3) NOT NULL,
      CONSTRAINT fk_gift_rules_variant FOREIGN KEY (gift_variant_id) REFERENCES variants (id)
    )`,
    `CREATE TABLE order_gifts (
      id CHAR(26) NOT NULL PRIMARY KEY,
      order_id CHAR(26) NOT NULL,
      rule_id CHAR(26) NULL,
      variant_id CHAR(26) NOT NULL,
      sku VARCHAR(128) NOT NULL,
      title VARCHAR(512) NOT NULL,
      quantity INT NOT NULL,
      location_id CHAR(26) NULL,
      committed_quantity INT NOT NULL DEFAULT 0,
      shipped_quantity INT NOT NULL DEFAULT 0,
      created_at DATETIME(3) NOT NULL,
      KEY ix_order_gifts_order (order_id),
      CONSTRAINT fk_order_gifts_order FOREIGN KEY (order_id) REFERENCES orders (id),
      CONSTRAINT fk_order_gifts_variant FOREIGN KEY (variant_id) REFERENCES variants (id)
    )`,
    `CREATE TABLE ship_batches (
      id CHAR(26) NOT NULL PRIMARY KEY,
      code VARCHAR(32) NOT NULL,
      location_id CHAR(26) NOT NULL,
      customer_id CHAR(26) NULL,
      ship_to LONGTEXT NULL,
      status VARCHAR(16) NOT NULL,
      tracking_company VARCHAR(128) NULL,
      tracking_number VARCHAR(128) NULL,
      tracking_url VARCHAR(1024) NULL,
      error VARCHAR(2048) NULL,
      created_by_name VARCHAR(128) NULL,
      created_at DATETIME(3) NOT NULL,
      shipped_at DATETIME(3) NULL,
      UNIQUE KEY uq_ship_batches_code (code),
      KEY ix_ship_batches_status (status, created_at),
      CONSTRAINT fk_ship_batches_location FOREIGN KEY (location_id) REFERENCES locations (id)
    )`,
    `CREATE TABLE ship_batch_lines (
      id CHAR(26) NOT NULL PRIMARY KEY,
      batch_id CHAR(26) NOT NULL,
      order_id CHAR(26) NOT NULL,
      order_line_id CHAR(26) NULL,
      gift_id CHAR(26) NULL,
      quantity INT NOT NULL,
      KEY ix_ship_batch_lines_batch (batch_id),
      KEY ix_ship_batch_lines_order (order_id),
      CONSTRAINT fk_sbl_batch FOREIGN KEY (batch_id) REFERENCES ship_batches (id) ON DELETE CASCADE,
      CONSTRAINT fk_sbl_order FOREIGN KEY (order_id) REFERENCES orders (id)
    )`,
  ]) {
    await sql.raw(stmt + tableOptions).execute(db);
  }
}

export async function down(db: Kysely<any>): Promise<void> {
  for (const t of ['ship_batch_lines', 'ship_batches', 'order_gifts', 'gift_rules']) await sql.raw(`DROP TABLE IF EXISTS ${t}`).execute(db);
  await sql`ALTER TABLE order_line_items DROP FOREIGN KEY fk_order_lines_location`.execute(db);
  await sql`ALTER TABLE order_line_items DROP COLUMN location_id`.execute(db);
}
