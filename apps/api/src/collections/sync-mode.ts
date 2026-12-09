import type { CollectionCapabilities } from '../channels/collections-model.js';
import type { Rule, RuleField } from './rules.js';

/**
 * Sync mode of one collection on one connection (design §3.1): derived, never
 * set by hand. First the mapping inputs (enrolled? anything to materialize?),
 * then whether the rules can be expressed on the platform (whole collection:
 * one rule the platform cannot evaluate materializes everything).
 */
export const SYNC_MODES = ['rules', 'materialized', 'none'] as const;
export type SyncMode = (typeof SYNC_MODES)[number];

export interface ModeInput {
  enrolled: boolean;
  archived: boolean;
  membershipMode: 'manual' | 'rule';
  rules: Rule[];
  /** Null when the platform has no collection support. */
  capabilities: CollectionCapabilities | null;
  /** Library default currency vs the connection's store currency. */
  libraryCurrency: string;
  storeCurrency: string | null;
  /** Channel locations mapped in the connection settings. */
  channelLocations: number;
  /** Members (manual list or current rule result) that are active products. */
  memberCount: number;
  /** Of those, how many have a product mapping on this connection. */
  mappedCount: number;
}

export interface ModeResult {
  mode: SyncMode;
  reason: string | null;
}

const FIELD_LABEL: Record<RuleField, string> = {
  title: 'title',
  brand: 'brand',
  category: 'library category',
  price: 'price',
  compare_at_price: 'compare-at price',
  inventory_available: 'available stock',
  on_sale: 'on sale',
};

/** Why the rules cannot be pushed as rules, or null when they can. */
export function unexpressible(input: Pick<ModeInput, 'rules' | 'capabilities' | 'libraryCurrency' | 'storeCurrency' | 'channelLocations'>): string | null {
  const caps = input.capabilities;
  if (!caps) return 'the platform has no rule-based collections';
  for (const r of input.rules) {
    const f = r.field as RuleField;
    const ops = caps.ruleFields[f];
    if (!ops) return `the platform cannot evaluate ${FIELD_LABEL[f] ?? f} rules`;
    if (!ops.includes(r.operator)) return `the platform cannot evaluate "${r.operator.replace(/_/g, ' ')}" on ${FIELD_LABEL[f] ?? f}`;
    if (caps.singleLocationRuleFields.includes(f) && input.channelLocations > 1) {
      return `${FIELD_LABEL[f]} rules count stock differently when the store has several locations`;
    }
    if ((f === 'price' || f === 'compare_at_price' || f === 'on_sale') && caps.pricesInStoreCurrency) {
      if (input.storeCurrency !== input.libraryCurrency) {
        return `price rules use ${input.libraryCurrency} but the store currency is ${input.storeCurrency ?? 'not set'}`;
      }
    }
  }
  return null;
}

export function deriveSyncMode(i: ModeInput): ModeResult {
  if (!i.enrolled) return { mode: 'none', reason: 'Not synced to this channel' };
  if (!i.capabilities) return { mode: 'none', reason: 'This channel does not support collections yet' };
  if (i.archived) return { mode: 'none', reason: 'Archived in the library; the channel collection still exists' };
  if (i.membershipMode === 'rule') {
    const why = unexpressible(i);
    if (!why) return { mode: 'rules', reason: null };
    if (i.memberCount > 0 && i.mappedCount === 0) {
      return { mode: 'none', reason: `None of the matching products is on this channel (${why}, so members must be listed)` };
    }
    return { mode: 'materialized', reason: `Members listed by the library: ${why}` };
  }
  if (i.memberCount > 0 && i.mappedCount === 0) return { mode: 'none', reason: 'None of the member products is on this channel' };
  return { mode: 'materialized', reason: null };
}
