import { sql, type Kysely } from 'kysely';

/**
 * v2.4: an import batch (one import job) can be rolled back once. The row is
 * written when a rollback starts, so a batch is never reversed twice.
 */
export async function up(db: Kysely<any>): Promise<void> {
  await sql.raw(
    `CREATE TABLE import_rollbacks (
      job_id CHAR(26) NOT NULL PRIMARY KEY,
      rollback_job_id CHAR(26) NOT NULL,
      created_by_name VARCHAR(128) NULL,
      created_at DATETIME(3) NOT NULL
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
  ).execute(db);
}

export async function down(db: Kysely<any>): Promise<void> {
  await sql`DROP TABLE import_rollbacks`.execute(db);
}
