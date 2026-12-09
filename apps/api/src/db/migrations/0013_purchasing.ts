import { sql, type Kysely } from 'kysely';

/**
 * v2.6 purchasing: where stock comes from. Documents only - no payables,
 * payments, invoices or tax.
 * - suppliers: the supplier file;
 * - purchase_orders / purchase_order_lines: what was ordered, from whom, at
 *   what unit cost, into which warehouse; ordering records the open quantity
 *   as incoming stock;
 * - purchase_receipts / purchase_receipt_lines: deliveries, each booked as one
 *   "receive" movement that turns incoming into on-hand stock.
 */
const tableOptions = ' ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci';

export async function up(db: Kysely<any>): Promise<void> {
  for (const stmt of [
    `CREATE TABLE suppliers (
      id CHAR(26) NOT NULL PRIMARY KEY,
      code VARCHAR(64) NOT NULL,
      name VARCHAR(255) NOT NULL,
      contact_name VARCHAR(128) NULL,
      email VARCHAR(255) NULL,
      phone VARCHAR(64) NULL,
      address TEXT NULL,
      currency CHAR(3) NOT NULL,
      lead_time_days INT NULL,
      note TEXT NULL,
      archived_at DATETIME(3) NULL,
      created_at DATETIME(3) NOT NULL,
      updated_at DATETIME(3) NOT NULL,
      UNIQUE KEY uq_suppliers_code (code)
    )`,
    `CREATE TABLE purchase_orders (
      id CHAR(26) NOT NULL PRIMARY KEY,
      number VARCHAR(32) NOT NULL,
      supplier_id CHAR(26) NOT NULL,
      location_id CHAR(26) NOT NULL,
      currency CHAR(3) NOT NULL,
      status VARCHAR(24) NOT NULL,
      expected_at DATE NULL,
      note TEXT NULL,
      lock_version INT NOT NULL DEFAULT 1,
      ordered_at DATETIME(3) NULL,
      closed_at DATETIME(3) NULL,
      created_by_name VARCHAR(128) NULL,
      created_at DATETIME(3) NOT NULL,
      updated_at DATETIME(3) NOT NULL,
      UNIQUE KEY uq_purchase_orders_number (number),
      KEY ix_purchase_orders_status (status, created_at),
      KEY ix_purchase_orders_supplier (supplier_id),
      CONSTRAINT fk_po_supplier FOREIGN KEY (supplier_id) REFERENCES suppliers (id),
      CONSTRAINT fk_po_location FOREIGN KEY (location_id) REFERENCES locations (id)
    )`,
    `CREATE TABLE purchase_order_lines (
      id CHAR(26) NOT NULL PRIMARY KEY,
      purchase_order_id CHAR(26) NOT NULL,
      variant_id CHAR(26) NOT NULL,
      quantity INT NOT NULL,
      received_quantity INT NOT NULL DEFAULT 0,
      unit_cost DECIMAL(19,4) NULL,
      position INT NOT NULL,
      KEY ix_po_lines_po (purchase_order_id, position),
      KEY ix_po_lines_variant (variant_id),
      CONSTRAINT fk_po_lines_po FOREIGN KEY (purchase_order_id) REFERENCES purchase_orders (id) ON DELETE CASCADE,
      CONSTRAINT fk_po_lines_variant FOREIGN KEY (variant_id) REFERENCES variants (id)
    )`,
    `CREATE TABLE purchase_receipts (
      id CHAR(26) NOT NULL PRIMARY KEY,
      purchase_order_id CHAR(26) NOT NULL,
      movement_id CHAR(26) NULL,
      note TEXT NULL,
      received_at DATETIME(3) NOT NULL,
      created_by_name VARCHAR(128) NULL,
      created_at DATETIME(3) NOT NULL,
      KEY ix_po_receipts_po (purchase_order_id),
      CONSTRAINT fk_po_receipts_po FOREIGN KEY (purchase_order_id) REFERENCES purchase_orders (id)
    )`,
    `CREATE TABLE purchase_receipt_lines (
      receipt_id CHAR(26) NOT NULL,
      purchase_order_line_id CHAR(26) NOT NULL,
      quantity INT NOT NULL,
      PRIMARY KEY (receipt_id, purchase_order_line_id),
      CONSTRAINT fk_po_rl_receipt FOREIGN KEY (receipt_id) REFERENCES purchase_receipts (id) ON DELETE CASCADE
    )`,
  ]) {
    await sql.raw(stmt + tableOptions).execute(db);
  }
}

export async function down(db: Kysely<any>): Promise<void> {
  for (const t of ['purchase_receipt_lines', 'purchase_receipts', 'purchase_order_lines', 'purchase_orders', 'suppliers']) await sql.raw(`DROP TABLE IF EXISTS ${t}`).execute(db);
}
