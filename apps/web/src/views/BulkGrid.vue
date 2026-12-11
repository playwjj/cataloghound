<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, reactive, ref } from 'vue';
import { onBeforeRouteLeave, useRouter } from 'vue-router';
import { ElMessageBox } from 'element-plus';
import { api } from '../api';
import { buildTree, loadCategories, type CategoryNode } from '../categories';
import { showError } from '../errors';
import { display } from '../format';
import { t } from '../i18n';
import { can } from '../session';
import { changeLines, itemStatusTag } from '../bulk';

/**
 * Grid edit (v3.2): the selected products in a table; edit name, brand,
 * category, tags and prices in place, preview every change, apply as one batch.
 */
interface GridRow {
  id: string;
  code: string;
  status: string;
  name: string;
  brand: string;
  categoryId: string;
  tags: string[];
  prices: Array<{ variantId: string; sku: string; amount: string }>;
  orig: { name: string; brand: string; categoryId: string; tags: string[]; prices: Record<string, string> };
}

const router = useRouter();
const rows = ref<GridRow[]>([]);
const loading = ref(true);
const tree = ref<CategoryNode[]>([]);
const categoryNames = ref(new Map<string, string>());
const allTags = ref<string[]>([]);
const currency = display.defaultCurrency;
const canFields = can('catalog.write');
const canPrices = can('pricing.write');

const fill = reactive({ brand: '', categoryId: '', addTag: '' });

const sameTags = (a: string[], b: string[]) => [...a].sort().join('\n') === [...b].sort().join('\n');
function rowChanges(r: GridRow) {
  const out: Record<string, unknown> = {};
  if (r.name.trim() !== r.orig.name) out.name = r.name.trim();
  if (r.brand.trim() !== r.orig.brand) out.brand = r.brand.trim() || null;
  if ((r.categoryId || '') !== r.orig.categoryId) out.categoryId = r.categoryId || null;
  if (!sameTags(r.tags, r.orig.tags)) out.tags = r.tags;
  const prices = r.prices.filter((p) => p.amount.trim() !== (r.orig.prices[p.variantId] ?? '')).map((p) => ({ variantId: p.variantId, amount: p.amount.trim() }));
  if (prices.length) out.prices = prices;
  return out;
}
const changed = computed(() => rows.value.map((r) => ({ r, c: rowChanges(r) })).filter((x) => Object.keys(x.c).length));
const isChanged = (r: GridRow, f: string) => f in rowChanges(r);
const priceChanged = (r: GridRow, variantId: string) => (rowChanges(r).prices as any[] | undefined)?.some((p) => p.variantId === variantId);

async function load() {
  loading.value = true;
  try {
    const ids: string[] = JSON.parse(sessionStorage.getItem('ch.grid.ids') ?? '[]');
    const out: GridRow[] = [];
    for (let i = 0; i < ids.length; i += 200) {
      const chunk = ids.slice(i, i + 200);
      const page = await api.get('/products', { ids: chunk.join(','), withPrices: true, includeArchived: true, pageSize: 200 });
      for (const p of page.data) {
        const prices = (p.prices ?? []).map((x: any) => ({ variantId: x.variantId, sku: x.sku, amount: x.amount ?? '' }));
        out.push({
          id: p.id,
          code: p.code,
          status: p.status,
          name: p.name,
          brand: p.brand ?? '',
          categoryId: p.categoryId ?? '',
          tags: [...p.tags],
          prices,
          orig: { name: p.name, brand: p.brand ?? '', categoryId: p.categoryId ?? '', tags: [...p.tags], prices: Object.fromEntries(prices.map((x: any) => [x.variantId, x.amount])) },
        });
      }
    }
    const order = new Map(ids.map((id, i) => [id, i]));
    rows.value = out.sort((a, b) => (order.get(a.id) ?? 0) - (order.get(b.id) ?? 0));
  } catch (e) {
    showError(e);
  } finally {
    loading.value = false;
  }
}

function fillAll(field: 'brand' | 'categoryId' | 'addTag') {
  for (const r of rows.value) {
    if (r.status === 'archived') continue;
    if (field === 'brand') r.brand = fill.brand;
    else if (field === 'categoryId') r.categoryId = fill.categoryId;
    else if (fill.addTag.trim() && !r.tags.includes(fill.addTag.trim())) r.tags = [...r.tags, fill.addTag.trim()];
  }
}

// ------------------------------------------------------------ preview / apply
const preview = ref<any>(null);
const result = ref<any>(null);
const busy = ref(false);
const operation = () => ({ type: 'edit', currency, rows: changed.value.map(({ r, c }) => ({ productId: r.id, ...c })) });

async function runPreview() {
  busy.value = true;
  try {
    preview.value = await api.post('/bulk/preview', { operation: operation() });
  } catch (e) {
    showError(e);
  } finally {
    busy.value = false;
  }
}
async function apply() {
  busy.value = true;
  try {
    const expected = Object.fromEntries(preview.value.items.map((i: any) => [i.key, i.fingerprint]));
    result.value = await api.post('/bulk/apply', { operation: operation(), expected });
    preview.value = null;
    await load();
  } catch (e) {
    showError(e);
  } finally {
    busy.value = false;
  }
}
async function undo() {
  busy.value = true;
  try {
    result.value = await api.post(`/bulk/batches/${result.value.id}/undo`);
    await load();
  } catch (e) {
    showError(e);
  } finally {
    busy.value = false;
  }
}

onBeforeRouteLeave(async () => {
  if (!changed.value.length) return true;
  return ElMessageBox.confirm(t('The grid has unsaved changes. Leave without applying them?'), t('Unsaved changes'), { type: 'warning', confirmButtonText: t('Leave'), cancelButtonText: t('Stay') })
    .then(() => true)
    .catch(() => false);
});
function beforeUnload(e: BeforeUnloadEvent) {
  if (changed.value.length) e.preventDefault();
}
onMounted(async () => {
  window.addEventListener('beforeunload', beforeUnload);
  const cats = await loadCategories();
  tree.value = buildTree(cats);
  categoryNames.value = new Map(cats.map((c) => [c.id, c.name]));
  api.get('/products/tags').then((x: any[]) => (allTags.value = x.map((y) => y.tag))).catch(() => {});
  load();
});
onBeforeUnmount(() => window.removeEventListener('beforeunload', beforeUnload));
</script>

<template>
  <div>
    <div class="page-header">
      <div>
        <router-link to="/products" class="muted">← {{ t('Products') }}</router-link>
        <h2>{{ t('Edit in a grid') }} <span class="muted">({{ rows.length }})</span></h2>
      </div>
      <div class="toolbar">
        <span class="muted">{{ t('{n} products changed', { n: changed.length }) }}</span>
        <el-button :disabled="!changed.length" @click="load">{{ t('Discard changes') }}</el-button>
        <el-button type="primary" :disabled="!changed.length" :loading="busy" @click="runPreview">{{ t('Preview changes') }}</el-button>
      </div>
    </div>

    <el-card shadow="never">
      <el-empty v-if="!loading && !rows.length" :description="t('Select products in the product list, then choose Bulk actions → Edit in a grid.')" />
      <template v-else>
        <div v-if="canFields" class="toolbar fill">
          <span class="muted">{{ t('Set for every row:') }}</span>
          <el-input v-model="fill.brand" size="small" :placeholder="t('Brand')" style="width: 140px" />
          <el-button size="small" @click="fillAll('brand')">{{ t('Apply') }}</el-button>
          <el-tree-select v-model="fill.categoryId" size="small" :data="tree" :props="{ label: 'name', children: 'children' }" node-key="id" check-strictly clearable :placeholder="t('Category')" style="width: 180px" />
          <el-button size="small" @click="fillAll('categoryId')">{{ t('Apply') }}</el-button>
          <el-select v-model="fill.addTag" size="small" filterable allow-create default-first-option :placeholder="t('Add tag')" style="width: 140px">
            <el-option v-for="x in allTags" :key="x" :label="x" :value="x" />
          </el-select>
          <el-button size="small" @click="fillAll('addTag')">{{ t('Apply') }}</el-button>
          <span class="muted hint">{{ t('Changed cells are highlighted; nothing is saved until you preview and apply.') }}</span>
        </div>
        <el-table v-loading="loading" :data="rows" size="small" border row-key="id" max-height="calc(100vh - 260px)" class="grid">
          <el-table-column :label="t('Code')" width="130" fixed>
            <template #default="{ row }">
              <router-link :to="`/products/${row.id}`" class="mono" target="_blank">{{ row.code }}</router-link>
              <el-tag v-if="row.status === 'archived'" size="small" type="info">{{ t('archived') }}</el-tag>
            </template>
          </el-table-column>
          <el-table-column :label="t('Name')" min-width="220">
            <template #default="{ row }">
              <el-input v-model="row.name" size="small" :disabled="!canFields || row.status === 'archived'" :class="{ dirty: isChanged(row, 'name') }" />
            </template>
          </el-table-column>
          <el-table-column :label="t('Brand')" width="150">
            <template #default="{ row }">
              <el-input v-model="row.brand" size="small" :disabled="!canFields || row.status === 'archived'" :class="{ dirty: isChanged(row, 'brand') }" />
            </template>
          </el-table-column>
          <el-table-column :label="t('Category')" width="190">
            <template #default="{ row }">
              <el-tree-select
                v-model="row.categoryId"
                size="small"
                :data="tree"
                :props="{ label: 'name', children: 'children' }"
                node-key="id"
                check-strictly
                clearable
                :disabled="!canFields || row.status === 'archived'"
                :class="{ dirty: isChanged(row, 'categoryId') }"
                style="width: 100%"
              />
            </template>
          </el-table-column>
          <el-table-column :label="t('Tags')" min-width="200">
            <template #default="{ row }">
              <el-select
                v-model="row.tags"
                size="small"
                multiple
                filterable
                allow-create
                default-first-option
                collapse-tags
                collapse-tags-tooltip
                :disabled="!canFields || row.status === 'archived'"
                :class="{ dirty: isChanged(row, 'tags') }"
                style="width: 100%"
              >
                <el-option v-for="x in allTags" :key="x" :label="x" :value="x" />
              </el-select>
            </template>
          </el-table-column>
          <el-table-column :label="`${t('Price')} (${currency})`" min-width="220">
            <template #default="{ row }">
              <div v-for="pr in row.prices" :key="pr.variantId" class="price-line">
                <span v-if="row.prices.length > 1" class="mono sku">{{ pr.sku }}</span>
                <el-input v-model="pr.amount" size="small" :disabled="!canPrices" :class="{ dirty: priceChanged(row, pr.variantId) }" :placeholder="t('no price')" />
              </div>
              <span v-if="!row.prices.length" class="muted">{{ t('No active SKU') }}</span>
            </template>
          </el-table-column>
        </el-table>
      </template>
    </el-card>

    <el-dialog :model-value="!!preview || !!result" :title="result ? t('Grid changes applied') : t('Preview changes')" width="820px" @close="(preview = null), (result = null)">
      <template v-if="preview">
        <el-alert type="info" :closable="false" style="margin-bottom: 8px">
          <template #title>{{ t('{c} changes, {u} unchanged, {e} cannot be done', { c: preview.summary.changes, u: preview.summary.unchanged, e: preview.summary.errors }) }}</template>
        </el-alert>
        <el-table :data="preview.items" size="small" max-height="400">
          <el-table-column :label="t('Item')" prop="label" min-width="200" show-overflow-tooltip />
          <el-table-column :label="t('Before → after')" min-width="280">
            <template #default="{ row }">
              <div v-for="(c, k) in changeLines(row, (id) => categoryNames.get(id))" :key="k" class="change">
                <span class="muted">{{ c.field }}:</span> <s class="muted">{{ c.from }}</s> → <b>{{ c.to }}</b>
              </div>
            </template>
          </el-table-column>
          <el-table-column :label="t('Status')" width="180">
            <template #default="{ row }">
              <el-tag size="small" :type="itemStatusTag(row.status)">{{ t(`bulk.item.${row.status}`) }}</el-tag>
              <div v-if="row.message" class="msg">{{ row.message }}</div>
            </template>
          </el-table-column>
        </el-table>
      </template>
      <template v-if="result">
        <el-alert :type="result.failed ? 'warning' : 'success'" :closable="false" show-icon style="margin-bottom: 8px">
          <template #title>
            {{ t('{ok} done, {failed} failed, {skipped} unchanged', { ok: result.succeeded, failed: result.failed, skipped: result.total - result.succeeded - result.failed }) }}
            <template v-if="result.undoneAt"> · {{ t('Undone') }}</template>
          </template>
        </el-alert>
        <el-table v-if="result.items.some((i: any) => i.status !== 'ok')" :data="result.items.filter((i: any) => i.status !== 'ok')" size="small" max-height="300">
          <el-table-column :label="t('Item')" prop="label" min-width="200" />
          <el-table-column :label="t('Status')" width="140">
            <template #default="{ row }"><el-tag size="small" :type="itemStatusTag(row.status)">{{ t(`bulk.item.${row.status}`) }}</el-tag></template>
          </el-table-column>
          <el-table-column :label="t('Message')" prop="message" min-width="220" />
        </el-table>
      </template>
      <template #footer>
        <template v-if="preview">
          <el-button @click="preview = null">{{ t('Back to the grid') }}</el-button>
          <el-button type="primary" :disabled="!preview.summary.changes" :loading="busy" @click="apply">{{ t('Apply {n} changes', { n: preview.summary.changes }) }}</el-button>
        </template>
        <template v-else-if="result">
          <el-button link type="primary" @click="router.push(`/bulk?batch=${result.id}`)">{{ t('Open in bulk history') }}</el-button>
          <el-button v-if="result.undoable" :loading="busy" @click="undo">{{ t('Undo this change') }}</el-button>
          <el-button type="primary" @click="result = null">{{ t('Close') }}</el-button>
        </template>
      </template>
    </el-dialog>
  </div>
</template>

<style scoped>
.fill {
  margin-bottom: 10px;
  flex-wrap: wrap;
}
.hint {
  font-size: 12px;
}
.grid :deep(.dirty .el-input__wrapper),
.grid :deep(.dirty .el-select__wrapper) {
  background: #fdf6ec;
  box-shadow: 0 0 0 1px var(--el-color-warning) inset;
}
.price-line {
  display: flex;
  align-items: center;
  gap: 6px;
  margin: 2px 0;
}
.sku {
  font-size: 11px;
  color: #909399;
  min-width: 80px;
}
.change {
  font-size: 12px;
}
.msg {
  font-size: 12px;
  color: #909399;
}
</style>
