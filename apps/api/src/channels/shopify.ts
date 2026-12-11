import { createHmac, timingSafeEqual } from 'node:crypto';
import type { ConnectionConfig } from './adapter.js';
import { ShopifyCollections } from './shopify-collections.js';
import { ShopifyTranslations } from './shopify-translations.js';
import type {
  ChannelClient,
  ChannelOrder,
  ChannelProduct,
  FulfillmentRequest,
  ClientEnv,
  InventorySet,
  InventorySetResult,
  RemoteProduct,
  UpsertResult,
  WebhookRequest,
} from './model.js';

/** Shopify Admin API version used by the adapter. */
export const SHOPIFY_API_VERSION = '2026-10';

export class ShopifyError extends Error {
  constructor(
    message: string,
    readonly status?: number,
  ) {
    super(message);
  }
}

/** Dev Dashboard tokens (client credentials grant) last ~24h; cache per app and shop. */
const tokenCache = new Map<string, { token: string; expiresAt: number }>();

const WEIGHT_TO_GRAMS: Record<string, number> = { GRAMS: 1, KILOGRAMS: 1000, OUNCES: 28.349523125, POUNDS: 453.59237 };

/**
 * Query-cost discipline (Shopify caps a single query at cost 1000): the main
 * product query must not nest connections under `variants(first: 250)` -
 * variant media and inventory levels there multiply the requested sizes and
 * the composed query measured cost 2048 on a real store. Variant images use
 * the scalar `image` field; product media and per-location stock are fetched
 * afterwards through flat `nodes(ids:)` queries (see enrich below), which
 * measure in the tens. Measured on a real store (2026-12-05): product list
 * page 302, single product 50, media batch ~17, levels batch ~21.
 */
export const VARIANT_FIELDS = `id sku title price compareAtPrice barcode
  selectedOptions { name value }
  image { id url }
  inventoryItem { id measurement { weight { value unit } } }`;
export const PRODUCT_FIELDS = `id title descriptionHtml vendor productType status
  category { fullName }
  options { name optionValues { name } }
  variants(first: 250) { nodes { ${VARIANT_FIELDS} } }`;
const MEDIA_FIELDS = `media(first: 50) { nodes { id alt ... on MediaImage { image { url } } } }`;
const LEVELS_FIELDS = `inventoryLevels(first: 25) { nodes { location { id } quantities(names: ["available"]) { name quantity } } }`;

const ADDRESS_FIELDS = 'name firstName lastName company address1 address2 city province provinceCode zip countryCodeV2 phone';

const ORDER_FIELDS = (pii: boolean) => `id name note createdAt updatedAt cancelledAt currencyCode
  displayFinancialStatus displayFulfillmentStatus
  subtotalPriceSet { shopMoney { amount } }
  totalDiscountsSet { shopMoney { amount } }
  totalTaxSet { shopMoney { amount } }
  totalPriceSet { shopMoney { amount } }
  fulfillments(first: 20) { id status createdAt trackingInfo(first: 1) { company number url } }
  ${pii ? `email phone
    customer { id displayName firstName lastName email phone tags emailMarketingConsent { marketingState } }
    shippingAddress { ${ADDRESS_FIELDS} }
    billingAddress { ${ADDRESS_FIELDS} }` : ''}
  lineItems(first: 250) { nodes {
    id sku title quantity currentQuantity unfulfilledQuantity
    variant { id }
    originalUnitPriceSet { shopMoney { amount } }
    totalDiscountSet { shopMoney { amount } }
  } }`;

/** Shopify GraphQL string literal for search queries. */
function q(value: string) {
  return `'${value.replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'`;
}

const money = (v: { shopMoney?: { amount?: string } } | null | undefined) => v?.shopMoney?.amount ?? '0';

/** CDN URLs identify the same image across the media and variant-image views. */
const imageKey = (url: string) => url.split('?')[0]!;

export function toRemoteProduct(p: any): RemoteProduct {
  // Media id -> the variants it is assigned to (variant images). A variant's
  // own image is a ProductImage while product media are MediaImage nodes -
  // different id spaces - so assignments are matched by image URL. A variant
  // image that is not part of the product media (the channel is
  // authoritative, so be safe) is appended as an image of its own.
  const mediaIdByUrl = new Map<string, string>();
  for (const m of p.media?.nodes ?? []) {
    if (m.image?.url) mediaIdByUrl.set(imageKey(m.image.url), m.id);
  }
  const mediaVariants = new Map<string, string[]>();
  const orphanImages: Array<{ id: string; url: string; variantId: string }> = [];
  for (const v of p.variants?.nodes ?? []) {
    if (!v.image?.url) continue;
    const mediaId = mediaIdByUrl.get(imageKey(v.image.url));
    if (mediaId) {
      const list = mediaVariants.get(mediaId) ?? [];
      list.push(v.id);
      mediaVariants.set(mediaId, list);
    } else {
      orphanImages.push({ id: v.image.id, url: v.image.url, variantId: v.id });
    }
  }
  return {
    externalId: p.id,
    title: p.title ?? '',
    descriptionHtml: p.descriptionHtml ?? '',
    vendor: p.vendor ?? '',
    productType: p.productType ?? '',
    status: String(p.status ?? '').toLowerCase(),
    options: (p.options ?? [])
      .filter((o: any) => !(o.name === 'Title' && o.optionValues?.length === 1 && o.optionValues[0].name === 'Default Title'))
      .map((o: any) => ({ name: o.name, values: (o.optionValues ?? []).map((v: any) => v.name) })),
    variants: (p.variants?.nodes ?? []).map((v: any) => {
      const w = v.inventoryItem?.measurement?.weight;
      const levels = v.inventoryItem?.inventoryLevels?.nodes;
      return {
        externalId: v.id,
        inventoryItemExternalId: v.inventoryItem?.id ?? null,
        sku: v.sku ?? '',
        title: v.title ?? '',
        optionValues: Object.fromEntries(
          (v.selectedOptions ?? [])
            .filter((o: any) => !(o.name === 'Title' && o.value === 'Default Title'))
            .map((o: any) => [o.name, o.value]),
        ),
        price: v.price ?? null,
        compareAtPrice: v.compareAtPrice ?? null,
        barcode: v.barcode || null,
        weightGrams: w && WEIGHT_TO_GRAMS[w.unit] ? Math.round(Number(w.value) * WEIGHT_TO_GRAMS[w.unit]!) : null,
        ...(levels
          ? {
              stock: levels
                .filter((l: any) => l.location?.id)
                .map((l: any) => ({
                  locationExternalId: l.location.id as string,
                  quantity: Number((l.quantities ?? []).find((x: any) => x.name === 'available')?.quantity ?? 0),
                })),
            }
          : {}),
      };
    }),
    images: [
      ...(p.media?.nodes ?? [])
        .filter((m: any) => m.image?.url)
        .map((m: any) => ({
          externalId: m.id,
          url: m.image.url as string,
          alt: m.alt ?? null,
          variantExternalIds: mediaVariants.get(m.id) ?? [],
        })),
      ...orphanImages.map((o) => ({ externalId: o.id, url: o.url, alt: null, variantExternalIds: [o.variantId] })),
    ],
    // The taxonomy category's full name is the path, root first ("A > B > C").
    ...(typeof p.category?.fullName === 'string' && p.category.fullName
      ? { categoryPath: p.category.fullName.split('>').map((s: string) => s.trim()).filter(Boolean) }
      : {}),
  };
}

function toAddress(a: any): Record<string, string | null> | null {
  if (!a) return null;
  return {
    name: a.name ?? null,
    firstName: a.firstName ?? null,
    lastName: a.lastName ?? null,
    company: a.company ?? null,
    address1: a.address1 ?? null,
    address2: a.address2 ?? null,
    city: a.city ?? null,
    province: a.province ?? null,
    provinceCode: a.provinceCode ?? null,
    zip: a.zip ?? null,
    countryCode: a.countryCodeV2 ?? null,
    phone: a.phone ?? null,
  };
}

export function toChannelOrder(o: any): ChannelOrder {
  const fin = String(o.displayFinancialStatus ?? 'PENDING').toLowerCase();
  const ful = String(o.displayFulfillmentStatus ?? 'UNFULFILLED').toLowerCase();
  const addr = o.shippingAddress;
  const c = o.customer;
  const consent = c?.emailMarketingConsent?.marketingState;
  return {
    externalId: o.id,
    name: o.name,
    placedAt: o.createdAt,
    updatedAt: o.updatedAt,
    currency: o.currencyCode,
    financialStatus: fin,
    fulfillmentStatus: ful === 'fulfilled' || ful === 'partially_fulfilled' ? ful : 'unfulfilled',
    cancelledAt: o.cancelledAt ?? null,
    reservesStock: true,
    subtotalPrice: money(o.subtotalPriceSet),
    totalDiscounts: money(o.totalDiscountsSet),
    totalTax: money(o.totalTaxSet),
    totalPrice: money(o.totalPriceSet),
    email: o.email ?? c?.email ?? null,
    phone: o.phone ?? c?.phone ?? null,
    customerName: c?.displayName ?? addr?.name ?? null,
    note: o.note ?? null,
    shippingAddress: toAddress(addr),
    billingAddress: toAddress(o.billingAddress),
    customer:
      c || o.email || o.phone
        ? {
            externalId: c?.id ?? null,
            email: c?.email ?? o.email ?? null,
            phone: c?.phone ?? o.phone ?? null,
            firstName: c?.firstName ?? o.billingAddress?.firstName ?? addr?.firstName ?? null,
            lastName: c?.lastName ?? o.billingAddress?.lastName ?? addr?.lastName ?? null,
            tags: Array.isArray(c?.tags) ? c.tags : [],
            acceptsMarketing: consent ? consent === 'SUBSCRIBED' : null,
          }
        : null,
    fulfillments: (o.fulfillments ?? []).map((f: any) => ({
      externalId: f.id,
      status: String(f.status ?? 'success').toLowerCase(),
      createdAt: f.createdAt,
      trackingCompany: f.trackingInfo?.[0]?.company ?? null,
      trackingNumber: f.trackingInfo?.[0]?.number ?? null,
      trackingUrl: f.trackingInfo?.[0]?.url ?? null,
    })),
    lines: (o.lineItems?.nodes ?? []).map((l: any) => ({
      externalId: l.id,
      sku: l.sku || null,
      variantExternalId: l.variant?.id ?? null,
      title: l.title ?? '',
      quantity: Number(l.quantity ?? 0),
      currentQuantity: Number(l.currentQuantity ?? l.quantity ?? 0),
      fulfilledQuantity: Math.max(0, Number(l.currentQuantity ?? l.quantity ?? 0) - Number(l.unfulfilledQuantity ?? 0)),
      price: money(l.originalUnitPriceSet),
      totalDiscount: money(l.totalDiscountSet),
    })),
  };
}

/** productSet input for a channel product (exported for tests). */
export function productSetInput(p: ChannelProduct) {
  const hasOptions = p.options.length > 0;
  const options = hasOptions ? p.options : [{ name: 'Title', values: ['Default Title'] }];
  return {
    title: p.title,
    descriptionHtml: p.descriptionHtml,
    vendor: p.vendor,
    productType: p.productType,
    status: p.status.toUpperCase(),
    productOptions: options.map((o, i) => ({ name: o.name, position: i + 1, values: o.values.map((name) => ({ name })) })),
    variants: p.variants.map((v) => ({
      ...(v.externalId ? { id: v.externalId } : {}),
      optionValues: hasOptions
        ? p.options.map((o) => ({ optionName: o.name, name: v.optionValues[o.name] ?? '' }))
        : [{ optionName: 'Title', name: 'Default Title' }],
      sku: v.sku,
      price: v.price,
      compareAtPrice: v.compareAtPrice,
      barcode: v.barcode,
      position: v.position,
      inventoryItem: {
        tracked: true,
        ...(v.weightGrams !== null ? { measurement: { weight: { value: v.weightGrams, unit: 'GRAMS' } } } : {}),
      },
    })),
    ...(p.metafields?.length ? { metafields: p.metafields } : {}),
    ...(p.seo ? { seo: { title: p.seo.title ?? '', description: p.seo.description ?? '' } } : {}),
    ...(p.images ? { files: p.images.map((i) => ({ originalSource: i.url, alt: i.alt ?? '', contentType: 'IMAGE' })) } : {}),
  };
}

export class ShopifyClient implements ChannelClient {
  readonly comparableFields = ['title', 'descriptionHtml', 'vendor', 'productType', 'price', 'compareAtPrice', 'barcode'] as const;
  private readonly domain: string;
  private customerData = true;
  readonly collections = new ShopifyCollections((query, variables) => this.gql(query, variables));
  readonly translations = new ShopifyTranslations((query, variables) => this.gql(query, variables));

  constructor(
    private readonly config: ConnectionConfig & { connectionId: string },
    private readonly env: ClientEnv,
  ) {
    this.domain = (config.settings.shopDomain ?? '').trim().toLowerCase();
  }

  private async token(force = false): Promise<string> {
    const c = this.config.credentials;
    if (c.accessToken) return c.accessToken;
    if (!c.clientId || !c.clientSecret) throw new ShopifyError('No access token or client credentials configured');
    const key = `${this.domain}|${c.clientId}`;
    const cached = tokenCache.get(key);
    if (!force && cached && cached.expiresAt > Date.now() + 5 * 60_000) return cached.token;
    const res = await this.env.fetch(`https://${this.domain}/admin/oauth/access_token`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify({ client_id: c.clientId, client_secret: c.clientSecret, grant_type: 'client_credentials' }),
      signal: this.env.signal,
    });
    if (!res.ok) throw new ShopifyError(`Token request failed (HTTP ${res.status})`, res.status);
    const body = (await res.json()) as { access_token?: string; expires_in?: number };
    if (!body.access_token) throw new ShopifyError('Token response without access_token');
    tokenCache.set(key, { token: body.access_token, expiresAt: Date.now() + (body.expires_in ?? 3600) * 1000 });
    return body.access_token;
  }

  async gql<T = any>(query: string, variables: Record<string, unknown> = {}): Promise<T> {
    let refreshed = false;
    for (let attempt = 1; ; attempt++) {
      const res = await this.env.fetch(`https://${this.domain}/admin/api/${SHOPIFY_API_VERSION}/graphql.json`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-shopify-access-token': await this.token(refreshed) },
        body: JSON.stringify({ query, variables }),
        signal: this.env.signal,
      });
      if (res.status === 401 && !refreshed && !this.config.credentials.accessToken) {
        refreshed = true;
        continue;
      }
      if ((res.status === 429 || res.status >= 500) && attempt < 5) {
        await sleep(Math.min(8000, 1000 * 2 ** (attempt - 1)));
        continue;
      }
      if (!res.ok) throw new ShopifyError(`Shopify API error (HTTP ${res.status})`, res.status);
      const body = (await res.json()) as { data?: T; errors?: Array<{ message: string; extensions?: { code?: string } }> };
      if (body.errors?.length) {
        if (body.errors.some((e) => e.extensions?.code === 'THROTTLED') && attempt < 8) {
          await sleep(2000 * attempt);
          continue;
        }
        throw new ShopifyError(body.errors.map((e) => e.message).join('; '));
      }
      return body.data as T;
    }
  }

  async listLocations() {
    const d = await this.gql(`{ locations(first: 100) { nodes { id name isActive } } }`);
    return d.locations.nodes.filter((l: any) => l.isActive !== false).map((l: any) => ({ id: l.id, name: l.name }));
  }

  /**
   * Attach what the main product query deliberately leaves out (see the
   * cost note at PRODUCT_FIELDS): product media and per-location variant
   * stock, fetched with flat `nodes(ids:)` queries and merged into the raw
   * product payloads so toRemoteProduct sees the same shape as before.
   */
  private async enrich(raw: any[]): Promise<RemoteProduct[]> {
    if (!raw.length) return [];
    await Promise.all([this.attachMedia(raw), this.attachStock(raw)]);
    return raw.map(toRemoteProduct);
  }

  private async attachMedia(products: any[]) {
    for (let i = 0; i < products.length; i += 100) {
      const chunk = products.slice(i, i + 100);
      const d = await this.gql(`query($ids: [ID!]!) { nodes(ids: $ids) { ... on Product { id ${MEDIA_FIELDS} } } }`, {
        ids: chunk.map((p) => p.id),
      });
      const byId = new Map((d.nodes ?? []).filter(Boolean).map((n: any) => [n.id, n.media]));
      for (const p of chunk) if (byId.has(p.id)) p.media = byId.get(p.id);
    }
  }

  private async attachStock(products: any[]) {
    const variants = products.flatMap((p) => p.variants?.nodes ?? []);
    const itemIds = [...new Set(variants.map((v: any) => v.inventoryItem?.id).filter(Boolean))] as string[];
    const levelsByItem = new Map<string, unknown>();
    for (let i = 0; i < itemIds.length; i += 100) {
      const d = await this.gql(
        `query($ids: [ID!]!) { nodes(ids: $ids) { ... on InventoryItem { id ${LEVELS_FIELDS} } } }`,
        { ids: itemIds.slice(i, i + 100) },
      );
      for (const n of d.nodes ?? []) if (n?.id) levelsByItem.set(n.id, n.inventoryLevels);
    }
    for (const v of variants) {
      const levels = v.inventoryItem?.id ? levelsByItem.get(v.inventoryItem.id) : undefined;
      if (levels) v.inventoryItem.inventoryLevels = levels;
    }
  }

  async fetchProduct(externalId: string) {
    const d = await this.gql(`query($id: ID!) { product(id: $id) { ${PRODUCT_FIELDS} } }`, { id: externalId });
    return d.product ? (await this.enrich([d.product]))[0]! : null;
  }

  async findProductsBySku(skus: string[]) {
    const found = new Map<string, any>();
    for (let i = 0; i < skus.length; i += 25) {
      const query = skus
        .slice(i, i + 25)
        .map((s) => `sku:${q(s)}`)
        .join(' OR ');
      const d = await this.gql(
        `query($q: String!) { productVariants(first: 250, query: $q) { nodes { sku product { ${PRODUCT_FIELDS} } } } }`,
        { q: query },
      );
      for (const v of d.productVariants.nodes) if (v.product) found.set(v.product.id, v.product);
    }
    return this.enrich([...found.values()]);
  }

  async listProducts(cursor: string | null) {
    const d = await this.gql(
      `query($after: String) { products(first: 25, after: $after) { pageInfo { hasNextPage endCursor } nodes { ${PRODUCT_FIELDS} } } }`,
      { after: cursor },
    );
    return {
      products: await this.enrich(d.products.nodes),
      next: d.products.pageInfo.hasNextPage ? d.products.pageInfo.endCursor : null,
    };
  }

  async upsertProduct(product: ChannelProduct, externalId: string | null): Promise<UpsertResult> {
    const d = await this.gql(
      `mutation($input: ProductSetInput!, $identifier: ProductSetIdentifiers) {
        productSet(input: $input, identifier: $identifier, synchronous: true) {
          product { id variants(first: 250) { nodes { id sku inventoryItem { id } } } }
          userErrors { field message code }
        }
      }`,
      { input: productSetInput(product), identifier: externalId ? { id: externalId } : null },
    );
    const r = d.productSet;
    if (r.userErrors?.length) {
      throw new ShopifyError(r.userErrors.map((e: any) => `${(e.field ?? []).join('.')}: ${e.message}`).join('; '));
    }
    return {
      externalId: r.product.id,
      variants: r.product.variants.nodes.map((v: any) => ({
        sku: v.sku ?? '',
        externalId: v.id,
        inventoryItemExternalId: v.inventoryItem?.id ?? null,
      })),
    };
  }

  private async setQuantities(items: InventorySet[], key: string) {
    const d = await this.gql(
      `mutation($input: InventorySetQuantitiesInput!, $key: String!) {
        inventorySetQuantities(input: $input) @idempotent(key: $key) {
          inventoryAdjustmentGroup { id }
          userErrors { code field message }
        }
      }`,
      {
        key,
        input: {
          name: 'available',
          reason: 'correction',
          referenceDocumentUri: `cataloghound://sync/${key}`,
          quantities: items.map((i) => ({
            inventoryItemId: i.inventoryItemExternalId,
            locationId: i.locationExternalId,
            quantity: i.quantity,
            changeFromQuantity: i.changeFrom,
          })),
        },
      },
    );
    return (d.inventorySetQuantities.userErrors ?? []) as Array<{ code?: string; message: string }>;
  }

  async setInventory(items: InventorySet[], idempotencyKey: string): Promise<InventorySetResult[]> {
    if (!items.length) return [];
    const errors = await this.setQuantities(items, idempotencyKey);
    if (!errors.length) return items.map(() => ({ ok: true }));
    // One bad line rejects the batch: retry item by item to find out which.
    const out: InventorySetResult[] = [];
    for (const [i, item] of items.entries()) {
      const key = `${idempotencyKey}:${i}`;
      let errs = await this.setQuantities([item], key);
      if (errs.some((e) => /not stocked|activate/i.test(e.message))) {
        await this.gql(
          `mutation($item: ID!, $loc: ID!) { inventoryActivate(inventoryItemId: $item, locationId: $loc) { userErrors { message } } }`,
          { item: item.inventoryItemExternalId, loc: item.locationExternalId },
        );
        errs = await this.setQuantities([item], `${key}:a`);
      }
      if (!errs.length) out.push({ ok: true });
      else if (errs.some((e) => /stale|change_?from|compare/i.test(`${e.code ?? ''} ${e.message}`))) {
        const [current] = await this.getInventory([item]);
        out.push({ ok: false, stale: true, current: current ?? null });
      } else out.push({ ok: false, stale: false, message: errs.map((e) => e.message).join('; ') });
    }
    return out;
  }

  async getInventory(items: Array<Pick<InventorySet, 'inventoryItemExternalId' | 'locationExternalId'>>) {
    const out: Array<number | null> = [];
    for (let i = 0; i < items.length; i += 50) {
      const chunk = items.slice(i, i + 50);
      const fields = chunk
        .map(
          (it, j) =>
            `i${j}: inventoryItem(id: ${JSON.stringify(it.inventoryItemExternalId)}) { inventoryLevel(locationId: ${JSON.stringify(
              it.locationExternalId,
            )}) { quantities(names: ["available"]) { name quantity } } }`,
        )
        .join('\n');
      const d = await this.gql(`{ ${fields} }`);
      chunk.forEach((_, j) => {
        const level = d[`i${j}`]?.inventoryLevel;
        out.push(level ? Number(level.quantities?.[0]?.quantity ?? 0) : null);
      });
    }
    return out;
  }

  /** Run an order query, falling back to no customer fields when the app lacks protected customer data access. */
  private async orderQuery<T>(run: (pii: boolean) => Promise<T>): Promise<T> {
    try {
      return await run(this.customerData);
    } catch (e) {
      if (!this.customerData || !/access|denied|protected/i.test((e as Error).message)) throw e;
      this.customerData = false;
      this.env.log('warn', 'No access to customer data (protected customer data); orders are pulled without customer details');
      return run(false);
    }
  }

  async fetchOrder(externalId: string) {
    const d = await this.orderQuery((pii) =>
      this.gql(`query($id: ID!) { order(id: $id) { ${ORDER_FIELDS(pii)} } }`, { id: externalId }),
    );
    return d.order ? toChannelOrder(d.order) : null;
  }

  async fulfillOrder(orderExternalId: string, request: FulfillmentRequest) {
    const d = await this.gql(
      `query($id: ID!) { order(id: $id) { fulfillmentOrders(first: 20) { nodes {
        id status
        lineItems(first: 250) { nodes { id remainingQuantity lineItem { id } } }
      } } } }`,
      { id: orderExternalId },
    );
    if (!d.order) throw new ShopifyError('The order no longer exists on Shopify');
    const plan = planShopifyFulfillment(d.order.fulfillmentOrders.nodes, request.lines);
    const r = await this.gql(
      `mutation($f: FulfillmentInput!) {
        fulfillmentCreate(fulfillment: $f) { fulfillment { id status } userErrors { field message } }
      }`,
      {
        f: {
          lineItemsByFulfillmentOrder: plan,
          notifyCustomer: request.notifyCustomer,
          ...(request.tracking ? { trackingInfo: request.tracking } : {}),
        },
      },
    );
    const errs = r.fulfillmentCreate.userErrors ?? [];
    if (errs.length) throw new ShopifyError(errs.map((e: any) => e.message).join('; '), 422);
    return { externalId: r.fulfillmentCreate.fulfillment?.id ?? null };
  }

  async pullOrders(since: string, page: string | null) {
    const run = (pii: boolean) =>
      this.gql(
        `query($q: String!, $after: String) {
          orders(first: 50, after: $after, sortKey: UPDATED_AT, query: $q) {
            pageInfo { hasNextPage endCursor }
            nodes { ${ORDER_FIELDS(pii)} }
          }
        }`,
        { q: `updated_at:>=${q(since)}`, after: page },
      );
    const d = await this.orderQuery(run);
    return {
      orders: d.orders.nodes.map(toChannelOrder),
      next: d.orders.pageInfo.hasNextPage ? d.orders.pageInfo.endCursor : null,
    };
  }

  async registerWebhooks(callbackUrl: string) {
    const out: string[] = [];
    for (const topic of ['ORDERS_CREATE', 'ORDERS_UPDATED', 'ORDERS_CANCELLED']) {
      const d = await this.gql(
        `mutation($topic: WebhookSubscriptionTopic!, $sub: WebhookSubscriptionInput!) {
          webhookSubscriptionCreate(topic: $topic, webhookSubscription: $sub) {
            webhookSubscription { id }
            userErrors { field message }
          }
        }`,
        { topic, sub: { uri: callbackUrl, format: 'JSON' } },
      );
      const errs = d.webhookSubscriptionCreate.userErrors ?? [];
      if (errs.length && !errs.some((e: any) => /taken|already/i.test(e.message))) {
        throw new ShopifyError(`${topic}: ${errs.map((e: any) => e.message).join('; ')}`);
      }
      out.push(`${topic} ${errs.length ? '(already registered)' : 'registered'}`);
    }
    return out;
  }

  verifyWebhook(req: WebhookRequest, secret: string) {
    return verifyShopifyWebhook(req, secret);
  }
}

/**
 * Spread requested order-line quantities over the order's open fulfillment orders
 * (Shopify ships per fulfillment order). Exported for tests.
 */
export function planShopifyFulfillment(
  fulfillmentOrders: Array<{ id: string; status: string; lineItems: { nodes: Array<{ id: string; remainingQuantity: number; lineItem: { id: string } }> } }>,
  lines: FulfillmentRequest['lines'],
) {
  const open = fulfillmentOrders.filter((fo) => ['OPEN', 'IN_PROGRESS'].includes(fo.status));
  const plan = new Map<string, Array<{ id: string; quantity: number }>>();
  for (const want of lines) {
    let left = want.quantity;
    for (const fo of open) {
      for (const li of fo.lineItems.nodes) {
        if (left <= 0) break;
        if (li.lineItem.id !== want.lineExternalId || li.remainingQuantity <= 0) continue;
        const take = Math.min(left, li.remainingQuantity);
        li.remainingQuantity -= take;
        left -= take;
        plan.set(fo.id, [...(plan.get(fo.id) ?? []), { id: li.id, quantity: take }]);
      }
    }
    if (left > 0) throw new ShopifyError(`Shopify has nothing left to fulfill for line ${want.lineExternalId}`, 422);
  }
  return [...plan].map(([fulfillmentOrderId, fulfillmentOrderLineItems]) => ({ fulfillmentOrderId, fulfillmentOrderLineItems }));
}

export function verifyShopifyWebhook(req: WebhookRequest, secret: string): string | null {
  const header = req.headers['x-shopify-hmac-sha256'];
  const topic = req.headers['x-shopify-topic'];
  if (typeof header !== 'string' || typeof topic !== 'string' || !secret) return null;
  const expected = createHmac('sha256', secret).update(req.rawBody).digest();
  const given = Buffer.from(header, 'base64');
  return given.length === expected.length && timingSafeEqual(given, expected) ? topic : null;
}

function sleep(ms: number) {
  return new Promise((r) => setTimeout(r, ms));
}
