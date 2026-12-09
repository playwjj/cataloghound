import { sql, type Kysely } from 'kysely';

/**
 * v2.1 order review: a local gate between "pulled from the channel" and
 * "shipped". It only decides whether an order may ship; stock is still
 * committed when the order arrives (unchanged), and the channel order itself
 * is never modified.
 * - orders.review_status: auto_approved | held | approved | rejected | not_required.
 *   Orders that exist before the upgrade are approved (nothing already flowing is blocked).
 * - orders.note: the buyer's order note (risk words are matched against it).
 * - review_rules: fixed rule types with parameters (no expression language).
 * - order_events: the order timeline (review decisions with reasons).
 */
const tableOptions = ' ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci';

export async function up(db: Kysely<any>): Promise<void> {
  await sql`ALTER TABLE orders
    ADD COLUMN note TEXT NULL,
    ADD COLUMN review_status VARCHAR(16) NOT NULL DEFAULT 'approved',
    ADD COLUMN review_reasons LONGTEXT NULL,
    ADD COLUMN reviewed_at DATETIME(3) NULL,
    ADD COLUMN reviewed_by_name VARCHAR(128) NULL,
    ADD KEY ix_orders_review (review_status, placed_at)`.execute(db);
  await sql.raw(
    `CREATE TABLE review_rules (
      id CHAR(26) NOT NULL PRIMARY KEY,
      type VARCHAR(32) NOT NULL,
      name VARCHAR(120) NOT NULL,
      enabled TINYINT(1) NOT NULL DEFAULT 1,
      params LONGTEXT NOT NULL,
      position INT NOT NULL,
      created_at DATETIME(3) NOT NULL,
      updated_at DATETIME(3) NOT NULL
    )` + tableOptions,
  ).execute(db);
  await sql.raw(
    `CREATE TABLE order_events (
      id BIGINT NOT NULL AUTO_INCREMENT PRIMARY KEY,
      order_id CHAR(26) NOT NULL,
      kind VARCHAR(32) NOT NULL,
      message VARCHAR(1024) NOT NULL,
      data LONGTEXT NULL,
      actor_name VARCHAR(128) NULL,
      created_at DATETIME(3) NOT NULL,
      KEY ix_order_events_order (order_id, id),
      CONSTRAINT fk_order_events_order FOREIGN KEY (order_id) REFERENCES orders (id)
    )` + tableOptions,
  ).execute(db);
}

export async function down(db: Kysely<any>): Promise<void> {
  await sql`DROP TABLE order_events`.execute(db);
  await sql`DROP TABLE review_rules`.execute(db);
  await sql`ALTER TABLE orders DROP KEY ix_orders_review, DROP COLUMN note, DROP COLUMN review_status, DROP COLUMN review_reasons, DROP COLUMN reviewed_at, DROP COLUMN reviewed_by_name`.execute(db);
}
