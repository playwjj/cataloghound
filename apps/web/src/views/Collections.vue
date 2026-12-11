<script setup lang="ts">
import { onMounted, reactive, ref } from 'vue';
import { useRouter } from 'vue-router';
import { ElMessage } from 'element-plus';
import { api, errorText, type Page } from '../api';
import { showError } from '../errors';
import { MODE_TAG, modeLabel } from '../collections';
import { fmtDate } from '../format';
import { t } from '../i18n';
import { can } from '../session';

const router = useRouter();
const write = can('collections.write');
const q = reactive({ q: '', status: 'active', membershipMode: '', page: 1, pageSize: 20 });
const page = ref<Page<any>>({ data: [], page: 1, pageSize: 20, total: 0 });
const createOpen = ref(false);
const form = reactive({ code: '', title: '', membershipMode: 'manual' });

async function load() {
  page.value = await api.get('/collections', q);
}
function search() {
  q.page = 1;
  load();
}

async function create() {
  try {
    const body =
      form.membershipMode === 'rule'
        ? { ...form, matchMode: 'all', rules: [{ field: 'title', operator: 'contains', value: form.title }] }
        : form;
    const c = await api.post('/collections', body);
    createOpen.value = false;
    router.push(`/collections/${c.id}`);
  } catch (e) {
    showError(e);
  }
}

onMounted(load);
</script>

<template>
  <div>
    <div class="page-header">
      <h2>{{ t('Collections') }}</h2>
      <div class="toolbar">
        <el-input v-model="q.q" :placeholder="t('Search name or code')" clearable style="width: 220px" @change="search" />
        <el-select v-model="q.membershipMode" clearable :placeholder="t('Membership')" style="width: 140px" @change="search">
          <el-option value="manual" :label="t('Manual list')" />
          <el-option value="rule" :label="t('Rules')" />
        </el-select>
        <el-radio-group v-model="q.status" @change="search">
          <el-radio-button value="active">{{ t('Active') }}</el-radio-button>
          <el-radio-button value="archived">{{ t('Archived') }}</el-radio-button>
        </el-radio-group>
        <el-button v-if="write" type="primary" @click="createOpen = true">{{ t('New collection') }}</el-button>
      </div>
    </div>
    <el-card shadow="never">
      <p class="muted">
        {{ t('Collections group products for selling and promotion (a product can be in many). They are defined here once and synced to the stores you choose; categories stay separate.') }}
      </p>
      <el-table :data="page.data" @row-click="(r: any) => router.push(`/collections/${r.id}`)" class="clickable">
        <template #empty>
          <el-empty :description="t('No collections yet. A collection groups products for a store - by hand, or by rules that keep it up to date.')" :image-size="70"><el-button v-if="write" type="primary" @click="createOpen = true">{{ t('New collection') }}</el-button></el-empty>
        </template>
        <el-table-column :label="t('Collection')" min-width="200">
          <template #default="{ row }">
            <b>{{ row.title }}</b>
            <div class="muted mono">{{ row.code }}</div>
          </template>
        </el-table-column>
        <el-table-column :label="t('Membership')" width="130">
          <template #default="{ row }">
            <el-tag size="small" :type="row.membershipMode === 'rule' ? 'success' : 'info'">
              {{ row.membershipMode === 'rule' ? t('Rules') : t('Manual list') }}
            </el-tag>
          </template>
        </el-table-column>
        <el-table-column :label="t('Products')" width="100" prop="memberCount" />
        <el-table-column :label="t('Stores')" min-width="220">
          <template #default="{ row }">
            <span v-if="!row.channels.length" class="muted">{{ t('Library only') }}</span>
            <el-tooltip v-for="ch in row.channels" :key="ch.connectionId" :content="ch.lastError || ch.syncModeReason || modeLabel(ch.syncMode)">
              <el-tag size="small" :type="ch.openConflicts || ch.lastError ? 'danger' : MODE_TAG[ch.syncMode]" class="store-tag">
                {{ ch.connectionName }} · {{ ch.openConflicts ? t('{n} conflicts', { n: ch.openConflicts }) : modeLabel(ch.syncMode) }}
              </el-tag>
            </el-tooltip>
          </template>
        </el-table-column>
        <el-table-column :label="t('Updated')" width="160"><template #default="{ row }">{{ fmtDate(row.updatedAt) }}</template></el-table-column>
      </el-table>
      <div class="pager">
        <el-pagination v-model:current-page="q.page" :page-size="q.pageSize" :total="page.total" layout="total, prev, pager, next" @current-change="load" />
      </div>
    </el-card>

    <el-dialog v-model="createOpen" :title="t('New collection')" width="480px">
      <el-form label-width="110px">
        <el-form-item :label="t('Code')" required>
          <el-input v-model="form.code" :placeholder="t('Unique, cannot be changed later')" />
        </el-form-item>
        <el-form-item :label="t('Name')" required><el-input v-model="form.title" /></el-form-item>
        <el-form-item :label="t('Membership')">
          <el-radio-group v-model="form.membershipMode">
            <el-radio value="manual">{{ t('Manual list') }}</el-radio>
            <el-radio value="rule">{{ t('Rules') }}</el-radio>
          </el-radio-group>
          <div class="muted help">
            {{ form.membershipMode === 'rule' ? t('Products join and leave automatically by the rules (you edit them next).') : t('You pick the products and their order.') }}
          </div>
        </el-form-item>
      </el-form>
      <template #footer>
        <el-button @click="createOpen = false">{{ t('Cancel') }}</el-button>
        <el-button type="primary" :disabled="!form.code || !form.title" @click="create">{{ t('Create') }}</el-button>
      </template>
    </el-dialog>
  </div>
</template>

<style scoped>
.store-tag {
  margin: 2px 4px 2px 0;
}
.clickable :deep(tr) {
  cursor: pointer;
}
.help {
  font-size: 12px;
  line-height: 1.4;
}
</style>
