import type { AttributesTable, ProductAttributeValuesTable } from '../db/schema.js';
import { parseJson } from '../common/json.js';

export const ATTRIBUTE_TYPES = [
  'text',
  'number',
  'enum_single',
  'enum_multi',
  'boolean',
  'date',
  'measure',
] as const;
export type AttributeType = (typeof ATTRIBUTE_TYPES)[number];

export interface AttributeOption {
  code: string;
  label: string;
}

export interface AttributeRules {
  /** text */
  maxLength?: number;
  pattern?: string;
  /** number / measure */
  min?: number;
  max?: number;
  integer?: boolean;
  /** measure: allowed units; defaults to [attribute.unit] */
  units?: string[];
}

export interface AttributeDef {
  id: string;
  code: string;
  name: string;
  type: AttributeType;
  unit: string | null;
  options: AttributeOption[];
  rules: AttributeRules;
}

export function toAttributeDef(row: AttributesTable): AttributeDef {
  return {
    id: row.id,
    code: row.code,
    name: row.name,
    type: row.type as AttributeType,
    unit: row.unit,
    options: parseJson<AttributeOption[]>(row.options, []),
    rules: parseJson<AttributeRules>(row.rules, {}),
  };
}

export type StoredValue = Omit<ProductAttributeValuesTable, 'product_id' | 'attribute_id'>;

const EMPTY: StoredValue = {
  value_text: null,
  value_number: null,
  value_bool: null,
  value_date: null,
  value_json: null,
};

export class ValueError extends Error {}

function checkNumber(attr: AttributeDef, n: unknown): number {
  if (typeof n !== 'number' || !Number.isFinite(n)) throw new ValueError('must be a number');
  const r = attr.rules;
  if (r.integer && !Number.isInteger(n)) throw new ValueError('must be an integer');
  if (r.min !== undefined && n < r.min) throw new ValueError(`must be >= ${r.min}`);
  if (r.max !== undefined && n > r.max) throw new ValueError(`must be <= ${r.max}`);
  return n;
}

/**
 * Validate an API value against its attribute definition and convert it to
 * the typed storage columns. Throws ValueError with a human message.
 */
export function toStored(attr: AttributeDef, value: unknown): StoredValue {
  switch (attr.type) {
    case 'text': {
      if (typeof value !== 'string') throw new ValueError('must be a string');
      const max = attr.rules.maxLength ?? 65535;
      if (value.length > max) throw new ValueError(`must be at most ${max} characters`);
      if (attr.rules.pattern && !new RegExp(attr.rules.pattern).test(value)) {
        throw new ValueError(`must match pattern ${attr.rules.pattern}`);
      }
      return { ...EMPTY, value_text: value };
    }
    case 'number':
      return { ...EMPTY, value_number: checkNumber(attr, value) };
    case 'boolean':
      if (typeof value !== 'boolean') throw new ValueError('must be true or false');
      return { ...EMPTY, value_bool: value ? 1 : 0 };
    case 'date':
      if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value) || isNaN(Date.parse(value))) {
        throw new ValueError('must be a date in YYYY-MM-DD format');
      }
      return { ...EMPTY, value_date: value };
    case 'enum_single': {
      if (typeof value !== 'string' || !attr.options.some((o) => o.code === value)) {
        throw new ValueError(`must be one of: ${attr.options.map((o) => o.code).join(', ')}`);
      }
      return { ...EMPTY, value_text: value };
    }
    case 'enum_multi': {
      if (!Array.isArray(value) || value.some((v) => typeof v !== 'string')) {
        throw new ValueError('must be an array of option codes');
      }
      const bad = value.filter((v) => !attr.options.some((o) => o.code === v));
      if (bad.length) throw new ValueError(`unknown options: ${bad.join(', ')}`);
      return { ...EMPTY, value_json: JSON.stringify([...new Set(value)]) };
    }
    case 'measure': {
      const v = value as { amount?: unknown; unit?: unknown } | null;
      if (!v || typeof v !== 'object') throw new ValueError('must be { amount, unit }');
      const units = attr.rules.units?.length ? attr.rules.units : attr.unit ? [attr.unit] : [];
      const unit = v.unit ?? attr.unit;
      if (typeof unit !== 'string' || (units.length && !units.includes(unit))) {
        throw new ValueError(`unit must be one of: ${units.join(', ')}`);
      }
      return { ...EMPTY, value_number: checkNumber(attr, v.amount), value_text: unit };
    }
  }
}

/** Convert storage columns back to the API value. */
export function fromStored(attr: AttributeDef, row: StoredValue): unknown {
  switch (attr.type) {
    case 'text':
    case 'enum_single':
      return row.value_text;
    case 'number':
      return row.value_number === null ? null : Number(row.value_number);
    case 'boolean':
      return row.value_bool === null ? null : row.value_bool === 1;
    case 'date':
      if (row.value_date instanceof Date) return row.value_date.toISOString().slice(0, 10);
      return row.value_date;
    case 'enum_multi':
      return parseJson<string[]>(row.value_json, []);
    case 'measure':
      return row.value_number === null
        ? null
        : { amount: Number(row.value_number), unit: row.value_text };
  }
}

/** Whether a value counts as filled for completeness. */
export function isFilled(value: unknown): boolean {
  if (value === null || value === undefined) return false;
  if (typeof value === 'string') return value.trim().length > 0;
  if (Array.isArray(value)) return value.length > 0;
  return true;
}

/** Validate attribute definition config (options/rules) for its type. */
export function validateDefinition(def: {
  type: string;
  unit?: string | null;
  options?: AttributeOption[];
  rules?: AttributeRules;
}): string | null {
  if (!ATTRIBUTE_TYPES.includes(def.type as AttributeType)) {
    return `type must be one of: ${ATTRIBUTE_TYPES.join(', ')}`;
  }
  const isEnum = def.type === 'enum_single' || def.type === 'enum_multi';
  if (isEnum) {
    if (!def.options?.length) return 'enum attributes need at least one option';
    const codes = def.options.map((o) => o.code);
    if (new Set(codes).size !== codes.length) return 'option codes must be unique';
    if (codes.some((c) => typeof c !== 'string' || !c)) return 'option codes must be non-empty strings';
  } else if (def.options?.length) {
    return 'options are only allowed for enum attributes';
  }
  if (def.type === 'measure' && !def.unit && !def.rules?.units?.length) {
    return 'measure attributes need a unit';
  }
  if (def.rules?.pattern) {
    try {
      new RegExp(def.rules.pattern);
    } catch {
      return 'rules.pattern is not a valid regular expression';
    }
  }
  return null;
}
