<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, reactive, ref } from 'vue';
import { useRoute } from 'vue-router';
import { ElMessage } from 'element-plus';
import { api, errorText } from '../api';
import { showError } from '../errors';
import { fmtDate } from '../format';
import { t } from '../i18n';
import { can } from '../session';
import { decide, reviewLabel, reviewTag } from '../review';

const route = useRoute();
const o = ref<any>(null);
const locations = ref<any[]>([]);
const locName = (id: string | null) => (id ? (locations.value.find((l) => l.id === id)?.name ?? id) : '—');

// ----- fulfillment (status write-back)
const fulfillOpen = ref(false);
const sending = ref(false);
const form = reactive({
  qty: {} as Record<string, number>,
  trackingCompany: '',
  trackingNumber: '',
  trackingUrl: '',
  notifyCustomer: true,
});
/** Shipments sent from here whose quantities the order lines do not show yet. */
const isInFlight = (s: string) => s === 'pending' || s === 'sent';
/** Units already on their way to the store (pending shipments created here). */
const inFlight = computed(() => {
  const m: Record<string, number> = {};
  for (const f of o.value?.fulfillments ?? []) {
    if (f.origin !== 'library' || !isInFlight(f.status)) continue;
    for (const l of f.lineItems) m[l.lineItemId] = (m[l.lineItemId] ?? 0) + l.quantity;
  }
  return m;
});
const remaining = (l: any) => Math.max(0, l.currentQuantity - l.fulfilledQuantity - (inFlight.value[l.id] ?? 0));
const openLines = computed(() => (o.value?.lineItems ?? []).filter((l: any) => remaining(l) > 0));
const isWoo = computed(() => o.value?.connection?.platform === 'woocommerce');

function openFulfill() {
  form.qty = Object.fromEntries(openLines.value.map((l: any) => [l.id, remaining(l)]));
  Object.assign(form, { trackingCompany: '', trackingNumber: '', trackingUrl: '', notifyCustomer: true });
  fulfillOpen.value = true;
}

async function sendFulfillment() {
  const lines = Object.entries(form.qty)
    .filter(([, q]) => q > 0)
    .map(([lineItemId, quantity]) => ({ lineItemId, quantity }));
  if (!lines.length) return ElMessage.warning(t('Choose at least one item'));
  sending.value = true;
  try {
    await api.post(`/orders/${o.value.id}/fulfillments`, {
      lines,
      trackingCompany: form.trackingCompany || undefined,
      trackingNumber: form.trackingNumber || undefined,
      trackingUrl: form.trackingUrl || undefined,
      notifyCustomer: form.notifyCustomer,
    });
    fulfillOpen.value = false;
    ElMessage.success(t('Sent to the store; stock is updated when the store confirms.'));
    await load();
  } catch (e) {
    showError(e);
  } finally {
    sending.value = false;
  }
}

async function retryShipment(f: any) {
  try {
    await api.post(`/orders/${o.value.id}/fulfillments/${f.id}/retry`);
    ElMessage.success(t('Sending the shipment to the store again.'));
  } catch (e) {
    showError(e);
  }
  await load();
}

const statusTag = (s: string) => (s === 'success' ? 'success' : isInFlight(s) ? 'info' : s === 'cancelled' ? 'warning' : 'danger');

async function review(decision: 'approve' | 'reject') {
  if (await decide([o.value.id], decision)) await load();
}

let timer: ReturnType<typeof setTimeout> | null = null;
async function load() {
  o.value = await api.get(`/orders/${route.params.id}`);
  // Follow shipments that are still being sent.
  if (timer) clearTimeout(timer);
  if (o.value.fulfillments.some((f: any) => isInFlight(f.status))) timer = setTimeout(load, 2000);
}
onBeforeUnmount(() => timer && clearTimeout(timer));

onMounted(async () => {
  await load();
  if (can('inventory.read')) locations.value = await api.getAll('/locations', { includeArchived: true });
});
</script>

<template>
  <div v-if="o">
    <div class="page-header">
      <h2>
        <router-link to="/orders" class="muted">{{ t('Orders') }}</router-link> / {{ o.name }}
        <el-tag v-if="o.cancelledAt" type="danger" size="small" style="margin-left: 8px">{{ t('Cancelled') }}</el-tag>
      </h2>
      <div class="toolbar">
        <el-button v-if="o.canFulfill && openLines.length" type="primary" @click="openFulfill">{{ t('Fulfill items') }}</el-button>
      </div>
    </div>
    <el-alert
      v-if="o.reviewStatus === 'held' || o.reviewStatus === 'rejected'"
      :type="o.reviewStatus === 'held' ? 'warning' : 'error'"
      :closable="false"
      style="margin-bottom: 12px"
    >
      <template #title>
        {{ o.reviewStatus === 'held' ? t('Held for review: this order cannot ship until it is approved.') : t('Rejected in review: cancel this order in the store, or approve it to ship after all.') }}
      </template>
      <div v-for="r in o.reviewReasons" :key="r.ruleId + r.message">{{ r.message }}</div>
      <div v-if="can('orders.review')" style="margin-top: 8px">
        <el-button size="small" type="primary" @click="review('approve')">{{ t('Approve') }}</el-button>
        <el-button v-if="o.reviewStatus === 'held'" size="small" type="danger" plain @click="review('reject')">{{ t('Reject') }}</el-button>
      </div>
    </el-alert>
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
        <el-descriptions-item :label="t('Review')">
          <el-tag :type="reviewTag(o.reviewStatus)" size="small">{{ reviewLabel(o.reviewStatus) }}</el-tag>
          <span v-if="o.reviewedBy && o.reviewedBy !== 'review'" class="muted"> {{ o.reviewedBy }}</span>
        </el-descriptions-item>
        <el-descriptions-item :label="t('Customer')">
          <router-link v-if="o.customer && can('customers.read')" :to="`/customers/${o.customer.id}`">{{ o.customer.displayName }}</router-link>
          <template v-else>{{ o.customerName ?? '—' }}</template>
        </el-descriptions-item>
        <el-descriptions-item :label="t('Email')">{{ o.email ?? '—' }}<template v-if="o.phone"> · {{ o.phone }}</template></el-descriptions-item>
        <el-descriptions-item :label="t('Updated in store')">{{ fmtDate(o.channelUpdatedAt) }}</el-descriptions-item>
        <el-descriptions-item v-if="o.note" :label="t('Buyer note')" :span="3">{{ o.note }}</el-descriptions-item>
        <el-descriptions-item v-if="o.shippingAddress" :label="t('Ship to')" :span="3">
          {{ [o.shippingAddress.name, o.shippingAddress.address1, o.shippingAddress.address2, o.shippingAddress.city, o.shippingAddress.province, o.shippingAddress.zip, o.shippingAddress.countryCodeV2 ?? o.shippingAddress.countryCode].filter(Boolean).join(', ') }}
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
        <el-table-column :label="t('Warehouse')" width="120">
          <template #default="{ row }">{{ locName(row.locationId ?? o.locationId) }}</template>
        </el-table-column>
      </el-table>
      <div class="totals">
        <div>{{ t('Subtotal') }} <b>{{ o.subtotalPrice }}</b></div>
        <div v-if="Number(o.totalDiscounts)">{{ t('Discounts') }} <b>-{{ o.totalDiscounts }}</b></div>
        <div>{{ t('Tax') }} <b>{{ o.totalTax }}</b></div>
        <div>{{ t('Total') }} <b>{{ o.totalPrice }} {{ o.currency }}</b></div>
      </div>
    </el-card>

    <el-card v-if="o.gifts?.length" shadow="never" :header="t('Gifts')" style="margin-top: 16px">
      <el-table :data="o.gifts" size="small">
        <el-table-column label="SKU" width="160"><template #default="{ row }"><span class="mono">{{ row.sku }}</span></template></el-table-column>
        <el-table-column :label="t('Item')" prop="title" min-width="180" />
        <el-table-column :label="t('Quantity')" prop="quantity" width="90" />
        <el-table-column :label="t('Warehouse')" width="120"><template #default="{ row }">{{ locName(row.locationId) }}</template></el-table-column>
        <el-table-column :label="t('Reserved')" prop="committedQuantity" width="100" />
        <el-table-column :label="t('Shipped')" prop="shippedQuantity" width="100" />
      </el-table>
      <p class="muted">{{ t('Gifts are added by gift rules and ship with the order; the order in the store is not changed.') }}</p>
    </el-card>

    <el-card shadow="never" :header="t('Shipments')" style="margin-top: 16px">
      <el-empty v-if="!o.fulfillments.length" :description="t('No shipments yet')" :image-size="60" />
      <el-table v-else :data="o.fulfillments" size="small">
        <el-table-column :label="t('Created')" width="160"><template #default="{ row }">{{ fmtDate(row.createdAt) }}</template></el-table-column>
        <el-table-column :label="t('Status')" width="120">
          <template #default="{ row }"><el-tag :type="statusTag(row.status)" size="small">{{ t(`shipment.${row.status}`) }}</el-tag></template>
        </el-table-column>
        <el-table-column :label="t('Tracking')" min-width="200">
          <template #default="{ row }">
            {{ [row.trackingCompany, row.trackingNumber].filter(Boolean).join(' · ') || '—' }}
            <a v-if="row.trackingUrl" :href="row.trackingUrl" target="_blank" rel="noopener noreferrer" style="margin-left: 6px">{{ t('Track') }}</a>
          </template>
        </el-table-column>
        <el-table-column :label="t('Source')" width="200">
          <template #default="{ row }">
            {{ row.origin === 'library' ? t('Sent from CatalogHound') : t('Recorded in the store') }}
            <div v-if="row.createdBy" class="muted">{{ row.createdBy }}</div>
          </template>
        </el-table-column>
        <el-table-column :label="t('Note')" min-width="180">
          <template #default="{ row }">
            <span v-if="row.error" class="error">{{ row.error }}</span>
            <el-button
              v-if="row.status === 'failed' && row.origin === 'library' && can('orders.fulfill')"
              link
              type="primary"
              size="small"
              style="margin-left: 6px"
              @click="retryShipment(row)"
              >{{ t('Retry') }}</el-button
            >
          </template>
        </el-table-column>
      </el-table>
    </el-card>

    <el-card v-if="o.timeline?.length" shadow="never" :header="t('Timeline')" style="margin-top: 16px">
      <el-timeline>
        <el-timeline-item v-for="e in o.timeline" :key="e.id" :timestamp="fmtDate(e.createdAt)" :type="e.kind === 'review.held' || e.kind === 'stock.unbooked' ? 'warning' : e.kind === 'review.rejected' ? 'danger' : 'success'">
          {{ e.message }}<span v-if="e.actor && e.actor !== 'review'" class="muted"> · {{ e.actor }}</span>
        </el-timeline-item>
      </el-timeline>
    </el-card>

    <el-card shadow="never" :header="t('Stock movements')" style="margin-top: 16px">
      <el-empty v-if="!o.movements?.length" :description="t('No stock was booked for this order')" :image-size="60" />
      <el-table v-else :data="o.movements" size="small">
        <el-table-column :label="t('Time')" width="160"><template #default="{ row }">{{ fmtDate(row.createdAt) }}</template></el-table-column>
        <el-table-column :label="t('Action')" width="120"><template #default="{ row }">{{ t(`action.${row.action}`) }}</template></el-table-column>
        <el-table-column :label="t('Note')" prop="note" />
      </el-table>
    </el-card>
    <el-dialog v-model="fulfillOpen" :title="t('Fulfill items')" width="640px">
      <el-alert v-if="isWoo" type="info" :closable="false" style="margin-bottom: 12px"
        :title="t('WooCommerce completes whole orders only: all remaining items are shipped together, tracking is added as an order note.')" />
      <el-table :data="openLines" size="small">
        <el-table-column label="SKU" width="150"><template #default="{ row }"><span class="mono">{{ row.sku ?? '—' }}</span></template></el-table-column>
        <el-table-column :label="t('Item')" prop="title" min-width="160" />
        <el-table-column :label="t('Quantity')" width="170">
          <template #default="{ row }">
            <el-input-number v-model="form.qty[row.id]" :min="0" :max="remaining(row)" :disabled="isWoo" size="small" style="width: 100px" />
            <span class="muted"> / {{ remaining(row) }}</span>
          </template>
        </el-table-column>
      </el-table>
      <el-form label-width="150px" style="margin-top: 16px">
        <el-form-item :label="t('Carrier')"><el-input v-model="form.trackingCompany" maxlength="128" placeholder="UPS, DHL, SF Express…" /></el-form-item>
        <el-form-item :label="t('Tracking number')"><el-input v-model="form.trackingNumber" maxlength="128" /></el-form-item>
        <el-form-item :label="t('Tracking URL')"><el-input v-model="form.trackingUrl" maxlength="1024" placeholder="https://" /></el-form-item>
        <el-form-item :label="t('Notify customer')"><el-switch v-model="form.notifyCustomer" /></el-form-item>
      </el-form>
      <p class="muted">{{ t('The shipment is sent to the store. Library stock is shipped once the store confirms it.') }}</p>
      <template #footer>
        <el-button @click="fulfillOpen = false">{{ t('Cancel') }}</el-button>
        <el-button type="primary" :loading="sending" @click="sendFulfillment">{{ t('Fulfill') }}</el-button>
      </template>
    </el-dialog>
  </div>
</template>

<style scoped>
.error {
  color: var(--el-color-danger);
  font-size: 12px;
}
.totals {
  display: flex;
  justify-content: flex-end;
  gap: 24px;
  margin-top: 12px;
}
</style>
