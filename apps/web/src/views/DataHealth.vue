<script setup lang="ts">
import { computed, onMounted, ref } from 'vue';
import { ElMessage, ElMessageBox } from 'element-plus';
import { api } from '../api';
import { showError } from '../errors';
import { fmtDate } from '../format';
import { t } from '../i18n';
import { can } from '../session';
import { statusLabel } from '../readiness';

/**
 * Data health (v3.0): scan the library for duplicate barcodes, unused media,
 * stale drafts, zero prices and products without a category. Report only;
 * the two safe clean-ups run after confirmation, each item audited.
 */
const report = ref<any>(null);
const readiness = ref<any[]>([]);
const loading = ref(false);
const staleDays = ref(90);
const pickedMedia = ref<any[]>([]);
const pickedDrafts = ref<any[]>([]);

async function scan() {
  loading.value = true;
  try {
    [report.value, readiness.value] = await Promise.all([api.get('/quality/health', { staleDraftDays: staleDays.value }), api.get('/readiness/summary').catch(() => [])]);
  } catch (e) {
    showError(e);
  } finally {
    loading.value = false;
  }
}

const sections = computed(() =>
  report.value
    ? [
        { key: 'duplicateBarcodes', label: t('Duplicate barcodes'), n: report.value.duplicateBarcodes.total },
        { key: 'badPrices', label: t('Prices of zero or below'), n: report.value.badPrices.total },
        { key: 'uncategorized', label: t('Products without a category'), n: report.value.uncategorized.total },
        { key: 'orphanMedia', label: t('Unused media'), n: report.value.orphanMedia.total },
        { key: 'staleDrafts', label: t('Drafts not touched for {n} days', { n: report.value.staleDrafts.days }), n: report.value.staleDrafts.total },
      ]
    : [],
);

async function fix(action: 'archive_media' | 'archive_drafts', items: any[]) {
  const message =
    action === 'archive_media'
      ? t('Archive {n} unused media files? They disappear from the media library; files are kept.', { n: items.length })
      : t('Archive {n} drafts that were never published? They can be restored from the product list (status Archived).', { n: items.length });
  try {
    await ElMessageBox.confirm(message, t('Confirm clean-up'), { type: 'warning', confirmButtonText: t('Archive') });
  } catch {
    return;
  }
  try {
    const r = await api.post('/quality/fixes', { action, ids: items.map((i) => i.id), staleDraftDays: staleDays.value });
    ElMessage.success(r.skipped.length ? t('{n} archived, {m} skipped (changed meanwhile)', { n: r.done, m: r.skipped.length }) : t('{n} archived', { n: r.done }));
    await scan();
  } catch (e) {
    showError(e);
  }
}

const kb = (n: number) => `${Math.max(1, Math.round(n / 1024))} KB`;

onMounted(scan);
</script>

<template>
  <div>
    <div class="page-header">
      <h2>{{ t('Data health') }}</h2>
      <div class="toolbar">
        <span class="muted">{{ t('Stale draft after') }}</span>
        <el-input-number v-model="staleDays" :min="1" :max="3650" size="small" style="width: 110px" />
        <span class="muted">{{ t('days') }}</span>
        <el-button type="primary" :loading="loading" @click="scan">{{ t('Scan again') }}</el-button>
      </div>
    </div>
    <p class="muted">{{ t('A check of the whole library. Nothing is changed by scanning; clean-ups below run only when you confirm them, and each is recorded in the audit log.') }}</p>

    <el-card v-if="readiness.length" shadow="never" :header="t('Channel readiness')" style="margin-bottom: 16px">
      <div v-for="r in readiness" :key="r.connectionId" class="readiness-row">
        <b>{{ r.connectionName }}</b>
        <router-link v-for="s in ['blocked', 'warning', 'ready']" :key="s" :to="`/products?readinessConnectionId=${r.connectionId}&readiness=${s}`">
          <el-tag :type="s === 'blocked' ? 'danger' : s === 'warning' ? 'warning' : 'success'" effect="plain">{{ statusLabel(s) }}: {{ r[s] }}</el-tag>
        </router-link>
      </div>
    </el-card>

    <div v-if="report" v-loading="loading">
      <div class="tiles">
        <el-card v-for="s in sections" :key="s.key" shadow="never" class="tile" :class="{ ok: !s.n }">
          <div class="tile-n">{{ s.n }}</div>
          <div class="muted">{{ s.label }}</div>
        </el-card>
      </div>

      <el-card v-if="report.duplicateBarcodes.total" shadow="never" :header="t('Duplicate barcodes')" class="section">
        <p class="muted">{{ t('The same barcode on more than one SKU: stores and scanners cannot tell them apart. Open the products and correct the barcodes.') }}</p>
        <el-table :data="report.duplicateBarcodes.items" size="small">
          <el-table-column :label="t('Barcode')" width="180"><template #default="{ row }"><span class="mono">{{ row.barcode }}</span></template></el-table-column>
          <el-table-column :label="t('Used by')">
            <template #default="{ row }">
              <router-link v-for="v in row.variants" :key="v.sku" :to="`/products/${v.productId}`" class="item">{{ v.sku }} ({{ v.productCode }})</router-link>
            </template>
          </el-table-column>
        </el-table>
      </el-card>

      <el-card v-if="report.badPrices.total" shadow="never" :header="t('Prices of zero or below')" class="section">
        <el-table :data="report.badPrices.items" size="small">
          <el-table-column :label="t('SKU')"><template #default="{ row }"><router-link :to="`/products/${row.productId}`" class="mono">{{ row.sku }}</router-link></template></el-table-column>
          <el-table-column :label="t('Currency')" prop="currency" width="100" />
          <el-table-column :label="t('Amount')" prop="amount" width="120" />
        </el-table>
      </el-card>

      <el-card v-if="report.uncategorized.total" shadow="never" :header="t('Products without a category')" class="section">
        <p class="muted">{{ t('Select them in the product list and use Batch edit to give them a category.') }}</p>
        <router-link v-for="p in report.uncategorized.items" :key="p.id" :to="`/products/${p.id}`" class="item mono">{{ p.code }}</router-link>
        <span v-if="report.uncategorized.total > report.uncategorized.items.length" class="muted">… +{{ report.uncategorized.total - report.uncategorized.items.length }}</span>
      </el-card>

      <el-card v-if="report.orphanMedia.total" shadow="never" :header="t('Unused media')" class="section">
        <p class="muted">{{ t('Files no product, variant or collection uses.') }}</p>
        <el-table :data="report.orphanMedia.items" size="small" @selection-change="(r: any[]) => (pickedMedia = r)">
          <el-table-column v-if="can('catalog.write')" type="selection" width="40" />
          <el-table-column :label="t('File')" prop="filename" />
          <el-table-column :label="t('Size')" width="100"><template #default="{ row }">{{ kb(row.sizeBytes) }}</template></el-table-column>
          <el-table-column :label="t('Uploaded')" width="160"><template #default="{ row }">{{ fmtDate(row.createdAt) }}</template></el-table-column>
        </el-table>
        <el-button v-if="can('catalog.write')" size="small" type="warning" plain :disabled="!pickedMedia.length" style="margin-top: 8px" @click="fix('archive_media', pickedMedia)">
          {{ t('Archive {n} selected', { n: pickedMedia.length }) }}
        </el-button>
      </el-card>

      <el-card v-if="report.staleDrafts.total" shadow="never" :header="t('Drafts not touched for {n} days', { n: report.staleDrafts.days })" class="section">
        <el-table :data="report.staleDrafts.items" size="small" @selection-change="(r: any[]) => (pickedDrafts = r)">
          <el-table-column v-if="can('catalog.write')" type="selection" width="40" />
          <el-table-column :label="t('Code')" width="160"><template #default="{ row }"><router-link :to="`/products/${row.id}`" class="mono">{{ row.code }}</router-link></template></el-table-column>
          <el-table-column :label="t('Name')" prop="name" />
          <el-table-column :label="t('Updated')" width="160"><template #default="{ row }">{{ fmtDate(row.updatedAt) }}</template></el-table-column>
        </el-table>
        <el-button v-if="can('catalog.write')" size="small" type="warning" plain :disabled="!pickedDrafts.length" style="margin-top: 8px" @click="fix('archive_drafts', pickedDrafts)">
          {{ t('Archive {n} selected', { n: pickedDrafts.length }) }}
        </el-button>
      </el-card>

      <el-empty v-if="sections.every((s) => !s.n)" :description="t('No problems found.')" :image-size="80" />
      <p class="muted">{{ t('Scanned {at}', { at: fmtDate(report.scannedAt) }) }}</p>
    </div>
  </div>
</template>

<style scoped>
.tiles {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(170px, 1fr));
  gap: 12px;
  margin-bottom: 16px;
}
.tile-n {
  font-size: 26px;
  font-weight: 600;
  color: #e6a23c;
}
.tile.ok .tile-n {
  color: #67c23a;
}
.section {
  margin-bottom: 16px;
}
.item {
  display: inline-block;
  margin: 0 10px 4px 0;
}
.readiness-row {
  display: flex;
  gap: 8px;
  align-items: center;
  margin-bottom: 6px;
}
</style>
