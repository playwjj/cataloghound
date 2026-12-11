/**
 * Platform-neutral shapes exchanged between the sync engine and adapters.
 * Money is a decimal string; weights are grams.
 */

export interface ChannelVariant {
  /** Our variant id (when pushing). */
  internalId?: string;
  /** Platform variant id when already linked. */
  externalId?: string | null;
  sku: string;
  optionValues: Record<string, string>;
  price: string | null;
  compareAtPrice: string | null;
  barcode: string | null;
  weightGrams: number | null;
  position: number;
}

export interface ChannelImage {
  url: string;
  alt: string | null;
}

export interface ChannelMetafield {
  namespace: string;
  key: string;
  type: string;
  value: string;
}

export interface ChannelProduct {
  title: string;
  descriptionHtml: string;
  vendor: string;
  productType: string;
  status: 'active' | 'draft' | 'archived';
  options: Array<{ name: string; values: string[] }>;
  variants: ChannelVariant[];
  /** Undefined = leave remote images alone. */
  images?: ChannelImage[];
  metafields?: ChannelMetafield[];
  /** Search-engine title / description of the main content (v3.1); undefined = none set, leave the channel's. */
  seo?: { title: string | null; description: string | null };
}

/** Translatable product fields (v3.1). */
export const LOCALIZED_FIELDS = ['title', 'descriptionHtml', 'seoTitle', 'seoDescription'] as const;
export type LocalizedField = (typeof LOCALIZED_FIELDS)[number];
/** Content of one language: a string writes the translation, null removes it, an absent field is left alone. */
export type LocalizedContent = Partial<Record<LocalizedField, string | null>>;

export interface StoreLocale {
  /** BCP 47 code as the platform names it. */
  locale: string;
  primary: boolean;
  published: boolean;
}

/** Product translations (v3.1, capability product.translations). */
export interface TranslationClient {
  /** Languages the store has; null when it cannot say (e.g. the app lacks the permission). */
  locales(): Promise<StoreLocale[] | null>;
  /** Write translations of a product; returns the problems per language (empty = all written). */
  setProductTranslations(externalId: string, content: Record<string, LocalizedContent>): Promise<Array<{ locale: string; message: string }>>;
  /** Current translations of a product for these languages (only fields that have one, and that are not outdated). */
  getProductTranslations(externalId: string, locales: string[]): Promise<Record<string, LocalizedContent>>;
}

/** A product image as the channel holds it (used when importing). */
export interface RemoteImage {
  externalId: string;
  url: string;
  alt: string | null;
  /** Channel variant ids this image is assigned to (variant images), when the channel says so. */
  variantExternalIds: string[];
}

/** Available quantity of one variant at one channel location (used to seed stock on import / link). */
export interface RemoteStock {
  locationExternalId: string;
  quantity: number;
}

/** What a platform currently holds for a product (fields we compare). */
export interface RemoteProduct {
  externalId: string;
  title: string;
  descriptionHtml: string;
  vendor: string;
  productType: string;
  status: string;
  variants: Array<{
    externalId: string;
    inventoryItemExternalId: string | null;
    sku: string;
    title: string;
    optionValues: Record<string, string>;
    price: string | null;
    compareAtPrice: string | null;
    barcode: string | null;
    weightGrams: number | null;
    /** Stock per channel location, when the adapter can read it. */
    stock?: RemoteStock[];
  }>;
  options: Array<{ name: string; values: string[] }>;
  /** Channel images in display order, when the adapter can read them (import only). */
  images?: RemoteImage[];
  /**
   * Category names from the root down to the leaf, from the channel's own
   * taxonomy (Shopify taxonomy category, WooCommerce category chain).
   * Undefined / empty when the channel gives none; import falls back to productType.
   */
  categoryPath?: string[];
}

export interface UpsertResult {
  externalId: string;
  variants: Array<{ sku: string; externalId: string; inventoryItemExternalId: string | null }>;
}

export interface InventorySet {
  inventoryItemExternalId: string;
  /** WooCommerce addresses stock by product / variation. */
  variantExternalId: string;
  productExternalId: string;
  locationExternalId: string;
  quantity: number;
  /** Expected current remote quantity (compare-and-set); null = unconditional. */
  changeFrom: number | null;
}

export type InventorySetResult =
  | { ok: true }
  | { ok: false; stale: true; current: number | null }
  | { ok: false; stale: false; message: string };

export interface ChannelOrderLine {
  externalId: string;
  sku: string | null;
  variantExternalId: string | null;
  title: string;
  quantity: number;
  /** Quantity after removals / refunds. */
  currentQuantity: number;
  fulfilledQuantity: number;
  price: string;
  totalDiscount: string;
}

export interface ChannelOrder {
  externalId: string;
  name: string;
  placedAt: string;
  updatedAt: string;
  currency: string;
  /** Shopify vocabulary: pending, authorized, paid, partially_paid, refunded, partially_refunded, voided. */
  financialStatus: string;
  /** unfulfilled, partially_fulfilled, fulfilled. */
  fulfillmentStatus: string;
  cancelledAt: string | null;
  /** Whether the order holds stock (WooCommerce: not for pending / failed payments). */
  reservesStock: boolean;
  subtotalPrice: string;
  totalDiscounts: string;
  totalTax: string;
  totalPrice: string;
  email: string | null;
  phone?: string | null;
  customerName: string | null;
  /** The buyer's order note, when the channel has one. */
  note?: string | null;
  shippingAddress: Address | null;
  billingAddress?: Address | null;
  /** The buyer as the channel knows them; null for guests without contact data or without customer-data access. */
  customer?: ChannelCustomer | null;
  /** Fulfillments recorded on the channel (shipments with tracking). */
  fulfillments?: ChannelFulfillment[];
  lines: ChannelOrderLine[];
}

/** Postal address, Shopify MailingAddress subset. */
export type Address = Record<string, string | null>;

export interface ChannelCustomer {
  /** Channel customer id; null for guest checkouts. */
  externalId: string | null;
  email: string | null;
  phone: string | null;
  firstName: string | null;
  lastName: string | null;
  tags: string[];
  /** Email marketing consent; null when the channel does not say. */
  acceptsMarketing: boolean | null;
}

export interface ChannelFulfillment {
  externalId: string;
  /** Shopify vocabulary, lower case: success, cancelled, error, failure, pending, open. */
  status: string;
  createdAt: string;
  trackingCompany: string | null;
  trackingNumber: string | null;
  trackingUrl: string | null;
}

export interface FulfillmentRequest {
  lines: Array<{ lineExternalId: string; quantity: number }>;
  tracking: { company: string | null; number: string | null; url: string | null } | null;
  notifyCustomer: boolean;
  /** True when the lines cover everything still to ship on the order. */
  complete: boolean;
}

export interface RemoteLocation {
  id: string;
  name: string;
}

export interface WebhookRequest {
  headers: Record<string, string | string[] | undefined>;
  rawBody: Buffer;
}

import type { CollectionClient } from './collections-model.js';

/** Operations a connected client offers; capability flags say which are used. */
export type ComparableField = 'title' | 'descriptionHtml' | 'vendor' | 'productType' | 'price' | 'compareAtPrice' | 'barcode';

export interface ChannelClient {
  /** Fields the platform stores and returns faithfully, so they can be compared for conflicts. */
  readonly comparableFields: readonly ComparableField[];
  listLocations(): Promise<RemoteLocation[]>;
  /** Product by platform id; null when it no longer exists. */
  fetchProduct(externalId: string): Promise<RemoteProduct | null>;
  /** Find platform products containing these SKUs (used to link instead of duplicating). */
  findProductsBySku(skus: string[]): Promise<RemoteProduct[]>;
  /** Pages through all platform products (for linking an existing store). */
  listProducts(cursor: string | null): Promise<{ products: RemoteProduct[]; next: string | null }>;
  upsertProduct(product: ChannelProduct, externalId: string | null): Promise<UpsertResult>;
  setInventory(items: InventorySet[], idempotencyKey: string): Promise<InventorySetResult[]>;
  /** Current available quantity per (inventory item, location). */
  getInventory(items: Array<Pick<InventorySet, 'inventoryItemExternalId' | 'variantExternalId' | 'productExternalId' | 'locationExternalId'>>): Promise<Array<number | null>>;
  /** Orders updated after the cursor (ISO time), oldest first. */
  pullOrders(since: string, page: string | null): Promise<{ orders: ChannelOrder[]; next: string | null }>;
  /** A single order by platform id; null when it no longer exists. */
  fetchOrder(externalId: string): Promise<ChannelOrder | null>;
  /** Record a shipment on the channel (status write-back); returns the channel fulfillment id when there is one. */
  fulfillOrder(orderExternalId: string, request: FulfillmentRequest): Promise<{ externalId: string | null }>;
  /** Register webhooks pointing at callbackUrl; returns a description for the log. */
  registerWebhooks(callbackUrl: string, secret: string): Promise<string[]>;
  /** Verify a webhook signature; returns the topic or null when invalid. */
  verifyWebhook(req: WebhookRequest, secret: string): string | null;
  /** Collection operations (v2.0); absent when the platform has no collection support yet. */
  readonly collections?: CollectionClient;
  /** Product translations (v3.1); absent when the platform does not support them. */
  readonly translations?: TranslationClient;
}

export interface ClientEnv {
  fetch: typeof fetch;
  log: (level: 'info' | 'warn', message: string) => void;
  /** Persist refreshed secrets / cached tokens (encrypted with the connection credentials). */
  signal?: AbortSignal;
  /** Small per-connection state an adapter keeps between runs (e.g. the WooCommerce collections root id). */
  store?: {
    get(key: string): Promise<string | null>;
    set(key: string, value: string): Promise<void>;
  };
}
