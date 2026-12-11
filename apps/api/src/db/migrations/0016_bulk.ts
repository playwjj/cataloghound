import { sql, type Kysely } from 'kysely';

/**
 * v3.2 bulk operations and operations views:
 * - product_tags: free-form tags on products (library only, for lists and views);
 * - bulk_batches / bulk_batch_items: each bulk change (grid edit, price or
 *   stock adjustment, product fields, collections, push) as a batch with the
 *   before / after of every item, so failed items can be retried and the batch undone;
 * - saved_views: per user, named filters and columns of a list, one may be the default;
 * - reorder_points: per SKU and warehouse, the level below which it is reordered.
 */
const tableOptions = ' ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci';

export async function up(db: Kysely<any>): Promise<void> {
  await sql
    .raw(
      `CREATE TABLE product_tags (
      product_id CHAR(26) NOT NULL,
      tag VARCHAR(64) NOT NULL,
      PRIMARY KEY (product_id, tag),
      KEY ix_product_tags_tag (tag),
      CONSTRAINT fk_product_tags_product FOREIGN KEY (product_id) REFERENCES products (id) ON DELETE CASCADE
    )` + tableOptions,
    )
    .execute(db);
  await sql
    .raw(
      `CREATE TABLE bulk_batches (
      id CHAR(26) NOT NULL PRIMARY KEY,
      operation VARCHAR(40) NOT NULL,
      params JSON NOT NULL,
      status VARCHAR(16) NOT NULL,
      actor_type VARCHAR(16) NOT NULL,
      actor_id CHAR(26) NULL,
      actor_name VARCHAR(128) NOT NULL,
      total INT NOT NULL DEFAULT 0,
      succeeded INT NOT NULL DEFAULT 0,
      failed INT NOT NULL DEFAULT 0,
      undoable TINYINT(1) NOT NULL DEFAULT 0,
      retry_of CHAR(26) NULL,
      created_at DATETIME(3) NOT NULL,
      finished_at DATETIME(3) NULL,
      undone_at DATETIME(3) NULL,
      undone_by VARCHAR(128) NULL,
      KEY ix_bulk_batches_created (created_at)
    )` + tableOptions,
    )
    .execute(db);
  await sql
    .raw(
      `CREATE TABLE bulk_batch_items (
      batch_id CHAR(26) NOT NULL,
      seq INT NOT NULL,
      kind VARCHAR(24) NOT NULL,
      target_id CHAR(26) NOT NULL,
      product_id CHAR(26) NULL,
      label VARCHAR(255) NOT NULL,
      status VARCHAR(16) NOT NULL,
      before_value JSON NULL,
      after_value JSON NULL,
      message VARCHAR(1024) NULL,
      PRIMARY KEY (batch_id, seq),
      CONSTRAINT fk_bulk_items_batch FOREIGN KEY (batch_id) REFERENCES bulk_batches (id) ON DELETE CASCADE
    )` + tableOptions,
    )
    .execute(db);
  await sql
    .raw(
      `CREATE TABLE saved_views (
      id CHAR(26) NOT NULL PRIMARY KEY,
      user_id CHAR(26) NOT NULL,
      list VARCHAR(32) NOT NULL,
      name VARCHAR(80) NOT NULL,
      query JSON NOT NULL,
      columns JSON NULL,
      is_default TINYINT(1) NOT NULL DEFAULT 0,
      created_at DATETIME(3) NOT NULL,
      updated_at DATETIME(3) NOT NULL,
      UNIQUE KEY uq_saved_views_name (user_id, list, name),
      CONSTRAINT fk_saved_views_user FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE CASCADE
    )` + tableOptions,
    )
    .execute(db);
  await sql
    .raw(
      `CREATE TABLE reorder_points (
      variant_id CHAR(26) NOT NULL,
      location_id CHAR(26) NOT NULL,
      min_quantity INT NOT NULL,
      reorder_quantity INT NULL,
      supplier_id CHAR(26) NULL,
      updated_at DATETIME(3) NOT NULL,
      PRIMARY KEY (variant_id, location_id),
      KEY ix_reorder_points_location (location_id),
      CONSTRAINT fk_reorder_points_variant FOREIGN KEY (variant_id) REFERENCES variants (id) ON DELETE CASCADE,
      CONSTRAINT fk_reorder_points_location FOREIGN KEY (location_id) REFERENCES locations (id) ON DELETE CASCADE,
      CONSTRAINT fk_reorder_points_supplier FOREIGN KEY (supplier_id) REFERENCES suppliers (id) ON DELETE SET NULL
    )` + tableOptions,
    )
    .execute(db);
}

export async function down(db: Kysely<any>): Promise<void> {
  for (const t of ['reorder_points', 'saved_views', 'bulk_batch_items', 'bulk_batches', 'product_tags']) {
    await sql.raw(`DROP TABLE IF EXISTS ${t}`).execute(db);
  }
}
