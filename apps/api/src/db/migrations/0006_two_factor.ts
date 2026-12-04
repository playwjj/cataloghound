import { sql, type Kysely } from 'kysely';

/**
 * Two-factor sign-in with an authenticator app (TOTP, RFC 6238).
 * Secrets are encrypted with SECRET_KEY. A lost phone is handled by an
 * administrator (or the CLI) resetting it, not by recovery codes.
 * A login challenge links the password step to the code step for a few minutes.
 */
const tableOptions = ' ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci';

export async function up(db: Kysely<any>): Promise<void> {
  await sql`ALTER TABLE users
    ADD COLUMN totp_secret TEXT NULL,
    ADD COLUMN totp_pending_secret TEXT NULL,
    ADD COLUMN totp_enabled_at DATETIME(3) NULL,
    ADD COLUMN totp_last_step INT NULL`.execute(db);
  await sql.raw(
    `CREATE TABLE login_challenges (
      id CHAR(64) NOT NULL PRIMARY KEY,
      user_id CHAR(26) NOT NULL,
      ip VARCHAR(64) NULL,
      user_agent VARCHAR(255) NULL,
      attempts INT NOT NULL DEFAULT 0,
      created_at DATETIME(3) NOT NULL,
      expires_at DATETIME(3) NOT NULL,
      KEY ix_login_challenges_expires (expires_at),
      CONSTRAINT fk_login_challenges_user FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE CASCADE
    )` + tableOptions,
  ).execute(db);
}

export async function down(db: Kysely<any>): Promise<void> {
  await sql`DROP TABLE IF EXISTS login_challenges`.execute(db);
  await sql`ALTER TABLE users
    DROP COLUMN totp_secret, DROP COLUMN totp_pending_secret, DROP COLUMN totp_enabled_at,
    DROP COLUMN totp_last_step`.execute(db);
}
