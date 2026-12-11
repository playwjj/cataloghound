<script setup lang="ts">
import { onMounted, reactive, ref } from 'vue';
import { ElMessage } from 'element-plus';
import { api, errorText } from '../api';
import { showError } from '../errors';
import { t } from '../i18n';
import { can } from '../session';

const TYPES = ['text', 'number', 'enum_single', 'enum_multi', 'boolean', 'date', 'measure'];
const rows = ref<any[]>([]);
const q = ref('');
const showArchived = ref(false);
const open = ref(false);
const form = reactive({
  id: '',
  code: '',
  name: '',
  type: 'text',
  unit: '',
  description: '',
  options: [] as Array<{ code: string; label: string }>,
  rules: { maxLength: undefined as number | undefined, pattern: '', min: undefined as number | undefined, max: undefined as number | undefined, integer: false, units: [] as string[] },
});

async function load() {
  rows.value = await api.getAll('/attributes', { q: q.value, includeArchived: showArchived.value });
}

function openForm(a?: any) {
  Object.assign(form, {
    id: a?.id ?? '',
    code: a?.code ?? '',
    name: a?.name ?? '',
    type: a?.type ?? 'text',
    unit: a?.unit ?? '',
    description: a?.description ?? '',
    options: (a?.options ?? []).map((o: any) => ({ ...o })),
    rules: { maxLength: undefined, pattern: '', min: undefined, max: undefined, integer: false, units: [], ...(a?.rules ?? {}) },
  });
  open.value = true;
}

function cleanRules() {
  const r = form.rules;
  const out: Record<string, unknown> = {};
  if (form.type === 'text') {
    if (r.maxLength) out.maxLength = r.maxLength;
    if (r.pattern) out.pattern = r.pattern;
  }
  if (form.type === 'number' || form.type === 'measure') {
    if (r.min !== undefined && r.min !== null) out.min = r.min;
    if (r.max !== undefined && r.max !== null) out.max = r.max;
    if (r.integer) out.integer = true;
  }
  if (form.type === 'measure' && r.units.length) out.units = r.units;
  return out;
}

async function save() {
  const isEnum = form.type.startsWith('enum');
  const body = {
    name: form.name,
    unit: form.unit || null,
    description: form.description || null,
    options: isEnum ? form.options.filter((o) => o.code) : undefined,
    rules: cleanRules(),
  };
  try {
    if (form.id) await api.patch(`/attributes/${form.id}`, body);
    else await api.post('/attributes', { ...body, code: form.code, type: form.type });
    open.value = false;
    load();
  } catch (e) {
    showError(e);
  }
}

async function setArchived(a: any, archived: boolean) {
  try {
    await api.post(`/attributes/${a.id}/${archived ? 'archive' : 'restore'}`);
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
      <h2>{{ t('Attributes') }}</h2>
      <div class="toolbar">
        <el-input v-model="q" :placeholder="t('Search')" clearable style="width: 200px" @keyup.enter="load" @clear="load" />
        <el-checkbox v-model="showArchived" @change="load">{{ t('Show archived') }}</el-checkbox>
        <el-button v-if="can('catalog.structure')" type="primary" @click="openForm()">{{ t('New attribute') }}</el-button>
      </div>
    </div>
    <el-card shadow="never">
      <el-table :data="rows">
        <template #empty>
          <el-empty :description="t('No attributes yet. Attributes describe products (material, size, colour...) and can be required per category.')" :image-size="70"><el-button v-if="can('catalog.structure')" type="primary" @click="openForm()">{{ t('New attribute') }}</el-button></el-empty>
        </template>
        <el-table-column :label="t('Code')" width="180"><template #default="{ row }"><span class="mono">{{ row.code }}</span></template></el-table-column>
        <el-table-column :label="t('Name')" prop="name" />
        <el-table-column :label="t('Type')" width="130"><template #default="{ row }">{{ t(row.type) }}</template></el-table-column>
        <el-table-column :label="t('Unit')" prop="unit" width="80" />
        <el-table-column :label="t('Options')">
          <template #default="{ row }">
            <el-tag v-for="o in row.options" :key="o.code" size="small" style="margin: 2px">{{ o.label }}</el-tag>
          </template>
        </el-table-column>
        <el-table-column v-if="can('catalog.structure')" width="150">
          <template #default="{ row }">
            <el-button link @click="openForm(row)">{{ t('Edit') }}</el-button>
            <el-button v-if="!row.archivedAt" link type="danger" @click="setArchived(row, true)">{{ t('Archive') }}</el-button>
            <el-button v-else link @click="setArchived(row, false)">{{ t('Restore') }}</el-button>
          </template>
        </el-table-column>
      </el-table>
    </el-card>

    <el-dialog v-model="open" :title="form.id ? t('Edit attribute') : t('New attribute')" width="560px">
      <el-form label-width="110px">
        <el-form-item :label="t('Code')" required><el-input v-model="form.code" :disabled="!!form.id" /></el-form-item>
        <el-form-item :label="t('Name')" required><el-input v-model="form.name" /></el-form-item>
        <el-form-item :label="t('Type')" required>
          <el-select v-model="form.type" :disabled="!!form.id">
            <el-option v-for="ty in TYPES" :key="ty" :label="t(ty)" :value="ty" />
          </el-select>
        </el-form-item>
        <el-form-item v-if="form.type === 'measure' || form.type === 'number'" :label="t('Unit')">
          <el-input v-model="form.unit" style="width: 120px" />
        </el-form-item>
        <el-form-item v-if="form.type === 'measure'" :label="t('Allowed units')">
          <el-select v-model="form.rules.units" multiple filterable allow-create default-first-option style="width: 100%" />
        </el-form-item>
        <template v-if="form.type.startsWith('enum')">
          <el-form-item :label="t('Options')">
            <div style="width: 100%">
              <div v-for="(o, i) in form.options" :key="i" class="toolbar" style="margin-bottom: 6px">
                <el-input v-model="o.code" :placeholder="t('code')" style="width: 140px" />
                <el-input v-model="o.label" :placeholder="t('label')" style="width: 200px" />
                <el-button link type="danger" @click="form.options.splice(i, 1)">{{ t('Remove') }}</el-button>
              </div>
              <el-button size="small" @click="form.options.push({ code: '', label: '' })">+ {{ t('Add option') }}</el-button>
            </div>
          </el-form-item>
        </template>
        <template v-if="form.type === 'text'">
          <el-form-item :label="t('Max length')"><el-input-number v-model="form.rules.maxLength" :min="1" /></el-form-item>
          <el-form-item :label="t('Pattern')"><el-input v-model="form.rules.pattern" placeholder="^[A-Z0-9]+$" /></el-form-item>
        </template>
        <template v-if="form.type === 'number' || form.type === 'measure'">
          <el-form-item :label="t('Min')"><el-input-number v-model="form.rules.min" /></el-form-item>
          <el-form-item :label="t('Max')"><el-input-number v-model="form.rules.max" /></el-form-item>
          <el-form-item :label="t('Integer only')"><el-switch v-model="form.rules.integer" /></el-form-item>
        </template>
        <el-form-item :label="t('Description')"><el-input v-model="form.description" type="textarea" /></el-form-item>
      </el-form>
      <template #footer>
        <el-button @click="open = false">{{ t('Cancel') }}</el-button>
        <el-button type="primary" @click="save">{{ t('Save') }}</el-button>
      </template>
    </el-dialog>
  </div>
</template>
