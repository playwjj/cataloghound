import { api } from './api';
import { t } from './i18n';

export interface Rule {
  field: string;
  operator: string;
  value: string;
}

const TEXT_OPS = ['contains', 'not_contains', 'equals', 'not_equals', 'starts_with', 'ends_with'];
const NUM_OPS = ['equals', 'not_equals', 'greater_than', 'less_than'];

/** Rule fields offered by the API (v2.0): kind decides the value editor. */
export const RULE_FIELDS: Array<{ value: string; label: string; kind: 'text' | 'category' | 'money' | 'integer' | 'boolean'; ops: string[] }> = [
  { value: 'title', label: 'Product name', kind: 'text', ops: TEXT_OPS },
  { value: 'brand', label: 'Brand', kind: 'text', ops: TEXT_OPS },
  { value: 'category', label: 'Category', kind: 'category', ops: ['equals', 'not_equals', 'within', 'not_within'] },
  { value: 'price', label: 'Price', kind: 'money', ops: NUM_OPS },
  { value: 'compare_at_price', label: 'Compare-at price', kind: 'money', ops: NUM_OPS },
  { value: 'inventory_available', label: 'Available stock (all locations)', kind: 'integer', ops: NUM_OPS },
  { value: 'on_sale', label: 'On sale', kind: 'boolean', ops: ['equals'] },
];

export const OPERATOR_LABELS: Record<string, string> = {
  contains: 'contains',
  not_contains: 'does not contain',
  equals: 'is',
  not_equals: 'is not',
  starts_with: 'starts with',
  ends_with: 'ends with',
  greater_than: 'is greater than',
  less_than: 'is less than',
  within: 'is in (incl. sub-categories)',
  not_within: 'is not in (incl. sub-categories)',
};

export const SORT_MODES = ['manual', 'alpha_asc', 'alpha_desc', 'price_asc', 'price_desc', 'created_desc'];
export const sortLabel = (m: string) => t(`sort.${m}`);

export const fieldSpec = (field: string) => RULE_FIELDS.find((f) => f.value === field);

export function ruleText(r: Rule, categoryName: (id: string) => string = (id) => id): string {
  const spec = fieldSpec(r.field);
  const value = spec?.kind === 'category' ? categoryName(r.value) : spec?.kind === 'boolean' ? t(r.value === 'true' ? 'yes' : 'no') : r.value;
  return `${t(spec?.label ?? r.field)} ${t(OPERATOR_LABELS[r.operator] ?? r.operator)} ${value}`;
}

/** A conflict value of the "rules" field: '' = members listed by hand, else canonical JSON. */
export function rulesConflictText(v: unknown, categoryName?: (id: string) => string): string {
  const s = String(v ?? '');
  if (!s) return t('Members listed by hand');
  if (s.startsWith('untranslatable:')) return t('Store conditions the library cannot hold: {what}', { what: s.slice('untranslatable:'.length).trim() });
  try {
    const o = JSON.parse(s) as { match: string; rules: Array<[string, string, string]> };
    const joiner = o.match === 'any' ? ` ${t('or')} ` : ` ${t('and')} `;
    return o.rules.map(([field, operator, value]) => ruleText({ field, operator, value }, categoryName)).join(joiner);
  } catch {
    return s;
  }
}

export const MODE_TAG: Record<string, 'success' | 'primary' | 'info'> = { rules: 'success', materialized: 'primary', none: 'info' };
export const modeLabel = (m: string) => t(`syncMode.${m}`);

/** Wait for a job to finish (for jobs whose result the page shows itself). */
export async function waitForJob(id: string, timeoutMs = 120_000): Promise<any> {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    const j = await api.get(`/jobs/${id}`);
    if (['succeeded', 'failed', 'cancelled'].includes(j.status)) return j;
    await new Promise((r) => setTimeout(r, 800));
  }
  throw new Error(t('The job is still running; see Jobs'));
}
