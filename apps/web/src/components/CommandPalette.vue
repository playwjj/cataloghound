<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { useRouter } from 'vue-router';
import { api } from '../api';
import { inAllLocales, t } from '../i18n';
import { can } from '../session';

/**
 * Command palette (v3.0, Cmd/Ctrl+K): find a product by SKU, title or
 * barcode, an order by its number, jump to a page or start a common action -
 * all from the keyboard.
 */
const props = defineProps<{ pages: Array<{ path: string; label: string; key?: string }> }>();
const router = useRouter();
const open = ref(false);
const text = ref('');
const cursor = ref(0);
const products = ref<any[]>([]);
const orders = ref<any[]>([]);
const input = ref<any>(null);

interface Item {
  group: string;
  label: string;
  hint?: string;
  run: () => void;
}

const actions = computed(() =>
  [
    { key: 'New product', path: '/products?new=1', perm: 'catalog.write' },
    { key: 'Import from a file', path: '/import-export', perm: 'catalog.read' },
    { key: 'Data health and channel readiness', path: '/quality', perm: 'catalog.read' },
    { key: 'Failed jobs', path: '/jobs?status=failed' },
    { key: 'Open sync conflicts', path: '/sync/conflicts', perm: 'sync.operate' },
    { key: 'Orders waiting for review', path: '/orders/review', perm: 'orders.review' },
    { key: 'Run a sync (Channels)', path: '/channels', perm: 'sync.operate' },
    { key: 'Getting started guide', path: '/?guide=1' },
  ]
    .filter((a) => !a.perm || can(a.perm))
    .map((a) => ({ ...a, label: t(a.key) })),
);

const norm = (s: string) => s.toLowerCase().normalize('NFKC');
/** What is searched: full-width characters and dash look-alikes an input method may type become plain ASCII. */
const searchTerm = (s: string) =>
  s
    .normalize('NFKC')
    .replace(/[\u2010-\u2015\u2212\u30FC\uFF70]/g, '-')
    .replace(/[\u200B-\u200D\uFEFF]/g, '')
    .trim();

const items = computed<Item[]>(() => {
  const q = norm(text.value.trim());
  const go = (path: string) => () => {
    open.value = false;
    router.push(path);
  };
  const out: Item[] = [];
  for (const p of products.value) out.push({ group: t('Products'), label: `${p.code} · ${p.name}`, hint: p.matchedSku, run: go(`/products/${p.id}`) });
  for (const o of orders.value) out.push({ group: t('Orders'), label: o.name, hint: o.customerName ?? '', run: go(`/orders/${o.id}`) });
  // Actions and pages match in any interface language ("新手引导" finds it in the English interface too).
  const matches = (label: string, key?: string) => !q || [label, ...(key ? inAllLocales(key) : [])].some((s) => norm(s).includes(q));
  for (const a of actions.value) if (matches(a.label, a.key)) out.push({ group: t('Actions'), label: a.label, run: go(a.path) });
  for (const p of props.pages) if (matches(p.label, p.key)) out.push({ group: t('Go to'), label: p.label, run: go(p.path) });
  return out.slice(0, 40);
});

let timer: ReturnType<typeof setTimeout> | null = null;
let seq = 0;
/** A search is on its way: "Nothing found" would be premature, and Enter waits for it. */
const searching = ref(false);
let enterPending = false;
watch(text, (v) => {
  cursor.value = 0;
  if (timer) clearTimeout(timer);
  const term = searchTerm(v);
  if (!term) {
    products.value = [];
    orders.value = [];
    searching.value = false;
    return;
  }
  searching.value = true;
  timer = setTimeout(async () => {
    const mine = ++seq;
    const [p, o] = await Promise.all([
      can('catalog.read') ? api.get('/products', { q: term, pageSize: 6 }).catch(() => ({ data: [] })) : { data: [] },
      can('orders.read') && term.length >= 2 ? api.get('/orders', { q: term, pageSize: 4 }).catch(() => ({ data: [] })) : { data: [] },
    ]);
    if (mine !== seq) return;
    products.value = p.data;
    orders.value = o.data;
    searching.value = false;
    if (enterPending) {
      enterPending = false;
      cursor.value = 0;
      items.value[0]?.run();
    }
  }, 180);
});

function show() {
  enterPending = false;
  open.value = true;
  text.value = '';
  nextTick(() => input.value?.focus());
}

function onKey(e: KeyboardEvent) {
  if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
    e.preventDefault();
    if (open.value) open.value = false;
    else show();
  }
}

function onInputKey(e: KeyboardEvent) {
  // An input method (e.g. Chinese pinyin) is still composing: Enter / arrows belong to it.
  if (e.isComposing || e.keyCode === 229) return;
  const n = items.value.length;
  if (e.key === 'ArrowDown') {
    e.preventDefault();
    cursor.value = n ? (cursor.value + 1) % n : 0;
  } else if (e.key === 'ArrowUp') {
    e.preventDefault();
    cursor.value = n ? (cursor.value - 1 + n) % n : 0;
  } else if (e.key === 'Enter') {
    e.preventDefault();
    // Typed and pressed Enter at once: open the first result once the search is back.
    if (searching.value && cursor.value === 0) enterPending = true;
    else items.value[cursor.value]?.run();
  }
  nextTick(() => document.querySelector('.palette .item.active')?.scrollIntoView({ block: 'nearest' }));
}

onMounted(() => window.addEventListener('keydown', onKey));
onBeforeUnmount(() => window.removeEventListener('keydown', onKey));
defineExpose({ show });

const isMac = navigator.platform.toLowerCase().includes('mac');
</script>

<template>
  <el-button class="trigger" @click="show">
    <span class="muted">{{ t('Search or jump to…') }}</span>
    <kbd>{{ isMac ? '⌘' : 'Ctrl' }} K</kbd>
  </el-button>
  <el-dialog v-model="open" width="560px" :show-close="false" top="12vh" class="palette" append-to-body @opened="input?.focus()">
    <el-input ref="input" v-model="text" size="large" :placeholder="t('SKU, product name, barcode, order number, page or action')" @keydown="onInputKey" />
    <div class="list">
      <template v-for="(it, i) in items" :key="i">
        <div v-if="i === 0 || items[i - 1]!.group !== it.group" class="group">{{ it.group }}</div>
        <div class="item" :class="{ active: i === cursor }" @mouseenter="cursor = i" @click="it.run()">
          <span>{{ it.label }}</span>
          <span v-if="it.hint" class="muted">{{ it.hint }}</span>
        </div>
      </template>
      <div v-if="searching && !products.length && !orders.length" class="muted empty">{{ t('Searching…') }}</div>
      <div v-else-if="!items.length" class="muted empty">{{ t('Nothing found') }}</div>
    </div>
    <div class="muted keys">↑↓ {{ t('to move') }} · ↵ {{ t('to open') }} · Esc {{ t('to close') }}</div>
  </el-dialog>
</template>

<style scoped>
.trigger {
  min-width: 260px;
  justify-content: space-between;
}
.trigger :deep(> span) {
  display: flex;
  justify-content: space-between;
  width: 100%;
  gap: 24px;
}
kbd {
  font-family: inherit;
  font-size: 11px;
  color: #8a919f;
  border: 1px solid #dcdfe6;
  border-radius: 4px;
  padding: 0 5px;
}
.list {
  max-height: 50vh;
  overflow-y: auto;
  margin-top: 10px;
}
.group {
  font-size: 11px;
  color: #8a919f;
  text-transform: uppercase;
  margin: 8px 4px 4px;
}
.item {
  display: flex;
  justify-content: space-between;
  gap: 12px;
  padding: 8px 10px;
  border-radius: 6px;
  cursor: pointer;
}
.item.active {
  background: var(--el-color-primary-light-9);
  color: var(--el-color-primary);
}
.empty {
  padding: 12px;
}
.keys {
  margin-top: 10px;
}
</style>
