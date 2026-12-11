import type { Generated } from 'kysely';

/** Kysely table types. JSON columns are LONGTEXT strings parsed in services. */
export interface UsersTable {
  id: string;
  username: string;
  display_name: string;
  email: string | null;
  password_hash: string;
  is_active: number;
  must_change_password: number;
  /** Authenticator secret (base32), encrypted with SECRET_KEY; set once enabled. */
  totp_secret: string | null;
  /** Secret shown during setup, until the first code confirms it. */
  totp_pending_secret: string | null;
  totp_enabled_at: Date | null;
  /** Last accepted 30-second step: a code is accepted once. */
  totp_last_step: number | null;
  last_login_at: Date | null;
  created_at: Date;
  updated_at: Date;
}

export interface RolesTable {
  id: string;
  code: string;
  name: string;
  description: string | null;
  is_system: number;
  permissions: string;
  created_at: Date;
  updated_at: Date;
}

export interface UserRolesTable {
  user_id: string;
  role_id: string;
}

export interface SessionsTable {
  id: string;
  user_id: string;
  ip: string | null;
  user_agent: string | null;
  created_at: Date;
  last_seen_at: Date;
  expires_at: Date;
}

export interface LoginChallengesTable {
  id: string;
  user_id: string;
  ip: string | null;
  user_agent: string | null;
  attempts: number;
  created_at: Date;
  expires_at: Date;
}

/** Failed sign-ins in the current window, per sha256(ip|username). */
export interface LoginFailuresTable {
  id: string;
  username: string;
  ip: string | null;
  failures: number;
  reset_at: Date;
}

export interface ApiTokensTable {
  id: string;
  name: string;
  token_hash: string;
  token_prefix: string;
  permissions: string;
  created_by: string;
  expires_at: Date | null;
  revoked_at: Date | null;
  last_used_at: Date | null;
  last_used_ip: string | null;
  created_at: Date;
}

export interface AuditLogsTable {
  id: Generated<number>;
  actor_type: string;
  actor_id: string | null;
  actor_name: string | null;
  action: string;
  entity_type: string | null;
  entity_id: string | null;
  changes: string | null;
  ip: string | null;
  created_at: Date;
}

export interface SettingsTable {
  key: string;
  value: string;
  updated_at: Date;
}

export interface CategoriesTable {
  id: string;
  parent_id: string | null;
  code: string;
  name: string;
  path: string;
  depth: number;
  position: number;
  archived_at: Date | null;
  created_at: Date;
  updated_at: Date;
}

export interface AttributesTable {
  id: string;
  code: string;
  name: string;
  type: string;
  unit: string | null;
  options: string | null;
  rules: string | null;
  description: string | null;
  archived_at: Date | null;
  created_at: Date;
  updated_at: Date;
}

export interface CategoryAttributesTable {
  category_id: string;
  attribute_id: string;
  required: number;
  weight: number;
  position: number;
}

export interface ProductsTable {
  id: string;
  code: string;
  name: string;
  brand: string | null;
  category_id: string | null;
  description: string | null;
  seo_title: string | null;
  seo_description: string | null;
  options: string;
  status: string;
  lock_version: number;
  completeness: number;
  has_unpublished_changes: number;
  published_version: number | null;
  published_at: Date | null;
  archived_at: Date | null;
  created_at: Date;
  updated_at: Date;
}

export interface ProductTagsTable {
  product_id: string;
  tag: string;
}

export interface BulkBatchesTable {
  id: string;
  operation: string;
  params: string;
  status: string;
  actor_type: string;
  actor_id: string | null;
  actor_name: string;
  total: number;
  succeeded: number;
  failed: number;
  undoable: number;
  retry_of: string | null;
  created_at: Date;
  finished_at: Date | null;
  undone_at: Date | null;
  undone_by: string | null;
}

export interface BulkBatchItemsTable {
  batch_id: string;
  seq: number;
  kind: string;
  target_id: string;
  product_id: string | null;
  label: string;
  status: string;
  before_value: string | null;
  after_value: string | null;
  message: string | null;
}

export interface SavedViewsTable {
  id: string;
  user_id: string;
  list: string;
  name: string;
  query: string;
  columns: string | null;
  is_default: number;
  created_at: Date;
  updated_at: Date;
}

export interface ReorderPointsTable {
  variant_id: string;
  location_id: string;
  min_quantity: number;
  reorder_quantity: number | null;
  supplier_id: string | null;
  updated_at: Date;
}

export interface ProductTranslationsTable {
  product_id: string;
  locale: string;
  name: string | null;
  description: string | null;
  seo_title: string | null;
  seo_description: string | null;
  updated_at: Date;
}

export interface ProductAttributeValuesTable {
  product_id: string;
  attribute_id: string;
  value_text: string | null;
  value_number: string | number | null;
  value_bool: number | null;
  value_date: string | Date | null;
  value_json: string | null;
}

export interface VariantsTable {
  id: string;
  product_id: string;
  sku: string;
  title: string;
  option_values: string;
  barcode: string | null;
  weight_grams: number | null;
  status: string;
  position: number;
  created_at: Date;
  updated_at: Date;
}

export interface ProductVersionsTable {
  id: string;
  product_id: string;
  version_no: number;
  snapshot: string;
  published_by: string | null;
  created_at: Date;
}

export interface MediaAssetsTable {
  id: string;
  filename: string;
  mime_type: string;
  size_bytes: number;
  storage_key: string;
  checksum: string;
  alt: string | null;
  archived_at: Date | null;
  created_at: Date;
}

export interface ProductMediaTable {
  product_id: string;
  asset_id: string;
  variant_id: string | null;
  position: number;
  is_primary: number;
}

export interface LocationsTable {
  id: string;
  code: string;
  name: string;
  address: string | null;
  priority: number;
  archived_at: Date | null;
  created_at: Date;
  updated_at: Date;
}

export interface InventoryItemsTable {
  id: string;
  variant_id: string;
  tracked: number;
  unit_cost: string | number | null;
  cost_currency: string | null;
  created_at: Date;
  updated_at: Date;
}

export interface InventoryLevelsTable {
  inventory_item_id: string;
  location_id: string;
  available: number;
  on_hand: number;
  committed: number;
  incoming: number;
  unavailable: number;
  updated_at: Date;
}

export interface InventoryMovementsTable {
  id: string;
  action: string;
  reason: string;
  reference_type: string | null;
  reference_id: string | null;
  note: string | null;
  idempotency_key: string | null;
  actor_type: string;
  actor_id: string | null;
  actor_name: string | null;
  created_at: Date;
}

export interface InventoryLedgerTable {
  id: Generated<number>;
  movement_id: string;
  inventory_item_id: string;
  location_id: string;
  state: string;
  delta: number;
  quantity_after: number;
  created_at: Date;
}

export interface PricesTable {
  id: string;
  price_list: string;
  variant_id: string;
  currency: string;
  amount: string | number;
  compare_at_amount: string | number | null;
  updated_at: Date;
}

export interface IdempotencyKeysTable {
  actor_key: string;
  key: string;
  method: string;
  path: string;
  request_hash: string;
  state: string;
  response_status: number | null;
  response_body: string | null;
  created_at: Date;
}

export interface JobsTable {
  id: string;
  type: string;
  status: string;
  priority: number;
  payload: string;
  result: string | null;
  error: string | null;
  progress_done: number;
  progress_total: number | null;
  attempts: number;
  max_attempts: number;
  run_after: Date;
  cancel_requested: number;
  locked_by: string | null;
  heartbeat_at: Date | null;
  connection_id: string | null;
  file_key: string | null;
  created_by_type: string;
  created_by_id: string | null;
  created_by_name: string | null;
  created_at: Date;
  started_at: Date | null;
  finished_at: Date | null;
}

export interface JobLogsTable {
  id: Generated<number>;
  job_id: string;
  level: string;
  message: string;
  created_at: Date;
}

export interface ChannelConnectionsTable {
  id: string;
  platform: string;
  name: string;
  status: string;
  settings: string;
  credentials_enc: string | null;
  credentials_hint: string | null;
  last_tested_at: Date | null;
  last_test_ok: number | null;
  last_test_message: string | null;
  archived_at: Date | null;
  sync_settings: string | null;
  feed_cursor: number | string;
  orders_cursor: string | null;
  last_order_pull_at: Date | null;
  sync_lock: string | null;
  sync_lock_at: Date | null;
  created_by: string | null;
  created_at: Date;
  updated_at: Date;
}

export interface ChannelConnectionUsersTable {
  connection_id: string;
  user_id: string;
}

export interface ChannelMappingsTable {
  id: string;
  connection_id: string;
  object_type: string;
  internal_id: string;
  external_id: string;
  external_version: string | null;
  last_synced_at: Date | null;
  created_at: Date;
  updated_at: Date;
}

export interface ChannelExtensionsTable {
  connection_id: string;
  object_type: string;
  internal_id: string;
  data: string;
  updated_at: Date;
}

export interface MetafieldsTable {
  id: string;
  owner_type: string;
  owner_id: string;
  namespace: string;
  key: string;
  type: string;
  value: string;
  created_at: Date;
  updated_at: Date;
}

export interface ChangeEventsTable {
  id: Generated<number>;
  topic: string;
  object_type: string;
  object_id: string;
  created_at: Date;
}

export interface ChannelSyncStateTable {
  connection_id: string;
  object_type: string;
  internal_id: string;
  state: string;
  pushed_version: number | null;
  pushed_at: Date | null;
  last_error: string | null;
  updated_at: Date;
}

export interface SyncConflictsTable {
  id: string;
  connection_id: string;
  object_type: string;
  internal_id: string;
  product_id: string | null;
  field: string;
  base_value: string | null;
  library_value: string | null;
  channel_value: string | null;
  status: string;
  open_flag: number | null;
  resolution: string | null;
  resolved_by_name: string | null;
  resolved_at: Date | null;
  created_at: Date;
  updated_at: Date;
}

export interface ChannelInventoryStateTable {
  connection_id: string;
  inventory_item_id: string;
  external_location_id: string;
  quantity: number;
  pushed_at: Date;
}

export interface OrdersTable {
  id: string;
  connection_id: string;
  name: string;
  currency: string;
  financial_status: string;
  fulfillment_status: string;
  cancelled_at: Date | null;
  subtotal_price: string | number;
  total_discounts: string | number;
  total_tax: string | number;
  total_price: string | number;
  email: string | null;
  customer_name: string | null;
  shipping_address: string | null;
  billing_address: string | null;
  phone: string | null;
  customer_id: string | null;
  location_id: string | null;
  has_unmatched_lines: number;
  inventory_error: string | null;
  /** The buyer's order note. */
  note: string | null;
  /** auto_approved | held | approved | rejected | not_required (v2.1 review gate). */
  review_status: string;
  /** JSON: [{ ruleId, type, message }] for the rules the order hit. */
  review_reasons: string | null;
  reviewed_at: Date | null;
  reviewed_by_name: string | null;
  placed_at: Date;
  channel_updated_at: Date;
  created_at: Date;
  updated_at: Date;
}

export interface CustomersTable {
  id: string;
  email: string | null;
  phone: string | null;
  first_name: string | null;
  last_name: string | null;
  tags: string;
  accepts_marketing: number | null;
  addresses: string;
  note: string | null;
  created_at: Date;
  updated_at: Date;
}

export interface CustomerSourcesTable {
  connection_id: string;
  external_id: string;
  customer_id: string;
  created_at: Date;
}

export interface OrderFulfillmentsTable {
  id: string;
  order_id: string;
  external_id: string | null;
  origin: string;
  status: string;
  line_items: string;
  tracking_company: string | null;
  tracking_number: string | null;
  tracking_url: string | null;
  notify_customer: number;
  job_id: string | null;
  error: string | null;
  created_by_name: string | null;
  created_at: Date;
  updated_at: Date;
}

export interface WebhookSubscriptionsTable {
  id: string;
  name: string;
  url: string;
  topics: string;
  secret: string;
  status: string;
  disabled_reason: string | null;
  consecutive_failures: number;
  last_delivery_at: Date | null;
  last_delivery_ok: number | null;
  created_by_name: string | null;
  created_at: Date;
  updated_at: Date;
}

export interface WebhookDeliveriesTable {
  id: string;
  subscription_id: string;
  topic: string;
  event_id: string | number | null;
  payload: string;
  status: string;
  attempts: number;
  next_attempt_at: Date;
  claimed_by: string | null;
  claimed_until: Date | null;
  response_status: number | null;
  response_body: string | null;
  error: string | null;
  duration_ms: number | null;
  created_at: Date;
  delivered_at: Date | null;
}

export interface SystemCursorsTable {
  name: string;
  value: string | number;
}

export interface OrderLineItemsTable {
  id: string;
  order_id: string;
  external_id: string;
  variant_id: string | null;
  sku: string | null;
  title: string;
  quantity: number;
  current_quantity: number;
  fulfilled_quantity: number;
  price: string | number;
  total_discount: string | number;
  committed_quantity: number;
  shipped_quantity: number;
  position: number;
  /** Warehouse the line is reserved and shipped from; null = the order's location. */
  location_id: string | null;
}

export interface CollectionsTable {
  id: string;
  code: string;
  title: string;
  description: string | null;
  image_media_id: string | null;
  /** manual | rule */
  membership_mode: string;
  /** all | any (rule mode only) */
  match_mode: string | null;
  sort_mode: string;
  /** active | archived */
  status: string;
  lock_version: number;
  archived_at: Date | null;
  created_at: Date;
  updated_at: Date;
}

export interface CollectionMembersTable {
  collection_id: string;
  product_id: string;
  position: number;
}

export interface CollectionRulesTable {
  id: string;
  collection_id: string;
  position: number;
  field: string;
  operator: string;
  value: string;
}

/** A collection enrolled on a connection; sync_mode is derived (rules | materialized | none). */
export interface CollectionChannelsTable {
  collection_id: string;
  connection_id: string;
  /** library (created here and pushed) | channel (taken over) */
  origin: string;
  sync_mode: string;
  sync_mode_reason: string | null;
  last_synced_at: Date | null;
  last_error: string | null;
  created_at: Date;
  updated_at: Date;
}

export interface CollectionMemberBaselineTable {
  connection_id: string;
  collection_id: string;
  product_id: string;
}

export interface ReviewRulesTable {
  id: string;
  type: string;
  name: string;
  enabled: number;
  params: string;
  position: number;
  created_at: Date;
  updated_at: Date;
}

export interface OrderEventsTable {
  id: Generated<number>;
  order_id: string;
  kind: string;
  message: string;
  data: string | null;
  actor_name: string | null;
  created_at: Date;
}

export interface ImportSessionsTable {
  id: string;
  entity: string;
  filename: string;
  data_key: string;
  sheet_index: number;
  header_row: number;
  columns: string;
  template_id: string | null;
  outcomes_key: string | null;
  last_job_id: string | null;
  /** open | committed */
  status: string;
  created_by_id: string | null;
  created_by_name: string | null;
  created_at: Date;
  updated_at: Date;
}

export interface ImportTemplatesTable {
  id: string;
  entity: string;
  name: string;
  signature: string;
  header_row: number;
  columns: string;
  created_by_name: string | null;
  created_at: Date;
  updated_at: Date;
}

export interface ImportRollbacksTable {
  job_id: string;
  rollback_job_id: string;
  created_by_name: string | null;
  created_at: Date;
}

export interface GiftRulesTable {
  id: string;
  name: string;
  enabled: number;
  trigger: string;
  params: string;
  gift_variant_id: string;
  gift_quantity: number;
  position: number;
  created_at: Date;
  updated_at: Date;
}

export interface OrderGiftsTable {
  id: string;
  order_id: string;
  rule_id: string | null;
  variant_id: string;
  sku: string;
  title: string;
  quantity: number;
  location_id: string | null;
  committed_quantity: number;
  shipped_quantity: number;
  created_at: Date;
}

export interface ShipBatchesTable {
  id: string;
  code: string;
  location_id: string;
  customer_id: string | null;
  ship_to: string | null;
  /** open | shipped | partially_shipped | cancelled */
  status: string;
  tracking_company: string | null;
  tracking_number: string | null;
  tracking_url: string | null;
  error: string | null;
  created_by_name: string | null;
  created_at: Date;
  shipped_at: Date | null;
}

export interface ShipBatchLinesTable {
  id: string;
  batch_id: string;
  order_id: string;
  order_line_id: string | null;
  gift_id: string | null;
  quantity: number;
}

export interface SuppliersTable {
  id: string;
  code: string;
  name: string;
  contact_name: string | null;
  email: string | null;
  phone: string | null;
  address: string | null;
  currency: string;
  lead_time_days: number | null;
  note: string | null;
  archived_at: Date | null;
  created_at: Date;
  updated_at: Date;
}

export interface PurchaseOrdersTable {
  id: string;
  number: string;
  supplier_id: string;
  location_id: string;
  currency: string;
  /** draft | ordered | partially_received | received | cancelled */
  status: string;
  expected_at: string | Date | null;
  note: string | null;
  lock_version: number;
  ordered_at: Date | null;
  closed_at: Date | null;
  created_by_name: string | null;
  created_at: Date;
  updated_at: Date;
}

export interface PurchaseOrderLinesTable {
  id: string;
  purchase_order_id: string;
  variant_id: string;
  quantity: number;
  received_quantity: number;
  unit_cost: string | number | null;
  position: number;
}

export interface PurchaseReceiptsTable {
  id: string;
  purchase_order_id: string;
  movement_id: string | null;
  note: string | null;
  received_at: Date;
  created_by_name: string | null;
  created_at: Date;
}

export interface PurchaseReceiptLinesTable {
  receipt_id: string;
  purchase_order_line_id: string;
  quantity: number;
}

export interface ReadinessRulesTable {
  id: string;
  connection_id: string;
  /** null = every product; else products in this category and below. */
  category_id: string | null;
  check_type: string;
  params: string;
  /** block | warn */
  severity: string;
  enabled: number;
  position: number;
  created_at: Date;
  updated_at: Date;
}

export interface ProductReadinessTable {
  product_id: string;
  connection_id: string;
  /** ready | warning | blocked */
  status: string;
  /** JSON: ReadinessIssue[] */
  issues: string;
  evaluated_at: Date;
}

export interface NotificationsTable {
  id: Generated<number>;
  kind: string;
  /** info | success | warning | error */
  severity: string;
  title: string;
  body: string | null;
  link: string | null;
  data: string | null;
  /** For one user (e.g. the creator of a job); null = everyone holding `permission`. */
  user_id: string | null;
  permission: string | null;
  created_at: Date;
}

export interface NotificationReadsTable {
  notification_id: number;
  user_id: string;
  read_at: Date;
}

export interface DB {
  users: UsersTable;
  roles: RolesTable;
  user_roles: UserRolesTable;
  sessions: SessionsTable;
  login_challenges: LoginChallengesTable;
  login_failures: LoginFailuresTable;
  api_tokens: ApiTokensTable;
  audit_logs: AuditLogsTable;
  settings: SettingsTable;
  categories: CategoriesTable;
  attributes: AttributesTable;
  category_attributes: CategoryAttributesTable;
  products: ProductsTable;
  product_attribute_values: ProductAttributeValuesTable;
  variants: VariantsTable;
  product_versions: ProductVersionsTable;
  media_assets: MediaAssetsTable;
  product_media: ProductMediaTable;
  locations: LocationsTable;
  inventory_items: InventoryItemsTable;
  inventory_levels: InventoryLevelsTable;
  inventory_movements: InventoryMovementsTable;
  inventory_ledger: InventoryLedgerTable;
  prices: PricesTable;
  idempotency_keys: IdempotencyKeysTable;
  jobs: JobsTable;
  job_logs: JobLogsTable;
  channel_connections: ChannelConnectionsTable;
  channel_connection_users: ChannelConnectionUsersTable;
  channel_mappings: ChannelMappingsTable;
  channel_extensions: ChannelExtensionsTable;
  metafields: MetafieldsTable;
  change_events: ChangeEventsTable;
  channel_sync_state: ChannelSyncStateTable;
  sync_conflicts: SyncConflictsTable;
  channel_inventory_state: ChannelInventoryStateTable;
  orders: OrdersTable;
  order_line_items: OrderLineItemsTable;
  customers: CustomersTable;
  customer_sources: CustomerSourcesTable;
  order_fulfillments: OrderFulfillmentsTable;
  webhook_subscriptions: WebhookSubscriptionsTable;
  webhook_deliveries: WebhookDeliveriesTable;
  system_cursors: SystemCursorsTable;
  collections: CollectionsTable;
  collection_members: CollectionMembersTable;
  collection_rules: CollectionRulesTable;
  collection_channels: CollectionChannelsTable;
  collection_member_baseline: CollectionMemberBaselineTable;
  review_rules: ReviewRulesTable;
  order_events: OrderEventsTable;
  import_sessions: ImportSessionsTable;
  import_templates: ImportTemplatesTable;
  import_rollbacks: ImportRollbacksTable;
  gift_rules: GiftRulesTable;
  order_gifts: OrderGiftsTable;
  ship_batches: ShipBatchesTable;
  ship_batch_lines: ShipBatchLinesTable;
  suppliers: SuppliersTable;
  purchase_orders: PurchaseOrdersTable;
  purchase_order_lines: PurchaseOrderLinesTable;
  purchase_receipts: PurchaseReceiptsTable;
  purchase_receipt_lines: PurchaseReceiptLinesTable;
  readiness_rules: ReadinessRulesTable;
  product_translations: ProductTranslationsTable;
  product_tags: ProductTagsTable;
  bulk_batches: BulkBatchesTable;
  bulk_batch_items: BulkBatchItemsTable;
  saved_views: SavedViewsTable;
  reorder_points: ReorderPointsTable;
  product_readiness: ProductReadinessTable;
  notifications: NotificationsTable;
  notification_reads: NotificationReadsTable;
}
