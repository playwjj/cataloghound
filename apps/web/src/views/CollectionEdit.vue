<script setup lang="ts">
import { computed, onMounted, reactive, ref, watch } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { ElMessage, ElMessageBox } from 'element-plus';
import { api, ApiError, errorText, type Page } from '../api';
import { loadCategories, type Category } from '../categories';
import { MODE_TAG, OPERATOR_LABELS, RULE_FIELDS, SORT_MODES, fieldSpec, modeLabel, sortLabel, type Rule } from '../collections';
import { fmtDate } from '../format';
import { t } from '../i18n';
import { can } from '../session';
import JobDrawer from '../components/JobDrawer.vue';
import RichTextEditor from '../components/RichTextEditor.vue';

const route = useRoute();
const router = useRouter();
const id = route.params.id as string;
const write = can('collections.write');
const operate = can('sync.operate');
const manage = can('channels.manage');

const c = ref<any>(null);
const form = reactive({ title: '', description: '', sortMode: 'manual', imageMediaId: null as string | null });
const imageUrl = ref<string | null>(null);
const categories = ref<Category[]>([]);
const categoryName = (cid: string) => categories.value.find((x) => x.id === cid)?.name ?? cid;
const saving = ref(false);
const openJob = ref<string | null>(null);
const archived = computed(() => c.value?.status === 'archived');
const editable = computed(() => write && !archived.value);

// ------------------------------------------------------------------ load

async function load() {
  c.value = await api.get(`/collections/${id}`);
  Object.assign(form, {
    title: c.value.title,
    description: c.value.description ?? '',
    sortMode: c.value.sortMode,
    imageMediaId: c.value.imageMediaId,
  });
  imageUrl.value = c.value.imageMediaId ? (await api.get(`/media/${c.value.imageMediaId}`).catch(() => null))?.url ?? null : null;
  mode.value = c.value.membershipMode;
  draft.matchMode = c.value.matchMode ?? 'all';
  draft.rules = c.value.rules.map((r: Rule) => ({ ...r }));
  if (mode.value === 'rule' && !draft.rules.length) draft.rules.push(blankRule());
  loadMembers();
  loadChannels();
}

// ---------------------------------------------------------------- basics

async function saveBasics() {
  saving.value = true;
  try {
    c.value = await api.patch(`/collections/${id}`, { lockVersion: c.value.lockVersion, ...form, description: form.description || null });
    ElMessage.success(t('Saved'));
    loadChannels();
  } catch (e) {
    if (e instanceof ApiError && e.code === 'version_conflict') ElMessage.error(t('Someone else changed this collection. Reload and apply your changes again.'));
    else ElMessage.error(errorText(e));
  } finally {
    saving.value = false;
  }
}

const pickerOpen = ref(false);
const mediaQ = reactive({ q: '', page: 1, pageSize: 24 });
const media = ref<Page<any>>({ data: [], page: 1, pageSize: 24, total: 0 });
async function loadMedia() {
  media.value = await api.get('/media', mediaQ);
}
function pickImage(m: any) {
  form.imageMediaId = m.id;
  imageUrl.value = m.url;
  pickerOpen.value = false;
}

async function setArchived(archive: boolean) {
  try {
    if (archive) {
      await ElMessageBox.confirm(
        t('Archive this collection? It stops syncing. Collections already in stores stay there until you delete them from each store.'),
        t('Archive'),
        { type: 'warning' },
      );
      await api.del(`/collections/${id}`);
    } else await api.post(`/collections/${id}/restore`);
    load();
  } catch (e) {
    if (e !== 'cancel') ElMessage.error(errorText(e));
  }
}

// --------------------------------------------------------------- members

const mode = ref<'manual' | 'rule'>('manual');
const membersQ = reactive({ page: 1, pageSize: 20 });
const members = ref<Page<any>>({ data: [], page: 1, pageSize: 20, total: 0 });
async function loadMembers() {
  members.value = await api.get(`/collections/${id}/members`, membersQ);
}

const addIds = ref<string[]>([]);
const productOptions = ref<any[]>([]);
const searching = ref(false);
async function searchProducts(term: string) {
  searching.value = true;
  try {
    productOptions.value = (await api.get('/products', { q: term, pageSize: 20 })).data;
  } finally {
    searching.value = false;
  }
}

async function memberAction(fn: () => Promise<unknown>) {
  try {
    await fn();
    await Promise.all([loadMembers(), api.get(`/collections/${id}`).then((x) => (c.value = x))]);
    loadChannels();
  } catch (e) {
    ElMessage.error(errorText(e));
  }
}
const addMembers = () =>
  memberAction(async () => {
    await api.post(`/collections/${id}/members`, { productIds: addIds.value });
    addIds.value = [];
  });
const removeMember = (pid: string) => memberAction(() => api.del(`/collections/${id}/members/${pid}`));
const moveToTop = (pid: string) => memberAction(() => api.post(`/collections/${id}/members/reorder`, { productIds: [pid] }));

// ----------------------------------------------------------------- rules

const blankRule = (): Rule => ({ field: 'title', operator: 'contains', value: '' });
const draft = reactive<{ matchMode: 'all' | 'any'; rules: Rule[] }>({ matchMode: 'all', rules: [] });
const preview = ref<{ total: number; data: any[] } | null>(null);
const previewError = ref('');
let previewTimer: ReturnType<typeof setTimeout> | null = null;

function onFieldChange(r: Rule) {
  const spec = fieldSpec(r.field)!;
  if (!spec.ops.includes(r.operator)) r.operator = spec.ops[0]!;
  r.value = spec.kind === 'boolean' ? 'true' : '';
}

function schedulePreview() {
  if (mode.value !== 'rule') return;
  if (previewTimer) clearTimeout(previewTimer);
  previewTimer = setTimeout(async () => {
    const rules = draft.rules.filter((r) => r.value !== '');
    if (!rules.length) {
      preview.value = null;
      return;
    }
    try {
      preview.value = await api.post(`/collections/${id}/preview`, { matchMode: draft.matchMode, rules, pageSize: 10 });
      previewError.value = '';
    } catch (e) {
      previewError.value = errorText(e);
    }
  }, 400);
}
watch(draft, schedulePreview, { deep: true });
watch(mode, schedulePreview);

async function saveRules() {
  const converting = c.value.membershipMode === 'manual';
  if (converting) {
    try {
      await ElMessageBox.confirm(
        t('Switch to rules? The hand-picked list of {n} products is replaced by the rule result ({m} products).', {
          n: c.value.memberCount,
          m: preview.value?.total ?? 0,
        }),
        t('Switch to rules'),
        { type: 'warning' },
      );
    } catch {
      return;
    }
  }
  saving.value = true;
  try {
    c.value = await api.put(`/collections/${id}/rules`, { membershipMode: 'rule', matchMode: draft.matchMode, rules: draft.rules, lockVersion: c.value.lockVersion });
    ElMessage.success(t('Saved'));
    await load();
  } catch (e) {
    ElMessage.error(errorText(e));
  } finally {
    saving.value = false;
  }
}

async function toManual() {
  try {
    await ElMessageBox.confirm(
      t('Switch to a manual list? The {n} products the rules match now become the list; after that, products no longer join or leave automatically.', { n: c.value.memberCount }),
      t('Switch to manual list'),
      { type: 'warning' },
    );
    c.value = await api.put(`/collections/${id}/rules`, { membershipMode: 'manual', lockVersion: c.value.lockVersion });
    await load();
  } catch (e) {
    if (e !== 'cancel') ElMessage.error(errorText(e));
  }
}

function startRules() {
  mode.value = 'rule';
  if (!draft.rules.length) draft.rules.push(blankRule());
}
function cancelRules() {
  mode.value = c.value.membershipMode;
  draft.rules = c.value.rules.map((r: Rule) => ({ ...r }));
}

// -------------------------------------------------------------- channels

const channels = ref<any[]>([]);
const busy = ref('');
async function loadChannels() {
  channels.value = await api.get(`/collections/${id}/channels`);
}

async function channelAction(row: any, kind: 'enroll' | 'push' | 'release' | 'delete') {
  busy.value = `${row.connectionId}:${kind}`;
  try {
    if (kind === 'enroll') {
      const r = await api.post(`/collections/${id}/channels/${row.connectionId}`);
      openJob.value = r.jobId;
    } else if (kind === 'push') {
      const job = await api.post(`/channels/connections/${row.connectionId}/sync/collections`, { collectionIds: [id] });
      openJob.value = job.id;
    } else if (kind === 'release') {
      let archiveLocal = false;
      try {
        await ElMessageBox.confirm(
          t('Stop syncing this collection to {store}? The store keeps its collection as it is now. Also archive the library collection?', { store: row.connectionName }),
          t('Stop syncing'),
          { confirmButtonText: t('Stop and archive'), cancelButtonText: t('Stop syncing only'), distinguishCancelAndClose: true, type: 'warning' },
        );
        archiveLocal = true;
      } catch (action) {
        if (action !== 'cancel') return;
      }
      await api.del(`/collections/${id}/channels/${row.connectionId}${archiveLocal ? '?archiveLocal=true' : ''}`);
      if (archiveLocal) await load();
    } else {
      await ElMessageBox.confirm(
        t('Delete the collection "{title}" from {store}? Shoppers lose its page there. The library collection is kept.', { title: c.value.title, store: row.connectionName }),
        t('Delete from store'),
        { type: 'error', confirmButtonText: t('Delete from store') },
      );
      const job = await api.post(`/collections/${id}/channels/${row.connectionId}/delete-remote`);
      openJob.value = job.id;
    }
    loadChannels();
  } catch (e) {
    if (e !== 'cancel' && e !== 'close') ElMessage.error(errorText(e));
  } finally {
    busy.value = '';
  }
}

const formLabel = (row: any) => {
  if (row.platform === 'woocommerce' && row.syncMode !== 'none') return t('Library sends the member list (sub-category of "CatalogHound Collections")');
  if (row.syncMode === 'rules') return t('Store evaluates the rules');
  if (row.syncMode === 'materialized') return t('Library sends the member list');
  return '';
};

onMounted(async () => {
  categories.value = await loadCategories();
  await load();
});
</script>

<template>
  <div v-if="c">
    <div class="page-header">
      <h2>
        <router-link to="/collections" class="muted">{{ t('Collections') }}</router-link> / {{ c.title }}
        <el-tag v-if="archived" type="info" size="small" style="margin-left: 8px">{{ t('archived') }}</el-tag>
      </h2>
      <div class="toolbar">
        <el-button v-if="write && !archived" @click="setArchived(true)">{{ t('Archive') }}</el-button>
        <el-button v-if="write && archived" @click="setArchived(false)">{{ t('Restore') }}</el-button>
      </div>
    </div>

    <el-row :gutter="16">
      <el-col :span="14">
        <el-card shadow="never" :header="t('Collection')">
          <el-form label-width="120px" :disabled="!editable">
            <el-form-item :label="t('Code')"><span class="mono">{{ c.code }}</span></el-form-item>
            <el-form-item :label="t('Name')" required><el-input v-model="form.title" /></el-form-item>
            <el-form-item :label="t('Description')"><RichTextEditor v-model="form.description" :disabled="!editable" /></el-form-item>
            <el-form-item :label="t('Image')">
              <div class="image-row">
                <img v-if="imageUrl" :src="imageUrl" class="thumb" alt="" />
                <span v-else class="muted">{{ t('None') }}</span>
                <el-button size="small" @click="(pickerOpen = true), loadMedia()">{{ t('Choose from media') }}</el-button>
                <el-button v-if="form.imageMediaId" size="small" link @click="(form.imageMediaId = null), (imageUrl = null)">{{ t('Remove') }}</el-button>
              </div>
            </el-form-item>
            <el-form-item :label="t('Sort products')">
              <el-select v-model="form.sortMode" style="width: 240px">
                <el-option v-for="m in SORT_MODES" :key="m" :value="m" :label="sortLabel(m)" :disabled="m === 'manual' && c.membershipMode === 'rule'" />
              </el-select>
            </el-form-item>
            <el-form-item v-if="editable">
              <el-button type="primary" :loading="saving" @click="saveBasics">{{ t('Save') }}</el-button>
            </el-form-item>
          </el-form>
        </el-card>

        <el-card shadow="never" style="margin-top: 16px">
          <template #header>
            <div class="card-head">
              <span>
                {{ t('Products') }} ·
                <el-tag size="small" :type="c.membershipMode === 'rule' ? 'success' : 'info'">
                  {{ c.membershipMode === 'rule' ? t('Rules') : t('Manual list') }}
                </el-tag>
                <span class="muted"> {{ t('{n} products', { n: c.memberCount }) }}</span>
              </span>
              <span v-if="editable">
                <el-button v-if="c.membershipMode === 'manual' && mode === 'manual'" size="small" @click="startRules">{{ t('Switch to rules') }}</el-button>
                <el-button v-if="c.membershipMode === 'rule'" size="small" @click="toManual">{{ t('Switch to manual list') }}</el-button>
              </span>
            </div>
          </template>

          <!-- rule editor -->
          <template v-if="mode === 'rule'">
            <div class="match">
              {{ t('Products must match') }}
              <el-radio-group v-model="draft.matchMode" size="small" :disabled="!editable">
                <el-radio-button value="all">{{ t('all conditions') }}</el-radio-button>
                <el-radio-button value="any">{{ t('any condition') }}</el-radio-button>
              </el-radio-group>
            </div>
            <div v-for="(r, i) in draft.rules" :key="i" class="rule-row">
              <el-select v-model="r.field" style="width: 200px" :disabled="!editable" @change="onFieldChange(r)">
                <el-option v-for="f in RULE_FIELDS" :key="f.value" :value="f.value" :label="t(f.label)" />
              </el-select>
              <el-select v-model="r.operator" style="width: 210px" :disabled="!editable">
                <el-option v-for="op in fieldSpec(r.field)?.ops ?? []" :key="op" :value="op" :label="t(OPERATOR_LABELS[op] ?? op)" />
              </el-select>
              <el-select v-if="fieldSpec(r.field)?.kind === 'category'" v-model="r.value" filterable style="width: 220px" :disabled="!editable">
                <el-option v-for="cat in categories" :key="cat.id" :value="cat.id" :label="'  '.repeat(cat.depth) + cat.name" />
              </el-select>
              <el-select v-else-if="fieldSpec(r.field)?.kind === 'boolean'" v-model="r.value" style="width: 220px" :disabled="!editable">
                <el-option value="true" :label="t('yes')" />
                <el-option value="false" :label="t('no')" />
              </el-select>
              <el-input v-else v-model="r.value" style="width: 220px" :disabled="!editable" :placeholder="fieldSpec(r.field)?.kind === 'money' ? t('Amount, e.g. 49.90') : ''" />
              <el-button v-if="editable && draft.rules.length > 1" link @click="draft.rules.splice(i, 1)">{{ t('Remove') }}</el-button>
            </div>
            <div v-if="editable" class="rule-actions">
              <el-button size="small" @click="draft.rules.push(blankRule())">{{ t('Add condition') }}</el-button>
              <el-button size="small" type="primary" :loading="saving" @click="saveRules">{{ t('Save rules') }}</el-button>
              <el-button v-if="c.membershipMode === 'manual'" size="small" @click="cancelRules">{{ t('Cancel') }}</el-button>
            </div>
            <p class="muted help">{{ t('Prices are compared in the library default currency. Rules follow product data as it is edited, before publishing.') }}</p>
            <el-alert v-if="previewError" type="error" :closable="false" :title="previewError" />
            <div v-else-if="preview" class="preview">
              <b>{{ t('Preview: {n} products match', { n: preview.total }) }}</b>
              <div v-for="p in preview.data" :key="p.productId" class="muted">{{ p.name }} <span class="mono">{{ p.code }}</span></div>
              <div v-if="preview.total > preview.data.length" class="muted">…</div>
            </div>
          </template>

          <!-- manual list -->
          <template v-else>
            <div v-if="editable" class="add-row">
              <el-select
                v-model="addIds"
                multiple
                filterable
                remote
                :remote-method="searchProducts"
                :loading="searching"
                :placeholder="t('Search products by name, code or SKU')"
                style="flex: 1"
              >
                <el-option v-for="p in productOptions" :key="p.id" :value="p.id" :label="`${p.name} (${p.code})`" />
              </el-select>
              <el-button type="primary" :disabled="!addIds.length" @click="addMembers">{{ t('Add') }}</el-button>
            </div>
          </template>

          <el-table v-if="mode === c.membershipMode" :data="members.data" size="small" style="margin-top: 8px">
            <el-table-column v-if="c.membershipMode === 'manual'" label="#" width="60" prop="position" />
            <el-table-column :label="t('Product')" min-width="200">
              <template #default="{ row }">
                <router-link :to="`/products/${row.productId}`">{{ row.name }}</router-link>
                <div class="muted mono">{{ row.code }}</div>
              </template>
            </el-table-column>
            <el-table-column :label="t('Brand')" width="140"><template #default="{ row }">{{ row.brand ?? '—' }}</template></el-table-column>
            <el-table-column :label="t('Status')" width="100"><template #default="{ row }">{{ t(row.status) }}</template></el-table-column>
            <el-table-column v-if="editable && c.membershipMode === 'manual'" width="170">
              <template #default="{ row }">
                <el-button v-if="c.sortMode === 'manual'" link size="small" @click="moveToTop(row.productId)">{{ t('Move to top') }}</el-button>
                <el-button link size="small" type="danger" @click="removeMember(row.productId)">{{ t('Remove') }}</el-button>
              </template>
            </el-table-column>
          </el-table>
          <div v-if="mode === c.membershipMode" class="pager">
            <el-pagination v-model:current-page="membersQ.page" :page-size="membersQ.pageSize" :total="members.total" layout="total, prev, pager, next" @current-change="loadMembers" />
          </div>
        </el-card>
      </el-col>

      <el-col :span="10">
        <el-card shadow="never" :header="t('Stores')">
          <el-empty v-if="!channels.length" :description="t('No stores connected yet')" :image-size="60" />
          <div v-for="row in channels" :key="row.connectionId" class="store">
            <div class="store-head">
              <b>{{ row.connectionName }}</b>
              <el-tag size="small" :type="MODE_TAG[row.syncMode]">{{ modeLabel(row.syncMode) }}</el-tag>
              <el-tag v-if="row.origin === 'channel'" size="small" type="info">{{ t('Taken over') }}</el-tag>
            </div>
            <div v-if="formLabel(row)" class="muted small">{{ formLabel(row) }}</div>
            <div v-if="row.enrolled && row.syncModeReason" class="small reason">{{ t(row.syncModeReason) }}</div>
            <div v-if="row.lastError" class="small error">{{ row.lastError }}</div>
            <div v-if="row.enrolled" class="muted small">
              {{ t('Last synced') }}: {{ row.lastSyncedAt ? fmtDate(row.lastSyncedAt) : t('never') }}
              <span v-if="row.externalId" class="mono"> · {{ row.externalId }}</span>
            </div>
            <div v-if="archived && row.externalId" class="small reason">{{ t('Still exists in the store') }}</div>
            <div class="store-actions">
              <router-link v-if="row.openConflicts" :to="{ path: '/sync/conflicts', query: { connectionId: row.connectionId } }">
                <el-button size="small" type="danger" plain>{{ t('{n} open conflicts', { n: row.openConflicts }) }}</el-button>
              </router-link>
              <template v-if="operate && row.supported">
                <el-button v-if="!row.enrolled && !archived" size="small" type="primary" :loading="busy === `${row.connectionId}:enroll`" @click="channelAction(row, 'enroll')">
                  {{ t('Sync to this store') }}
                </el-button>
                <el-button v-if="row.enrolled && !archived" size="small" :loading="busy === `${row.connectionId}:push`" @click="channelAction(row, 'push')">
                  {{ t('Push now') }}
                </el-button>
                <el-button v-if="row.enrolled" size="small" @click="channelAction(row, 'release')">{{ t('Stop syncing') }}</el-button>
              </template>
              <el-button v-if="manage && row.supported && row.externalId" size="small" type="danger" link @click="channelAction(row, 'delete')">
                {{ t('Delete from store') }}
              </el-button>
              <span v-if="!row.supported" class="muted small">{{ t('This store type does not support collections yet') }}</span>
            </div>
          </div>
          <p class="muted help">
            {{ t('The library is authoritative: changes made in the store are overwritten (and logged); a field changed on both sides becomes a conflict. Store collections are never deleted automatically.') }}
          </p>
        </el-card>
      </el-col>
    </el-row>

    <el-dialog v-model="pickerOpen" :title="t('Choose from media')" width="720px">
      <el-input v-model="mediaQ.q" :placeholder="t('Search')" clearable @change="(mediaQ.page = 1), loadMedia()" />
      <div class="media-grid">
        <div v-for="m in media.data.filter((x: any) => x.mimeType.startsWith('image/'))" :key="m.id" class="media-cell" @click="pickImage(m)">
          <img :src="m.url" :alt="m.alt ?? m.filename" />
          <div class="muted small">{{ m.filename }}</div>
        </div>
      </div>
      <el-pagination v-model:current-page="mediaQ.page" :page-size="mediaQ.pageSize" :total="media.total" layout="prev, pager, next" @current-change="loadMedia" />
    </el-dialog>
    <JobDrawer :job-id="openJob" @close="(openJob = null), loadChannels()" />
  </div>
</template>

<style scoped>
.card-head {
  display: flex;
  justify-content: space-between;
  align-items: center;
}
.image-row {
  display: flex;
  align-items: center;
  gap: 8px;
}
.thumb {
  width: 64px;
  height: 64px;
  object-fit: cover;
  border-radius: 4px;
}
.match {
  margin-bottom: 10px;
  display: flex;
  gap: 8px;
  align-items: center;
}
.rule-row,
.add-row {
  display: flex;
  gap: 8px;
  align-items: center;
  margin-bottom: 8px;
}
.rule-actions {
  display: flex;
  gap: 8px;
  margin: 8px 0;
}
.preview {
  border-left: 3px solid var(--el-color-success);
  padding: 6px 10px;
  margin-top: 8px;
}
.store {
  padding: 10px 0;
  border-bottom: 1px solid var(--el-border-color-lighter);
}
.store-head {
  display: flex;
  gap: 6px;
  align-items: center;
}
.store-actions {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  margin-top: 6px;
}
.store-actions .el-button + .el-button {
  margin-left: 0;
}
.small {
  font-size: 12px;
}
.reason {
  color: var(--el-color-warning-dark-2);
}
.error {
  color: var(--el-color-danger);
}
.help {
  font-size: 12px;
  line-height: 1.4;
  margin-top: 8px;
}
.media-grid {
  display: grid;
  grid-template-columns: repeat(6, 1fr);
  gap: 8px;
  margin: 12px 0;
}
.media-cell {
  cursor: pointer;
  text-align: center;
}
.media-cell img {
  width: 100%;
  aspect-ratio: 1;
  object-fit: cover;
  border-radius: 4px;
}
</style>
