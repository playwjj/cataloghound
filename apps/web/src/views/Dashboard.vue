<script setup lang="ts">
import { computed, onMounted, ref } from 'vue';
import { api } from '../api';
import { display, fmtDate } from '../format';
import { t } from '../i18n';
import { can } from '../session';
import Onboarding from '../components/Onboarding.vue';

const stats = ref<Record<string, number> | null>(null);
const d = ref<any>(null);

onMounted(async () => {
  const [s, o] = await Promise.all([
    can('catalog.read') ? api.get('/stats') : Promise.resolve(null),
    // 403 when the user has no dashboard section at all: render counts only.
    api.get('/dashboard').catch(() => null),
  ]);
  stats.value = s;
  d.value = o;
});

const tiles = [
  { key: 'products', label: 'Products', to: '/products' },
  { key: 'published', label: 'Published', to: '/products?status=published' },
  { key: 'withUnpublishedChanges', label: 'Unpublished changes', to: '/products?hasUnpublishedChanges=true' },
  { key: 'skus', label: 'Active SKUs', to: '/products' },
  { key: 'categories', label: 'Categories', to: '/categories' },
  { key: 'averageCompleteness', label: 'Average completeness', to: '/products?sort=completeness', suffix: '%' },
];

/** Currency shown in the order chart: the default one if present, else the busiest. */
const chartCurrency = computed(() => {
  const days = d.value?.orders?.days ?? [];
  const seen = new Map<string, number>();
  for (const day of days) for (const c of Object.keys(day.revenue)) seen.set(c, (seen.get(c) ?? 0) + 1);
  if (seen.has(display.defaultCurrency)) return display.defaultCurrency;
  return [...seen].sort((a, b) => b[1] - a[1])[0]?.[0] ?? display.defaultCurrency;
});
const maxOrders = computed(() => Math.max(1, ...(d.value?.orders?.days ?? []).map((x: any) => x.orders)));
const totals = computed(() => {
  const days = d.value?.orders?.days ?? [];
  const orders = days.reduce((s: number, x: any) => s + x.orders, 0);
  const revenue = days.reduce((s: number, x: any) => s + Number(x.revenue[chartCurrency.value] ?? 0), 0);
  return { orders, revenue: revenue.toFixed(2) };
});
const shortDate = (iso: string) => iso.slice(5).replace('-', '/');
</script>

<template>
  <div>
    <div class="page-header"><h2>{{ t('Dashboard') }}</h2></div>

    <Onboarding :stats="stats" />

    <el-alert
      v-if="d?.system?.warnings.includes('secret_key_placeholder')"
      type="error"
      show-icon
      :closable="false"
      class="block"
      :title="t('SECRET_KEY is still the example value')"
      :description="t('Anyone can read that value, so stored store credentials are not protected. Set SECRET_KEY in .env to the output of openssl rand -base64 48 and restart, then enter store credentials again.')"
    />

    <el-row v-if="stats" :gutter="16">
      <el-col v-for="tile in tiles" :key="tile.key" :xs="12" :sm="8" :lg="4">
        <router-link :to="tile.to" class="tile-link">
          <el-card shadow="hover" class="tile">
            <div class="muted">{{ t(tile.label) }}</div>
            <div class="num">{{ stats[tile.key] }}{{ tile.suffix ?? '' }}</div>
          </el-card>
        </router-link>
      </el-col>
    </el-row>

    <el-row v-if="d" :gutter="16">
      <el-col v-if="d.orders" :xs="24" :lg="16">
        <el-card shadow="never" class="block">
          <template #header>
            <div class="card-head">
              <span>{{ t('Orders, last 14 days') }}</span>
              <span class="muted">{{ totals.orders }} {{ t('orders') }} · {{ totals.revenue }} {{ chartCurrency }}</span>
            </div>
          </template>
          <div class="chart" role="img" :aria-label="t('Orders per day')">
            <div v-for="day in d.orders.days" :key="day.date" class="bar-col">
              <el-tooltip :content="`${day.date}: ${day.orders} · ${day.revenue[chartCurrency] ?? '0.00'} ${chartCurrency}`" placement="top">
                <div class="bar-wrap">
                  <div class="bar" :style="{ height: `${(day.orders / maxOrders) * 100}%` }" />
                </div>
              </el-tooltip>
              <div class="bar-label">{{ shortDate(day.date) }}</div>
            </div>
          </div>
          <div class="kpis">
            <router-link to="/orders?fulfillmentStatus=unfulfilled" class="kpi">
              <div class="muted">{{ t('To fulfill') }}</div>
              <div class="num small">{{ d.orders.toFulfill }}</div>
            </router-link>
            <router-link to="/orders?problems=true" class="kpi">
              <div class="muted">{{ t('Needs attention') }}</div>
              <div class="num small" :class="{ bad: d.orders.problems }">{{ d.orders.problems }}</div>
            </router-link>
            <router-link v-if="d.customers" to="/customers" class="kpi">
              <div class="muted">{{ t('Customers') }}</div>
              <div class="num small">{{ d.customers.total }}<span class="muted delta"> +{{ d.customers.new30d }} / 30d</span></div>
            </router-link>
          </div>
        </el-card>
        <el-card shadow="never" class="block" :header="t('Recent orders')">
          <el-empty v-if="!d.orders.recent.length" :image-size="60" :description="t('No orders yet')" />
          <el-table v-else :data="d.orders.recent" size="small" style="cursor: pointer" @row-click="(r: any) => $router.push(`/orders/${r.id}`)">
            <el-table-column :label="t('Order')" width="110"><template #default="{ row }"><b>{{ row.name }}</b></template></el-table-column>
            <el-table-column :label="t('Store')" prop="store" min-width="120" />
            <el-table-column :label="t('Customer')" min-width="140"><template #default="{ row }">{{ row.customerName ?? '—' }}</template></el-table-column>
            <el-table-column :label="t('Placed')" width="150"><template #default="{ row }">{{ fmtDate(row.placedAt) }}</template></el-table-column>
            <el-table-column :label="t('Total')" width="120" align="right"><template #default="{ row }">{{ row.totalPrice }} {{ row.currency }}</template></el-table-column>
            <el-table-column width="120">
              <template #default="{ row }">
                <el-tag v-if="row.cancelled" type="danger" size="small">{{ t('Cancelled') }}</el-tag>
                <span v-else class="muted">{{ t(`fulfillment.${row.fulfillmentStatus}`) }}</span>
              </template>
            </el-table-column>
          </el-table>
        </el-card>
      </el-col>

      <el-col :xs="24" :lg="d.orders ? 8 : 24">
        <el-card v-if="d.inventory" shadow="never" class="block" :header="t('Stock')">
          <div class="kpis column">
            <router-link to="/inventory" class="kpi">
              <div class="muted">{{ t('Available units') }}</div>
              <div class="num small">{{ d.inventory.available }}</div>
            </router-link>
            <div class="kpi">
              <div class="muted">{{ t('Reserved by orders') }}</div>
              <div class="num small">{{ d.inventory.committed }}</div>
            </div>
            <router-link to="/inventory?availableBelow=1" class="kpi">
              <div class="muted">{{ t('Out-of-stock SKUs') }}</div>
              <div class="num small" :class="{ bad: d.inventory.outOfStockSkus }">{{ d.inventory.outOfStockSkus }}</div>
            </router-link>
          </div>
        </el-card>

        <el-card v-if="d.channels" shadow="never" class="block" :header="t('Stores')">
          <el-empty v-if="!d.channels.length" :image-size="50" :description="t('No stores connected yet')" />
          <router-link v-for="c in d.channels" :key="c.id" :to="`/channels/${c.id}`" class="store">
            <div>
              <b>{{ c.name }}</b>
              <el-tag v-if="c.status !== 'active'" size="small" type="warning" style="margin-left: 6px">{{ t('Disabled') }}</el-tag>
              <div class="muted small">{{ t('Last order pull') }}: {{ c.lastOrderPullAt ? fmtDate(c.lastOrderPullAt) : t('never') }}</div>
            </div>
            <div class="store-flags">
              <el-tag v-if="c.openConflicts" size="small" type="warning">{{ t('{n} conflicts', { n: c.openConflicts }) }}</el-tag>
              <el-tag v-if="c.failedJobs7d" size="small" type="danger">{{ t('{n} failed jobs', { n: c.failedJobs7d }) }}</el-tag>
              <el-tag v-if="!c.openConflicts && !c.failedJobs7d" size="small" type="success">{{ t('OK') }}</el-tag>
            </div>
          </router-link>
        </el-card>

        <el-card v-if="d.webhooks" shadow="never" class="block" :header="t('Webhooks')">
          <router-link to="/webhooks" class="kpis">
            <div class="kpi">
              <div class="muted">{{ t('Active') }}</div>
              <div class="num small">{{ d.webhooks.active }}</div>
            </div>
            <div class="kpi">
              <div class="muted">{{ t('Disabled') }}</div>
              <div class="num small" :class="{ bad: d.webhooks.disabled }">{{ d.webhooks.disabled }}</div>
            </div>
            <div class="kpi">
              <div class="muted">{{ t('Failed, 7 days') }}</div>
              <div class="num small" :class="{ bad: d.webhooks.failedDeliveries7d }">{{ d.webhooks.failedDeliveries7d }}</div>
            </div>
          </router-link>
        </el-card>
      </el-col>
    </el-row>

    <el-empty v-if="!stats && d && !Object.keys(d).length" :description="t('Welcome to CatalogHound')" />
  </div>
</template>

<style scoped>
.tile,
.block {
  margin-bottom: 16px;
}
.tile-link,
.kpi,
.store,
a.kpis {
  text-decoration: none;
  color: inherit;
}
.num {
  font-size: 28px;
  font-weight: 600;
  margin-top: 6px;
  font-variant-numeric: tabular-nums;
}
.num.small {
  font-size: 22px;
}
.num.bad {
  color: var(--el-color-danger);
}
.delta {
  font-size: 12px;
  font-weight: 400;
}
.card-head {
  display: flex;
  justify-content: space-between;
}
.chart {
  display: flex;
  align-items: flex-end;
  gap: 6px;
  height: 160px;
}
.bar-col {
  flex: 1;
  display: flex;
  flex-direction: column;
  height: 100%;
}
.bar-wrap {
  flex: 1;
  display: flex;
  align-items: flex-end;
}
.bar {
  width: 100%;
  min-height: 2px;
  background: var(--el-color-primary);
  border-radius: 3px 3px 0 0;
}
.bar-label {
  font-size: 11px;
  color: var(--el-text-color-secondary);
  text-align: center;
  margin-top: 4px;
  font-variant-numeric: tabular-nums;
}
.kpis {
  display: flex;
  gap: 24px;
  margin-top: 16px;
}
.kpis.column {
  flex-direction: column;
  gap: 12px;
  margin-top: 0;
}
.store {
  display: flex;
  justify-content: space-between;
  align-items: center;
  padding: 8px 0;
  border-bottom: 1px solid var(--el-border-color-lighter);
}
.store:last-child {
  border-bottom: none;
}
.store-flags {
  display: flex;
  gap: 4px;
}
.small {
  font-size: 12px;
}
</style>
