import { sql, type Kysely } from 'kysely';

/**
 * Milestone 1 schema: platform base (accounts, RBAC, sessions, API tokens,
 * audit, settings) + core layer (categories, attribute templates, products,
 * variants, versions, media).
 *
 * Conventions: CHAR(26) ULID primary keys (our own IDs, never platform IDs),
 * DATETIME(3) stored in UTC, JSON kept in LONGTEXT and parsed in the app,
 * soft delete via archived_at.
 */
const statements = [
  `CREATE TABLE users (
    id CHAR(26) NOT NULL PRIMARY KEY,
    username VARCHAR(64) NOT NULL,
    display_name VARCHAR(128) NOT NULL,
    email VARCHAR(255) NULL,
    password_hash VARCHAR(255) NOT NULL,
    is_active TINYINT(1) NOT NULL DEFAULT 1,
    must_change_password TINYINT(1) NOT NULL DEFAULT 0,
    last_login_at DATETIME(3) NULL,
    created_at DATETIME(3) NOT NULL,
    updated_at DATETIME(3) NOT NULL,
    UNIQUE KEY uq_users_username (username)
  )`,
  `CREATE TABLE roles (
    id CHAR(26) NOT NULL PRIMARY KEY,
    code VARCHAR(64) NOT NULL,
    name VARCHAR(128) NOT NULL,
    description VARCHAR(512) NULL,
    is_system TINYINT(1) NOT NULL DEFAULT 0,
    permissions LONGTEXT NOT NULL,
    created_at DATETIME(3) NOT NULL,
    updated_at DATETIME(3) NOT NULL,
    UNIQUE KEY uq_roles_code (code)
  )`,
  `CREATE TABLE user_roles (
    user_id CHAR(26) NOT NULL,
    role_id CHAR(26) NOT NULL,
    PRIMARY KEY (user_id, role_id),
    CONSTRAINT fk_user_roles_user FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
    CONSTRAINT fk_user_roles_role FOREIGN KEY (role_id) REFERENCES roles(id) ON DELETE CASCADE
  )`,
  `CREATE TABLE sessions (
    id CHAR(64) NOT NULL PRIMARY KEY,
    user_id CHAR(26) NOT NULL,
    ip VARCHAR(64) NULL,
    user_agent VARCHAR(255) NULL,
    created_at DATETIME(3) NOT NULL,
    last_seen_at DATETIME(3) NOT NULL,
    expires_at DATETIME(3) NOT NULL,
    KEY ix_sessions_user (user_id),
    CONSTRAINT fk_sessions_user FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
  )`,
  `CREATE TABLE api_tokens (
    id CHAR(26) NOT NULL PRIMARY KEY,
    name VARCHAR(128) NOT NULL,
    token_hash CHAR(64) NOT NULL,
    token_prefix VARCHAR(16) NOT NULL,
    permissions LONGTEXT NOT NULL,
    created_by CHAR(26) NOT NULL,
    expires_at DATETIME(3) NULL,
    revoked_at DATETIME(3) NULL,
    last_used_at DATETIME(3) NULL,
    last_used_ip VARCHAR(64) NULL,
    created_at DATETIME(3) NOT NULL,
    UNIQUE KEY uq_api_tokens_hash (token_hash),
    CONSTRAINT fk_api_tokens_user FOREIGN KEY (created_by) REFERENCES users(id)
  )`,
  `CREATE TABLE audit_logs (
    id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
    actor_type VARCHAR(16) NOT NULL,
    actor_id CHAR(26) NULL,
    actor_name VARCHAR(128) NULL,
    action VARCHAR(64) NOT NULL,
    entity_type VARCHAR(64) NULL,
    entity_id VARCHAR(64) NULL,
    changes LONGTEXT NULL,
    ip VARCHAR(64) NULL,
    created_at DATETIME(3) NOT NULL,
    KEY ix_audit_entity (entity_type, entity_id),
    KEY ix_audit_actor (actor_id),
    KEY ix_audit_created (created_at)
  )`,
  `CREATE TABLE settings (
    \`key\` VARCHAR(64) NOT NULL PRIMARY KEY,
    value LONGTEXT NOT NULL,
    updated_at DATETIME(3) NOT NULL
  )`,
  `CREATE TABLE categories (
    id CHAR(26) NOT NULL PRIMARY KEY,
    parent_id CHAR(26) NULL,
    code VARCHAR(64) NOT NULL,
    name VARCHAR(255) NOT NULL,
    path VARCHAR(1024) NOT NULL,
    depth INT NOT NULL DEFAULT 0,
    position INT NOT NULL DEFAULT 0,
    archived_at DATETIME(3) NULL,
    created_at DATETIME(3) NOT NULL,
    updated_at DATETIME(3) NOT NULL,
    UNIQUE KEY uq_categories_code (code),
    KEY ix_categories_parent (parent_id),
    CONSTRAINT fk_categories_parent FOREIGN KEY (parent_id) REFERENCES categories(id)
  )`,
  `CREATE TABLE attributes (
    id CHAR(26) NOT NULL PRIMARY KEY,
    code VARCHAR(64) NOT NULL,
    name VARCHAR(255) NOT NULL,
    type VARCHAR(16) NOT NULL,
    unit VARCHAR(32) NULL,
    options LONGTEXT NULL,
    rules LONGTEXT NULL,
    description VARCHAR(1024) NULL,
    archived_at DATETIME(3) NULL,
    created_at DATETIME(3) NOT NULL,
    updated_at DATETIME(3) NOT NULL,
    UNIQUE KEY uq_attributes_code (code)
  )`,
  `CREATE TABLE category_attributes (
    category_id CHAR(26) NOT NULL,
    attribute_id CHAR(26) NOT NULL,
    required TINYINT(1) NOT NULL DEFAULT 0,
    weight INT NOT NULL DEFAULT 1,
    position INT NOT NULL DEFAULT 0,
    PRIMARY KEY (category_id, attribute_id),
    CONSTRAINT fk_cattr_category FOREIGN KEY (category_id) REFERENCES categories(id) ON DELETE CASCADE,
    CONSTRAINT fk_cattr_attribute FOREIGN KEY (attribute_id) REFERENCES attributes(id)
  )`,
  `CREATE TABLE products (
    id CHAR(26) NOT NULL PRIMARY KEY,
    code VARCHAR(64) NOT NULL,
    name VARCHAR(255) NOT NULL,
    brand VARCHAR(128) NULL,
    category_id CHAR(26) NULL,
    description MEDIUMTEXT NULL,
    options LONGTEXT NOT NULL,
    status VARCHAR(16) NOT NULL,
    lock_version INT NOT NULL DEFAULT 1,
    completeness INT NOT NULL DEFAULT 0,
    has_unpublished_changes TINYINT(1) NOT NULL DEFAULT 1,
    published_version INT NULL,
    published_at DATETIME(3) NULL,
    archived_at DATETIME(3) NULL,
    created_at DATETIME(3) NOT NULL,
    updated_at DATETIME(3) NOT NULL,
    UNIQUE KEY uq_products_code (code),
    KEY ix_products_status (status),
    KEY ix_products_category (category_id),
    KEY ix_products_updated (updated_at),
    FULLTEXT KEY ft_products (name, code, brand),
    CONSTRAINT fk_products_category FOREIGN KEY (category_id) REFERENCES categories(id)
  )`,
  `CREATE TABLE product_attribute_values (
    product_id CHAR(26) NOT NULL,
    attribute_id CHAR(26) NOT NULL,
    value_text TEXT NULL,
    value_number DECIMAL(24,6) NULL,
    value_bool TINYINT(1) NULL,
    value_date DATE NULL,
    value_json LONGTEXT NULL,
    PRIMARY KEY (product_id, attribute_id),
    KEY ix_pav_attr_number (attribute_id, value_number),
    CONSTRAINT fk_pav_product FOREIGN KEY (product_id) REFERENCES products(id) ON DELETE CASCADE,
    CONSTRAINT fk_pav_attribute FOREIGN KEY (attribute_id) REFERENCES attributes(id)
  )`,
  `CREATE TABLE variants (
    id CHAR(26) NOT NULL PRIMARY KEY,
    product_id CHAR(26) NOT NULL,
    sku VARCHAR(64) NOT NULL,
    title VARCHAR(255) NOT NULL,
    option_values LONGTEXT NOT NULL,
    barcode VARCHAR(64) NULL,
    weight_grams INT NULL,
    status VARCHAR(16) NOT NULL,
    position INT NOT NULL DEFAULT 0,
    created_at DATETIME(3) NOT NULL,
    updated_at DATETIME(3) NOT NULL,
    UNIQUE KEY uq_variants_sku (sku),
    KEY ix_variants_product (product_id),
    CONSTRAINT fk_variants_product FOREIGN KEY (product_id) REFERENCES products(id)
  )`,
  `CREATE TABLE product_versions (
    id CHAR(26) NOT NULL PRIMARY KEY,
    product_id CHAR(26) NOT NULL,
    version_no INT NOT NULL,
    snapshot LONGTEXT NOT NULL,
    published_by CHAR(26) NULL,
    created_at DATETIME(3) NOT NULL,
    UNIQUE KEY uq_product_versions (product_id, version_no),
    CONSTRAINT fk_product_versions_product FOREIGN KEY (product_id) REFERENCES products(id)
  )`,
  `CREATE TABLE media_assets (
    id CHAR(26) NOT NULL PRIMARY KEY,
    filename VARCHAR(255) NOT NULL,
    mime_type VARCHAR(128) NOT NULL,
    size_bytes BIGINT NOT NULL,
    storage_key VARCHAR(255) NOT NULL,
    checksum CHAR(64) NOT NULL,
    alt VARCHAR(512) NULL,
    archived_at DATETIME(3) NULL,
    created_at DATETIME(3) NOT NULL,
    KEY ix_media_checksum (checksum)
  )`,
  `CREATE TABLE product_media (
    product_id CHAR(26) NOT NULL,
    asset_id CHAR(26) NOT NULL,
    variant_id CHAR(26) NULL,
    position INT NOT NULL DEFAULT 0,
    is_primary TINYINT(1) NOT NULL DEFAULT 0,
    PRIMARY KEY (product_id, asset_id),
    CONSTRAINT fk_pm_product FOREIGN KEY (product_id) REFERENCES products(id) ON DELETE CASCADE,
    CONSTRAINT fk_pm_asset FOREIGN KEY (asset_id) REFERENCES media_assets(id),
    CONSTRAINT fk_pm_variant FOREIGN KEY (variant_id) REFERENCES variants(id)
  )`,
];

const tables = [
  'product_media',
  'media_assets',
  'product_versions',
  'variants',
  'product_attribute_values',
  'products',
  'category_attributes',
  'attributes',
  'categories',
  'settings',
  'audit_logs',
  'api_tokens',
  'sessions',
  'user_roles',
  'roles',
  'users',
];

const tableOptions = ' ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci';

export async function up(db: Kysely<any>): Promise<void> {
  for (const stmt of statements) {
    await sql.raw(stmt + tableOptions).execute(db);
  }
}

export async function down(db: Kysely<any>): Promise<void> {
  for (const t of tables) {
    await sql.raw(`DROP TABLE IF EXISTS ${t}`).execute(db);
  }
}
