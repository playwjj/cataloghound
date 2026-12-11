<script setup lang="ts">
import { computed, onMounted, reactive, ref } from 'vue';
import { useRouter } from 'vue-router';
import { ElMessage } from 'element-plus';
import { api, errorText } from '../api';
import { showError } from '../errors';
import { buildTree, loadCategories, type CategoryNode } from '../categories';
import { t } from '../i18n';
import { can } from '../session';
import JobDrawer from '../components/JobDrawer.vue';

type Entity = 'products' | 'inventory' | 'prices' | 'orders' | 'tracking' | 'shipments';

const ENTITIES: Array<{ value: Entity; label: string; read?: string; write?: string }> = [
  { value: 'products', label: 'Products', read: 'catalog.read', write: 'catalog.write' },
  { value: 'inventory', label: 'Inventory', read: 'inventory.read', write: 'inventory.write' },
  { value: 'prices', label: 'Prices', read: 'catalog.read', write: 'pricing.write' },
  { value: 'orders', label: 'Orders', write: 'orders.fulfill' },
  { value: 'tracking', label: 'Tracking numbers', write: 'orders.fulfill' },
  { value: 'shipments', label: 'Orders to ship', read: 'orders.read' },
];

const COLUMNS: Record<Entity, Array<[string, string]>> = {
  products: [
    ['product_code', 'Required. Groups rows into one product'],
    ['name', 'Required for new products'],
    ['brand, category_code, description', 'Optional'],
    ['sku', 'One row per variant; empty for a product without variants'],
    ['variant_title, barcode, weight_grams', 'Optional variant fields'],
    ['price, compare_at_price', 'Optional; in the library default currency'],
    ['option:<Name>', 'Variant option value, e.g. option:Size'],
    ['attr:<code>', 'Attribute value; multi-select a|b, measure "12.5 kg", boolean true/false'],
    ['seo_title, seo_description', 'Optional SEO fields'],
    ['name@<lang>, description@<lang>, seo_title@<lang>, seo_description@<lang>', 'Translation for a content language, e.g. name@fr; empty cells leave the translation unchanged'],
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
  orders: [
    ['order_number, sku, quantity', 'Required; one row per order line, rows with the same order number form one order'],
    ['placed_at, currency, price', 'Optional; price defaults to the library price'],
    ['customer_name, email, phone, ship_name, address1, city, zip, country, note', 'Optional shipping and buyer details'],
    ['location_code', 'Optional warehouse to reserve stock in'],
  ],
  tracking: [
    ['order_number', 'Required; add store when the same number exists in several stores'],
    ['sku, quantity', 'Optional; without them the whole rest of the order ships'],
    ['tracking_company, tracking_number, tracking_url', 'What the buyer sees'],
  ],
  shipments: [],
};

const importable = ENTITIES.filter((e) => e.write && can(e.write));
const exportable = ENTITIES.filter((e) => e.read && can(e.read));

const router = useRouter();
const imp = reactive({ entity: (importable[0]?.value ?? 'products') as Entity, source: 'file' as 'file' | 'paste', text: '' });
const file = ref<File | null>(null);
const uploadRef = ref();
const exp = reactive({
  entity: (exportable[0]?.value ?? 'products') as Entity,
  status: '',
  categoryId: '',
  collectionId: '',
  locationId: '',
  connectionId: '',
  currency: '',
  format: 'xlsx',
  template: 'generic',
});
const collections = ref<any[]>([]);
const connections = ref<any[]>([]);
const busy = ref(false);
const openId = ref<string | null>(null);
const tree = ref<CategoryNode[]>([]);
const locations = ref<any[]>([]);

const columns = computed(() => COLUMNS[imp.entity]);

function onFile(f: { raw: File }) {
  file.value = f.raw;
}

/** Upload or paste a table; mapping, checking and fixing happen on the session page. */
async function startImport() {
  busy.value = true;
  try {
    let session;
    if (imp.source === 'paste') {
      if (!imp.text.trim()) return ElMessage.warning(t('Paste some rows first, with the header row'));
      session = await api.post('/imports/sessions/paste', { entity: imp.entity, text: imp.text });
    } else {
      if (!file.value) return ElMessage.warning(t('Choose a file first'));
      const form = new FormData();
      form.append('entity', imp.entity);
      form.append('file', file.value);
      session = await api.post('/imports/sessions', form);
    }
    router.push(`/import-export/sessions/${session.id}`);
  } catch (e) {
    showError(e);
  } finally {
    busy.value = false;
  }
}

async function startExport() {
  const filters: Record<string, string> =
    exp.entity === 'products'
      ? { status: exp.status, categoryId: exp.categoryId, collectionId: exp.collectionId }
      : exp.entity === 'inventory'
        ? { locationId: exp.locationId }
        : exp.entity === 'shipments'
          ? { connectionId: exp.connectionId }
          : { currency: exp.currency };
  busy.value = true;
  try {
    const template = exp.entity === 'products' ? exp.template : 'generic';
    const job = await api.post('/exports', {
      entity: exp.entity,
      format: template === 'generic' ? exp.format : 'csv',
      ...(template !== 'generic' && { template, ...(exp.currency && { currency: exp.currency }) }),
      filters: Object.fromEntries(Object.entries(filters).filter(([, v]) => v)),
    });
    openId.value = job.id;
  } catch (e) {
    showError(e);
  } finally {
    busy.value = false;
  }
}

onMounted(async () => {
  if (can('catalog.read')) tree.value = buildTree(await loadCategories());
  if (can('inventory.read')) locations.value = await api.getAll('/locations');
  if (can('collections.read')) collections.value = await api.getAll('/collections');
  if (can('orders.read')) connections.value = await api.getAll('/channels/connections').catch(() => []);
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
        <el-card shadow="never" :header="t('Import a table')">
          <el-empty v-if="!importable.length" :description="t('You have no permission to import data')" />
          <el-form v-else label-width="110px">
            <el-form-item :label="t('Data')">
              <el-radio-group v-model="imp.entity">
                <el-radio-button v-for="e in importable" :key="e.value" :value="e.value">{{ t(e.label) }}</el-radio-button>
              </el-radio-group>
            </el-form-item>
            <el-form-item :label="t('From')">
              <el-radio-group v-model="imp.source">
                <el-radio value="file">{{ t('A file (.xlsx or .csv)') }}</el-radio>
                <el-radio value="paste">{{ t('Paste from Excel') }}</el-radio>
              </el-radio-group>
            </el-form-item>
            <el-form-item v-if="imp.source === 'paste'" :label="t('Cells')">
              <el-input v-model="imp.text" type="textarea" :rows="8" :placeholder="t('Copy the cells in Excel or Google Sheets, header row included, and paste them here')" />
            </el-form-item>
            <el-form-item v-else :label="t('File')">
              <el-upload
                ref="uploadRef"
                drag
                :auto-upload="false"
                :limit="1"
                accept=".xlsx,.csv,.tsv,.txt"
                :on-change="onFile"
                :on-remove="() => (file = null)"
                style="width: 100%"
              >
                <div>{{ t('Drop an .xlsx or .csv file here or click to choose (max 20 MB / 50,000 rows)') }}</div>
              </el-upload>
            </el-form-item>
            <el-form-item>
              <el-button type="primary" :loading="busy" @click="startImport">{{ t('Next: map columns') }}</el-button>
            </el-form-item>
            <p class="muted">{{ t('Your columns do not need to match ours: you map them on the next page (or reuse a saved template), check every row and fix mistakes before anything is saved.') }}</p>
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
        <el-card shadow="never" :header="t('Export')">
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
              <el-form-item :label="t('Format')">
                <el-select v-model="exp.template" style="width: 260px">
                  <el-option value="generic" :label="t('CatalogHound columns')" />
                  <el-option value="shopify" :label="t('Shopify product CSV')" />
                  <el-option value="woocommerce" :label="t('WooCommerce product CSV')" />
                </el-select>
              </el-form-item>
              <el-form-item v-if="exp.template !== 'generic'" :label="t('Price currency')">
                <el-input v-model="exp.currency" maxlength="3" :placeholder="t('Library default')" style="width: 120px" />
              </el-form-item>
              <el-form-item v-if="collections.length" :label="t('Collection')">
                <el-select v-model="exp.collectionId" clearable filterable :placeholder="t('All products')" style="width: 200px">
                  <el-option v-for="c in collections" :key="c.id" :label="c.title" :value="c.id" />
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
            <el-form-item v-else-if="exp.entity === 'shipments'" :label="t('Store')">
              <el-select v-model="exp.connectionId" clearable :placeholder="t('All stores')" style="width: 200px">
                <el-option v-for="c in connections" :key="c.id" :label="c.name" :value="c.id" />
              </el-select>
            </el-form-item>
            <el-form-item v-else-if="exp.entity === 'inventory'" :label="t('Location')">
              <el-select v-model="exp.locationId" clearable :placeholder="t('All locations')" style="width: 200px">
                <el-option v-for="l in locations" :key="l.id" :label="`${l.code} · ${l.name}`" :value="l.id" />
              </el-select>
            </el-form-item>
            <el-form-item v-else :label="t('Currency')">
              <el-input v-model="exp.currency" maxlength="3" :placeholder="t('All')" style="width: 100px" />
            </el-form-item>
            <el-form-item v-if="exp.entity !== 'products' || exp.template === 'generic'" :label="t('File type')">
              <el-radio-group v-model="exp.format">
                <el-radio value="xlsx">{{ t('Excel (.xlsx)') }}</el-radio>
                <el-radio value="csv">CSV</el-radio>
              </el-radio-group>
            </el-form-item>
            <el-form-item>
              <el-button type="primary" :loading="busy" @click="startExport">{{ t('Export') }}</el-button>
            </el-form-item>
          </el-form>
          <p class="muted">{{ t('Exports run in the background; the file can be downloaded from the job when it is done.') }}</p>
        </el-card>
      </el-col>
    </el-row>
    <JobDrawer :job-id="openId" @close="openId = null" @open="(id: string) => (openId = id)" />
  </div>
</template>
