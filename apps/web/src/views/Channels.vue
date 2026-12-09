<script setup lang="ts">
import { computed, onMounted, reactive, ref } from 'vue';
import { ElMessage, ElMessageBox } from 'element-plus';
import { api, errorText } from '../api';
import { fmtDate } from '../format';
import { t } from '../i18n';
import { can } from '../session';

interface Field {
  key: string;
  label: string;
  type: 'text' | 'url' | 'secret' | 'select';
  required: boolean;
  help?: string;
  placeholder?: string;
  options?: Array<{ value: string; label: string }>;
}
interface Platform {
  platform: string;
  displayName: string;
  capabilities: string[];
  settingsFields: Array<Field & { hidden?: boolean }>;
  credentialFields: Field[];
  setupGuide: string;
}

const manage = can('channels.manage');
const rows = ref<any[]>([]);
const platforms = ref<Platform[]>([]);
const users = ref<any[]>([]);
const showArchived = ref(false);

const open = ref(false);
const step = ref(0);
const saving = ref(false);
const testing = ref<string | null>(null);
const form = reactive({
  id: '',
  platform: '',
  name: '',
  settings: {} as Record<string, string>,
  credentials: {} as Record<string, string>,
  hints: {} as Record<string, string>,
  userIds: [] as string[],
});
const platform = computed(() => platforms.value.find((p) => p.platform === form.platform));

async function load() {
  rows.value = await api.getAll('/channels/connections', { includeArchived: showArchived.value });
}

/** Tiny markdown subset for setup guides: **bold**, `code`, line breaks. Input is escaped first. */
function guideHtml(md: string) {
  const esc = md.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  return esc
    .replace(/\*\*(.+?)\*\*/g, '<b>$1</b>')
    .replace(/`(.+?)`/g, '<code>$1</code>')
    .split('\n')
    .map((l) => `<p>${l}</p>`)
    .join('');
}

function openNew() {
  Object.assign(form, { id: '', platform: '', name: '', settings: {}, credentials: {}, hints: {}, userIds: [] });
  step.value = 0;
  open.value = true;
}

function pick(p: Platform) {
  form.platform = p.platform;
  if (!form.name) form.name = p.displayName;
  step.value = 1;
}

function openEdit(c: any) {
  Object.assign(form, {
    id: c.id,
    platform: c.platform,
    name: c.name,
    // Values CatalogHound keeps itself (e.g. a connector's description) are not edited here.
    settings: Object.fromEntries(Object.entries(c.settings as Record<string, string>).filter(([k]) => k !== 'describe')),
    credentials: {},
    hints: { ...c.credentials },
    userIds: c.users.map((u: any) => u.id),
  });
  step.value = 1;
  open.value = true;
}

async function save(andTest: boolean) {
  saving.value = true;
  try {
    const credentials = Object.fromEntries(Object.entries(form.credentials).filter(([, v]) => v));
    const body: Record<string, unknown> = { name: form.name, settings: form.settings, credentials };
    if (users.value.length) body.userIds = form.userIds;
    const c = form.id
      ? await api.patch(`/channels/connections/${form.id}`, body)
      : await api.post('/channels/connections', { ...body, platform: form.platform });
    open.value = false;
    await load();
    if (andTest) await test(c);
  } catch (e) {
    ElMessage.error(errorText(e));
  } finally {
    saving.value = false;
  }
}

async function test(c: any) {
  testing.value = c.id;
  try {
    const r = await api.post(`/channels/connections/${c.id}/test`);
    if (r.ok) ElMessage.success(r.message);
    else ElMessage.error(r.message);
    await load();
  } catch (e) {
    ElMessage.error(errorText(e));
  } finally {
    testing.value = null;
  }
}

async function setStatus(c: any, action: 'enable' | 'disable') {
  try {
    await api.post(`/channels/connections/${c.id}/${action}`);
    load();
  } catch (e) {
    ElMessage.error(errorText(e));
  }
}

async function archive(c: any) {
  try {
    await ElMessageBox.confirm(
      t('Archive "{name}"? Its stored credentials are deleted; mappings and history are kept.', { name: c.name }),
      t('Archive connection'),
      { type: 'warning' },
    );
  } catch {
    return;
  }
  try {
    await api.del(`/channels/connections/${c.id}`);
    load();
  } catch (e) {
    ElMessage.error(errorText(e));
  }
}

onMounted(async () => {
  platforms.value = await api.get('/channels/platforms');
  if (manage && can('users.manage')) {
    users.value = (await api.get('/users', { pageSize: 200 })).data ?? [];
  }
  await load();
});
</script>

<template>
  <div>
    <div class="page-header">
      <h2>{{ t('Channels') }}</h2>
      <div class="toolbar">
        <el-checkbox v-model="showArchived" @change="load">{{ t('Show archived') }}</el-checkbox>
        <el-button v-if="manage" type="primary" @click="openNew">{{ t('Connect a store') }}</el-button>
      </div>
    </div>
    <el-alert type="info" :closable="false" style="margin-bottom: 12px">
      {{ t('Connections store the API credentials of your stores, encrypted. Open a store to set up product, stock and order sync.') }}
    </el-alert>
    <el-card shadow="never">
      <el-empty v-if="!rows.length" :description="t('No stores connected yet')" />
      <el-table v-else :data="rows">
        <el-table-column :label="t('Name')" min-width="160">
          <template #default="{ row }">
            <router-link v-if="!row.archivedAt" :to="`/channels/${row.id}`"><b>{{ row.name }}</b></router-link>
            <b v-else>{{ row.name }}</b>
            <div class="muted">{{ row.platformName }}</div>
          </template>
        </el-table-column>
        <el-table-column :label="t('Store')" min-width="200">
          <template #default="{ row }"><span class="mono">{{ Object.values(row.settings).join(' ') }}</span></template>
        </el-table-column>
        <el-table-column :label="t('Status')" width="110">
          <template #default="{ row }">
            <el-tag v-if="row.archivedAt" type="info" size="small">{{ t('Archived') }}</el-tag>
            <el-tag v-else :type="row.status === 'active' ? 'success' : 'warning'" size="small">
              {{ row.status === 'active' ? t('Active') : t('Disabled') }}
            </el-tag>
          </template>
        </el-table-column>
        <el-table-column :label="t('Last test')" min-width="200">
          <template #default="{ row }">
            <template v-if="row.lastTest">
              <el-tag :type="row.lastTest.ok ? 'success' : 'danger'" size="small">{{ row.lastTest.ok ? t('OK') : t('Failed') }}</el-tag>
              {{ row.lastTest.message }}
              <div class="muted">{{ fmtDate(row.lastTest.at) }}</div>
            </template>
            <span v-else class="muted">{{ t('Not tested') }}</span>
          </template>
        </el-table-column>
        <el-table-column :label="t('Operators')" min-width="140">
          <template #default="{ row }">
            <span v-if="!row.users.length" class="muted">{{ t('All sync operators') }}</span>
            <el-tag v-for="u in row.users" :key="u.id" size="small" style="margin-right: 4px">{{ u.displayName }}</el-tag>
          </template>
        </el-table-column>
        <el-table-column width="290">
          <template #default="{ row }">
            <template v-if="!row.archivedAt">
              <el-button link type="primary" @click="$router.push(`/channels/${row.id}`)">{{ t('Sync') }}</el-button>
            </template>
            <template v-if="manage && !row.archivedAt">
              <el-button link :loading="testing === row.id" @click="test(row)">{{ t('Test') }}</el-button>
              <el-button link @click="openEdit(row)">{{ t('Edit') }}</el-button>
              <el-button v-if="row.status === 'active'" link @click="setStatus(row, 'disable')">{{ t('Disable') }}</el-button>
              <el-button v-else link @click="setStatus(row, 'enable')">{{ t('Enable') }}</el-button>
              <el-button link type="danger" @click="archive(row)">{{ t('Archive') }}</el-button>
            </template>
          </template>
        </el-table-column>
      </el-table>
    </el-card>

    <el-dialog v-model="open" :title="form.id ? t('Edit connection') : t('Connect a store')" width="680px">
      <el-steps v-if="!form.id" :active="step" simple style="margin-bottom: 16px">
        <el-step :title="t('Platform')" />
        <el-step :title="t('Credentials')" />
      </el-steps>

      <div v-if="step === 0" class="platforms">
        <el-card v-for="p in platforms" :key="p.platform" shadow="hover" class="platform" @click="pick(p)">
          <b>{{ p.displayName }}</b>
          <div class="muted">{{ p.capabilities.length }} {{ t('capabilities') }}</div>
        </el-card>
      </div>

      <template v-else-if="platform">
        <el-collapse v-if="!form.id" :model-value="['guide']" style="margin-bottom: 12px">
          <el-collapse-item :title="t('How to get the credentials')" name="guide">
            <!-- eslint-disable-next-line vue/no-v-html -- escaped in guideHtml -->
            <div class="guide" v-html="guideHtml(platform.setupGuide)" />
          </el-collapse-item>
        </el-collapse>
        <el-form label-width="190px">
          <el-form-item :label="t('Name')" required><el-input v-model="form.name" maxlength="120" /></el-form-item>
          <el-form-item v-for="f in platform.settingsFields.filter((x) => !x.hidden)" :key="f.key" :label="f.label" :required="f.required">
            <el-select v-if="f.type === 'select'" v-model="form.settings[f.key]">
              <el-option v-for="o in f.options" :key="o.value" :label="o.label" :value="o.value" />
            </el-select>
            <el-input v-else v-model="form.settings[f.key]" :placeholder="f.placeholder" />
            <div v-if="f.help" class="muted help">{{ f.help }}</div>
          </el-form-item>
          <el-form-item v-for="f in platform.credentialFields" :key="f.key" :label="f.label" :required="f.required && !form.hints[f.key]">
            <el-input
              v-model="form.credentials[f.key]"
              type="password"
              show-password
              autocomplete="new-password"
              :placeholder="form.hints[f.key] ? t('Stored ({hint}); leave empty to keep', { hint: form.hints[f.key] }) : f.placeholder"
            />
          </el-form-item>
          <el-form-item v-if="users.length" :label="t('Operators')">
            <el-select v-model="form.userIds" multiple clearable :placeholder="t('All sync operators')" style="width: 100%">
              <el-option v-for="u in users" :key="u.id" :label="`${u.displayName} (${u.username})`" :value="u.id" />
            </el-select>
            <div class="muted help">{{ t('Limit who may run sync on this store. Empty = everyone with the sync permission.') }}</div>
          </el-form-item>
        </el-form>
        <p class="muted">{{ t('Credentials are encrypted with the server SECRET_KEY and are never shown again.') }}</p>
      </template>

      <template #footer>
        <el-button v-if="step === 1 && !form.id" @click="step = 0">{{ t('Back') }}</el-button>
        <el-button @click="open = false">{{ t('Cancel') }}</el-button>
        <template v-if="step === 1">
          <el-button :loading="saving" @click="save(false)">{{ t('Save') }}</el-button>
          <el-button type="primary" :loading="saving" @click="save(true)">{{ t('Save and test') }}</el-button>
        </template>
      </template>
    </el-dialog>
  </div>
</template>

<style scoped>
.platforms {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(180px, 1fr));
  gap: 12px;
}
.platform {
  cursor: pointer;
}
.help {
  font-size: 12px;
  line-height: 1.4;
  margin-top: 4px;
}
.guide :deep(p) {
  margin: 4px 0;
}
.guide :deep(code) {
  background: var(--el-fill-color);
  padding: 0 4px;
  border-radius: 3px;
  font-size: 12px;
}
</style>
