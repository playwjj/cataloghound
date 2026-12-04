/**
 * Money is kept as DECIMAL(19,4) and exchanged as decimal strings
 * (like Shopify's MoneyV2.amount), never as floats.
 */
const MONEY = /^\d{1,15}(\.\d{1,4})?$/;

export function parseMoney(input: unknown): string | null {
  const s = typeof input === 'number' ? (Number.isFinite(input) ? String(input) : '') : String(input ?? '').trim();
  if (!MONEY.test(s)) return null;
  return s;
}

/** DB value -> "19.99" / "19.995" (at least 2 decimals, trailing zeros trimmed). */
export function formatMoney(value: string | number | null): string | null {
  if (value === null) return null;
  const [int, frac = ''] = String(value).split('.');
  const trimmed = frac.replace(/0+$/, '');
  return `${int}.${trimmed.padEnd(2, '0')}`;
}

/** Compare two normalised decimal strings (no floats involved). */
export function compareMoney(a: string, b: string): number {
  const [ai, af = ''] = a.split('.');
  const [bi, bf = ''] = b.split('.');
  const ia = BigInt(ai!) * 10000n + BigInt((af + '0000').slice(0, 4));
  const ib = BigInt(bi!) * 10000n + BigInt((bf + '0000').slice(0, 4));
  return ia === ib ? 0 : ia > ib ? 1 : -1;
}

export const CURRENCY = /^[A-Z]{3}$/;
