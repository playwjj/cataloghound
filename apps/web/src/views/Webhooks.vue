<script setup lang="ts">
import { onMounted, reactive, ref } from 'vue';
import { ElMessage, ElMessageBox } from 'element-plus';
import { api, errorText, type Page } from '../api';
import { fmtDate } from '../format';
import { t } from '../i18n';

const rows = ref<any[]>([]);
const topics = ref<string[]>([]);
const open = ref(false);
const saving = ref(false);
const form = reactive({ id: '', name: '', url: '', topics: [] as string[] });
const secret = ref<{ name: string; value: string } | null>(null);
const busy = ref('');

const drawer = ref<any>(null);
const dq = reactive({ status: '', page: 1, pageSize: 20 });
const deliveries = ref<Page<any>>({ data: [], page: 1, pageSize: 20, total: 0 });
const detail = ref<any>(null);

async function load() {
  rows.value = await api.get('/webhook-subscriptions');
}

function openNew() {
  Object.assign(form, { id: '', name: '', url: '', topics: ['order.created', 'order.updated'] });
  open.value = true;
}
function openEdit(w: any) {
  Object.assign(form, { id: w.id, name: w.name, url: w.url, topics: [...w.topics] });
  open.value = true;
}

async function save() {
  saving.value = true;
  try {
    const body = { name: form.name, url: form.url, topics: form.topics };
    if (form.id) await api.patch(`/webhook-subscriptions/${form.id}`, body);
    else {
      const w = await api.post('/webhook-subscriptions', body);
      secret.value = { name: w.name, value: w.secret };
    }
    open.value = false;
    load();
  } catch (e) {
    ElMessage.error(errorText(e));
  } finally {
    saving.value = false;
  }
}

async function test(w: any) {
  busy.value = w.id;
  try {
    const d = await api.post(`/webhook-subscriptions/${w.id}/test`);
    if (d.status === 'delivered') ElMessage.success(t('Ping delivered (HTTP {status}, {ms} ms)', { status: d.responseStatus, ms: d.durationMs }));
    else ElMessage.error(t('Ping failed: {error}', { error: d.error ?? '' }));
    load();
  } catch (e) {
    ElMessage.error(errorText(e));
  } finally {
    busy.value = '';
  }
}

async function setStatus(w: any, status: 'active' | 'disabled') {
  try {
    await api.patch(`/webhook-subscriptions/${w.id}`, { status });
    load();
  } catch (e) {
    ElMessage.error(errorText(e));
  }
}

async function rotate(w: any) {
  try {
    await ElMessageBox.confirm(t('The receiver must switch to the new secret; signatures with the old one stop matching right away.'), t('Rotate secret'), { type: 'warning' });
  } catch {
    return;
  }
  try {
    const r = await api.post(`/webhook-subscriptions/${w.id}/rotate-secret`);
    secret.value = { name: w.name, value: r.secret };
  } catch (e) {
    ElMessage.error(errorText(e));
  }
}

async function remove(w: any) {
  try {
    await ElMessageBox.confirm(t('Delete webhook "{name}" and its delivery history?', { name: w.name }), t('Delete'), { type: 'warning' });
  } catch {
    return;
  }
  try {
    await api.del(`/webhook-subscriptions/${w.id}`);
    load();
  } catch (e) {
    ElMessage.error(errorText(e));
  }
}

async function copySecret() {
  await navigator.clipboard.writeText(secret.value?.value ?? '');
  ElMessage.success(t('Copied'));
}

async function openDeliveries(w: any) {
  drawer.value = w;
  Object.assign(dq, { status: '', page: 1 });
  detail.value = null;
  await loadDeliveries();
}
async function loadDeliveries() {
  if (drawer.value) deliveries.value = await api.get(`/webhook-subscriptions/${drawer.value.id}/deliveries`, dq);
}
async function showDelivery(d: any) {
  detail.value = await api.get(`/webhook-deliveries/${d.id}`);
}
async function redeliver(d: any) {
  try {
    await api.post(`/webhook-deliveries/${d.id}/redeliver`);
    ElMessage.success(t('Queued again'));
    loadDeliveries();
  } catch (e) {
    ElMessage.error(errorText(e));
  }
}

const URL_EXAMPLE = 'https://erp.example.com/hooks/cataloghound';
const VERIFY_TEXT =
  'Each request carries the header X-CatalogHound-Signature: t=<unix time>,v1=<hex>. Compute HMAC-SHA256 of "<t>.<raw body>" with the secret, compare it with v1, and reject old timestamps.';
const VERIFY_CODE = [
  "const [, ts, v1] = /t=(\\d+),v1=([0-9a-f]+)/.exec(req.headers['x-cataloghound-signature']);",
  "const expected = crypto.createHmac('sha256', SECRET).update(`${ts}.${rawBody}`).digest('hex');",
  'const ok = crypto.timingSafeEqual(Buffer.from(v1), Buffer.from(expected)) && Date.now() / 1000 - ts < 300;',
].join('\n');

const deliveryTag = (s: string) => (s === 'delivered' ? 'success' : s === 'failed' ? 'danger' : 'info');

onMounted(async () => {
  topics.value = await api.get('/webhook-topics');
  load();
});
</script>

<template>
  <div>
    <div class="page-header">
      <h2>{{ t('Webhooks') }}</h2>
      <div class="toolbar"><el-button type="primary" @click="openNew">{{ t('Add webhook') }}</el-button></div>
    </div>
    <el-alert type="info" :closable="false" style="margin-bottom: 12px">
      {{ t('Webhooks notify your other systems when products are published, stock changes or orders arrive. Each request is signed; failed deliveries are retried for about a day.') }}
    </el-alert>
    <el-card shadow="never">
      <el-empty v-if="!rows.length" :description="t('No webhooks yet')" />
      <el-table v-else :data="rows">
        <el-table-column :label="t('Name')" min-width="200">
          <template #default="{ row }">
            <b>{{ row.name }}</b>
            <div class="muted mono url">{{ row.url }}</div>
          </template>
        </el-table-column>
        <el-table-column :label="t('Topics')" min-width="220">
          <template #default="{ row }">
            <el-tag v-for="tp in row.topics" :key="tp" size="small" class="topic">{{ tp }}</el-tag>
          </template>
        </el-table-column>
        <el-table-column :label="t('Status')" width="190">
          <template #default="{ row }">
            <el-tag :type="row.status === 'active' ? 'success' : 'warning'" size="small">{{ row.status === 'active' ? t('Active') : t('Disabled') }}</el-tag>
            <div v-if="row.disabledReason" class="muted small">{{ row.disabledReason }}</div>
            <div v-if="row.retrying" class="warn small">{{ t('{n} deliveries retrying', { n: row.retrying }) }}</div>
          </template>
        </el-table-column>
        <el-table-column :label="t('Last delivery')" width="170">
          <template #default="{ row }">
            <template v-if="row.lastDeliveryAt">
              <el-tag :type="row.lastDeliveryOk ? 'success' : 'danger'" size="small">{{ row.lastDeliveryOk ? t('OK') : t('Failed') }}</el-tag>
              <div class="muted small">{{ fmtDate(row.lastDeliveryAt) }}</div>
            </template>
            <span v-else class="muted">—</span>
          </template>
        </el-table-column>
        <el-table-column width="330">
          <template #default="{ row }">
            <el-button link :loading="busy === row.id" @click="test(row)">{{ t('Send ping') }}</el-button>
            <el-button link @click="openDeliveries(row)">{{ t('Deliveries') }}</el-button>
            <el-button link @click="openEdit(row)">{{ t('Edit') }}</el-button>
            <el-button v-if="row.status === 'active'" link @click="setStatus(row, 'disabled')">{{ t('Disable') }}</el-button>
            <el-button v-else link @click="setStatus(row, 'active')">{{ t('Enable') }}</el-button>
            <el-dropdown trigger="click" style="margin-left: 8px; vertical-align: middle">
              <el-button link>…</el-button>
              <template #dropdown>
                <el-dropdown-menu>
                  <el-dropdown-item @click="rotate(row)">{{ t('Rotate secret') }}</el-dropdown-item>
                  <el-dropdown-item divided @click="remove(row)">{{ t('Delete') }}</el-dropdown-item>
                </el-dropdown-menu>
              </template>
            </el-dropdown>
          </template>
        </el-table-column>
      </el-table>
    </el-card>

    <el-card shadow="never" :header="t('Verifying requests')" style="margin-top: 16px">
      <p class="muted">{{ t(VERIFY_TEXT) }}</p>
      <pre class="code">{{ VERIFY_CODE }}</pre>
    </el-card>

    <el-dialog v-model="open" :title="form.id ? t('Edit webhook') : t('Add webhook')" width="600px">
      <el-form label-width="110px">
        <el-form-item :label="t('Name')" required><el-input v-model="form.name" maxlength="120" :placeholder="t('e.g. ERP')" /></el-form-item>
        <el-form-item label="URL" required>
          <el-input v-model="form.url" :placeholder="URL_EXAMPLE" />
          <div class="muted small">{{ t('Requests are sent from this server, so internal addresses work too. Use HTTPS outside your network.') }}</div>
        </el-form-item>
        <el-form-item :label="t('Topics')" required>
          <el-checkbox-group v-model="form.topics">
            <el-checkbox v-for="tp in topics" :key="tp" :value="tp" class="topic-check">
              <span class="mono">{{ tp }}</span> <span class="muted">{{ t(`topic.${tp}`) }}</span>
            </el-checkbox>
          </el-checkbox-group>
        </el-form-item>
      </el-form>
      <template #footer>
        <el-button @click="open = false">{{ t('Cancel') }}</el-button>
        <el-button type="primary" :loading="saving" @click="save">{{ t('Save') }}</el-button>
      </template>
    </el-dialog>

    <el-dialog :model-value="!!secret" :title="t('Signing secret')" width="560px" :close-on-click-modal="false" @close="secret = null">
      <el-alert type="warning" :closable="false" :title="t('Copy it now: it is not shown again.')" style="margin-bottom: 12px" />
      <el-input :model-value="secret?.value" readonly class="mono">
        <template #append><el-button @click="copySecret">{{ t('Copy') }}</el-button></template>
      </el-input>
      <template #footer><el-button type="primary" @click="secret = null">{{ t('Done') }}</el-button></template>
    </el-dialog>

    <el-drawer :model-value="!!drawer" :title="drawer ? `${t('Deliveries')} · ${drawer.name}` : ''" size="60%" @close="drawer = null">
      <div class="toolbar" style="margin-bottom: 12px">
        <el-radio-group v-model="dq.status" size="small" @change="(dq.page = 1), loadDeliveries()">
          <el-radio-button value="">{{ t('All') }}</el-radio-button>
          <el-radio-button value="pending">{{ t('Retrying') }}</el-radio-button>
          <el-radio-button value="failed">{{ t('Failed') }}</el-radio-button>
          <el-radio-button value="delivered">{{ t('Delivered') }}</el-radio-button>
        </el-radio-group>
        <el-button size="small" @click="loadDeliveries">{{ t('Refresh') }}</el-button>
      </div>
      <el-table :data="deliveries.data" size="small" highlight-current-row @row-click="showDelivery">
        <el-table-column :label="t('Time')" width="150"><template #default="{ row }">{{ fmtDate(row.createdAt) }}</template></el-table-column>
        <el-table-column :label="t('Topic')" min-width="140"><template #default="{ row }"><span class="mono">{{ row.topic }}</span></template></el-table-column>
        <el-table-column :label="t('Status')" width="110">
          <template #default="{ row }"><el-tag :type="deliveryTag(row.status)" size="small">{{ t(`delivery.${row.status}`) }}</el-tag></template>
        </el-table-column>
        <el-table-column :label="t('Attempts')" prop="attempts" width="80" align="right" />
        <el-table-column :label="t('Result')" min-width="160">
          <template #default="{ row }">
            <span v-if="row.responseStatus">HTTP {{ row.responseStatus }}</span>
            <span v-if="row.error" class="err"> {{ row.error }}</span>
            <div v-if="row.nextAttemptAt" class="muted small">{{ t('Next try') }} {{ fmtDate(row.nextAttemptAt) }}</div>
          </template>
        </el-table-column>
        <el-table-column width="90">
          <template #default="{ row }"><el-button link size="small" @click.stop="redeliver(row)">{{ t('Resend') }}</el-button></template>
        </el-table-column>
      </el-table>
      <div class="pager">
        <el-pagination v-model:current-page="dq.page" :page-size="dq.pageSize" :total="deliveries.total" layout="total, prev, pager, next" @current-change="loadDeliveries" />
      </div>
      <template v-if="detail">
        <h4>{{ t('Payload') }}</h4>
        <pre class="code">{{ JSON.stringify(detail.payload, null, 2) }}</pre>
        <template v-if="detail.responseBody">
          <h4>{{ t('Response') }}</h4>
          <pre class="code">{{ detail.responseBody }}</pre>
        </template>
      </template>
    </el-drawer>
  </div>
</template>

<style scoped>
.url {
  font-size: 12px;
  word-break: break-all;
}
.topic {
  margin: 0 4px 2px 0;
}
.topic-check {
  display: flex;
  width: 100%;
  margin-right: 0;
}
.small {
  font-size: 12px;
}
.warn {
  color: var(--el-color-warning);
}
.err {
  color: var(--el-color-danger);
}
.code {
  background: var(--el-fill-color-light);
  padding: 10px;
  border-radius: 4px;
  font-size: 12px;
  overflow: auto;
  max-height: 360px;
  white-space: pre-wrap;
  word-break: break-word;
}
</style>
