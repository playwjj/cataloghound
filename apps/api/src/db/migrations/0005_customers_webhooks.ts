import { sql, type Kysely } from 'kysely';

/**
 * M5: customers (merged across channels by email, else phone), order
 * fulfillments (pulled from channels or created here and written back),
 * outbound webhook subscriptions and their deliveries.
 */
const tables = [
  `CREATE TABLE customers (
    id CHAR(26) NOT NULL PRIMARY KEY,
    email VARCHAR(255) NULL,
    phone VARCHAR(32) NULL,
    first_name VARCHAR(128) NULL,
    last_name VARCHAR(128) NULL,
    tags LONGTEXT NOT NULL,
    accepts_marketing TINYINT(1) NULL,
    addresses LONGTEXT NOT NULL,
    note TEXT NULL,
    created_at DATETIME(3) NOT NULL,
    updated_at DATETIME(3) NOT NULL,
    UNIQUE KEY uq_customers_email (email),
    KEY ix_customers_phone (phone),
    KEY ix_customers_updated (updated_at)
  )`,
  `CREATE TABLE customer_sources (
    connection_id CHAR(26) NOT NULL,
    external_id VARCHAR(255) NOT NULL,
    customer_id CHAR(26) NOT NULL,
    created_at DATETIME(3) NOT NULL,
    PRIMARY KEY (connection_id, external_id),
    KEY ix_customer_sources_customer (customer_id),
    CONSTRAINT fk_customer_sources_conn FOREIGN KEY (connection_id) REFERENCES channel_connections (id),
    CONSTRAINT fk_customer_sources_customer FOREIGN KEY (customer_id) REFERENCES customers (id)
  )`,
  `CREATE TABLE order_fulfillments (
    id CHAR(26) NOT NULL PRIMARY KEY,
    order_id CHAR(26) NOT NULL,
    external_id VARCHAR(255) NULL,
    origin VARCHAR(16) NOT NULL,
    status VARCHAR(16) NOT NULL,
    line_items LONGTEXT NOT NULL,
    tracking_company VARCHAR(128) NULL,
    tracking_number VARCHAR(128) NULL,
    tracking_url VARCHAR(1024) NULL,
    notify_customer TINYINT(1) NOT NULL DEFAULT 0,
    job_id CHAR(26) NULL,
    error VARCHAR(1024) NULL,
    created_by_name VARCHAR(128) NULL,
    created_at DATETIME(3) NOT NULL,
    updated_at DATETIME(3) NOT NULL,
    UNIQUE KEY uq_fulfillments_ext (order_id, external_id),
    CONSTRAINT fk_fulfillments_order FOREIGN KEY (order_id) REFERENCES orders (id)
  )`,
  `CREATE TABLE webhook_subscriptions (
    id CHAR(26) NOT NULL PRIMARY KEY,
    name VARCHAR(120) NOT NULL,
    url VARCHAR(2048) NOT NULL,
    topics LONGTEXT NOT NULL,
    secret LONGTEXT NOT NULL,
    status VARCHAR(16) NOT NULL,
    disabled_reason VARCHAR(255) NULL,
    consecutive_failures INT NOT NULL DEFAULT 0,
    last_delivery_at DATETIME(3) NULL,
    last_delivery_ok TINYINT(1) NULL,
    created_by_name VARCHAR(128) NULL,
    created_at DATETIME(3) NOT NULL,
    updated_at DATETIME(3) NOT NULL
  )`,
  `CREATE TABLE webhook_deliveries (
    id CHAR(26) NOT NULL PRIMARY KEY,
    subscription_id CHAR(26) NOT NULL,
    topic VARCHAR(64) NOT NULL,
    event_id BIGINT NULL,
    payload LONGTEXT NOT NULL,
    status VARCHAR(16) NOT NULL,
    attempts INT NOT NULL DEFAULT 0,
    next_attempt_at DATETIME(3) NOT NULL,
    claimed_by VARCHAR(64) NULL,
    claimed_until DATETIME(3) NULL,
    response_status INT NULL,
    response_body VARCHAR(1024) NULL,
    error VARCHAR(1024) NULL,
    duration_ms INT NULL,
    created_at DATETIME(3) NOT NULL,
    delivered_at DATETIME(3) NULL,
    KEY ix_deliveries_due (status, next_attempt_at),
    KEY ix_deliveries_sub (subscription_id, created_at),
    CONSTRAINT fk_deliveries_sub FOREIGN KEY (subscription_id) REFERENCES webhook_subscriptions (id) ON DELETE CASCADE
  )`,
  `CREATE TABLE system_cursors (
    name VARCHAR(64) NOT NULL PRIMARY KEY,
    value BIGINT NOT NULL
  )`,
];

const tableOptions = ' ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci';

export async function up(db: Kysely<any>): Promise<void> {
  for (const stmt of tables) await sql.raw(stmt + tableOptions).execute(db);
  await sql`ALTER TABLE orders
    ADD COLUMN customer_id CHAR(26) NULL,
    ADD COLUMN phone VARCHAR(32) NULL,
    ADD COLUMN billing_address LONGTEXT NULL,
    ADD KEY ix_orders_customer (customer_id),
    ADD CONSTRAINT fk_orders_customer FOREIGN KEY (customer_id) REFERENCES customers (id)`.execute(db);
  // Webhooks start from the current end of the change feed: no replay of history.
  await sql`INSERT INTO system_cursors (name, value) SELECT 'webhooks', COALESCE(MAX(id), 0) FROM change_events`.execute(db);
}

export async function down(db: Kysely<any>): Promise<void> {
  await sql`ALTER TABLE orders DROP FOREIGN KEY fk_orders_customer`.execute(db);
  await sql`ALTER TABLE orders DROP COLUMN customer_id, DROP COLUMN phone, DROP COLUMN billing_address`.execute(db);
  for (const t of ['system_cursors', 'webhook_deliveries', 'webhook_subscriptions', 'order_fulfillments', 'customer_sources', 'customers']) {
    await sql.raw(`DROP TABLE IF EXISTS ${t}`).execute(db);
  }
}
