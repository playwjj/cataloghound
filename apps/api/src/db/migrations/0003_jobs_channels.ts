import { sql, type Kysely } from 'kysely';

/**
 * M3: database-backed job queue (no extra infrastructure), channel connections
 * with encrypted credentials, external ID mappings, channel extensions and
 * metafields.
 */
const statements = [
  `CREATE TABLE jobs (
    id CHAR(26) NOT NULL PRIMARY KEY,
    type VARCHAR(64) NOT NULL,
    status VARCHAR(16) NOT NULL,
    priority INT NOT NULL DEFAULT 0,
    payload LONGTEXT NOT NULL,
    result LONGTEXT NULL,
    error VARCHAR(2048) NULL,
    progress_done INT NOT NULL DEFAULT 0,
    progress_total INT NULL,
    attempts INT NOT NULL DEFAULT 0,
    max_attempts INT NOT NULL DEFAULT 3,
    run_after DATETIME(3) NOT NULL,
    cancel_requested TINYINT(1) NOT NULL DEFAULT 0,
    locked_by VARCHAR(64) NULL,
    heartbeat_at DATETIME(3) NULL,
    connection_id CHAR(26) NULL,
    file_key VARCHAR(255) NULL,
    created_by_type VARCHAR(16) NOT NULL,
    created_by_id CHAR(26) NULL,
    created_by_name VARCHAR(128) NULL,
    created_at DATETIME(3) NOT NULL,
    started_at DATETIME(3) NULL,
    finished_at DATETIME(3) NULL,
    KEY ix_jobs_claim (status, run_after, priority),
    KEY ix_jobs_created (created_at),
    KEY ix_jobs_creator (created_by_id)
  )`,
  `CREATE TABLE job_logs (
    id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
    job_id CHAR(26) NOT NULL,
    level VARCHAR(8) NOT NULL,
    message VARCHAR(2048) NOT NULL,
    created_at DATETIME(3) NOT NULL,
    KEY ix_job_logs_job (job_id, id),
    CONSTRAINT fk_job_logs_job FOREIGN KEY (job_id) REFERENCES jobs(id) ON DELETE CASCADE
  )`,
  `CREATE TABLE channel_connections (
    id CHAR(26) NOT NULL PRIMARY KEY,
    platform VARCHAR(32) NOT NULL,
    name VARCHAR(128) NOT NULL,
    status VARCHAR(16) NOT NULL,
    settings LONGTEXT NOT NULL,
    credentials_enc LONGTEXT NULL,
    credentials_hint LONGTEXT NULL,
    last_tested_at DATETIME(3) NULL,
    last_test_ok TINYINT(1) NULL,
    last_test_message VARCHAR(1024) NULL,
    archived_at DATETIME(3) NULL,
    created_by CHAR(26) NULL,
    created_at DATETIME(3) NOT NULL,
    updated_at DATETIME(3) NOT NULL
  )`,
  `CREATE TABLE channel_connection_users (
    connection_id CHAR(26) NOT NULL,
    user_id CHAR(26) NOT NULL,
    PRIMARY KEY (connection_id, user_id),
    CONSTRAINT fk_ccu_connection FOREIGN KEY (connection_id) REFERENCES channel_connections(id) ON DELETE CASCADE,
    CONSTRAINT fk_ccu_user FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
  )`,
  `CREATE TABLE channel_mappings (
    id CHAR(26) NOT NULL PRIMARY KEY,
    connection_id CHAR(26) NOT NULL,
    object_type VARCHAR(32) NOT NULL,
    internal_id CHAR(26) NOT NULL,
    external_id VARCHAR(255) NOT NULL,
    external_version VARCHAR(255) NULL,
    last_synced_at DATETIME(3) NULL,
    created_at DATETIME(3) NOT NULL,
    updated_at DATETIME(3) NOT NULL,
    UNIQUE KEY uq_mapping_external (connection_id, object_type, external_id),
    UNIQUE KEY uq_mapping_internal (connection_id, object_type, internal_id),
    KEY ix_mapping_internal (object_type, internal_id),
    CONSTRAINT fk_mapping_connection FOREIGN KEY (connection_id) REFERENCES channel_connections(id)
  )`,
  `CREATE TABLE channel_extensions (
    connection_id CHAR(26) NOT NULL,
    object_type VARCHAR(32) NOT NULL,
    internal_id CHAR(26) NOT NULL,
    data LONGTEXT NOT NULL,
    updated_at DATETIME(3) NOT NULL,
    PRIMARY KEY (connection_id, object_type, internal_id),
    CONSTRAINT fk_extension_connection FOREIGN KEY (connection_id) REFERENCES channel_connections(id)
  )`,
  `CREATE TABLE metafields (
    id CHAR(26) NOT NULL PRIMARY KEY,
    owner_type VARCHAR(32) NOT NULL,
    owner_id CHAR(26) NOT NULL,
    namespace VARCHAR(64) NOT NULL,
    \`key\` VARCHAR(64) NOT NULL,
    type VARCHAR(32) NOT NULL,
    value LONGTEXT NOT NULL,
    created_at DATETIME(3) NOT NULL,
    updated_at DATETIME(3) NOT NULL,
    UNIQUE KEY uq_metafields (owner_type, owner_id, namespace, \`key\`),
    KEY ix_metafields_ns_key (namespace, \`key\`)
  )`,
];

const tableOptions = ' ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci';

export async function up(db: Kysely<any>): Promise<void> {
  for (const stmt of statements) await sql.raw(stmt + tableOptions).execute(db);
}

export async function down(db: Kysely<any>): Promise<void> {
  for (const t of [
    'metafields',
    'channel_extensions',
    'channel_mappings',
    'channel_connection_users',
    'channel_connections',
    'job_logs',
    'jobs',
  ]) {
    await sql.raw(`DROP TABLE IF EXISTS ${t}`).execute(db);
  }
}
