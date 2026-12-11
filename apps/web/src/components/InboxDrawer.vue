<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from 'vue';
import { useRouter } from 'vue-router';
import { Bell } from '@element-plus/icons-vue';
import { api } from '../api';
import { explainMessage } from '../errors';
import { fmtDate } from '../format';
import { t } from '../i18n';
import { jobTypeLabel } from '../jobs';

/**
 * Notification centre (v3.0): one entry for open work ("To do": blocked
 * products, conflicts, failed jobs and shipments, orders to review...) and
 * for things that happened (jobs finished or failed, new conflicts), with
 * unread counts and a filter by kind.
 */
const router = useRouter();
const open = ref(false);
const tab = ref<'todo' | 'notifications'>('todo');
const inbox = ref<{ unreadNotifications: number; todo: any[] }>({ unreadNotifications: 0, todo: [] });
const items = ref<any[]>([]);
const total = ref(0);
const filter = ref({ unread: false, kind: '' });
const page = ref(1);

const todoCount = computed(() => inbox.value.todo.reduce((n, i) => n + (i.key === 'connections.failing' ? 1 : i.count > 0 ? 1 : 0), 0));
const badge = computed(() => inbox.value.unreadNotifications + todoCount.value);

async function loadInbox() {
  try {
    inbox.value = await api.get('/inbox');
  } catch {
    /* badge only */
  }
}

async function loadNotifications(more = false) {
  if (!more) page.value = 1;
  const res = await api.get('/notifications', { page: page.value, pageSize: 20, unread: filter.value.unread || undefined, kind: filter.value.kind || undefined });
  items.value = more ? [...items.value, ...res.data] : res.data;
  total.value = res.total;
}

function show() {
  open.value = true;
  loadInbox();
  loadNotifications();
}

function todoLabel(i: any) {
  const n = i.count;
  switch (i.key) {
    case 'readiness.blocked':
      return t('{n} product(s) blocked from {connection}', { n, connection: i.data?.connectionName ?? '' });
    case 'conflicts':
      return t('{n} open sync conflict(s)', { n });
    case 'jobs.failed':
      return t('{n} failed job(s) in the last {days} days', { n, days: i.data?.days ?? 7 });
    case 'shipments.failed':
      return t('{n} order(s) with a shipment that did not reach the store', { n });
    case 'orders.held':
      return t('{n} order(s) waiting for review', { n });
    case 'orders.problems':
      return t('{n} order(s) with stock problems', { n });
    case 'reorder':
      return t('{n} SKU(s) at or below their reorder point', { n });
    case 'connections.failing':
      return t('{connection}: the connection test failed', { connection: i.data?.connectionName ?? '' });
    default:
      return `${i.key} (${n})`;
  }
}

function noteTitle(n: any) {
  const job = n.data?.jobType ? jobTypeLabel(n.data.jobType) : '';
  switch (n.kind) {
    case 'job.failed':
      return t('Failed: {job}', { job });
    case 'job.partial':
      return t('Finished with {n} problem(s): {job}', { n: n.data?.problems ?? '?', job });
    case 'job.succeeded':
      return t('Finished: {job}', { job });
    case 'sync.conflicts':
      return t('{n} new conflict(s) on {connection}', { n: n.data?.count ?? '?', connection: n.data?.connectionName ?? '' });
    default:
      return n.title;
  }
}

const tagType = (s: string) => (s === 'error' ? 'danger' : s === 'warning' ? 'warning' : s === 'success' ? 'success' : 'info');

async function go(link: string | null, n?: any) {
  if (n && !n.read) {
    await api.post('/notifications/read', { ids: [n.id] }).catch(() => {});
    n.read = true;
    loadInbox();
  }
  if (!link) return;
  open.value = false;
  router.push(link);
}

async function markAll() {
  await api.post('/notifications/read', { all: true });
  await Promise.all([loadInbox(), loadNotifications()]);
}

let timer: ReturnType<typeof setInterval> | null = null;
onMounted(() => {
  loadInbox();
  timer = setInterval(loadInbox, 60_000);
});
onBeforeUnmount(() => timer && clearInterval(timer));
defineExpose({ show, refresh: loadInbox });
</script>

<template>
  <el-badge :value="badge" :hidden="!badge" :max="99" class="bell">
    <el-button circle :icon="Bell" :title="t('Notifications and to-do')" @click="show" />
  </el-badge>
  <el-drawer v-model="open" :title="t('Inbox')" size="420px" append-to-body>
    <el-tabs v-model="tab">
      <el-tab-pane name="todo">
        <template #label>{{ t('To do') }} <el-badge v-if="todoCount" :value="todoCount" class="tab-badge" /></template>
        <el-empty v-if="!inbox.todo.length" :description="t('Nothing waiting for you.')" :image-size="70" />
        <div v-for="(i, k) in inbox.todo" :key="k" class="row clickable" @click="go(i.link)">
          <el-tag :type="tagType(i.severity)" size="small" effect="plain">{{ i.key === 'connections.failing' ? '!' : i.count }}</el-tag>
          <span class="row-text">{{ todoLabel(i) }}</span>
        </div>
      </el-tab-pane>
      <el-tab-pane name="notifications">
        <template #label>{{ t('Notifications') }} <el-badge v-if="inbox.unreadNotifications" :value="inbox.unreadNotifications" class="tab-badge" /></template>
        <div class="toolbar" style="margin-bottom: 8px">
          <el-select v-model="filter.kind" clearable :placeholder="t('All kinds')" size="small" style="width: 150px" @change="loadNotifications()">
            <el-option :label="t('Jobs')" value="job." />
            <el-option :label="t('Sync conflicts')" value="sync." />
          </el-select>
          <el-checkbox v-model="filter.unread" size="small" @change="loadNotifications()">{{ t('Unread only') }}</el-checkbox>
          <el-button size="small" link type="primary" :disabled="!inbox.unreadNotifications" @click="markAll">{{ t('Mark all read') }}</el-button>
        </div>
        <el-empty v-if="!items.length" :description="t('No notifications.')" :image-size="70" />
        <div v-for="n in items" :key="n.id" class="row clickable" :class="{ unread: !n.read }" @click="go(n.link, n)">
          <el-tag :type="tagType(n.severity)" size="small" effect="dark" class="dot" />
          <div class="row-text">
            <div>{{ noteTitle(n) }}</div>
            <div v-if="n.body" class="muted body">{{ n.body }}</div>
            <div v-if="n.body && explainMessage(n.body)" class="hint">{{ explainMessage(n.body) }}</div>
            <div class="muted">{{ fmtDate(n.createdAt) }}</div>
          </div>
        </div>
        <el-button v-if="items.length < total" link type="primary" @click="(page++, loadNotifications(true))">{{ t('Load more') }}</el-button>
      </el-tab-pane>
    </el-tabs>
  </el-drawer>
</template>

<style scoped>
.bell {
  margin-right: 16px;
}
.tab-badge :deep(.el-badge__content) {
  position: static;
  transform: none;
  margin-left: 4px;
}
.row {
  display: flex;
  gap: 10px;
  align-items: flex-start;
  padding: 10px 6px;
  border-bottom: 1px solid #f0f1f3;
}
.row:hover {
  background: #f5f7fa;
}
.clickable {
  cursor: pointer;
}
.row-text {
  flex: 1;
  min-width: 0;
}
.unread .row-text > div:first-child {
  font-weight: 600;
}
.dot {
  width: 8px;
  height: 8px;
  padding: 0;
  border-radius: 50%;
  margin-top: 6px;
}
.body {
  word-break: break-word;
  white-space: pre-wrap;
}
.hint {
  font-size: 12px;
  color: #b88230;
}
</style>
