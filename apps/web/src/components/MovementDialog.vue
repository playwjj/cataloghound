<script setup lang="ts">
import { computed, reactive, ref, watch } from 'vue';
import { ElMessage } from 'element-plus';
import { errorText } from '../api';
import { t } from '../i18n';

/** Records one inventory business action (one or more lines). */
const open = defineModel<boolean>({ required: true });
const props = defineProps<{ locations: Array<{ id: string; code: string; name: string }>; sku?: string; locationId?: string }>();
const emit = defineEmits<{ done: [] }>();

/** Random key; crypto.randomUUID is unavailable on plain-HTTP deployments. */
function newKey(): string {
  const b = crypto.getRandomValues(new Uint8Array(16));
  return Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');
}

const ACTIONS = ['receive', 'incoming', 'adjust', 'count', 'commit', 'release', 'ship', 'hold', 'unhold', 'discard', 'transfer'];
const HELP: Record<string, string> = {
  receive: 'Stock arrives: +available +on hand',
  incoming: 'Expected arrival (e.g. purchase order); negative cancels',
  adjust: 'Correction by a signed quantity: ±available ±on hand',
  count: 'Enter the counted on-hand quantity; available absorbs the difference',
  commit: 'Reserve for an order: -available +committed',
  release: 'Cancel a reservation: -committed +available',
  ship: 'Goods leave: -committed -on hand',
  hold: 'Put on hold (damaged, QC): -available +unavailable',
  unhold: 'Release a hold: -unavailable +available',
  discard: 'Write off held stock: -unavailable -on hand',
  transfer: 'Move sellable stock to another location',
};
const REASONS = ['received', 'purchase_order', 'returned', 'correction', 'cycle_count', 'damaged', 'shrinkage', 'order', 'order_cancelled', 'fulfillment', 'quality_hold', 'transfer', 'channel_correction', 'other'];

const form = reactive({
  action: 'receive',
  reason: '',
  fromIncoming: false,
  referenceType: '',
  referenceId: '',
  note: '',
  lines: [] as Array<{ sku: string; locationId: string; toLocationId: string; quantity: number }>,
});
const saving = ref(false);
// One key per dialog opening: a double-click or network retry is applied once.
let idempotencyKey = '';

watch(open, (v) => {
  if (!v) return;
  idempotencyKey = newKey();
  Object.assign(form, { reason: '', fromIncoming: false, referenceType: '', referenceId: '', note: '' });
  form.lines = [{ sku: props.sku || '', locationId: props.locationId || props.locations[0]?.id || '', toLocationId: '', quantity: 1 }];
});

const signed = computed(() => form.action === 'adjust' || form.action === 'incoming');

async function submit() {
  saving.value = true;
  try {
    const body = {
      action: form.action,
      reason: form.reason || undefined,
      fromIncoming: form.action === 'receive' ? form.fromIncoming : undefined,
      reference: form.referenceType && form.referenceId ? { type: form.referenceType, id: form.referenceId } : undefined,
      note: form.note || undefined,
      lines: form.lines.map((l) => ({
        sku: l.sku.trim(),
        locationId: l.locationId,
        toLocationId: form.action === 'transfer' ? l.toLocationId : undefined,
        quantity: l.quantity,
      })),
    };
    const res = await fetch('/v1/inventory/movements', {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'content-type': 'application/json', 'idempotency-key': idempotencyKey },
      body: JSON.stringify(body),
    });
    const data = await res.json();
    if (!res.ok) {
      const d = data?.error?.details;
      const lines = d?.lines?.map((l: any) => `#${l.line + 1} ${l.message}`).join('; ');
      throw new Error([data?.error?.message, lines, d?.sku].filter(Boolean).join(': '));
    }
    ElMessage.success(t('Movement recorded'));
    open.value = false;
    emit('done');
  } catch (e) {
    ElMessage.error(e instanceof Error ? e.message : errorText(e));
    // A failed attempt is stored under the key; use a fresh key for the corrected request.
    idempotencyKey = newKey();
  } finally {
    saving.value = false;
  }
}

</script>

<template>
  <el-dialog v-model="open" :title="t('Record inventory movement')" width="720px">
    <el-form label-width="110px">
      <el-form-item :label="t('Action')">
        <el-select v-model="form.action" style="width: 200px">
          <el-option v-for="a in ACTIONS" :key="a" :label="t(`action.${a}`)" :value="a" />
        </el-select>
        <span class="muted">&nbsp;{{ t(HELP[form.action]!) }}</span>
      </el-form-item>
      <el-form-item v-if="form.action === 'receive'">
        <el-checkbox v-model="form.fromIncoming">{{ t('Receive against incoming (purchase order)') }}</el-checkbox>
      </el-form-item>
      <el-form-item :label="t('Lines')">
        <div style="width: 100%">
          <div v-for="(l, i) in form.lines" :key="i" class="toolbar" style="margin-bottom: 6px">
            <el-input v-model="l.sku" placeholder="SKU" style="width: 150px" />
            <el-select v-model="l.locationId" style="width: 150px">
              <el-option v-for="loc in locations" :key="loc.id" :label="loc.name" :value="loc.id" />
            </el-select>
            <template v-if="form.action === 'transfer'">
              →
              <el-select v-model="l.toLocationId" style="width: 150px">
                <el-option v-for="loc in locations" :key="loc.id" :label="loc.name" :value="loc.id" />
              </el-select>
            </template>
            <el-input-number v-model="l.quantity" :min="signed ? undefined : form.action === 'count' ? 0 : 1" />
            <el-button v-if="form.lines.length > 1" link type="danger" @click="form.lines.splice(i, 1)">{{ t('Remove') }}</el-button>
          </div>
          <el-button size="small" @click="form.lines.push({ sku: '', locationId: form.lines[0]?.locationId ?? '', toLocationId: '', quantity: 1 })">
            + {{ t('Add line') }}
          </el-button>
          <div class="muted">{{ t('All lines succeed or none do.') }}</div>
        </div>
      </el-form-item>
      <el-form-item :label="t('Reason')">
        <el-select v-model="form.reason" clearable :placeholder="t('Default for the action')" style="width: 200px">
          <el-option v-for="r in REASONS" :key="r" :label="t(`reason.${r}`)" :value="r" />
        </el-select>
      </el-form-item>
      <el-form-item :label="t('Reference')">
        <el-input v-model="form.referenceType" :placeholder="t('Type, e.g. purchase_order')" style="width: 180px" />
        <el-input v-model="form.referenceId" :placeholder="t('Document number')" style="width: 180px; margin-left: 6px" />
      </el-form-item>
      <el-form-item :label="t('Note')"><el-input v-model="form.note" /></el-form-item>
    </el-form>
    <template #footer>
      <el-button @click="open = false">{{ t('Cancel') }}</el-button>
      <el-button type="primary" :loading="saving" @click="submit">{{ t('Record') }}</el-button>
    </template>
  </el-dialog>
</template>
