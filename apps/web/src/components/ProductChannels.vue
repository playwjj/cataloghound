<script setup lang="ts">
import { onMounted, ref } from 'vue';
import { ElMessage } from 'element-plus';
import { api, errorText } from '../api';
import { showError } from '../errors';
import { fmtDate } from '../format';
import { t } from '../i18n';
import JobDrawer from './JobDrawer.vue';

const props = defineProps<{ productId: string; published: boolean; currentVersion: number | null }>();
const rows = ref<any[]>([]);
const busy = ref('');
const openJob = ref<string | null>(null);

async function load() {
  rows.value = await api.get(`/products/${props.productId}/channels`);
}

async function push(r: any) {
  busy.value = r.connection.id;
  try {
    const job = await api.post(`/channels/connections/${r.connection.id}/sync/products`, { productIds: [props.productId] });
    openJob.value = job.id;
  } catch (e) {
    showError(e);
  } finally {
    busy.value = '';
  }
}

onMounted(load);
</script>

<template>
  <div>
    <el-empty v-if="!rows.length" :description="t('No stores connected yet')" :image-size="60" />
    <el-table v-else :data="rows">
      <el-table-column :label="t('Store')" min-width="160">
        <template #default="{ row }">
          <b>{{ row.connection.name }}</b>
          <el-tag v-if="row.connection.status !== 'active'" type="warning" size="small" style="margin-left: 4px">{{ t('Disabled') }}</el-tag>
        </template>
      </el-table-column>
      <el-table-column :label="t('Status')" min-width="220">
        <template #default="{ row }">
          <template v-if="row.externalId">
            <el-tag v-if="row.pushedVersion && currentVersion && row.pushedVersion < currentVersion" type="warning" size="small">
              {{ t('v{n} in store, newer version not sent', { n: row.pushedVersion }) }}
            </el-tag>
            <el-tag v-else type="success" size="small">{{ row.pushedVersion ? t('In sync (v{n})', { n: row.pushedVersion }) : t('Linked') }}</el-tag>
            <div class="muted mono">{{ row.externalId }}</div>
          </template>
          <span v-else class="muted">{{ t('Not in this store') }}</span>
          <div v-if="row.lastError" class="error">{{ row.lastError }}</div>
        </template>
      </el-table-column>
      <el-table-column :label="t('Last push')" width="160">
        <template #default="{ row }">{{ row.pushedAt ? fmtDate(row.pushedAt) : '—' }}</template>
      </el-table-column>
      <el-table-column :label="t('Conflicts')" min-width="140">
        <template #default="{ row }">
          <el-button
            v-if="row.openConflicts"
            link
            type="danger"
            @click="$router.push({ path: '/sync/conflicts', query: { productId: props.productId, connectionId: row.connection.id } })"
          >
            {{ t('{n} open conflicts', { n: row.openConflicts }) }}
          </el-button>
          <span v-else class="muted">0</span>
        </template>
      </el-table-column>
      <el-table-column width="140">
        <template #default="{ row }">
          <el-button v-if="row.canPush" link :disabled="!published" :loading="busy === row.connection.id" @click="push(row)">
            {{ t('Push now') }}
          </el-button>
        </template>
      </el-table-column>
    </el-table>
    <p v-if="!published" class="muted">{{ t('Only published versions are sent to stores. Publish the product first.') }}</p>
    <JobDrawer :job-id="openJob" @close="(openJob = null), load()" />
  </div>
</template>

<style scoped>
.error {
  color: var(--el-color-danger);
  font-size: 12px;
}
</style>
