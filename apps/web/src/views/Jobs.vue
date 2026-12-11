<script setup lang="ts">
import { onBeforeUnmount, onMounted, reactive, ref } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { api, type Page } from '../api';
import { fmtDate } from '../format';
import { t } from '../i18n';
import { JOB_STATUSES, jobTypeLabel, statusTag } from '../jobs';
import JobDrawer from '../components/JobDrawer.vue';

const route = useRoute();
const router = useRouter();
const rows = ref<any[]>([]);
const total = ref(0);
const q = reactive({ status: (route.query.status as string) || '', type: '', page: 1, pageSize: 20 });
const openId = ref<string | null>((route.query.id as string) || null);
let timer: ReturnType<typeof setInterval> | null = null;

async function load() {
  const res = await api.get<Page<any>>('/jobs', q);
  rows.value = res.data;
  total.value = res.total;
}

function show(id: string | null) {
  openId.value = id;
  router.replace({ query: id ? { id } : {} });
}

onMounted(() => {
  load();
  // Keep the list fresh while anything is queued or running.
  timer = setInterval(() => {
    if (rows.value.some((r) => ['queued', 'running'].includes(r.status))) load();
  }, 2000);
});
onBeforeUnmount(() => timer && clearInterval(timer));
</script>

<template>
  <div>
    <div class="page-header">
      <h2>{{ t('Jobs') }}</h2>
      <div class="toolbar">
        <el-select v-model="q.type" clearable :placeholder="t('Type')" style="width: 160px" @change="(q.page = 1), load()">
          <el-option :label="t('Imports')" value="import." />
          <el-option :label="t('Exports')" value="export." />
        </el-select>
        <el-select v-model="q.status" clearable :placeholder="t('Status')" style="width: 140px" @change="(q.page = 1), load()">
          <el-option v-for="s in JOB_STATUSES" :key="s" :label="t(`status.${s}`)" :value="s" />
        </el-select>
        <el-button @click="load">{{ t('Refresh') }}</el-button>
      </div>
    </div>
    <el-card shadow="never">
      <el-table :data="rows" row-class-name="clickable" @row-click="(r: any) => show(r.id)">
        <template #empty>
          <el-empty :description="t('No jobs match. Imports, exports and syncs show up here.')" :image-size="70"></el-empty>
        </template>
        <el-table-column :label="t('Type')" min-width="160">
          <template #default="{ row }">
            {{ jobTypeLabel(row.type) }}
            <span v-if="row.payload?.dryRun" class="muted">({{ t('dry run') }})</span>
            <div v-if="row.payload?.filename" class="muted mono">{{ row.payload.filename }}</div>
          </template>
        </el-table-column>
        <el-table-column :label="t('Status')" width="130">
          <template #default="{ row }"><el-tag :type="statusTag(row.status)" size="small">{{ t(`status.${row.status}`) }}</el-tag></template>
        </el-table-column>
        <el-table-column :label="t('Progress')" width="160">
          <template #default="{ row }">
            <el-progress
              v-if="row.progress.total"
              :percentage="Math.min(100, Math.round((row.progress.done / row.progress.total) * 100))"
              :stroke-width="6"
            />
            <span v-else class="muted">—</span>
          </template>
        </el-table-column>
        <el-table-column :label="t('Result')" min-width="160">
          <template #default="{ row }">
            <span v-if="row.error" class="error-text">{{ row.error }}</span>
            <span v-else-if="row.result && 'failed' in row.result">
              +{{ row.result.created }} ~{{ row.result.updated }}
              <span v-if="row.result.failed" class="error-text">✕{{ row.result.failed }}</span>
            </span>
            <span v-else-if="row.result?.rows !== undefined">{{ t('{n} rows', { n: row.result.rows }) }}</span>
          </template>
        </el-table-column>
        <el-table-column :label="t('By')" width="130"><template #default="{ row }">{{ row.createdBy.name }}</template></el-table-column>
        <el-table-column :label="t('Created')" width="170"><template #default="{ row }">{{ fmtDate(row.createdAt) }}</template></el-table-column>
      </el-table>
      <el-pagination
        v-model:current-page="q.page"
        :page-size="q.pageSize"
        :total="total"
        layout="total, prev, pager, next"
        style="margin-top: 12px"
        @current-change="load"
      />
    </el-card>
    <JobDrawer :job-id="openId" @close="show(null)" @changed="load" @open="(id: string) => show(id)" />
  </div>
</template>

<style scoped>
.error-text {
  color: var(--el-color-danger);
}
:deep(.clickable) {
  cursor: pointer;
}
</style>
