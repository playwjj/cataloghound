<script setup lang="ts">
import { onMounted, reactive, ref } from 'vue';
import { api, type Page } from '../api';
import { fmtDate } from '../format';
import { t } from '../i18n';

const q = reactive({ q: '', tag: '', page: 1, pageSize: 30 });
const page = ref<Page<any>>({ data: [], page: 1, pageSize: 30, total: 0 });

async function load() {
  page.value = await api.get('/customers', q);
}
function search() {
  q.page = 1;
  load();
}
function byTag(tag: string) {
  q.tag = tag;
  search();
}

onMounted(load);
</script>

<template>
  <div>
    <div class="page-header">
      <h2>{{ t('Customers') }}</h2>
      <div class="toolbar">
        <el-input v-model="q.q" :placeholder="t('Name, email or phone')" clearable style="width: 220px" @keyup.enter="search" @clear="search" />
        <el-input v-model="q.tag" :placeholder="t('Tag')" clearable style="width: 140px" @keyup.enter="search" @clear="search" />
      </div>
    </div>
    <el-card shadow="never">
      <p class="muted">{{ t('Buyers from all stores, merged by email (or phone when there is no email).') }}</p>
      <el-table :data="page.data" style="cursor: pointer" @row-click="(r: any) => $router.push(`/customers/${r.id}`)">
        <template #empty>
          <el-empty :description="t('No customers yet. Customers are created from the orders that stores send in.')" :image-size="70"></el-empty>
        </template>
        <el-table-column :label="t('Customer')" min-width="180">
          <template #default="{ row }">
            <b>{{ row.displayName }}</b>
            <el-tag v-if="row.acceptsMarketing" size="small" type="success" style="margin-left: 6px">{{ t('Subscribed') }}</el-tag>
          </template>
        </el-table-column>
        <el-table-column :label="t('Email')" min-width="200"><template #default="{ row }">{{ row.email ?? '—' }}</template></el-table-column>
        <el-table-column :label="t('Phone')" width="150"><template #default="{ row }">{{ row.phone ?? '—' }}</template></el-table-column>
        <el-table-column :label="t('Location')" min-width="150">
          <template #default="{ row }">
            <span v-if="row.defaultAddress">{{ [row.defaultAddress.city, row.defaultAddress.countryCode].filter(Boolean).join(', ') }}</span>
          </template>
        </el-table-column>
        <el-table-column :label="t('Orders')" prop="ordersCount" width="90" align="right" />
        <el-table-column :label="t('Last order')" width="160">
          <template #default="{ row }">{{ row.lastOrderAt ? fmtDate(row.lastOrderAt) : '—' }}</template>
        </el-table-column>
        <el-table-column :label="t('Tags')" min-width="160">
          <template #default="{ row }">
            <el-tag v-for="tag in row.tags" :key="tag" size="small" class="tag" @click.stop="byTag(tag)">{{ tag }}</el-tag>
          </template>
        </el-table-column>
      </el-table>
      <div class="pager">
        <el-pagination v-model:current-page="q.page" :page-size="q.pageSize" :total="page.total" layout="total, prev, pager, next" @current-change="load" />
      </div>
    </el-card>
  </div>
</template>

<style scoped>
.tag {
  margin: 0 4px 2px 0;
  cursor: pointer;
}
</style>
