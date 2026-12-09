import { sql, type Kysely } from 'kysely';

/**
 * v2.0 collections: merchant-defined merchandising groups, defined once in the
 * library and synced to channels. Orthogonal to the category tree.
 * - collections: the collection itself (manual list or rule-based, never both);
 * - collection_members: the manual list (manual mode only);
 * - collection_rules: flat rule list combined with match_mode all/any (rule mode only);
 * - collection_channels: a collection enrolled on a connection (created in the
 *   library and pushed, or taken over from the channel), with its derived sync mode;
 * - collection_member_baseline: members as last agreed with the channel (three-way diff).
 */
const tables = [
  `CREATE TABLE collections (
    id CHAR(26) NOT NULL PRIMARY KEY,
    code VARCHAR(64) NOT NULL,
    title VARCHAR(255) NOT NULL,
    description LONGTEXT NULL,
    image_media_id CHAR(26) NULL,
    membership_mode VARCHAR(16) NOT NULL,
    match_mode VARCHAR(8) NULL,
    sort_mode VARCHAR(16) NOT NULL,
    status VARCHAR(16) NOT NULL,
    lock_version INT NOT NULL DEFAULT 1,
    archived_at DATETIME(3) NULL,
    created_at DATETIME(3) NOT NULL,
    updated_at DATETIME(3) NOT NULL,
    UNIQUE KEY uq_collections_code (code),
    KEY ix_collections_status (status, updated_at),
    CONSTRAINT fk_collections_image FOREIGN KEY (image_media_id) REFERENCES media_assets (id)
  )`,
  `CREATE TABLE collection_members (
    collection_id CHAR(26) NOT NULL,
    product_id CHAR(26) NOT NULL,
    position INT NOT NULL,
    PRIMARY KEY (collection_id, product_id),
    KEY ix_collection_members_product (product_id),
    KEY ix_collection_members_order (collection_id, position),
    CONSTRAINT fk_collection_members_coll FOREIGN KEY (collection_id) REFERENCES collections (id) ON DELETE CASCADE,
    CONSTRAINT fk_collection_members_product FOREIGN KEY (product_id) REFERENCES products (id)
  )`,
  `CREATE TABLE collection_rules (
    id CHAR(26) NOT NULL PRIMARY KEY,
    collection_id CHAR(26) NOT NULL,
    position INT NOT NULL,
    field VARCHAR(32) NOT NULL,
    operator VARCHAR(32) NOT NULL,
    value VARCHAR(255) NOT NULL,
    KEY ix_collection_rules_coll (collection_id, position),
    CONSTRAINT fk_collection_rules_coll FOREIGN KEY (collection_id) REFERENCES collections (id) ON DELETE CASCADE
  )`,
  `CREATE TABLE collection_channels (
    collection_id CHAR(26) NOT NULL,
    connection_id CHAR(26) NOT NULL,
    origin VARCHAR(16) NOT NULL,
    sync_mode VARCHAR(16) NOT NULL,
    sync_mode_reason VARCHAR(255) NULL,
    last_synced_at DATETIME(3) NULL,
    last_error VARCHAR(2048) NULL,
    created_at DATETIME(3) NOT NULL,
    updated_at DATETIME(3) NOT NULL,
    PRIMARY KEY (collection_id, connection_id),
    KEY ix_collection_channels_conn (connection_id),
    CONSTRAINT fk_collection_channels_coll FOREIGN KEY (collection_id) REFERENCES collections (id) ON DELETE CASCADE,
    CONSTRAINT fk_collection_channels_conn FOREIGN KEY (connection_id) REFERENCES channel_connections (id)
  )`,
  `CREATE TABLE collection_member_baseline (
    connection_id CHAR(26) NOT NULL,
    collection_id CHAR(26) NOT NULL,
    product_id CHAR(26) NOT NULL,
    PRIMARY KEY (connection_id, collection_id, product_id),
    CONSTRAINT fk_coll_baseline_conn FOREIGN KEY (connection_id) REFERENCES channel_connections (id),
    CONSTRAINT fk_coll_baseline_coll FOREIGN KEY (collection_id) REFERENCES collections (id) ON DELETE CASCADE
  )`,
];

const tableOptions = ' ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci';

export async function up(db: Kysely<any>): Promise<void> {
  for (const stmt of tables) await sql.raw(stmt + tableOptions).execute(db);
}

export async function down(db: Kysely<any>): Promise<void> {
  for (const t of ['collection_member_baseline', 'collection_channels', 'collection_rules', 'collection_members', 'collections']) {
    await sql.raw(`DROP TABLE IF EXISTS ${t}`).execute(db);
  }
}
