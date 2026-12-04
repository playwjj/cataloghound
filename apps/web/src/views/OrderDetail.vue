<script setup lang="ts">
import { onMounted, ref } from 'vue';
import { useRoute } from 'vue-router';
import { api } from '../api';
import { fmtDate } from '../format';
import { t } from '../i18n';
import { can } from '../session';

const route = useRoute();
const o = ref<any>(null);
const locations = ref<any[]>([]);
const locName = (id: string | null) => (id ? (locations.value.find((l) => l.id === id)?.name ?? id) : '—');

onMounted(async () => {
  o.value = await api.get(`/orders/${route.params.id}`);
  if (can('inventory.read')) locations.value = await api.get('/locations', { includeArchived: true });
});
</script>

<template>
  <div v-if="o">
    <div class="page-header">
      <h2>
        <router-link to="/orders" class="muted">{{ t('Orders') }}</router-link> / {{ o.name }}
        <el-tag v-if="o.cancelledAt" type="danger" size="small" style="margin-left: 8px">{{ t('Cancelled') }}</el-tag>
      </h2>
    </div>
    <el-alert v-if="o.hasUnmatchedLines" type="warning" :closable="false" style="margin-bottom: 12px"
      :title="t('Some lines have a SKU that is not in the library. Their stock is not tracked; add the SKU and pull orders again.')" />
    <el-alert v-if="o.inventoryError" type="error" :closable="false" style="margin-bottom: 12px" :title="o.inventoryError" />

    <el-card shadow="never">
      <el-descriptions :column="3" border>
        <el-descriptions-item :label="t('Store')">{{ o.connection?.name }}</el-descriptions-item>
        <el-descriptions-item :label="t('Store order id')"><span class="mono">{{ o.externalId }}</span></el-descriptions-item>
        <el-descriptions-item :label="t('Placed')">{{ fmtDate(o.placedAt) }}</el-descriptions-item>
        <el-descriptions-item :label="t('Payment')">{{ t(`financial.${o.financialStatus}`) }}</el-descriptions-item>
        <el-descriptions-item :label="t('Fulfillment')">{{ t(`fulfillment.${o.fulfillmentStatus}`) }}</el-descriptions-item>
        <el-descriptions-item :label="t('Stock location')">{{ locName(o.locationId) }}</el-descriptions-item>
        <el-descriptions-item :label="t('Customer')">{{ o.customerName ?? '—' }}</el-descriptions-item>
        <el-descriptions-item :label="t('Email')">{{ o.email ?? '—' }}</el-descriptions-item>
        <el-descriptions-item :label="t('Updated in store')">{{ fmtDate(o.channelUpdatedAt) }}</el-descriptions-item>
        <el-descriptions-item v-if="o.shippingAddress" :label="t('Ship to')" :span="3">
          {{ [o.shippingAddress.name, o.shippingAddress.address1, o.shippingAddress.address2, o.shippingAddress.city, o.shippingAddress.province, o.shippingAddress.zip, o.shippingAddress.countryCode].filter(Boolean).join(', ') }}
        </el-descriptions-item>
      </el-descriptions>
    </el-card>

    <el-card shadow="never" :header="t('Lines')" style="margin-top: 16px">
      <el-table :data="o.lineItems">
        <el-table-column label="SKU" width="160">
          <template #default="{ row }">
            <span class="mono">{{ row.sku ?? '—' }}</span>
            <el-tag v-if="!row.variantId" type="warning" size="small" style="margin-left: 4px">{{ t('Unknown') }}</el-tag>
          </template>
        </el-table-column>
        <el-table-column :label="t('Item')" prop="title" min-width="180" />
        <el-table-column :label="t('Ordered')" prop="quantity" width="90" align="right" />
        <el-table-column :label="t('Current')" prop="currentQuantity" width="90" align="right" />
        <el-table-column :label="t('Fulfilled')" prop="fulfilledQuantity" width="90" align="right" />
        <el-table-column :label="t('Reserved')" prop="committedQuantity" width="90" align="right" />
        <el-table-column :label="t('Shipped')" prop="shippedQuantity" width="90" align="right" />
        <el-table-column :label="t('Price')" width="110" align="right"><template #default="{ row }">{{ row.price }}</template></el-table-column>
      </el-table>
      <div class="totals">
        <div>{{ t('Subtotal') }} <b>{{ o.subtotalPrice }}</b></div>
        <div v-if="Number(o.totalDiscounts)">{{ t('Discounts') }} <b>-{{ o.totalDiscounts }}</b></div>
        <div>{{ t('Tax') }} <b>{{ o.totalTax }}</b></div>
        <div>{{ t('Total') }} <b>{{ o.totalPrice }} {{ o.currency }}</b></div>
      </div>
    </el-card>

    <el-card shadow="never" :header="t('Stock movements')" style="margin-top: 16px">
      <el-empty v-if="!o.movements?.length" :description="t('No stock was booked for this order')" :image-size="60" />
      <el-table v-else :data="o.movements" size="small">
        <el-table-column :label="t('Time')" width="160"><template #default="{ row }">{{ fmtDate(row.createdAt) }}</template></el-table-column>
        <el-table-column :label="t('Action')" width="120"><template #default="{ row }">{{ t(`action.${row.action}`) }}</template></el-table-column>
        <el-table-column :label="t('Note')" prop="note" />
      </el-table>
    </el-card>
  </div>
</template>

<style scoped>
.totals {
  display: flex;
  justify-content: flex-end;
  gap: 24px;
  margin-top: 12px;
}
</style>
