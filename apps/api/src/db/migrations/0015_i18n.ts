import { sql, type Kysely } from 'kysely';

/**
 * v3.1 multi-language content:
 * - products.seo_title / seo_description: search-engine title and description
 *   of the main content (sent to channels that have them);
 * - product_translations: per product and locale (BCP 47), the translated
 *   title, description and SEO fields. A missing field falls back to the main
 *   content. Part of the working draft; published with the product.
 */
const tableOptions = ' ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci';

export async function up(db: Kysely<any>): Promise<void> {
  await sql.raw('ALTER TABLE products ADD COLUMN seo_title VARCHAR(255) NULL, ADD COLUMN seo_description VARCHAR(1024) NULL').execute(db);
  await sql
    .raw(
      `CREATE TABLE product_translations (
      product_id CHAR(26) NOT NULL,
      locale VARCHAR(35) NOT NULL,
      name VARCHAR(255) NULL,
      description MEDIUMTEXT NULL,
      seo_title VARCHAR(255) NULL,
      seo_description VARCHAR(1024) NULL,
      updated_at DATETIME(3) NOT NULL,
      PRIMARY KEY (product_id, locale),
      KEY ix_product_translations_locale (locale),
      CONSTRAINT fk_product_translations_product FOREIGN KEY (product_id) REFERENCES products (id) ON DELETE CASCADE
    )` + tableOptions,
    )
    .execute(db);
}

export async function down(db: Kysely<any>): Promise<void> {
  await sql.raw('DROP TABLE IF EXISTS product_translations').execute(db);
  await sql.raw('ALTER TABLE products DROP COLUMN seo_title, DROP COLUMN seo_description').execute(db);
}
