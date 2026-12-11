<script setup lang="ts">
import { computed, onMounted, ref } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { api } from '../api';
import { t } from '../i18n';
import { can, session } from '../session';

/**
 * First steps (v3.0): a checklist for a new installation - categories,
 * products, a store, the first sync - each step one click away. Steps tick
 * themselves off from the data; the list hides when done or dismissed.
 */
const props = defineProps<{ stats: Record<string, number> | null }>();
const router = useRouter();
// Reopened on purpose (user menu / command palette: /?guide=1): shown even when every step is done.
const forced = useRoute().query.guide === '1';
const key = computed(() => `ch.onboarding.dismissed.${session.me?.id ?? ''}`);
if (forced) localStorage.removeItem(key.value);
const dismissed = ref(!forced && localStorage.getItem(key.value) === '1');
const connections = ref<number | null>(null);
const synced = ref(false);

onMounted(async () => {
  if (dismissed.value) return;
  if (can('channels.manage') || can('sync.operate')) {
    connections.value = await api
      .get('/channels/connections', { pageSize: 1 })
      .then((r: any) => (Array.isArray(r) ? r.length : (r.total ?? r.data?.length ?? 0)))
      .catch(() => null);
  }
  synced.value = await api
    .get('/jobs', { type: 'sync.products.', status: 'succeeded', pageSize: 1 })
    .then((r: any) => r.total > 0)
    .catch(() => false);
});

const steps = computed(() => [
  { key: 'categories', done: (props.stats?.categories ?? 0) > 0, title: t('Set up categories'), text: t('Group products the way you sell them; categories carry attribute templates.'), action: t('Open categories'), to: '/categories', show: can('catalog.structure') },
  { key: 'products', done: (props.stats?.products ?? 0) > 0, title: t('Add products'), text: t('Create them here, or import a spreadsheet or another platform’s export.'), action: t('New product'), to: '/products?new=1', alt: t('Import from a file'), altTo: '/import-export', show: can('catalog.write') },
  { key: 'store', done: (connections.value ?? 0) > 0, title: t('Connect a store'), text: t('Shopify, WooCommerce or a connector. An existing store can be linked by SKU without changing anything.'), action: t('Open channels'), to: '/channels', show: can('channels.manage') },
  { key: 'sync', done: synced.value, title: t('Run the first sync'), text: t('Products that pass the store’s readiness rules are pushed; the rest are listed with the reasons.'), action: t('Open channels'), to: '/channels', show: can('sync.operate') || can('channels.manage') },
].filter((s) => s.show));
const doneCount = computed(() => steps.value.filter((s) => s.done).length);
const visible = computed(() => !dismissed.value && props.stats && steps.value.length > 0 && (forced || doneCount.value < steps.value.length));

function dismiss() {
  localStorage.setItem(key.value, '1');
  dismissed.value = true;
}
</script>

<template>
  <el-card v-if="visible" shadow="never" class="onboarding">
    <template #header>
      <div class="head">
        <span>{{ t('Getting started') }} · {{ doneCount }}/{{ steps.length }}</span>
        <el-button link size="small" @click="dismiss">{{ t('Hide') }}</el-button>
      </div>
    </template>
    <p v-if="doneCount === steps.length" class="muted all-done">{{ t('All set: every first step is done. The guide stays here as a reference until you hide it.') }}</p>
    <el-progress :percentage="Math.round((doneCount * 100) / steps.length)" :show-text="false" style="margin-bottom: 12px" />
    <div v-for="(s, i) in steps" :key="s.key" class="step" :class="{ done: s.done }">
      <div class="num">{{ s.done ? '✓' : i + 1 }}</div>
      <div class="body">
        <div class="title">{{ s.title }}</div>
        <div class="muted">{{ s.text }}</div>
      </div>
      <div v-if="!s.done" class="btns">
        <el-button size="small" type="primary" plain @click="router.push(s.to)">{{ s.action }}</el-button>
        <el-button v-if="s.alt" size="small" @click="router.push(s.altTo!)">{{ s.alt }}</el-button>
      </div>
    </div>
  </el-card>
</template>

<style scoped>
.onboarding {
  margin-bottom: 16px;
}
.all-done {
  margin: 0 0 8px;
}
.head {
  display: flex;
  justify-content: space-between;
  align-items: center;
}
.step {
  display: flex;
  align-items: center;
  gap: 12px;
  padding: 8px 0;
  border-bottom: 1px solid #f0f1f3;
}
.step:last-child {
  border-bottom: none;
}
.num {
  width: 26px;
  height: 26px;
  border-radius: 50%;
  background: var(--el-color-primary-light-9);
  color: var(--el-color-primary);
  display: flex;
  align-items: center;
  justify-content: center;
  font-weight: 600;
  flex: none;
}
.done .num {
  background: var(--el-color-success-light-9);
  color: var(--el-color-success);
}
.done .title {
  text-decoration: line-through;
  color: #8a919f;
}
.body {
  flex: 1;
}
.btns {
  display: flex;
  gap: 6px;
}
</style>
