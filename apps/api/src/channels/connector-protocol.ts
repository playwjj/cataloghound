/**
 * CatalogHound channel connector protocol, version 1 - frozen since v2.7.3
 * (the reference WooCommerce connector passed the acceptance checklist on a
 * real store). Within v1 only backward-compatible additions: new optional
 * fields, operations or capabilities. Anything incompatible is protocol 2,
 * served at /chp/v2 alongside v1.
 *
 * A connector is a separate process that drives one store on a platform
 * CatalogHound has no built-in adapter for. CatalogHound keeps the sync
 * engine - what to send, three-way conflicts, take-over rules, sync modes,
 * the per-connection lock and the job queue - and calls the connector for
 * platform operations only, over HTTP:
 *
 *   GET  {endpoint}/chp/v1/describe            -> Describe
 *   POST {endpoint}/chp/v1/{operation}  JSON    -> JSON result (see OPERATIONS)
 *
 * Requests carry `Authorization: Bearer <connector secret>` (set on the
 * connection in CatalogHound and in the connector), `CatalogHound-Protocol: 1`
 * and `CatalogHound-Connection: <connection id>`; writes also carry an
 * `Idempotency-Key` that is stable across retries of the same change.
 *
 * Errors: a non-2xx response with `{ "error": { "code", "message" } }`.
 *   401 / 403      bad secret or platform credentials - the job fails, no retry;
 *   404            the object does not exist (get operations may also return 200 null);
 *   409 / 422      the platform refused this item - recorded on the item, the job goes on;
 *   429 / 5xx      temporary - CatalogHound retries with backoff.
 *
 * Connectors push nothing on their own initiative except events: they may
 * tell CatalogHound that something changed (e.g. a new order) with
 * POST /v1/channels/connections/{id}/events and an API token holding
 * sync.operate; CatalogHound then pulls.
 */
export const PROTOCOL_VERSION = '1';
/**
 * Revision within v1 a connector built with this kit reports in describe.
 * 1.1 (v3.1): optional capability product.translations with the
 * translations.* operations, and the optional `seo` field on products.upsert.
 * Older connectors simply do not declare it and are never called for it.
 */
export const PROTOCOL_REVISION = '1.1';
export const PROTOCOL_PATH = '/chp/v1';

/** What a connector says about itself. */
export interface Describe {
  protocol: string;
  /** Platform identifier, e.g. "etsy". */
  platform: string;
  /** Shown in the console. */
  displayName: string;
  /** Subset of the core capabilities: product.push, product.pull, inventory.push, order.pull, fulfillment.push, collection.sync, product.translations (1.1). */
  capabilities: string[];
  /** Fields the platform stores and returns faithfully (compared three-way). */
  comparableFields: string[];
  /** Collection support, when collection.sync is declared (same shape as built-in adapters). */
  collections?: {
    ruleFields: Record<string, string[]>;
    singleLocationRuleFields: string[];
    pricesInStoreCurrency: boolean;
    memberOrder: boolean;
    sortOrder: boolean;
    descriptionFormat: 'html' | 'text';
  };
}

/**
 * Operations: the request body and the result, in the platform-neutral
 * shapes of src/channels/model.ts and collections-model.ts.
 */
export const OPERATIONS = {
  test: 'test', // {} -> { ok, message, details? }
  'locations.list': 'locations.list', // {} -> RemoteLocation[]
  'products.get': 'products.get', // { externalId } -> RemoteProduct | null
  'products.findBySku': 'products.findBySku', // { skus } -> RemoteProduct[]
  'products.list': 'products.list', // { cursor } -> { products, next }
  'products.upsert': 'products.upsert', // { product, externalId } -> UpsertResult      (write)
  'inventory.set': 'inventory.set', // { items, idempotencyKey } -> InventorySetResult[] (write)
  'inventory.get': 'inventory.get', // { items } -> Array<number | null>
  'orders.pull': 'orders.pull', // { since, page } -> { orders, next }
  'orders.get': 'orders.get', // { externalId } -> ChannelOrder | null
  'orders.fulfill': 'orders.fulfill', // { orderExternalId, request } -> { externalId } (write)
  'collections.list': 'collections.list', // { cursor } -> { collections, next }
  'collections.get': 'collections.get', // { externalId } -> RemoteCollection | null
  'collections.members': 'collections.members', // { externalId } -> string[]
  'collections.create': 'collections.create', // { collection, productExternalIds } -> { externalId } (write)
  'collections.update': 'collections.update', // { externalId, collection } -> {}           (write)
  'collections.addMembers': 'collections.addMembers', // { externalId, productExternalIds } -> {} (write)
  'collections.removeMembers': 'collections.removeMembers', // { externalId, productExternalIds } -> {} (write)
  'collections.reorder': 'collections.reorder', // { externalId, productExternalIds } -> {} (write, optional)
  'collections.delete': 'collections.delete', // { externalId } -> {}                       (write)
  // 1.1, with capability product.translations (TranslationClient in model.ts):
  'translations.locales': 'translations.locales', // {} -> StoreLocale[] | null
  'translations.get': 'translations.get', // { externalId, locales } -> Record<locale, LocalizedContent>
  'translations.set': 'translations.set', // { externalId, content } -> { problems: [{ locale, message }] } (write)
} as const;
export type Operation = keyof typeof OPERATIONS;

export const WRITE_OPERATIONS: readonly Operation[] = [
  'products.upsert',
  'inventory.set',
  'orders.fulfill',
  'collections.create',
  'collections.update',
  'collections.addMembers',
  'collections.removeMembers',
  'collections.reorder',
  'collections.delete',
  'translations.set',
];

export const EVENT_TYPES = ['orders.changed'] as const;
