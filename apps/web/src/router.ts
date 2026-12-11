import { createRouter, createWebHistory } from 'vue-router';
import { can, loadSession, session } from './session';

declare module 'vue-router' {
  interface RouteMeta {
    public?: boolean;
    permission?: string;
    anyPermission?: string[];
    /** The view keeps its own state in the query string (no remount when it changes). */
    queryState?: boolean;
  }
}

export const router = createRouter({
  history: createWebHistory(),
  routes: [
    { path: '/login', component: () => import('./views/Login.vue'), meta: { public: true } },
    {
      path: '/',
      component: () => import('./components/Layout.vue'),
      children: [
        { path: '', component: () => import('./views/Dashboard.vue') },
        { path: 'products', component: () => import('./views/Products.vue'), meta: { permission: 'catalog.read', queryState: true } },
        { path: 'products/grid', component: () => import('./views/BulkGrid.vue'), meta: { permission: 'catalog.write' } },
        { path: 'bulk', component: () => import('./views/BulkHistory.vue'), meta: { permission: 'catalog.read' } },
        { path: 'reorder', component: () => import('./views/Reorder.vue'), meta: { permission: 'inventory.read' } },
        {
          path: 'sync/health',
          component: () => import('./views/SyncHealth.vue'),
          meta: { anyPermission: ['channels.manage', 'sync.operate'] },
        },
        {
          path: 'products/:id',
          component: () => import('./views/ProductEdit.vue'),
          meta: { permission: 'catalog.read' },
        },
        {
          path: 'categories',
          component: () => import('./views/Categories.vue'),
          meta: { permission: 'catalog.read' },
        },
        {
          path: 'attributes',
          component: () => import('./views/Attributes.vue'),
          meta: { permission: 'catalog.read' },
        },
        {
          path: 'collections',
          component: () => import('./views/Collections.vue'),
          meta: { permission: 'collections.read' },
        },
        {
          path: 'collections/:id',
          component: () => import('./views/CollectionEdit.vue'),
          meta: { permission: 'collections.read' },
        },
        { path: 'media', component: () => import('./views/Media.vue'), meta: { permission: 'catalog.read' } },
        { path: 'quality', component: () => import('./views/DataHealth.vue'), meta: { permission: 'catalog.read' } },
        {
          path: 'inventory',
          component: () => import('./views/Inventory.vue'),
          meta: { permission: 'inventory.read' },
        },
        {
          path: 'inventory/movements',
          component: () => import('./views/Movements.vue'),
          meta: { permission: 'inventory.read' },
        },
        {
          path: 'locations',
          component: () => import('./views/Locations.vue'),
          meta: { permission: 'inventory.read' },
        },
        { path: 'import-export', component: () => import('./views/ImportExport.vue') },
        { path: 'import-export/sessions/:id', component: () => import('./views/ImportSession.vue') },
        { path: 'jobs', component: () => import('./views/Jobs.vue') },
        {
          path: 'channels',
          component: () => import('./views/Channels.vue'),
          meta: { anyPermission: ['channels.manage', 'sync.operate'] },
        },
        {
          path: 'channels/:id',
          component: () => import('./views/ChannelSync.vue'),
          meta: { anyPermission: ['channels.manage', 'sync.operate'] },
        },
        {
          path: 'sync/conflicts',
          component: () => import('./views/Conflicts.vue'),
          meta: { anyPermission: ['channels.manage', 'sync.operate'] },
        },
        { path: 'orders', component: () => import('./views/Orders.vue'), meta: { permission: 'orders.read' } },
        { path: 'purchasing', component: () => import('./views/Purchasing.vue'), meta: { permission: 'purchasing.read' } },
        { path: 'purchasing/orders/:id', component: () => import('./views/PurchaseOrderEdit.vue'), meta: { permission: 'purchasing.read' } },
        { path: 'shipping', component: () => import('./views/Shipping.vue'), meta: { permission: 'orders.read' } },
        {
          path: 'orders/review',
          component: () => import('./views/OrderReview.vue'),
          meta: { permission: 'orders.review' },
        },
        { path: 'orders/:id', component: () => import('./views/OrderDetail.vue'), meta: { permission: 'orders.read' } },
        { path: 'customers', component: () => import('./views/Customers.vue'), meta: { permission: 'customers.read' } },
        {
          path: 'customers/:id',
          component: () => import('./views/CustomerDetail.vue'),
          meta: { permission: 'customers.read' },
        },
        { path: 'webhooks', component: () => import('./views/Webhooks.vue'), meta: { permission: 'webhooks.manage' } },
        { path: 'users', component: () => import('./views/Users.vue'), meta: { permission: 'users.manage' } },
        { path: 'roles', component: () => import('./views/Roles.vue'), meta: { permission: 'users.manage' } },
        {
          path: 'api-tokens',
          component: () => import('./views/ApiTokens.vue'),
          meta: { permission: 'tokens.manage' },
        },
        { path: 'audit', component: () => import('./views/Audit.vue'), meta: { permission: 'audit.read' } },
        { path: 'settings', component: () => import('./views/Settings.vue') },
      ],
    },
    { path: '/:pathMatch(.*)*', redirect: '/' },
  ],
});

router.beforeEach(async (to) => {
  if (!session.loaded) await loadSession();
  if (to.meta.public) return true;
  if (!session.me) return { path: '/login', query: { next: to.fullPath } };
  if (to.meta.permission && !can(to.meta.permission)) return '/';
  if (to.meta.anyPermission && !to.meta.anyPermission.some(can)) return '/';
  return true;
});
