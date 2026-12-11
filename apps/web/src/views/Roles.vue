<script setup lang="ts">
import { onMounted, reactive, ref } from 'vue';
import { ElMessage, ElMessageBox } from 'element-plus';
import { api, errorText } from '../api';
import { showError } from '../errors';
import { t } from '../i18n';
import { can } from '../session';

const roles = ref<any[]>([]);
const catalog = ref<Array<{ code: string; description: string }>>([]);
const open = ref(false);
const form = reactive({ id: '', code: '', name: '', description: '', permissions: [] as string[] });

async function load() {
  roles.value = await api.get('/roles');
}

function openForm(r?: any) {
  Object.assign(form, {
    id: r?.id ?? '',
    code: r?.code ?? '',
    name: r?.name ?? '',
    description: r?.description ?? '',
    permissions: [...(r?.permissions ?? [])],
  });
  open.value = true;
}

async function save() {
  try {
    const body = { name: form.name, description: form.description, permissions: form.permissions };
    if (form.id) await api.patch(`/roles/${form.id}`, body);
    else await api.post('/roles', { ...body, code: form.code });
    open.value = false;
    load();
  } catch (e) {
    showError(e);
  }
}

async function remove(r: any) {
  const ok = await ElMessageBox.confirm(t('Delete role {name}?', { name: r.name }), { type: 'warning' }).catch(() => false);
  if (!ok) return;
  try {
    await api.del(`/roles/${r.id}`);
    load();
  } catch (e) {
    showError(e);
  }
}

onMounted(async () => {
  catalog.value = await api.get('/permissions');
  load();
});
</script>

<template>
  <div>
    <div class="page-header">
      <h2>{{ t('Roles') }}</h2>
      <el-button v-if="can('roles.manage')" type="primary" @click="openForm()">{{ t('New role') }}</el-button>
    </div>
    <el-card shadow="never">
      <el-table :data="roles">
        <el-table-column :label="t('Name')" width="160">
          <template #default="{ row }">{{ row.name }} <el-tag v-if="row.isSystem" size="small" effect="plain">{{ t('preset') }}</el-tag></template>
        </el-table-column>
        <el-table-column :label="t('Code')" width="140"><template #default="{ row }"><span class="mono">{{ row.code }}</span></template></el-table-column>
        <el-table-column :label="t('Permissions')">
          <template #default="{ row }">
            <el-tag v-if="row.permissions.includes('*')" type="danger" size="small">{{ t('All permissions') }}</el-tag>
            <el-tag v-for="p in row.permissions.filter((x: string) => x !== '*')" :key="p" size="small" style="margin: 2px">{{ p }}</el-tag>
          </template>
        </el-table-column>
        <el-table-column :label="t('Users')" prop="userCount" width="80" />
        <el-table-column v-if="can('roles.manage')" width="130">
          <template #default="{ row }">
            <el-button v-if="!row.permissions.includes('*')" link @click="openForm(row)">{{ t('Edit') }}</el-button>
            <el-button v-if="!row.isSystem" link type="danger" @click="remove(row)">{{ t('Delete') }}</el-button>
          </template>
        </el-table-column>
      </el-table>
    </el-card>

    <el-dialog v-model="open" :title="form.id ? t('Edit role') : t('New role')" width="560px">
      <el-form label-width="100px">
        <el-form-item :label="t('Code')" required><el-input v-model="form.code" :disabled="!!form.id" /></el-form-item>
        <el-form-item :label="t('Name')" required><el-input v-model="form.name" /></el-form-item>
        <el-form-item :label="t('Description')"><el-input v-model="form.description" /></el-form-item>
        <el-form-item :label="t('Permissions')">
          <el-checkbox-group v-model="form.permissions">
            <div v-for="p in catalog" :key="p.code">
              <el-checkbox :value="p.code">
                <span class="mono">{{ p.code }}</span> <span class="muted">{{ t(p.description) }}</span>
              </el-checkbox>
            </div>
          </el-checkbox-group>
        </el-form-item>
      </el-form>
      <template #footer>
        <el-button @click="open = false">{{ t('Cancel') }}</el-button>
        <el-button type="primary" @click="save">{{ t('Save') }}</el-button>
      </template>
    </el-dialog>
  </div>
</template>
