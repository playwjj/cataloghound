import type { ChannelCollection, CollectionCapabilities, CollectionClient, RemoteCollection } from './collections-model.js';

/**
 * WooCommerce collections (v2.3, design §5): Woo has no collection object, so
 * collections live in the product category taxonomy under one reserved root
 * category, "CatalogHound Collections" (slug ch-collections). Each library
 * collection is a direct child of that root; a product is a member when it
 * carries the child category. Product categories outside the root are the
 * merchant's own categories and are never touched here; the category import
 * skips the root's subtree (see WooClient.categoryPath), so the two never mix.
 *
 * Woo cannot evaluate rules, keeps no product order inside a category and
 * stores term descriptions as text: collections are always sent as member
 * lists, sort order is not synced, and descriptions go out as plain text.
 */
export const COLLECTIONS_ROOT_SLUG = 'ch-collections';
export const COLLECTIONS_ROOT_NAME = 'CatalogHound Collections';

export const WOO_COLLECTION_CAPS: CollectionCapabilities = {
  ruleFields: {},
  singleLocationRuleFields: [],
  pricesInStoreCurrency: true,
  memberOrder: false,
  sortOrder: false,
  descriptionFormat: 'text',
};

type Call = <T = any>(method: string, path: string, body?: unknown) => Promise<T>;

export class WooCollections implements CollectionClient {
  readonly capabilities = WOO_COLLECTION_CAPS;
  private rootId: number | null = null;

  /**
   * @param store per-connection state: the root's id is remembered there, so
   * a root whose slug a merchant changed is still found (by id) and never duplicated.
   */
  constructor(
    private readonly call: Call,
    private readonly store?: { get(key: string): Promise<string | null>; set(key: string, value: string): Promise<void> },
  ) {}

  /** The reserved root: the remembered id, else found by slug, else created (and remembered). */
  async root(): Promise<number> {
    if (this.rootId) return this.rootId;
    const known = Number((await this.store?.get('wooCollectionsRootId')) ?? 0) || null;
    if (known) {
      const t = await this.call('GET', `products/categories/${known}`).catch(() => null);
      if (t?.id && Number(t.parent) === 0) return (this.rootId = Number(t.id));
    }
    const found = await this.call<any[]>('GET', `products/categories?slug=${COLLECTIONS_ROOT_SLUG}&per_page=10`);
    let id = found?.find((t) => t.slug === COLLECTIONS_ROOT_SLUG)?.id as number | undefined;
    if (!id) {
      const created = await this.call('POST', 'products/categories', {
        name: COLLECTIONS_ROOT_NAME,
        slug: COLLECTIONS_ROOT_SLUG,
        parent: 0,
        description: 'Managed by CatalogHound: each sub-category is a collection. Edit collections in CatalogHound, not here.',
      });
      id = created.id as number;
    }
    this.rootId = Number(id);
    if (this.rootId !== known) await this.store?.set('wooCollectionsRootId', String(this.rootId));
    return this.rootId;
  }

  private toRemote(t: any): RemoteCollection {
    return {
      externalId: String(t.id),
      title: decodeEntities(String(t.name ?? '')),
      descriptionHtml: String(t.description ?? '').trim(),
      handle: t.slug ?? null,
      sortMode: 'alpha_asc',
      imageId: t.image?.id ? String(t.image.id) : null,
      imageUrl: t.image?.src ?? null,
      ruleBased: false,
      rules: null,
      untranslatable: [],
      productsCount: typeof t.count === 'number' ? t.count : null,
    };
  }

  async listCollections(cursor: string | null) {
    const root = await this.root();
    const page = Number(cursor ?? 1);
    const rows = await this.call<any[]>('GET', `products/categories?parent=${root}&per_page=100&page=${page}&orderby=id`);
    return { collections: rows.map((t) => this.toRemote(t)), next: rows.length === 100 ? String(page + 1) : null };
  }

  /**
   * A collection term, or null when it was deleted. A term found outside the
   * root is moved back under it, keeping its id, slug and products: deleting
   * the root in WordPress moves its sub-categories to the top level, and
   * moving one out by hand is a change in WordPress, which the library
   * overwrites like any other. Creating a new term instead would leave the
   * old one as an orphan category with the products still in it.
   */
  async fetchCollection(externalId: string) {
    const root = await this.root();
    let t = await this.call('GET', `products/categories/${encodeURIComponent(externalId)}`).catch((e: { status?: number }) => {
      if (e.status === 404) return null;
      throw e;
    });
    if (!t?.id) return null;
    if (Number(t.parent) !== root) t = await this.call('PUT', `products/categories/${encodeURIComponent(externalId)}`, { parent: root });
    return this.toRemote(t);
  }

  async listMembers(externalId: string) {
    const out: string[] = [];
    for (let page = 1; ; page++) {
      const rows = await this.call<any[]>(
        'GET',
        `products?category=${encodeURIComponent(externalId)}&status=any&per_page=100&page=${page}&orderby=id&order=asc&_fields=id`,
      );
      out.push(...rows.map((p) => String(p.id)));
      if (rows.length < 100) return out;
    }
  }

  private termBody(c: ChannelCollection) {
    return {
      name: c.title,
      description: c.descriptionHtml,
      ...(c.image !== undefined && { image: c.image ? { src: c.image.url, alt: c.image.alt ?? '' } : null }),
    };
  }

  async createCollection(c: ChannelCollection, productExternalIds: string[]) {
    const root = await this.root();
    const t = await this.call('POST', 'products/categories', { ...this.termBody(c), parent: root });
    const externalId = String(t.id);
    if (productExternalIds.length) await this.addMembers(externalId, productExternalIds);
    return { externalId };
  }

  async updateCollection(externalId: string, c: ChannelCollection) {
    await this.call('PUT', `products/categories/${encodeURIComponent(externalId)}`, this.termBody(c));
  }

  /**
   * A product's category list is replaced as a whole on update, so each
   * product is read first and written back with the collection term added
   * or removed - its other categories stay exactly as they were.
   */
  private async changeMembership(externalId: string, productIds: string[], add: boolean) {
    const term = Number(externalId);
    for (let i = 0; i < productIds.length; i += 100) {
      const chunk = productIds.slice(i, i + 100);
      const products = await this.call<any[]>('GET', `products?include=${chunk.join(',')}&status=any&per_page=100&_fields=id,categories`);
      const update = products
        .map((p) => {
          const current: number[] = (p.categories ?? []).map((c: { id: number }) => Number(c.id));
          const has = current.includes(term);
          if (add === has) return null;
          const next = add ? [...current, term] : current.filter((id) => id !== term);
          return { id: p.id, categories: next.map((id) => ({ id })) };
        })
        .filter(Boolean);
      if (!update.length) continue;
      const r = await this.call('POST', 'products/batch', { update });
      const failed = (r.update ?? []).filter((x: any) => x.error);
      if (failed.length) throw new Error(`WooCommerce refused ${failed.length} product updates: ${failed[0].error.message}`);
    }
  }

  addMembers(externalId: string, productIds: string[]) {
    return this.changeMembership(externalId, productIds, true);
  }

  removeMembers(externalId: string, productIds: string[]) {
    return this.changeMembership(externalId, productIds, false);
  }

  /**
   * Delete the collection term, then read it back: some hosts and firewalls
   * answer a DELETE request with 200 without passing it to WordPress, which
   * left the sub-category in place while the job reported success. If the
   * term is still there, the delete is sent again as a POST with WordPress's
   * method override; if it still survives, the job fails instead of
   * reporting a deletion that did not happen.
   */
  async deleteCollection(externalId: string) {
    const path = `products/categories/${encodeURIComponent(externalId)}`;
    const gone = async () =>
      this.call('GET', path).then(
        () => false,
        (e: { status?: number }) => {
          if (e.status === 404) return true;
          throw e;
        },
      );
    await this.call('DELETE', `${path}?force=true`).catch((e: { status?: number }) => {
      if (e.status !== 404) throw e;
    });
    if (await gone()) return;
    await this.call('POST', `${path}?force=true&_method=DELETE`);
    if (await gone()) return;
    throw new Error(
      `WooCommerce still has category ${externalId} after deleting it twice (DELETE and POST with _method=DELETE); check that the host passes these requests to WordPress, or delete it in WordPress`,
    );
  }
}

function decodeEntities(s: string): string {
  return s.replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#0?39;/g, "'");
}
