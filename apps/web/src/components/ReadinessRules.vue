<script setup lang="ts">
import { computed, onMounted, ref } from 'vue';
import { ElMessage, ElMessageBox } from 'element-plus';
import { api } from '../api';
import { buildTree, loadCategories, type CategoryNode } from '../categories';
import { showError } from '../errors';
import { t } from '../i18n';
import { CHECKS, checkLabel, statusLabel } from '../readiness';
import { display } from '../format';
import { localeName } from '../locales';

/**
 * Readiness rules of one connection (v3.0): what a product needs before it is
 * pushed to this store. "Blocks sync" keeps it out of pushes; "Warning" only
 * flags it. A rule for a category replaces the general rule of the same check
 * for products in that category.
 */
const props = defineProps<{ connectionId: string; editable: boolean }>();
interface Row {
  check: string;
  severity: 'block' | 'warn';
  categoryId: string | null;
  params: { minLength?: number; min?: number; currency?: string; locales?: string[] };
  enabled: boolean;
}
const rows = ref<Row[]>([]);
const tree = ref<CategoryNode[]>([]);
const summary = ref<any>(null);
const saving = ref(false);
const dirty = ref(false);

async function load() {
  const [rules, cats, sum] = await Promise.all([
    api.get(`/channels/connections/${props.connectionId}/readiness-rules`),
    loadCategories(),
    api.get('/readiness/summary').catch(() => []),
  ]);
  rows.value = rules.map((r: any) => ({ check: r.check, severity: r.severity, categoryId: r.categoryId, params: { ...r.params }, enabled: r.enabled }));
  tree.value = buildTree(cats);
  summary.value = (sum as any[]).find((s) => s.connectionId === props.connectionId) ?? null;
  dirty.value = false;
}

const hasParam = (check: string) => ['description', 'images', 'completeness', 'price', 'translations'].includes(check);

function add() {
  rows.value.push({ check: 'barcode', severity: 'warn', categoryId: null, params: {}, enabled: true });
  dirty.value = true;
}

function remove(i: number) {
  rows.value.splice(i, 1);
  dirty.value = true;
}

async function save() {
  saving.value = true;
  try {
    const rules = rows.value.map((r) => ({
      check: r.check,
      severity: r.severity,
      categoryId: r.categoryId || null,
      enabled: r.enabled,
      params: Object.fromEntries(Object.entries(r.params).filter(([, v]) => v !== undefined && v !== null && v !== '' && !(Array.isArray(v) && !v.length))),
    }));
    await api.put(`/channels/connections/${props.connectionId}/readiness-rules`, { rules });
    ElMessage.success(t('Saved. Products are checked again against the new rules.'));
    await load();
  } catch (e) {
    showError(e);
  } finally {
    saving.value = false;
  }
}

async function reset() {
  try {
    await ElMessageBox.confirm(t('Replace these rules with the factory rules for this platform?'), t('Reset rules'), { type: 'warning' });
  } catch {
    return;
  }
  try {
    await api.post(`/channels/connections/${props.connectionId}/readiness-rules/reset`);
    await load();
  } catch (e) {
    showError(e);
  }
}

const productsLink = (status: string) => `/products?readinessConnectionId=${props.connectionId}&readiness=${status}`;
const summaryParts = computed(() => (summary.value ? (['blocked', 'warning', 'ready'] as const).map((s) => ({ s, n: summary.value[s] as number })) : []));

onMounted(load);
</script>

<template>
  <div>
    <p class="muted help">
      {{ t('What a product needs before it goes to this store. “Blocks sync” keeps the product out of pushes (it is listed in the job result with the reasons); “Warning” lets it through but marks it. A rule for a category replaces the general rule of the same check there.') }}
    </p>
    <div v-if="summaryParts.length" class="summary">
      <router-link v-for="p in summaryParts" :key="p.s" :to="productsLink(p.s)">
        <el-tag :type="p.s === 'blocked' ? 'danger' : p.s === 'warning' ? 'warning' : 'success'" effect="plain">{{ statusLabel(p.s) }}: {{ p.n }}</el-tag>
      </router-link>
    </div>
    <el-table :data="rows" size="small">
      <el-table-column :label="t('Check')" min-width="140">
        <template #default="{ row }">
          <el-select v-model="row.check" size="small" :disabled="!editable" @change="dirty = true">
            <el-option v-for="c in CHECKS" :key="c" :value="c" :label="checkLabel(c)" />
          </el-select>
        </template>
      </el-table-column>
      <el-table-column :label="t('Applies to')" min-width="150">
        <template #default="{ row }">
          <el-tree-select
            v-model="row.categoryId"
            :data="tree"
            :props="{ label: 'name', children: 'children' }"
            node-key="id"
            check-strictly
            clearable
            size="small"
            :placeholder="t('All products')"
            :disabled="!editable"
            @change="dirty = true"
          />
        </template>
      </el-table-column>
      <el-table-column :label="t('If missing')" width="130">
        <template #default="{ row }">
          <el-select v-model="row.severity" size="small" :disabled="!editable" @change="dirty = true">
            <el-option value="block" :label="t('Blocks sync')" />
            <el-option value="warn" :label="t('Warning')" />
          </el-select>
        </template>
      </el-table-column>
      <el-table-column :label="t('Setting')" width="130">
        <template #default="{ row }">
          <template v-if="hasParam(row.check)">
            <el-input-number v-if="row.check === 'description'" v-model="row.params.minLength" :min="1" size="small" controls-position="right" :placeholder="t('min. characters')" :disabled="!editable" style="width: 110px" @change="dirty = true" />
            <el-input-number v-else-if="row.check === 'images'" v-model="row.params.min" :min="1" :max="50" size="small" controls-position="right" :placeholder="t('min. images')" :disabled="!editable" style="width: 110px" @change="dirty = true" />
            <el-input-number v-else-if="row.check === 'completeness'" v-model="row.params.min" :min="1" :max="100" size="small" controls-position="right" placeholder="%" :disabled="!editable" style="width: 110px" @change="dirty = true" />
            <el-select
              v-else-if="row.check === 'translations'"
              v-model="row.params.locales"
              multiple
              collapse-tags
              size="small"
              :placeholder="t('all content languages')"
              :disabled="!editable"
              style="width: 180px"
              @change="dirty = true"
            >
              <el-option v-for="l in display.contentLocales" :key="l" :label="localeName(l)" :value="l" />
            </el-select>
            <el-input v-else v-model="row.params.currency" size="small" maxlength="3" :placeholder="t('store currency')" :disabled="!editable" style="width: 110px" @change="dirty = true" />
          </template>
        </template>
      </el-table-column>
      <el-table-column :label="t('On')" width="60">
        <template #default="{ row }"><el-switch v-model="row.enabled" size="small" :disabled="!editable" @change="dirty = true" /></template>
      </el-table-column>
      <el-table-column v-if="editable" width="50">
        <template #default="{ $index }"><el-button link type="danger" size="small" @click="remove($index)">✕</el-button></template>
      </el-table-column>
    </el-table>
    <div v-if="editable" class="actions">
      <el-button size="small" @click="add">{{ t('Add rule') }}</el-button>
      <el-button size="small" type="primary" :disabled="!dirty" :loading="saving" @click="save">{{ t('Save rules') }}</el-button>
      <el-button size="small" link @click="reset">{{ t('Reset to factory rules') }}</el-button>
    </div>
  </div>
</template>

<style scoped>
.help {
  font-size: 12px;
  line-height: 1.4;
}
.summary {
  display: flex;
  gap: 8px;
  margin-bottom: 8px;
}
.actions {
  display: flex;
  gap: 8px;
  margin-top: 8px;
  align-items: center;
}
</style>
