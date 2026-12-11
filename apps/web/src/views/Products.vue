<script setup lang="ts">
import { computed, onMounted, reactive, ref } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { ElMessage } from 'element-plus';
import { api, errorText, type Page } from '../api';
import { showError } from '../errors';
import { buildTree, loadCategories, type CategoryNode } from '../categories';
import { fmtDate } from '../format';
import { t } from '../i18n';
import { can } from '../session';
import { issueText, statusLabel, statusTag } from '../readiness';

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
  readiness?: Array<{ connectionId: string; status: string; issues: any[] }>;
}

const route = useRoute();
const router = useRouter();
const q = reactive({
  q: (route.query.q as string) ?? '',
  status: (route.query.status as string) ?? '',
  categoryId: (route.query.categoryId as string) ?? '',
  hasUnpublishedChanges: (route.query.hasUnpublishedChanges as string) ?? '',
  completenessBelow: undefined as number | undefined,
  sort: (route.query.sort as string) ?? '-updatedAt',
  readinessConnectionId: (route.query.readinessConnectionId as string) ?? '',
  readiness: (route.query.readiness as string) ?? '',
  withReadiness: false,
  page: 1,
  pageSize: 20,
});
/** Connections that receive products (readiness columns and filter). */
const channels = ref<Array<{ connectionId: string; connectionName: string }>>([]);
const filtered = computed(() => !!(q.q || q.status || q.categoryId || q.hasUnpublishedChanges || q.completenessBelow || q.readiness));
function clearFilters() {
  Object.assign(q, { q: '', status: '', categoryId: '', hasUnpublishedChanges: '', completenessBelow: undefined, readiness: '', readinessConnectionId: '' });
  search();
}
const page = ref<Page<Row>>({ data: [], page: 1, pageSize: 20, total: 0 });
const loading = ref(false);
const tree = ref<CategoryNode[]>([]);
const categoryNames = ref(new Map<string, string>());
const selected = ref<Row[]>([]);

const createOpen = ref(false);
const createForm = reactive({ code: '', name: '', categoryId: '' });
const batchOpen = ref(false);
const batchForm = reactive({ brand: '', categoryId: '' });

async function load() {
  loading.value = true;
  try {
    const query = { ...q, readiness: q.readiness && q.readinessConnectionId ? q.readiness : undefined, readinessConnectionId: q.readiness ? q.readinessConnectionId : undefined };
    page.value = await api.get('/products', query);
  } catch (e) {
    showError(e);
  } finally {
    loading.value = false;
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

async function batchUpdate() {
  const body: Record<string, unknown> = { ids: selected.value.map((r) => r.id) };
  if (batchForm.brand) body.brand = batchForm.brand;
  if (batchForm.categoryId) body.categoryId = batchForm.categoryId;
  try {
    const res = await api.post('/products/batch-update', body);
    if (res.failed) {
      const first = res.results.find((r: any) => !r.ok);
      ElMessage.warning(t('{ok} updated, {failed} failed: {reason}', {
        ok: res.updated,
        failed: res.failed,
        reason: first?.error?.message ?? '',
      }));
    } else ElMessage.success(t('{ok} updated', { ok: res.updated }));
    batchOpen.value = false;
    load();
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
  load();
});
</script>

<template>
  <div>
    <div class="page-header">
      <h2>{{ t('Products') }}</h2>
      <div class="toolbar">
        <el-button v-if="can('catalog.write')" :disabled="!selected.length" @click="batchOpen = true">
          {{ t('Batch edit') }} ({{ selected.length }})
        </el-button>
        <el-button v-if="can('catalog.write')" type="primary" @click="createOpen = true">
          {{ t('New product') }}
        </el-button>
      </div>
    </div>

    <el-card shadow="never">
      <div class="toolbar" style="margin-bottom: 12px">
        <el-input
          v-model="q.q"
          :placeholder="t('Search name, code, brand, SKU, barcode')"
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
      </div>

      <el-empty v-if="!loading && !page.total && !filtered" :description="t('No products yet. Create one, bring them in from a spreadsheet, or link the products of a store you already run.')">
        <el-button v-if="can('catalog.write')" type="primary" @click="createOpen = true">{{ t('New product') }}</el-button>
        <el-button @click="router.push('/import-export')">{{ t('Import from a file') }}</el-button>
        <el-button v-if="can('channels.manage') || can('sync.operate')" @click="router.push('/channels')">{{ t('Link a store') }}</el-button>
      </el-empty>

      <el-table
        v-else
        v-loading="loading"
        :data="page.data"
        row-key="id"
        @selection-change="selected = $event"
        @sort-change="onSort"
      >
        <el-table-column type="selection" width="40" />
        <el-table-column :label="t('Code')" prop="code" sortable="custom" width="150">
          <template #default="{ row }">
            <router-link :to="`/products/${row.id}`" class="mono">{{ row.code }}</router-link>
          </template>
        </el-table-column>
        <el-table-column :label="t('Name')" prop="name" sortable="custom" min-width="200" />
        <el-table-column :label="t('Brand')" prop="brand" width="130" />
        <el-table-column :label="t('Category')" width="140">
          <template #default="{ row }">{{ row.categoryId ? categoryNames.get(row.categoryId) : '—' }}</template>
        </el-table-column>
        <el-table-column :label="t('SKUs')" prop="skuCount" width="70" align="right" />
        <el-table-column :label="t('Completeness')" prop="completeness" sortable="custom" width="150">
          <template #default="{ row }">
            <el-progress :percentage="row.completeness" :color="completenessColor(row.completeness)" />
          </template>
        </el-table-column>
        <el-table-column :label="t('Status')" width="170">
          <template #default="{ row }">
            <el-tag :type="statusType(row.status)" size="small">{{ t(row.status) }}</el-tag>
            <span v-if="row.publishedVersion" class="muted"> v{{ row.publishedVersion }}</span>
            <el-tag v-if="row.hasUnpublishedChanges && row.status !== 'archived'" size="small" type="danger" effect="plain" style="margin-left: 4px">
              {{ t('changed') }}
            </el-tag>
          </template>
        </el-table-column>
        <el-table-column v-if="channels.length" :label="t('Channels')" width="150">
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
        <el-table-column :label="t('Updated')" prop="updatedAt" sortable="custom" width="160">
          <template #default="{ row }">{{ fmtDate(row.updatedAt) }}</template>
        </el-table-column>
      </el-table>
      <div class="pager">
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

    <el-dialog v-model="batchOpen" :title="t('Batch edit {n} products', { n: selected.length })" width="460px">
      <p class="muted">{{ t('Only filled fields are changed.') }}</p>
      <el-form label-position="top">
        <el-form-item :label="t('Brand')"><el-input v-model="batchForm.brand" /></el-form-item>
        <el-form-item :label="t('Category')">
          <el-tree-select
            v-model="batchForm.categoryId"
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
        <el-button @click="batchOpen = false">{{ t('Cancel') }}</el-button>
        <el-button type="primary" @click="batchUpdate">{{ t('Apply') }}</el-button>
      </template>
    </el-dialog>
  </div>
</template>
