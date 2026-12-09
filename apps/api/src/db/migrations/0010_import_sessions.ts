import { sql, type Kysely } from 'kysely';

/**
 * v2.2 file channel:
 * - import_sessions: an uploaded or pasted table being mapped, checked and
 *   corrected online before anything is saved. The parsed cells live in a job
 *   file (data_key); row outcomes of the last check / import in another (outcomes_key).
 * - import_templates: named column mappings ("Shopify export", "our ERP"),
 *   matched to new files by their header layout.
 */
const tableOptions = ' ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci';

export async function up(db: Kysely<any>): Promise<void> {
  await sql.raw(
    `CREATE TABLE import_sessions (
      id CHAR(26) NOT NULL PRIMARY KEY,
      entity VARCHAR(16) NOT NULL,
      filename VARCHAR(255) NOT NULL,
      data_key VARCHAR(255) NOT NULL,
      sheet_index INT NOT NULL DEFAULT 0,
      header_row INT NOT NULL DEFAULT 0,
      columns LONGTEXT NOT NULL,
      template_id CHAR(26) NULL,
      outcomes_key VARCHAR(255) NULL,
      last_job_id CHAR(26) NULL,
      status VARCHAR(16) NOT NULL,
      created_by_id CHAR(26) NULL,
      created_by_name VARCHAR(128) NULL,
      created_at DATETIME(3) NOT NULL,
      updated_at DATETIME(3) NOT NULL,
      KEY ix_import_sessions_creator (created_by_id, created_at)
    )` + tableOptions,
  ).execute(db);
  await sql.raw(
    `CREATE TABLE import_templates (
      id CHAR(26) NOT NULL PRIMARY KEY,
      entity VARCHAR(16) NOT NULL,
      name VARCHAR(120) NOT NULL,
      signature VARCHAR(2048) NOT NULL,
      header_row INT NOT NULL DEFAULT 0,
      columns LONGTEXT NOT NULL,
      created_by_name VARCHAR(128) NULL,
      created_at DATETIME(3) NOT NULL,
      updated_at DATETIME(3) NOT NULL,
      UNIQUE KEY uq_import_templates_name (entity, name)
    )` + tableOptions,
  ).execute(db);
}

export async function down(db: Kysely<any>): Promise<void> {
  await sql`DROP TABLE import_templates`.execute(db);
  await sql`DROP TABLE import_sessions`.execute(db);
}
