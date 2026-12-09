/**
 * Reference connector (v2.7): WooCommerce served over the CatalogHound
 * connector protocol, as a separate process. It proves the protocol carries
 * everything a built-in adapter does; it is also a template for connectors
 * to other platforms - implement a ChannelClient, call serveConnector().
 *
 *   node dist/connectors/woocommerce.js
 *
 * Environment:
 *   CONNECTOR_SECRET      shared secret (enter the same one on the connection in CatalogHound)
 *   CONNECTOR_PORT        default 8790
 *   WOO_SITE_URL          https://shop.example.com
 *   WOO_CONSUMER_KEY / WOO_CONSUMER_SECRET   WooCommerce REST API keys (Read/Write)
 *   WOO_WEIGHT_UNIT       kg (default) | g | lbs | oz - as in WooCommerce settings
 *   CONNECTOR_STATE_FILE  where the connector keeps its small state (default ./woo-connector-state.json)
 * Optional, to have new orders pulled at once (WooCommerce webhook -> event):
 *   CATALOGHOUND_URL, CATALOGHOUND_TOKEN (API token with sync.operate), CATALOGHOUND_CONNECTION_ID,
 *   WOO_WEBHOOK_SECRET    the secret of a WooCommerce "Order updated" webhook pointed at {connector}/woo-webhook
 */
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';
import { connectorHandler } from '../channels/connector-server.js';
import { WOO_COLLECTION_CAPS } from '../channels/woo-collections.js';
import { verifyWooWebhook, WooClient } from '../channels/woocommerce.js';
import { wooCommerceAdapter } from '../channels/adapters.js';

export interface WooConnectorEnv {
  CONNECTOR_SECRET?: string;
  WOO_SITE_URL?: string;
  WOO_CONSUMER_KEY?: string;
  WOO_CONSUMER_SECRET?: string;
  WOO_WEIGHT_UNIT?: string;
  CONNECTOR_STATE_FILE?: string;
  CATALOGHOUND_URL?: string;
  CATALOGHOUND_TOKEN?: string;
  CATALOGHOUND_CONNECTION_ID?: string;
  WOO_WEBHOOK_SECRET?: string;
}

/** A file-backed key/value store for the connector's own state (e.g. the collections root id). */
function fileStore(path: string) {
  const read = (): Record<string, string> => {
    try {
      return JSON.parse(readFileSync(path, 'utf8')) as Record<string, string>;
    } catch {
      return {};
    }
  };
  return {
    get: async (k: string) => read()[k] ?? null,
    set: async (k: string, v: string) => writeFileSync(path, JSON.stringify({ ...read(), [k]: v })),
  };
}

/** The connector's request handler (exported for tests: give it a fetch that reaches a test store). */
export function wooConnector(env: WooConnectorEnv, fetchImpl: typeof fetch = fetch) {
  if (!env.CONNECTOR_SECRET || env.CONNECTOR_SECRET.length < 16) throw new Error('Set CONNECTOR_SECRET (at least 16 characters)');
  const config = {
    settings: { siteUrl: env.WOO_SITE_URL ?? '', weightUnit: env.WOO_WEIGHT_UNIT ?? 'kg' },
    credentials: { consumerKey: env.WOO_CONSUMER_KEY ?? '', consumerSecret: env.WOO_CONSUMER_SECRET ?? '' },
    connectionId: 'woo-connector',
  };
  const client = new WooClient(config, {
    fetch: fetchImpl,
    log: (level, message) => console.log(`[${level}] ${message}`),
    store: fileStore(env.CONNECTOR_STATE_FILE ?? './woo-connector-state.json'),
  });
  const protocol = connectorHandler({
    client,
    secret: env.CONNECTOR_SECRET,
    describe: {
      platform: 'woocommerce',
      displayName: 'WooCommerce',
      capabilities: ['product.push', 'product.pull', 'inventory.push', 'order.pull', 'fulfillment.push', 'collection.sync'],
      comparableFields: [...client.comparableFields],
      collections: WOO_COLLECTION_CAPS as never,
    },
    test: () => wooCommerceAdapter.testConnection(config, AbortSignal.timeout(15_000)),
    log: (m) => console.log(m),
  });

  return async (req: IncomingMessage, res: ServerResponse) => {
    if (req.url === '/woo-webhook' && req.method === 'POST') {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(c as Buffer);
      const raw = Buffer.concat(chunks);
      // WooCommerce pings a new webhook with a form body and no signature.
      const ping = raw.toString('utf8').startsWith('webhook_id=');
      const topic = ping ? null : env.WOO_WEBHOOK_SECRET ? verifyWooWebhook({ headers: req.headers, rawBody: raw }, env.WOO_WEBHOOK_SECRET) : null;
      if (!ping && !topic) {
        res.writeHead(401).end();
        return;
      }
      if (topic && /order/i.test(topic) && env.CATALOGHOUND_URL && env.CATALOGHOUND_TOKEN && env.CATALOGHOUND_CONNECTION_ID) {
        await fetchImpl(`${env.CATALOGHOUND_URL.replace(/\/+$/, '')}/v1/channels/connections/${env.CATALOGHOUND_CONNECTION_ID}/events`, {
          method: 'POST',
          headers: { authorization: `Bearer ${env.CATALOGHOUND_TOKEN}`, 'content-type': 'application/json' },
          body: JSON.stringify({ type: 'orders.changed' }),
        }).catch((e) => console.log(`event not delivered: ${(e as Error).message}`));
      }
      res.writeHead(200, { 'content-type': 'application/json' }).end('{"ok":true}');
      return;
    }
    return protocol(req, res);
  };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  const port = Number(process.env.CONNECTOR_PORT ?? 8790);
  createServer(wooConnector(process.env as WooConnectorEnv)).listen(port, () => console.log(`WooCommerce connector listening on :${port}`));
}
