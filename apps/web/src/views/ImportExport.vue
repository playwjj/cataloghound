<script setup lang="ts">
import { computed, onMounted, reactive, ref } from 'vue';
import { ElMessage } from 'element-plus';
import { api, errorText } from '../api';
import { buildTree, loadCategories, type CategoryNode } from '../categories';
import { t } from '../i18n';
import { can } from '../session';
import JobDrawer from '../components/JobDrawer.vue';

type Entity = 'products' | 'inventory' | 'prices';

const ENTITIES: Array<{ value: Entity; label: string; read: string; write: string }> = [
  { value: 'products', label: 'Products', read: 'catalog.read', write: 'catalog.write' },
  { value: 'inventory', label: 'Inventory', read: 'inventory.read', write: 'inventory.write' },
  { value: 'prices', label: 'Prices', read: 'catalog.read', write: 'pricing.write' },
];

const COLUMNS: Record<Entity, Array<[string, string]>> = {
  products: [
    ['product_code', 'Required. Groups rows into one product'],
    ['name', 'Required for new products'],
    ['brand, category_code, description', 'Optional'],
    ['sku', 'One row per variant; empty for a product without variants'],
    ['variant_title, barcode, weight_grams', 'Optional variant fields'],
    ['option:<Name>', 'Variant option value, e.g. option:Size'],
    ['attr:<code>', 'Attribute value; multi-select a|b, measure "12.5 kg", boolean true/false'],
  ],
  inventory: [
    ['sku, location_code', 'Required'],
    ['quantity (or on_hand)', 'Required integer'],
    ['action', 'Default count (quantity = counted on hand); or receive, adjust, hold…'],
    ['reason, note', 'Optional'],
  ],
  prices: [
    ['sku, currency, amount', 'Required; amount as a decimal such as 19.99'],
    ['compare_at_amount', 'Optional; must be greater than amount'],
  ],
};

const importable = ENTITIES.filter((e) => can(e.write));
const exportable = ENTITIES.filter((e) => can(e.read));

const imp = reactive({ entity: (importable[0]?.value ?? 'products') as Entity, mode: 'upsert', dryRun: true });
const file = ref<File | null>(null);
const uploadRef = ref();
const exp = reactive({ entity: (exportable[0]?.value ?? 'products') as Entity, status: '', categoryId: '', locationId: '', currency: '' });
const busy = ref(false);
const openId = ref<string | null>(null);
const tree = ref<CategoryNode[]>([]);
const locations = ref<any[]>([]);

const columns = computed(() => COLUMNS[imp.entity]);

function onFile(f: { raw: File }) {
  file.value = f.raw;
}

async function startImport() {
  if (!file.value) return ElMessage.warning(t('Choose a CSV file first'));
  const form = new FormData();
  form.append('entity', imp.entity);
  if (imp.entity === 'products') form.append('mode', imp.mode);
  form.append('dryRun', String(imp.dryRun));
  form.append('file', file.value);
  busy.value = true;
  try {
    const job = await api.post('/imports', form);
    openId.value = job.id;
    file.value = null;
    uploadRef.value?.clearFiles();
  } catch (e) {
    ElMessage.error(errorText(e));
  } finally {
    busy.value = false;
  }
}

async function startExport() {
  const filters: Record<string, string> =
    exp.entity === 'products'
      ? { status: exp.status, categoryId: exp.categoryId }
      : exp.entity === 'inventory'
        ? { locationId: exp.locationId }
        : { currency: exp.currency };
  busy.value = true;
  try {
    const job = await api.post('/exports', {
      entity: exp.entity,
      filters: Object.fromEntries(Object.entries(filters).filter(([, v]) => v)),
    });
    openId.value = job.id;
  } catch (e) {
    ElMessage.error(errorText(e));
  } finally {
    busy.value = false;
  }
}

onMounted(async () => {
  if (can('catalog.read')) tree.value = buildTree(await loadCategories());
  if (can('inventory.read')) locations.value = await api.getAll('/locations');
});
</script>

<template>
  <div>
    <div class="page-header">
      <h2>{{ t('Import / Export') }}</h2>
      <div class="toolbar">
        <router-link to="/jobs"><el-button>{{ t('All jobs') }}</el-button></router-link>
      </div>
    </div>
    <el-row :gutter="16">
      <el-col :md="14" :sm="24">
        <el-card shadow="never" :header="t('Import CSV')">
          <el-empty v-if="!importable.length" :description="t('You have no permission to import data')" />
          <el-form v-else label-width="110px">
            <el-form-item :label="t('Data')">
              <el-radio-group v-model="imp.entity">
                <el-radio-button v-for="e in importable" :key="e.value" :value="e.value">{{ t(e.label) }}</el-radio-button>
              </el-radio-group>
            </el-form-item>
            <el-form-item v-if="imp.entity === 'products'" :label="t('Mode')">
              <el-select v-model="imp.mode" style="width: 260px">
                <el-option :label="t('Create and update')" value="upsert" />
                <el-option :label="t('Create new products only')" value="create_only" />
                <el-option :label="t('Update existing products only')" value="update_only" />
              </el-select>
            </el-form-item>
            <el-form-item :label="t('File')">
              <el-upload
                ref="uploadRef"
                drag
                :auto-upload="false"
                :limit="1"
                accept=".csv,text/csv"
                :on-change="onFile"
                :on-remove="() => (file = null)"
                style="width: 100%"
              >
                <div>{{ t('Drop a CSV file here or click to choose (UTF-8, max 20 MB / 50,000 rows)') }}</div>
              </el-upload>
            </el-form-item>
            <el-form-item>
              <el-checkbox v-model="imp.dryRun">{{ t('Dry run: validate and report only, save nothing') }}</el-checkbox>
            </el-form-item>
            <el-form-item>
              <el-button type="primary" :loading="busy" @click="startImport">
                {{ imp.dryRun ? t('Validate') : t('Import') }}
              </el-button>
            </el-form-item>
          </el-form>
          <el-divider />
          <h4>{{ t('Columns') }}</h4>
          <el-table :data="columns" size="small">
            <el-table-column :label="t('Column')" width="260"><template #default="{ row }"><span class="mono">{{ row[0] }}</span></template></el-table-column>
            <el-table-column :label="t('Description')"><template #default="{ row }">{{ t(row[1]) }}</template></el-table-column>
          </el-table>
          <p class="muted">
            {{ t('Empty cells leave existing values unchanged. Product imports change drafts only; publish afterwards. Tip: export first and use the file as a template.') }}
          </p>
        </el-card>
      </el-col>
      <el-col :md="10" :sm="24">
        <el-card shadow="never" :header="t('Export CSV')">
          <el-empty v-if="!exportable.length" :description="t('You have no permission to export data')" />
          <el-form v-else label-width="100px">
            <el-form-item :label="t('Data')">
              <el-radio-group v-model="exp.entity">
                <el-radio-button v-for="e in exportable" :key="e.value" :value="e.value">{{ t(e.label) }}</el-radio-button>
              </el-radio-group>
            </el-form-item>
            <template v-if="exp.entity === 'products'">
              <el-form-item :label="t('Status')">
                <el-select v-model="exp.status" clearable :placeholder="t('All but archived')" style="width: 200px">
                  <el-option :label="t('Draft')" value="draft" />
                  <el-option :label="t('Published')" value="published" />
                  <el-option :label="t('Archived')" value="archived" />
                </el-select>
              </el-form-item>
              <el-form-item :label="t('Category')">
                <el-tree-select
                  v-model="exp.categoryId"
                  :data="tree"
                  :props="{ label: 'name', children: 'children' }"
                  node-key="id"
                  check-strictly
                  clearable
                  :placeholder="t('All categories')"
                  style="width: 200px"
                />
              </el-form-item>
            </template>
            <el-form-item v-else-if="exp.entity === 'inventory'" :label="t('Location')">
              <el-select v-model="exp.locationId" clearable :placeholder="t('All locations')" style="width: 200px">
                <el-option v-for="l in locations" :key="l.id" :label="`${l.code} · ${l.name}`" :value="l.id" />
              </el-select>
            </el-form-item>
            <el-form-item v-else :label="t('Currency')">
              <el-input v-model="exp.currency" maxlength="3" :placeholder="t('All')" style="width: 100px" />
            </el-form-item>
            <el-form-item>
              <el-button type="primary" :loading="busy" @click="startExport">{{ t('Export') }}</el-button>
            </el-form-item>
          </el-form>
          <p class="muted">{{ t('Exports run in the background; the file can be downloaded from the job when it is done.') }}</p>
        </el-card>
      </el-col>
    </el-row>
    <JobDrawer :job-id="openId" @close="openId = null" />
  </div>
</template>
