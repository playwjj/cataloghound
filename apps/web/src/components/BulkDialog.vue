<script setup lang="ts">
import { computed, reactive, ref, watch } from 'vue';
import { useRouter } from 'vue-router';
import { api } from '../api';
import { buildTree, loadCategories, type CategoryNode } from '../categories';
import { showError } from '../errors';
import { display } from '../format';
import { t } from '../i18n';
import { can } from '../session';
import { changeLines, itemStatusTag, operationLabel, STOCK_REASONS } from '../bulk';

/**
 * Bulk change of the selected products (v3.2): choose a change, preview every
 * item with its value before and after, apply it as one batch, undo it.
 */
const props = defineProps<{ modelValue: boolean; productIds: string[]; type?: string }>();
const emit = defineEmits<{ (e: 'update:modelValue', v: boolean): void; (e: 'done'): void }>();
const router = useRouter();

type Type = 'price' | 'stock' | 'fields' | 'status' | 'collection' | 'push';
const TYPES: Array<{ type: Type; perm: string | string[] }> = [
  { type: 'price', perm: 'pricing.write' },
  { type: 'stock', perm: 'inventory.write' },
  { type: 'fields', perm: 'catalog.write' },
  { type: 'status', perm: ['catalog.write', 'catalog.publish'] },
  { type: 'collection', perm: 'collections.write' },
  { type: 'push', perm: 'sync.operate' },
];
const allowed = computed(() => TYPES.filter((x) => (Array.isArray(x.perm) ? x.perm.some(can) : can(x.perm))));
const type = ref<Type>('price');
const form = reactive({
  currency: display.defaultCurrency,
  field: 'price' as 'price' | 'compareAt',
  priceMode: 'percent' as 'percent' | 'amount' | 'set',
  value: 0 as number,
  rounding: 'none',
  locationId: '',
  stockMode: 'add' as 'add' | 'subtract' | 'set',
  quantity: 0,
  reason: 'received',
  note: '',
  categoryId: '' as string,
  setCategory: false,
  brand: '',
  setBrand: false,
  addTags: [] as string[],
  removeTags: [] as string[],
  replaceField: 'name' as 'name' | 'description',
  find: '',
  replace: '',
  matchCase: false,
  statusAction: 'publish' as 'publish' | 'archive' | 'restore',
  collectionId: '',
  collectionAction: 'add' as 'add' | 'remove',
  connectionId: '',
});

const tree = ref<CategoryNode[]>([]);
const locations = ref<Array<{ id: string; name: string }>>([]);
const collections = ref<Array<{ id: string; title: string }>>([]);
const connections = ref<Array<{ id: string; name: string; capabilities?: string[]; status: string }>>([]);
const tags = ref<string[]>([]);

const preview = ref<any>(null);
const result = ref<any>(null);
const busy = ref(false);
const showUnchanged = ref(false);

watch(
  () => props.modelValue,
  async (open) => {
    if (!open) return;
    preview.value = null;
    result.value = null;
    const first = allowed.value.find((x) => x.type === props.type) ?? allowed.value[0];
    if (first) type.value = first.type;
    const [cats, locs, cols, conns, tg] = await Promise.all([
      loadCategories().catch(() => []),
      can('inventory.read') ? api.getAll('/locations').catch(() => []) : [],
      can('collections.write') ? api.get('/collections', { membershipMode: 'manual', pageSize: 200 }).catch(() => ({ data: [] })) : { data: [] },
      can('sync.operate') ? api.get('/channels/connections', { pageSize: 100 }).catch(() => ({ data: [] })) : { data: [] },
      api.get('/products/tags').catch(() => []),
    ]);
    tree.value = buildTree(cats as any);
    locations.value = ((locs as any).data ?? locs).filter((l: any) => !l.archivedAt);
    if (!form.locationId && locations.value.length) form.locationId = locations.value[0]!.id;
    collections.value = (cols as any).data;
    connections.value = (conns as any).data.filter((c: any) => c.status === 'active' && (c.capabilities ?? []).includes('product.push'));
    if (!form.connectionId && connections.value.length) form.connectionId = connections.value[0]!.id;
    tags.value = (tg as any[]).map((x) => x.tag);
  },
);
watch(type, () => {
  preview.value = null;
  result.value = null;
});

const categoryNames = ref(new Map<string, string>());
loadCategories()
  .then((c) => (categoryNames.value = new Map(c.map((x) => [x.id, x.name]))))
  .catch(() => {});

function operation(): Record<string, unknown> {
  switch (type.value) {
    case 'price':
      return { type: 'price', currency: form.currency.toUpperCase(), field: form.field, mode: form.priceMode, value: Number(form.value), rounding: form.rounding };
    case 'stock':
      return { type: 'stock', locationId: form.locationId, mode: form.stockMode, quantity: Number(form.quantity), reason: form.reason, note: form.note || undefined };
    case 'fields':
      return {
        type: 'fields',
        ...(form.setCategory && { categoryId: form.categoryId || null }),
        ...(form.setBrand && { brand: form.brand || null }),
        ...(form.addTags.length && { addTags: form.addTags }),
        ...(form.removeTags.length && { removeTags: form.removeTags }),
        ...(form.find && { replace: { field: form.replaceField, find: form.find, replace: form.replace, matchCase: form.matchCase } }),
      };
    case 'status':
      return { type: 'status', action: form.statusAction };
    case 'collection':
      return { type: 'collection', collectionId: form.collectionId, action: form.collectionAction };
    case 'push':
      return { type: 'push', connectionId: form.connectionId };
  }
}

async function runPreview() {
  busy.value = true;
  result.value = null;
  try {
    preview.value = await api.post('/bulk/preview', { operation: operation(), productIds: props.productIds });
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
    result.value = await api.post('/bulk/apply', { operation: operation(), productIds: props.productIds, expected });
    preview.value = null;
    emit('done');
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
    emit('done');
  } catch (e) {
    showError(e);
  } finally {
    busy.value = false;
  }
}

async function retry() {
  busy.value = true;
  try {
    result.value = await api.post(`/bulk/batches/${result.value.id}/retry`);
    emit('done');
  } catch (e) {
    showError(e);
  } finally {
    busy.value = false;
  }
}

const shownItems = computed(() => (preview.value?.items ?? []).filter((i: any) => showUnchanged.value || i.status !== 'same'));
const resultItems = computed(() => (result.value?.items ?? []).filter((i: any) => showUnchanged.value || i.status !== 'skipped'));
const statusText = (s: string) => t(`bulk.item.${s}`);
</script>

<template>
  <el-dialog :model-value="modelValue" :title="t('Bulk change: {n} products', { n: productIds.length })" width="860px" top="6vh" @update:model-value="emit('update:modelValue', $event)">
    <el-radio-group v-model="type" size="small" style="margin-bottom: 14px" :disabled="busy">
      <el-radio-button v-for="x in allowed" :key="x.type" :value="x.type">{{ operationLabel(x.type) }}</el-radio-button>
    </el-radio-group>

    <el-form v-if="!result" label-width="150px" size="small" class="bulk-form">
      <template v-if="type === 'price'">
        <el-form-item :label="t('Change')">
          <el-radio-group v-model="form.field">
            <el-radio-button value="price">{{ t('Price') }}</el-radio-button>
            <el-radio-button value="compareAt">{{ t('Compare-at price') }}</el-radio-button>
          </el-radio-group>
        </el-form-item>
        <el-form-item :label="t('By')">
          <el-select v-model="form.priceMode" style="width: 170px">
            <el-option value="percent" :label="t('Percentage (+/-)')" />
            <el-option value="amount" :label="t('Fixed amount (+/-)')" />
            <el-option value="set" :label="t('Set to')" />
          </el-select>
          <el-input-number v-model="form.value" :precision="2" :step="form.priceMode === 'percent' ? 5 : 1" style="margin-left: 8px" />
          <span class="muted" style="margin-left: 6px">{{ form.priceMode === 'percent' ? '%' : form.currency }}</span>
        </el-form-item>
        <el-form-item :label="t('Currency')"><el-input v-model="form.currency" maxlength="3" style="width: 80px" /></el-form-item>
        <el-form-item :label="t('Round to')">
          <el-radio-group v-model="form.rounding">
            <el-radio-button value="none">{{ t('No rounding') }}</el-radio-button>
            <el-radio-button value="00">.00</el-radio-button>
            <el-radio-button value="99">.99</el-radio-button>
            <el-radio-button value="95">.95</el-radio-button>
          </el-radio-group>
        </el-form-item>
        <p class="muted help">{{ t('Each active SKU of the selected products changes; SKUs without a price in this currency are left alone. Prices take effect at once (no publish needed).') }}</p>
      </template>

      <template v-else-if="type === 'stock'">
        <el-form-item :label="t('Warehouse')">
          <el-select v-model="form.locationId" style="width: 240px">
            <el-option v-for="l in locations" :key="l.id" :label="l.name" :value="l.id" />
          </el-select>
        </el-form-item>
        <el-form-item :label="t('Change')">
          <el-select v-model="form.stockMode" style="width: 150px">
            <el-option value="add" :label="t('Add')" />
            <el-option value="subtract" :label="t('Take off')" />
            <el-option value="set" :label="t('Set on hand to')" />
          </el-select>
          <el-input-number v-model="form.quantity" :min="0" style="margin-left: 8px" />
        </el-form-item>
        <el-form-item :label="t('Reason')" required>
          <el-select v-model="form.reason" style="width: 200px">
            <el-option v-for="r in STOCK_REASONS" :key="r" :label="t(`reason.${r}`)" :value="r" />
          </el-select>
        </el-form-item>
        <el-form-item :label="t('Note')"><el-input v-model="form.note" maxlength="200" /></el-form-item>
        <p class="muted help">{{ t('Recorded as stock movements in the ledger, one per SKU, with this reason.') }}</p>
      </template>

      <template v-else-if="type === 'fields'">
        <el-form-item :label="t('Category')">
          <el-checkbox v-model="form.setCategory" style="margin-right: 8px" />
          <el-tree-select v-model="form.categoryId" :disabled="!form.setCategory" :data="tree" :props="{ label: 'name', children: 'children' }" node-key="id" check-strictly clearable style="width: 280px" />
        </el-form-item>
        <el-form-item :label="t('Brand')">
          <el-checkbox v-model="form.setBrand" style="margin-right: 8px" />
          <el-input v-model="form.brand" :disabled="!form.setBrand" :placeholder="t('Empty clears the brand')" style="width: 280px" />
        </el-form-item>
        <el-form-item :label="t('Add tags')">
          <el-select v-model="form.addTags" multiple filterable allow-create default-first-option style="width: 100%">
            <el-option v-for="x in tags" :key="x" :label="x" :value="x" />
          </el-select>
        </el-form-item>
        <el-form-item :label="t('Remove tags')">
          <el-select v-model="form.removeTags" multiple filterable style="width: 100%">
            <el-option v-for="x in tags" :key="x" :label="x" :value="x" />
          </el-select>
        </el-form-item>
        <el-form-item :label="t('Find and replace')">
          <el-select v-model="form.replaceField" style="width: 120px">
            <el-option value="name" :label="t('Name')" />
            <el-option value="description" :label="t('Description')" />
          </el-select>
          <el-input v-model="form.find" :placeholder="t('Find')" style="width: 170px; margin-left: 6px" />
          <el-input v-model="form.replace" :placeholder="t('Replace with')" style="width: 170px; margin-left: 6px" />
          <el-checkbox v-model="form.matchCase" style="margin-left: 8px">{{ t('Match case') }}</el-checkbox>
        </el-form-item>
        <p class="muted help">{{ t('Changes the drafts (publish to send them to stores); tags are library-only. SKU codes are never changed in bulk.') }}</p>
      </template>

      <template v-else-if="type === 'status'">
        <el-form-item :label="t('Action')">
          <el-radio-group v-model="form.statusAction">
            <el-radio-button v-if="can('catalog.publish')" value="publish">{{ t('Publish') }}</el-radio-button>
            <el-radio-button v-if="can('catalog.write')" value="archive">{{ t('Archive') }}</el-radio-button>
            <el-radio-button v-if="can('catalog.write')" value="restore">{{ t('Restore') }}</el-radio-button>
          </el-radio-group>
        </el-form-item>
        <p v-if="form.statusAction === 'publish'" class="muted help">{{ t('Publishing creates a new version of each product; it cannot be undone (edit and publish again instead).') }}</p>
      </template>

      <template v-else-if="type === 'collection'">
        <el-form-item :label="t('Collection')">
          <el-select v-model="form.collectionId" filterable style="width: 280px" :placeholder="t('Hand-picked collections')">
            <el-option v-for="c in collections" :key="c.id" :label="c.title" :value="c.id" />
          </el-select>
        </el-form-item>
        <el-form-item :label="t('Action')">
          <el-radio-group v-model="form.collectionAction">
            <el-radio-button value="add">{{ t('Add to collection') }}</el-radio-button>
            <el-radio-button value="remove">{{ t('Remove from collection') }}</el-radio-button>
          </el-radio-group>
        </el-form-item>
      </template>

      <template v-else-if="type === 'push'">
        <el-form-item :label="t('Store')">
          <el-select v-model="form.connectionId" style="width: 280px">
            <el-option v-for="c in connections" :key="c.id" :label="c.name" :value="c.id" />
          </el-select>
        </el-form-item>
        <p class="muted help">{{ t('Sends the published version of each product to this store now (one sync job). Readiness rules still apply.') }}</p>
      </template>

      <el-form-item>
        <el-button type="primary" plain :loading="busy" @click="runPreview">{{ t('Preview changes') }}</el-button>
      </el-form-item>
    </el-form>

    <template v-if="preview">
      <el-alert type="info" :closable="false" class="summary">
        <template #title>
          {{ t('{c} changes, {u} unchanged, {e} cannot be done', { c: preview.summary.changes, u: preview.summary.unchanged, e: preview.summary.errors }) }}
          · <el-checkbox v-model="showUnchanged" size="small">{{ t('Show unchanged') }}</el-checkbox>
        </template>
      </el-alert>
      <el-table :data="shownItems" size="small" max-height="360">
        <el-table-column :label="t('Item')" min-width="220" prop="label" show-overflow-tooltip />
        <el-table-column :label="t('Before → after')" min-width="300">
          <template #default="{ row }">
            <div v-for="(c, k) in changeLines(row, (id) => categoryNames.get(id))" :key="k" class="change">
              <span class="muted">{{ c.field }}:</span> <s class="muted">{{ c.from }}</s> → <b>{{ c.to }}</b>
            </div>
          </template>
        </el-table-column>
        <el-table-column :label="t('Status')" width="190">
          <template #default="{ row }">
            <el-tag size="small" :type="itemStatusTag(row.status)">{{ statusText(row.status) }}</el-tag>
            <div v-if="row.message" class="msg">{{ row.message }}</div>
          </template>
        </el-table-column>
      </el-table>
    </template>

    <template v-if="result">
      <el-alert :type="result.failed ? 'warning' : 'success'" :closable="false" class="summary" show-icon>
        <template #title>
          {{ operationLabel(result.operation) }}:
          {{ t('{ok} done, {failed} failed, {skipped} unchanged', { ok: result.succeeded, failed: result.failed, skipped: result.total - result.succeeded - result.failed }) }}
          <template v-if="result.undoneAt"> · {{ t('Undone') }}</template>
        </template>
      </el-alert>
      <el-table :data="resultItems" size="small" max-height="320">
        <el-table-column :label="t('Item')" min-width="220" prop="label" show-overflow-tooltip />
        <el-table-column :label="t('Before → after')" min-width="280">
          <template #default="{ row }">
            <div v-for="(c, k) in changeLines(row, (id) => categoryNames.get(id))" :key="k" class="change">
              <span class="muted">{{ c.field }}:</span> <s class="muted">{{ c.from }}</s> → <b>{{ c.to }}</b>
            </div>
          </template>
        </el-table-column>
        <el-table-column :label="t('Status')" width="190">
          <template #default="{ row }">
            <el-tag size="small" :type="itemStatusTag(row.status)">{{ statusText(row.status) }}</el-tag>
            <div v-if="row.message" class="msg">{{ row.message }}</div>
          </template>
        </el-table-column>
      </el-table>
    </template>

    <template #footer>
      <template v-if="result">
        <el-button link type="primary" @click="router.push(`/bulk?batch=${result.id}`)">{{ t('Open in bulk history') }}</el-button>
        <el-button v-if="result.failed && !result.undoneAt" :loading="busy" @click="retry">{{ t('Retry failed') }}</el-button>
        <el-button v-if="result.undoable" :loading="busy" @click="undo">{{ t('Undo this change') }}</el-button>
        <el-button type="primary" @click="emit('update:modelValue', false)">{{ t('Close') }}</el-button>
      </template>
      <template v-else>
        <el-button @click="emit('update:modelValue', false)">{{ t('Cancel') }}</el-button>
        <el-button type="primary" :disabled="!preview || !preview.summary.changes" :loading="busy" @click="apply">
          {{ preview ? t('Apply {n} changes', { n: preview.summary.changes }) : t('Preview first') }}
        </el-button>
      </template>
    </template>
  </el-dialog>
</template>

<style scoped>
.bulk-form {
  max-width: 760px;
}
.help {
  font-size: 12px;
  margin: 0 0 8px 150px;
}
.summary {
  margin-bottom: 8px;
}
.change {
  font-size: 12px;
  line-height: 1.5;
}
.msg {
  font-size: 12px;
  color: #909399;
  line-height: 1.4;
}
</style>
