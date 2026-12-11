<script setup lang="ts">
import { computed, onMounted, reactive, ref } from 'vue';
import { useRoute } from 'vue-router';
import { ElMessage, ElMessageBox } from 'element-plus';
import { api, errorText } from '../api';
import { showError } from '../errors';
import { display, fmtDate } from '../format';
import { t } from '../i18n';
import { jobTypeLabel, statusTag } from '../jobs';
import { can } from '../session';
import JobDrawer from '../components/JobDrawer.vue';
import ReadinessRules from '../components/ReadinessRules.vue';
import { waitForJob } from '../collections';

const route = useRoute();
const id = route.params.id as string;
const manage = can('channels.manage');
const operate = can('sync.operate');

const conn = ref<any>(null);
const locations = ref<any[]>([]);
const remoteLocations = ref<Array<{ id: string; name: string }>>([]);
const remoteError = ref('');
const jobs = ref<any[]>([]);
const openConflicts = ref(0);
const openJob = ref<string | null>(null);
const saving = ref(false);
const busy = ref('');

const form = reactive({
  autoPushProducts: false,
  autoPushInventory: false,
  pullOrders: false,
  orderPullMinutes: 5,
  currency: '' as string,
  productStatus: 'active' as 'active' | 'draft',
  locationMap: {} as Record<string, string>,
  orderLocationId: '' as string,
  pushImages: true,
});

const has = (cap: string) => !!conn.value?.capabilities?.includes(cap);
const active = computed(() => conn.value && conn.value.status === 'active' && !conn.value.archivedAt);

async function load() {
  conn.value = await api.get(`/channels/connections/${id}`);
  const s = conn.value.syncSettings;
  Object.assign(form, {
    ...s,
    currency: s.currency ?? '',
    orderLocationId: s.orderLocationId ?? '',
    locationMap: { ...s.locationMap },
  });
  loadJobs();
  if (operate || manage) {
    openConflicts.value = (await api.get('/sync/conflicts', { status: 'open', connectionId: id, pageSize: 1 })).total;
  }
}

async function loadJobs() {
  jobs.value = (await api.get('/jobs', { type: 'sync.', connectionId: id, pageSize: 10 })).data ?? [];
}

async function loadRemoteLocations() {
  remoteError.value = '';
  try {
    remoteLocations.value = await api.get(`/channels/connections/${id}/remote-locations`);
  } catch (e) {
    remoteError.value = errorText(e);
  }
}

async function saveSettings() {
  saving.value = true;
  try {
    const locationMap = Object.fromEntries(Object.entries(form.locationMap).filter(([, v]) => v));
    await api.put(`/channels/connections/${id}/sync-settings`, {
      ...form,
      locationMap,
      currency: form.currency.trim().toUpperCase() || null,
      orderLocationId: form.orderLocationId || null,
    });
    ElMessage.success(t('Saved'));
    await load();
  } catch (e) {
    showError(e);
  } finally {
    saving.value = false;
  }
}

async function forcePush() {
  try {
    await ElMessageBox.confirm(
      t('Every published product is written to the store again, including ones the store already has unchanged. Use this after changing things in the store by hand. It takes longer and counts against the store’s API limits.'),
      t('Send everything again'),
      { type: 'warning', confirmButtonText: t('Send again') },
    );
  } catch {
    return;
  }
  run('products', { all: true, force: true });
}

async function run(kind: 'products' | 'inventory' | 'orders' | 'link' | 'translations', body: Record<string, unknown> = {}) {
  if (kind === 'link') {
    let importUnmatched = false;
    try {
      await ElMessageBox.confirm(
        t('Match the products already in this store to library products by SKU. Also import store products that have no match as library drafts?'),
        t('Link existing products'),
        { confirmButtonText: t('Link and import'), cancelButtonText: t('Link only'), distinguishCancelAndClose: true, type: 'info' },
      );
      importUnmatched = true;
    } catch (action) {
      if (action !== 'cancel') return;
    }
    body = { importUnmatched };
  }
  busy.value = kind;
  try {
    const job = await api.post(`/channels/connections/${id}/sync/${kind}`, body);
    openJob.value = job.id;
    loadJobs();
  } catch (e) {
    showError(e);
  } finally {
    busy.value = '';
  }
}

async function registerWebhooks() {
  busy.value = 'webhooks';
  try {
    const r = await api.post(`/channels/connections/${id}/webhooks`);
    ElMessage.success(t('Webhooks registered: {url}', { url: r.url }));
  } catch (e) {
    showError(e);
  } finally {
    busy.value = '';
  }
}

// ------------------------------------------------------------ collections

const collectionsWrite = can('collections.write');
const remoteCollections = ref<any[] | null>(null);
const libraryCollections = ref<any[]>([]);
const selected = ref<any[]>([]);
const claimTo = reactive<Record<string, string>>({});

async function discoverCollections() {
  busy.value = 'discover';
  try {
    const job = await api.post(`/channels/connections/${id}/collections/discover`);
    const done = await waitForJob(job.id);
    if (done.status !== 'succeeded') throw new Error(done.error ?? t('The job failed'));
    remoteCollections.value = done.result.collections;
    libraryCollections.value = await api.getAll('/collections');
    loadJobs();
  } catch (e) {
    showError(e);
  } finally {
    busy.value = '';
  }
}

async function adoptSelected() {
  busy.value = 'adopt';
  try {
    const items = selected.value.map((r) => ({ externalId: r.externalId, collectionId: claimTo[r.externalId] || null }));
    const job = await api.post(`/channels/connections/${id}/collections/adopt`, { items });
    openJob.value = job.id;
    await waitForJob(job.id);
    await discoverCollections();
  } catch (e) {
    showError(e);
  } finally {
    busy.value = '';
  }
}

async function pushCollections() {
  busy.value = 'collections';
  try {
    const job = await api.post(`/channels/connections/${id}/sync/collections`, { all: true });
    openJob.value = job.id;
    loadJobs();
  } catch (e) {
    showError(e);
  } finally {
    busy.value = '';
  }
}

onMounted(async () => {
  await load();
  if (route.query.tab === 'readiness') setTimeout(() => document.getElementById('readiness')?.scrollIntoView({ behavior: 'smooth' }), 300);
  locations.value = await api.getAll('/locations');
  if (active.value) loadRemoteLocations();
});
</script>

<template>
  <div v-if="conn">
    <div class="page-header">
      <h2>
        <router-link to="/channels" class="muted">{{ t('Channels') }}</router-link> / {{ conn.name }}
        <el-tag size="small" style="margin-left: 8px">{{ conn.platformName }}</el-tag>
        <el-tag v-if="!active" type="warning" size="small" style="margin-left: 4px">{{ t('Disabled') }}</el-tag>
      </h2>
      <div class="toolbar">
        <router-link v-if="openConflicts" :to="{ path: '/sync/conflicts', query: { connectionId: id } }">
          <el-button type="warning" plain>{{ t('{n} open conflicts', { n: openConflicts }) }}</el-button>
        </router-link>
      </div>
    </div>

    <el-row :gutter="16">
      <el-col :span="14">
        <el-card shadow="never" :header="t('Sync settings')">
          <el-form label-width="200px" :disabled="!manage">
            <el-form-item :label="t('Price currency')" required>
              <el-input v-model="form.currency" maxlength="3" :placeholder="display.defaultCurrency" style="width: 120px" />
              <div class="muted help">{{ t('Library prices in this currency are sent to the store. Products without one are not pushed.') }}</div>
            </el-form-item>
            <el-form-item :label="t('New products are created as')">
              <el-radio-group v-model="form.productStatus">
                <el-radio value="active">{{ t('Active (visible)') }}</el-radio>
                <el-radio value="draft">{{ t('Draft (hidden)') }}</el-radio>
              </el-radio-group>
            </el-form-item>
            <el-form-item :label="t('Send images')"><el-switch v-model="form.pushImages" /></el-form-item>
            <el-form-item :label="t('Push published products automatically')"><el-switch v-model="form.autoPushProducts" /></el-form-item>
            <el-form-item :label="t('Push stock changes automatically')"><el-switch v-model="form.autoPushInventory" /></el-form-item>
            <el-form-item :label="t('Pull orders')">
              <el-switch v-model="form.pullOrders" />
              <span v-if="form.pullOrders" style="margin-left: 12px">
                {{ t('every') }}
                <el-input-number v-model="form.orderPullMinutes" :min="1" :max="1440" size="small" style="width: 110px" />
                {{ t('minutes (webhooks pull sooner)') }}
              </span>
            </el-form-item>

            <el-divider content-position="left">{{ t('Locations') }}</el-divider>
            <el-alert v-if="remoteError" type="error" :closable="false" :title="remoteError" style="margin-bottom: 12px" />
            <p class="muted">{{ t('Map each library location to a store location. Only mapped locations send stock.') }}</p>
            <el-form-item v-for="l in locations" :key="l.id" :label="l.name">
              <el-select v-model="form.locationMap[l.id]" clearable :placeholder="t('Not synced')" style="width: 260px">
                <el-option v-for="r in remoteLocations" :key="r.id" :label="r.name" :value="r.id" />
              </el-select>
            </el-form-item>
            <el-form-item :label="t('Book channel orders at')">
              <el-select v-model="form.orderLocationId" clearable :placeholder="t('Mapped location of the order, else highest priority')" style="width: 360px">
                <el-option v-for="l in locations" :key="l.id" :label="l.name" :value="l.id" />
              </el-select>
            </el-form-item>
            <el-form-item v-if="manage">
              <el-button type="primary" :loading="saving" @click="saveSettings">{{ t('Save') }}</el-button>
            </el-form-item>
          </el-form>
        </el-card>

        <el-card v-if="has('product.push')" id="readiness" shadow="never" :header="t('Readiness rules')" style="margin-top: 16px">
          <ReadinessRules :connection-id="id" :editable="manage" />
        </el-card>
      </el-col>

      <el-col :span="10">
        <el-card shadow="never" :header="t('Run now')">
          <el-alert v-if="!active" type="warning" :closable="false" :title="t('Enable the connection to sync.')" style="margin-bottom: 12px" />
          <div class="actions">
            <el-button v-if="has('product.pull')" :disabled="!operate || !active" :loading="busy === 'link'" @click="run('link')">
              {{ t('Link existing products') }}
            </el-button>
            <el-dropdown v-if="has('product.push')" split-button :disabled="!operate || !active" @click="run('products', { all: true })" @command="forcePush">
              {{ t('Push all published products') }}
              <template #dropdown>
                <el-dropdown-menu>
                  <el-dropdown-item command="force">{{ t('Send everything again, even unchanged products') }}</el-dropdown-item>
                </el-dropdown-menu>
              </template>
            </el-dropdown>
            <el-button v-if="has('inventory.push')" :disabled="!operate || !active" :loading="busy === 'inventory'" @click="run('inventory')">
              {{ t('Push stock') }}
            </el-button>
            <el-button v-if="has('order.pull')" :disabled="!operate || !active" :loading="busy === 'orders'" @click="run('orders')">
              {{ t('Pull orders') }}
            </el-button>
            <el-button v-if="manage" :disabled="!active" :loading="busy === 'webhooks'" @click="registerWebhooks">
              {{ t('Register webhooks') }}
            </el-button>
          </div>
          <p class="muted help">
            {{ t('Last order pull') }}: {{ conn.lastOrderPullAt ? fmtDate(conn.lastOrderPullAt) : t('never') }}
          </p>
          <p class="muted help">{{ t('Webhooks need PUBLIC_URL to be set to an address the store can reach. Without them, orders are pulled on the schedule above.') }}</p>
        </el-card>

        <el-card v-if="has('product.push') && display.contentLocales.length" shadow="never" :header="t('Translations')" style="margin-top: 16px">
          <template v-if="has('product.translations')">
            <p class="muted help" style="margin-top: 0">
              {{ t('Published translations ({langs}) are sent with each product push, for the languages this store has.', { langs: display.contentLocales.join(', ') }) }}
              <template v-if="conn.platform === 'shopify'">{{ t('Shopify needs the read_locales and write_translations access scopes; languages are added under Settings → Languages in the store.') }}</template>
            </p>
            <el-button :disabled="!operate || !active" :loading="busy === 'translations'" @click="run('translations')">
              {{ t('Pull translations from the store') }}
            </el-button>
            <p class="muted help">{{ t('Fills only empty translation fields of linked products; translations you wrote in CatalogHound are never overwritten. Publish the products afterwards.') }}</p>
          </template>
          <el-alert v-else type="info" :closable="false" show-icon>
            <template #title>{{ t('This store does not take translations') }}</template>
            <template v-if="conn.platform === 'woocommerce'">
              {{ t('WooCommerce has no built-in multi-language content: translations live in plugins (WPML, Polylang) with their own data. Products are sent in the main language ({lang}).', { lang: display.defaultLocale }) }}
            </template>
            <template v-else>{{ t('Products are sent in the main language ({lang}).', { lang: display.defaultLocale }) }}</template>
          </el-alert>
        </el-card>

        <el-card v-if="has('collection.sync')" shadow="never" :header="t('Collections')" style="margin-top: 16px">
          <div class="actions">
            <el-button :disabled="!operate || !active" :loading="busy === 'collections'" @click="pushCollections">{{ t('Push synced collections') }}</el-button>
            <el-button :disabled="!operate || !active" :loading="busy === 'discover'" @click="discoverCollections">{{ t('Find store collections') }}</el-button>
          </div>
          <p class="muted help">
            {{ t('Store collections are left alone unless you take them over here. Taking over copies the store collection into the library as it is; nothing in the store changes until the library is edited.') }}
          </p>
          <template v-if="remoteCollections">
            <el-table :data="remoteCollections" size="small" @selection-change="(rows: any[]) => (selected = rows)">
              <el-table-column type="selection" width="36" :selectable="(r: any) => !r.takenOverBy" />
              <el-table-column :label="t('Store collection')" min-width="150">
                <template #default="{ row }">
                  {{ row.title }}
                  <div class="muted">{{ row.productsCount ?? '?' }} · {{ row.ruleBased ? t('Rules') : t('Manual list') }}</div>
                  <div v-if="row.ruleBased && row.rulesTranslatable === false" class="warn">
                    {{ t('Becomes a manual list: {what}', { what: row.untranslatable.join('; ') }) }}
                  </div>
                </template>
              </el-table-column>
              <el-table-column :label="t('Library collection')" min-width="150">
                <template #default="{ row }">
                  <router-link v-if="row.takenOverBy" :to="`/collections/${row.takenOverBy.id}`">{{ row.takenOverBy.title }}</router-link>
                  <el-select v-else v-model="claimTo[row.externalId]" size="small" clearable :placeholder="t('Create new')">
                    <el-option v-for="lc in libraryCollections" :key="lc.id" :value="lc.id" :label="lc.title" />
                  </el-select>
                </template>
              </el-table-column>
            </el-table>
            <el-button
              type="primary"
              size="small"
              style="margin-top: 8px"
              :disabled="!selected.length || !collectionsWrite"
              :loading="busy === 'adopt'"
              @click="adoptSelected"
            >
              {{ t('Take over {n} selected', { n: selected.length }) }}
            </el-button>
            <span v-if="!collectionsWrite" class="muted help"> {{ t('Taking over needs permission to edit collections.') }}</span>
          </template>
        </el-card>

        <el-card shadow="never" :header="t('Recent sync jobs')" style="margin-top: 16px">
          <el-empty v-if="!jobs.length" :description="t('No sync jobs yet')" :image-size="60" />
          <el-table v-else :data="jobs" size="small" @row-click="(r: any) => (openJob = r.id)">
            <el-table-column :label="t('Type')"><template #default="{ row }">{{ jobTypeLabel(row.type) }}</template></el-table-column>
            <el-table-column :label="t('Status')" width="100">
              <template #default="{ row }"><el-tag :type="statusTag(row.status)" size="small">{{ t(`status.${row.status}`) }}</el-tag></template>
            </el-table-column>
            <el-table-column :label="t('Created')" width="150"><template #default="{ row }">{{ fmtDate(row.createdAt) }}</template></el-table-column>
          </el-table>
        </el-card>
      </el-col>
    </el-row>
    <JobDrawer :job-id="openJob" @close="openJob = null" @changed="loadJobs" />
  </div>
</template>

<style scoped>
.actions {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
}
.actions .el-button + .el-button {
  margin-left: 0;
}
.warn {
  color: var(--el-color-warning-dark-2);
  font-size: 12px;
}
.help {
  font-size: 12px;
  line-height: 1.4;
  margin-top: 6px;
}
</style>
