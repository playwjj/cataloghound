import { Injectable } from '@nestjs/common';
import { invalid } from '../common/errors.js';
import { SHOPIFY_COLLECTION_CAPS } from './shopify-collections.js';
import { WOO_COLLECTION_CAPS } from './woo-collections.js';
import { CONNECTOR_PLATFORM, connectorAdapter, parseDescribe } from './remote-connector.js';
import type { CollectionCapabilities } from './collections-model.js';
import type { Capability } from './adapter.js';
import { parseJson } from '../common/json.js';
import { httpFailure, networkFailure, type ChannelAdapter } from './adapter.js';
import { ShopifyClient, ShopifyError } from './shopify.js';
import { WooClient } from './woocommerce.js';

export { SHOPIFY_API_VERSION } from './shopify.js';

const SHOP_DOMAIN = /^[a-z0-9][a-z0-9-]*\.myshopify\.com$/;

export const shopifyAdapter: ChannelAdapter = {
  platform: 'shopify',
  displayName: 'Shopify',
  capabilities: ['product.push', 'product.pull', 'inventory.push', 'order.pull', 'fulfillment.push', 'collection.sync', 'product.translations'],
  collections: SHOPIFY_COLLECTION_CAPS,
  settingsFields: [
    {
      key: 'shopDomain',
      label: 'Shop domain',
      type: 'text',
      required: true,
      placeholder: 'your-store.myshopify.com',
      help: 'The permanent *.myshopify.com domain, not a custom domain',
    },
  ],
  credentialFields: [
    {
      key: 'clientId',
      label: 'Client ID',
      type: 'secret',
      required: false,
      help: 'Dev Dashboard app (recommended). Leave empty when using an admin API access token.',
    },
    { key: 'clientSecret', label: 'Client secret', type: 'secret', required: false, help: 'Also used to verify webhooks' },
    {
      key: 'accessToken',
      label: 'Admin API access token (legacy custom app)',
      type: 'secret',
      required: false,
      placeholder: 'shpat_…',
      help: 'Only for custom apps created in the Shopify admin before 2026. Add the app\'s API secret key as client secret to receive webhooks.',
    },
  ],
  setupGuide: [
    '1. Open the Shopify **Dev Dashboard** (dev.shopify.com) with the account that owns the store and create an app.',
    '2. In the app version, select Admin API scopes: `read_products, write_products, read_inventory, write_inventory, read_locations, read_orders, read_customers, read_merchant_managed_fulfillment_orders, write_merchant_managed_fulfillment_orders, read_locales, write_translations`; release the version (the last two send product translations; without them products still sync). Customer names and addresses on orders also need **protected customer data** access (without it, orders are pulled without customer details).',
    '3. Install the app on your store (the store must belong to the same organization as the app).',
    '4. Copy the **Client ID** and **Client secret** from the app settings. CatalogHound requests short-lived access tokens with them (client credentials grant).',
    '5. Already have a legacy custom app from the Shopify admin? Enter its **Admin API access token** (`shpat_…`) instead, plus its API secret key as client secret for webhooks.',
  ].join('\n'),
  validateCredentials(c) {
    if (c.accessToken) return null;
    if (c.clientId && c.clientSecret) return null;
    return 'Enter a client ID and client secret, or an admin API access token';
  },
  webhookSecret(config) {
    return config.credentials.clientSecret || null;
  },
  connect(config, env) {
    return new ShopifyClient(config, env);
  },
  async testConnection(config, signal) {
    const domain = (config.settings.shopDomain ?? '').trim().toLowerCase();
    if (!SHOP_DOMAIN.test(domain)) return { ok: false, message: 'Shop domain must look like your-store.myshopify.com' };
    const client = new ShopifyClient({ ...config, connectionId: 'test' }, { fetch, log: () => {}, signal });
    try {
      const d = await client.gql<{ shop: { name: string; currencyCode: string } }>('{ shop { name currencyCode } }');
      return {
        ok: true,
        message: `Connected to ${d.shop.name}`,
        details: { shopName: d.shop.name, currency: d.shop.currencyCode },
      };
    } catch (e) {
      if (e instanceof ShopifyError && e.status) return { ok: false, message: httpFailure(e.status) };
      if (e instanceof ShopifyError) return { ok: false, message: e.message };
      return { ok: false, message: networkFailure(e) };
    }
  },
};

export const wooCommerceAdapter: ChannelAdapter = {
  platform: 'woocommerce',
  displayName: 'WooCommerce',
  capabilities: ['product.push', 'product.pull', 'inventory.push', 'order.pull', 'fulfillment.push', 'collection.sync'],
  collections: WOO_COLLECTION_CAPS,
  settingsFields: [
    {
      key: 'siteUrl',
      label: 'Site URL',
      type: 'url',
      required: true,
      placeholder: 'https://shop.example.com',
      help: 'HTTPS is required: the REST API keys are sent with every request',
    },
    {
      key: 'weightUnit',
      label: 'Weight unit',
      type: 'select',
      required: false,
      help: 'Must match WooCommerce → Settings → Products → Weight unit (default kg)',
      options: [
        { value: 'kg', label: 'kg' },
        { value: 'g', label: 'g' },
        { value: 'lbs', label: 'lbs' },
        { value: 'oz', label: 'oz' },
      ],
    },
  ],
  credentialFields: [
    { key: 'consumerKey', label: 'Consumer key', type: 'secret', required: true, placeholder: 'ck_…' },
    { key: 'consumerSecret', label: 'Consumer secret', type: 'secret', required: true, placeholder: 'cs_…' },
  ],
  setupGuide: [
    '1. In WordPress open **WooCommerce → Settings → Advanced → REST API** and add a key.',
    '2. Choose a user with shop manager rights and **Read/Write** permissions.',
    '3. Copy the consumer key and secret (shown once).',
    '4. Enter the site URL (HTTPS) and both keys here, then test the connection.',
    '',
    'Collections: WooCommerce has no collections, so CatalogHound keeps them as product categories under one category it creates, **CatalogHound Collections** (slug `ch-collections`). Each collection is a sub-category of it. Leave that category and its sub-categories alone in WordPress - edit collections in CatalogHound; changes made there are overwritten. It is never imported as a category, and your own categories are never changed.',
  ].join('\n'),
  webhookSecret(config) {
    return config.credentials.webhookSecret || null;
  },
  connect(config, env) {
    return new WooClient(config, env);
  },
  async testConnection({ settings, credentials }, signal) {
    let url: URL;
    try {
      url = new URL(settings.siteUrl ?? '');
    } catch {
      return { ok: false, message: 'Site URL is not a valid URL' };
    }
    if (url.protocol !== 'https:') return { ok: false, message: 'Site URL must use https://' };
    const auth = Buffer.from(`${credentials.consumerKey ?? ''}:${credentials.consumerSecret ?? ''}`).toString('base64');
    try {
      const res = await fetch(new URL('wp-json/wc/v3/system_status', url.href.endsWith('/') ? url.href : `${url.href}/`), {
        headers: { authorization: `Basic ${auth}`, accept: 'application/json' },
        signal,
      });
      if (!res.ok) return { ok: false, message: httpFailure(res.status) };
      const body = (await res.json()) as { environment?: { version?: string; site_url?: string } };
      const version = body.environment?.version;
      return {
        ok: true,
        message: version ? `Connected (WooCommerce ${version})` : 'Connected',
        details: { version: version ?? null },
      };
    } catch (e) {
      return { ok: false, message: networkFailure(e) };
    }
  },
};

/**
 * Orders that arrive as files (v2.4 file channel): a store without a
 * connector. Its orders are created by order imports, reserve stock and go
 * through review like any other; shipping them is recorded locally.
 */
export const manualAdapter: ChannelAdapter = {
  platform: 'manual',
  displayName: 'Manual / file orders',
  capabilities: [],
  settingsFields: [],
  credentialFields: [],
  setupGuide:
    'Orders imported from spreadsheets (other marketplaces, phone or wholesale orders) belong to this store. Import them under Import / Export → Orders; ship them by importing a tracking file or from the order page.',
  async testConnection() {
    return { ok: true, message: 'Nothing to connect: orders arrive as files' };
  },
};

/** Registry of available adapters. Tests and plugins may register more. */
@Injectable()
export class AdapterRegistry {
  private readonly adapters = new Map<string, ChannelAdapter>();

  constructor() {
    this.register(shopifyAdapter);
    this.register(wooCommerceAdapter);
    this.register(manualAdapter);
    this.register(connectorAdapter);
  }

  /**
   * What a connection's store can do: the adapter's declaration, or for a
   * connector what the connector itself described (stored when tested).
   */
  profile(c: { platform: string; settings: string | Record<string, string> | null }): { displayName: string; capabilities: Capability[]; collections: CollectionCapabilities | null } {
    if (!this.has(c.platform)) return { displayName: c.platform, capabilities: [], collections: null };
    const a = this.get(c.platform);
    if (c.platform === CONNECTOR_PLATFORM) {
      const settings = typeof c.settings === 'string' || c.settings === null ? parseJson<Record<string, string>>(c.settings, {}) : c.settings;
      const d = parseDescribe(settings);
      if (!d) return { displayName: 'Connector (not tested yet)', capabilities: [], collections: null };
      return { displayName: `${d.displayName} (connector)`, capabilities: d.capabilities as Capability[], collections: (d.collections as CollectionCapabilities | undefined) ?? null };
    }
    return { displayName: a.displayName, capabilities: a.capabilities, collections: a.collections ?? null };
  }

  register(adapter: ChannelAdapter) {
    this.adapters.set(adapter.platform, adapter);
  }

  list(): ChannelAdapter[] {
    return [...this.adapters.values()];
  }

  get(platform: string): ChannelAdapter {
    const a = this.adapters.get(platform);
    if (!a) throw invalid(`Unknown platform ${platform}`, { platforms: [...this.adapters.keys()] });
    return a;
  }

  has(platform: string) {
    return this.adapters.has(platform);
  }
}
