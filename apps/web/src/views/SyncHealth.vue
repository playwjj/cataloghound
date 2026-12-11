<script setup lang="ts">
import { onMounted, ref } from 'vue';
import { ElMessage } from 'element-plus';
import { api } from '../api';
import { showError } from '../errors';
import { fmtDate } from '../format';
import { t } from '../i18n';
import { jobTypeLabel } from '../jobs';
import { can } from '../session';

/**
 * Sync health (v3.2): per store connection, how its sync jobs went, why they
 * failed, what is waiting (conflicts, shipments, blocked products) and whether
 * the store / connector answers; failed work can be retried from here.
 */
const days = ref(7);
const data = ref<any[]>([]);
// true until the first load: no empty state flashes before the data arrives.
const loading = ref(true);
const busy = ref('');

async function load() {
  loading.value = true;
  try {
    data.value = (await api.get('/sync/health', { days: days.value })).connections;
  } catch (e) {
    showError(e);
  } finally {
    loading.value = false;
  }
}

async function run(key: string, fn: () => Promise<unknown>, ok: string) {
  busy.value = key;
  try {
    await fn();
    ElMessage.success(ok);
    load();
  } catch (e) {
    showError(e);
  } finally {
    busy.value = '';
  }
}
const retryJob = (id: string) => run(`job:${id}`, () => api.post(`/jobs/${id}/retry`), t('Job queued again'));
const retryShipment = (s: any) => run(`ship:${s.fulfillmentId}`, () => api.post(`/orders/${s.orderId}/fulfillments/${s.fulfillmentId}/retry`), t('Shipment sent again'));
const test = (c: any) => run(`test:${c.connectionId}`, () => api.post(`/channels/connections/${c.connectionId}/test`), t('Connection tested'));

const stateTag = (s: string) => ({ healthy: 'success', attention: 'warning', failing: 'danger', disabled: 'info' })[s] ?? 'info';
const rateColor = (r: number | null) => (r === null ? '#c0c4cc' : r >= 95 ? '#67c23a' : r >= 80 ? '#e6a23c' : '#f56c6c');

onMounted(load);
</script>

<template>
  <div>
    <div class="page-header">
      <h2>{{ t('Sync health') }}</h2>
      <div class="toolbar">
        <el-radio-group v-model="days" size="small" @change="load">
          <el-radio-button :value="1">{{ t('24 hours') }}</el-radio-button>
          <el-radio-button :value="7">{{ t('7 days') }}</el-radio-button>
          <el-radio-button :value="30">{{ t('30 days') }}</el-radio-button>
        </el-radio-group>
        <el-button size="small" :loading="loading" @click="load">{{ t('Refresh') }}</el-button>
      </div>
    </div>

    <el-empty v-if="!loading && !data.length" :description="t('No store connections yet.')">
      <el-button type="primary" @click="$router.push('/channels')">{{ t('Connect a store') }}</el-button>
    </el-empty>

    <div v-loading="loading" class="cards">
      <el-card v-for="c in data" :key="c.connectionId" shadow="never" class="conn">
        <template #header>
          <div class="conn-head">
            <div>
              <router-link :to="`/channels/${c.connectionId}`" class="conn-name">{{ c.name }}</router-link>
              <span class="muted"> · {{ c.displayName }}</span>
            </div>
            <el-tag :type="stateTag(c.state)">{{ t(`health.${c.state}`) }}</el-tag>
          </div>
        </template>

        <div class="stats">
          <div class="stat">
            <el-progress type="circle" :width="64" :stroke-width="7" :percentage="c.jobs.successRate ?? 0" :color="rateColor(c.jobs.successRate)">
              <template #default>
                <span class="rate">{{ c.jobs.successRate === null ? '—' : `${c.jobs.successRate}%` }}</span>
              </template>
            </el-progress>
            <div class="muted small">{{ t('{ok} of {n} jobs succeeded', { ok: c.jobs.succeeded, n: c.jobs.total - c.jobs.running }) }}</div>
          </div>
          <div class="facts">
            <div>
              <span class="muted">{{ t('Store answers') }}:</span>{{ ' ' }}
              <template v-if="c.lastTest.ok === null">{{ t('not tested yet') }}</template>
              <el-tag v-else size="small" :type="c.lastTest.ok ? 'success' : 'danger'">{{ c.lastTest.ok ? t('yes') : t('no') }}</el-tag>
              <span v-if="c.lastTest.at" class="muted small"> {{ fmtDate(c.lastTest.at) }}</span>
              <el-button v-if="can('channels.manage') || can('sync.operate')" link type="primary" size="small" :loading="busy === `test:${c.connectionId}`" @click="test(c)">
                {{ t('Test now') }}
              </el-button>
              <div v-if="c.lastTest.ok === false && c.lastTest.message" class="error small">{{ c.lastTest.message }}</div>
            </div>
            <div v-if="c.connector">
              <span class="muted">{{ t('Connector') }}:</span> {{ c.connector.displayName ?? c.connector.platform ?? '—' }}
              <span class="muted small">· {{ t('protocol {v}', { v: c.connector.protocol ?? '?' }) }} · {{ c.connector.capabilities.length }} {{ t('capabilities') }}</span>
            </div>
            <div><span class="muted">{{ t('Last successful job') }}:</span> {{ c.lastSuccessAt ? fmtDate(c.lastSuccessAt) : '—' }}</div>
            <div v-if="c.capabilities.includes('order.pull')"><span class="muted">{{ t('Orders last pulled') }}:</span> {{ c.lastOrderPullAt ? fmtDate(c.lastOrderPullAt) : '—' }}</div>
            <div v-if="c.jobs.running"><span class="muted">{{ t('Running now') }}:</span> {{ c.jobs.running }}</div>
          </div>
        </div>

        <div class="waiting">
          <router-link :to="`/sync/conflicts?connectionId=${c.connectionId}`" class="pill" :class="{ warn: c.openConflicts }">
            <b>{{ c.openConflicts }}</b> {{ t('open conflicts') }}
          </router-link>
          <router-link :to="`/products?readinessConnectionId=${c.connectionId}&readiness=blocked`" class="pill" :class="{ warn: c.blockedProducts }">
            <b>{{ c.blockedProducts }}</b> {{ t('products not ready') }}
          </router-link>
          <span class="pill" :class="{ warn: c.failedShipments }"><b>{{ c.failedShipments }}</b> {{ t('failed shipments') }}</span>
        </div>

        <template v-if="c.failureReasons.length">
          <h4>{{ t('Why jobs failed') }}</h4>
          <div v-for="r in c.failureReasons" :key="r.reason" class="reason">
            <el-tag size="small" type="danger" effect="plain">{{ r.count }}×</el-tag>
            <span class="reason-text">{{ r.reason }}</span>
            <span class="muted small">{{ r.jobTypes.map(jobTypeLabel).join(', ') }} · {{ fmtDate(r.lastAt) }}</span>
          </div>
        </template>

        <template v-if="c.failedJobs.length">
          <h4>{{ t('Failed jobs') }}</h4>
          <div v-for="j in c.failedJobs" :key="j.id" class="row-line">
            <router-link :to="`/jobs?id=${j.id}`">{{ jobTypeLabel(j.type) }}</router-link>
            <span class="muted small">{{ fmtDate(j.at) }}</span>
            <span class="error small ellipsis" :title="j.error">{{ j.error }}</span>
            <el-button v-if="can('sync.operate')" size="small" link type="primary" :loading="busy === `job:${j.id}`" @click="retryJob(j.id)">{{ t('Retry') }}</el-button>
          </div>
        </template>

        <template v-if="c.failedShipmentList?.length">
          <h4>{{ t('Failed shipments') }}</h4>
          <div v-for="s in c.failedShipmentList" :key="s.fulfillmentId" class="row-line">
            <router-link :to="`/orders/${s.orderId}`">{{ s.orderName }}</router-link>
            <span class="muted small">{{ s.trackingNumber ?? '' }} · {{ fmtDate(s.at) }}</span>
            <span class="error small ellipsis" :title="s.error">{{ s.error }}</span>
            <el-button v-if="can('orders.fulfill')" size="small" link type="primary" :loading="busy === `ship:${s.fulfillmentId}`" @click="retryShipment(s)">{{ t('Send again') }}</el-button>
          </div>
        </template>
        <p v-if="!c.failureReasons.length && !c.failedShipmentList?.length && c.state === 'healthy'" class="muted small">{{ t('Nothing failed in this period.') }}</p>
      </el-card>
    </div>
  </div>
</template>

<style scoped>
.cards {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(440px, 1fr));
  gap: 16px;
}
@media (max-width: 768px) {
  .cards {
    grid-template-columns: 1fr;
  }
}
.conn-head {
  display: flex;
  justify-content: space-between;
  align-items: center;
}
.conn-name {
  font-weight: 600;
  font-size: 15px;
}
.stats {
  display: flex;
  gap: 18px;
  align-items: flex-start;
}
.stat {
  text-align: center;
  width: 110px;
  flex: none;
}
.rate {
  font-size: 14px;
  font-weight: 600;
}
.facts {
  line-height: 1.9;
  font-size: 13px;
  min-width: 0;
}
.small {
  font-size: 12px;
}
.error {
  color: var(--el-color-danger);
}
.waiting {
  display: flex;
  gap: 8px;
  flex-wrap: wrap;
  margin: 12px 0 4px;
}
.pill {
  border: 1px solid #e4e7ed;
  border-radius: 14px;
  padding: 2px 10px;
  font-size: 12px;
  color: #606266;
  text-decoration: none;
}
.pill.warn {
  border-color: var(--el-color-warning);
  background: #fdf6ec;
}
h4 {
  margin: 14px 0 6px;
  font-size: 13px;
}
.reason,
.row-line {
  display: flex;
  gap: 8px;
  align-items: baseline;
  font-size: 13px;
  margin: 4px 0;
  min-width: 0;
}
.reason-text {
  flex: 1;
  min-width: 0;
  word-break: break-word;
}
.ellipsis {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
</style>
