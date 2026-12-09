import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { timingSafeEqual } from 'node:crypto';
import type { ChannelClient } from './model.js';
import { PROTOCOL_PATH, PROTOCOL_VERSION, type Describe, type Operation } from './connector-protocol.js';

/**
 * Connector kit (v2.7): serve any ChannelClient - the interface built-in
 * adapters implement - over the connector protocol. A connector author
 * implements a ChannelClient for their platform and calls serveConnector();
 * the reference WooCommerce connector (src/connectors/woocommerce.ts) is
 * exactly that around the built-in WooCommerce client.
 */
export interface ConnectorOptions {
  client: ChannelClient;
  describe: Omit<Describe, 'protocol'>;
  /** Shared secret CatalogHound sends as a bearer token. */
  secret: string;
  test?: () => Promise<{ ok: boolean; message: string; details?: Record<string, unknown> }>;
  log?: (message: string) => void;
}

/** Map a platform error to the protocol's error classes. */
export function errorStatus(e: unknown): number {
  const status = (e as { status?: number }).status;
  if (status === 401 || status === 403) return status;
  if (status === 404) return 404;
  if (status === 429 || (status !== undefined && status >= 500)) return 503;
  if (status !== undefined && status >= 400) return 422;
  const name = (e as { name?: string }).name;
  if (name === 'AbortError' || name === 'TimeoutError' || (e as { cause?: unknown }).cause) return 503;
  return 422;
}

function send(res: ServerResponse, status: number, body: unknown) {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body === undefined ? {} : body));
}

async function readJson(req: IncomingMessage): Promise<any> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const c of req) {
    size += (c as Buffer).length;
    if (size > 20 * 1024 * 1024) throw Object.assign(new Error('Request body too large'), { status: 413 });
    chunks.push(c as Buffer);
  }
  const text = Buffer.concat(chunks).toString('utf8');
  return text ? JSON.parse(text) : {};
}

export function connectorHandler(opts: ConnectorOptions) {
  const c = opts.client;
  const col = () => {
    if (!c.collections) throw Object.assign(new Error('This connector does not support collections'), { status: 404 });
    return c.collections;
  };
  const ops: Record<Operation, (b: any) => Promise<unknown>> = {
    test: async () => (opts.test ? opts.test() : { ok: true, message: 'Connected' }),
    'locations.list': () => c.listLocations(),
    'products.get': (b) => c.fetchProduct(b.externalId),
    'products.findBySku': (b) => c.findProductsBySku(b.skus ?? []),
    'products.list': (b) => c.listProducts(b.cursor ?? null),
    'products.upsert': (b) => c.upsertProduct(b.product, b.externalId ?? null),
    'inventory.set': (b) => c.setInventory(b.items ?? [], b.idempotencyKey),
    'inventory.get': (b) => c.getInventory(b.items ?? []),
    'orders.pull': (b) => c.pullOrders(b.since, b.page ?? null),
    'orders.get': (b) => c.fetchOrder(b.externalId),
    'orders.fulfill': (b) => c.fulfillOrder(b.orderExternalId, b.request),
    'collections.list': (b) => col().listCollections(b.cursor ?? null),
    'collections.get': (b) => col().fetchCollection(b.externalId),
    'collections.members': (b) => col().listMembers(b.externalId),
    'collections.create': (b) => col().createCollection(b.collection, b.productExternalIds ?? []),
    'collections.update': async (b) => (await col().updateCollection(b.externalId, b.collection), {}),
    'collections.addMembers': async (b) => (await col().addMembers(b.externalId, b.productExternalIds ?? []), {}),
    'collections.removeMembers': async (b) => (await col().removeMembers(b.externalId, b.productExternalIds ?? []), {}),
    'collections.reorder': async (b) => {
      if (!col().reorderMembers) throw Object.assign(new Error('Member order is not supported'), { status: 404 });
      await col().reorderMembers!(b.externalId, b.productExternalIds ?? []);
      return {};
    },
    'collections.delete': async (b) => (await col().deleteCollection(b.externalId), {}),
  };
  const expected = Buffer.from(`Bearer ${opts.secret}`);

  return async (req: IncomingMessage, res: ServerResponse) => {
    const url = new URL(req.url ?? '/', 'http://connector');
    if (!url.pathname.startsWith(`${PROTOCOL_PATH}/`)) return send(res, 404, { error: { code: 'not_found', message: 'Unknown path' } });
    const auth = Buffer.from(String(req.headers.authorization ?? ''));
    if (auth.length !== expected.length || !timingSafeEqual(auth, expected)) {
      return send(res, 401, { error: { code: 'unauthorized', message: 'Bad connector secret' } });
    }
    const name = url.pathname.slice(PROTOCOL_PATH.length + 1);
    try {
      if (name === 'describe' && req.method === 'GET') {
        return send(res, 200, { protocol: PROTOCOL_VERSION, ...opts.describe, comparableFields: opts.describe.comparableFields ?? c.comparableFields });
      }
      const op = ops[name as Operation];
      if (!op || req.method !== 'POST') return send(res, 404, { error: { code: 'not_found', message: `Unknown operation ${name}` } });
      const result = await op(await readJson(req));
      return send(res, 200, result === undefined ? null : result);
    } catch (e) {
      const status = (e as { status?: number }).status === 413 ? 413 : errorStatus(e);
      opts.log?.(`${name}: ${status} ${(e as Error).message}`);
      return send(res, status, { error: { code: status === 503 ? 'unavailable' : status === 422 ? 'rejected' : 'error', message: (e as Error).message } });
    }
  };
}

/** Start a connector HTTP server; resolves when it listens. */
export function serveConnector(opts: ConnectorOptions & { port: number; host?: string }): Promise<Server> {
  const server = createServer(connectorHandler(opts));
  return new Promise((resolve) => server.listen(opts.port, opts.host ?? '0.0.0.0', () => resolve(server)));
}
