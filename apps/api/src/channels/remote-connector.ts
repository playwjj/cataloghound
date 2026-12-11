import { randomUUID } from 'node:crypto';
import { PermanentJobError } from '../jobs/jobs.types.js';
import type { ChannelAdapter, ConnectionConfig, TestResult } from './adapter.js';
import { networkFailure } from './adapter.js';
import type { ChannelCollection, CollectionCapabilities, CollectionClient, RemoteCollection } from './collections-model.js';
import { PROTOCOL_PATH, PROTOCOL_VERSION, WRITE_OPERATIONS, type Describe, type Operation } from './connector-protocol.js';
import type { ChannelClient, ClientEnv, ComparableField, FulfillmentRequest, InventorySet, LocalizedContent, StoreLocale, TranslationClient } from './model.js';

export const CONNECTOR_PLATFORM = 'connector';

/** A connector answered with an error (status = its HTTP status). */
export class ConnectorError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code?: string,
  ) {
    super(message);
  }
}

export function parseDescribe(settings: Record<string, string>): Describe | null {
  try {
    return settings.describe ? (JSON.parse(settings.describe) as Describe) : null;
  } catch {
    return null;
  }
}

function base(endpoint: string) {
  return endpoint.replace(/\/+$/, '') + PROTOCOL_PATH;
}

async function call<T>(
  env: { fetch: typeof fetch; signal?: AbortSignal },
  config: ConnectionConfig & { connectionId?: string },
  op: Operation | 'describe',
  body?: unknown,
): Promise<T> {
  const write = WRITE_OPERATIONS.includes(op as Operation);
  const json = body === undefined ? undefined : JSON.stringify(body);
  // One key per call, kept across its retries: a connector replays a retried
  // write, while a later write with the same content is a new change.
  const key = write ? randomUUID() : null;
  for (let attempt = 1; ; attempt++) {
    let res: Response;
    try {
      res = await env.fetch(`${base(config.settings.endpoint ?? '')}/${op}`, {
        method: op === 'describe' ? 'GET' : 'POST',
        headers: {
          authorization: `Bearer ${config.credentials.secret ?? ''}`,
          'catalogHound-protocol': PROTOCOL_VERSION,
          ...(config.connectionId && { 'catalogHound-connection': config.connectionId }),
          ...(json !== undefined && { 'content-type': 'application/json' }),
          ...(key && { 'idempotency-key': key }),
        },
        body: json,
        signal: env.signal ?? AbortSignal.timeout(120_000),
      });
    } catch (e) {
      if (attempt < 5) {
        await new Promise((r) => setTimeout(r, Math.min(8000, 500 * 2 ** attempt)));
        continue;
      }
      throw new ConnectorError(`Connector unreachable: ${networkFailure(e)}`, 503, 'unavailable');
    }
    if ((res.status === 429 || res.status >= 500) && attempt < 5) {
      // Read the refused answer so its connection is freed before retrying.
      await res.arrayBuffer().catch(() => undefined);
      await new Promise((r) => setTimeout(r, Math.min(8000, 500 * 2 ** attempt)));
      continue;
    }
    const data = (await res.json().catch(() => null)) as any;
    if (res.ok) return data as T;
    const message = data?.error?.message ?? `Connector error (HTTP ${res.status})`;
    if (res.status === 401 || res.status === 403) throw new PermanentJobError(`Connector refused: ${message}`);
    throw new ConnectorError(message, res.status, data?.error?.code);
  }
}

/** get operations: 404 means "does not exist". */
async function getOrNull<T>(p: Promise<T>): Promise<T | null> {
  try {
    return await p;
  } catch (e) {
    if (e instanceof ConnectorError && e.status === 404) return null;
    throw e;
  }
}

class RemoteCollections implements CollectionClient {
  constructor(
    readonly capabilities: CollectionCapabilities,
    private readonly c: <T>(op: Operation, body?: unknown) => Promise<T>,
  ) {}
  listCollections(cursor: string | null) {
    return this.c<{ collections: RemoteCollection[]; next: string | null }>('collections.list', { cursor });
  }
  fetchCollection(externalId: string) {
    return getOrNull(this.c<RemoteCollection | null>('collections.get', { externalId }));
  }
  listMembers(externalId: string) {
    return this.c<string[]>('collections.members', { externalId });
  }
  createCollection(collection: ChannelCollection, productExternalIds: string[]) {
    return this.c<{ externalId: string }>('collections.create', { collection, productExternalIds });
  }
  async updateCollection(externalId: string, collection: ChannelCollection) {
    await this.c('collections.update', { externalId, collection });
  }
  async addMembers(externalId: string, productExternalIds: string[]) {
    await this.c('collections.addMembers', { externalId, productExternalIds });
  }
  async removeMembers(externalId: string, productExternalIds: string[]) {
    await this.c('collections.removeMembers', { externalId, productExternalIds });
  }
  async reorderMembers(externalId: string, productExternalIds: string[]) {
    await this.c('collections.reorder', { externalId, productExternalIds });
  }
  async deleteCollection(externalId: string) {
    await this.c('collections.delete', { externalId });
  }
}

class RemoteTranslations implements TranslationClient {
  constructor(private readonly c: <T>(op: Operation, body?: unknown) => Promise<T>) {}
  locales() {
    return this.c<StoreLocale[] | null>('translations.locales');
  }
  async setProductTranslations(externalId: string, content: Record<string, LocalizedContent>) {
    const r = await this.c<{ problems?: Array<{ locale: string; message: string }> }>('translations.set', { externalId, content });
    return r?.problems ?? [];
  }
  async getProductTranslations(externalId: string, locales: string[]) {
    return (await this.c<Record<string, LocalizedContent> | null>('translations.get', { externalId, locales })) ?? {};
  }
}

/** The ChannelClient of a connected connector: every operation is one protocol call. */
export class RemoteClient implements ChannelClient {
  readonly comparableFields: readonly ComparableField[];
  readonly collections?: CollectionClient;
  readonly translations?: TranslationClient;
  private readonly c: <T>(op: Operation, body?: unknown) => Promise<T>;

  constructor(config: ConnectionConfig & { connectionId: string }, env: ClientEnv) {
    const describe = parseDescribe(config.settings);
    if (!describe) throw new PermanentJobError('Test the connector connection first (its description is missing)');
    this.c = (op, body) => call(env, config, op, body ?? {});
    this.comparableFields = describe.comparableFields as ComparableField[];
    if (describe.capabilities.includes('collection.sync') && describe.collections) {
      this.collections = new RemoteCollections(describe.collections as CollectionCapabilities, this.c);
    }
    if (describe.capabilities.includes('product.translations')) this.translations = new RemoteTranslations(this.c);
  }

  listLocations() {
    return this.c<Array<{ id: string; name: string }>>('locations.list');
  }
  fetchProduct(externalId: string) {
    return getOrNull(this.c<any>('products.get', { externalId }));
  }
  findProductsBySku(skus: string[]) {
    return this.c<any[]>('products.findBySku', { skus });
  }
  listProducts(cursor: string | null) {
    return this.c<any>('products.list', { cursor });
  }
  upsertProduct(product: any, externalId: string | null) {
    return this.c<any>('products.upsert', { product, externalId });
  }
  setInventory(items: InventorySet[], idempotencyKey: string) {
    return this.c<any[]>('inventory.set', { items, idempotencyKey });
  }
  getInventory(items: any[]) {
    return this.c<Array<number | null>>('inventory.get', { items });
  }
  pullOrders(since: string, page: string | null) {
    return this.c<any>('orders.pull', { since, page });
  }
  fetchOrder(externalId: string) {
    return getOrNull(this.c<any>('orders.get', { externalId }));
  }
  fulfillOrder(orderExternalId: string, request: FulfillmentRequest) {
    return this.c<{ externalId: string | null }>('orders.fulfill', { orderExternalId, request });
  }
  async registerWebhooks(): Promise<string[]> {
    throw new Error('Connectors report changes themselves (POST /v1/channels/connections/{id}/events)');
  }
  verifyWebhook() {
    return null;
  }
}

/** Ask a connector who it is (used when the connection is created or tested). */
export async function describeConnector(config: ConnectionConfig, signal?: AbortSignal): Promise<Describe> {
  const d = await call<Describe>({ fetch, signal }, config, 'describe');
  if (!d || String(d.protocol).split('.')[0] !== PROTOCOL_VERSION) {
    throw new ConnectorError(`The connector speaks protocol ${d?.protocol ?? '?'}; this CatalogHound speaks ${PROTOCOL_VERSION}`, 422);
  }
  if (!Array.isArray(d.capabilities) || !d.platform) throw new ConnectorError('The connector description is incomplete', 422);
  return d;
}

/**
 * Generic adapter for connectors (v2.7): a store on any platform, driven by a
 * separate connector process that speaks the connector protocol. What the
 * store can do comes from the connector's own description.
 */
export const connectorAdapter: ChannelAdapter = {
  platform: CONNECTOR_PLATFORM,
  displayName: 'Connector',
  capabilities: [],
  settingsFields: [
    { key: 'endpoint', label: 'Connector URL', type: 'url', required: true, placeholder: 'https://connector.example.com', help: 'Where the connector process listens' },
    { key: 'describe', label: 'Connector description', type: 'text', required: false, hidden: true },
  ],
  credentialFields: [{ key: 'secret', label: 'Connector secret', type: 'secret', required: true, help: 'The shared secret configured in the connector' }],
  setupGuide: [
    '1. Run the connector for your platform (see docs/connectors.md; a reference WooCommerce connector ships with CatalogHound).',
    '2. Give it a long random secret, and enter the same secret here with the address it listens on.',
    '3. Test the connection: CatalogHound reads what the connector can do.',
    '4. To have orders pulled at once instead of on the schedule, give the connector an API token with sync.operate.',
  ].join('\n'),
  async testConnection(config: ConnectionConfig, signal: AbortSignal): Promise<TestResult> {
    try {
      const d = await describeConnector(config, signal);
      const t = await call<TestResult>({ fetch, signal }, config, 'test', {});
      return { ...t, details: { ...(t.details ?? {}), platform: d.platform, connector: d.displayName, capabilities: d.capabilities } };
    } catch (e) {
      return { ok: false, message: e instanceof Error ? e.message : String(e) };
    }
  },
  connect(config, env) {
    return new RemoteClient(config, env);
  },
};
