<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from 'vue';
import { ElMessage, ElMessageBox } from 'element-plus';
import { api, errorText } from '../api';
import { explainMessage, showError } from '../errors';
import { issueText } from '../readiness';
import { fmtDate } from '../format';
import { t } from '../i18n';
import { jobTypeLabel, statusTag } from '../jobs';

const props = defineProps<{ jobId: string | null }>();
const emit = defineEmits<{ close: []; changed: []; open: [id: string] }>();

const job = ref<any>(null);
const logs = ref<any[]>([]);
let timer: ReturnType<typeof setTimeout> | null = null;

const open = computed({
  get: () => !!props.jobId,
  set: (v) => {
    if (!v) emit('close');
  },
});
const active = computed(() => job.value && ['queued', 'running'].includes(job.value.status));
const percent = computed(() => {
  const p = job.value?.progress;
  if (!p?.total) return job.value?.status === 'succeeded' ? 100 : 0;
  return Math.min(100, Math.round((p.done / p.total) * 100));
});
const report = computed(() => {
  const r = job.value?.result;
  return r && typeof r === 'object' && 'failed' in r && 'rows' in r ? r : null;
});
const countLabel = (k: string) => (t(`count.${k}`) === `count.${k}` ? k : t(`count.${k}`));
/** Sync and other jobs: plain counts, per-product errors and products held back by readiness rules. */
const syncReport = computed(() => {
  const r = job.value?.result;
  if (!r || typeof r !== 'object' || report.value) return null;
  const counts = Object.entries(r).filter(([, v]) => typeof v === 'number') as Array<[string, number]>;
  const errors = Array.isArray(r.errors) ? r.errors : [];
  const blocked = Array.isArray(r.blockedProducts) ? r.blockedProducts : [];
  return counts.length || errors.length || blocked.length ? { counts, errors, blocked } : null;
});
const downloadUrl = computed(() =>
  job.value?.status === 'succeeded' && job.value?.type.startsWith('export.') ? `/v1/jobs/${job.value.id}/file` : null,
);

async function refresh() {
  if (!props.jobId) return;
  const id = props.jobId;
  try {
    const [j, l] = await Promise.all([
      api.get(`/jobs/${id}`),
      api.get<any[]>(`/jobs/${id}/logs`, { after: logs.value.at(-1)?.id ?? 0 }),
    ]);
    if (id !== props.jobId) return;
    const wasActive = active.value;
    job.value = j;
    logs.value.push(...l);
    if (wasActive && !active.value) emit('changed');
  } catch (e) {
    showError(e);
  }
  schedule();
}

function schedule() {
  if (timer) clearTimeout(timer);
  timer = active.value ? setTimeout(refresh, 1000) : null;
}

watch(
  () => props.jobId,
  (id) => {
    job.value = null;
    logs.value = [];
    if (timer) clearTimeout(timer);
    if (id) refresh();
  },
  { immediate: true },
);
onBeforeUnmount(() => timer && clearTimeout(timer));

const ROLLBACK_KINDS = ['import.inventory', 'import.prices', 'import.orders', 'import.products'];
const canRollback = computed(() => job.value?.status === 'succeeded' && ROLLBACK_KINDS.includes(job.value.type) && !job.value.payload?.dryRun);

async function rollback() {
  const what: Record<string, string> = {
    'import.inventory': t('Every stock movement of this import is reversed by a correction (history is kept).'),
    'import.prices': t('Prices go back to what they were before this import.'),
    'import.orders': t('The orders of this import are cancelled and their reserved stock released; shipped units stay shipped.'),
    'import.products': t('Products this import created are archived if they were never published. Changes to existing products are not reverted.'),
  };
  try {
    await ElMessageBox.confirm(what[job.value.type] ?? '', t('Roll back this import?'), { type: 'warning', confirmButtonText: t('Roll back') });
    const rb = await api.post(`/imports/${job.value.id}/rollback`);
    emit('open', rb.id);
    ElMessage.success(t('Rollback started'));
  } catch (e) {
    if (e !== 'cancel' && e !== 'close') showError(e);
  }
}

async function act(action: 'cancel' | 'retry') {
  try {
    job.value = await api.post(`/jobs/${props.jobId}/${action}`);
    emit('changed');
    schedule();
  } catch (e) {
    showError(e);
  }
}
</script>

<template>
  <el-drawer v-model="open" :title="job ? jobTypeLabel(job.type) : t('Job')" size="620px">
    <div v-if="job">
      <div class="row">
        <el-tag :type="statusTag(job.status)">{{ t(`status.${job.status}`) }}</el-tag>
        <span class="muted">{{ job.createdBy?.name }} · {{ fmtDate(job.createdAt) }}</span>
        <span class="spacer" />
        <el-button v-if="downloadUrl" type="primary" tag="a" :href="downloadUrl">{{ t('Download file') }}</el-button>
        <el-button v-if="canRollback" type="warning" plain @click="rollback">{{ t('Roll back') }}</el-button>
        <el-button v-if="active" @click="act('cancel')">{{ t('Cancel job') }}</el-button>
        <el-button v-if="['failed', 'cancelled'].includes(job.status)" @click="act('retry')">{{ t('Retry') }}</el-button>
      </div>

      <el-progress
        :percentage="percent"
        :status="job.status === 'failed' ? 'exception' : job.status === 'succeeded' ? 'success' : undefined"
        style="margin: 16px 0"
      />
      <div class="muted small">
        {{ t('Progress') }}: {{ job.progress.done }}{{ job.progress.total !== null ? ` / ${job.progress.total}` : '' }}
        · {{ t('Attempts') }}: {{ job.attempts }} / {{ job.maxAttempts }}
        <template v-if="job.status === 'queued' && job.attempts > 0"> · {{ t('Next attempt') }}: {{ fmtDate(job.runAfter) }}</template>
      </div>

      <el-alert v-if="job.error" type="error" :closable="false" :title="job.error" style="margin-top: 12px" />

      <template v-if="report">
        <h4>{{ report.dryRun ? t('Dry run result (nothing was saved)') : t('Result') }}</h4>
        <el-descriptions :column="3" border size="small">
          <el-descriptions-item :label="t('Rows')">{{ report.rows }}</el-descriptions-item>
          <el-descriptions-item :label="t('Created')">{{ report.created }}</el-descriptions-item>
          <el-descriptions-item :label="t('Updated')">{{ report.updated }}</el-descriptions-item>
          <el-descriptions-item v-if="report.unchanged" :label="t('No change')">{{ report.unchanged }}</el-descriptions-item>
          <el-descriptions-item :label="t('Skipped')">{{ report.skipped }}</el-descriptions-item>
          <el-descriptions-item :label="t('Failed')">
            <span :class="{ danger: report.failed }">{{ report.failed }}</span>
          </el-descriptions-item>
          <el-descriptions-item v-if="report.variantsCreated !== undefined" :label="t('Variants')">
            +{{ report.variantsCreated }} / ~{{ report.variantsUpdated }}
          </el-descriptions-item>
        </el-descriptions>
        <el-table v-if="report.errors.length" :data="report.errors" size="small" max-height="300" style="margin-top: 12px">
          <el-table-column :label="t('Row')" prop="row" width="70" />
          <el-table-column :label="t('Key')" prop="key" width="140" />
          <el-table-column :label="t('Problem')" prop="message" />
        </el-table>
      </template>
      <template v-else-if="syncReport">
        <h4>{{ t('Result') }}</h4>
        <div class="counts">
          <el-tag v-for="[k, n] in syncReport.counts" :key="k" :type="(k === 'failed' || k === 'blocked') && n ? 'danger' : 'info'" effect="plain">
            {{ countLabel(k) }}: {{ n }}
          </el-tag>
        </div>
        <template v-if="syncReport.blocked.length">
          <h4>{{ t('Held back by readiness rules') }}</h4>
          <el-table :data="syncReport.blocked" size="small" max-height="300">
            <el-table-column :label="t('Product')" width="150">
              <template #default="{ row }"><router-link :to="`/products/${row.productId}`" class="mono">{{ row.code ?? row.productId }}</router-link></template>
            </el-table-column>
            <el-table-column :label="t('Missing')">
              <template #default="{ row }">
                <div v-for="(i, k) in row.issues.filter((x: any) => x.severity === 'block')" :key="k">{{ issueText(i) }}</div>
              </template>
            </el-table-column>
          </el-table>
        </template>
        <template v-if="syncReport.errors.length">
          <h4>{{ t('Problems') }}</h4>
          <el-table :data="syncReport.errors" size="small" max-height="300">
            <el-table-column :label="t('Item')" width="150">
              <template #default="{ row }">
                <router-link v-if="row.productId" :to="`/products/${row.productId}`" class="mono">{{ row.code ?? t('Product') }}</router-link>
                <span v-else class="mono">{{ row.sku ?? row.key ?? row.id ?? '' }}</span>
              </template>
            </el-table-column>
            <el-table-column :label="t('Problem')">
              <template #default="{ row }">
                {{ row.message }}
                <div v-if="explainMessage(row.message)" class="hint">{{ explainMessage(row.message) }}</div>
              </template>
            </el-table-column>
          </el-table>
        </template>
      </template>
      <template v-else-if="job.result">
        <h4>{{ t('Result') }}</h4>
        <pre class="code">{{ JSON.stringify(job.result, null, 2) }}</pre>
      </template>

      <h4>{{ t('Log') }}</h4>
      <div class="logs">
        <div v-for="l in logs" :key="l.id" :class="['log', l.level]">
          <span class="muted">{{ fmtDate(l.createdAt) }}</span> {{ l.message }}
        </div>
      </div>
    </div>
  </el-drawer>
</template>

<style scoped>
.row {
  display: flex;
  align-items: center;
  gap: 12px;
}
.spacer {
  flex: 1;
}
.small {
  font-size: 12px;
}
.counts {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}
.hint {
  font-size: 12px;
  color: var(--el-color-warning-dark-2);
}
.danger {
  color: var(--el-color-danger);
  font-weight: 600;
}
.logs {
  font-family: ui-monospace, monospace;
  font-size: 12px;
  max-height: 260px;
  overflow: auto;
  background: var(--el-fill-color-light);
  padding: 8px;
  border-radius: 4px;
}
.log.warn {
  color: var(--el-color-warning-dark-2);
}
.log.error {
  color: var(--el-color-danger);
}
.code {
  font-size: 12px;
  background: var(--el-fill-color-light);
  padding: 8px;
  border-radius: 4px;
}
</style>
