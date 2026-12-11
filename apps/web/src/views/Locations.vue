<script setup lang="ts">
import { onMounted, reactive, ref } from 'vue';
import { ElMessage } from 'element-plus';
import { api, errorText } from '../api';
import { showError } from '../errors';
import { t } from '../i18n';
import { can } from '../session';

const rows = ref<any[]>([]);
const showArchived = ref(false);
const open = ref(false);
const form = reactive({
  id: '',
  code: '',
  name: '',
  priority: 0,
  address: { line1: '', city: '', province: '', postalCode: '', country: '', phone: '' },
});

async function load() {
  rows.value = await api.getAll('/locations', { includeArchived: showArchived.value });
}

function openForm(l?: any) {
  Object.assign(form, {
    id: l?.id ?? '',
    code: l?.code ?? '',
    name: l?.name ?? '',
    priority: l?.priority ?? 0,
    address: { line1: '', city: '', province: '', postalCode: '', country: '', phone: '', ...(l?.address ?? {}) },
  });
  open.value = true;
}

async function save() {
  const address = Object.fromEntries(Object.entries(form.address).filter(([, v]) => v));
  const body = { name: form.name, priority: form.priority, address: Object.keys(address).length ? address : null };
  try {
    if (form.id) await api.patch(`/locations/${form.id}`, body);
    else await api.post('/locations', { ...body, code: form.code, address: body.address ?? undefined });
    open.value = false;
    load();
  } catch (e) {
    showError(e);
  }
}

async function setArchived(l: any, archived: boolean) {
  try {
    await api.post(`/locations/${l.id}/${archived ? 'archive' : 'restore'}`);
    load();
  } catch (e) {
    showError(e);
  }
}

onMounted(load);
</script>

<template>
  <div>
    <div class="page-header">
      <h2>{{ t('Locations') }}</h2>
      <div class="toolbar">
        <el-checkbox v-model="showArchived" @change="load">{{ t('Show archived') }}</el-checkbox>
        <el-button v-if="can('inventory.locations')" type="primary" @click="openForm()">{{ t('New location') }}</el-button>
      </div>
    </div>
    <el-card shadow="never">
      <el-table :data="rows">
        <template #empty>
          <el-empty :description="t('No locations yet. Add the warehouses and shops you keep stock in.')" :image-size="70"><el-button v-if="can('inventory.locations')" type="primary" @click="openForm()">{{ t('New location') }}</el-button></el-empty>
        </template>
        <el-table-column :label="t('Code')" width="140"><template #default="{ row }"><span class="mono">{{ row.code }}</span></template></el-table-column>
        <el-table-column :label="t('Name')" prop="name" />
        <el-table-column :label="t('Address')">
          <template #default="{ row }">{{ row.address ? [row.address.line1, row.address.city, row.address.country].filter(Boolean).join(', ') : '—' }}</template>
        </el-table-column>
        <el-table-column :label="t('Priority')" prop="priority" width="90" />
        <el-table-column v-if="can('inventory.locations')" width="150">
          <template #default="{ row }">
            <el-button link @click="openForm(row)">{{ t('Edit') }}</el-button>
            <el-button v-if="!row.archivedAt" link type="danger" @click="setArchived(row, true)">{{ t('Archive') }}</el-button>
            <el-button v-else link @click="setArchived(row, false)">{{ t('Restore') }}</el-button>
          </template>
        </el-table-column>
      </el-table>
    </el-card>

    <el-dialog v-model="open" :title="form.id ? t('Edit location') : t('New location')" width="520px">
      <el-form label-width="110px">
        <el-form-item :label="t('Code')" required><el-input v-model="form.code" :disabled="!!form.id" /></el-form-item>
        <el-form-item :label="t('Name')" required><el-input v-model="form.name" /></el-form-item>
        <el-form-item :label="t('Priority')">
          <el-input-number v-model="form.priority" />
          <span class="muted">&nbsp;{{ t('Higher = preferred for allocation') }}</span>
        </el-form-item>
        <el-form-item :label="t('Address')"><el-input v-model="form.address.line1" /></el-form-item>
        <el-form-item :label="t('City')"><el-input v-model="form.address.city" /></el-form-item>
        <el-form-item :label="t('Province')"><el-input v-model="form.address.province" /></el-form-item>
        <el-form-item :label="t('Postal code')"><el-input v-model="form.address.postalCode" /></el-form-item>
        <el-form-item :label="t('Country')"><el-input v-model="form.address.country" maxlength="2" placeholder="CN" style="width: 80px" /></el-form-item>
        <el-form-item :label="t('Phone')"><el-input v-model="form.address.phone" /></el-form-item>
      </el-form>
      <template #footer>
        <el-button @click="open = false">{{ t('Cancel') }}</el-button>
        <el-button type="primary" @click="save">{{ t('Save') }}</el-button>
      </template>
    </el-dialog>
  </div>
</template>
