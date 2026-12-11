<script setup lang="ts">
import { computed, onMounted, reactive, ref } from 'vue';
import { useRoute } from 'vue-router';
import { ElMessage, ElMessageBox } from 'element-plus';
import { api, ApiError, errorText } from '../api';
import { showError } from '../errors';
import { buildTree, loadCategories, type CategoryNode } from '../categories';
import { display, fmtDate } from '../format';
import { t } from '../i18n';
import { can } from '../session';
import Metafields from '../components/Metafields.vue';
import RichTextEditor from '../components/RichTextEditor.vue';
import ProductChannels from '../components/ProductChannels.vue';
import ProductReadiness from '../components/ProductReadiness.vue';

interface Attr {
  id: string;
  code: string;
  name: string;
  type: string;
  unit: string | null;
  options: Array<{ code: string; label: string }>;
  rules: { units?: string[]; min?: number; max?: number; integer?: boolean };
  required: boolean;
  value: any;
}
interface Variant {
  id: string;
  sku: string;
  title: string;
  optionValues: Record<string, string>;
  barcode: string | null;
  weightGrams: number | null;
  status: string;
  position: number;
  prices: Array<{ currency: string; amount: string; compareAtAmount: string | null }>;
  inventory: { inventoryItemId: string; available: number; onHand: number } | null;
}
interface MediaItem {
  assetId: string;
  variantId: string | null;
  isPrimary: boolean;
  filename: string;
  mimeType: string;
  url: string;
}

const route = useRoute();
const id = route.params.id as string;
const p = ref<any>(null);
const tab = ref('basic');
const saving = ref(false);
const tree = ref<CategoryNode[]>([]);
const editable = computed(() => can('catalog.write') && p.value?.status !== 'archived');

const form = reactive({
  name: '',
  brand: '',
  categoryId: '' as string | null,
  description: '',
  options: [] as Array<{ name: string; values: string[] }>,
});
const attrValues = reactive<Record<string, any>>({});
const media = ref<MediaItem[]>([]);
const mediaDirty = ref(false);

function fill(data: any) {
  p.value = data;
  form.name = data.name;
  form.brand = data.brand ?? '';
  form.categoryId = data.categoryId;
  form.description = data.description ?? '';
  form.options = data.options.map((o: any) => ({ name: o.name, values: [...o.values] }));
  for (const k of Object.keys(attrValues)) delete attrValues[k];
  for (const a of data.attributes as Attr[]) {
    if (a.type === 'measure') attrValues[a.code] = a.value ? { ...a.value } : { amount: undefined, unit: a.rules.units?.[0] ?? a.unit };
    else if (a.type === 'enum_multi') attrValues[a.code] = a.value ?? [];
    else attrValues[a.code] = a.value;
  }
  media.value = data.media.map((m: any) => ({ ...m }));
  mediaDirty.value = false;
}

async function load() {
  fill(await api.get(`/products/${id}`));
}

function attributePayload() {
  const out: Record<string, unknown> = {};
  for (const a of p.value.attributes as Attr[]) {
    let v = attrValues[a.code];
    if (a.type === 'measure') v = v?.amount === undefined || v?.amount === null ? null : v;
    if (a.type === 'enum_multi' && Array.isArray(v) && !v.length) v = null;
    if (v === '' || v === undefined) v = null;
    out[a.code] = v;
  }
  return out;
}

async function handleConflict(e: unknown) {
  if (e instanceof ApiError && e.code === 'version_conflict') {
    await ElMessageBox.alert(t('Someone else saved this product meanwhile. The latest version will be loaded; re-apply your changes.'), t('Edit conflict'), { type: 'warning' });
    await load();
    return true;
  }
  return false;
}

async function save() {
  saving.value = true;
  try {
    const categoryChanged = form.categoryId !== p.value.categoryId;
    const data = await api.patch(`/products/${id}`, {
      lockVersion: p.value.lockVersion,
      name: form.name,
      brand: form.brand || null,
      categoryId: form.categoryId || null,
      description: form.description || null,
      options: form.options.filter((o) => o.name),
      // Attributes belong to the old template when the category changes; send them next time.
      ...(categoryChanged ? {} : { attributes: attributePayload() }),
    });
    fill(data);
    if (mediaDirty.value) await saveMedia();
    ElMessage.success(categoryChanged ? t('Saved. Attributes now follow the new category template.') : t('Saved'));
  } catch (e) {
    if (!(await handleConflict(e))) showError(e);
  } finally {
    saving.value = false;
  }
}

async function publish() {
  try {
    const { value: note } = await ElMessageBox.prompt(t('Optional note for this version'), t('Publish'), {
      inputPlaceholder: t('What changed?'),
    }).catch(() => ({ value: null as string | null }));
    if (note === null) return;
    fill(await api.post(`/products/${id}/publish`, { lockVersion: p.value.lockVersion, note: note || undefined }));
    ElMessage.success(t('Published version {n}', { n: p.value.publishedVersion }));
    loadVersions();
  } catch (e) {
    if (!(await handleConflict(e))) showError(e);
  }
}

async function setArchived(archived: boolean) {
  if (archived) {
    const ok = await ElMessageBox.confirm(t('Archive this product? It can be restored later.'), t('Archive'), { type: 'warning' }).catch(() => false);
    if (!ok) return;
  }
  try {
    fill(await api.post(`/products/${id}/${archived ? 'archive' : 'restore'}`));
  } catch (e) {
    showError(e);
  }
}

// ---------------------------------------------------------------- options
const newValue = reactive<Record<number, string>>({});
function addOptionValue(i: number) {
  const v = (newValue[i] ?? '').trim();
  if (v && !form.options[i]!.values.includes(v)) form.options[i]!.values.push(v);
  newValue[i] = '';
}

// --------------------------------------------------------------- variants
const variantOpen = ref(false);
const variantForm = reactive({
  id: '',
  sku: '',
  title: '',
  optionValues: {} as Record<string, string>,
  barcode: '',
  weightGrams: undefined as number | undefined,
  prices: [] as Array<{ currency: string; amount: string; compareAtAmount: string }>,
});

function openVariant(v?: Variant) {
  Object.assign(variantForm, {
    id: v?.id ?? '',
    sku: v?.sku ?? '',
    title: v?.title ?? '',
    optionValues: { ...(v?.optionValues ?? {}) },
    barcode: v?.barcode ?? '',
    weightGrams: v?.weightGrams ?? undefined,
    prices: v?.prices.length
      ? v.prices.map((p) => ({ currency: p.currency, amount: p.amount, compareAtAmount: p.compareAtAmount ?? '' }))
      : [{ currency: display.defaultCurrency, amount: '', compareAtAmount: '' }],
  });
  variantOpen.value = true;
}

async function saveVariant() {
  const body = {
    title: variantForm.title || undefined,
    optionValues: variantForm.optionValues,
    barcode: variantForm.barcode || null,
    weightGrams: variantForm.weightGrams ?? null,
  };
  try {
    const v = variantForm.id
      ? await api.patch(`/variants/${variantForm.id}`, body)
      : await api.post(`/products/${id}/variants`, { sku: variantForm.sku, ...body });
    variantForm.id = v.id;
    if (can('pricing.write')) {
      await api.put(`/variants/${v.id}/prices`, {
        prices: variantForm.prices
          .filter((p) => p.currency && p.amount !== '')
          .map((p) => ({ currency: p.currency, amount: p.amount, compareAtAmount: p.compareAtAmount || null })),
      });
    }
    variantOpen.value = false;
    await load();
  } catch (e) {
    showError(e);
  }
}

async function setVariantArchived(v: Variant, archived: boolean) {
  try {
    await api.post(`/variants/${v.id}/${archived ? 'archive' : 'restore'}`);
    await load();
  } catch (e) {
    showError(e);
  }
}

// ------------------------------------------------------------------ media
const uploading = ref(false);
async function upload(file: File) {
  uploading.value = true;
  try {
    const fd = new FormData();
    fd.append('file', file);
    const res = await fetch('/v1/media', { method: 'POST', body: fd, credentials: 'same-origin' });
    const asset = await res.json();
    if (!res.ok) throw new Error(asset?.error?.message ?? res.statusText);
    if (!media.value.some((m) => m.assetId === asset.id)) {
      media.value.push({
        assetId: asset.id,
        variantId: null,
        isPrimary: media.value.length === 0,
        filename: asset.filename,
        mimeType: asset.mimeType,
        url: asset.url,
      });
      mediaDirty.value = true;
    }
  } catch (e) {
    ElMessage.error(String((e as Error).message));
  } finally {
    uploading.value = false;
  }
  return false;
}
function moveMedia(i: number, d: number) {
  const arr = media.value;
  const j = i + d;
  if (j < 0 || j >= arr.length) return;
  [arr[i], arr[j]] = [arr[j]!, arr[i]!];
  mediaDirty.value = true;
}
function makePrimary(i: number) {
  media.value.forEach((m, k) => (m.isPrimary = k === i));
  mediaDirty.value = true;
}
function removeMedia(i: number) {
  media.value.splice(i, 1);
  mediaDirty.value = true;
}
async function saveMedia() {
  try {
    const data = await api.put(`/products/${id}/media`, {
      items: media.value.map((m) => ({ assetId: m.assetId, variantId: m.variantId, isPrimary: m.isPrimary })),
    });
    fill(data);
    ElMessage.success(t('Media saved'));
  } catch (e) {
    showError(e);
  }
}

// --------------------------------------------------------------- versions
const versions = ref<any[]>([]);
const snapshot = ref<any>(null);
async function loadVersions() {
  versions.value = await api.get(`/products/${id}/versions`);
}
async function showVersion(no: number) {
  snapshot.value = await api.get(`/products/${id}/versions/${no}`);
}

// ---------------------------------------------------------------- history
const history = ref<any[]>([]);
async function loadHistory() {
  if (!can('audit.read')) return;
  const res = await api.get('/audit-logs', { entityType: 'product', entityId: id, pageSize: 100 });
  history.value = res.data;
}

function onTab(name: string | number) {
  if (name === 'versions') loadVersions();
  if (name === 'history') loadHistory();
}

const statusType = (s: string) => (s === 'published' ? 'success' : s === 'archived' ? 'info' : 'warning');

onMounted(async () => {
  tree.value = buildTree(await loadCategories());
  await load();
});
</script>

<template>
  <div v-if="p">
    <div class="page-header">
      <div>
        <router-link to="/products" class="muted">← {{ t('Products') }}</router-link>
        <h2>
          <span class="mono">{{ p.code }}</span> · {{ p.name }}
          <el-tag :type="statusType(p.status)" size="small">{{ t(p.status) }}</el-tag>
          <el-tag v-if="p.publishedVersion" size="small" effect="plain">v{{ p.publishedVersion }}</el-tag>
          <el-tag v-if="p.hasUnpublishedChanges && p.status !== 'archived'" size="small" type="danger" effect="plain">
            {{ t('Unpublished changes') }}
          </el-tag>
        </h2>
      </div>
      <div class="toolbar">
        <el-button v-if="editable" type="primary" :loading="saving" @click="save">{{ t('Save draft') }}</el-button>
        <el-button
          v-if="can('catalog.publish') && p.status !== 'archived'"
          type="success"
          :disabled="!p.hasUnpublishedChanges"
          @click="publish"
        >
          {{ t('Publish') }}
        </el-button>
        <el-button v-if="can('catalog.write') && p.status !== 'archived'" @click="setArchived(true)">{{ t('Archive') }}</el-button>
        <el-button v-if="can('catalog.write') && p.status === 'archived'" @click="setArchived(false)">{{ t('Restore') }}</el-button>
      </div>
    </div>

    <el-alert
      v-if="p.missing.length && p.status !== 'archived'"
      type="warning"
      :closable="false"
      style="margin-bottom: 12px"
    >
      <template #title>
        {{ t('Completeness {n}%', { n: p.completeness }) }} —
        {{ t('missing') }}:
        <span v-for="m in p.missing" :key="m.field" style="margin-right: 8px">
          {{ m.field }}<b v-if="m.required"> *</b>
        </span>
      </template>
    </el-alert>

    <ProductReadiness v-if="p.status !== 'archived'" :product-id="p.id" :version="p.lockVersion" />

    <el-card shadow="never">
      <el-tabs v-model="tab" @tab-change="onTab">
        <el-tab-pane :label="t('Basic')" name="basic">
          <el-form label-width="120px" :disabled="!editable" style="max-width: 760px">
            <el-form-item :label="t('Name')" required><el-input v-model="form.name" /></el-form-item>
            <el-form-item :label="t('Brand')"><el-input v-model="form.brand" /></el-form-item>
            <el-form-item :label="t('Category')">
              <el-tree-select
                v-model="form.categoryId"
                :data="tree"
                :props="{ label: 'name', children: 'children' }"
                node-key="id"
                check-strictly
                clearable
                style="width: 100%"
              />
            </el-form-item>
            <el-form-item :label="t('Description')">
              <RichTextEditor v-model="form.description" :disabled="!editable" />
            </el-form-item>
            <el-form-item :label="t('Options')">
              <div style="width: 100%">
                <div v-for="(o, i) in form.options" :key="i" class="option-row">
                  <el-input v-model="o.name" :placeholder="t('Option name, e.g. Size')" style="width: 160px" />
                  <el-tag
                    v-for="v in o.values"
                    :key="v"
                    :closable="editable"
                    @close="o.values.splice(o.values.indexOf(v), 1)"
                  >
                    {{ v }}
                  </el-tag>
                  <el-input
                    v-model="newValue[i]"
                    :placeholder="t('Add value + Enter')"
                    style="width: 150px"
                    @keyup.enter="addOptionValue(i)"
                  />
                  <el-button link type="danger" @click="form.options.splice(i, 1)">{{ t('Remove') }}</el-button>
                </div>
                <el-button size="small" @click="form.options.push({ name: '', values: [] })">
                  + {{ t('Add option') }}
                </el-button>
              </div>
            </el-form-item>
          </el-form>
        </el-tab-pane>

        <el-tab-pane :label="t('Attributes')" name="attributes">
          <el-empty v-if="!p.attributes.length" :description="t('Choose a category with an attribute template first.')" />
          <el-form v-else label-width="160px" :disabled="!editable" style="max-width: 760px">
            <el-form-item v-for="a in (p.attributes as Attr[])" :key="a.code" :required="a.required">
              <template #label>
                <span :title="a.code">{{ a.name }}</span>
              </template>
              <el-input v-if="a.type === 'text'" v-model="attrValues[a.code]" />
              <el-input-number
                v-else-if="a.type === 'number'"
                v-model="attrValues[a.code]"
                :min="a.rules.min"
                :max="a.rules.max"
                :step="a.rules.integer ? 1 : 0.1"
              />
              <el-select v-else-if="a.type === 'enum_single'" v-model="attrValues[a.code]" clearable style="width: 260px">
                <el-option v-for="o in a.options" :key="o.code" :label="o.label" :value="o.code" />
              </el-select>
              <el-select v-else-if="a.type === 'enum_multi'" v-model="attrValues[a.code]" multiple style="width: 100%">
                <el-option v-for="o in a.options" :key="o.code" :label="o.label" :value="o.code" />
              </el-select>
              <el-switch v-else-if="a.type === 'boolean'" v-model="attrValues[a.code]" />
              <el-date-picker v-else-if="a.type === 'date'" v-model="attrValues[a.code]" type="date" value-format="YYYY-MM-DD" />
              <div v-else-if="a.type === 'measure'" class="toolbar">
                <el-input-number v-model="attrValues[a.code].amount" :min="a.rules.min" :max="a.rules.max" />
                <el-select v-model="attrValues[a.code].unit" style="width: 100px">
                  <el-option v-for="u in (a.rules.units?.length ? a.rules.units : [a.unit])" :key="u!" :label="u!" :value="u!" />
                </el-select>
              </div>
            </el-form-item>
          </el-form>
          <div v-if="Object.keys(p.extraAttributes).length" class="muted">
            {{ t('Values outside the current template (kept, not published)') }}:
            <code>{{ p.extraAttributes }}</code>
          </div>
        </el-tab-pane>

        <el-tab-pane :label="`${t('Variants')} (${p.variants.length})`" name="variants">
          <div class="toolbar" style="margin-bottom: 12px">
            <el-button v-if="editable" type="primary" size="small" @click="openVariant()">+ {{ t('Add variant') }}</el-button>
            <span class="muted">{{ t('SKU codes are unique and never reused; archive instead of delete.') }}</span>
          </div>
          <el-table :data="p.variants">
            <el-table-column label="SKU" width="180"><template #default="{ row }"><span class="mono">{{ row.sku }}</span></template></el-table-column>
            <el-table-column :label="t('Title')" prop="title" />
            <el-table-column v-for="o in p.options" :key="o.name" :label="o.name" width="110">
              <template #default="{ row }">{{ row.optionValues[o.name] }}</template>
            </el-table-column>
            <el-table-column :label="t('Price')" width="150">
              <template #default="{ row }">
                <div v-for="pr in row.prices" :key="pr.currency">
                  {{ pr.currency }} {{ pr.amount }}
                  <s v-if="pr.compareAtAmount" class="muted">{{ pr.compareAtAmount }}</s>
                </div>
                <span v-if="!row.prices.length" class="muted">—</span>
              </template>
            </el-table-column>
            <el-table-column :label="t('Available')" width="100" align="right">
              <template #default="{ row }">
                <router-link v-if="row.inventory && can('inventory.read')" :to="`/inventory?q=${encodeURIComponent(row.sku)}`">
                  {{ row.inventory.available }}
                </router-link>
                <span v-else>{{ row.inventory?.available ?? '—' }}</span>
              </template>
            </el-table-column>
            <el-table-column :label="t('Barcode')" prop="barcode" width="140" />
            <el-table-column :label="t('Weight (g)')" prop="weightGrams" width="100" />
            <el-table-column :label="t('Status')" width="100">
              <template #default="{ row }">
                <el-tag size="small" :type="row.status === 'active' ? 'success' : 'info'">{{ t(row.status) }}</el-tag>
              </template>
            </el-table-column>
            <el-table-column v-if="editable" width="150">
              <template #default="{ row }">
                <el-button link @click="openVariant(row)">{{ t('Edit') }}</el-button>
                <el-button v-if="row.status === 'active'" link type="danger" @click="setVariantArchived(row, true)">{{ t('Archive') }}</el-button>
                <el-button v-else link @click="setVariantArchived(row, false)">{{ t('Restore') }}</el-button>
              </template>
            </el-table-column>
          </el-table>
        </el-tab-pane>

        <el-tab-pane :label="`${t('Media')} (${media.length})`" name="media">
          <div class="toolbar" style="margin-bottom: 12px">
            <el-upload v-if="editable" :show-file-list="false" :before-upload="upload" accept="image/*,application/pdf">
              <el-button size="small" :loading="uploading">{{ t('Upload') }}</el-button>
            </el-upload>
            <el-button v-if="editable && mediaDirty" size="small" type="primary" @click="saveMedia">{{ t('Save media') }}</el-button>
          </div>
          <div class="media-grid">
            <div v-for="(m, i) in media" :key="m.assetId" class="media-item" :class="{ primary: m.isPrimary }">
              <img v-if="m.mimeType.startsWith('image/')" :src="m.url" :alt="m.filename" />
              <div v-else class="file">{{ m.filename }}</div>
              <div class="muted ellipsis">{{ m.filename }}</div>
              <el-tag v-if="m.isPrimary" size="small" type="success">{{ t('Primary') }}</el-tag>
              <div v-if="editable" class="toolbar">
                <el-button link size="small" @click="moveMedia(i, -1)">←</el-button>
                <el-button link size="small" @click="moveMedia(i, 1)">→</el-button>
                <el-button v-if="!m.isPrimary" link size="small" @click="makePrimary(i)">{{ t('Set primary') }}</el-button>
                <el-button link size="small" type="danger" @click="removeMedia(i)">{{ t('Remove') }}</el-button>
              </div>
            </div>
          </div>
        </el-tab-pane>

        <el-tab-pane :label="t('Metafields')" name="metafields" lazy>
          <Metafields owner-type="product" :owner-id="p.id" :editable="editable" />
        </el-tab-pane>

        <el-tab-pane v-if="can('channels.manage') || can('sync.operate')" :label="t('Channels')" name="channels" lazy>
          <ProductChannels :product-id="p.id" :published="!!p.publishedVersion" :current-version="p.publishedVersion" />
        </el-tab-pane>

        <el-tab-pane :label="t('Versions')" name="versions">
          <el-table :data="versions">
            <el-table-column :label="t('Version')" width="100"><template #default="{ row }">v{{ row.versionNo }}</template></el-table-column>
            <el-table-column :label="t('Published at')"><template #default="{ row }">{{ fmtDate(row.publishedAt) }}</template></el-table-column>
            <el-table-column :label="t('Published by')"><template #default="{ row }">{{ row.publishedBy?.username ?? '—' }}</template></el-table-column>
            <el-table-column width="120">
              <template #default="{ row }"><el-button link @click="showVersion(row.versionNo)">{{ t('View') }}</el-button></template>
            </el-table-column>
          </el-table>
        </el-tab-pane>

        <el-tab-pane v-if="can('audit.read')" :label="t('History')" name="history">
          <el-timeline>
            <el-timeline-item v-for="h in history" :key="h.id" :timestamp="fmtDate(h.createdAt)">
              <b>{{ h.actorName }}</b> · {{ h.action }}
              <pre v-if="h.changes" class="changes">{{ JSON.stringify(h.changes, null, 2) }}</pre>
            </el-timeline-item>
          </el-timeline>
        </el-tab-pane>
      </el-tabs>
    </el-card>

    <el-dialog v-model="variantOpen" :title="variantForm.id ? t('Edit variant') : t('Add variant')" width="480px">
      <el-form label-width="110px">
        <el-form-item label="SKU" required>
          <el-input v-model="variantForm.sku" :disabled="!!variantForm.id" />
        </el-form-item>
        <el-form-item v-for="o in p.options" :key="o.name" :label="o.name" required>
          <el-select v-model="variantForm.optionValues[o.name]" style="width: 100%">
            <el-option v-for="v in o.values" :key="v" :label="v" :value="v" />
          </el-select>
        </el-form-item>
        <el-form-item :label="t('Title')"><el-input v-model="variantForm.title" :placeholder="t('Defaults to option values')" /></el-form-item>
        <el-form-item :label="t('Barcode')"><el-input v-model="variantForm.barcode" /></el-form-item>
        <el-form-item :label="t('Weight (g)')"><el-input-number v-model="variantForm.weightGrams" :min="0" /></el-form-item>
        <el-form-item :label="t('Prices')">
          <div style="width: 100%">
            <div v-for="(pr, i) in variantForm.prices" :key="i" class="toolbar" style="margin-bottom: 6px">
              <el-input v-model="pr.currency" maxlength="3" style="width: 70px" :disabled="!can('pricing.write')" />
              <el-input v-model="pr.amount" :placeholder="t('Price')" style="width: 100px" :disabled="!can('pricing.write')" />
              <el-input v-model="pr.compareAtAmount" :placeholder="t('Compare-at')" style="width: 100px" :disabled="!can('pricing.write')" />
              <el-button v-if="can('pricing.write')" link type="danger" @click="variantForm.prices.splice(i, 1)">{{ t('Remove') }}</el-button>
            </div>
            <el-button v-if="can('pricing.write')" size="small" @click="variantForm.prices.push({ currency: '', amount: '', compareAtAmount: '' })">
              + {{ t('Add currency') }}
            </el-button>
            <div class="muted">{{ t('Prices take effect immediately; they are not part of the publish cycle.') }}</div>
          </div>
        </el-form-item>
      </el-form>
      <template #footer>
        <el-button @click="variantOpen = false">{{ t('Cancel') }}</el-button>
        <el-button type="primary" @click="saveVariant">{{ t('Save') }}</el-button>
      </template>
    </el-dialog>

    <el-dialog :model-value="!!snapshot" :title="snapshot ? `v${snapshot.versionNo}` : ''" width="720px" @close="snapshot = null">
      <pre class="changes" style="max-height: 60vh; overflow: auto">{{ JSON.stringify(snapshot, null, 2) }}</pre>
    </el-dialog>
  </div>
</template>

<style scoped>
h2 {
  display: flex;
  align-items: center;
  gap: 8px;
  margin-top: 4px !important;
}
.option-row {
  display: flex;
  gap: 6px;
  align-items: center;
  flex-wrap: wrap;
  margin-bottom: 8px;
}
.media-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(160px, 1fr));
  gap: 12px;
}
.media-item {
  border: 1px solid #e4e7ed;
  border-radius: 6px;
  padding: 8px;
  display: flex;
  flex-direction: column;
  gap: 4px;
}
.media-item.primary {
  border-color: #67c23a;
}
.media-item img {
  width: 100%;
  height: 120px;
  object-fit: contain;
  background: #fafafa;
}
.file {
  height: 120px;
  display: flex;
  align-items: center;
  justify-content: center;
  background: #fafafa;
  font-size: 12px;
}
.ellipsis {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.changes {
  background: #f7f8fa;
  padding: 8px;
  border-radius: 4px;
  font-size: 12px;
  white-space: pre-wrap;
  margin: 4px 0 0;
}
</style>
