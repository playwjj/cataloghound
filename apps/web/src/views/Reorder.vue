<script setup lang="ts">
import { computed, onMounted, reactive, ref } from 'vue';
import { useRouter } from 'vue-router';
import { ElMessage } from 'element-plus';
import { api } from '../api';
import { showError } from '../errors';
import { t } from '../i18n';
import { can } from '../session';
import { undoToast } from '../undo';

/**
 * Reorder alerts (v3.2): a reorder point per SKU and warehouse; SKUs whose
 * available + incoming stock is at or below it are listed, and can be turned
 * into draft purchase orders. Nothing is ordered automatically.
 */
interface Point {
  variantId: string;
  sku: string;
  productId: string;
  productCode: string;
  productName: string;
  locationId: string;
  locationName: string;
  minQuantity: number;
  reorderQuantity: number | null;
  supplierId: string | null;
  supplierName: string | null;
  supplierFromHistory: boolean;
  available: number;
  incoming: number;
  projected: number;
  below: boolean;
  suggestedQuantity: number;
}

const router = useRouter();
const q = reactive({ q: '', locationId: '', below: true, page: 1, pageSize: 50 });
const rows = ref<Point[]>([]);
const total = ref(0);
// true until the first load: no empty state flashes before the data arrives.
const loading = ref(true);
const locations = ref<Array<{ id: string; name: string }>>([]);
const suppliers = ref<Array<{ id: string; name: string }>>([]);
const selected = ref<Point[]>([]);
const qty = reactive<Record<string, number>>({});
const supplierPick = reactive<Record<string, string>>({});
const key = (r: Point) => `${r.variantId}|${r.locationId}`;
const writable = can('inventory.write');

async function load() {
  loading.value = true;
  try {
    const r = await api.get('/reorder-points', { ...q, q: q.q || undefined, locationId: q.locationId || undefined, below: q.below || undefined });
    rows.value = r.data;
    total.value = r.total;
    for (const p of r.data as Point[]) {
      qty[key(p)] = p.suggestedQuantity || p.reorderQuantity || p.minQuantity || 1;
      supplierPick[key(p)] = p.supplierId ?? '';
    }
  } catch (e) {
    showError(e);
  } finally {
    loading.value = false;
  }
}

// ------------------------------------------------------------ edit points
const editOpen = ref(false);
const form = reactive({ sku: '', locationId: '', minQuantity: 5 as number | null, reorderQuantity: null as number | null, supplierId: '' });
function openEdit(p?: Point) {
  Object.assign(form, p
    ? { sku: p.sku, locationId: p.locationId, minQuantity: p.minQuantity, reorderQuantity: p.reorderQuantity, supplierId: p.supplierFromHistory ? '' : (p.supplierId ?? '') }
    : { sku: '', locationId: q.locationId || locations.value[0]?.id || '', minQuantity: 5, reorderQuantity: null, supplierId: '' });
  editOpen.value = true;
}
async function save() {
  try {
    await api.put('/reorder-points', {
      items: [{ sku: form.sku.trim(), locationId: form.locationId, minQuantity: form.minQuantity, reorderQuantity: form.reorderQuantity || null, supplierId: form.supplierId || null }],
    });
    editOpen.value = false;
    ElMessage.success(t('Saved'));
    load();
  } catch (e) {
    showError(e);
  }
}
async function remove(p: Point) {
  try {
    await api.put('/reorder-points', { items: [{ sku: p.sku, locationId: p.locationId, minQuantity: null }] });
    load();
    undoToast(t('Reorder point for {sku} removed', { sku: p.sku }), () =>
      api.put('/reorder-points', { items: [{ sku: p.sku, locationId: p.locationId, minQuantity: p.minQuantity, reorderQuantity: p.reorderQuantity, supplierId: p.supplierFromHistory ? null : p.supplierId }] }),
      load,
    );
  } catch (e) {
    showError(e);
  }
}

// ------------------------------------------------------------ bulk set from paste
const pasteOpen = ref(false);
const pasteText = ref('');
async function savePaste() {
  const items = pasteText.value
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean)
    .map((l) => {
      const [sku, min, re] = l.split(/[\t,;]\s*/);
      return { sku: sku!.trim(), locationId: form.locationId, minQuantity: min === '' || min === undefined ? null : Number(min), reorderQuantity: re ? Number(re) : null };
    });
  try {
    const r = await api.put('/reorder-points', { items });
    ElMessage.success(t('{s} set, {r} removed', { s: r.set, r: r.removed }));
    pasteOpen.value = false;
    pasteText.value = '';
    load();
  } catch (e) {
    showError(e);
  }
}

// ------------------------------------------------------------ draft POs
const drafting = ref(false);
const draftable = computed(() => selected.value.filter((p) => supplierPick[key(p)] && qty[key(p)]! > 0));
async function draft() {
  drafting.value = true;
  try {
    const r = await api.post('/reorder/purchase-orders', {
      items: draftable.value.map((p) => ({ sku: p.sku, locationId: p.locationId, quantity: qty[key(p)], supplierId: supplierPick[key(p)] })),
    });
    ElMessage.success(t('{n} draft purchase orders created. Check and place them in Purchasing.', { n: r.purchaseOrders.length }));
    if (r.purchaseOrders.length === 1) router.push(`/purchasing/orders/${r.purchaseOrders[0].id}`);
    else router.push('/purchasing');
  } catch (e) {
    showError(e);
  } finally {
    drafting.value = false;
  }
}

onMounted(async () => {
  locations.value = (await api.getAll('/locations').catch(() => [])).filter((l: any) => !l.archivedAt);
  if (can('purchasing.read')) suppliers.value = await api.getAll('/suppliers').catch(() => []);
  load();
});
</script>

<template>
  <div>
    <div class="page-header">
      <h2>{{ t('Reorder alerts') }}</h2>
      <div class="toolbar">
        <el-button v-if="writable" @click="(form.locationId = q.locationId || locations[0]?.id || ''), (pasteOpen = true)">{{ t('Set many…') }}</el-button>
        <el-button v-if="writable" type="primary" @click="openEdit()">{{ t('Add reorder point') }}</el-button>
      </div>
    </div>
    <el-card shadow="never">
      <div class="toolbar filters">
        <el-input v-model="q.q" :placeholder="t('SKU, product code or name')" clearable style="width: 220px" @keyup.enter="(q.page = 1), load()" @clear="load" />
        <el-select v-model="q.locationId" clearable :placeholder="t('All warehouses')" style="width: 180px" @change="(q.page = 1), load()">
          <el-option v-for="l in locations" :key="l.id" :label="l.name" :value="l.id" />
        </el-select>
        <el-radio-group v-model="q.below" @change="(q.page = 1), load()">
          <el-radio-button :value="true">{{ t('To reorder') }}</el-radio-button>
          <el-radio-button :value="false">{{ t('All reorder points') }}</el-radio-button>
        </el-radio-group>
        <span style="flex: 1" />
        <el-button v-if="can('purchasing.write')" type="primary" plain :disabled="!draftable.length" :loading="drafting" @click="draft">
          {{ t('Draft purchase orders ({n})', { n: draftable.length }) }}
        </el-button>
      </div>
      <p class="muted help">{{ t('A SKU is listed when available plus already-ordered stock is at or below its reorder point. Drafts are not sent to anyone: check and place them in Purchasing.') }}</p>
      <el-table v-loading="loading" :data="rows" size="small" :row-key="key" @selection-change="(s: Point[]) => (selected = s)">
        <el-table-column v-if="can('purchasing.write')" type="selection" width="40" :selectable="(r: Point) => r.below" />
        <el-table-column :label="t('SKU')" min-width="200">
          <template #default="{ row }">
            <router-link :to="`/products/${row.productId}`" class="mono">{{ row.sku }}</router-link>
            <div class="muted small">{{ row.productName }}</div>
          </template>
        </el-table-column>
        <el-table-column :label="t('Warehouse')" prop="locationName" width="140" />
        <el-table-column :label="t('Available')" prop="available" width="90" align="right" />
        <el-table-column :label="t('On order')" prop="incoming" width="90" align="right" />
        <el-table-column :label="t('Reorder point')" width="110" align="right">
          <template #default="{ row }">
            <b :class="{ danger: row.below }">{{ row.minQuantity }}</b>
          </template>
        </el-table-column>
        <el-table-column :label="t('Order quantity')" width="130">
          <template #default="{ row }">
            <el-input-number v-if="row.below" v-model="qty[key(row)]" :min="1" size="small" controls-position="right" style="width: 110px" />
            <span v-else class="muted">—</span>
          </template>
        </el-table-column>
        <el-table-column v-if="can('purchasing.read')" :label="t('Supplier')" min-width="170">
          <template #default="{ row }">
            <el-select v-if="row.below" v-model="supplierPick[key(row)]" size="small" filterable :placeholder="t('Choose')" style="width: 100%">
              <el-option v-for="s in suppliers" :key="s.id" :label="s.name" :value="s.id" />
            </el-select>
            <span v-else>{{ row.supplierName ?? '—' }}</span>
            <div v-if="row.supplierFromHistory" class="muted small">{{ t('last ordered from') }}</div>
          </template>
        </el-table-column>
        <el-table-column v-if="writable" width="110" align="right">
          <template #default="{ row }">
            <el-button link size="small" type="primary" @click="openEdit(row)">{{ t('Edit') }}</el-button>
            <el-button link size="small" type="danger" @click="remove(row)">{{ t('Remove') }}</el-button>
          </template>
        </el-table-column>
        <template #empty><span /></template>
      </el-table>
      <el-empty v-if="!loading && !rows.length" :description="q.below ? t('Nothing to reorder right now.') : t('No reorder points yet. Add one per SKU and warehouse.')" />
      <el-pagination v-if="total > q.pageSize" v-model:current-page="q.page" :page-size="q.pageSize" :total="total" layout="prev, pager, next" style="margin-top: 12px" @current-change="load" />
    </el-card>

    <el-dialog v-model="editOpen" :title="t('Reorder point')" width="440px">
      <el-form label-width="140px">
        <el-form-item :label="t('SKU')" required><el-input v-model="form.sku" /></el-form-item>
        <el-form-item :label="t('Warehouse')" required>
          <el-select v-model="form.locationId" style="width: 100%">
            <el-option v-for="l in locations" :key="l.id" :label="l.name" :value="l.id" />
          </el-select>
        </el-form-item>
        <el-form-item :label="t('Reorder point')" required><el-input-number v-model="form.minQuantity" :min="0" /></el-form-item>
        <el-form-item :label="t('Order quantity')">
          <el-input-number v-model="form.reorderQuantity" :min="1" :value-on-clear="null" />
          <div class="muted small">{{ t('Empty: enough to reach twice the reorder point') }}</div>
        </el-form-item>
        <el-form-item v-if="suppliers.length" :label="t('Usual supplier')">
          <el-select v-model="form.supplierId" clearable filterable :placeholder="t('Last one ordered from')" style="width: 100%">
            <el-option v-for="s in suppliers" :key="s.id" :label="s.name" :value="s.id" />
          </el-select>
        </el-form-item>
      </el-form>
      <template #footer>
        <el-button @click="editOpen = false">{{ t('Cancel') }}</el-button>
        <el-button type="primary" :disabled="!form.sku || !form.locationId" @click="save">{{ t('Save') }}</el-button>
      </template>
    </el-dialog>

    <el-dialog v-model="pasteOpen" :title="t('Set many reorder points')" width="520px">
      <el-form label-width="110px">
        <el-form-item :label="t('Warehouse')">
          <el-select v-model="form.locationId" style="width: 100%">
            <el-option v-for="l in locations" :key="l.id" :label="l.name" :value="l.id" />
          </el-select>
        </el-form-item>
      </el-form>
      <p class="muted small">{{ t('One SKU per line: SKU, reorder point, order quantity (optional). Paste from Excel works. An empty reorder point removes it.') }}</p>
      <el-input v-model="pasteText" type="textarea" :rows="10" placeholder="TEE-S, 10, 40&#10;TEE-M, 10" class="mono" />
      <template #footer>
        <el-button @click="pasteOpen = false">{{ t('Cancel') }}</el-button>
        <el-button type="primary" :disabled="!pasteText.trim() || !form.locationId" @click="savePaste">{{ t('Save') }}</el-button>
      </template>
    </el-dialog>
  </div>
</template>

<style scoped>
.filters {
  margin-bottom: 6px;
  flex-wrap: wrap;
}
.help {
  font-size: 12px;
  margin: 4px 0 10px;
}
.small {
  font-size: 12px;
}
.danger {
  color: var(--el-color-danger);
}
</style>
