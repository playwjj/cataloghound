import { Injectable } from '@nestjs/common';
import { invalid } from '../common/errors.js';
import { httpFailure, networkFailure, type ChannelAdapter } from './adapter.js';

/** Shopify Admin API version used by the adapter. */
export const SHOPIFY_API_VERSION = '2026-10';

const SHOP_DOMAIN = /^[a-z0-9][a-z0-9-]*\.myshopify\.com$/;

export const shopifyAdapter: ChannelAdapter = {
  platform: 'shopify',
  displayName: 'Shopify',
  capabilities: ['product.push', 'product.pull', 'inventory.push', 'order.pull', 'fulfillment.push'],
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
      key: 'accessToken',
      label: 'Admin API access token',
      type: 'secret',
      required: true,
      placeholder: 'shpat_…',
    },
  ],
  setupGuide: [
    '1. In Shopify admin open **Settings → Apps and sales channels → Develop apps** and create an app.',
    '2. Grant Admin API scopes: `read_products, write_products, read_inventory, write_inventory, read_locations, read_orders, write_fulfillments`.',
    '3. Install the app and copy the **Admin API access token** (shown once).',
    '4. Enter the shop domain (`your-store.myshopify.com`) and the token here, then test the connection.',
  ].join('\n'),
  async testConnection({ settings, credentials }, signal) {
    const domain = (settings.shopDomain ?? '').trim().toLowerCase();
    if (!SHOP_DOMAIN.test(domain)) return { ok: false, message: 'Shop domain must look like your-store.myshopify.com' };
    try {
      const res = await fetch(`https://${domain}/admin/api/${SHOPIFY_API_VERSION}/graphql.json`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-shopify-access-token': credentials.accessToken ?? '' },
        body: JSON.stringify({ query: '{ shop { name currencyCode } }' }),
        signal,
      });
      if (!res.ok) return { ok: false, message: httpFailure(res.status) };
      const body = (await res.json()) as { data?: { shop?: { name: string; currencyCode: string } }; errors?: unknown };
      if (!body.data?.shop) return { ok: false, message: 'The API answered without shop data; check the app scopes' };
      return {
        ok: true,
        message: `Connected to ${body.data.shop.name}`,
        details: { shopName: body.data.shop.name, currency: body.data.shop.currencyCode },
      };
    } catch (e) {
      return { ok: false, message: networkFailure(e) };
    }
  },
};

export const wooCommerceAdapter: ChannelAdapter = {
  platform: 'woocommerce',
  displayName: 'WooCommerce',
  capabilities: ['product.push', 'product.pull', 'inventory.push', 'order.pull', 'fulfillment.push'],
  settingsFields: [
    {
      key: 'siteUrl',
      label: 'Site URL',
      type: 'url',
      required: true,
      placeholder: 'https://shop.example.com',
      help: 'HTTPS is required: the REST API keys are sent with every request',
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
  ].join('\n'),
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

/** Registry of available adapters. Tests and plugins may register more. */
@Injectable()
export class AdapterRegistry {
  private readonly adapters = new Map<string, ChannelAdapter>();

  constructor() {
    this.register(shopifyAdapter);
    this.register(wooCommerceAdapter);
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
