import { Controller, Get, HttpStatus, Inject, Module } from '@nestjs/common';
import { ApiOkResponse, ApiTags } from '@nestjs/swagger';
import { sql } from 'kysely';
import { can, CurrentActor, type Actor } from '../auth/actor.js';
import { ApiError } from '../common/errors.js';
import { ApiErrorResponses, DashboardView } from '../common/responses.js';
import { ChannelsModule } from '../channels/channels.module.js';
import { ConnectionsService } from '../channels/connections.service.js';
import { APP_CONFIG, secretKeyWarning, type AppConfig } from '../config.js';
import { DATABASE, type Database } from '../db/database.js';
import { formatMoney } from '../pricing/money.js';
import { SettingsService } from '../settings/settings.service.js';
import { WebhooksModule } from '../webhooks/webhooks.module.js';
import { WebhooksService } from '../webhooks/webhooks.service.js';

const DAYS = 14;

/** Add two decimal strings without floating point. */
function addMoney(a: string, b: string) {
  const scale = (s: string) => {
    const [i, f = ''] = s.split('.');
    const neg = i!.startsWith('-');
    const v = BigInt(i!.replace('-', '') + (f + '0000').slice(0, 4));
    return neg ? -v : v;
  };
  const sum = scale(a) + scale(b);
  const neg = sum < 0n;
  const abs = (neg ? -sum : sum).toString().padStart(5, '0');
  return formatMoney(`${neg ? '-' : ''}${abs.slice(0, -4)}.${abs.slice(-4)}`)!;
}

/**
 * Overview numbers for the console home page. Each section is present only
 * when the caller may see that area.
 */
@ApiTags('system')
@ApiErrorResponses()
@Controller('dashboard')
export class DashboardController {
  constructor(
    @Inject(DATABASE) private readonly db: Database,
    private readonly settings: SettingsService,
    private readonly connections: ConnectionsService,
    private readonly webhooks: WebhooksService,
    @Inject(APP_CONFIG) private readonly cfg: AppConfig,
  ) {}

  @Get()
  @ApiOkResponse({ type: DashboardView })
  async overview(@CurrentActor() actor: Actor) {
    const out: Record<string, unknown> = {};
    if (can(actor, 'inventory.read')) out.inventory = await this.inventory();
    if (can(actor, 'orders.read')) out.orders = await this.orders();
    if (can(actor, 'customers.read')) out.customers = await this.customers();
    if (can(actor, 'sync.operate') || can(actor, 'channels.manage')) out.channels = await this.channels(actor);
    if (can(actor, 'webhooks.manage')) out.webhooks = await this.webhooks.health();
    if (can(actor, 'settings.manage')) {
      const warnings: string[] = [];
      if (secretKeyWarning(this.cfg.secretKey)) warnings.push('secret_key_placeholder');
      out.system = { warnings };
    }
    // Like /stats (catalog.read), the overview answers 403 when the caller
    // holds none of the permissions its sections need — never an empty 200.
    if (Object.keys(out).length === 0) {
      throw new ApiError(HttpStatus.FORBIDDEN, 'forbidden', 'Missing permission', {
        missing: ['inventory.read', 'orders.read', 'customers.read', 'sync.operate', 'channels.manage', 'webhooks.manage', 'settings.manage'],
      });
    }
    return out;
  }

  private async inventory() {
    const totals = await this.db
      .selectFrom('inventory_levels')
      .select([
        (eb) => eb.fn.coalesce(eb.fn.sum<number>('available'), sql<number>`0`).as('available'),
        (eb) => eb.fn.coalesce(eb.fn.sum<number>('incoming'), sql<number>`0`).as('incoming'),
        (eb) => eb.fn.coalesce(eb.fn.sum<number>('committed'), sql<number>`0`).as('committed'),
      ])
      .executeTakeFirstOrThrow();
    // Active, tracked SKUs whose total available stock is zero or less.
    const out = await sql<{ n: number }>`
      SELECT COUNT(*) AS n FROM inventory_items i
      JOIN variants v ON v.id = i.variant_id AND v.status = 'active'
      WHERE i.tracked = 1
        AND COALESCE((SELECT SUM(l.available) FROM inventory_levels l WHERE l.inventory_item_id = i.id), 0) <= 0`.execute(this.db);
    return {
      available: Number(totals.available),
      committed: Number(totals.committed),
      incoming: Number(totals.incoming),
      outOfStockSkus: Number(out.rows[0]?.n ?? 0),
    };
  }

  private async orders() {
    const { timezone } = await this.settings.get();
    const dayOf = new Intl.DateTimeFormat('en-CA', { timeZone: timezone, year: 'numeric', month: '2-digit', day: '2-digit' });
    const days: Array<{ date: string; orders: number; revenue: Record<string, string> }> = [];
    for (let i = DAYS - 1; i >= 0; i--) {
      days.push({ date: dayOf.format(new Date(Date.now() - i * 86400_000)), orders: 0, revenue: {} });
    }
    const rows = await this.db
      .selectFrom('orders')
      .select(['placed_at', 'currency', 'total_price', 'cancelled_at'])
      .where('placed_at', '>=', new Date(Date.now() - (DAYS + 1) * 86400_000))
      .execute();
    for (const r of rows) {
      const d = days.find((x) => x.date === dayOf.format(r.placed_at));
      if (!d || r.cancelled_at) continue;
      d.orders++;
      d.revenue[r.currency] = addMoney(d.revenue[r.currency] ?? '0', String(r.total_price));
    }
    const count = (q: Promise<{ n: number | string }>) => q.then((r) => Number(r.n));
    const [toFulfill, problems] = await Promise.all([
      count(
        this.db
          .selectFrom('orders')
          .select((eb) => eb.fn.countAll<number>().as('n'))
          .where('cancelled_at', 'is', null)
          .where('fulfillment_status', '!=', 'fulfilled')
          .executeTakeFirstOrThrow(),
      ),
      count(
        this.db
          .selectFrom('orders')
          .select((eb) => eb.fn.countAll<number>().as('n'))
          .where((eb) => eb.or([eb('has_unmatched_lines', '=', 1), eb('inventory_error', 'is not', null)]))
          .executeTakeFirstOrThrow(),
      ),
    ]);
    const recent = await this.db
      .selectFrom('orders')
      .innerJoin('channel_connections as c', 'c.id', 'orders.connection_id')
      .select([
        'orders.id',
        'orders.name',
        'orders.customer_name',
        'orders.total_price',
        'orders.currency',
        'orders.fulfillment_status',
        'orders.cancelled_at',
        'orders.placed_at',
        'c.name as connection_name',
      ])
      .orderBy('orders.placed_at', 'desc')
      .limit(8)
      .execute();
    return {
      timezone,
      days,
      toFulfill,
      problems,
      recent: recent.map((o) => ({
        id: o.id,
        name: o.name,
        customerName: o.customer_name,
        totalPrice: formatMoney(o.total_price)!,
        currency: o.currency,
        fulfillmentStatus: o.fulfillment_status,
        cancelled: !!o.cancelled_at,
        placedAt: o.placed_at,
        store: o.connection_name,
      })),
    };
  }

  private async customers() {
    const [all, recent] = await Promise.all([
      this.db.selectFrom('customers').select((eb) => eb.fn.countAll<number>().as('n')).executeTakeFirstOrThrow(),
      this.db
        .selectFrom('customers')
        .select((eb) => eb.fn.countAll<number>().as('n'))
        .where('created_at', '>=', new Date(Date.now() - 30 * 86400_000))
        .executeTakeFirstOrThrow(),
    ]);
    return { total: Number(all.n), new30d: Number(recent.n) };
  }

  private async channels(actor: Actor) {
    const rows = await this.db
      .selectFrom('channel_connections')
      .selectAll()
      .where('archived_at', 'is', null)
      .orderBy('name')
      .execute();
    const conflicts = await this.db
      .selectFrom('sync_conflicts')
      .select(['connection_id', (eb) => eb.fn.countAll<number>().as('n')])
      .where('status', '=', 'open')
      .groupBy('connection_id')
      .execute();
    const failed = await this.db
      .selectFrom('jobs')
      .select(['connection_id', (eb) => eb.fn.countAll<number>().as('n')])
      .where('type', 'like', 'sync.%')
      .where('status', '=', 'failed')
      .where('created_at', '>', new Date(Date.now() - 7 * 86400_000))
      .groupBy('connection_id')
      .execute();
    const out = [];
    for (const c of rows) {
      if (!(await this.connections.canSee(actor, c.id))) continue;
      out.push({
        id: c.id,
        name: c.name,
        platform: c.platform,
        status: c.status,
        lastOrderPullAt: c.last_order_pull_at,
        lastTestOk: c.last_test_ok === null ? null : c.last_test_ok === 1,
        openConflicts: Number(conflicts.find((x) => x.connection_id === c.id)?.n ?? 0),
        failedJobs7d: Number(failed.find((x) => x.connection_id === c.id)?.n ?? 0),
      });
    }
    return out;
  }
}

@Module({
  imports: [ChannelsModule, WebhooksModule],
  controllers: [DashboardController],
})
export class DashboardModule {}
