<script setup lang="ts">
import { onMounted, reactive, ref } from 'vue';
import { api, type Page } from '../api';
import { fmtDate } from '../format';
import { t } from '../i18n';

const q = reactive({ sku: '', locationId: '', action: '', referenceType: '', referenceId: '', page: 1, pageSize: 30 });
const page = ref<Page<any>>({ data: [], page: 1, pageSize: 30, total: 0 });
const locations = ref<any[]>([]);
const ACTIONS = ['receive', 'incoming', 'adjust', 'count', 'commit', 'release', 'ship', 'hold', 'unhold', 'discard', 'transfer'];

async function load() {
  page.value = await api.get('/inventory/movements', q);
}
function search() {
  q.page = 1;
  load();
}
const locName = (id: string) => locations.value.find((l) => l.id === id)?.name ?? id;

onMounted(async () => {
  locations.value = await api.getAll('/locations', { includeArchived: true });
  load();
});
</script>

<template>
  <div>
    <div class="page-header">
      <h2>{{ t('Stock movements') }}</h2>
      <div class="toolbar">
        <el-input v-model="q.sku" placeholder="SKU" clearable style="width: 150px" @keyup.enter="search" @clear="search" />
        <el-select v-model="q.locationId" :placeholder="t('Location')" clearable style="width: 150px" @change="search">
          <el-option v-for="l in locations" :key="l.id" :label="l.name" :value="l.id" />
        </el-select>
        <el-select v-model="q.action" :placeholder="t('Action')" clearable style="width: 140px" @change="search">
          <el-option v-for="a in ACTIONS" :key="a" :label="t(`action.${a}`)" :value="a" />
        </el-select>
        <el-input v-model="q.referenceId" :placeholder="t('Document number')" clearable style="width: 160px" @keyup.enter="search" @clear="search" />
      </div>
    </div>
    <el-card shadow="never">
      <p class="muted">{{ t('The ledger is append-only: stock only changes through these recorded movements.') }}</p>
      <el-table :data="page.data">
        <el-table-column :label="t('Time')" width="160"><template #default="{ row }">{{ fmtDate(row.createdAt) }}</template></el-table-column>
        <el-table-column :label="t('Action')" width="110"><template #default="{ row }">{{ t(`action.${row.action}`) }}</template></el-table-column>
        <el-table-column :label="t('Reason')" width="120"><template #default="{ row }">{{ t(`reason.${row.reason}`) }}</template></el-table-column>
        <el-table-column :label="t('Changes')" min-width="300">
          <template #default="{ row }">
            <div v-for="(c, i) in row.changes" :key="i">
              <span class="mono">{{ c.sku }}</span> · {{ locName(c.locationId) }} · {{ t(c.state) }}
              <b :style="{ color: c.delta > 0 ? '#67c23a' : '#f56c6c' }">{{ c.delta > 0 ? '+' : '' }}{{ c.delta }}</b>
              <span class="muted"> → {{ c.quantityAfter }}</span>
            </div>
          </template>
        </el-table-column>
        <el-table-column :label="t('Reference')" width="160">
          <template #default="{ row }"><span v-if="row.reference">{{ row.reference.type }} {{ row.reference.id }}</span></template>
        </el-table-column>
        <el-table-column :label="t('Actor')" width="120"><template #default="{ row }">{{ row.actor.name }}</template></el-table-column>
        <el-table-column :label="t('Note')" prop="note" />
      </el-table>
      <div class="pager">
        <el-pagination v-model:current-page="q.page" :page-size="q.pageSize" :total="page.total" layout="total, prev, pager, next" @current-change="load" />
      </div>
    </el-card>
  </div>
</template>
