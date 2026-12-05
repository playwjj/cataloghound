<script setup lang="ts">
import { onMounted, reactive, ref } from 'vue';
import { useRoute } from 'vue-router';
import { api, type Page } from '../api';
import { fmtDate } from '../format';
import { t } from '../i18n';
import { can } from '../session';
import MovementDialog from '../components/MovementDialog.vue';

const route = useRoute();
const q = reactive({
  q: (route.query.q as string) ?? '',
  locationId: '',
  availableBelow: route.query.availableBelow ? Number(route.query.availableBelow) : (undefined as number | undefined),
  page: 1,
  pageSize: 50,
});
const page = ref<Page<any>>({ data: [], page: 1, pageSize: 50, total: 0 });
const locations = ref<any[]>([]);
const moveOpen = ref(false);
const preset = reactive({ sku: '', locationId: '' });
const detail = ref<any>(null);
const detailMovements = ref<any[]>([]);
const verify = ref<{ ok: boolean; checkedLevels: number; mismatches: unknown[] } | null>(null);

async function load() {
  page.value = await api.get('/inventory/levels', q);
}
function search() {
  q.page = 1;
  load();
}
function record(sku = '', locationId = '') {
  Object.assign(preset, { sku, locationId });
  moveOpen.value = true;
}
async function openSku(sku: string) {
  const [d, m] = await Promise.all([
    api.get(`/inventory/skus/${encodeURIComponent(sku)}`),
    api.get('/inventory/movements', { sku, pageSize: 20 }),
  ]);
  detail.value = d;
  detailMovements.value = m.data;
}
async function afterMove() {
  await load();
  if (detail.value) await openSku(detail.value.sku);
}
async function runVerify() {
  verify.value = await api.get('/inventory/verify');
}
const locName = (id: string) => locations.value.find((l) => l.id === id)?.name ?? id;

onMounted(async () => {
  locations.value = await api.getAll('/locations');
  await load();
  if (route.query.q) openSku(route.query.q as string).catch(() => {});
});
</script>

<template>
  <div>
    <div class="page-header">
      <h2>{{ t('Inventory') }}</h2>
      <div class="toolbar">
        <el-button @click="runVerify">{{ t('Verify against ledger') }}</el-button>
        <el-button v-if="can('inventory.write')" type="primary" :disabled="!locations.length" @click="record()">
          {{ t('Record movement') }}
        </el-button>
      </div>
    </div>
    <el-alert v-if="!locations.length" type="info" :closable="false" style="margin-bottom: 12px">
      {{ t('Create a location first.') }} <router-link to="/locations">{{ t('Locations') }}</router-link>
    </el-alert>
    <el-alert
      v-if="verify"
      :type="verify.ok ? 'success' : 'error'"
      :title="verify.ok ? t('All {n} levels match the ledger', { n: verify.checkedLevels }) : t('{n} levels do not match the ledger', { n: verify.mismatches.length })"
      style="margin-bottom: 12px"
      @close="verify = null"
    />
    <el-card shadow="never">
      <div class="toolbar" style="margin-bottom: 12px">
        <el-input v-model="q.q" :placeholder="t('SKU, product name or code')" clearable style="width: 260px" @keyup.enter="search" @clear="search" />
        <el-select v-model="q.locationId" :placeholder="t('Location')" clearable style="width: 180px" @change="search">
          <el-option v-for="l in locations" :key="l.id" :label="l.name" :value="l.id" />
        </el-select>
        <el-input-number v-model="q.availableBelow" :placeholder="t('Available below')" controls-position="right" style="width: 170px" @change="search" />
        <el-button @click="search">{{ t('Search') }}</el-button>
      </div>
      <el-table :data="page.data">
        <el-table-column label="SKU" width="170">
          <template #default="{ row }"><el-button link class="mono" @click="openSku(row.sku)">{{ row.sku }}</el-button></template>
        </el-table-column>
        <el-table-column :label="t('Product')" min-width="180">
          <template #default="{ row }">
            <router-link :to="`/products/${row.product.id}`">{{ row.product.name }}</router-link>
            <span class="muted"> · {{ row.variantTitle }}</span>
          </template>
        </el-table-column>
        <el-table-column :label="t('Location')" width="140"><template #default="{ row }">{{ row.location.name }}</template></el-table-column>
        <el-table-column :label="t('Available')" width="100" align="right">
          <template #default="{ row }"><b :style="{ color: row.available < 0 ? '#f56c6c' : undefined }">{{ row.available }}</b></template>
        </el-table-column>
        <el-table-column :label="t('On hand')" prop="onHand" width="90" align="right" />
        <el-table-column :label="t('Committed')" prop="committed" width="100" align="right" />
        <el-table-column :label="t('Unavailable')" prop="unavailable" width="100" align="right" />
        <el-table-column :label="t('Incoming')" prop="incoming" width="90" align="right" />
        <el-table-column v-if="can('inventory.write')" width="90">
          <template #default="{ row }"><el-button link @click="record(row.sku, row.location.id)">{{ t('Move') }}</el-button></template>
        </el-table-column>
      </el-table>
      <el-empty v-if="!page.data.length" :description="t('No stock recorded yet')" />
      <div class="pager">
        <el-pagination v-model:current-page="q.page" :page-size="q.pageSize" :total="page.total" layout="total, prev, pager, next" @current-change="load" />
      </div>
    </el-card>

    <el-drawer :model-value="!!detail" :title="detail?.sku" size="560px" @close="detail = null">
      <template v-if="detail">
        <el-descriptions :column="5" border size="small" direction="vertical">
          <el-descriptions-item :label="t('Available')">{{ detail.totals.available }}</el-descriptions-item>
          <el-descriptions-item :label="t('On hand')">{{ detail.totals.onHand }}</el-descriptions-item>
          <el-descriptions-item :label="t('Committed')">{{ detail.totals.committed }}</el-descriptions-item>
          <el-descriptions-item :label="t('Unavailable')">{{ detail.totals.unavailable }}</el-descriptions-item>
          <el-descriptions-item :label="t('Incoming')">{{ detail.totals.incoming }}</el-descriptions-item>
        </el-descriptions>
        <h4>{{ t('By location') }}</h4>
        <el-table :data="detail.locations" size="small">
          <el-table-column :label="t('Location')"><template #default="{ row }">{{ row.location.name }}</template></el-table-column>
          <el-table-column :label="t('Available')" prop="available" align="right" />
          <el-table-column :label="t('On hand')" prop="onHand" align="right" />
          <el-table-column :label="t('Committed')" prop="committed" align="right" />
          <el-table-column :label="t('Incoming')" prop="incoming" align="right" />
        </el-table>
        <h4>{{ t('Recent movements') }}</h4>
        <el-timeline>
          <el-timeline-item v-for="m in detailMovements" :key="m.id" :timestamp="fmtDate(m.createdAt)">
            <b>{{ t(`action.${m.action}`) }}</b> · {{ t(`reason.${m.reason}`) }} · {{ m.actor.name }}
            <span v-if="m.reference" class="muted"> · {{ m.reference.type }} {{ m.reference.id }}</span>
            <div v-for="(c, i) in m.changes.filter((c: any) => c.sku === detail.sku)" :key="i" class="muted">
              {{ locName(c.locationId) }} · {{ t(c.state) }} {{ c.delta > 0 ? '+' : '' }}{{ c.delta }} → {{ c.quantityAfter }}
            </div>
            <div v-if="m.note" class="muted">{{ m.note }}</div>
          </el-timeline-item>
        </el-timeline>
      </template>
    </el-drawer>

    <MovementDialog v-model="moveOpen" :locations="locations" :sku="preset.sku" :location-id="preset.locationId" @done="afterMove" />
  </div>
</template>
