import { sql, type Expression, type ExpressionBuilder, type SqlBool } from 'kysely';
import type { DB } from '../db/schema.js';
import { formatMoney, parseMoney } from '../pricing/money.js';
import { DEFAULT_PRICE_LIST } from '../pricing/prices.service.js';

/**
 * Collection rules: a flat list combined with all/any (the semantic ceiling
 * of a Shopify rule source; no nesting). Evaluated in SQL so preview, sync
 * and counts always see the same, current result - there is no stored
 * member table for rule collections.
 *
 * Only data the library actually holds is offered. Tags and product type are
 * not library fields yet (product type lives in a Shopify-only extension), so
 * they are not rule fields in v2.0.
 */
export const TEXT_OPERATORS = ['contains', 'not_contains', 'equals', 'not_equals', 'starts_with', 'ends_with'] as const;
export const NUMBER_OPERATORS = ['equals', 'not_equals', 'greater_than', 'less_than'] as const;
export const CATEGORY_OPERATORS = ['equals', 'not_equals', 'within', 'not_within'] as const;

export const RULE_FIELDS = {
  title: { operators: TEXT_OPERATORS, kind: 'text' },
  brand: { operators: TEXT_OPERATORS, kind: 'text' },
  category: { operators: CATEGORY_OPERATORS, kind: 'category' },
  price: { operators: NUMBER_OPERATORS, kind: 'money' },
  compare_at_price: { operators: NUMBER_OPERATORS, kind: 'money' },
  inventory_available: { operators: NUMBER_OPERATORS, kind: 'integer' },
  on_sale: { operators: ['equals'] as const, kind: 'boolean' },
} as const;

export type RuleField = keyof typeof RULE_FIELDS;
export const RULE_FIELD_NAMES = Object.keys(RULE_FIELDS) as RuleField[];
export const ALL_OPERATORS = [...new Set(Object.values(RULE_FIELDS).flatMap((f) => [...f.operators]))];
export const MATCH_MODES = ['all', 'any'] as const;
export type MatchMode = (typeof MATCH_MODES)[number];
/** Shopify allows 60 conditions per collection; staying within it keeps rules pushable. */
export const MAX_RULES = 60;

export interface Rule {
  field: string;
  operator: string;
  value: string;
}

/** Validate and normalise one rule; returns an error message or the rule with a canonical value. */
export function normaliseRule(r: Rule): Rule | string {
  const spec = RULE_FIELDS[r.field as RuleField];
  if (!spec) return `Unknown rule field "${r.field}" (allowed: ${RULE_FIELD_NAMES.join(', ')})`;
  if (!(spec.operators as readonly string[]).includes(r.operator)) {
    return `Operator "${r.operator}" is not allowed for ${r.field} (allowed: ${spec.operators.join(', ')})`;
  }
  const raw = String(r.value ?? '').trim();
  switch (spec.kind) {
    case 'text':
      if (!raw) return `${r.field}: value is required`;
      if (raw.length > 255) return `${r.field}: value is longer than 255 characters`;
      return { ...r, value: raw };
    case 'category':
      if (!raw) return 'category: choose a category';
      return { ...r, value: raw };
    case 'money': {
      const m = parseMoney(raw);
      if (m === null) return `${r.field}: "${raw}" is not an amount`;
      return { ...r, value: formatMoney(m)!.replace(/^0+(?=\d)/, '') };
    }
    case 'integer':
      if (!/^-?\d{1,9}$/.test(raw)) return `${r.field}: "${raw}" is not a whole number`;
      return { ...r, value: String(Number(raw)) };
    case 'boolean':
      if (raw !== 'true' && raw !== 'false') return `${r.field}: value must be true or false`;
      return { ...r, value: raw };
  }
}

const likeEscape = (s: string) => s.replace(/[\\%_]/g, (c) => `\\${c}`);

type EB = ExpressionBuilder<DB, 'products'>;

function textCondition(column: Expression<string | null>, operator: string, value: string): Expression<SqlBool> {
  const col = sql`COALESCE(${column}, '')`;
  const v = likeEscape(value);
  switch (operator) {
    case 'contains':
      return sql<SqlBool>`${col} LIKE ${`%${v}%`}`;
    case 'not_contains':
      return sql<SqlBool>`${col} NOT LIKE ${`%${v}%`}`;
    case 'starts_with':
      return sql<SqlBool>`${col} LIKE ${`${v}%`}`;
    case 'ends_with':
      return sql<SqlBool>`${col} LIKE ${`%${v}`}`;
    case 'equals':
      return sql<SqlBool>`${col} = ${value}`;
    default:
      return sql<SqlBool>`${col} <> ${value}`;
  }
}

const COMPARATORS: Record<string, string> = { equals: '=', not_equals: '<>', greater_than: '>', less_than: '<' };

/**
 * One rule as a predicate on `products`. Semantics:
 * - text fields compare case-insensitively (the column collation), like Shopify;
 * - price / compare_at_price: any active variant's price in `currency` matches;
 * - inventory_available: the sum of `available` over every variant and location;
 * - on_sale: some active variant has a compare-at price above its price.
 */
export function ruleCondition(eb: EB, r: Rule, currency: string): Expression<SqlBool> {
  switch (r.field as RuleField) {
    case 'title':
      return textCondition(eb.ref('products.name'), r.operator, r.value);
    case 'brand':
      return textCondition(eb.ref('products.brand'), r.operator, r.value);
    case 'category': {
      if (r.operator === 'equals') return sql<SqlBool>`products.category_id <=> ${r.value}`;
      if (r.operator === 'not_equals') return sql<SqlBool>`NOT (products.category_id <=> ${r.value})`;
      const within = sql<SqlBool>`EXISTS (SELECT 1 FROM categories c WHERE c.id = products.category_id AND c.path LIKE ${`%/${likeEscape(r.value)}/%`})`;
      return r.operator === 'within' ? within : sql<SqlBool>`NOT ${within}`;
    }
    case 'price':
    case 'compare_at_price': {
      const column = r.field === 'price' ? sql.ref('pr.amount') : sql.ref('pr.compare_at_amount');
      const op = sql.raw(COMPARATORS[r.operator]!);
      return sql<SqlBool>`EXISTS (SELECT 1 FROM variants v JOIN prices pr ON pr.variant_id = v.id
        WHERE v.product_id = products.id AND v.status = 'active' AND pr.price_list = ${DEFAULT_PRICE_LIST}
        AND pr.currency = ${currency} AND ${column} IS NOT NULL AND ${column} ${op} CAST(${r.value} AS DECIMAL(20,6)))`;
    }
    case 'inventory_available': {
      const op = sql.raw(COMPARATORS[r.operator]!);
      return sql<SqlBool>`(SELECT COALESCE(SUM(il.available), 0) FROM variants v
        JOIN inventory_items ii ON ii.variant_id = v.id
        JOIN inventory_levels il ON il.inventory_item_id = ii.id
        WHERE v.product_id = products.id AND v.status = 'active') ${op} ${Number(r.value)}`;
    }
    case 'on_sale': {
      const onSale = sql<SqlBool>`EXISTS (SELECT 1 FROM variants v JOIN prices pr ON pr.variant_id = v.id
        WHERE v.product_id = products.id AND v.status = 'active' AND pr.price_list = ${DEFAULT_PRICE_LIST}
        AND pr.currency = ${currency} AND pr.compare_at_amount > pr.amount)`;
      return r.value === 'true' ? onSale : sql<SqlBool>`NOT ${onSale}`;
    }
    default:
      return sql<SqlBool>`FALSE`;
  }
}

/** The whole rule set as one predicate; an empty set matches nothing. */
export function ruleSetCondition(eb: EB, rules: Rule[], matchMode: MatchMode, currency: string): Expression<SqlBool> {
  if (!rules.length) return sql<SqlBool>`FALSE`;
  const parts = rules.map((r) => ruleCondition(eb, r, currency));
  return matchMode === 'any' ? eb.or(parts) : eb.and(parts);
}
