<script setup lang="ts">
import { onMounted, reactive, ref } from 'vue';
import { useRouter } from 'vue-router';
import { ElMessage } from 'element-plus';
import { api, errorText, type Page } from '../api';
import { showError } from '../errors';
import { fmtDate } from '../format';
import { t } from '../i18n';
import { can } from '../session';

const router = useRouter();
const write = can('purchasing.write');
const tab = ref<'orders' | 'suppliers'>('orders');
const statusType = (s: string) => (s === 'received' ? 'success' : s === 'cancelled' ? 'info' : s === 'draft' ? 'info' : 'warning');

// ---------------------------------------------------------------- orders
const q = reactive({ status: 'open', q: '', supplierId: '', page: 1, pageSize: 20 });
const orders = ref<Page<any>>({ data: [], page: 1, pageSize: 20, total: 0 });
async function loadOrders() {
  orders.value = await api.get('/purchase-orders', q);
}
const newOpen = ref(false);
const newPo = reactive({ supplierId: '', locationId: '' });
const locations = ref<any[]>([]);
async function createPo() {
  try {
    const po = await api.post('/purchase-orders', { supplierId: newPo.supplierId, ...(newPo.locationId && { locationId: newPo.locationId }) });
    newOpen.value = false;
    router.push(`/purchasing/orders/${po.id}`);
  } catch (e) {
    showError(e);
  }
}

// ------------------------------------------------------------- suppliers
const sq = reactive({ q: '', includeArchived: false, page: 1, pageSize: 20 });
const suppliers = ref<Page<any>>({ data: [], page: 1, pageSize: 20, total: 0 });
const allSuppliers = ref<any[]>([]);
async function loadSuppliers() {
  suppliers.value = await api.get('/suppliers', sq);
  allSuppliers.value = await api.getAll('/suppliers');
}
const supOpen = ref(false);
const sup = reactive<any>({ id: null, code: '', name: '', contactName: '', email: '', phone: '', address: '', currency: 'CNY', leadTimeDays: null, note: '' });
function openSupplier(s?: any) {
  Object.assign(sup, s ? { ...s } : { id: null, code: '', name: '', contactName: '', email: '', phone: '', address: '', currency: 'CNY', leadTimeDays: null, note: '' });
  supOpen.value = true;
}
async function saveSupplier() {
  const { id, archivedAt, createdAt, updatedAt, ...body } = sup;
  void archivedAt;
  void createdAt;
  void updatedAt;
  try {
    if (id) {
      delete body.code;
      await api.patch(`/suppliers/${id}`, body);
    } else await api.post('/suppliers', body);
    supOpen.value = false;
    loadSuppliers();
  } catch (e) {
    showError(e);
  }
}
async function archiveSupplier(s: any, archived: boolean) {
  await api.post(`/suppliers/${s.id}/${archived ? 'archive' : 'restore'}`).catch((e) => showError(e));
  loadSuppliers();
}

onMounted(async () => {
  loadOrders();
  loadSuppliers();
  locations.value = await api.getAll('/locations').catch(() => []);
});
</script>

<template>
  <div>
    <div class="page-header">
      <h2>{{ t('Purchasing') }}</h2>
      <div class="toolbar">
        <el-radio-group v-model="tab">
          <el-radio-button value="orders">{{ t('Purchase orders') }}</el-radio-button>
          <el-radio-button value="suppliers">{{ t('Suppliers') }}</el-radio-button>
        </el-radio-group>
      </div>
    </div>

    <el-card v-if="tab === 'orders'" shadow="never">
      <p class="muted">{{ t('Purchase orders record what is coming in: ordering adds the quantities as incoming stock at the receiving warehouse, each delivery turns them into stock on hand. Documents only - no payments or invoices.') }}</p>
      <div class="filters">
        <el-radio-group v-model="q.status" size="small" @change="(q.page = 1), loadOrders()">
          <el-radio-button value="open">{{ t('Open') }}</el-radio-button>
          <el-radio-button value="draft">{{ t('po.draft') }}</el-radio-button>
          <el-radio-button value="received">{{ t('po.received') }}</el-radio-button>
          <el-radio-button value="cancelled">{{ t('po.cancelled') }}</el-radio-button>
          <el-radio-button value="">{{ t('All') }}</el-radio-button>
        </el-radio-group>
        <el-select v-model="q.supplierId" clearable filterable :placeholder="t('Supplier')" size="small" style="width: 180px" @change="(q.page = 1), loadOrders()">
          <el-option v-for="s in allSuppliers" :key="s.id" :value="s.id" :label="s.name" />
        </el-select>
        <el-input v-model="q.q" size="small" clearable :placeholder="t('Number, supplier or SKU')" style="width: 200px" @change="(q.page = 1), loadOrders()" />
        <span class="spacer" />
        <el-button v-if="write" type="primary" :disabled="!allSuppliers.length" @click="newOpen = true">{{ t('New purchase order') }}</el-button>
      </div>
      <el-table :data="orders.data" style="cursor: pointer" @row-click="(r: any) => router.push(`/purchasing/orders/${r.id}`)">
        <template #empty>
          <el-empty :description="allSuppliers.length ? t('No purchase orders yet.') : t('Add a supplier first, then create purchase orders for it.')" :image-size="70"><el-button v-if="write && allSuppliers.length" type="primary" @click="newOpen = true">{{ t('New purchase order') }}</el-button></el-empty>
        </template>
        <el-table-column :label="t('Number')" width="160"><template #default="{ row }"><b class="mono">{{ row.number }}</b></template></el-table-column>
        <el-table-column :label="t('Supplier')" min-width="160"><template #default="{ row }">{{ row.supplier.name }}</template></el-table-column>
        <el-table-column :label="t('Status')" width="140"><template #default="{ row }"><el-tag size="small" :type="statusType(row.status)">{{ t(`po.${row.status}`) }}</el-tag></template></el-table-column>
        <el-table-column :label="t('Warehouse')" prop="locationCode" width="110" />
        <el-table-column :label="t('Received')" width="140"><template #default="{ row }">{{ row.receivedQuantity }} / {{ row.quantity }}</template></el-table-column>
        <el-table-column :label="t('Expected')" width="120"><template #default="{ row }">{{ row.expectedAt ?? '—' }}</template></el-table-column>
        <el-table-column :label="t('Created')" width="160"><template #default="{ row }">{{ fmtDate(row.createdAt) }}</template></el-table-column>
      </el-table>
      <div class="pager">
        <el-pagination v-model:current-page="q.page" :page-size="q.pageSize" :total="orders.total" layout="total, prev, pager, next" @current-change="loadOrders" />
      </div>
      <el-alert v-if="write && !allSuppliers.length" type="info" :closable="false" :title="t('Add a supplier first.')" />
    </el-card>

    <el-card v-else shadow="never">
      <div class="filters">
        <el-input v-model="sq.q" size="small" clearable :placeholder="t('Search')" style="width: 200px" @change="(sq.page = 1), loadSuppliers()" />
        <el-checkbox v-model="sq.includeArchived" @change="loadSuppliers">{{ t('Show archived') }}</el-checkbox>
        <span class="spacer" />
        <el-button v-if="write" type="primary" @click="openSupplier()">{{ t('New supplier') }}</el-button>
      </div>
      <el-table :data="suppliers.data">
        <el-table-column :label="t('Supplier')" min-width="180"><template #default="{ row }"><b>{{ row.name }}</b><div class="muted mono">{{ row.code }}</div></template></el-table-column>
        <el-table-column :label="t('Contact')" min-width="180"><template #default="{ row }">{{ row.contactName ?? '' }}<div class="muted">{{ [row.email, row.phone].filter(Boolean).join(' · ') }}</div></template></el-table-column>
        <el-table-column :label="t('Currency')" prop="currency" width="100" />
        <el-table-column :label="t('Lead time (days)')" width="130"><template #default="{ row }">{{ row.leadTimeDays ?? '—' }}</template></el-table-column>
        <el-table-column v-if="write" width="160">
          <template #default="{ row }">
            <el-button link size="small" @click="openSupplier(row)">{{ t('Edit') }}</el-button>
            <el-button link size="small" @click="archiveSupplier(row, !row.archivedAt)">{{ row.archivedAt ? t('Restore') : t('Archive') }}</el-button>
          </template>
        </el-table-column>
      </el-table>
      <div class="pager">
        <el-pagination v-model:current-page="sq.page" :page-size="sq.pageSize" :total="suppliers.total" layout="total, prev, pager, next" @current-change="loadSuppliers" />
      </div>
    </el-card>

    <el-dialog v-model="newOpen" :title="t('New purchase order')" width="460px">
      <el-form label-width="120px">
        <el-form-item :label="t('Supplier')" required>
          <el-select v-model="newPo.supplierId" filterable style="width: 260px">
            <el-option v-for="s in allSuppliers" :key="s.id" :value="s.id" :label="s.name" />
          </el-select>
        </el-form-item>
        <el-form-item :label="t('Receive into')">
          <el-select v-model="newPo.locationId" clearable :placeholder="t('Highest-priority warehouse')" style="width: 260px">
            <el-option v-for="l in locations" :key="l.id" :value="l.id" :label="`${l.code} · ${l.name}`" />
          </el-select>
        </el-form-item>
      </el-form>
      <template #footer>
        <el-button @click="newOpen = false">{{ t('Cancel') }}</el-button>
        <el-button type="primary" :disabled="!newPo.supplierId" @click="createPo">{{ t('Create') }}</el-button>
      </template>
    </el-dialog>

    <el-dialog v-model="supOpen" :title="sup.id ? t('Edit supplier') : t('New supplier')" width="520px">
      <el-form label-width="130px">
        <el-form-item :label="t('Code')" required><el-input v-model="sup.code" :disabled="!!sup.id" /></el-form-item>
        <el-form-item :label="t('Name')" required><el-input v-model="sup.name" /></el-form-item>
        <el-form-item :label="t('Contact')"><el-input v-model="sup.contactName" /></el-form-item>
        <el-form-item :label="t('Email')"><el-input v-model="sup.email" /></el-form-item>
        <el-form-item :label="t('Phone')"><el-input v-model="sup.phone" /></el-form-item>
        <el-form-item :label="t('Address')"><el-input v-model="sup.address" type="textarea" :rows="2" /></el-form-item>
        <el-form-item :label="t('Currency')" required><el-input v-model="sup.currency" maxlength="3" style="width: 100px" /></el-form-item>
        <el-form-item :label="t('Lead time (days)')"><el-input-number v-model="sup.leadTimeDays" :min="0" :max="3650" /></el-form-item>
        <el-form-item :label="t('Note')"><el-input v-model="sup.note" type="textarea" :rows="2" /></el-form-item>
      </el-form>
      <template #footer>
        <el-button @click="supOpen = false">{{ t('Cancel') }}</el-button>
        <el-button type="primary" @click="saveSupplier">{{ t('Save') }}</el-button>
      </template>
    </el-dialog>
  </div>
</template>

<style scoped>
.filters {
  display: flex;
  gap: 8px;
  align-items: center;
  flex-wrap: wrap;
  margin-bottom: 12px;
}
.spacer {
  flex: 1;
}
</style>
