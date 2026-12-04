import { sql, type Kysely } from 'kysely';

/**
 * Failed sign-ins per (IP, username), shared by every api process and kept
 * across restarts. Old windows are deleted as they expire.
 */
const tableOptions = ' ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci';

export async function up(db: Kysely<any>): Promise<void> {
  await sql.raw(
    `CREATE TABLE login_failures (
      id CHAR(64) NOT NULL PRIMARY KEY,
      username VARCHAR(191) NOT NULL,
      ip VARCHAR(64) NULL,
      failures INT NOT NULL,
      reset_at DATETIME(3) NOT NULL,
      KEY ix_login_failures_username (username),
      KEY ix_login_failures_reset (reset_at)
    )` + tableOptions,
  ).execute(db);
}

export async function down(db: Kysely<any>): Promise<void> {
  await sql`DROP TABLE login_failures`.execute(db);
}
