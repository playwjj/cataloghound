<script setup lang="ts">
import { onMounted, reactive, ref } from 'vue';
import { useRoute } from 'vue-router';
import { api, type Page } from '../api';
import { fmtDate } from '../format';
import { t } from '../i18n';
import { REVIEW_STATUSES, reviewLabel, reviewTag } from '../review';

const route = useRoute();
const q = reactive({
  q: '',
  connectionId: '',
  customerId: (route.query.customerId as string) ?? '',
  fulfillmentStatus: (route.query.fulfillmentStatus as string) ?? '',
  problems: route.query.problems === 'true',
  shipmentFailed: route.query.shipmentFailed === 'true',
  reviewStatus: (route.query.reviewStatus as string) ?? '',
  page: 1,
  pageSize: 30,
});
const page = ref<Page<any>>({ data: [], page: 1, pageSize: 30, total: 0 });
const connections = ref<any[]>([]);
const FULFILLMENT = ['unfulfilled', 'partially_fulfilled', 'fulfilled'];

async function load() {
  page.value = await api.get('/orders', { ...q, problems: q.problems || undefined, shipmentFailed: q.shipmentFailed || undefined });
}
function search() {
  q.page = 1;
  load();
}

function fulfillmentTag(s: string) {
  return s === 'fulfilled' ? 'success' : s === 'partially_fulfilled' ? 'warning' : 'info';
}

onMounted(async () => {
  connections.value = await api.getAll('/channels/connections', { includeArchived: true }).catch(() => []);
  load();
});
</script>

<template>
  <div>
    <div class="page-header">
      <h2>{{ t('Orders') }}</h2>
      <div class="toolbar">
        <el-input v-model="q.q" :placeholder="t('Order, customer or SKU')" clearable style="width: 200px" @keyup.enter="search" @clear="search" />
        <el-select v-model="q.connectionId" :placeholder="t('Store')" clearable style="width: 160px" @change="search">
          <el-option v-for="c in connections" :key="c.id" :label="c.name" :value="c.id" />
        </el-select>
        <el-select v-model="q.fulfillmentStatus" :placeholder="t('Fulfillment')" clearable style="width: 160px" @change="search">
          <el-option v-for="s in FULFILLMENT" :key="s" :label="t(`fulfillment.${s}`)" :value="s" />
        </el-select>
        <el-select v-model="q.reviewStatus" :placeholder="t('Review')" clearable style="width: 150px" @change="search">
          <el-option v-for="s in REVIEW_STATUSES" :key="s" :label="reviewLabel(s)" :value="s" />
        </el-select>
        <el-checkbox v-model="q.problems" @change="search">{{ t('Needs attention') }}</el-checkbox>
        <el-tag v-if="q.shipmentFailed" type="danger" closable @close="(q.shipmentFailed = false), search()">{{ t('Shipment failed') }}</el-tag>
        <el-tag v-if="q.customerId" closable @close="(q.customerId = ''), search()">{{ t('One customer') }}</el-tag>
      </div>
    </div>
    <el-card shadow="never">
      <p class="muted">{{ t('Orders are pulled from your stores. Their lines reserve, ship and release library stock automatically.') }}</p>
      <el-table :data="page.data" @row-click="(r: any) => $router.push(`/orders/${r.id}`)" style="cursor: pointer">
        <template #empty>
          <el-empty :description="t('No orders here. Orders come in from connected stores when order pulling is on in the channel settings.')" :image-size="70"><el-button @click="$router.push('/channels')">{{ t('Open channels') }}</el-button></el-empty>
        </template>
        <el-table-column :label="t('Order')" width="130">
          <template #default="{ row }"><b>{{ row.name }}</b></template>
        </el-table-column>
        <el-table-column :label="t('Store')" width="150"><template #default="{ row }">{{ row.connection?.name }}</template></el-table-column>
        <el-table-column :label="t('Placed')" width="160"><template #default="{ row }">{{ fmtDate(row.placedAt) }}</template></el-table-column>
        <el-table-column :label="t('Customer')" min-width="160">
          <template #default="{ row }">{{ row.customerName }}<div class="muted">{{ row.email }}</div></template>
        </el-table-column>
        <el-table-column :label="t('Total')" width="130" align="right">
          <template #default="{ row }">{{ row.totalPrice }} {{ row.currency }}</template>
        </el-table-column>
        <el-table-column :label="t('Payment')" width="130"><template #default="{ row }">{{ t(`financial.${row.financialStatus}`) }}</template></el-table-column>
        <el-table-column :label="t('Fulfillment')" width="160">
          <template #default="{ row }">
            <el-tag v-if="row.cancelledAt" type="danger" size="small">{{ t('Cancelled') }}</el-tag>
            <el-tag v-else :type="fulfillmentTag(row.fulfillmentStatus)" size="small">{{ t(`fulfillment.${row.fulfillmentStatus}`) }}</el-tag>
          </template>
        </el-table-column>
        <el-table-column :label="t('Review')" width="120">
          <template #default="{ row }">
            <el-tooltip v-if="row.reviewReasons?.length" :content="row.reviewReasons.map((r: any) => r.message).join('; ')">
              <el-tag :type="reviewTag(row.reviewStatus)" size="small">{{ reviewLabel(row.reviewStatus) }}</el-tag>
            </el-tooltip>
            <el-tag v-else :type="reviewTag(row.reviewStatus)" size="small">{{ reviewLabel(row.reviewStatus) }}</el-tag>
          </template>
        </el-table-column>
        <el-table-column width="150">
          <template #default="{ row }">
            <el-tag v-if="row.hasUnmatchedLines" type="warning" size="small">{{ t('Unknown SKU') }}</el-tag>
            <el-tag v-if="row.inventoryError" type="danger" size="small">{{ t('Stock error') }}</el-tag>
          </template>
        </el-table-column>
      </el-table>
      <div class="pager">
        <el-pagination v-model:current-page="q.page" :page-size="q.pageSize" :total="page.total" layout="total, prev, pager, next" @current-change="load" />
      </div>
    </el-card>
  </div>
</template>
