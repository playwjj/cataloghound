<script setup lang="ts">
import { computed, onMounted, reactive, ref } from 'vue';
import { useRouter } from 'vue-router';
import { ElMessage, ElMessageBox } from 'element-plus';
import { api, errorText, type Page } from '../api';
import { undoToast } from '../undo';
import { showError } from '../errors';
import { fmtDate } from '../format';
import { t } from '../i18n';
import { RULE_TYPES, decide, ruleTypeLabel } from '../review';

const router = useRouter();
const tab = ref<'queue' | 'rules'>('queue');

// ------------------------------------------------------------------ queue
const q = reactive({ status: 'held', type: '', page: 1, pageSize: 30 });
const page = ref<Page<any>>({ data: [], page: 1, pageSize: 30, total: 0 });
const summary = ref<{ held: number; byType: Record<string, number> }>({ held: 0, byType: {} });
const selected = ref<any[]>([]);

async function load() {
  [page.value, summary.value] = await Promise.all([api.get('/order-review/queue', q), api.get('/order-review/summary')]);
  selected.value = [];
}
function filter(type: string) {
  q.type = type;
  q.page = 1;
  load();
}
async function act(decision: 'approve' | 'reject', rows = selected.value) {
  if (await decide(rows.map((r) => r.id), decision)) load();
}

// ------------------------------------------------------------------ rules
const rules = ref<any[]>([]);
const connections = ref<any[]>([]);
const editOpen = ref(false);
const edit = reactive<{ id: string | null; type: string; name: string; enabled: boolean; params: any }>({ id: null, type: 'amount_over', name: '', enabled: true, params: {} });
const wordsText = ref('');
const tagsText = ref('');

const DEFAULTS: Record<string, () => any> = {
  amount_over: () => ({ amount: '500', currency: 'USD' }),
  risk_words: () => ({ words: [], fields: ['name', 'address', 'note'] }),
  incomplete_address: () => ({ require: ['name', 'address1', 'city', 'country'], allowNoAddress: false }),
  duplicate_order: () => ({ withinHours: 24 }),
  stock_problem: () => ({ unmatchedLines: true, stockErrors: true, oversold: true }),
  always_review: () => ({ connectionIds: [], customerIds: [], customerTags: [] }),
};

async function loadRules() {
  rules.value = await api.get('/order-review/rules');
}

function openRule(r?: any) {
  if (r) Object.assign(edit, { id: r.id, type: r.type, name: r.name, enabled: r.enabled, params: structuredClone(r.params) });
  else Object.assign(edit, { id: null, type: 'amount_over', name: '', enabled: true, params: DEFAULTS.amount_over!() });
  wordsText.value = (edit.params.words ?? []).join('\n');
  tagsText.value = (edit.params.customerTags ?? []).join(', ');
  editOpen.value = true;
}
function onTypeChange() {
  edit.params = DEFAULTS[edit.type]!();
  wordsText.value = '';
  tagsText.value = '';
}

const lines = (s: string, sep: RegExp) => s.split(sep).map((x) => x.trim()).filter(Boolean);
async function saveRule() {
  const params = { ...edit.params };
  if (edit.type === 'risk_words') params.words = lines(wordsText.value, /\n/);
  if (edit.type === 'always_review') params.customerTags = lines(tagsText.value, /,/);
  try {
    if (edit.id) await api.patch(`/order-review/rules/${edit.id}`, { name: edit.name, enabled: edit.enabled, params });
    else await api.post('/order-review/rules', { type: edit.type, name: edit.name || ruleTypeLabel(edit.type), enabled: edit.enabled, params });
    editOpen.value = false;
    loadRules();
  } catch (e) {
    showError(e);
  }
}
async function toggle(r: any) {
  try {
    await api.patch(`/order-review/rules/${r.id}`, { enabled: r.enabled });
  } catch (e) {
    showError(e);
    loadRules();
  }
}
async function removeRule(r: any) {
  try {
    await api.del(`/order-review/rules/${r.id}`);
    loadRules();
    undoToast(t('Rule "{name}" deleted', { name: r.name }), () => api.post('/order-review/rules', { type: r.type, name: r.name, enabled: r.enabled, params: r.params }), loadRules);
  } catch (e) {
    showError(e);
  }
}

function describe(r: any): string {
  const p = r.params;
  switch (r.type) {
    case 'amount_over':
      return t('Total above {amount} {currency}', { amount: p.amount, currency: p.currency });
    case 'risk_words':
      return t('{words} in {fields}', { words: p.words.join(', '), fields: p.fields.map((f: string) => t(`wordField.${f}`)).join(', ') });
    case 'incomplete_address':
      return t('Requires {fields}', { fields: p.require.map((f: string) => t(`addrField.${f}`)).join(', ') });
    case 'duplicate_order':
      return t('Same buyer, same items within {h} h', { h: p.withinHours });
    case 'stock_problem':
      return [p.unmatchedLines && t('unknown SKU'), p.stockErrors && t('stock not booked'), p.oversold && t('oversold')].filter(Boolean).join(', ');
    case 'always_review':
      return [
        p.connectionIds.length && t('{n} stores', { n: p.connectionIds.length }),
        p.customerIds.length && t('{n} customers', { n: p.customerIds.length }),
        p.customerTags.length && t('tags: {tags}', { tags: p.customerTags.join(', ') }),
      ]
        .filter(Boolean)
        .join(', ');
  }
  return '';
}
const typeOptions = computed(() => RULE_TYPES.map((x) => ({ value: x, label: ruleTypeLabel(x) })));

onMounted(async () => {
  load();
  loadRules();
  connections.value = await api.getAll('/channels/connections').catch(() => []);
});
</script>

<template>
  <div>
    <div class="page-header">
      <h2>{{ t('Order review') }}</h2>
      <div class="toolbar">
        <el-radio-group v-model="tab">
          <el-radio-button value="queue">{{ t('Held orders') }} ({{ summary.held }})</el-radio-button>
          <el-radio-button value="rules">{{ t('Rules') }}</el-radio-button>
        </el-radio-group>
      </div>
    </div>

    <el-card v-if="tab === 'queue'" shadow="never">
      <p class="muted">
        {{ t('Orders that hit a review rule wait here before they can ship. Their stock stays reserved. Approving releases them to shipping; rejecting records why - cancel those orders in the store.') }}
      </p>
      <div class="filters">
        <el-radio-group v-model="q.status" size="small" @change="filter('')">
          <el-radio-button value="held">{{ t('review.held') }}</el-radio-button>
          <el-radio-button value="rejected">{{ t('review.rejected') }}</el-radio-button>
        </el-radio-group>
        <template v-if="q.status === 'held'">
          <el-check-tag :checked="!q.type" @change="filter('')">{{ t('All reasons') }} {{ summary.held }}</el-check-tag>
          <el-check-tag v-for="(n, type) in summary.byType" :key="type" :checked="q.type === type" @change="filter(String(type))">
            {{ ruleTypeLabel(String(type)) }} {{ n }}
          </el-check-tag>
        </template>
        <span class="spacer" />
        <el-button size="small" type="primary" :disabled="!selected.length" @click="act('approve')">{{ t('Approve {n}', { n: selected.length }) }}</el-button>
        <el-button v-if="q.status === 'held'" size="small" type="danger" plain :disabled="!selected.length" @click="act('reject')">
          {{ t('Reject {n}', { n: selected.length }) }}
        </el-button>
      </div>
      <el-table :data="page.data" @selection-change="(rows: any[]) => (selected = rows)">
        <template #empty>
          <el-empty :description="t('Nothing to review. Orders that match a review rule wait here before stock is booked.')" :image-size="70"></el-empty>
        </template>
        <el-table-column type="selection" width="40" />
        <el-table-column :label="t('Order')" width="130">
          <template #default="{ row }"><el-link type="primary" @click="router.push(`/orders/${row.id}`)">{{ row.name }}</el-link></template>
        </el-table-column>
        <el-table-column :label="t('Store')" width="140"><template #default="{ row }">{{ row.connection.name }}</template></el-table-column>
        <el-table-column :label="t('Placed')" width="150"><template #default="{ row }">{{ fmtDate(row.placedAt) }}</template></el-table-column>
        <el-table-column :label="t('Customer')" min-width="150">
          <template #default="{ row }">{{ row.customerName }}<div class="muted">{{ row.email }}</div></template>
        </el-table-column>
        <el-table-column :label="t('Total')" width="120" align="right"><template #default="{ row }">{{ row.totalPrice }} {{ row.currency }}</template></el-table-column>
        <el-table-column :label="t('Why')" min-width="260">
          <template #default="{ row }">
            <div v-for="r in row.reviewReasons" :key="r.ruleId + r.message" class="reason">{{ r.message }}</div>
            <div v-if="row.reviewStatus === 'rejected'" class="muted">{{ row.reviewedBy }} · {{ fmtDate(row.reviewedAt) }}</div>
            <el-tag v-if="row.cancelledAt" size="small" type="info">{{ t('Cancelled') }}</el-tag>
          </template>
        </el-table-column>
        <el-table-column width="170" fixed="right">
          <template #default="{ row }">
            <el-button size="small" link type="primary" @click="act('approve', [row])">{{ t('Approve') }}</el-button>
            <el-button v-if="row.reviewStatus === 'held'" size="small" link type="danger" @click="act('reject', [row])">{{ t('Reject') }}</el-button>
          </template>
        </el-table-column>
      </el-table>
      <div class="pager">
        <el-pagination v-model:current-page="q.page" :page-size="q.pageSize" :total="page.total" layout="total, prev, pager, next" @current-change="load" />
      </div>
    </el-card>

    <el-card v-else shadow="never">
      <p class="muted">
        {{ t('Each new order is checked against the enabled rules when it is first pulled. An order that hits any rule is held; otherwise it is approved automatically. With no rules, nothing is held.') }}
      </p>
      <el-button type="primary" size="small" style="margin-bottom: 12px" @click="openRule()">{{ t('New rule') }}</el-button>
      <el-table :data="rules">
        <el-table-column :label="t('Enabled')" width="90">
          <template #default="{ row }"><el-switch v-model="row.enabled" @change="toggle(row)" /></template>
        </el-table-column>
        <el-table-column :label="t('Name')" min-width="160" prop="name" />
        <el-table-column :label="t('Type')" width="160"><template #default="{ row }">{{ ruleTypeLabel(row.type) }}</template></el-table-column>
        <el-table-column :label="t('Holds when')" min-width="260"><template #default="{ row }">{{ describe(row) }}</template></el-table-column>
        <el-table-column width="140">
          <template #default="{ row }">
            <el-button link size="small" @click="openRule(row)">{{ t('Edit') }}</el-button>
            <el-button link size="small" type="danger" @click="removeRule(row)">{{ t('Delete') }}</el-button>
          </template>
        </el-table-column>
      </el-table>
    </el-card>

    <el-dialog v-model="editOpen" :title="edit.id ? t('Edit rule') : t('New rule')" width="560px">
      <el-form label-width="140px">
        <el-form-item :label="t('Type')">
          <el-select v-model="edit.type" :disabled="!!edit.id" style="width: 260px" @change="onTypeChange">
            <el-option v-for="o in typeOptions" :key="o.value" :value="o.value" :label="o.label" />
          </el-select>
        </el-form-item>
        <el-form-item :label="t('Name')"><el-input v-model="edit.name" :placeholder="ruleTypeLabel(edit.type)" /></el-form-item>
        <template v-if="edit.type === 'amount_over'">
          <el-form-item :label="t('Hold above')">
            <el-input v-model="edit.params.amount" style="width: 140px" />
            <el-input v-model="edit.params.currency" maxlength="3" style="width: 80px; margin-left: 8px" />
          </el-form-item>
          <p class="muted help">{{ t('Only orders in this currency are compared.') }}</p>
        </template>
        <template v-if="edit.type === 'risk_words'">
          <el-form-item :label="t('Words')">
            <el-input v-model="wordsText" type="textarea" :rows="4" :placeholder="t('One per line; matched case-insensitively')" />
          </el-form-item>
          <el-form-item :label="t('Look in')">
            <el-checkbox-group v-model="edit.params.fields">
              <el-checkbox v-for="f in ['name', 'address', 'note', 'email']" :key="f" :value="f">{{ t(`wordField.${f}`) }}</el-checkbox>
            </el-checkbox-group>
          </el-form-item>
        </template>
        <template v-if="edit.type === 'incomplete_address'">
          <el-form-item :label="t('Required')">
            <el-checkbox-group v-model="edit.params.require">
              <el-checkbox v-for="f in ['name', 'address1', 'city', 'zip', 'country', 'phone']" :key="f" :value="f">{{ t(`addrField.${f}`) }}</el-checkbox>
            </el-checkbox-group>
          </el-form-item>
          <el-form-item :label="t('No address')">
            <el-checkbox v-model="edit.params.allowNoAddress">{{ t('Allow orders without a shipping address (e.g. digital goods)') }}</el-checkbox>
          </el-form-item>
        </template>
        <el-form-item v-if="edit.type === 'duplicate_order'" :label="t('Within hours')">
          <el-input-number v-model="edit.params.withinHours" :min="1" :max="720" />
        </el-form-item>
        <template v-if="edit.type === 'stock_problem'">
          <el-form-item :label="t('Hold when')">
            <el-checkbox v-model="edit.params.unmatchedLines">{{ t('a SKU is unknown to the library') }}</el-checkbox>
            <el-checkbox v-model="edit.params.stockErrors">{{ t('stock could not be booked') }}</el-checkbox>
            <el-checkbox v-model="edit.params.oversold">{{ t('stock went below zero') }}</el-checkbox>
          </el-form-item>
        </template>
        <template v-if="edit.type === 'always_review'">
          <el-form-item :label="t('Stores')">
            <el-select v-model="edit.params.connectionIds" multiple style="width: 100%">
              <el-option v-for="c in connections" :key="c.id" :value="c.id" :label="c.name" />
            </el-select>
          </el-form-item>
          <el-form-item :label="t('Customer tags')"><el-input v-model="tagsText" :placeholder="t('Comma separated, e.g. VIP, wholesale')" /></el-form-item>
        </template>
        <el-form-item :label="t('Enabled')"><el-switch v-model="edit.enabled" /></el-form-item>
      </el-form>
      <template #footer>
        <el-button @click="editOpen = false">{{ t('Cancel') }}</el-button>
        <el-button type="primary" @click="saveRule">{{ t('Save') }}</el-button>
      </template>
    </el-dialog>
  </div>
</template>

<style scoped>
.filters {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  align-items: center;
  margin-bottom: 12px;
}
.spacer {
  flex: 1;
}
.reason {
  font-size: 12px;
  color: var(--el-color-warning-dark-2);
}
.help {
  font-size: 12px;
  margin: -8px 0 12px 140px;
}
</style>
