/**
 * Platform-neutral collection shapes exchanged between the collection sync
 * and adapters (v2.0). The core model is deliberately not a copy of any one
 * platform's: rules are our own {field, operator, value} triples, and each
 * adapter translates them (or says it cannot).
 */
import type { Rule, MatchMode, RuleField } from '../collections/rules.js';

export const SORT_MODES = ['manual', 'alpha_asc', 'alpha_desc', 'price_asc', 'price_desc', 'created_desc'] as const;
export type SortMode = (typeof SORT_MODES)[number];

/** What the channel should show for a collection. */
export interface ChannelCollection {
  title: string;
  descriptionHtml: string;
  sortMode: SortMode;
  /**
   * Rules pushed for the platform to evaluate; null = the member list is
   * managed by us (materialized). On update, undefined = leave the remote
   * membership source as it is.
   */
  rules?: { matchMode: MatchMode; rules: Rule[] } | null;
  /** Undefined = leave the remote image alone; null = remove it. */
  image?: { url: string; alt: string | null } | null;
}

export interface RemoteCollection {
  externalId: string;
  title: string;
  descriptionHtml: string;
  handle: string | null;
  /**
   * Remote sort order in our vocabulary; a value we cannot represent (e.g.
   * Shopify BEST_SELLING) comes back as "unsupported:<VALUE>".
   */
  sortMode: string;
  /** Remote image id (fingerprint for drift), or null. */
  imageId: string | null;
  imageUrl: string | null;
  /** True when membership is computed by the platform from conditions. */
  ruleBased: boolean;
  /**
   * The remote conditions translated to our rules, or null when there are
   * none. untranslatable lists conditions with no library equivalent.
   */
  rules: { matchMode: MatchMode; rules: Rule[] } | null;
  untranslatable: string[];
  productsCount: number | null;
}

/** Static capabilities an adapter declares for collections. */
export interface CollectionCapabilities {
  /** Rule fields (and, per field, the operators) the platform can evaluate itself; anything else forces materialization. */
  ruleFields: Partial<Record<RuleField, readonly string[]>>;
  /** Fields that are only equivalent when the store has a single stock location. */
  singleLocationRuleFields: RuleField[];
  /** Whether rule prices are compared in the store currency (so it must equal the library currency). */
  pricesInStoreCurrency: boolean;
  /** Can the member order of a manual collection be set? */
  memberOrder: boolean;
  /** Does the platform keep a collection sort order? (No: sort mode is neither sent nor compared.) */
  sortOrder: boolean;
  /** html: description sent as is; text: tags stripped (WooCommerce term descriptions). */
  descriptionFormat: 'html' | 'text';
}

export interface CollectionClient {
  readonly capabilities: CollectionCapabilities;
  listCollections(cursor: string | null): Promise<{ collections: RemoteCollection[]; next: string | null }>;
  /** A collection by platform id; null when it no longer exists. */
  fetchCollection(externalId: string): Promise<RemoteCollection | null>;
  /** Platform product ids currently in the collection, in collection order. */
  listMembers(externalId: string): Promise<string[]>;
  createCollection(c: ChannelCollection, productExternalIds: string[]): Promise<{ externalId: string }>;
  /** Update fields; when `rules` differs in kind, the adapter switches the membership source. */
  updateCollection(externalId: string, c: ChannelCollection): Promise<void>;
  addMembers(externalId: string, productExternalIds: string[]): Promise<void>;
  removeMembers(externalId: string, productExternalIds: string[]): Promise<void>;
  /** Put the given products first, in this order (manual sort only). */
  reorderMembers?(externalId: string, productExternalIds: string[]): Promise<void>;
  deleteCollection(externalId: string): Promise<void>;
}
