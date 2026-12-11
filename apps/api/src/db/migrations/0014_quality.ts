import { sql, type Kysely } from 'kysely';

/**
 * v3.0 data quality and channel readiness:
 * - readiness_rules: per connection, what a product needs before it may be
 *   pushed there (block) or should have (warn); optionally per category;
 * - product_readiness: the evaluated result per product and connection
 *   (ready / warning / blocked, with the issues), refreshed as products change;
 * - notifications / notification_reads: the console's notification centre
 *   (jobs finished or failed, new conflicts, products blocked, connection
 *   problems), with per-user read state.
 */
const tableOptions = ' ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci';

export async function up(db: Kysely<any>): Promise<void> {
  for (const stmt of [
    `CREATE TABLE readiness_rules (
      id CHAR(26) NOT NULL PRIMARY KEY,
      connection_id CHAR(26) NOT NULL,
      category_id CHAR(26) NULL,
      check_type VARCHAR(32) NOT NULL,
      params TEXT NOT NULL,
      severity VARCHAR(8) NOT NULL,
      enabled TINYINT(1) NOT NULL DEFAULT 1,
      position INT NOT NULL,
      created_at DATETIME(3) NOT NULL,
      updated_at DATETIME(3) NOT NULL,
      KEY ix_readiness_rules_conn (connection_id, position),
      CONSTRAINT fk_readiness_rules_conn FOREIGN KEY (connection_id) REFERENCES channel_connections (id) ON DELETE CASCADE,
      CONSTRAINT fk_readiness_rules_cat FOREIGN KEY (category_id) REFERENCES categories (id) ON DELETE CASCADE
    )`,
    `CREATE TABLE product_readiness (
      product_id CHAR(26) NOT NULL,
      connection_id CHAR(26) NOT NULL,
      status VARCHAR(8) NOT NULL,
      issues TEXT NOT NULL,
      evaluated_at DATETIME(3) NOT NULL,
      PRIMARY KEY (product_id, connection_id),
      KEY ix_product_readiness_conn (connection_id, status),
      CONSTRAINT fk_product_readiness_product FOREIGN KEY (product_id) REFERENCES products (id) ON DELETE CASCADE,
      CONSTRAINT fk_product_readiness_conn FOREIGN KEY (connection_id) REFERENCES channel_connections (id) ON DELETE CASCADE
    )`,
    `CREATE TABLE notifications (
      id BIGINT NOT NULL AUTO_INCREMENT PRIMARY KEY,
      kind VARCHAR(32) NOT NULL,
      severity VARCHAR(8) NOT NULL,
      title VARCHAR(255) NOT NULL,
      body TEXT NULL,
      link VARCHAR(512) NULL,
      data TEXT NULL,
      user_id CHAR(26) NULL,
      permission VARCHAR(64) NULL,
      created_at DATETIME(3) NOT NULL,
      KEY ix_notifications_created (created_at),
      KEY ix_notifications_user (user_id, id)
    )`,
    `CREATE TABLE notification_reads (
      notification_id BIGINT NOT NULL,
      user_id CHAR(26) NOT NULL,
      read_at DATETIME(3) NOT NULL,
      PRIMARY KEY (user_id, notification_id),
      CONSTRAINT fk_notification_reads_n FOREIGN KEY (notification_id) REFERENCES notifications (id) ON DELETE CASCADE
    )`,
  ]) {
    await sql.raw(stmt + tableOptions).execute(db);
  }
}

export async function down(db: Kysely<any>): Promise<void> {
  for (const t of ['notification_reads', 'notifications', 'product_readiness', 'readiness_rules']) await sql.raw(`DROP TABLE IF EXISTS ${t}`).execute(db);
}
