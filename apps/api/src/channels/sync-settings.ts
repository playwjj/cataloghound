import { invalid } from '../common/errors.js';

/** Per-connection sync behaviour, edited by channels.manage. */
export interface SyncSettings {
  /** Push products automatically when they are published / archived / repriced. */
  autoPushProducts: boolean;
  /** Push stock automatically when inventory changes. */
  autoPushInventory: boolean;
  /** Pull orders on a schedule (and on webhooks). */
  pullOrders: boolean;
  orderPullMinutes: number;
  /** Store currency: prices in this currency are pushed. */
  currency: string | null;
  /** Remote product status for published products. */
  productStatus: 'active' | 'draft';
  /** Internal location id -> external location id (Shopify) or "default" (WooCommerce: one stock figure). */
  locationMap: Record<string, string>;
  /** Internal location that pulled orders commit and ship stock from (default: highest priority). */
  orderLocationId: string | null;
  /** Push product images (needs PUBLIC_URL so the platform can fetch them). */
  pushImages: boolean;
}

export const DEFAULT_SYNC_SETTINGS: SyncSettings = {
  autoPushProducts: false,
  autoPushInventory: false,
  pullOrders: false,
  orderPullMinutes: 5,
  currency: null,
  productStatus: 'active',
  locationMap: {},
  orderLocationId: null,
  pushImages: true,
};

export function readSyncSettings(raw: string | null | undefined): SyncSettings {
  let parsed: Partial<SyncSettings> = {};
  try {
    parsed = raw ? (JSON.parse(raw) as Partial<SyncSettings>) : {};
  } catch {
    parsed = {};
  }
  return { ...DEFAULT_SYNC_SETTINGS, ...parsed, locationMap: { ...(parsed.locationMap ?? {}) } };
}

export function validateSyncSettings(input: Partial<SyncSettings>, current: SyncSettings): SyncSettings {
  const next = { ...current };
  for (const k of ['autoPushProducts', 'autoPushInventory', 'pullOrders', 'pushImages'] as const) {
    if (input[k] !== undefined) {
      if (typeof input[k] !== 'boolean') throw invalid(`${k} must be true or false`);
      next[k] = input[k];
    }
  }
  if (input.orderPullMinutes !== undefined) {
    const n = Number(input.orderPullMinutes);
    if (!Number.isInteger(n) || n < 1 || n > 1440) throw invalid('orderPullMinutes must be 1-1440');
    next.orderPullMinutes = n;
  }
  if (input.currency !== undefined) {
    if (input.currency !== null && !/^[A-Z]{3}$/.test(String(input.currency).toUpperCase())) {
      throw invalid('currency must be a 3-letter ISO code');
    }
    next.currency = input.currency ? String(input.currency).toUpperCase() : null;
  }
  if (input.productStatus !== undefined) {
    if (!['active', 'draft'].includes(input.productStatus)) throw invalid('productStatus must be active or draft');
    next.productStatus = input.productStatus;
  }
  if (input.locationMap !== undefined) {
    if (typeof input.locationMap !== 'object' || input.locationMap === null) throw invalid('locationMap must be an object');
    const map: Record<string, string> = {};
    for (const [k, v] of Object.entries(input.locationMap)) {
      if (typeof v !== 'string') throw invalid('locationMap values must be strings');
      if (v) map[k] = v;
    }
    next.locationMap = map;
  }
  if (input.orderLocationId !== undefined) next.orderLocationId = input.orderLocationId || null;
  return next;
}
