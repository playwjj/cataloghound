/**
 * Channel readiness (v3.0): what a product needs before it goes to a
 * channel. Rules are fixed check types with parameters (no expression
 * language), each with a severity: "block" keeps the product out of pushes
 * to that channel, "warn" lets it through but flags it. This file is the
 * pure part: rule definitions, factory defaults and evaluation.
 */
import { canonicalLocale, sameLocale } from '../common/locales.js';

export const CHECK_TYPES = [
  'title',
  'description',
  'images',
  'variants',
  'price',
  'barcode',
  'weight',
  'category',
  'brand',
  'completeness',
  'translations',
] as const;
export type CheckType = (typeof CHECK_TYPES)[number];
export const SEVERITIES = ['block', 'warn'] as const;
export type Severity = (typeof SEVERITIES)[number];
export type ReadinessStatus = 'ready' | 'warning' | 'blocked';

export interface RuleParams {
  /** description: minimum plain-text length. */
  minLength?: number;
  /** images: minimum number of images; completeness: minimum score (0-100). */
  min?: number;
  /** price: currency to require (default: the connection's store currency). */
  currency?: string;
  /** translations: languages to require (default: every content language in the settings). */
  locales?: string[];
}

export interface ReadinessRule {
  id: string;
  categoryId: string | null;
  check: CheckType;
  params: RuleParams;
  severity: Severity;
  enabled: boolean;
}

/** One problem found; `message` is English, the console renders `check` + `detail` in its own language. */
export interface ReadinessIssue {
  ruleId: string | null;
  check: CheckType;
  severity: Severity;
  message: string;
  detail?: {
    skus?: string[];
    min?: number;
    have?: number;
    currency?: string | null;
    /** translations: per language, the fields without a translation (title, description). */
    missing?: Array<{ locale: string; fields: string[] }>;
  };
}

/** What is checked: the working copy (console) or the published snapshot (pre-sync check). */
export interface ReadinessSubject {
  name: string | null;
  brand: string | null;
  description: string | null;
  categoryId: string | null;
  /** Category ids root first, including the category itself. */
  categoryPath: string[];
  completeness: number;
  imageCount: number;
  /** Active variants only. */
  variants: Array<{ id: string; sku: string; barcode: string | null; weightGrams: number | null }>;
  /** Variant id -> currency -> amount (decimal string). */
  prices: Map<string, Map<string, string>>;
  /** locale -> translated title / description (v3.1). */
  translations?: Record<string, { name: string | null; description: string | null }>;
}

type DefaultRule = Omit<ReadinessRule, 'id' | 'categoryId' | 'enabled'>;
const rule = (check: CheckType, severity: Severity, params: RuleParams = {}): DefaultRule => ({ check, severity, params });

/**
 * Factory rule sets. Owner decision #5: a missing title or price blocks, the
 * rest warns (merchants change it). A product without active variants cannot
 * be pushed at all, so that blocks too.
 */
export const DEFAULT_RULES: Record<string, DefaultRule[]> = {
  shopify: [
    rule('title', 'block'),
    rule('variants', 'block'),
    rule('price', 'block'),
    rule('description', 'warn', { minLength: 1 }),
    rule('images', 'warn', { min: 1 }),
    rule('barcode', 'warn'),
    rule('weight', 'warn'),
    rule('category', 'warn'),
  ],
  woocommerce: [
    rule('title', 'block'),
    rule('variants', 'block'),
    rule('price', 'block'),
    rule('description', 'warn', { minLength: 1 }),
    rule('images', 'warn', { min: 1 }),
    rule('weight', 'warn'),
    rule('category', 'warn'),
  ],
  default: [
    rule('title', 'block'),
    rule('variants', 'block'),
    rule('price', 'block'),
    rule('description', 'warn', { minLength: 1 }),
    rule('images', 'warn', { min: 1 }),
  ],
};

export function defaultRules(platform: string): DefaultRule[] {
  return DEFAULT_RULES[platform] ?? DEFAULT_RULES.default!;
}

/** Validate and normalise rule parameters for a check. Returns an error message or the clean params. */
export function cleanParams(check: CheckType, params: RuleParams | undefined): RuleParams | string {
  const p = params ?? {};
  const intIn = (v: unknown, lo: number, hi: number) => Number.isInteger(v) && (v as number) >= lo && (v as number) <= hi;
  switch (check) {
    case 'description':
      if (p.minLength === undefined) return { minLength: 1 };
      return intIn(p.minLength, 1, 100000) ? { minLength: p.minLength } : 'minLength must be a whole number from 1';
    case 'images':
      if (p.min === undefined) return { min: 1 };
      return intIn(p.min, 1, 50) ? { min: p.min } : 'min must be a whole number from 1 to 50';
    case 'completeness':
      if (p.min === undefined) return { min: 100 };
      return intIn(p.min, 1, 100) ? { min: p.min } : 'min must be a whole number from 1 to 100';
    case 'price':
      if (p.currency === undefined || p.currency === null || p.currency === '') return {};
      return /^[A-Za-z]{3}$/.test(String(p.currency)) ? { currency: String(p.currency).toUpperCase() } : 'currency must be a 3-letter code';
    case 'translations': {
      if (p.locales === undefined || p.locales === null) return {};
      if (!Array.isArray(p.locales) || p.locales.some((l) => typeof l !== 'string' || !canonicalLocale(l))) return 'locales must be language codes (BCP 47)';
      const locales = [...new Set(p.locales.map((l) => canonicalLocale(l)!))];
      return locales.length ? { locales } : {};
    }
    default:
      return {};
  }
}

const plain = (html: string | null) =>
  (html ?? '')
    .replace(/<[^>]*>/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

const LIST = 10;
const list = (skus: string[]) => (skus.length > LIST ? `${skus.slice(0, LIST).join(', ')} and ${skus.length - LIST} more` : skus.join(', '));

/**
 * The rules that apply to a product: global rules, where a rule of the same
 * check in the product's category (or the nearest ancestor that has one)
 * takes its place. Disabled rules switch a check off at their level.
 */
export function applicableRules(rules: ReadinessRule[], categoryPath: string[]): ReadinessRule[] {
  const depth = (r: ReadinessRule) => (r.categoryId === null ? 0 : categoryPath.indexOf(r.categoryId) + 1);
  const best = new Map<CheckType, ReadinessRule>();
  for (const r of rules) {
    if (r.categoryId !== null && !categoryPath.includes(r.categoryId)) continue;
    const cur = best.get(r.check);
    if (!cur || depth(r) > depth(cur)) best.set(r.check, r);
  }
  return [...best.values()].filter((r) => r.enabled);
}

export function evaluate(
  subject: ReadinessSubject,
  rules: ReadinessRule[],
  ctx: { currency: string | null; locales?: string[] },
): { status: ReadinessStatus; issues: ReadinessIssue[] } {
  const issues: ReadinessIssue[] = [];
  const add = (r: ReadinessRule, message: string, detail?: ReadinessIssue['detail']) =>
    issues.push({ ruleId: r.id, check: r.check, severity: r.severity, message, ...(detail ? { detail } : {}) });
  for (const r of applicableRules(rules, subject.categoryPath)) {
    switch (r.check) {
      case 'title':
        if (!subject.name?.trim()) add(r, 'No title');
        break;
      case 'description': {
        const min = r.params.minLength ?? 1;
        const have = plain(subject.description).length;
        if (have < min) add(r, have === 0 ? 'No description' : `Description shorter than ${min} characters`, { min, have });
        break;
      }
      case 'images': {
        const min = r.params.min ?? 1;
        if (subject.imageCount < min) add(r, subject.imageCount === 0 ? 'No images' : `Fewer than ${min} images`, { min, have: subject.imageCount });
        break;
      }
      case 'variants':
        if (!subject.variants.length) add(r, 'No active variants');
        break;
      case 'price': {
        const currency = r.params.currency ?? ctx.currency;
        if (!currency) {
          add(r, 'The store currency is not set in the connection sync settings', { currency: null });
          break;
        }
        const missing = subject.variants
          .filter((v) => {
            const a = subject.prices.get(v.id)?.get(currency);
            return a === undefined || !(Number(a) > 0);
          })
          .map((v) => v.sku);
        if (missing.length) add(r, `No ${currency} price above zero for ${list(missing)}`, { skus: missing, currency });
        break;
      }
      case 'barcode': {
        const missing = subject.variants.filter((v) => !v.barcode?.trim()).map((v) => v.sku);
        if (missing.length) add(r, `No barcode for ${list(missing)}`, { skus: missing });
        break;
      }
      case 'weight': {
        const missing = subject.variants.filter((v) => !(Number(v.weightGrams) > 0)).map((v) => v.sku);
        if (missing.length) add(r, `No weight for ${list(missing)}`, { skus: missing });
        break;
      }
      case 'category':
        if (!subject.categoryId) add(r, 'No category');
        break;
      case 'brand':
        if (!subject.brand?.trim()) add(r, 'No brand');
        break;
      case 'translations': {
        const want = r.params.locales ?? ctx.locales ?? [];
        const missing: Array<{ locale: string; fields: string[] }> = [];
        for (const locale of want) {
          const t = Object.entries(subject.translations ?? {}).find(([l]) => sameLocale(l, locale))?.[1];
          const fields: string[] = [];
          if (!t?.name?.trim()) fields.push('title');
          if (plain(subject.description) && !plain(t?.description ?? null)) fields.push('description');
          if (fields.length) missing.push({ locale, fields });
        }
        if (missing.length) add(r, `Not translated: ${missing.map((m) => `${m.locale} (${m.fields.join(', ')})`).join('; ')}`, { missing });
        break;
      }
      case 'completeness': {
        const min = r.params.min ?? 100;
        if (subject.completeness < min) add(r, `Completeness ${subject.completeness}% is below ${min}%`, { min, have: subject.completeness });
        break;
      }
    }
  }
  const status: ReadinessStatus = issues.some((i) => i.severity === 'block') ? 'blocked' : issues.length ? 'warning' : 'ready';
  return { status, issues };
}
