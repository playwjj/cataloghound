<script setup lang="ts">
import { onMounted, reactive, ref } from 'vue';
import { ElMessage, ElMessageBox } from 'element-plus';
import { api, errorText, type Page } from '../api';
import { fmtDate } from '../format';
import { t } from '../i18n';

const q = reactive({ q: '', page: 1, pageSize: 20 });
const page = ref<Page<any>>({ data: [], page: 1, pageSize: 20, total: 0 });
const roles = ref<any[]>([]);
const open = ref(false);
const form = reactive({ id: '', username: '', displayName: '', email: '', password: '', roleIds: [] as string[], isActive: true });

async function load() {
  page.value = await api.get('/users', q);
}

function openForm(u?: any) {
  Object.assign(form, {
    id: u?.id ?? '',
    username: u?.username ?? '',
    displayName: u?.displayName ?? '',
    email: u?.email ?? '',
    password: '',
    roleIds: u?.roles.map((r: any) => r.id) ?? [],
    isActive: u?.isActive ?? true,
  });
  open.value = true;
}

async function save() {
  try {
    if (form.id) {
      await api.patch(`/users/${form.id}`, {
        displayName: form.displayName,
        email: form.email || null,
        roleIds: form.roleIds,
        isActive: form.isActive,
      });
    } else {
      await api.post('/users', {
        username: form.username,
        displayName: form.displayName,
        email: form.email || undefined,
        password: form.password,
        roleIds: form.roleIds,
      });
    }
    open.value = false;
    load();
  } catch (e) {
    ElMessage.error(errorText(e));
  }
}

async function toggleActive(u: any) {
  try {
    await api.patch(`/users/${u.id}`, { isActive: !u.isActive });
    load();
  } catch (e) {
    ElMessage.error(errorText(e));
  }
}

async function resetPassword(u: any) {
  const res = await ElMessageBox.prompt(t('New temporary password for {name}. They must change it at next sign-in.', { name: u.username }), t('Reset password'), {
    inputType: 'password',
  }).catch(() => null);
  if (!res) return;
  try {
    await api.put(`/users/${u.id}/password`, { password: res.value });
    ElMessage.success(t('Password reset; existing sessions signed out'));
  } catch (e) {
    ElMessage.error(errorText(e));
  }
}

async function resetTwoFactor(u: any) {
  try {
    await ElMessageBox.confirm(
      t('Remove the authenticator app of {name} (for example after a lost phone) and sign them out? If two-factor sign-in is required, they set it up again at next sign-in.', { name: u.username }),
      t('Reset two-factor sign-in'),
      { type: 'warning' },
    );
  } catch {
    return;
  }
  try {
    await api.del(`/users/${u.id}/two-factor`);
    ElMessage.success(t('Two-factor sign-in reset'));
    load();
  } catch (e) {
    ElMessage.error(errorText(e));
  }
}

onMounted(async () => {
  roles.value = await api.get('/roles');
  load();
});
</script>

<template>
  <div>
    <div class="page-header">
      <h2>{{ t('Administrators') }}</h2>
      <div class="toolbar">
        <el-input v-model="q.q" :placeholder="t('Search')" clearable style="width: 200px" @keyup.enter="load" @clear="load" />
        <el-button type="primary" @click="openForm()">{{ t('New administrator') }}</el-button>
      </div>
    </div>
    <el-card shadow="never">
      <el-table :data="page.data">
        <el-table-column :label="t('Username')" prop="username" width="150" />
        <el-table-column :label="t('Display name')" prop="displayName" />
        <el-table-column :label="t('Email')" prop="email" />
        <el-table-column :label="t('Roles')">
          <template #default="{ row }"><el-tag v-for="r in row.roles" :key="r.id" size="small" style="margin: 2px">{{ r.name }}</el-tag></template>
        </el-table-column>
        <el-table-column :label="t('Status')" width="100">
          <template #default="{ row }"><el-tag size="small" :type="row.isActive ? 'success' : 'info'">{{ row.isActive ? t('Active') : t('Disabled') }}</el-tag></template>
        </el-table-column>
        <el-table-column :label="t('Two-factor')" width="100">
          <template #default="{ row }">
            <el-tag v-if="row.twoFactorEnabled" size="small" type="success">{{ t('On') }}</el-tag>
            <span v-else class="muted">—</span>
          </template>
        </el-table-column>
        <el-table-column :label="t('Last sign-in')" width="160"><template #default="{ row }">{{ fmtDate(row.lastLoginAt) }}</template></el-table-column>
        <el-table-column width="320">
          <template #default="{ row }">
            <el-button link @click="openForm(row)">{{ t('Edit') }}</el-button>
            <el-button link @click="resetPassword(row)">{{ t('Reset password') }}</el-button>
            <el-button v-if="row.twoFactorEnabled" link @click="resetTwoFactor(row)">{{ t('Reset two-factor') }}</el-button>
            <el-button link :type="row.isActive ? 'danger' : 'primary'" @click="toggleActive(row)">{{ row.isActive ? t('Disable') : t('Enable') }}</el-button>
          </template>
        </el-table-column>
      </el-table>
      <div class="pager">
        <el-pagination v-model:current-page="q.page" :page-size="q.pageSize" :total="page.total" layout="total, prev, pager, next" @current-change="load" />
      </div>
    </el-card>

    <el-dialog v-model="open" :title="form.id ? t('Edit administrator') : t('New administrator')" width="480px">
      <el-form label-width="110px">
        <el-form-item :label="t('Username')" required><el-input v-model="form.username" :disabled="!!form.id" /></el-form-item>
        <el-form-item :label="t('Display name')" required><el-input v-model="form.displayName" /></el-form-item>
        <el-form-item :label="t('Email')"><el-input v-model="form.email" /></el-form-item>
        <el-form-item v-if="!form.id" :label="t('Initial password')" required>
          <el-input v-model="form.password" type="password" show-password />
          <div class="muted">{{ t('They must change it at first sign-in.') }}</div>
        </el-form-item>
        <el-form-item :label="t('Roles')">
          <el-select v-model="form.roleIds" multiple style="width: 100%">
            <el-option v-for="r in roles" :key="r.id" :label="r.name" :value="r.id" />
          </el-select>
        </el-form-item>
        <el-form-item v-if="form.id" :label="t('Active')"><el-switch v-model="form.isActive" /></el-form-item>
      </el-form>
      <template #footer>
        <el-button @click="open = false">{{ t('Cancel') }}</el-button>
        <el-button type="primary" @click="save">{{ t('Save') }}</el-button>
      </template>
    </el-dialog>
  </div>
</template>
