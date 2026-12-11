<script setup lang="ts">
import { computed, onMounted, reactive, ref } from 'vue';
import { useRoute } from 'vue-router';
import { ElMessage } from 'element-plus';
import { api } from '../api';
import { loadCategories } from '../categories';
import { showError } from '../errors';
import { fmtDate } from '../format';
import { t } from '../i18n';
import { BULK_OPERATIONS, changeLines, itemStatusTag, operationLabel } from '../bulk';

/** Bulk change history (v3.2): who changed how many rows, failures, retry and undo. */
const route = useRoute();
const q = reactive({ operation: '', page: 1, pageSize: 20 });
const rows = ref<any[]>([]);
const total = ref(0);
// true until the first load: no empty state flashes before the data arrives.
const loading = ref(true);
const open = ref<any>(null);
const busy = ref(false);
const itemFilter = ref<'all' | 'failed' | 'changed'>('changed');
const categoryNames = ref(new Map<string, string>());

async function load() {
  loading.value = true;
  try {
    const r = await api.get('/bulk/batches', { ...q, operation: q.operation || undefined });
    rows.value = r.data;
    total.value = r.total;
  } catch (e) {
    showError(e);
  } finally {
    loading.value = false;
  }
}

const itemsLoading = ref(false);
/** Opens at once with what the list row knows; the items follow. */
async function show(id: string) {
  const row = rows.value.find((r) => r.id === id);
  open.value = row ? { ...row, items: [] } : { id, items: [] };
  itemFilter.value = row?.failed ? 'failed' : 'changed';
  itemsLoading.value = true;
  try {
    const full = await api.get(`/bulk/batches/${id}`);
    if (open.value?.id === id) open.value = full;
    itemFilter.value = full.failed ? 'failed' : 'changed';
  } catch (e) {
    showError(e);
  } finally {
    itemsLoading.value = false;
  }
}

async function act(kind: 'retry' | 'undo') {
  busy.value = true;
  try {
    const r = await api.post(`/bulk/batches/${open.value.id}/${kind}`);
    if (kind === 'undo') {
      const u = r.undoResult ?? { undone: 0, kept: 0, failed: 0 };
      ElMessage({ type: u.failed || u.kept ? 'warning' : 'success', message: t('Undone: {u}, kept (changed since): {k}, could not undo: {f}', { u: u.undone, k: u.kept, f: u.failed }) });
    } else ElMessage.success(t('Retried as a new batch'));
    open.value = r;
    load();
  } catch (e) {
    showError(e);
  } finally {
    busy.value = false;
  }
}

const items = computed(() => {
  const all = open.value?.items ?? [];
  if (itemFilter.value === 'failed') return all.filter((i: any) => ['failed', 'undo_failed'].includes(i.status));
  if (itemFilter.value === 'changed') return all.filter((i: any) => i.status !== 'skipped');
  return all;
});

function paramsText(b: any): string {
  const p = b.params ?? {};
  switch (b.operation) {
    case 'price':
      return `${p.field === 'compareAt' ? t('Compare-at price') : t('Price')} ${p.currency}: ${p.mode === 'percent' ? `${p.value > 0 ? '+' : ''}${p.value}%` : p.mode === 'set' ? `= ${p.value}` : `${p.value > 0 ? '+' : ''}${p.value}`}${p.rounding && p.rounding !== 'none' ? ` → .${p.rounding}` : ''}`;
    case 'stock':
      return `${p.mode === 'set' ? '=' : p.mode === 'add' ? '+' : '−'}${p.quantity} · ${t(`reason.${p.reason}`)}`;
    case 'status':
      return t(`bulk.status.${p.action}`);
    case 'collection':
      return p.action === 'add' ? t('Add to collection') : t('Remove from collection');
    case 'fields':
      return [p.categoryId !== undefined && t('Category'), p.brand !== undefined && t('Brand'), (p.addTags?.length || p.removeTags?.length) && t('Tags'), p.replace && `${p.replace.find} → ${p.replace.replace}`]
        .filter(Boolean)
        .join(', ');
    default:
      return '';
  }
}

const batchTag = (s: string) => ({ done: 'success', partial: 'warning', failed: 'danger', undone: 'info', partly_undone: 'warning' })[s] ?? 'info';

onMounted(async () => {
  loadCategories()
    .then((c) => (categoryNames.value = new Map(c.map((x) => [x.id, x.name]))))
    .catch(() => {});
  await load();
  if (route.query.batch) show(String(route.query.batch));
});
</script>

<template>
  <div>
    <div class="page-header">
      <h2>{{ t('Bulk changes') }}</h2>
      <div class="toolbar">
        <el-select v-model="q.operation" clearable :placeholder="t('All kinds')" style="width: 180px" @change="(q.page = 1), load()">
          <el-option v-for="op in BULK_OPERATIONS" :key="op" :label="operationLabel(op)" :value="op" />
        </el-select>
      </div>
    </div>
    <el-card shadow="never">
      <el-table v-loading="loading" :data="rows" size="small" class="batches" :row-class-name="({ row }: any) => (open?.id === row.id ? 'current' : '')" @row-click="(r: any) => show(r.id)">
        <el-table-column :label="t('When')" width="160">
          <template #default="{ row }">{{ fmtDate(row.createdAt) }}</template>
        </el-table-column>
        <el-table-column :label="t('Change')" min-width="260">
          <template #default="{ row }">
            <b>{{ operationLabel(row.operation) }}</b>
            <span class="muted"> {{ paramsText(row) }}</span>
            <el-tag v-if="row.retryOf" size="small" type="info" style="margin-left: 6px">{{ t('retry') }}</el-tag>
          </template>
        </el-table-column>
        <el-table-column :label="t('By')" prop="actorName" width="140" />
        <el-table-column :label="t('Rows')" width="190">
          <template #default="{ row }">
            {{ t('{ok} done', { ok: row.succeeded }) }}<span v-if="row.failed" class="danger"> · {{ t('{n} failed', { n: row.failed }) }}</span>
            <span class="muted"> / {{ row.total }}</span>
          </template>
        </el-table-column>
        <el-table-column :label="t('Status')" width="130">
          <template #default="{ row }"><el-tag size="small" :type="batchTag(row.status)">{{ t(`bulk.batch.${row.status}`) }}</el-tag></template>
        </el-table-column>
        <el-table-column width="90" align="right">
          <template #default="{ row }">
            <el-button link type="primary" size="small" @click.stop="show(row.id)">{{ t('Details') }} ›</el-button>
          </template>
        </el-table-column>
        <template #empty><span /></template>
      </el-table>
      <el-empty v-if="!loading && !rows.length" :description="t('No bulk changes yet. Select products in the product list and choose Bulk actions.')" />
      <el-pagination
        v-if="total > q.pageSize"
        v-model:current-page="q.page"
        :page-size="q.pageSize"
        :total="total"
        layout="prev, pager, next"
        style="margin-top: 12px"
        @current-change="load"
      />
    </el-card>

    <el-drawer :model-value="!!open" size="760px" :title="open ? `${operationLabel(open.operation)} · ${fmtDate(open.createdAt)}` : ''" @close="open = null">
      <template v-if="open">
        <p class="muted">
          {{ paramsText(open) }} · {{ open.actorName }} ·
          {{ t('{ok} done, {failed} failed, {skipped} unchanged', { ok: open.succeeded, failed: open.failed, skipped: open.total - open.succeeded - open.failed }) }}
          <template v-if="open.undoneAt"> · {{ t('Undone {at} by {who}', { at: fmtDate(open.undoneAt), who: open.undoneBy ?? '' }) }}</template>
        </p>
        <div class="toolbar" style="margin-bottom: 10px">
          <el-radio-group v-model="itemFilter" size="small">
            <el-radio-button value="changed">{{ t('Changed') }}</el-radio-button>
            <el-radio-button value="failed">{{ t('Failed') }}</el-radio-button>
            <el-radio-button value="all">{{ t('All') }}</el-radio-button>
          </el-radio-group>
          <span style="flex: 1" />
          <el-button v-if="open.failed && !open.undoneAt" size="small" :loading="busy" @click="act('retry')">{{ t('Retry failed') }}</el-button>
          <el-tooltip :content="t('Puts back the values from before. Rows changed since are kept as they are; published versions stay; pushes cannot be undone.')">
            <el-button v-if="open.undoable" size="small" type="warning" plain :loading="busy" @click="act('undo')">{{ t('Undo this change') }}</el-button>
          </el-tooltip>
        </div>
        <el-table v-loading="itemsLoading" :data="items" size="small">
          <el-table-column :label="t('Item')" min-width="200">
            <template #default="{ row }">
              <router-link v-if="row.productId" :to="`/products/${row.productId}`">{{ row.label }}</router-link>
              <span v-else>{{ row.label }}</span>
            </template>
          </el-table-column>
          <el-table-column :label="t('Before → after')" min-width="260">
            <template #default="{ row }">
              <div v-for="(c, k) in changeLines(row, (id) => categoryNames.get(id))" :key="k" class="change">
                <span class="muted">{{ c.field }}:</span> <s class="muted">{{ c.from }}</s> → <b>{{ c.to }}</b>
              </div>
            </template>
          </el-table-column>
          <el-table-column :label="t('Status')" width="170">
            <template #default="{ row }">
              <el-tag size="small" :type="itemStatusTag(row.status)">{{ t(`bulk.item.${row.status}`) }}</el-tag>
              <div v-if="row.message" class="msg">{{ row.message }}</div>
            </template>
          </el-table-column>
        </el-table>
      </template>
    </el-drawer>
  </div>
</template>

<style scoped>
.batches :deep(.el-table__row) {
  cursor: pointer;
}
.batches :deep(.el-table__row.current td) {
  background: var(--el-color-primary-light-9);
}
.change {
  font-size: 12px;
}
.msg {
  font-size: 12px;
  color: #909399;
}
.danger {
  color: var(--el-color-danger);
}
</style>
