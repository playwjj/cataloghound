<script setup lang="ts">
import { computed, onMounted, reactive, ref } from 'vue';
import { useRoute } from 'vue-router';
import { ElMessage, ElMessageBox } from 'element-plus';
import { api, ApiError, errorText } from '../api';
import { fmtDate } from '../format';
import { t } from '../i18n';
import { can } from '../session';

const route = useRoute();
const id = route.params.id as string;
const write = can('purchasing.write');
const canReceive = write || can('inventory.write');
const po = ref<any>(null);
const busy = ref('');
const form = reactive<{ expectedAt: string | null; note: string; lines: Array<{ id?: string; sku: string; quantity: number; unitCost: string; receivedQuantity?: number; title?: string }> }>({ expectedAt: null, note: '', lines: [] });
const dirty = ref(false);
const editable = computed(() => write && po.value && ['draft', 'ordered', 'partially_received'].includes(po.value.status));
const open = computed(() => po.value && ['ordered', 'partially_received'].includes(po.value.status));

async function load() {
  po.value = await api.get(`/purchase-orders/${id}`);
  form.expectedAt = po.value.expectedAt;
  form.note = po.value.note ?? '';
  form.lines = po.value.lines.map((l: any) => ({ id: l.id, sku: l.sku, quantity: l.quantity, unitCost: l.unitCost ?? '', receivedQuantity: l.receivedQuantity, title: l.title }));
  dirty.value = false;
}

const skuOptions = ref<any[]>([]);
async function searchSku(term: string) {
  if (!term) return;
  const r = await api.get('/products', { q: term, pageSize: 20 });
  const opts: any[] = [];
  for (const p of r.data) {
    const d = await api.get(`/products/${p.id}`);
    for (const v of d.variants) opts.push({ sku: v.sku, label: `${v.sku} · ${p.name}${v.title && v.title !== v.sku ? ` - ${v.title}` : ''}` });
    if (opts.length > 30) break;
  }
  skuOptions.value = opts;
}
const addSku = ref('');
function addLine() {
  if (!addSku.value) return;
  if (form.lines.some((l) => l.sku === addSku.value)) return ElMessage.warning(t('That SKU is already on the order'));
  form.lines.push({ sku: addSku.value, quantity: 1, unitCost: '' });
  addSku.value = '';
  dirty.value = true;
}

async function save() {
  busy.value = 'save';
  try {
    po.value = await api.patch(`/purchase-orders/${id}`, {
      lockVersion: po.value.lockVersion,
      expectedAt: form.expectedAt || null,
      note: form.note || null,
      lines: form.lines.map((l) => ({ ...(l.id && { id: l.id }), sku: l.sku, quantity: l.quantity, unitCost: l.unitCost || null })),
    });
    ElMessage.success(t('Saved'));
    await load();
  } catch (e) {
    if (e instanceof ApiError && e.code === 'version_conflict') ElMessage.error(t('Someone else changed this purchase order. Reload and apply your changes again.'));
    else ElMessage.error(errorText(e));
  } finally {
    busy.value = '';
  }
}

async function place() {
  if (dirty.value) await save();
  try {
    await ElMessageBox.confirm(t('Place the order? Its quantities become incoming stock at {wh}.', { wh: po.value.location?.code ?? '' }), t('Place order'), { type: 'info' });
    po.value = await api.post(`/purchase-orders/${id}/order`, { lockVersion: po.value.lockVersion });
    await load();
  } catch (e) {
    if (e !== 'cancel') ElMessage.error(errorText(e));
  }
}

async function cancel() {
  try {
    const r = await ElMessageBox.prompt(
      po.value.status === 'draft' ? t('Cancel this draft?') : t('Cancel the rest of this order? Quantities that have not arrived leave incoming stock; what arrived stays.'),
      t('Cancel purchase order'),
      { inputPlaceholder: t('Reason (optional)'), type: 'warning', confirmButtonText: t('Cancel purchase order') },
    );
    po.value = await api.post(`/purchase-orders/${id}/cancel`, { note: r.value || null });
    await load();
  } catch (e) {
    if (e !== 'cancel' && e !== 'close') ElMessage.error(errorText(e));
  }
}

// ---------------------------------------------------------------- receive
const receiveOpen = ref(false);
const receiveQty = reactive<Record<string, number>>({});
const receiveNote = ref('');
function openReceive() {
  for (const l of po.value.lines) receiveQty[l.id] = l.openQuantity;
  receiveNote.value = '';
  receiveOpen.value = true;
}
async function receive() {
  busy.value = 'receive';
  try {
    const lines = Object.entries(receiveQty).filter(([, q]) => q > 0).map(([lineId, quantity]) => ({ lineId, quantity }));
    if (!lines.length) return ElMessage.warning(t('Enter what arrived'));
    po.value = await api.post(`/purchase-orders/${id}/receive`, { lines, note: receiveNote.value || null });
    receiveOpen.value = false;
    ElMessage.success(t('Received into stock'));
    await load();
  } catch (e) {
    ElMessage.error(errorText(e));
  } finally {
    busy.value = '';
  }
}

const statusType = (s: string) => (s === 'received' ? 'success' : s === 'cancelled' || s === 'draft' ? 'info' : 'warning');
const lineTitle = (lineId: string) => po.value?.lines.find((l: any) => l.id === lineId)?.sku ?? lineId;

onMounted(load);
</script>

<template>
  <div v-if="po">
    <div class="page-header">
      <h2>
        <router-link to="/purchasing" class="muted">{{ t('Purchasing') }}</router-link> / <span class="mono">{{ po.number }}</span>
        <el-tag size="small" :type="statusType(po.status)" style="margin-left: 8px">{{ t(`po.${po.status}`) }}</el-tag>
      </h2>
      <div class="toolbar">
        <el-button v-if="write && po.status === 'draft'" type="primary" @click="place">{{ t('Place order') }}</el-button>
        <el-button v-if="canReceive && open" type="primary" @click="openReceive">{{ t('Receive') }}</el-button>
        <el-button v-if="write && (po.status === 'draft' || open)" @click="cancel">{{ t('Cancel purchase order') }}</el-button>
      </div>
    </div>

    <el-card shadow="never">
      <el-descriptions :column="3" border>
        <el-descriptions-item :label="t('Supplier')">{{ po.supplier?.name }}</el-descriptions-item>
        <el-descriptions-item :label="t('Receive into')">{{ po.location?.code }} · {{ po.location?.name }}</el-descriptions-item>
        <el-descriptions-item :label="t('Currency')">{{ po.currency }}</el-descriptions-item>
        <el-descriptions-item :label="t('Expected')">
          <el-date-picker v-if="editable" v-model="form.expectedAt" type="date" value-format="YYYY-MM-DD" size="small" @change="dirty = true" />
          <template v-else>{{ po.expectedAt ?? '—' }}</template>
        </el-descriptions-item>
        <el-descriptions-item :label="t('Ordered')">{{ po.orderedAt ? fmtDate(po.orderedAt) : '—' }}</el-descriptions-item>
        <el-descriptions-item :label="t('Total cost')">{{ po.totalCost ?? '—' }} {{ po.currency }}</el-descriptions-item>
        <el-descriptions-item :label="t('Note')" :span="3">
          <el-input v-if="editable" v-model="form.note" type="textarea" :rows="2" @input="dirty = true" />
          <span v-else style="white-space: pre-line">{{ po.note ?? '—' }}</span>
        </el-descriptions-item>
      </el-descriptions>
    </el-card>

    <el-card shadow="never" :header="t('Lines')" style="margin-top: 16px">
      <el-table :data="form.lines" size="small">
        <el-table-column label="SKU" width="170"><template #default="{ row }"><span class="mono">{{ row.sku }}</span><div class="muted small">{{ row.title }}</div></template></el-table-column>
        <el-table-column :label="t('Ordered')" width="150">
          <template #default="{ row }">
            <el-input-number v-if="editable" v-model="row.quantity" :min="Math.max(1, row.receivedQuantity ?? 0)" size="small" style="width: 120px" @change="dirty = true" />
            <template v-else>{{ row.quantity }}</template>
          </template>
        </el-table-column>
        <el-table-column :label="t('Received')" width="100"><template #default="{ row }">{{ row.receivedQuantity ?? 0 }}</template></el-table-column>
        <el-table-column :label="t('Unit cost')" width="150">
          <template #default="{ row }">
            <el-input v-if="editable" v-model="row.unitCost" size="small" style="width: 110px" @input="dirty = true" />
            <template v-else>{{ row.unitCost || '—' }}</template>
          </template>
        </el-table-column>
        <el-table-column v-if="editable" width="90">
          <template #default="{ row, $index }">
            <el-button v-if="!(row.receivedQuantity > 0)" link size="small" type="danger" @click="(form.lines.splice($index, 1), (dirty = true))">{{ t('Remove') }}</el-button>
          </template>
        </el-table-column>
      </el-table>
      <div v-if="editable" class="add-row">
        <el-select v-model="addSku" filterable remote :remote-method="searchSku" :placeholder="t('Search products by name, code or SKU')" style="width: 360px">
          <el-option v-for="o in skuOptions" :key="o.sku" :value="o.sku" :label="o.label" />
        </el-select>
        <el-button :disabled="!addSku" @click="addLine">{{ t('Add') }}</el-button>
        <span class="spacer" />
        <el-button v-if="dirty" type="primary" :loading="busy === 'save'" @click="save">{{ t('Save') }}</el-button>
      </div>
      <p v-if="open && editable" class="muted small">{{ t('Changing an ordered quantity changes the incoming stock by the difference; it cannot go below what arrived.') }}</p>
    </el-card>

    <el-card v-if="po.receipts.length" shadow="never" :header="t('Deliveries')" style="margin-top: 16px">
      <el-timeline>
        <el-timeline-item v-for="r in po.receipts" :key="r.id" :timestamp="fmtDate(r.receivedAt)">
          {{ r.lines.map((l: any) => `${lineTitle(l.lineId)} × ${l.quantity}`).join(', ') }}
          <span v-if="r.note" class="muted"> · {{ r.note }}</span>
          <span class="muted"> · {{ r.createdBy }}</span>
        </el-timeline-item>
      </el-timeline>
    </el-card>

    <el-dialog v-model="receiveOpen" :title="t('Receive')" width="560px">
      <el-table :data="po.lines.filter((l: any) => l.openQuantity > 0)" size="small">
        <el-table-column label="SKU" width="170"><template #default="{ row }"><span class="mono">{{ row.sku }}</span></template></el-table-column>
        <el-table-column :label="t('Still to arrive')" prop="openQuantity" width="120" />
        <el-table-column :label="t('Arrived now')">
          <template #default="{ row }"><el-input-number v-model="receiveQty[row.id]" :min="0" :max="row.openQuantity" size="small" /></template>
        </el-table-column>
      </el-table>
      <el-input v-model="receiveNote" :placeholder="t('Note (optional), e.g. delivery note number')" style="margin-top: 12px" />
      <p class="muted small">{{ t('Booked as a receipt in the stock ledger. To receive more than ordered, change the order first.') }}</p>
      <template #footer>
        <el-button @click="receiveOpen = false">{{ t('Cancel') }}</el-button>
        <el-button type="primary" :loading="busy === 'receive'" @click="receive">{{ t('Receive') }}</el-button>
      </template>
    </el-dialog>
  </div>
</template>

<style scoped>
.add-row {
  display: flex;
  gap: 8px;
  align-items: center;
  margin-top: 10px;
}
.spacer {
  flex: 1;
}
.small {
  font-size: 12px;
}
</style>
