<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, reactive, ref, watch } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { ElMessage, ElMessageBox } from 'element-plus';
import { api, ApiError, errorText, type Page } from '../api';
import { showError } from '../errors';
import { buildTree, loadCategories, type CategoryNode } from '../categories';
import { fmtDate } from '../format';
import { t } from '../i18n';
import { can } from '../session';
import { issueText, statusLabel, statusTag } from '../readiness';
import { rememberProductList } from '../productNav';
import { typingIn, useTablePrefs } from '../tablePrefs';
import { undoToast } from '../undo';
import BulkDialog from '../components/BulkDialog.vue';
import type { TableInstance } from 'element-plus';

interface Row {
  id: string;
  code: string;
  name: string;
  brand: string | null;
  categoryId: string | null;
  status: string;
  completeness: number;
  hasUnpublishedChanges: boolean;
  publishedVersion: number | null;
  skuCount: number;
  updatedAt: string;
  lockVersion: number;
  tags: string[];
  readiness?: Array<{ connectionId: string; status: string; issues: any[] }>;
  prices?: Array<{ variantId: string; sku: string; currency: string; amount: string | null; compareAtAmount: string | null }>;
}

const route = useRoute();
const router = useRouter();
const q = reactive({
  q: (route.query.q as string) ?? '',
  status: (route.query.status as string) ?? '',
  categoryId: (route.query.categoryId as string) ?? '',
  hasUnpublishedChanges: (route.query.hasUnpublishedChanges as string) ?? '',
  completenessBelow: route.query.completenessBelow ? Number(route.query.completenessBelow) : (undefined as number | undefined),
  sort: (route.query.sort as string) ?? '-updatedAt',
  readinessConnectionId: (route.query.readinessConnectionId as string) ?? '',
  readiness: (route.query.readiness as string) ?? '',
  tag: (route.query.tag as string) ?? '',
  missingBarcode: route.query.missingBarcode === 'true',
  belowReorderPoint: route.query.belowReorderPoint === 'true',
  withReadiness: false,
  withPrices: true,
  page: Number(route.query.page) || 1,
  pageSize: Number(route.query.pageSize) || Number(localStorage.getItem('ch.products.pageSize')) || 20,
});
const table = ref<TableInstance>();
const { prefs, shown, toggle, width, onResize, reset: resetColumns } = useTablePrefs('products', { hidden: ['brand'] });
const COLUMNS = ['name', 'brand', 'category', 'tags', 'price', 'skus', 'completeness', 'status', 'channels', 'updated'] as const;
const columnLabel: Record<(typeof COLUMNS)[number], string> = {
  name: 'Name',
  brand: 'Brand',
  category: 'Category',
  tags: 'Tags',
  price: 'Price',
  skus: 'SKUs',
  completeness: 'Completeness',
  status: 'Status',
  channels: 'Channels',
  updated: 'Updated',
};
/** Connections that receive products (readiness columns and filter). */
const channels = ref<Array<{ connectionId: string; connectionName: string }>>([]);
const filtered = computed(() => !!(q.q || q.status || q.categoryId || q.hasUnpublishedChanges || q.completenessBelow || q.readiness || q.tag || q.missingBarcode || q.belowReorderPoint));
const BLANK = { q: '', status: '', categoryId: '', hasUnpublishedChanges: '', completenessBelow: undefined, readiness: '', tag: '', missingBarcode: false, belowReorderPoint: false };
function clearFilters() {
  Object.assign(q, BLANK, { sort: '-updatedAt', readinessConnectionId: channels.value.length === 1 ? channels.value[0]!.connectionId : '' });
  activeView.value = null;
  search();
}
/** Set the filters from a query object (address, saved view). */
function applyQuery(query: Record<string, unknown>) {
  const str = (k: string) => (query[k] === undefined || query[k] === null ? '' : String(query[k]));
  Object.assign(q, BLANK, {
    q: str('q'),
    status: str('status'),
    categoryId: str('categoryId'),
    hasUnpublishedChanges: str('hasUnpublishedChanges'),
    completenessBelow: query.completenessBelow ? Number(query.completenessBelow) : undefined,
    readiness: str('readiness'),
    readinessConnectionId: str('readinessConnectionId') || q.readinessConnectionId,
    tag: str('tag'),
    missingBarcode: String(query.missingBarcode) === 'true',
    belowReorderPoint: String(query.belowReorderPoint) === 'true',
    sort: str('sort') || '-updatedAt',
    page: Number(query.page) || 1,
  });
}
const allTags = ref<string[]>([]);

// ------------------------------------------------------------- saved views
interface SavedView {
  id: string;
  name: string;
  query: Record<string, unknown>;
  columns: { hidden?: string[]; widths?: Record<string, number>; density?: 'small' | 'default' | 'large' } | null;
  isDefault: boolean;
}
const views = ref<SavedView[]>([]);
const activeView = ref<string | null>(null);
async function loadViews() {
  views.value = await api.get('/views', { list: 'products' }).catch(() => []);
}
function applyView(v: SavedView) {
  applyQuery(v.query);
  if (v.columns) {
    if (v.columns.hidden) prefs.hidden = [...v.columns.hidden];
    if (v.columns.widths) prefs.widths = { ...v.columns.widths };
    if (v.columns.density) prefs.density = v.columns.density;
  }
  activeView.value = v.id;
  load();
}
async function saveView() {
  const r = await ElMessageBox.prompt(t('Name of this view (filters, sort and columns are saved)'), t('Save view'), {
    inputValue: views.value.find((v) => v.id === activeView.value)?.name ?? '',
    inputValidator: (v: string) => (!!v?.trim() && v.trim().length <= 80) || t('Give a name of up to 80 characters'),
  }).catch(() => null);
  if (!r) return;
  const name = r.value.trim();
  const body = { query: urlQuery(), columns: { hidden: prefs.hidden, widths: prefs.widths, density: prefs.density } };
  try {
    const same = views.value.find((v) => v.name === name);
    const saved = same ? await api.patch(`/views/${same.id}`, body) : await api.post('/views', { list: 'products', name, ...body });
    activeView.value = saved.id;
    ElMessage.success(t('View saved'));
    loadViews();
  } catch (e) {
    showError(e);
  }
}
async function setDefaultView(v: SavedView) {
  try {
    await api.patch(`/views/${v.id}`, { isDefault: !v.isDefault });
    loadViews();
  } catch (e) {
    showError(e);
  }
}
async function deleteView(v: SavedView) {
  try {
    const gone = await api.del(`/views/${v.id}`);
    if (activeView.value === v.id) activeView.value = null;
    loadViews();
    undoToast(t('View "{name}" deleted', { name: v.name }), () =>
      api.post('/views', { list: 'products', name: gone.name, query: gone.query, columns: gone.columns, isDefault: gone.isDefault }),
      loadViews,
    );
  } catch (e) {
    showError(e);
  }
}

// ------------------------------------------------------------------- bulk
const bulkOpen = ref(false);
const bulkType = ref('price');
function openBulk(type: string) {
  if (type === 'grid') {
    sessionStorage.setItem('ch.grid.ids', JSON.stringify(selected.value.map((r) => r.id)));
    router.push('/products/grid');
    return;
  }
  bulkType.value = type;
  bulkOpen.value = true;
}
const page = ref<Page<Row>>({ data: [], page: 1, pageSize: 20, total: 0 });
// true until the first load: no empty state flashes before the data arrives.
const loading = ref(true);
const tree = ref<CategoryNode[]>([]);
const categoryNames = ref(new Map<string, string>());
/** Selected products, kept across pages (and across searches until cleared). */
const selected = ref<Row[]>([]);
function clearSelection() {
  table.value?.clearSelection();
  selected.value = [];
}
const selectingAll = ref(false);
/** Select every product matching the filters, up to the batch limit (500). */
async function selectAllMatching() {
  selectingAll.value = true;
  try {
    const all = new Map(selected.value.map((r) => [r.id, r]));
    for (let p = 1; all.size < 500; p++) {
      const res = await api.get<Page<Row>>('/products', { ...listQuery(), withReadiness: false, withPrices: false, page: p, pageSize: 200 });
      for (const r of res.data) if (all.size < 500) all.set(r.id, r);
      if (p * 200 >= res.total) break;
    }
    selected.value = [...all.values()];
    for (const r of page.value.data) table.value?.toggleRowSelection(r, true, false);
  } catch (e) {
    showError(e);
  } finally {
    selectingAll.value = false;
  }
}
function onSelect(rows: Row[]) {
  // Element Plus reports the rows it knows about: keep the off-page selection.
  const onPage = new Set(page.value.data.map((r) => r.id));
  selected.value = [...selected.value.filter((r) => !onPage.has(r.id)), ...rows.filter((r) => onPage.has(r.id))];
}

const createOpen = ref(false);
const createForm = reactive({ code: '', name: '', categoryId: '' });

function listQuery() {
  return { ...q, readiness: q.readiness && q.readinessConnectionId ? q.readiness : undefined, readinessConnectionId: q.readiness ? q.readinessConnectionId : undefined };
}
/** The filters as URL query: the address can be shared and survives a reload. */
function urlQuery() {
  const out: Record<string, string> = {};
  for (const k of ['q', 'status', 'categoryId', 'hasUnpublishedChanges', 'readiness', 'readinessConnectionId', 'tag'] as const) if (q[k]) out[k] = q[k];
  if (q.missingBarcode) out.missingBarcode = 'true';
  if (q.belowReorderPoint) out.belowReorderPoint = 'true';
  if (q.completenessBelow) out.completenessBelow = String(q.completenessBelow);
  if (q.sort !== '-updatedAt') out.sort = q.sort;
  if (q.page > 1) out.page = String(q.page);
  return out;
}
async function copyLink() {
  const url = router.resolve({ path: '/products', query: urlQuery() }).href;
  try {
    await navigator.clipboard.writeText(new URL(url, location.href).href);
    ElMessage.success(t('Link copied'));
  } catch {
    ElMessage.info(new URL(url, location.href).href);
  }
}

async function load() {
  loading.value = true;
  try {
    page.value = await api.get('/products', listQuery());
    router.replace({ query: urlQuery() }).catch(() => {});
    rememberProductList(page.value.data.map((r) => r.id));
    localStorage.setItem('ch.products.pageSize', String(q.pageSize));
    await nextTick();
    // Rows selected on an earlier visit of this page show as selected again.
    const ids = new Set(selected.value.map((r) => r.id));
    for (const r of page.value.data) if (ids.has(r.id)) table.value?.toggleRowSelection(r, true, false);
    current.value = Math.min(current.value, page.value.data.length - 1);
  } catch (e) {
    showError(e);
  } finally {
    loading.value = false;
  }
}

// ------------------------------------------------------- keyboard in the list
/** Row with keyboard focus: ↑/↓ (or j/k) move, Enter opens, x selects. */
const current = ref(-1);
function setCurrent(i: number) {
  current.value = Math.max(0, Math.min(i, page.value.data.length - 1));
  table.value?.setCurrentRow(page.value.data[current.value]);
  nextTick(() => document.querySelector('.products-table .current-row')?.scrollIntoView({ block: 'nearest' }));
}
function onKey(e: KeyboardEvent) {
  if (typingIn(e) || e.metaKey || e.ctrlKey || e.altKey || !page.value.data.length) return;
  const rows = page.value.data;
  if (e.key === 'ArrowDown' || e.key === 'j') {
    e.preventDefault();
    if (current.value === rows.length - 1 && q.page * q.pageSize < page.value.total) {
      q.page++;
      current.value = 0;
      load().then(() => setCurrent(0));
    } else setCurrent(current.value + 1);
  } else if (e.key === 'ArrowUp' || e.key === 'k') {
    e.preventDefault();
    if (current.value <= 0 && q.page > 1) {
      q.page--;
      load().then(() => setCurrent(page.value.data.length - 1));
    } else setCurrent(current.value - 1);
  } else if (e.key === 'Enter' && current.value >= 0) {
    e.preventDefault();
    router.push(`/products/${rows[current.value]!.id}`);
  } else if (e.key === 'x' && current.value >= 0) {
    const r = rows[current.value]!;
    table.value?.toggleRowSelection(r, !selected.value.some((s) => s.id === r.id));
  } else if (e.key === '/') {
    e.preventDefault();
    (document.querySelector('.products-search input') as HTMLInputElement | null)?.focus();
  }
}
onMounted(() => window.addEventListener('keydown', onKey));
onBeforeUnmount(() => window.removeEventListener('keydown', onKey));

// ------------------------------------------------------ inline quick edit
/** Price editing in the row: one input per active variant, in the library currency. */
const priceEdit = reactive<{ id: string; values: Record<string, string>; saving: boolean }>({ id: '', values: {}, saving: false });
function openPrice(row: Row) {
  priceEdit.id = row.id;
  priceEdit.values = Object.fromEntries((row.prices ?? []).map((p) => [p.sku, p.amount ?? '']));
}
async function savePrice(row: Row) {
  const items = (row.prices ?? [])
    .filter((p) => (priceEdit.values[p.sku] ?? '') !== (p.amount ?? '') && priceEdit.values[p.sku] !== '')
    .map((p) => ({ sku: p.sku, currency: p.currency, amount: priceEdit.values[p.sku]!.trim(), compareAtAmount: p.compareAtAmount }));
  if (!items.length) {
    priceEdit.id = '';
    return;
  }
  priceEdit.saving = true;
  try {
    await api.post('/prices/batch', { items });
    for (const p of row.prices ?? []) if (items.some((i) => i.sku === p.sku)) p.amount = Number(priceEdit.values[p.sku]).toFixed(2);
    priceEdit.id = '';
    ElMessage.success(t('Price saved'));
  } catch (e) {
    showError(e);
  } finally {
    priceEdit.saving = false;
  }
}
function priceText(row: Row) {
  const amounts = (row.prices ?? []).map((p) => p.amount).filter((a): a is string => a !== null).map(Number);
  if (!amounts.length) return '—';
  const cur = row.prices![0]!.currency;
  const lo = Math.min(...amounts);
  const hi = Math.max(...amounts);
  return lo === hi ? `${cur} ${lo.toFixed(2)}` : `${cur} ${lo.toFixed(2)}–${hi.toFixed(2)}`;
}

/** Status from the row: publish the draft, archive or restore. */
async function statusAction(row: Row, action: 'publish' | 'archive' | 'restore') {
  try {
    const res = await api.post(`/products/${row.id}/${action}`, action === 'publish' ? { lockVersion: row.lockVersion } : undefined);
    Object.assign(row, {
      status: res.status,
      lockVersion: res.lockVersion,
      hasUnpublishedChanges: res.hasUnpublishedChanges,
      publishedVersion: res.publishedVersion,
      updatedAt: res.updatedAt,
    });
    if (action === 'archive') {
      undoToast(t('{code} archived', { code: row.code }), () => api.post(`/products/${row.id}/restore`), load);
    } else ElMessage.success(action === 'publish' ? t('Published version {n}', { n: res.publishedVersion }) : t('Saved'));
  } catch (e) {
    if (e instanceof ApiError && e.code === 'version_conflict') {
      ElMessage.warning(t('Someone else saved this product meanwhile. The list was reloaded.'));
      load();
    } else showError(e);
  }
}

function search() {
  q.page = 1;
  load();
}

function onSort({ prop, order }: { prop: string; order: string | null }) {
  q.sort = order ? `${order === 'descending' ? '-' : ''}${prop}` : '-updatedAt';
  load();
}

async function create() {
  try {
    const p = await api.post('/products', {
      code: createForm.code,
      name: createForm.name,
      categoryId: createForm.categoryId || null,
    });
    createOpen.value = false;
    router.push(`/products/${p.id}`);
  } catch (e) {
    showError(e);
  }
}


const statusType = (s: string) => (s === 'published' ? 'success' : s === 'archived' ? 'info' : 'warning');
const completenessColor = (n: number) => (n >= 80 ? '#67c23a' : n >= 50 ? '#e6a23c' : '#f56c6c');

onMounted(async () => {
  if (route.query.new && can('catalog.write')) createOpen.value = true;
  try {
    channels.value = await api.get('/readiness/summary');
  } catch {
    channels.value = [];
  }
  q.withReadiness = channels.value.length > 0;
  if (!q.readinessConnectionId && channels.value.length === 1) q.readinessConnectionId = channels.value[0]!.connectionId;
  const cats = await loadCategories();
  tree.value = buildTree(cats);
  categoryNames.value = new Map(cats.map((c) => [c.id, c.name]));
  api.get('/products/tags').then((x: Array<{ tag: string }>) => (allTags.value = x.map((y) => y.tag))).catch(() => {});
  await loadViews();
  // The plain list opens the default view, if there is one.
  const def = views.value.find((v) => v.isDefault);
  if (def && !Object.keys(route.query).length) applyView(def);
  else load();
});

// Links to the list with other filters (inbox, command palette) while it is open.
watch(
  () => route.query,
  (nq) => {
    const mine = JSON.stringify(urlQuery());
    const theirs = JSON.stringify(Object.fromEntries(Object.entries(nq).filter(([k]) => k !== 'pageSize')));
    if (mine === theirs || route.path !== '/products') return;
    applyQuery(nq as Record<string, unknown>);
    activeView.value = null;
    load();
  },
);
</script>

<template>
  <div>
    <div class="page-header">
      <h2>{{ t('Products') }}</h2>
      <div class="toolbar">
        <el-dropdown trigger="click" @command="(c: string) => (c.startsWith('view:') ? applyView(views.find((v) => v.id === c.slice(5))!) : c === 'save' ? saveView() : null)">
          <el-button>
            {{ t('Views') }}<template v-if="activeView">: {{ views.find((v) => v.id === activeView)?.name }}</template> ▾
          </el-button>
          <template #dropdown>
            <el-dropdown-menu class="views-menu">
              <el-dropdown-item v-for="v in views" :key="v.id" :command="`view:${v.id}`">
                <span class="view-name">{{ v.name }}</span>
                <el-tooltip :content="v.isDefault ? t('Opens when you open Products (click to unset)') : t('Open this view when you open Products')">
                  <el-button link size="small" :type="v.isDefault ? 'warning' : 'info'" @click.stop="setDefaultView(v)">{{ v.isDefault ? '★' : '☆' }}</el-button>
                </el-tooltip>
                <el-button link size="small" type="danger" @click.stop="deleteView(v)">✕</el-button>
              </el-dropdown-item>
              <el-dropdown-item v-if="!views.length" disabled>{{ t('No saved views yet') }}</el-dropdown-item>
              <el-dropdown-item command="save" divided>{{ t('Save current view…') }}</el-dropdown-item>
            </el-dropdown-menu>
          </template>
        </el-dropdown>
        <el-dropdown trigger="click" :disabled="!selected.length" @command="openBulk">
          <el-button :disabled="!selected.length">{{ t('Bulk actions') }} ({{ selected.length }}) ▾</el-button>
          <template #dropdown>
            <el-dropdown-menu>
              <el-dropdown-item v-if="can('catalog.write') || can('pricing.write')" command="grid">{{ t('Edit in a grid') }}</el-dropdown-item>
              <el-dropdown-item v-if="can('pricing.write')" command="price" divided>{{ t('Change prices') }}</el-dropdown-item>
              <el-dropdown-item v-if="can('inventory.write')" command="stock">{{ t('Adjust stock') }}</el-dropdown-item>
              <el-dropdown-item v-if="can('catalog.write')" command="fields">{{ t('Category, brand, tags, find & replace') }}</el-dropdown-item>
              <el-dropdown-item v-if="can('catalog.write') || can('catalog.publish')" command="status">{{ t('Publish / archive') }}</el-dropdown-item>
              <el-dropdown-item v-if="can('collections.write')" command="collection">{{ t('Add to / remove from a collection') }}</el-dropdown-item>
              <el-dropdown-item v-if="can('sync.operate')" command="push">{{ t('Push to a store') }}</el-dropdown-item>
            </el-dropdown-menu>
          </template>
        </el-dropdown>
        <el-button v-if="can('catalog.write')" type="primary" @click="createOpen = true">
          {{ t('New product') }}
        </el-button>
      </div>
    </div>

    <el-card shadow="never">
      <div class="toolbar" style="margin-bottom: 12px">
        <el-input
          v-model="q.q"
          class="products-search"
          :placeholder="t('Search name, code, brand, SKU, barcode') + ' ( / )'"
          clearable
          style="width: 300px"
          @keyup.enter="search"
          @clear="search"
        />
        <el-select v-model="q.status" :placeholder="t('Status')" clearable style="width: 140px" @change="search">
          <el-option :label="t('Draft')" value="draft" />
          <el-option :label="t('Published')" value="published" />
          <el-option :label="t('Archived')" value="archived" />
        </el-select>
        <el-tree-select
          v-model="q.categoryId"
          :data="tree"
          :props="{ label: 'name', children: 'children' }"
          node-key="id"
          check-strictly
          clearable
          :placeholder="t('Category')"
          style="width: 200px"
          @change="search"
        />
        <el-select
          v-model="q.hasUnpublishedChanges"
          :placeholder="t('Changes')"
          clearable
          style="width: 170px"
          @change="search"
        >
          <el-option :label="t('Unpublished changes')" value="true" />
          <el-option :label="t('Up to date')" value="false" />
        </el-select>
        <el-input-number
          v-model="q.completenessBelow"
          :min="1"
          :max="100"
          :placeholder="t('Completeness below')"
          controls-position="right"
          style="width: 180px"
          @change="search"
        />
        <el-select v-model="q.tag" :placeholder="t('Tag')" clearable filterable style="width: 140px" @change="search">
          <el-option v-for="x in allTags" :key="x" :label="x" :value="x" />
        </el-select>
        <el-checkbox v-model="q.missingBarcode" :label="t('Missing barcode')" border size="default" @change="search" />
        <el-checkbox v-if="can('inventory.read')" v-model="q.belowReorderPoint" :label="t('To reorder')" border size="default" @change="search" />
        <template v-if="channels.length">
          <el-select v-if="channels.length > 1" v-model="q.readinessConnectionId" :placeholder="t('Channel')" clearable style="width: 150px" @change="q.readiness && search()">
            <el-option v-for="c in channels" :key="c.connectionId" :label="c.connectionName" :value="c.connectionId" />
          </el-select>
          <el-select v-model="q.readiness" :placeholder="t('Channel readiness')" clearable style="width: 170px" :disabled="!q.readinessConnectionId" @change="search">
            <el-option :label="t('Not ready (warning or blocked)')" value="not_ready" />
            <el-option :label="statusLabel('blocked')" value="blocked" />
            <el-option :label="statusLabel('warning')" value="warning" />
            <el-option :label="statusLabel('ready')" value="ready" />
          </el-select>
        </template>
        <el-button @click="search">{{ t('Search') }}</el-button>
        <el-button v-if="filtered" link type="primary" @click="clearFilters">{{ t('Clear filters') }}</el-button>
        <span class="spacer" />
        <el-tooltip :content="t('Copy a link to this list with its filters')">
          <el-button link @click="copyLink">🔗 {{ t('Share link') }}</el-button>
        </el-tooltip>
        <el-radio-group v-model="prefs.density" size="small">
          <el-tooltip :content="t('Compact rows')"><el-radio-button value="small">≡</el-radio-button></el-tooltip>
          <el-tooltip :content="t('Normal rows')"><el-radio-button value="default">☰</el-radio-button></el-tooltip>
          <el-tooltip :content="t('Roomy rows')"><el-radio-button value="large">▤</el-radio-button></el-tooltip>
        </el-radio-group>
        <el-popover trigger="click" width="220" placement="bottom-end">
          <template #reference><el-button size="small">{{ t('Columns') }}</el-button></template>
          <div class="col-list">
            <el-checkbox
              v-for="c in COLUMNS.filter((c) => c !== 'channels' || channels.length)"
              :key="c"
              :model-value="shown(c)"
              :label="t(columnLabel[c])"
              @change="toggle(c, !!$event)"
            />
          </div>
          <el-divider style="margin: 8px 0" />
          <div class="muted" style="font-size: 12px">{{ t('Drag a column edge to resize it. Your choices are remembered in this browser.') }}</div>
          <el-button link type="primary" size="small" @click="resetColumns">{{ t('Reset columns') }}</el-button>
        </el-popover>
      </div>

      <el-alert v-if="selected.length" type="info" :closable="false" class="selection-bar">
        <template #title>
          {{ t('{n} selected', { n: selected.length }) }}
          <template v-if="selected.length < Math.min(page.total, 500)">
            · <el-button link type="primary" :loading="selectingAll" @click="selectAllMatching">
              {{ page.total > 500 ? t('Select the first 500 matching') : t('Select all {n} matching', { n: page.total }) }}
            </el-button>
          </template>
          · <el-button link @click="clearSelection">{{ t('Clear selection') }}</el-button>
          <span class="muted"> · {{ t('The selection is kept when you change page.') }}</span>
        </template>
      </el-alert>

      <el-empty v-if="!loading && !page.total && !filtered" :description="t('No products yet. Create one, bring them in from a spreadsheet, or link the products of a store you already run.')">
        <el-button v-if="can('catalog.write')" type="primary" @click="createOpen = true">{{ t('New product') }}</el-button>
        <el-button @click="router.push('/import-export')">{{ t('Import from a file') }}</el-button>
        <el-button v-if="can('channels.manage') || can('sync.operate')" @click="router.push('/channels')">{{ t('Link a store') }}</el-button>
      </el-empty>

      <el-table
        v-else
        ref="table"
        v-loading="loading"
        :data="page.data"
        row-key="id"
        class="products-table"
        :size="prefs.density"
        highlight-current-row
        border
        @selection-change="onSelect"
        @sort-change="onSort"
        @header-dragend="onResize"
        @row-dblclick="(row: Row) => router.push(`/products/${row.id}`)"
        @current-change="(row: Row | null) => row && (current = page.data.indexOf(row))"
      >
        <el-table-column type="selection" width="40" reserve-selection />
        <el-table-column column-key="code" :label="t('Code')" prop="code" sortable="custom" :width="width('code', 150)">
          <template #default="{ row }">
            <router-link :to="`/products/${row.id}`" class="mono">{{ row.code }}</router-link>
          </template>
        </el-table-column>
        <el-table-column v-if="shown('name')" column-key="name" :label="t('Name')" prop="name" sortable="custom" :min-width="200" :width="prefs.widths.name" />
        <el-table-column v-if="shown('brand')" column-key="brand" :label="t('Brand')" prop="brand" :width="width('brand', 130)" />
        <el-table-column v-if="shown('category')" column-key="category" :label="t('Category')" :width="width('category', 140)">
          <template #default="{ row }">{{ row.categoryId ? categoryNames.get(row.categoryId) : '—' }}</template>
        </el-table-column>
        <el-table-column v-if="shown('tags')" column-key="tags" :label="t('Tags')" :width="width('tags', 160)">
          <template #default="{ row }">
            <el-tag v-for="x in row.tags" :key="x" size="small" effect="plain" class="tag-chip" @click.stop="(q.tag = x), search()">{{ x }}</el-tag>
          </template>
        </el-table-column>
        <el-table-column v-if="shown('price')" column-key="price" :label="t('Price')" :width="width('price', 150)">
          <template #default="{ row }">
            <el-popover
              v-if="can('pricing.write') && row.prices?.length && row.status !== 'archived'"
              :visible="priceEdit.id === row.id"
              placement="bottom-start"
              width="320"
            >
              <template #reference>
                <span class="quick-edit" :title="t('Click to edit')" @click.stop="openPrice(row)">{{ priceText(row) }} ✎</span>
              </template>
              <div v-for="pr in row.prices" :key="pr.sku" class="price-row">
                <span class="mono ellipsis">{{ pr.sku }}</span>
                <el-input v-model="priceEdit.values[pr.sku]" size="small" style="width: 150px" @keyup.enter="savePrice(row)" @keyup.esc="priceEdit.id = ''">
                  <template #prepend>{{ pr.currency }}</template>
                </el-input>
              </div>
              <div class="muted" style="font-size: 12px; margin: 4px 0">{{ t('Changes the selling price right away; publish is not needed.') }}</div>
              <div style="text-align: right">
                <el-button size="small" @click="priceEdit.id = ''">{{ t('Cancel') }}</el-button>
                <el-button size="small" type="primary" :loading="priceEdit.saving" @click="savePrice(row)">{{ t('Save') }}</el-button>
              </div>
            </el-popover>
            <span v-else>{{ priceText(row) }}</span>
          </template>
        </el-table-column>
        <el-table-column v-if="shown('skus')" column-key="skus" :label="t('SKUs')" prop="skuCount" :width="width('skus', 70)" align="right" />
        <el-table-column v-if="shown('completeness')" column-key="completeness" :label="t('Completeness')" prop="completeness" sortable="custom" :width="width('completeness', 150)">
          <template #default="{ row }">
            <el-progress :percentage="row.completeness" :color="completenessColor(row.completeness)" />
          </template>
        </el-table-column>
        <el-table-column v-if="shown('status')" column-key="status" :label="t('Status')" :width="width('status', 190)">
          <template #default="{ row }">
            <el-dropdown v-if="can('catalog.write') || can('catalog.publish')" trigger="click" @command="(c: any) => statusAction(row, c)">
              <span class="quick-edit">
                <el-tag :type="statusType(row.status)" size="small">{{ t(row.status) }} ▾</el-tag>
              </span>
              <template #dropdown>
                <el-dropdown-menu>
                  <el-dropdown-item v-if="can('catalog.publish') && row.status !== 'archived'" command="publish" :disabled="!row.hasUnpublishedChanges">
                    {{ t('Publish') }}
                  </el-dropdown-item>
                  <el-dropdown-item v-if="can('catalog.write') && row.status !== 'archived'" command="archive">{{ t('Archive') }}</el-dropdown-item>
                  <el-dropdown-item v-if="can('catalog.write') && row.status === 'archived'" command="restore">{{ t('Restore') }}</el-dropdown-item>
                </el-dropdown-menu>
              </template>
            </el-dropdown>
            <el-tag v-else :type="statusType(row.status)" size="small">{{ t(row.status) }}</el-tag>
            <span v-if="row.publishedVersion" class="muted"> v{{ row.publishedVersion }}</span>
            <el-tag v-if="row.hasUnpublishedChanges && row.status !== 'archived'" size="small" type="danger" effect="plain" style="margin-left: 4px">
              {{ t('changed') }}
            </el-tag>
          </template>
        </el-table-column>
        <el-table-column v-if="channels.length && shown('channels')" column-key="channels" :label="t('Channels')" :width="width('channels', 150)">
          <template #default="{ row }">
            <el-tooltip v-for="r in row.readiness ?? []" :key="r.connectionId" placement="top" :disabled="!r.issues.length">
              <template #content>
                <div>{{ channels.find((c) => c.connectionId === r.connectionId)?.connectionName }} · {{ statusLabel(r.status) }}</div>
                <div v-for="(i, k) in r.issues" :key="k">{{ i.severity === 'block' ? '⛔' : '⚠️' }} {{ issueText(i) }}</div>
              </template>
              <el-tag :type="statusTag(r.status)" size="small" effect="plain" style="margin: 0 4px 2px 0">
                {{ channels.length > 1 ? channels.find((c) => c.connectionId === r.connectionId)?.connectionName : statusLabel(r.status) }}
              </el-tag>
            </el-tooltip>
          </template>
        </el-table-column>
        <el-table-column v-if="shown('updated')" column-key="updated" :label="t('Updated')" prop="updatedAt" sortable="custom" :width="width('updated', 160)">
          <template #default="{ row }">{{ fmtDate(row.updatedAt) }}</template>
        </el-table-column>
        <template #empty>
          <div v-if="!loading" class="no-match">
            <div>{{ t('No products match these filters.') }}</div>
            <el-button size="small" @click="clearFilters">{{ t('Clear filters') }}</el-button>
          </div>
          <span v-else />
        </template>
      </el-table>
      <div v-show="!loading || page.total" class="pager">
        <span class="muted keys-hint">{{ t('↑ ↓ move · Enter open · x select · / search') }}</span>
        <el-pagination
          v-model:current-page="q.page"
          v-model:page-size="q.pageSize"
          :total="page.total"
          :page-sizes="[20, 50, 100, 200]"
          layout="total, sizes, prev, pager, next"
          @current-change="load"
          @size-change="search"
        />
      </div>
    </el-card>

    <el-dialog v-model="createOpen" :title="t('New product')" width="460px">
      <el-form label-position="top">
        <el-form-item :label="t('Code')" required>
          <el-input v-model="createForm.code" :placeholder="t('Unique internal code')" />
        </el-form-item>
        <el-form-item :label="t('Name')" required><el-input v-model="createForm.name" /></el-form-item>
        <el-form-item :label="t('Category')">
          <el-tree-select
            v-model="createForm.categoryId"
            :data="tree"
            :props="{ label: 'name', children: 'children' }"
            node-key="id"
            check-strictly
            clearable
            style="width: 100%"
          />
        </el-form-item>
      </el-form>
      <template #footer>
        <el-button @click="createOpen = false">{{ t('Cancel') }}</el-button>
        <el-button type="primary" @click="create">{{ t('Create') }}</el-button>
      </template>
    </el-dialog>

    <BulkDialog v-model="bulkOpen" :product-ids="selected.map((r) => r.id)" :type="bulkType" @done="load" />
  </div>
</template>

<style scoped>
.spacer {
  flex: 1;
}
.col-list {
  display: flex;
  flex-direction: column;
}
.no-match {
  padding: 24px 0;
  line-height: 2.2;
  color: #8a919f;
}
.tag-chip {
  margin: 0 4px 2px 0;
  cursor: pointer;
}
.view-name {
  min-width: 140px;
  display: inline-block;
}
.selection-bar {
  margin-bottom: 8px;
}
.quick-edit {
  cursor: pointer;
}
.quick-edit:hover {
  color: var(--el-color-primary);
}
.price-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  margin-bottom: 4px;
}
.keys-hint {
  font-size: 12px;
  margin-right: auto;
}
.pager {
  display: flex;
  align-items: center;
}
</style>
