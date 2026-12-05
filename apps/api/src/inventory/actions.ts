/**
 * Inventory business actions. Quantities never change directly: every change
 * is one of these actions, which maps to state deltas (Shopify state model).
 *
 * Invariant kept by every action: on_hand = available + committed + unavailable.
 * incoming is tracked separately (expected stock not yet received).
 */
export const STATES = ['available', 'on_hand', 'committed', 'incoming', 'unavailable'] as const;
export type State = (typeof STATES)[number];
export type Quantities = Record<State, number>;
export type Deltas = Partial<Record<State, number>>;

export const ACTIONS = {
  /** Stock arrives: +available +on_hand (and -incoming when it was expected). */
  receive: { defaultReason: 'received', signed: false },
  /** Expected arrivals (e.g. a purchase order); negative cancels. */
  incoming: { defaultReason: 'purchase_order', signed: true },
  /** Correction by a signed delta: ±available ±on_hand. */
  adjust: { defaultReason: 'correction', signed: true },
  /** Physical count: quantity = counted on_hand; available absorbs the difference. */
  count: { defaultReason: 'cycle_count', signed: false },
  /** Reserve for an order: -available +committed. */
  commit: { defaultReason: 'order', signed: false },
  /** Cancel a reservation: -committed +available. */
  release: { defaultReason: 'order_cancelled', signed: false },
  /** Goods leave: -committed -on_hand. */
  ship: { defaultReason: 'fulfillment', signed: false },
  /** Put sellable stock on hold (damaged, QC): -available +unavailable. */
  hold: { defaultReason: 'quality_hold', signed: false },
  /** Release a hold: -unavailable +available. */
  unhold: { defaultReason: 'quality_hold', signed: false },
  /** Write off held stock: -unavailable -on_hand. */
  discard: { defaultReason: 'damaged', signed: false },
  /** Move sellable stock between locations: -available -on_hand at source, + at target. */
  transfer: { defaultReason: 'transfer', signed: false },
} as const;
export type Action = keyof typeof ACTIONS;

export const REASONS = [
  'received',
  'import',
  'purchase_order',
  'returned',
  'correction',
  'cycle_count',
  'damaged',
  'shrinkage',
  'order',
  'order_cancelled',
  'fulfillment',
  'quality_hold',
  'transfer',
  'channel_correction',
  'other',
] as const;

export class MovementError extends Error {
  constructor(
    message: string,
    public readonly details?: Record<string, unknown>,
  ) {
    super(message);
  }
}

export function emptyQuantities(): Quantities {
  return { available: 0, on_hand: 0, committed: 0, incoming: 0, unavailable: 0 };
}

/**
 * Deltas for one line at one location. For transfer this returns the source
 * side; the target side is the negation of available/on_hand.
 */
export function deltasFor(
  action: Action,
  quantity: number,
  current: Quantities,
  opts: { fromIncoming?: boolean } = {},
): Deltas {
  if (!Number.isInteger(quantity)) throw new MovementError('quantity must be an integer');
  if (ACTIONS[action].signed) {
    if (quantity === 0) throw new MovementError('quantity must not be 0');
  } else if (action === 'count') {
    if (quantity < 0) throw new MovementError('counted quantity must be >= 0');
  } else if (quantity <= 0) {
    throw new MovementError('quantity must be > 0');
  }
  const q = quantity;
  switch (action) {
    case 'receive':
      return opts.fromIncoming ? { available: q, on_hand: q, incoming: -q } : { available: q, on_hand: q };
    case 'incoming':
      return { incoming: q };
    case 'adjust':
      return { available: q, on_hand: q };
    case 'count': {
      const d = q - current.on_hand;
      return d === 0 ? {} : { available: d, on_hand: d };
    }
    case 'commit':
      return { available: -q, committed: q };
    case 'release':
      return { committed: -q, available: q };
    case 'ship':
      return { committed: -q, on_hand: -q };
    case 'hold':
      return { available: -q, unavailable: q };
    case 'unhold':
      return { unavailable: -q, available: q };
    case 'discard':
      return { unavailable: -q, on_hand: -q };
    case 'transfer':
      return { available: -q, on_hand: -q };
  }
}

/**
 * Apply deltas and enforce non-negative states. available may go negative
 * only through a physical count (reality wins) or an explicit oversell commit.
 */
export function apply(
  current: Quantities,
  deltas: Deltas,
  opts: { allowNegativeAvailable?: boolean } = {},
): Quantities {
  const next = { ...current };
  for (const s of STATES) next[s] += deltas[s] ?? 0;
  for (const s of STATES) {
    if (next[s] >= 0) continue;
    if (s === 'available' && opts.allowNegativeAvailable) continue;
    // Only complain about states this action actually decreased.
    if ((deltas[s] ?? 0) < 0) {
      throw new MovementError(`Insufficient ${s}`, { state: s, current: current[s], change: deltas[s] });
    }
  }
  if (next.on_hand !== next.available + next.committed + next.unavailable) {
    throw new MovementError('Inventory invariant violated (on_hand != available + committed + unavailable)');
  }
  return next;
}
