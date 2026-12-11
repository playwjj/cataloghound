<script setup lang="ts">
import { onMounted, reactive, ref } from 'vue';
import { ElMessage, ElMessageBox } from 'element-plus';
import { api, errorText } from '../api';
import { showError } from '../errors';
import { fmtDate } from '../format';
import { t } from '../i18n';
import { can } from '../session';

const tokens = ref<any[]>([]);
const catalog = ref<Array<{ code: string; description: string }>>([]);
const open = ref(false);
const form = reactive({ name: '', permissions: ['catalog.read'] as string[], expiresAt: null as string | null });
const created = ref<string | null>(null);

async function load() {
  tokens.value = await api.get('/api-tokens');
}

async function create() {
  try {
    const res = await api.post('/api-tokens', { name: form.name, permissions: form.permissions, expiresAt: form.expiresAt || undefined });
    created.value = res.token;
    open.value = false;
    load();
  } catch (e) {
    showError(e);
  }
}

async function revoke(tk: any) {
  const ok = await ElMessageBox.confirm(t('Revoke token {name}? Systems using it lose access immediately.', { name: tk.name }), { type: 'warning' }).catch(() => false);
  if (!ok) return;
  await api.del(`/api-tokens/${tk.id}`);
  load();
}

async function copy() {
  await navigator.clipboard.writeText(created.value ?? '');
  ElMessage.success(t('Copied'));
}

onMounted(async () => {
  catalog.value = (await api.get('/permissions')).filter((p: any) => can(p.code));
  load();
});
</script>

<template>
  <div>
    <div class="page-header">
      <h2>{{ t('API tokens') }}</h2>
      <el-button type="primary" @click="open = true">{{ t('New token') }}</el-button>
    </div>
    <el-alert v-if="created" type="success" :closable="true" style="margin-bottom: 12px" @close="created = null">
      <template #title>{{ t('Copy this token now. It will not be shown again.') }}</template>
      <div class="toolbar"><code class="mono">{{ created }}</code><el-button size="small" @click="copy">{{ t('Copy') }}</el-button></div>
    </el-alert>
    <el-card shadow="never">
      <el-table :data="tokens">
        <el-table-column :label="t('Name')" prop="name" />
        <el-table-column :label="t('Token')" width="140"><template #default="{ row }"><span class="mono">{{ row.prefix }}…</span></template></el-table-column>
        <el-table-column :label="t('Permissions')">
          <template #default="{ row }"><el-tag v-for="p in row.permissions" :key="p" size="small" style="margin: 2px">{{ p }}</el-tag></template>
        </el-table-column>
        <el-table-column :label="t('Created by')" width="120"><template #default="{ row }">{{ row.createdBy.username }}</template></el-table-column>
        <el-table-column :label="t('Last used')" width="200">
          <template #default="{ row }">{{ fmtDate(row.lastUsedAt) }} <span class="muted">{{ row.lastUsedIp }}</span></template>
        </el-table-column>
        <el-table-column :label="t('Expires')" width="160"><template #default="{ row }">{{ fmtDate(row.expiresAt) }}</template></el-table-column>
        <el-table-column width="110">
          <template #default="{ row }">
            <el-tag v-if="row.revokedAt" size="small" type="info">{{ t('Revoked') }}</el-tag>
            <el-button v-else link type="danger" @click="revoke(row)">{{ t('Revoke') }}</el-button>
          </template>
        </el-table-column>
      </el-table>
    </el-card>

    <el-dialog v-model="open" :title="t('New token')" width="560px">
      <el-form label-width="110px">
        <el-form-item :label="t('Name')" required><el-input v-model="form.name" :placeholder="t('e.g. ERP integration')" /></el-form-item>
        <el-form-item :label="t('Permissions')">
          <el-checkbox-group v-model="form.permissions">
            <div v-for="p in catalog" :key="p.code"><el-checkbox :value="p.code"><span class="mono">{{ p.code }}</span></el-checkbox></div>
          </el-checkbox-group>
          <div class="muted">{{ t('A token never exceeds the permissions of the person who created it.') }}</div>
        </el-form-item>
        <el-form-item :label="t('Expires')"><el-date-picker v-model="form.expiresAt" type="datetime" value-format="YYYY-MM-DDTHH:mm:ssZ" /></el-form-item>
      </el-form>
      <template #footer>
        <el-button @click="open = false">{{ t('Cancel') }}</el-button>
        <el-button type="primary" @click="create">{{ t('Create') }}</el-button>
      </template>
    </el-dialog>
  </div>
</template>
