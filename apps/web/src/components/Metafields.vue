<script setup lang="ts">
import { onMounted, reactive, ref } from 'vue';
import { ElMessage } from 'element-plus';
import { api, errorText } from '../api';
import { showError } from '../errors';
import { fmtDate } from '../format';
import { t } from '../i18n';

const props = defineProps<{ ownerType: 'product' | 'variant' | 'category'; ownerId: string; editable: boolean }>();

const TYPES = [
  'single_line_text',
  'multi_line_text',
  'number_integer',
  'number_decimal',
  'boolean',
  'json',
  'date',
  'url',
];

const rows = ref<any[]>([]);
const open = ref(false);
const form = reactive({ id: '', namespace: 'custom', key: '', type: 'single_line_text', text: '', bool: false });

async function load() {
  rows.value = await api.get('/metafields', { ownerType: props.ownerType, ownerId: props.ownerId });
}

function display(m: any) {
  if (m.type === 'json') return JSON.stringify(m.value);
  if (m.type === 'boolean') return m.value ? t('Yes') : t('No');
  return String(m.value);
}

function edit(m?: any) {
  Object.assign(form, {
    id: m?.id ?? '',
    namespace: m?.namespace ?? 'custom',
    key: m?.key ?? '',
    type: m?.type ?? 'single_line_text',
    text: m ? (m.type === 'json' ? JSON.stringify(m.value, null, 2) : m.type === 'boolean' ? '' : String(m.value)) : '',
    bool: m?.type === 'boolean' ? m.value : false,
  });
  open.value = true;
}

function value(): unknown {
  switch (form.type) {
    case 'boolean':
      return form.bool;
    case 'number_integer':
      return Number(form.text);
    case 'json':
      return JSON.parse(form.text);
    default:
      return form.text;
  }
}

async function save() {
  let v: unknown;
  try {
    v = value();
  } catch {
    return ElMessage.error(t('Invalid JSON'));
  }
  try {
    await api.put('/metafields', {
      ownerType: props.ownerType,
      ownerId: props.ownerId,
      namespace: form.namespace,
      key: form.key,
      type: form.type,
      value: v,
    });
    open.value = false;
    load();
  } catch (e) {
    showError(e);
  }
}

async function remove(m: any) {
  try {
    await api.del(`/metafields/${m.id}`);
    load();
  } catch (e) {
    showError(e);
  }
}

onMounted(load);
</script>

<template>
  <div>
    <p class="muted">
      {{ t('Metafields hold extra data (care guides, specs, SEO fields) as namespace.key = typed value. They take effect immediately and sync to channels that support them.') }}
    </p>
    <el-table :data="rows" size="small">
      <el-table-column :label="t('Key')" min-width="180">
        <template #default="{ row }"><span class="mono">{{ row.namespace }}.{{ row.key }}</span></template>
      </el-table-column>
      <el-table-column :label="t('Type')" width="150"><template #default="{ row }"><span class="mono">{{ row.type }}</span></template></el-table-column>
      <el-table-column :label="t('Value')" min-width="220">
        <template #default="{ row }"><span class="value">{{ display(row) }}</span></template>
      </el-table-column>
      <el-table-column :label="t('Updated')" width="160"><template #default="{ row }">{{ fmtDate(row.updatedAt) }}</template></el-table-column>
      <el-table-column v-if="editable" width="120">
        <template #default="{ row }">
          <el-button link @click="edit(row)">{{ t('Edit') }}</el-button>
          <el-popconfirm :title="t('Delete this metafield?')" @confirm="remove(row)">
            <template #reference><el-button link type="danger">{{ t('Delete') }}</el-button></template>
          </el-popconfirm>
        </template>
      </el-table-column>
    </el-table>
    <el-button v-if="editable" style="margin-top: 12px" @click="edit()">{{ t('Add metafield') }}</el-button>

    <el-dialog v-model="open" :title="form.id ? t('Edit metafield') : t('Add metafield')" width="560px" append-to-body>
      <el-form label-width="110px">
        <el-form-item :label="t('Namespace')" required>
          <el-input v-model="form.namespace" :disabled="!!form.id" placeholder="custom" />
        </el-form-item>
        <el-form-item :label="t('Key')" required>
          <el-input v-model="form.key" :disabled="!!form.id" placeholder="care_guide" />
          <div class="muted help">{{ t('Lowercase letters, digits, _ and -; 2-64 characters') }}</div>
        </el-form-item>
        <el-form-item :label="t('Type')">
          <el-select v-model="form.type" style="width: 220px">
            <el-option v-for="ty in TYPES" :key="ty" :label="ty" :value="ty" />
          </el-select>
        </el-form-item>
        <el-form-item :label="t('Value')">
          <el-switch v-if="form.type === 'boolean'" v-model="form.bool" />
          <el-date-picker v-else-if="form.type === 'date'" v-model="form.text" type="date" value-format="YYYY-MM-DD" />
          <el-input
            v-else
            v-model="form.text"
            :type="['multi_line_text', 'json'].includes(form.type) ? 'textarea' : 'text'"
            :rows="form.type === 'json' ? 8 : 4"
            :class="{ mono: form.type === 'json' }"
          />
        </el-form-item>
      </el-form>
      <template #footer>
        <el-button @click="open = false">{{ t('Cancel') }}</el-button>
        <el-button type="primary" @click="save">{{ t('Save') }}</el-button>
      </template>
    </el-dialog>
  </div>
</template>

<style scoped>
.value {
  white-space: pre-wrap;
  word-break: break-word;
}
.help {
  font-size: 12px;
}
</style>
