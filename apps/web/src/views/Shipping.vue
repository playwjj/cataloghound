<script setup lang="ts">
import { computed, onMounted, reactive, ref } from 'vue';
import { ElMessage, ElMessageBox } from 'element-plus';
import { api, errorText, type Page } from '../api';
import { undoToast } from '../undo';
import { showError } from '../errors';
import { fmtDate } from '../format';
import { t } from '../i18n';
import { can } from '../session';

const fulfill = can('orders.fulfill');
const manageGifts = can('orders.review');
const tab = ref<'toship' | 'batches' | 'gifts'>('toship');
const busy = ref('');

// ------------------------------------------------------------- to ship
const lines = ref<any[]>([]);
const locName = (id: string | null) => lines.value[0]?.options.find((o: any) => o.locationId === id)?.code ?? '—';
const moves = computed(() => lines.value.filter((l) => l.suggestedLocationId && l.suggestedLocationId !== l.locationId));

async function loadLines() {
  lines.value = await api.get('/shipping/suggestions');
}

async function allocate(l: any, locationId: string) {
  try {
    const path = l.giftId ? `/orders/${l.orderId}/gifts/${l.giftId}/location` : `/orders/${l.orderId}/lines/${l.lineId}/location`;
    await api.post(path, { locationId });
  } catch (e) {
    showError(e);
  }
}

async function applySuggestions() {
  busy.value = 'suggest';
  for (const l of moves.value) await allocate(l, l.suggestedLocationId);
  busy.value = '';
  await loadLines();
}

async function plan() {
  busy.value = 'plan';
  try {
    const r = await api.post('/shipping/batches/plan', {});
    ElMessage.success(t('{n} shipment batches created', { n: r.length }));
    tab.value = 'batches';
    await Promise.all([loadBatches(), loadLines()]);
  } catch (e) {
    showError(e);
  } finally {
    busy.value = '';
  }
}

// ------------------------------------------------------------- batches
const q = reactive({ status: 'open', page: 1, pageSize: 20 });
const batches = ref<Page<any>>({ data: [], page: 1, pageSize: 20, total: 0 });
async function loadBatches() {
  batches.value = await api.get('/shipping/batches', q);
}

const shipOpen = ref(false);
const shipping = ref<any>(null);
const shipForm = ref({ trackingCompany: '', trackingNumber: '', trackingUrl: '', notifyCustomer: true });
function openShip(b: any) {
  shipping.value = b;
  shipForm.value = { trackingCompany: '', trackingNumber: '', trackingUrl: '', notifyCustomer: true };
  shipOpen.value = true;
}
async function ship() {
  busy.value = 'ship';
  try {
    const r = await api.post(`/shipping/batches/${shipping.value.id}/ship`, shipForm.value);
    if (r.error) ElMessage.warning(r.error);
    else ElMessage.success(t('Shipped'));
    shipOpen.value = false;
    await loadBatches();
  } catch (e) {
    showError(e);
  } finally {
    busy.value = '';
  }
}
async function cancelBatch(b: any) {
  try {
    await ElMessageBox.confirm(t('Cancel batch {code}? Its lines go back to the to-ship list.', { code: b.code }), t('Cancel batch'), { type: 'warning' });
    await api.del(`/shipping/batches/${b.id}`);
    await Promise.all([loadBatches(), loadLines()]);
  } catch (e) {
    if (e !== 'cancel') showError(e);
  }
}
const shipTo = (b: any) => (b.shipTo ? [b.shipTo.name, b.shipTo.address1, b.shipTo.city, b.shipTo.zip, b.shipTo.countryCodeV2 ?? b.shipTo.countryCode].filter(Boolean).join(', ') : '—');
const statusType = (s: string) => (s === 'shipped' ? 'success' : s === 'open' ? 'primary' : s === 'partially_shipped' ? 'warning' : 'info');

// ---------------------------------------------------------------- gifts
const rules = ref<any[]>([]);
const ruleOpen = ref(false);
const rule = reactive<any>({ id: null, name: '', trigger: 'order_total_over', amount: '', currency: 'USD', skus: '', minQuantity: 1, giftSku: '', giftQuantity: 1, enabled: true });
async function loadRules() {
  if (manageGifts) rules.value = await api.get('/gift-rules');
}
function openRule(r?: any) {
  Object.assign(rule, r
    ? { id: r.id, name: r.name, trigger: r.trigger, amount: r.params.amount ?? '', currency: r.params.currency ?? 'USD', skus: (r.params.skus ?? []).join(', '), minQuantity: r.params.minQuantity ?? 1, giftSku: r.giftSku, giftQuantity: r.giftQuantity, enabled: r.enabled }
    : { id: null, name: '', trigger: 'order_total_over', amount: '', currency: 'USD', skus: '', minQuantity: 1, giftSku: '', giftQuantity: 1, enabled: true });
  ruleOpen.value = true;
}
async function saveRule() {
  const params = rule.trigger === 'order_total_over' ? { amount: rule.amount, currency: rule.currency } : { skus: rule.skus.split(',').map((s: string) => s.trim()).filter(Boolean), minQuantity: rule.minQuantity };
  const body = { name: rule.name, enabled: rule.enabled, params, giftSku: rule.giftSku, giftQuantity: rule.giftQuantity };
  try {
    if (rule.id) await api.patch(`/gift-rules/${rule.id}`, body);
    else await api.post('/gift-rules', { ...body, trigger: rule.trigger });
    ruleOpen.value = false;
    loadRules();
  } catch (e) {
    showError(e);
  }
}
async function toggleRule(r: any) {
  await api.patch(`/gift-rules/${r.id}`, { enabled: r.enabled }).catch((e) => showError(e));
}
async function deleteRule(r: any) {
  try {
    await api.del(`/gift-rules/${r.id}`);
    loadRules();
    undoToast(t('Gift rule "{name}" deleted', { name: r.name }), () =>
      api.post('/gift-rules', { name: r.name, enabled: r.enabled, trigger: r.trigger, params: r.params, giftSku: r.giftSku, giftQuantity: r.giftQuantity }),
      loadRules,
    );
  } catch (e) {
    showError(e);
  }
}
const ruleText = (r: any) =>
  r.trigger === 'order_total_over'
    ? t('Order total above {amount} {currency}', { amount: r.params.amount, currency: r.params.currency })
    : t('Contains {skus} (at least {n})', { skus: r.params.skus.join(', '), n: r.params.minQuantity });

onMounted(() => {
  loadLines();
  loadBatches();
  loadRules();
});
</script>

<template>
  <div>
    <div class="page-header">
      <h2>{{ t('Shipping') }}</h2>
      <div class="toolbar">
        <el-radio-group v-model="tab">
          <el-radio-button value="toship">{{ t('To ship') }} ({{ lines.length }})</el-radio-button>
          <el-radio-button value="batches">{{ t('Shipment batches') }}</el-radio-button>
          <el-radio-button v-if="manageGifts" value="gifts">{{ t('Gift rules') }}</el-radio-button>
        </el-radio-group>
      </div>
    </div>

    <el-card v-if="tab === 'toship'" shadow="never">
      <p class="muted">
        {{ t('Lines of orders released by review that are still to ship. Each line ships from one warehouse; the suggestion is the highest-priority warehouse that has enough stock. Moving a line moves its stock reservation.') }}
      </p>
      <div class="actions">
        <el-button v-if="fulfill && moves.length" :loading="busy === 'suggest'" @click="applySuggestions">{{ t('Apply {n} suggestions', { n: moves.length }) }}</el-button>
        <span class="spacer" />
        <el-button v-if="fulfill" type="primary" :disabled="!lines.length" :loading="busy === 'plan'" @click="plan">{{ t('Create shipment batches') }}</el-button>
      </div>
      <el-table :data="lines" size="small">
        <el-table-column :label="t('Order')" width="120">
          <template #default="{ row }"><router-link :to="`/orders/${row.orderId}`">{{ row.orderName }}</router-link></template>
        </el-table-column>
        <el-table-column label="SKU" width="150"><template #default="{ row }"><span class="mono">{{ row.sku }}</span></template></el-table-column>
        <el-table-column :label="t('Item')" prop="title" min-width="180" />
        <el-table-column :label="t('Quantity')" prop="quantity" width="90" />
        <el-table-column :label="t('Warehouse')" width="220">
          <template #default="{ row }">
            <el-select :model-value="row.locationId" size="small" :disabled="!fulfill" style="width: 150px" @change="(v: string) => allocate(row, v).then(loadLines)">
              <el-option v-for="o in row.options" :key="o.locationId" :value="o.locationId" :label="`${o.code} (${o.available})`" />
            </el-select>
          </template>
        </el-table-column>
        <el-table-column :label="t('Suggested')" width="140">
          <template #default="{ row }">
            <el-tag v-if="row.suggestedLocationId !== row.locationId" type="warning" size="small">{{ locName(row.suggestedLocationId) }}</el-tag>
            <span v-else class="muted">✓</span>
          </template>
        </el-table-column>
      </el-table>
    </el-card>

    <el-card v-else-if="tab === 'batches'" shadow="never">
      <p class="muted">
        {{ t('A batch is one parcel: lines from one warehouse to one buyer and address. Several orders of the same buyer go in one batch; an order with lines in two warehouses ships in two. Shipping a batch records a shipment with its tracking on each of its orders (sent to the store for store orders); gifts ship with it.') }}
      </p>
      <el-radio-group v-model="q.status" size="small" style="margin-bottom: 12px" @change="(q.page = 1), loadBatches()">
        <el-radio-button value="open">{{ t('Open') }}</el-radio-button>
        <el-radio-button value="shipped">{{ t('Shipped') }}</el-radio-button>
        <el-radio-button value="partially_shipped">{{ t('Partly shipped') }}</el-radio-button>
        <el-radio-button value="cancelled">{{ t('Cancelled') }}</el-radio-button>
      </el-radio-group>
      <el-empty v-if="!batches.data.length" :description="t('No batches')" :image-size="60" />
      <el-card v-for="b in batches.data" :key="b.id" shadow="never" class="batch">
        <div class="batch-head">
          <b class="mono">{{ b.code }}</b>
          <el-tag size="small" :type="statusType(b.status)">{{ t(`batch.${b.status}`) }}</el-tag>
          <span>{{ t('From') }} <b>{{ b.location.code }}</b> · {{ t('To') }} {{ shipTo(b) }}</span>
          <span class="spacer" />
          <span v-if="b.trackingNumber" class="muted">{{ b.trackingCompany }} {{ b.trackingNumber }} · {{ fmtDate(b.shippedAt) }}</span>
          <template v-if="fulfill && b.status === 'open'">
            <el-button size="small" type="primary" @click="openShip(b)">{{ t('Ship') }}</el-button>
            <el-button size="small" @click="cancelBatch(b)">{{ t('Cancel batch') }}</el-button>
          </template>
        </div>
        <div v-if="b.error" class="error">{{ b.error }}</div>
        <el-table :data="b.lines" size="small">
          <el-table-column :label="t('Order')" width="120">
            <template #default="{ row }"><router-link :to="`/orders/${row.orderId}`">{{ row.orderName }}</router-link></template>
          </el-table-column>
          <el-table-column label="SKU" width="150"><template #default="{ row }"><span class="mono">{{ row.sku }}</span></template></el-table-column>
          <el-table-column :label="t('Item')" prop="title" />
          <el-table-column :label="t('Quantity')" prop="quantity" width="90" />
        </el-table>
      </el-card>
      <div class="pager">
        <el-pagination v-model:current-page="q.page" :page-size="q.pageSize" :total="batches.total" layout="total, prev, pager, next" @current-change="loadBatches" />
      </div>
    </el-card>

    <el-card v-else shadow="never">
      <p class="muted">{{ t('Gifts are added to new orders that qualify, reserve stock and ship with the order. They stay in CatalogHound: the order in the store is not changed.') }}</p>
      <el-button type="primary" size="small" style="margin-bottom: 12px" @click="openRule()">{{ t('New gift rule') }}</el-button>
      <el-table :data="rules">
        <el-table-column :label="t('Enabled')" width="90"><template #default="{ row }"><el-switch v-model="row.enabled" @change="toggleRule(row)" /></template></el-table-column>
        <el-table-column :label="t('Name')" prop="name" min-width="140" />
        <el-table-column :label="t('When')" min-width="220"><template #default="{ row }">{{ ruleText(row) }}</template></el-table-column>
        <el-table-column :label="t('Gift')" width="180"><template #default="{ row }">{{ row.giftQuantity }} × <span class="mono">{{ row.giftSku }}</span></template></el-table-column>
        <el-table-column width="140">
          <template #default="{ row }">
            <el-button link size="small" @click="openRule(row)">{{ t('Edit') }}</el-button>
            <el-button link size="small" type="danger" @click="deleteRule(row)">{{ t('Delete') }}</el-button>
          </template>
        </el-table-column>
      </el-table>
    </el-card>

    <el-dialog v-model="shipOpen" :title="t('Ship batch {code}', { code: shipping?.code ?? '' })" width="480px">
      <el-form label-width="140px">
        <el-form-item :label="t('Carrier')"><el-input v-model="shipForm.trackingCompany" maxlength="128" /></el-form-item>
        <el-form-item :label="t('Tracking number')"><el-input v-model="shipForm.trackingNumber" maxlength="128" /></el-form-item>
        <el-form-item :label="t('Tracking URL')"><el-input v-model="shipForm.trackingUrl" maxlength="1024" placeholder="https://" /></el-form-item>
        <el-form-item :label="t('Notify customer')"><el-switch v-model="shipForm.notifyCustomer" /></el-form-item>
      </el-form>
      <template #footer>
        <el-button @click="shipOpen = false">{{ t('Cancel') }}</el-button>
        <el-button type="primary" :loading="busy === 'ship'" @click="ship">{{ t('Ship') }}</el-button>
      </template>
    </el-dialog>

    <el-dialog v-model="ruleOpen" :title="rule.id ? t('Edit gift rule') : t('New gift rule')" width="520px">
      <el-form label-width="140px">
        <el-form-item :label="t('Name')"><el-input v-model="rule.name" /></el-form-item>
        <el-form-item :label="t('When')">
          <el-radio-group v-model="rule.trigger" :disabled="!!rule.id">
            <el-radio value="order_total_over">{{ t('Order total above') }}</el-radio>
            <el-radio value="contains_sku">{{ t('Order contains SKUs') }}</el-radio>
          </el-radio-group>
        </el-form-item>
        <el-form-item v-if="rule.trigger === 'order_total_over'" :label="t('Amount')">
          <el-input v-model="rule.amount" style="width: 140px" />
          <el-input v-model="rule.currency" maxlength="3" style="width: 80px; margin-left: 8px" />
        </el-form-item>
        <template v-else>
          <el-form-item :label="t('SKUs')"><el-input v-model="rule.skus" :placeholder="t('Comma separated')" /></el-form-item>
          <el-form-item :label="t('At least')"><el-input-number v-model="rule.minQuantity" :min="1" /></el-form-item>
        </template>
        <el-form-item :label="t('Gift SKU')"><el-input v-model="rule.giftSku" /></el-form-item>
        <el-form-item :label="t('Quantity')"><el-input-number v-model="rule.giftQuantity" :min="1" :max="100" /></el-form-item>
        <el-form-item :label="t('Enabled')"><el-switch v-model="rule.enabled" /></el-form-item>
      </el-form>
      <template #footer>
        <el-button @click="ruleOpen = false">{{ t('Cancel') }}</el-button>
        <el-button type="primary" @click="saveRule">{{ t('Save') }}</el-button>
      </template>
    </el-dialog>
  </div>
</template>

<style scoped>
.actions {
  display: flex;
  gap: 8px;
  align-items: center;
  margin-bottom: 12px;
}
.spacer {
  flex: 1;
}
.batch {
  margin-bottom: 12px;
}
.batch-head {
  display: flex;
  gap: 10px;
  align-items: center;
  margin-bottom: 8px;
  flex-wrap: wrap;
}
.error {
  color: var(--el-color-danger);
  font-size: 12px;
  margin-bottom: 6px;
}
</style>
