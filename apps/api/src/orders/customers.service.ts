import { Inject, Injectable } from '@nestjs/common';
import { sql } from 'kysely';
import type { Actor } from '../auth/actor.js';
import { AuditService, type Executor } from '../audit/audit.service.js';
import type { Address, ChannelCustomer } from '../channels/model.js';
import { notFound } from '../common/errors.js';
import { newId } from '../common/ids.js';
import { parseJson } from '../common/json.js';
import type { Page } from '../common/pagination.js';
import { DATABASE, type Database } from '../db/database.js';
import type { CustomersTable } from '../db/schema.js';
import { ChangeFeed, TOPICS } from '../events/change-feed.js';
import { formatMoney } from '../pricing/money.js';

const MAX_ADDRESSES = 20;
const MAX_TAGS = 50;

export function normalizeEmail(v: string | null | undefined): string | null {
  const s = (v ?? '').trim().toLowerCase();
  return s.includes('@') ? s.slice(0, 255) : null;
}

/** Digits with an optional leading +; at least 6 digits, else not a usable phone. */
export function normalizePhone(v: string | null | undefined): string | null {
  const s = (v ?? '').trim();
  const digits = s.replace(/\D/g, '');
  if (digits.length < 6) return null;
  return (s.startsWith('+') ? `+${digits}` : digits).slice(0, 32);
}

function addressKey(a: Address) {
  return ['address1', 'address2', 'city', 'zip', 'countryCode']
    .map((k) => String(a[k] ?? '').trim().toLowerCase())
    .join('|');
}

export function cleanTags(tags: string[]): string[] {
  const out: string[] = [];
  for (const t of tags) {
    const v = String(t).trim().slice(0, 64);
    if (v && !out.some((x) => x.toLowerCase() === v.toLowerCase())) out.push(v);
  }
  return out.slice(0, MAX_TAGS);
}

function displayName(c: Pick<CustomersTable, 'first_name' | 'last_name' | 'email' | 'phone'>) {
  return [c.first_name, c.last_name].filter(Boolean).join(' ') || c.email || c.phone || '';
}

function view(c: CustomersTable & { orders_count?: number | string; last_order_at?: Date | null }) {
  const addresses = parseJson<Address[]>(c.addresses, []);
  return {
    id: c.id,
    displayName: displayName(c),
    firstName: c.first_name,
    lastName: c.last_name,
    email: c.email,
    phone: c.phone,
    tags: parseJson<string[]>(c.tags, []),
    acceptsMarketing: c.accepts_marketing === null ? null : c.accepts_marketing === 1,
    addresses,
    defaultAddress: addresses[0] ?? null,
    note: c.note,
    ordersCount: c.orders_count === undefined ? undefined : Number(c.orders_count),
    lastOrderAt: c.last_order_at ?? null,
    createdAt: c.created_at,
    updatedAt: c.updated_at,
  };
}
export type CustomerView = ReturnType<typeof view>;

/**
 * Customers (Shopify classic customer shape). Buyers from all channels are
 * merged: by the channel's own customer id, else by email, else (only when
 * there is no email) by phone. The channel id is kept as a source mapping.
 */
@Injectable()
export class CustomersService {
  constructor(
    @Inject(DATABASE) private readonly db: Database,
    private readonly feed: ChangeFeed,
    private readonly audit: AuditService,
  ) {}

  /** Find or create the customer behind an order and merge in what the channel knows. Returns null without contact data. */
  async resolveInTrx(
    trx: Executor,
    connectionId: string,
    input: ChannelCustomer,
    addresses: Array<Address | null | undefined>,
  ): Promise<string | null> {
    const email = normalizeEmail(input.email);
    const phone = normalizePhone(input.phone);
    let found: CustomersTable | undefined;
    if (input.externalId) {
      const src = await trx
        .selectFrom('customer_sources')
        .select('customer_id')
        .where('connection_id', '=', connectionId)
        .where('external_id', '=', input.externalId)
        .executeTakeFirst();
      if (src) found = await trx.selectFrom('customers').selectAll().where('id', '=', src.customer_id).forUpdate().executeTakeFirst();
    }
    if (!found && email) {
      found = await trx.selectFrom('customers').selectAll().where('email', '=', email).forUpdate().executeTakeFirst();
    }
    if (!found && !email && phone) {
      found = await trx
        .selectFrom('customers')
        .selectAll()
        .where('phone', '=', phone)
        .orderBy('created_at')
        .forUpdate()
        .executeTakeFirst();
    }
    if (!found && !email && !phone && !input.externalId) return null;

    const now = new Date();
    const newAddresses = addresses.filter((a): a is Address => !!a && !!(a.address1 || a.city));
    let id: string;
    if (!found) {
      id = newId();
      const book: Address[] = [];
      for (const a of newAddresses) if (!book.some((b) => addressKey(b) === addressKey(a))) book.push(a);
      await trx
        .insertInto('customers')
        .values({
          id,
          email,
          phone,
          first_name: input.firstName?.slice(0, 128) || null,
          last_name: input.lastName?.slice(0, 128) || null,
          tags: JSON.stringify(cleanTags(input.tags)),
          accepts_marketing: input.acceptsMarketing === null ? null : input.acceptsMarketing ? 1 : 0,
          addresses: JSON.stringify(book.slice(0, MAX_ADDRESSES)),
          note: null,
          created_at: now,
          updated_at: now,
        })
        .execute();
      await this.feed.emit(trx, TOPICS.customerCreated, 'customer', [id]);
    } else {
      id = found.id;
      const book = parseJson<Address[]>(found.addresses, []);
      for (const a of newAddresses) if (!book.some((b) => addressKey(b) === addressKey(a))) book.push(a);
      const tags = cleanTags([...parseJson<string[]>(found.tags, []), ...input.tags]);
      const patch: Partial<CustomersTable> = {};
      // Fill gaps only: the library keeps what it already has (merged from several channels).
      if (!found.email && email) {
        const taken = await trx.selectFrom('customers').select('id').where('email', '=', email).executeTakeFirst();
        if (!taken) patch.email = email;
      }
      if (!found.phone && phone) patch.phone = phone;
      if (!found.first_name && input.firstName) patch.first_name = input.firstName.slice(0, 128);
      if (!found.last_name && input.lastName) patch.last_name = input.lastName.slice(0, 128);
      if (input.acceptsMarketing !== null && found.accepts_marketing !== (input.acceptsMarketing ? 1 : 0)) {
        patch.accepts_marketing = input.acceptsMarketing ? 1 : 0;
      }
      if (JSON.stringify(tags) !== found.tags) patch.tags = JSON.stringify(tags);
      const bookJson = JSON.stringify(book.slice(0, MAX_ADDRESSES));
      if (bookJson !== found.addresses) patch.addresses = bookJson;
      if (Object.keys(patch).length) {
        await trx.updateTable('customers').set({ ...patch, updated_at: now }).where('id', '=', id).execute();
        await this.feed.emit(trx, TOPICS.customerUpdated, 'customer', [id]);
      }
    }
    if (input.externalId) {
      await sql`INSERT IGNORE INTO customer_sources (connection_id, external_id, customer_id, created_at)
        VALUES (${connectionId}, ${input.externalId.slice(0, 255)}, ${id}, ${now})`.execute(trx);
    }
    return id;
  }

  async list(q: { page: number; pageSize: number; q?: string; tag?: string }): Promise<Page<CustomerView>> {
    let query = this.db.selectFrom('customers');
    if (q.q) {
      const like = `%${q.q.trim()}%`;
      query = query.where((eb) =>
        eb.or([
          eb('email', 'like', like),
          eb('phone', 'like', like),
          eb('first_name', 'like', like),
          eb('last_name', 'like', like),
          eb(sql`CONCAT_WS(' ', first_name, last_name)`, 'like', like),
        ]),
      );
    }
    if (q.tag) query = query.where(sql<boolean>`JSON_CONTAINS(tags, ${JSON.stringify(q.tag)})`);
    const total = await query.select((eb) => eb.fn.countAll<number>().as('n')).executeTakeFirstOrThrow();
    const rows = await query
      .selectAll('customers')
      .select((eb) => [
        eb.selectFrom('orders').select((o) => o.fn.countAll<number>().as('n')).whereRef('orders.customer_id', '=', 'customers.id').as('orders_count'),
        eb.selectFrom('orders').select((o) => o.fn.max('placed_at').as('m')).whereRef('orders.customer_id', '=', 'customers.id').as('last_order_at'),
      ])
      .orderBy('updated_at', 'desc')
      .limit(q.pageSize)
      .offset((q.page - 1) * q.pageSize)
      .execute();
    return { data: rows.map((r) => view(r as never)), page: q.page, pageSize: q.pageSize, total: Number(total.n) };
  }

  async get(id: string) {
    const c = await this.db.selectFrom('customers').selectAll().where('id', '=', id).executeTakeFirst();
    if (!c) throw notFound('Customer');
    const sources = await this.db
      .selectFrom('customer_sources as s')
      .innerJoin('channel_connections as cc', 'cc.id', 's.connection_id')
      .select(['s.external_id', 'cc.id', 'cc.name', 'cc.platform'])
      .where('s.customer_id', '=', id)
      .execute();
    const totals = await this.db
      .selectFrom('orders')
      .select(['currency', (eb) => eb.fn.countAll<number>().as('n'), (eb) => eb.fn.sum<string>('total_price').as('spent')])
      .where('customer_id', '=', id)
      .where('cancelled_at', 'is', null)
      .groupBy('currency')
      .execute();
    const all = await this.db
      .selectFrom('orders')
      .select([(eb) => eb.fn.countAll<number>().as('n'), (eb) => eb.fn.max('placed_at').as('last')])
      .where('customer_id', '=', id)
      .executeTakeFirstOrThrow();
    return {
      ...view({ ...c, orders_count: all.n, last_order_at: (all.last as Date | null) ?? null }),
      sources: sources.map((s) => ({ connection: { id: s.id, name: s.name, platform: s.platform }, externalId: s.external_id })),
      totalSpent: totals.map((t) => ({ currency: t.currency, amount: formatMoney(t.spent), orders: Number(t.n) })),
    };
  }

  async update(actor: Actor, id: string, patch: { tags?: string[]; note?: string | null }) {
    const before = await this.db.selectFrom('customers').selectAll().where('id', '=', id).executeTakeFirst();
    if (!before) throw notFound('Customer');
    const set: Partial<CustomersTable> = {};
    const changes: Record<string, unknown> = {};
    if (patch.tags !== undefined) {
      const tags = JSON.stringify(cleanTags(patch.tags));
      if (tags !== before.tags) {
        set.tags = tags;
        changes.tags = { from: parseJson(before.tags, []), to: JSON.parse(tags) };
      }
    }
    if (patch.note !== undefined && (patch.note || null) !== before.note) {
      set.note = patch.note || null;
      changes.note = { from: before.note, to: set.note };
    }
    if (Object.keys(set).length) {
      await this.db.transaction().execute(async (trx) => {
        await trx.updateTable('customers').set({ ...set, updated_at: new Date() }).where('id', '=', id).execute();
        await this.feed.emit(trx, TOPICS.customerUpdated, 'customer', [id]);
        await this.audit.record(actor, { action: 'customer.updated', entityType: 'customer', entityId: id, changes }, trx);
      });
    }
    return this.get(id);
  }

  /** Customers for orders pulled before customers existed (M4 databases); runs at start-up, cheap when done. */
  async backfillFromOrders() {
    let done = 0;
    let after = '';
    for (;;) {
      const orders = await this.db
        .selectFrom('orders')
        .select(['id', 'connection_id', 'email', 'phone', 'customer_name', 'shipping_address'])
        .where('customer_id', 'is', null)
        .where('id', '>', after)
        .where((eb) => eb.or([eb('email', 'is not', null), eb('phone', 'is not', null)]))
        .orderBy('id')
        .limit(200)
        .execute();
      for (const o of orders) {
        const [first, ...rest] = (o.customer_name ?? '').split(' ');
        const linked = await this.db.transaction().execute(async (trx) => {
          const id = await this.resolveInTrx(
            trx,
            o.connection_id,
            { externalId: null, email: o.email, phone: o.phone, firstName: first || null, lastName: rest.join(' ') || null, tags: [], acceptsMarketing: null },
            [parseJson<Address | null>(o.shipping_address, null)],
          );
          if (id) await trx.updateTable('orders').set({ customer_id: id }).where('id', '=', o.id).execute();
          return !!id;
        });
        if (linked) done++;
      }
      if (orders.length < 200) break;
      after = orders[orders.length - 1]!.id;
    }
    return done;
  }
}
