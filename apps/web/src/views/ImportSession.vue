<script setup lang="ts">
import { computed, onMounted, reactive, ref } from 'vue';
import { useRoute } from 'vue-router';
import { ElMessage } from 'element-plus';
import { api, errorText } from '../api';
import { showError } from '../errors';
import { fmtDate } from '../format';
import { t } from '../i18n';
import { waitForJob } from '../collections';
import JobDrawer from '../components/JobDrawer.vue';

const ENTITY_LABEL: Record<string, string> = { products: 'Products', inventory: 'Inventory', prices: 'Prices', orders: 'Orders', tracking: 'Tracking numbers' };
const route = useRoute();
const id = route.params.id as string;
const s = ref<any>(null);
const step = ref(0);
const busy = ref('');
const openJob = ref<string | null>(null);
const templates = ref<any[]>([]);
const templateName = ref('');

// ------------------------------------------------------------- mapping
const targets = reactive<Record<number, string | null>>({});
const dirtyMapping = ref(false);

const targetOptions = computed(() => {
  if (!s.value) return [];
  const opts: Array<{ value: string; label: string }> = s.value.fields.map((f: any) => ({ value: f.key, label: `${f.key}${f.required ? ' *' : ''}` }));
  if (s.value.entity === 'products') {
    opts.push({ value: 'option', label: t('Variant option (named by this header)') });
    for (const n of [1, 2, 3]) {
      opts.push({ value: `option_name:${n}`, label: t('Option {n} name', { n }) });
      opts.push({ value: `option_value:${n}`, label: t('Option {n} value', { n }) });
    }
    for (const a of s.value.attributes) opts.push({ value: `attr:${a}`, label: `attr:${a}` });
  }
  return opts;
});

function syncTargets() {
  for (const k of Object.keys(targets)) delete targets[Number(k)];
  for (const c of s.value.columns) targets[c.index] = c.target;
  dirtyMapping.value = false;
}

async function load() {
  s.value = await api.get(`/imports/sessions/${id}`);
  syncTargets();
  templates.value = await api.get('/import-templates', { entity: s.value.entity });
}

async function patch(body: Record<string, unknown>) {
  busy.value = 'mapping';
  try {
    s.value = await api.patch(`/imports/sessions/${id}`, body);
    syncTargets();
  } catch (e) {
    showError(e);
  } finally {
    busy.value = '';
  }
}
const saveMapping = () => patch({ columns: Object.entries(targets).map(([index, target]) => ({ index: Number(index), target: target || null })) });

async function saveTemplate() {
  if (dirtyMapping.value) await saveMapping();
  try {
    await api.post(`/imports/sessions/${id}/template`, { name: templateName.value });
    ElMessage.success(t('Template saved; files with the same columns will use it automatically'));
    templateName.value = '';
    await load();
  } catch (e) {
    showError(e);
  }
}

// -------------------------------------------------------- check & fix
const rowsQ = reactive({ page: 1, pageSize: 50, filter: 'all' });
const rows = ref<any>({ data: [], total: 0, sourceColumns: [] });
const edits = reactive<Record<string, string>>({});
const editCount = computed(() => Object.keys(edits).length);

async function loadRows() {
  rows.value = await api.get(`/imports/sessions/${id}/rows`, rowsQ);
}

function cell(row: any, index: number) {
  const k = `${row.row}:${index}`;
  return k in edits ? edits[k] : (row.source[index] ?? '');
}
function setCell(row: any, index: number, value: string) {
  const k = `${row.row}:${index}`;
  if (value === (row.source[index] ?? '')) delete edits[k];
  else edits[k] = value;
}

async function saveEdits() {
  if (!editCount.value) return;
  busy.value = 'edits';
  try {
    await api.patch(`/imports/sessions/${id}/rows`, {
      edits: Object.entries(edits).map(([k, value]) => {
        const [row, index] = k.split(':').map(Number);
        return { row, index, value };
      }),
    });
    for (const k of Object.keys(edits)) delete edits[k];
    await Promise.all([loadRows(), load()]);
  } catch (e) {
    showError(e);
  } finally {
    busy.value = '';
  }
}

async function runJob(kind: 'check' | 'import', only: 'all' | 'pending' = 'all') {
  if (editCount.value) await saveEdits();
  if (dirtyMapping.value) await saveMapping();
  busy.value = kind;
  try {
    const job = await api.post(`/imports/sessions/${id}/${kind}`, { only, ...(s.value.entity === 'products' && { mode: mode.value }) });
    if (kind === 'import') openJob.value = job.id;
    const done = await waitForJob(job.id, 600_000);
    if (done.status !== 'succeeded') ElMessage.error(done.error ?? t('The job failed'));
    await load();
    rowsQ.page = 1;
    rowsQ.filter = s.value.lastCheck?.counts.error ? 'errors' : 'all';
    await loadRows();
    step.value = kind === 'import' && s.value.status === 'committed' ? 2 : 1;
  } catch (e) {
    showError(e);
  } finally {
    busy.value = '';
  }
}

const mode = ref('upsert');
// v3.2 colours: new green, update blue, nothing to change grey, skipped orange, error red.
const statusTag = (o: any) =>
  !o ? 'info' : o.applied ? 'success' : ({ created: 'success', updated: 'primary', unchanged: 'info', skipped: 'warning', error: 'danger' } as Record<string, string>)[o.status] ?? 'info';
const fieldLabel = (f: string) => f.replace(/^attr:/, '').replace(/_/g, ' ');
const statusText = (o: any) => (!o ? t('Not checked') : o.applied ? t('Imported') : t(`outcome.${o.status}`));
const errorDownload = computed(() => `/v1/imports/sessions/${id}/errors?format=xlsx`);

onMounted(async () => {
  await load();
  if (s.value.lastCheck) {
    step.value = s.value.status === 'committed' ? 2 : 1;
    await loadRows();
  }
});
</script>

<template>
  <div v-if="s">
    <div class="page-header">
      <h2>
        <router-link to="/import-export" class="muted">{{ t('Import / Export') }}</router-link> / {{ s.filename }}
        <el-tag size="small" style="margin-left: 8px">{{ t(ENTITY_LABEL[s.entity] ?? s.entity) }}</el-tag>
        <el-tag v-if="s.status === 'committed'" type="success" size="small" style="margin-left: 4px">{{ t('Imported') }}</el-tag>
      </h2>
    </div>
    <el-steps :active="step" finish-status="success" simple style="margin-bottom: 16px">
      <el-step :title="t('Map columns')" @click="step = 0" />
      <el-step :title="t('Check and fix')" @click="s.lastCheck && ((step = 1), loadRows())" />
      <el-step :title="t('Import')" />
    </el-steps>

    <!-- 1. mapping -->
    <el-card v-if="step === 0" shadow="never">
      <el-form inline>
        <el-form-item v-if="s.sheets.length > 1" :label="t('Sheet')">
          <el-select :model-value="s.sheetIndex" style="width: 180px" @change="(v: number) => patch({ sheetIndex: v })">
            <el-option v-for="sh in s.sheets" :key="sh.index" :value="sh.index" :label="`${sh.name} (${sh.rows})`" />
          </el-select>
        </el-form-item>
        <el-form-item :label="t('Template')">
          <el-select :model-value="s.templateId" clearable :placeholder="t('None')" style="width: 200px" @change="(v: string) => patch({ templateId: v || null })">
            <el-option v-for="tp in templates" :key="tp.id" :value="tp.id" :label="tp.name" />
          </el-select>
        </el-form-item>
      </el-form>

      <p class="muted">{{ t('Click the row that holds the column names (title rows above it are skipped).') }}</p>
      <div class="head-rows">
        <div v-for="(r, i) in s.head" :key="i" class="head-row" :class="{ header: i === s.headerRow }" @click="patch({ headerRow: i })">
          <span class="line">{{ Number(i) + 1 }}</span>
          <span v-for="(c, j) in r.slice(0, 10)" :key="j" class="cell">{{ c }}</span>
        </div>
      </div>

      <el-alert v-for="w in s.warnings" :key="w" type="warning" :closable="false" :title="w" style="margin-top: 8px" />
      <el-table :data="s.columns" size="small" style="margin-top: 12px">
        <el-table-column :label="t('Column in your file')" min-width="160">
          <template #default="{ row }"><b>{{ row.header || t('(no name)') }}</b></template>
        </el-table-column>
        <el-table-column :label="t('Sample values')" min-width="200">
          <template #default="{ row }"><span class="muted">{{ row.samples.filter(Boolean).join(' · ') }}</span></template>
        </el-table-column>
        <el-table-column :label="t('Import as')" width="300">
          <template #default="{ row }">
            <el-select v-model="targets[row.index]" clearable filterable :placeholder="t('Ignore')" style="width: 240px" @change="dirtyMapping = true">
              <el-option v-for="o in targetOptions" :key="o.value" :value="o.value" :label="o.label" />
            </el-select>
            <el-tooltip v-if="row.target && row.confidence < 0.9" :content="t('Guessed - please confirm')">
              <el-tag type="warning" size="small" style="margin-left: 4px">?</el-tag>
            </el-tooltip>
          </template>
        </el-table-column>
      </el-table>
      <el-alert v-if="s.mappingErrors.length" type="error" :closable="false" style="margin-top: 12px">
        <div v-for="e in s.mappingErrors" :key="e">{{ e }}</div>
      </el-alert>
      <div class="actions">
        <el-button v-if="dirtyMapping" :loading="busy === 'mapping'" @click="saveMapping">{{ t('Apply mapping') }}</el-button>
        <el-input v-model="templateName" :placeholder="t('Template name, e.g. Shopify export')" style="width: 240px" />
        <el-button :disabled="!templateName.trim()" @click="saveTemplate">{{ t('Save as template') }}</el-button>
        <span class="spacer" />
        <span class="muted">{{ t('{n} data rows', { n: s.dataRows }) }}</span>
        <el-button type="primary" :loading="busy === 'check'" :disabled="!!s.mappingErrors.length && !dirtyMapping" @click="runJob('check')">
          {{ t('Check all rows') }}
        </el-button>
      </div>
    </el-card>

    <!-- 2. check & fix -->
    <el-card v-else shadow="never">
      <div v-if="s.lastCheck" class="summary">
        <span>{{ s.lastCheck.dryRun ? t('Checked') : t('Imported') }} {{ fmtDate(s.lastCheck.at) }}:</span>
        <el-tag type="success">{{ t('{n} new', { n: s.lastCheck.counts.created }) }}</el-tag>
        <el-tag type="primary">{{ t('{n} updates', { n: s.lastCheck.counts.updated }) }}</el-tag>
        <el-tag v-if="s.lastCheck.counts.unchanged" type="info">{{ t('{n} unchanged', { n: s.lastCheck.counts.unchanged }) }}</el-tag>
        <el-tag type="warning">{{ t('{n} skipped', { n: s.lastCheck.counts.skipped }) }}</el-tag>
        <el-tag type="danger">{{ t('{n} errors', { n: s.lastCheck.counts.error }) }}</el-tag>
        <el-tag v-if="s.lastCheck.counts.applied">{{ t('{n} imported', { n: s.lastCheck.counts.applied }) }}</el-tag>
      </div>
      <div class="actions">
        <el-radio-group v-model="rowsQ.filter" size="small" @change="(rowsQ.page = 1), loadRows()">
          <el-radio-button value="all">{{ t('All rows') }}</el-radio-button>
          <el-radio-button value="errors">{{ t('Errors only') }}</el-radio-button>
          <el-radio-button v-if="s.entity === 'products'" value="changes">{{ t('New and changed') }}</el-radio-button>
          <el-radio-button value="pending">{{ t('Not imported yet') }}</el-radio-button>
        </el-radio-group>
        <el-button v-if="s.lastCheck && !s.lastCheck.dryRun && s.entity !== 'tracking'" size="small" type="warning" plain @click="openJob = s.lastCheck.jobId">
          {{ t('Roll back this import…') }}
        </el-button>
        <a v-if="s.lastCheck?.counts.error" :href="errorDownload"><el-button size="small">{{ t('Download error rows (.xlsx)') }}</el-button></a>
        <span class="spacer" />
        <el-button size="small" @click="step = 0">{{ t('Change mapping') }}</el-button>
        <el-button v-if="editCount" size="small" type="warning" :loading="busy === 'edits'" @click="saveEdits">{{ t('Save {n} changes', { n: editCount }) }}</el-button>
        <el-button size="small" :loading="busy === 'check'" @click="runJob('check')">{{ t('Check again') }}</el-button>
      </div>
      <p class="muted">{{ t('Fix cells right here: click a cell, change it, save, and check again. Nothing is saved to the library until you import.') }}</p>
      <el-table :data="rows.data" size="small" border max-height="520">
        <el-table-column :label="t('Line')" width="70" fixed><template #default="{ row }">{{ row.line }}</template></el-table-column>
        <el-table-column :label="t('Result')" width="280" fixed>
          <template #default="{ row }">
            <el-tag :type="statusTag(row.outcome)" size="small">{{ statusText(row.outcome) }}</el-tag>
            <div v-if="row.outcome?.message" class="msg">{{ row.outcome.message }}</div>
            <el-popover v-if="row.outcome?.changes?.length" placement="right" :width="420" trigger="hover">
              <template #reference>
                <div class="diff">
                  <div v-for="(c, k) in row.outcome.changes.slice(0, 3)" :key="k" class="diff-line">
                    <span class="muted">{{ fieldLabel(c.field) }}:</span> <s>{{ c.from ?? '—' }}</s> → <b>{{ c.to ?? '—' }}</b>
                  </div>
                  <div v-if="row.outcome.changes.length > 3" class="muted">{{ t('+{n} more', { n: row.outcome.changes.length - 3 }) }}</div>
                </div>
              </template>
              <div v-for="(c, k) in row.outcome.changes" :key="k" class="diff-line">
                <span class="muted">{{ fieldLabel(c.field) }}:</span> <s>{{ c.from ?? '—' }}</s> → <b>{{ c.to ?? '—' }}</b>
              </div>
            </el-popover>
          </template>
        </el-table-column>
        <el-table-column v-for="c in rows.sourceColumns" :key="c.index" :label="c.header" min-width="140">
          <template #header>{{ c.header }}<div class="muted small">{{ c.target }}</div></template>
          <template #default="{ row }">
            <el-input
              :model-value="cell(row, c.index)"
              size="small"
              :class="{ bad: row.outcome?.status === 'error' && row.outcome?.column === c.target, edited: `${row.row}:${c.index}` in edits }"
              :disabled="!!row.outcome?.applied || s.status === 'committed'"
              @update:model-value="(v: string) => setCell(row, c.index, v)"
            />
          </template>
        </el-table-column>
      </el-table>
      <div class="pager">
        <el-pagination v-model:current-page="rowsQ.page" :page-size="rowsQ.pageSize" :total="rows.total" layout="total, prev, pager, next" @current-change="loadRows" />
      </div>
      <el-divider />
      <div v-if="s.status !== 'committed'" class="actions">
        <el-select v-if="s.entity === 'products'" v-model="mode" style="width: 240px">
          <el-option :label="t('Create and update')" value="upsert" />
          <el-option :label="t('Create new products only')" value="create_only" />
          <el-option :label="t('Update existing products only')" value="update_only" />
        </el-select>
        <span class="spacer" />
        <el-button v-if="s.lastCheck?.counts.applied" type="primary" :loading="busy === 'import'" @click="runJob('import', 'pending')">
          {{ t('Import rows not imported yet') }}
        </el-button>
        <el-button v-else type="primary" :loading="busy === 'import'" @click="runJob('import', 'all')">
          {{ t('Import') }}
        </el-button>
      </div>
      <el-result
        v-else
        icon="success"
        :title="t('All rows are imported')"
        :sub-title="
          s.entity === 'products'
            ? t('Product changes are drafts: publish them to send them to stores.')
            : s.entity === 'orders'
              ? t('The orders are in the Manual / file orders store: stock is reserved and review rules applied. Export the orders to ship when you are ready.')
              : ''
        "
      />
      <p class="muted">{{ t('Rows with errors are not saved; the others are. Fix the errors and import again - rows already imported are not sent twice.') }}</p>
    </el-card>
    <JobDrawer :job-id="openJob" @close="openJob = null" @open="(id: string) => (openJob = id)" />
  </div>
</template>

<style scoped>
.head-rows {
  border: 1px solid var(--el-border-color-lighter);
  border-radius: 4px;
  overflow-x: auto;
}
.head-row {
  display: flex;
  gap: 4px;
  padding: 3px 6px;
  cursor: pointer;
  font-size: 12px;
  white-space: nowrap;
}
.head-row:hover {
  background: var(--el-fill-color-light);
}
.head-row.header {
  background: var(--el-color-primary-light-9);
  font-weight: 600;
}
.line {
  width: 28px;
  color: var(--el-text-color-secondary);
}
.cell {
  min-width: 90px;
  max-width: 160px;
  overflow: hidden;
  text-overflow: ellipsis;
}
.actions {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  align-items: center;
  margin-top: 12px;
}
.actions .el-button + .el-button {
  margin-left: 0;
}
.spacer {
  flex: 1;
}
.summary {
  display: flex;
  gap: 6px;
  align-items: center;
  flex-wrap: wrap;
}
.msg {
  font-size: 12px;
  color: var(--el-color-danger);
  white-space: normal;
  line-height: 1.3;
}
.small {
  font-size: 11px;
  font-weight: normal;
}
.bad :deep(.el-input__wrapper) {
  box-shadow: 0 0 0 1px var(--el-color-danger) inset;
  background: var(--el-color-danger-light-9);
}
.edited :deep(.el-input__wrapper) {
  background: var(--el-color-warning-light-9);
}
.diff {
  margin-top: 3px;
  cursor: default;
}
.diff-line {
  font-size: 12px;
  line-height: 1.45;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.diff-line s {
  color: #a8abb2;
}
</style>
