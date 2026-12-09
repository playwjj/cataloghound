import { Inject, Injectable } from '@nestjs/common';
import type { Actor } from '../auth/actor.js';
import { AuditService, type Executor } from '../audit/audit.service.js';
import { DATABASE, type Database } from '../db/database.js';
import { ChangeFeed, TOPICS } from '../events/change-feed.js';
import type { PricesTable } from '../db/schema.js';
import { invalid, notFound } from '../common/errors.js';
import { newId } from '../common/ids.js';
import type { Page } from '../common/pagination.js';
import { compareMoney, CURRENCY, formatMoney, parseMoney } from './money.js';

export const DEFAULT_PRICE_LIST = 'default';

export interface PriceInput {
  currency: string;
  amount: string | number;
  compareAtAmount?: string | number | null;
}

export interface PriceView {
  currency: string;
  amount: string;
  compareAtAmount: string | null;
  updatedAt: Date;
}

function view(p: PricesTable): PriceView {
  return {
    currency: p.currency,
    amount: formatMoney(p.amount)!,
    compareAtAmount: formatMoney(p.compare_at_amount),
    updatedAt: p.updated_at,
  };
}

/** Validate one price; returns the normalised value or an error message. */
export function normalisePrice(p: PriceInput): { currency: string; amount: string; compareAt: string | null } | string {
  const currency = String(p.currency ?? '').toUpperCase();
  if (!CURRENCY.test(currency)) return 'currency must be a 3-letter ISO code';
  const amount = parseMoney(p.amount);
  if (amount === null) return 'amount must be a non-negative decimal with at most 4 decimals';
  let compareAt: string | null = null;
  if (p.compareAtAmount !== undefined && p.compareAtAmount !== null && p.compareAtAmount !== '') {
    compareAt = parseMoney(p.compareAtAmount);
    if (compareAt === null) return 'compareAtAmount must be a non-negative decimal';
    if (compareMoney(compareAt, amount) <= 0) return 'compareAtAmount must be greater than amount';
  }
  return { currency, amount, compareAt };
}

/**
 * Prices live in the trading layer: they are not part of the product draft /
 * publish cycle, take effect immediately and every change is audited.
 * v1 has a single "default" price list; the column is reserved for price lists.
 */
@Injectable()
export class PricesService {
  constructor(
    @Inject(DATABASE) private readonly db: Database,
    private readonly audit: AuditService,
    private readonly feed: ChangeFeed,
  ) {}

  async forVariants(variantIds: string[], executor: Executor = this.db) {
    const out = new Map<string, PriceView[]>();
    if (!variantIds.length) return out;
    const rows = await executor
      .selectFrom('prices')
      .selectAll()
      .where('variant_id', 'in', variantIds)
      .where('price_list', '=', DEFAULT_PRICE_LIST)
      .orderBy('currency')
      .execute();
    for (const r of rows) out.set(r.variant_id, [...(out.get(r.variant_id) ?? []), view(r)]);
    return out;
  }

  private async variant(id: string) {
    const v = await this.db.selectFrom('variants').select(['id', 'sku']).where('id', '=', id).executeTakeFirst();
    if (!v) throw notFound('Variant');
    return v;
  }

  async getForVariant(variantId: string) {
    await this.variant(variantId);
    return (await this.forVariants([variantId])).get(variantId) ?? [];
  }

  /** Replace the variant's prices: given currencies are upserted, others removed. */
  async setForVariant(actor: Actor, variantId: string, prices: PriceInput[]) {
    const v = await this.variant(variantId);
    const errors: Record<string, string> = {};
    const rows = prices.map((p, i) => {
      const n = normalisePrice(p);
      if (typeof n === 'string') errors[String(i)] = n;
      return n;
    });
    if (Object.keys(errors).length) throw invalid('Invalid prices', { prices: errors });
    const valid = rows as Array<Exclude<(typeof rows)[number], string>>;
    if (new Set(valid.map((r) => r.currency)).size !== valid.length) throw invalid('Duplicate currency');

    await this.db.transaction().execute(async (trx) => {
      const before = (await this.forVariants([variantId], trx)).get(variantId) ?? [];
      const keep = valid.map((r) => r.currency);
      let del = trx.deleteFrom('prices').where('variant_id', '=', variantId).where('price_list', '=', DEFAULT_PRICE_LIST);
      if (keep.length) del = del.where('currency', 'not in', keep);
      await del.execute();
      for (const r of valid) await this.upsert(trx, variantId, r);
      const after = (await this.forVariants([variantId], trx)).get(variantId) ?? [];
      await this.feed.emit(trx, TOPICS.priceChanged, 'variant', [variantId]);
      await this.audit.record(
        actor,
        {
          action: 'price.updated',
          entityType: 'variant',
          entityId: variantId,
          changes: { sku: v.sku, before: strip(before), after: strip(after) },
        },
        trx,
      );
    });
    return this.getForVariant(variantId);
  }

  private async upsert(trx: Executor, variantId: string, r: { currency: string; amount: string; compareAt: string | null }) {
    const now = new Date();
    await trx
      .insertInto('prices')
      .values({
        id: newId(),
        price_list: DEFAULT_PRICE_LIST,
        variant_id: variantId,
        currency: r.currency,
        amount: r.amount,
        compare_at_amount: r.compareAt,
        updated_at: now,
      })
      .onDuplicateKeyUpdate({ amount: r.amount, compare_at_amount: r.compareAt, updated_at: now })
      .execute();
  }

  /** Bulk upsert by SKU. All-or-nothing: any invalid row rejects the whole batch. */
  async batchUpsert(actor: Actor, items: Array<PriceInput & { sku: string }>, executor?: Executor) {
    if (!items.length) throw invalid('items must not be empty');
    if (items.length > 1000) throw invalid('At most 1000 prices per batch');
    const skus = [...new Set(items.map((i) => i.sku))];
    // Inside a caller's transaction, variants it created are visible and the writes join it.
    const variants = await (executor ?? this.db).selectFrom('variants').select(['id', 'sku']).where('sku', 'in', skus).execute();
    const bySku = new Map(variants.map((v) => [v.sku, v.id]));
    const errors: Array<{ index: number; sku: string; message: string }> = [];
    const seen = new Set<string>();
    const rows = items.map((item, index) => {
      const variantId = bySku.get(item.sku);
      if (!variantId) {
        errors.push({ index, sku: item.sku, message: 'Unknown SKU' });
        return null;
      }
      const n = normalisePrice(item);
      if (typeof n === 'string') {
        errors.push({ index, sku: item.sku, message: n });
        return null;
      }
      const k = `${item.sku}|${n.currency}`;
      if (seen.has(k)) errors.push({ index, sku: item.sku, message: `Duplicate ${n.currency} price in batch` });
      seen.add(k);
      return { variantId, sku: item.sku, ...n };
    });
    if (errors.length) throw invalid('Invalid price rows; nothing was changed', { rows: errors });

    const write = async (trx: Executor) => {
      for (const r of rows) await this.upsert(trx, r!.variantId, r!);
      await this.feed.emit(trx, TOPICS.priceChanged, 'variant', rows.map((r) => r!.variantId));
      await this.audit.record(
        actor,
        {
          action: 'price.batch_updated',
          entityType: 'price',
          changes: rows.map((r) => ({ sku: r!.sku, currency: r!.currency, amount: r!.amount, compareAtAmount: r!.compareAt })),
        },
        trx,
      );
    };
    if (executor) await write(executor);
    else await this.db.transaction().execute(write);
    return { updated: rows.length };
  }

  async list(q: { page: number; pageSize: number; sku?: string; currency?: string }): Promise<Page<unknown>> {
    let query = this.db
      .selectFrom('prices')
      .innerJoin('variants', 'variants.id', 'prices.variant_id')
      .where('prices.price_list', '=', DEFAULT_PRICE_LIST);
    if (q.sku) query = query.where('variants.sku', 'like', `${q.sku}%`);
    if (q.currency) query = query.where('prices.currency', '=', q.currency.toUpperCase());
    const [rows, count] = await Promise.all([
      query
        .selectAll('prices')
        .select(['variants.sku', 'variants.product_id'])
        .orderBy('variants.sku')
        .orderBy('prices.currency')
        .limit(q.pageSize)
        .offset((q.page - 1) * q.pageSize)
        .execute(),
      query.select((eb) => eb.fn.countAll<number>().as('n')).executeTakeFirstOrThrow(),
    ]);
    return {
      data: rows.map((r) => ({ sku: r.sku, variantId: r.variant_id, productId: r.product_id, ...view(r) })),
      page: q.page,
      pageSize: q.pageSize,
      total: Number(count.n),
    };
  }
}

function strip(list: PriceView[]) {
  return list.map(({ currency, amount, compareAtAmount }) => ({ currency, amount, compareAtAmount }));
}
