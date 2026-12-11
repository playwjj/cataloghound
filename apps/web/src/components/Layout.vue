<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import {
  Box,
  Collection,
  Connection,
  DataBoard,
  Document,
  Files,
  Key,
  Location,
  Goods,
  Checked,
  Van,
  ShoppingTrolley,
  Grid,
  List,
  Picture,
  Setting,
  ShoppingCart,
  Avatar,
  Promotion,
  Warning,
  Sort,
  Tickets,
  User,
  UserFilled,
  FirstAidKit,
  Bell,
  Odometer,
  Operation,
  Menu as MenuIcon,
} from '@element-plus/icons-vue';
import { ElAside, ElDrawer } from 'element-plus';
import { api } from '../api';
import { LOCALES, locale, setLocale, t } from '../i18n';
import { can, logout, session } from '../session';
import { loadDisplaySettings } from '../format';
import ChangePassword from './ChangePassword.vue';
import TwoFactorDialog from './TwoFactorDialog.vue';
import SessionsDialog from './SessionsDialog.vue';
import InboxDrawer from './InboxDrawer.vue';
import CommandPalette from './CommandPalette.vue';

const route = useRoute();
const router = useRouter();
const pwOpen = ref(false);
const tfOpen = ref(false);
const sessionsOpen = ref(false);
const conflicts = ref(0);
// Phones (v3.2): the menu becomes a drawer opened from the header.
const narrow = ref(window.matchMedia('(max-width: 768px)').matches);
const navOpen = ref(false);
const mq = window.matchMedia('(max-width: 768px)');
const onMq = (e: MediaQueryListEvent) => (narrow.value = e.matches);
mq.addEventListener('change', onMq);
onBeforeUnmount(() => mq.removeEventListener('change', onMq));
watch(() => route.path, () => (navOpen.value = false));
const held = ref(0);

async function loadSummary() {
  if (can('orders.review')) {
    api.get('/order-review/summary').then((s) => (held.value = s.held)).catch(() => {});
  }
  if (!can('channels.manage') && !can('sync.operate')) return;
  try {
    conflicts.value = (await api.get('/sync/summary')).openConflicts;
  } catch {
    /* badge only */
  }
}

const menu = computed(() =>
  [
    { path: '/', label: t('Dashboard'), key: 'Dashboard', icon: DataBoard },
    { path: '/products', label: t('Products'), key: 'Products', icon: Box, perm: 'catalog.read' },
    { path: '/categories', label: t('Categories'), key: 'Categories', icon: Collection, perm: 'catalog.read' },
    { path: '/collections', label: t('Collections'), key: 'Collections', icon: Grid, perm: 'collections.read' },
    { path: '/attributes', label: t('Attributes'), key: 'Attributes', icon: Tickets, perm: 'catalog.read' },
    { path: '/media', label: t('Media'), key: 'Media', icon: Picture, perm: 'catalog.read' },
    { path: '/quality', label: t('Data health'), key: 'Data health', icon: FirstAidKit, perm: 'catalog.read' },
    { path: '/bulk', label: t('Bulk changes'), key: 'Bulk changes', icon: Operation, perm: 'catalog.read' },
    { path: '/inventory', label: t('Inventory'), key: 'Inventory', icon: Goods, perm: 'inventory.read' },
    { path: '/inventory/movements', label: t('Stock movements'), key: 'Stock movements', icon: List, perm: 'inventory.read' },
    { path: '/reorder', label: t('Reorder alerts'), key: 'Reorder alerts', icon: Bell, perm: 'inventory.read' },
    { path: '/locations', label: t('Locations'), key: 'Locations', icon: Location, perm: 'inventory.read' },
    { path: '/purchasing', label: t('Purchasing'), key: 'Purchasing', icon: ShoppingTrolley, perm: 'purchasing.read' },
    {
      path: '/import-export',
      label: t('Import / Export'), key: 'Import / Export',
      icon: Sort,
      any: ['catalog.read', 'inventory.read'],
    },
    { path: '/jobs', label: t('Jobs'), key: 'Jobs', icon: Files },
    { path: '/orders', label: t('Orders'), key: 'Orders', icon: ShoppingCart, perm: 'orders.read' },
    { path: '/orders/review', label: t('Order review'), key: 'Order review', icon: Checked, perm: 'orders.review', badge: held.value },
    { path: '/shipping', label: t('Shipping'), key: 'Shipping', icon: Van, perm: 'orders.read' },
    { path: '/customers', label: t('Customers'), key: 'Customers', icon: Avatar, perm: 'customers.read' },
    { path: '/channels', label: t('Channels'), key: 'Channels', icon: Connection, any: ['channels.manage', 'sync.operate'] },
    { path: '/sync/health', label: t('Sync health'), key: 'Sync health', icon: Odometer, any: ['channels.manage', 'sync.operate'] },
    {
      path: '/sync/conflicts',
      label: t('Sync conflicts'), key: 'Sync conflicts',
      icon: Warning,
      any: ['channels.manage', 'sync.operate'],
      badge: conflicts.value,
    },
    { path: '/users', label: t('Administrators'), key: 'Administrators', icon: User, perm: 'users.manage' },
    { path: '/roles', label: t('Roles'), key: 'Roles', icon: UserFilled, perm: 'users.manage' },
    { path: '/api-tokens', label: t('API tokens'), key: 'API tokens', icon: Key, perm: 'tokens.manage' },
    { path: '/webhooks', label: t('Webhooks'), key: 'Webhooks', icon: Promotion, perm: 'webhooks.manage' },
    { path: '/audit', label: t('Audit log'), key: 'Audit log', icon: Document, perm: 'audit.read' },
    { path: '/settings', label: t('Settings'), key: 'Settings', icon: Setting },
  ].filter((m: { perm?: string; any?: string[]; badge?: number }) => (!m.perm || can(m.perm)) && (!m.any || m.any.some(can))),
);

const active = computed(() => {
  const hit = menu.value
    .filter((m) => m.path !== '/' && route.path.startsWith(m.path))
    .sort((a, b) => b.path.length - a.path.length)[0];
  return hit?.path ?? '/';
});

async function onCommand(cmd: string) {
  if (cmd === 'guide') router.push('/?guide=1');
  else if (cmd === 'password') pwOpen.value = true;
  else if (cmd === 'twofactor') tfOpen.value = true;
  else if (cmd === 'sessions') sessionsOpen.value = true;
  else if (cmd === 'logout') {
    await logout();
    router.push('/login');
  } else if (cmd.startsWith('locale:')) setLocale(cmd.slice(7));
}

// Until a required password change (and then a required two-factor setup) is
// done the API refuses everything else, so nothing behind the dialogs is loaded.
const mustSetUpTwoFactor = computed(() => !session.me?.mustChangePassword && !!session.me?.twoFactor?.setupRequired);
const locked = computed(() => !!session.me?.mustChangePassword || !!session.me?.twoFactor?.setupRequired);
// Password first, then the authenticator (each step unlocks the next).
watch(mustSetUpTwoFactor, (v) => {
  if (v) tfOpen.value = true;
}, { immediate: true });
const showTwoFactorItem = computed(() => session.me?.twoFactor && (session.me.twoFactor.policy !== 'off' || session.me.twoFactor.enabled));
function loadShell() {
  loadDisplaySettings();
  loadSummary();
}

onMounted(() => {
  if (session.me?.mustChangePassword) pwOpen.value = true;
  if (!locked.value) loadShell();
});
watch(locked, (now, before) => {
  if (before && !now) loadShell();
});
</script>

<template>
  <el-container style="height: 100%">
    <component :is="narrow ? ElDrawer : ElAside" v-bind="narrow ? { modelValue: navOpen, direction: 'ltr', size: '240px', withHeader: false, 'onUpdate:modelValue': (v: boolean) => (navOpen = v) } : { width: '210px' }" class="aside">
      <div class="brand"><img src="/logo.png" alt="" class="brand-logo" />CatalogHound</div>
      <el-menu :default-active="active" router class="menu">
        <el-menu-item v-for="m in menu" :key="m.path" :index="m.path">
          <el-icon><component :is="m.icon" /></el-icon>
          <span>{{ m.label }}</span>
          <el-badge v-if="'badge' in m && m.badge" :value="m.badge" class="menu-badge" />
        </el-menu-item>
      </el-menu>
    </component>
    <el-container class="main-col">
      <el-header class="header">
        <el-button v-if="narrow" :icon="MenuIcon" text class="nav-toggle" :aria-label="t('Menu')" @click="navOpen = true" />
        <CommandPalette v-if="!locked && !narrow" :pages="menu.map((m) => ({ path: m.path, label: m.label, key: m.key }))" />
        <div v-else-if="!narrow" />
        <span v-if="narrow" class="brand-mini">CatalogHound</span>
        <div class="header-right">
        <InboxDrawer v-if="!locked" />
        <el-dropdown @command="onCommand">
          <span class="user">{{ session.me?.displayName }}<span class="username"> ({{ session.me?.username }})</span></span>
          <template #dropdown>
            <el-dropdown-menu>
              <el-dropdown-item
                v-for="l in LOCALES"
                :key="l.code"
                :command="`locale:${l.code}`"
                :disabled="l.code === locale"
              >
                {{ l.label }}
              </el-dropdown-item>
              <el-dropdown-item divided command="guide">{{ t('Getting started guide') }}</el-dropdown-item>
              <el-dropdown-item divided command="password">{{ t('Change password') }}</el-dropdown-item>
              <el-dropdown-item v-if="showTwoFactorItem" command="twofactor">{{ t('Two-factor sign-in') }}</el-dropdown-item>
              <el-dropdown-item command="sessions">{{ t('Signed-in devices') }}</el-dropdown-item>
              <el-dropdown-item command="logout">{{ t('Sign out') }}</el-dropdown-item>
            </el-dropdown-menu>
          </template>
        </el-dropdown>
        </div>
      </el-header>
      <el-main>
        <!-- Lists that keep their filters in the address update it themselves: only a new path remounts them. -->
        <router-view v-if="!locked" :key="route.meta.queryState ? route.path : route.fullPath" />
      </el-main>
    </el-container>
    <ChangePassword v-model="pwOpen" :forced="!!session.me?.mustChangePassword" />
    <TwoFactorDialog v-model="tfOpen" :forced="mustSetUpTwoFactor" />
    <SessionsDialog v-if="!locked" v-model="sessionsOpen" />
  </el-container>
</template>

<style scoped>
.menu-badge {
  margin-left: 8px;
  line-height: 1;
}
.menu-badge :deep(.el-badge__content) {
  position: static;
  transform: none;
}
.aside {
  background: #fff;
  border-right: 1px solid #e4e7ed;
}
.brand {
  height: 56px;
  display: flex;
  align-items: center;
  padding: 0 20px;
  font-weight: 700;
  font-size: 17px;
  letter-spacing: 0.3px;
}
.brand-logo {
  width: 30px;
  height: 30px;
  border-radius: 7px;
  margin-right: 10px;
}
.menu {
  border-right: none;
}
.header {
  background: #fff;
  border-bottom: 1px solid #e4e7ed;
  display: flex;
  align-items: center;
  justify-content: space-between;
  height: 56px;
}
.header-right {
  display: flex;
  align-items: center;
}
.user {
  cursor: pointer;
  outline: none;
}
.main-col {
  min-width: 0;
}
.brand-mini {
  font-weight: 700;
  flex: 1;
  margin-left: 4px;
}
.nav-toggle {
  font-size: 20px;
  padding: 4px;
}
@media (max-width: 768px) {
  .header {
    padding: 0 10px;
  }
  .username {
    display: none;
  }
}
</style>
