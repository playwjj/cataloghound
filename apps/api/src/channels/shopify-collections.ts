import type { MatchMode, Rule } from '../collections/rules.js';
import type { ChannelCollection, CollectionCapabilities, CollectionClient, RemoteCollection } from './collections-model.js';

/**
 * Shopify collections on API 2026-10 ("flexible collections"). Membership
 * lives in sources; we manage exactly one conditions source per collection:
 * - materialized (our member list): the source holds product selections only;
 * - rules: the source holds conditions only, combined with ALL / ANY.
 * Shapes verified against a real store (2026-12-09): create with selections
 * and selection add/remove are synchronous; reorder runs as a job; switching
 * the same source from selections to conditions works in place.
 *
 * Not expressible here, so materialized by the core: library categories
 * (Shopify's productCategory is Shopify's own taxonomy), "on sale" (no
 * price-reduced condition in 2026-10), and stock "not equals".
 */
const TEXT = ['contains', 'not_contains', 'equals', 'not_equals', 'starts_with', 'ends_with'] as const;
export const SHOPIFY_COLLECTION_CAPS: CollectionCapabilities = {
  ruleFields: {
    title: TEXT,
    brand: TEXT,
    price: ['equals', 'not_equals', 'greater_than', 'less_than'],
    compare_at_price: ['equals', 'not_equals', 'greater_than', 'less_than'],
    inventory_available: ['equals', 'greater_than', 'less_than'],
  },
  // Shopify compares each variant's stock; the library sums every variant and location.
  singleLocationRuleFields: ['inventory_available'],
  pricesInStoreCurrency: true,
  memberOrder: true,
  sortOrder: true,
  descriptionFormat: 'html',
};

const SOURCE_TITLE = 'CatalogHound';

const RELATION: Record<string, string> = {
  contains: 'CONTAINS',
  not_contains: 'DOES_NOT_CONTAIN',
  equals: 'EQUALS',
  not_equals: 'NOT_EQUALS',
  starts_with: 'STARTS_WITH',
  ends_with: 'ENDS_WITH',
  greater_than: 'GREATER_THAN',
  less_than: 'LESS_THAN',
};
const OPERATOR = Object.fromEntries(Object.entries(RELATION).map(([k, v]) => [v, k]));

const SORT_TO_SHOPIFY: Record<string, string> = {
  manual: 'MANUAL',
  alpha_asc: 'ALPHA_ASC',
  alpha_desc: 'ALPHA_DESC',
  price_asc: 'PRICE_ASC',
  price_desc: 'PRICE_DESC',
  created_desc: 'CREATED_DESC',
};
const SORT_FROM_SHOPIFY = Object.fromEntries(Object.entries(SORT_TO_SHOPIFY).map(([k, v]) => [v, k]));

/** Our sort mode -> Shopify; "unsupported:X" (kept from the channel) goes back as X. */
export function shopifySortOrder(mode: string): string {
  if (mode.startsWith('unsupported:')) return mode.slice('unsupported:'.length);
  return SORT_TO_SHOPIFY[mode] ?? 'ALPHA_ASC';
}

export function sortModeFromShopify(order: string): string {
  return SORT_FROM_SHOPIFY[order] ?? `unsupported:${order}`;
}

/** One library rule as a Shopify inclusion condition (caller checked it is expressible). */
export function toShopifyCondition(r: Rule, currency: string): Record<string, unknown> {
  const relation = RELATION[r.operator];
  switch (r.field) {
    case 'title':
      return { productTitle: { relation, values: [r.value], matchType: 'ANY' } };
    case 'brand':
      return { productVendor: { relation, values: [r.value], matchType: 'ANY' } };
    case 'price':
      return { variantPrice: { relation, value: { amount: r.value, currencyCode: currency } } };
    case 'compare_at_price':
      return { variantCompareAtPrice: { relation, value: { amount: r.value, currencyCode: currency } } };
    case 'inventory_available':
      return { variantInventory: { relation, value: Number(r.value) } };
    default:
      throw new Error(`Rule field ${r.field} cannot be sent to Shopify`);
  }
}

/** A Shopify condition as a library rule, or a description of why it has none. */
export function fromShopifyCondition(c: any): Rule | string {
  const op = OPERATOR[c.relation];
  const single = (field: string, label: string) => {
    if (!op || !TEXT.includes(op as never)) return `${label} ${String(c.relation).toLowerCase()}`;
    if (!Array.isArray(c.values) || c.values.length !== 1) return `${label} matching ${c.values?.length ?? 0} values`;
    return { field, operator: op, value: String(c.values[0]) };
  };
  switch (c.__typename) {
    case 'CollectionSourceInclusionConditionProductTitle':
      return single('title', 'title');
    case 'CollectionSourceInclusionConditionProductVendor':
      return single('brand', 'vendor');
    case 'CollectionSourceInclusionConditionVariantPrice':
    case 'CollectionSourceInclusionConditionVariantCompareAtPrice': {
      const field = c.__typename.endsWith('VariantPrice') ? 'price' : 'compare_at_price';
      if (!op || !c.value) return `${field.replace(/_/g, ' ')} ${String(c.relation).toLowerCase().replace(/_/g, ' ')}`;
      return { field, operator: op, value: String(c.value.amount) };
    }
    case 'CollectionSourceInclusionConditionVariantInventory':
      if (!op) return `inventory ${String(c.relation).toLowerCase()}`;
      return { field: 'inventory_available', operator: op, value: String(c.value) };
    default:
      return String(c.__typename ?? 'unknown condition')
        .replace('CollectionSourceInclusionCondition', '')
        .replace(/([a-z])([A-Z])/g, '$1 $2')
        .toLowerCase();
  }
}

const CONDITION_FIELDS = `__typename id
  ... on CollectionSourceInclusionConditionProductTitle { relation values matchType }
  ... on CollectionSourceInclusionConditionProductVendor { relation values matchType }
  ... on CollectionSourceInclusionConditionVariantPrice { relation value { amount currencyCode } }
  ... on CollectionSourceInclusionConditionVariantCompareAtPrice { relation value { amount currencyCode } }
  ... on CollectionSourceInclusionConditionVariantInventory { relation value }`;

const COLLECTION_FIELDS = `id title handle descriptionHtml sortOrder image { id url } productsCount { count }
  sources { __typename id ... on CollectionConditionsSource { targetType
    exclusion { conditions { __typename } selections(first: 1) { nodes { product { id } } } }
    inclusion { matchType conditions { ${CONDITION_FIELDS} } selections(first: 1) { nodes { product { id } } } } } }`;

/** Raw Shopify collection -> neutral shape. */
export function toRemoteCollection(c: any): RemoteCollection {
  const untranslatable: string[] = [];
  const sources: any[] = c.sources ?? [];
  const conditionSources = sources.filter((s) => s.__typename === 'CollectionConditionsSource');
  if (sources.length > 1) untranslatable.push(`${sources.length} membership sources`);
  if (sources.some((s) => s.__typename !== 'CollectionConditionsSource')) untranslatable.push('sub-collections');
  const src = conditionSources[0];
  const conditions: any[] = src?.inclusion?.conditions ?? [];
  const hasSelections = (src?.inclusion?.selections?.nodes ?? []).length > 0;
  if (src?.targetType && src.targetType !== 'PRODUCTS') untranslatable.push('variant-level membership');
  if (src?.exclusion && ((src.exclusion.conditions ?? []).length || (src.exclusion.selections?.nodes ?? []).length)) {
    untranslatable.push('exclusions');
  }
  if (conditions.length && hasSelections) untranslatable.push('hand-picked products combined with conditions');
  const rules: Rule[] = [];
  for (const cond of conditions) {
    const r = fromShopifyCondition(cond);
    if (typeof r === 'string') untranslatable.push(r);
    else rules.push(r);
  }
  const ruleBased = conditions.length > 0 || untranslatable.length > 0;
  return {
    externalId: c.id,
    title: c.title,
    descriptionHtml: c.descriptionHtml ?? '',
    handle: c.handle ?? null,
    sortMode: sortModeFromShopify(c.sortOrder),
    imageId: c.image?.id ?? null,
    imageUrl: c.image?.url ?? null,
    ruleBased,
    rules: conditions.length ? { matchMode: (src?.inclusion?.matchType === 'ANY' ? 'any' : 'all') as MatchMode, rules } : null,
    untranslatable,
    productsCount: c.productsCount?.count ?? null,
  };
}

function checkErrors(op: string, payload: { userErrors?: Array<{ field?: string[] | null; message: string }> } | null | undefined) {
  const errs = payload?.userErrors ?? [];
  if (errs.length) throw new Error(`${op}: ${errs.map((e) => (e.field ? `${e.field.join('.')}: ` : '') + e.message).join('; ')}`);
}

type Gql = <T = any>(query: string, variables?: Record<string, unknown>) => Promise<T>;

export class ShopifyCollections implements CollectionClient {
  readonly capabilities = SHOPIFY_COLLECTION_CAPS;
  private currency: string | null = null;

  constructor(private readonly gql: Gql) {}

  private async shopCurrency() {
    if (!this.currency) this.currency = (await this.gql(`{ shop { currencyCode } }`)).shop.currencyCode as string;
    return this.currency;
  }

  async listCollections(cursor: string | null) {
    const d = await this.gql(
      `query($after: String) { collections(first: 50, after: $after) { pageInfo { hasNextPage endCursor } nodes { ${COLLECTION_FIELDS} } } }`,
      { after: cursor },
    );
    return {
      collections: d.collections.nodes.map(toRemoteCollection),
      next: d.collections.pageInfo.hasNextPage ? d.collections.pageInfo.endCursor : null,
    };
  }

  async fetchCollection(externalId: string) {
    const d = await this.gql(`query($id: ID!) { collection(id: $id) { ${COLLECTION_FIELDS} } }`, { id: externalId });
    return d.collection ? toRemoteCollection(d.collection) : null;
  }

  async listMembers(externalId: string) {
    const out: string[] = [];
    let after: string | null = null;
    do {
      const d: any = await this.gql(
        `query($id: ID!, $after: String) { collection(id: $id) { products(first: 250, after: $after) { pageInfo { hasNextPage endCursor } nodes { id } } } }`,
        { id: externalId, after },
      );
      if (!d.collection) break;
      out.push(...d.collection.products.nodes.map((n: { id: string }) => n.id));
      after = d.collection.products.pageInfo.hasNextPage ? d.collection.products.pageInfo.endCursor : null;
    } while (after);
    return out;
  }

  private async inclusionFor(c: ChannelCollection) {
    if (!c.rules) return null;
    const currency = await this.shopCurrency();
    return { matchType: c.rules.matchMode === 'any' ? 'ANY' : 'ALL', conditions: c.rules.rules.map((r) => toShopifyCondition(r, currency)) };
  }

  private image(c: ChannelCollection) {
    if (c.image === undefined) return {};
    return { image: c.image ? { src: c.image.url, altText: c.image.alt ?? '' } : null };
  }

  async createCollection(c: ChannelCollection, productExternalIds: string[]) {
    const first = productExternalIds.slice(0, 250);
    const inclusion = (await this.inclusionFor(c)) ?? (first.length ? { selections: first.map((productId) => ({ productId })) } : null);
    const d = await this.gql(
      `mutation($c: CollectionCreateInput) { collectionCreate(collection: $c) { collection { id } userErrors { field message } } }`,
      {
        c: {
          title: c.title,
          descriptionHtml: c.descriptionHtml,
          sortOrder: shopifySortOrder(c.sortMode),
          ...this.image(c),
          // Shopify refuses an empty source: an empty manual collection has none.
          ...(inclusion && { sources: [{ source: { title: SOURCE_TITLE, inclusion } }] }),
        },
      },
    );
    checkErrors('collectionCreate', d.collectionCreate);
    const externalId = d.collectionCreate.collection.id as string;
    if (!c.rules) {
      for (let i = 250; i < productExternalIds.length; i += 250) await this.addMembers(externalId, productExternalIds.slice(i, i + 250));
    }
    return { externalId };
  }

  /** The one conditions source we manage (created when the collection has none). */
  private async source(externalId: string) {
    const d = await this.gql(
      `query($id: ID!) { collection(id: $id) { sources { __typename id ... on CollectionConditionsSource { inclusion { conditions { id } } } } } }`,
      { id: externalId },
    );
    if (!d.collection) throw new Error(`Collection ${externalId} not found`);
    const sources: any[] = d.collection.sources;
    if (sources.length > 1 || sources.some((s) => s.__typename !== 'CollectionConditionsSource')) {
      throw new Error('The Shopify collection has several membership sources; simplify it in Shopify admin to one before syncing');
    }
    return sources[0] ? { id: sources[0].id as string, conditionIds: (sources[0].inclusion?.conditions ?? []).map((x: any) => x.id as string) } : null;
  }

  private async selectionIds(externalId: string) {
    const out: string[] = [];
    let after: string | null = null;
    do {
      const d: any = await this.gql(
        `query($id: ID!, $after: String) { collection(id: $id) { sources { ... on CollectionConditionsSource {
          inclusion { selections(first: 250, after: $after) { pageInfo { hasNextPage endCursor } nodes { product { id } } } } } } } }`,
        { id: externalId, after },
      );
      const sel = d.collection?.sources?.[0]?.inclusion?.selections;
      if (!sel) break;
      out.push(...sel.nodes.map((n: any) => n.product.id));
      after = sel.pageInfo.hasNextPage ? sel.pageInfo.endCursor : null;
    } while (after);
    return out;
  }

  private async update(externalId: string, input: Record<string, unknown>) {
    const d = await this.gql(
      `mutation($c: CollectionUpdateInput) { collectionUpdate(collection: $c) { job { id } userErrors { field message } } }`,
      { c: { id: externalId, ...input } },
    );
    checkErrors('collectionUpdate', d.collectionUpdate);
  }

  async updateCollection(externalId: string, c: ChannelCollection) {
    const fields = { title: c.title, descriptionHtml: c.descriptionHtml, sortOrder: shopifySortOrder(c.sortMode), ...this.image(c) };
    if (c.rules === undefined) {
      await this.update(externalId, fields);
      return;
    }
    const src = await this.source(externalId);
    const inclusion = await this.inclusionFor(c);
    if (!src) {
      await this.update(externalId, { ...fields, ...(inclusion && { sourcesToCreate: [{ source: { title: SOURCE_TITLE, inclusion } }] }) });
      return;
    }
    if (inclusion) {
      // Rules replace whatever the source held: conditions are rewritten, hand-picked products dropped.
      const selections = await this.selectionIds(externalId);
      const update: Record<string, unknown> = {
        matchType: inclusion.matchType,
        conditionsToCreate: inclusion.conditions,
        ...(src.conditionIds.length && { conditionsToDelete: src.conditionIds }),
      };
      await this.update(externalId, {
        ...fields,
        sourcesToUpdate: [{ condition: { id: src.id, inclusion: update } }],
      });
      for (let i = 0; i < selections.length; i += 250) {
        await this.update(externalId, {
          sourcesToUpdate: [{ condition: { id: src.id, inclusion: { selectionsToRemove: selections.slice(i, i + 250).map((productId) => ({ productId })) } } }],
        });
      }
    } else {
      // Members listed by us: a source cannot be emptied, so a conditions source is
      // deleted; the member diff that follows recreates one with the selections.
      await this.update(externalId, { ...fields, ...(src.conditionIds.length && { sourcesToDelete: [src.id] }) });
    }
  }

  private async changeSelections(externalId: string, key: 'selectionsToAdd' | 'selectionsToRemove', ids: string[]) {
    if (!ids.length) return;
    let src = await this.source(externalId);
    let rest = ids;
    if (!src) {
      if (key === 'selectionsToRemove') return;
      await this.update(externalId, {
        sourcesToCreate: [{ source: { title: SOURCE_TITLE, inclusion: { selections: ids.slice(0, 250).map((productId) => ({ productId })) } } }],
      });
      rest = ids.slice(250);
      if (!rest.length) return;
      src = await this.source(externalId);
    }
    if (key === 'selectionsToRemove') {
      // Removing every remaining selection would leave an empty source, which Shopify refuses.
      const current = await this.selectionIds(externalId);
      const gone = new Set(ids);
      if (!src!.conditionIds.length && current.every((p) => gone.has(p))) {
        await this.update(externalId, { sourcesToDelete: [src!.id] });
        return;
      }
    }
    const list = rest;
    for (let i = 0; i < list.length; i += 250) {
      await this.update(externalId, {
        sourcesToUpdate: [{ condition: { id: src!.id, inclusion: { [key]: list.slice(i, i + 250).map((productId) => ({ productId })) } } }],
      });
    }
  }

  addMembers(externalId: string, ids: string[]) {
    return this.changeSelections(externalId, 'selectionsToAdd', ids);
  }

  removeMembers(externalId: string, ids: string[]) {
    return this.changeSelections(externalId, 'selectionsToRemove', ids);
  }

  /** Runs as a Shopify job; the next sync verifies the order. */
  async reorderMembers(externalId: string, ids: string[]) {
    for (let i = 0; i < ids.length; i += 250) {
      const moves = ids.slice(i, i + 250).map((id, j) => ({ id, newPosition: String(i + j) }));
      const d = await this.gql(
        `mutation($id: ID!, $m: [MoveInput!]!) { collectionReorderProducts(id: $id, moves: $m) { job { id } userErrors { field message } } }`,
        { id: externalId, m: moves },
      );
      checkErrors('collectionReorderProducts', d.collectionReorderProducts);
    }
  }

  async deleteCollection(externalId: string) {
    const d = await this.gql(
      `mutation($i: CollectionDeleteInput!) { collectionDelete(input: $i) { deletedCollectionId userErrors { field message } } }`,
      { i: { id: externalId } },
    );
    checkErrors('collectionDelete', d.collectionDelete);
  }
}

