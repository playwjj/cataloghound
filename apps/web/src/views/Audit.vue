<script setup lang="ts">
import { onMounted, reactive, ref } from 'vue';
import { api, type Page } from '../api';
import { fmtDate } from '../format';
import { t } from '../i18n';

const q = reactive({ action: '', entityType: '', entityId: '', page: 1, pageSize: 50 });
const page = ref<Page<any>>({ data: [], page: 1, pageSize: 50, total: 0 });

async function load() {
  page.value = await api.get('/audit-logs', q);
}
function search() {
  q.page = 1;
  load();
}
onMounted(load);
</script>

<template>
  <div>
    <div class="page-header">
      <h2>{{ t('Audit log') }}</h2>
      <div class="toolbar">
        <el-input v-model="q.action" :placeholder="t('Action prefix, e.g. product.')" clearable style="width: 200px" @keyup.enter="search" @clear="search" />
        <el-select v-model="q.entityType" :placeholder="t('Entity')" clearable style="width: 150px" @change="search">
          <el-option v-for="e in ['product', 'variant', 'category', 'attribute', 'media', 'user', 'role', 'api_token', 'settings']" :key="e" :label="e" :value="e" />
        </el-select>
        <el-input v-model="q.entityId" :placeholder="t('Entity ID')" clearable style="width: 240px" @keyup.enter="search" @clear="search" />
      </div>
    </div>
    <el-card shadow="never">
      <p class="muted">{{ t('The audit log is append-only and cannot be edited or deleted.') }}</p>
      <el-table :data="page.data">
        <el-table-column :label="t('Time')" width="160"><template #default="{ row }">{{ fmtDate(row.createdAt) }}</template></el-table-column>
        <el-table-column :label="t('Actor')" width="160">
          <template #default="{ row }">{{ row.actorName }} <span class="muted">{{ row.actorType }}</span></template>
        </el-table-column>
        <el-table-column :label="t('Action')" prop="action" width="200" />
        <el-table-column :label="t('Entity')" width="260">
          <template #default="{ row }">
            <span v-if="row.entityType">{{ row.entityType }} <span class="mono muted">{{ row.entityId }}</span></span>
          </template>
        </el-table-column>
        <el-table-column :label="t('Changes')">
          <template #default="{ row }"><code v-if="row.changes" class="changes">{{ JSON.stringify(row.changes) }}</code></template>
        </el-table-column>
        <el-table-column label="IP" prop="ip" width="130" />
      </el-table>
      <div class="pager">
        <el-pagination v-model:current-page="q.page" :page-size="q.pageSize" :total="page.total" layout="total, prev, pager, next" @current-change="load" />
      </div>
    </el-card>
  </div>
</template>

<style scoped>
.changes {
  font-size: 12px;
  word-break: break-all;
}
</style>
