<script setup lang="ts">
import { onMounted, ref } from 'vue';
import { useRoute } from 'vue-router';
import { ElMessage } from 'element-plus';
import { api, errorText } from '../api';
import { showError } from '../errors';
import { fmtDate } from '../format';
import { t } from '../i18n';
import { can } from '../session';

const route = useRoute();
const id = route.params.id as string;
const c = ref<any>(null);
const orders = ref<any[]>([]);
const editable = can('customers.write');
const tags = ref<string[]>([]);
const note = ref('');
const saving = ref(false);

async function load() {
  c.value = await api.get(`/customers/${id}`);
  tags.value = [...c.value.tags];
  note.value = c.value.note ?? '';
  if (can('orders.read')) orders.value = (await api.get('/orders', { customerId: id, pageSize: 50 })).data;
}

async function save() {
  saving.value = true;
  try {
    c.value = { ...c.value, ...(await api.patch(`/customers/${id}`, { tags: tags.value, note: note.value || null })) };
    ElMessage.success(t('Saved'));
  } catch (e) {
    showError(e);
  } finally {
    saving.value = false;
  }
}

const addressLine = (a: any) =>
  [a.name, a.company, a.address1, a.address2, a.city, a.province, a.zip, a.countryCode, a.phone].filter(Boolean).join(', ');

onMounted(load);
</script>

<template>
  <div v-if="c">
    <div class="page-header">
      <h2><router-link to="/customers" class="muted">{{ t('Customers') }}</router-link> / {{ c.displayName }}</h2>
    </div>
    <el-row :gutter="16">
      <el-col :span="16">
        <el-card shadow="never">
          <el-descriptions :column="2" border>
            <el-descriptions-item :label="t('Name')">{{ [c.firstName, c.lastName].filter(Boolean).join(' ') || '—' }}</el-descriptions-item>
            <el-descriptions-item :label="t('Email')">{{ c.email ?? '—' }}</el-descriptions-item>
            <el-descriptions-item :label="t('Phone')">{{ c.phone ?? '—' }}</el-descriptions-item>
            <el-descriptions-item :label="t('Email marketing')">
              {{ c.acceptsMarketing === null ? '—' : c.acceptsMarketing ? t('Subscribed') : t('Not subscribed') }}
            </el-descriptions-item>
            <el-descriptions-item :label="t('Orders')">{{ c.ordersCount }}</el-descriptions-item>
            <el-descriptions-item :label="t('Total spent')">
              <span v-for="s in c.totalSpent" :key="s.currency" style="margin-right: 12px">{{ s.amount }} {{ s.currency }}</span>
              <span v-if="!c.totalSpent.length">—</span>
            </el-descriptions-item>
            <el-descriptions-item :label="t('Customer since')">{{ fmtDate(c.createdAt) }}</el-descriptions-item>
            <el-descriptions-item :label="t('Last order')">{{ c.lastOrderAt ? fmtDate(c.lastOrderAt) : '—' }}</el-descriptions-item>
          </el-descriptions>
        </el-card>

        <el-card v-if="can('orders.read')" shadow="never" :header="t('Orders')" style="margin-top: 16px">
          <el-empty v-if="!orders.length" :image-size="60" :description="t('No orders')" />
          <el-table v-else :data="orders" size="small" style="cursor: pointer" @row-click="(r: any) => $router.push(`/orders/${r.id}`)">
            <el-table-column :label="t('Order')" width="120"><template #default="{ row }"><b>{{ row.name }}</b></template></el-table-column>
            <el-table-column :label="t('Store')"><template #default="{ row }">{{ row.connection?.name }}</template></el-table-column>
            <el-table-column :label="t('Placed')" width="160"><template #default="{ row }">{{ fmtDate(row.placedAt) }}</template></el-table-column>
            <el-table-column :label="t('Total')" width="130" align="right"><template #default="{ row }">{{ row.totalPrice }} {{ row.currency }}</template></el-table-column>
            <el-table-column :label="t('Fulfillment')" width="140">
              <template #default="{ row }">
                <el-tag v-if="row.cancelledAt" type="danger" size="small">{{ t('Cancelled') }}</el-tag>
                <span v-else>{{ t(`fulfillment.${row.fulfillmentStatus}`) }}</span>
              </template>
            </el-table-column>
          </el-table>
        </el-card>

        <el-card shadow="never" :header="t('Addresses')" style="margin-top: 16px">
          <el-empty v-if="!c.addresses.length" :image-size="60" :description="t('No addresses')" />
          <div v-for="(a, i) in c.addresses" :key="i" class="address">
            <el-tag v-if="i === 0" size="small" style="margin-right: 6px">{{ t('Default') }}</el-tag>{{ addressLine(a) }}
          </div>
        </el-card>
      </el-col>

      <el-col :span="8">
        <el-card shadow="never" :header="t('Tags and notes')">
          <el-form label-position="top" :disabled="!editable">
            <el-form-item :label="t('Tags')">
              <el-select v-model="tags" multiple filterable allow-create default-first-option :reserve-keyword="false" style="width: 100%" :placeholder="t('Type and press Enter')" />
            </el-form-item>
            <el-form-item :label="t('Note')">
              <el-input v-model="note" type="textarea" :rows="4" maxlength="5000" />
            </el-form-item>
            <el-button v-if="editable" type="primary" :loading="saving" @click="save">{{ t('Save') }}</el-button>
          </el-form>
          <p class="muted help">{{ t('Tags from stores are added automatically; tags you add here are kept.') }}</p>
        </el-card>
        <el-card shadow="never" :header="t('In stores')" style="margin-top: 16px">
          <div v-for="s in c.sources" :key="s.connection.id + s.externalId" class="source">
            <b>{{ s.connection.name }}</b>
            <div class="muted mono">{{ s.externalId }}</div>
          </div>
          <p v-if="!c.sources.length" class="muted">{{ t('Guest checkouts only') }}</p>
        </el-card>
      </el-col>
    </el-row>
  </div>
</template>

<style scoped>
.address {
  padding: 6px 0;
  border-bottom: 1px solid var(--el-border-color-lighter);
}
.address:last-child {
  border-bottom: none;
}
.source {
  margin-bottom: 8px;
}
.help {
  font-size: 12px;
  margin-top: 8px;
}
</style>
