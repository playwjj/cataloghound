<script setup lang="ts">
import { onMounted, reactive, ref } from 'vue';
import { useRoute } from 'vue-router';
import { ElMessage, ElMessageBox } from 'element-plus';
import { api, errorText, type Page } from '../api';
import { showError } from '../errors';
import { fmtDate } from '../format';
import { t } from '../i18n';
import { rulesConflictText, sortLabel } from '../collections';
import { can } from '../session';

const route = useRoute();
const operate = can('sync.operate');
const q = reactive({
  status: 'open',
  connectionId: (route.query.connectionId as string) ?? '',
  productId: (route.query.productId as string) ?? '',
  page: 1,
  pageSize: 30,
});
const page = ref<Page<any>>({ data: [], page: 1, pageSize: 30, total: 0 });
const connections = ref<any[]>([]);
const busy = ref('');

const FIELD_LABELS: Record<string, string> = {
  title: 'Name',
  descriptionHtml: 'Description',
  vendor: 'Brand',
  productType: 'Product type',
  price: 'Price',
  compareAtPrice: 'Compare-at price',
  barcode: 'Barcode',
  sortMode: 'Sort products',
  rules: 'Rules',
};
const fieldLabel = (f: string) => (FIELD_LABELS[f] ? t(FIELD_LABELS[f]) : f);
const show = (v: unknown) => (v === null || v === undefined || v === '' ? '—' : String(v));
/** Collection rules and sort orders are stored in a canonical form; show them readably. */
const showValue = (row: any, v: unknown) => {
  if (row.objectType !== 'collection') return show(v);
  if (row.field === 'rules') return rulesConflictText(v);
  if (row.field === 'sortMode') {
    const s = String(v ?? '');
    return s.startsWith('unsupported:') ? t('{v} (store only)', { v: s.slice(12) }) : sortLabel(s);
  }
  return show(v);
};

async function load() {
  page.value = await api.get('/sync/conflicts', q);
}
function search() {
  q.page = 1;
  load();
}

async function resolve(c: any, resolution: 'library' | 'channel') {
  const msg =
    resolution === 'library'
      ? t('Send the library value to {store}? The store value is overwritten on the next push.', { store: c.connection.name })
      : t('Keep the store value and copy it into the library? Product text changes land in the draft and need publishing.');
  try {
    await ElMessageBox.confirm(msg, t('Resolve conflict'), { type: 'warning' });
  } catch {
    return;
  }
  busy.value = c.id;
  try {
    await api.post(`/sync/conflicts/${c.id}/resolve`, { resolution });
    ElMessage.success(t('Resolved'));
    load();
  } catch (e) {
    showError(e);
  } finally {
    busy.value = '';
  }
}

onMounted(async () => {
  connections.value = await api.getAll('/channels/connections');
  load();
});
</script>

<template>
  <div>
    <div class="page-header">
      <h2>{{ t('Sync conflicts') }}</h2>
      <div class="toolbar">
        <el-radio-group v-model="q.status" @change="search">
          <el-radio-button value="open">{{ t('Open') }}</el-radio-button>
          <el-radio-button value="resolved">{{ t('Resolved') }}</el-radio-button>
        </el-radio-group>
        <el-select v-model="q.connectionId" :placeholder="t('Store')" clearable style="width: 180px" @change="search">
          <el-option v-for="c in connections" :key="c.id" :label="c.name" :value="c.id" />
        </el-select>
      </div>
    </div>
    <el-card shadow="never">
      <p class="muted">
        {{ t('A conflict means a field was changed both in the library and in the store since the last sync. Neither side is overwritten until you decide.') }}
      </p>
      <el-table :data="page.data">
        <template #empty>
          <el-empty :description="t('No conflicts. A conflict appears when the store and the library both changed the same field.')" :image-size="70"></el-empty>
        </template>
        <el-table-column :label="t('Product')" min-width="160">
          <template #default="{ row }">
            <template v-if="row.collection">
              <router-link :to="`/collections/${row.collection.id}`">{{ row.collection.title }}</router-link>
              <div class="muted">{{ t('Collection') }} · <span class="mono">{{ row.collection.code }}</span></div>
            </template>
            <template v-else>
              <router-link v-if="row.product" :to="`/products/${row.product.id}`">{{ row.product.name }}</router-link>
              <div class="muted mono">{{ row.product?.code }}<template v-if="row.sku"> · {{ row.sku }}</template></div>
            </template>
          </template>
        </el-table-column>
        <el-table-column :label="t('Store')" width="150"><template #default="{ row }">{{ row.connection.name }}</template></el-table-column>
        <el-table-column :label="t('Field')" width="130"><template #default="{ row }">{{ fieldLabel(row.field) }}</template></el-table-column>
        <el-table-column :label="t('Last synced')" min-width="140">
          <template #default="{ row }"><span class="muted value">{{ showValue(row, row.baseValue) }}</span></template>
        </el-table-column>
        <el-table-column :label="t('Library')" min-width="160">
          <template #default="{ row }"><span class="value">{{ showValue(row, row.libraryValue) }}</span></template>
        </el-table-column>
        <el-table-column :label="t('Store')" min-width="160">
          <template #default="{ row }"><span class="value">{{ showValue(row, row.channelValue) }}</span></template>
        </el-table-column>
        <el-table-column :label="q.status === 'open' ? t('Detected') : t('Resolution')" width="190">
          <template #default="{ row }">
            <template v-if="row.status === 'open'">{{ fmtDate(row.updatedAt) }}</template>
            <template v-else>
              {{ row.resolution === 'library' ? t('Library wins') : t('Store wins') }}
              <div class="muted">{{ row.resolvedBy }} · {{ fmtDate(row.resolvedAt) }}</div>
            </template>
          </template>
        </el-table-column>
        <el-table-column v-if="operate && q.status === 'open'" width="200" fixed="right">
          <template #default="{ row }">
            <el-button size="small" :loading="busy === row.id" @click="resolve(row, 'library')">{{ t('Use library') }}</el-button>
            <el-button size="small" :loading="busy === row.id" @click="resolve(row, 'channel')">{{ t('Use store') }}</el-button>
          </template>
        </el-table-column>
      </el-table>
      <div class="pager">
        <el-pagination v-model:current-page="q.page" :page-size="q.pageSize" :total="page.total" layout="total, prev, pager, next" @current-change="load" />
      </div>
    </el-card>
  </div>
</template>

<style scoped>
.value {
  white-space: pre-wrap;
  word-break: break-word;
  display: inline-block;
  max-height: 80px;
  overflow: hidden;
}
</style>
