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
  }>;
  options: Array<{ name: string; values: string[] }>;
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
  customerName: string | null;
  shippingAddress: Record<string, string | null> | null;
  lines: ChannelOrderLine[];
}

export interface RemoteLocation {
  id: string;
  name: string;
}

export interface WebhookRequest {
  headers: Record<string, string | string[] | undefined>;
  rawBody: Buffer;
}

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
  /** Register webhooks pointing at callbackUrl; returns a description for the log. */
  registerWebhooks(callbackUrl: string, secret: string): Promise<string[]>;
  /** Verify a webhook signature; returns the topic or null when invalid. */
  verifyWebhook(req: WebhookRequest, secret: string): string | null;
}

export interface ClientEnv {
  fetch: typeof fetch;
  log: (level: 'info' | 'warn', message: string) => void;
  /** Persist refreshed secrets / cached tokens (encrypted with the connection credentials). */
  signal?: AbortSignal;
}
