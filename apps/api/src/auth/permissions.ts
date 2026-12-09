/** Permission codes. Menus are shown and actions enabled by these codes. */
export const PERMISSIONS = {
  'catalog.read': 'View product library',
  'catalog.write': 'Edit products, variants and media',
  'catalog.publish': 'Publish product versions',
  'catalog.structure': 'Manage categories, attributes and templates',
  'collections.read': 'View collections',
  'collections.write': 'Create and edit collections, their members and rules',
  'purchasing.read': 'View suppliers and purchase orders',
  'purchasing.write': 'Manage suppliers and purchase orders (receiving also allowed with inventory.write)',
  'inventory.read': 'View inventory, ledger and locations',
  'inventory.write': 'Record inventory movements (receive, count, ship...)',
  'inventory.locations': 'Manage locations (warehouses)',
  'pricing.write': 'Edit prices',
  'sync.operate': 'Trigger sync jobs and resolve conflicts',
  'orders.read': 'View orders pulled from channels',
  'orders.fulfill': 'Mark orders fulfilled and send tracking to the channel',
  'orders.review': 'Review held orders (approve or reject) and manage review rules',
  'customers.read': 'View customers and their contact details',
  'customers.write': 'Edit customer tags and notes',
  'webhooks.manage': 'Manage outbound webhooks',
  'channels.manage': 'Manage channel connections and credentials',
  'users.manage': 'Manage administrators',
  'roles.manage': 'Manage roles and permissions',
  'tokens.manage': 'Manage API tokens',
  'audit.read': 'View audit log',
  'settings.manage': 'Manage system settings',
} as const;

export type Permission = keyof typeof PERMISSIONS;
export const ALL_PERMISSIONS = Object.keys(PERMISSIONS) as Permission[];
/** Stored on the super admin role: bypasses every check. */
export const WILDCARD = '*';

export const PRESET_ROLES: Array<{
  code: string;
  name: string;
  description: string;
  permissions: string[];
}> = [
  {
    code: 'super_admin',
    name: 'Super admin',
    description: 'Full access, including roles and permissions',
    permissions: [WILDCARD],
  },
  {
    code: 'admin',
    name: 'Admin',
    description: 'Everything except role definitions',
    permissions: ALL_PERMISSIONS.filter((p) => p !== 'roles.manage'),
  },
  {
    code: 'editor',
    name: 'Editor',
    description: 'Maintains product data and publishes versions',
    permissions: ['catalog.read', 'catalog.write', 'catalog.publish', 'pricing.write', 'inventory.read', 'collections.read', 'collections.write', 'purchasing.read', 'purchasing.write'],
  },
  {
    code: 'warehouse',
    name: 'Warehouse',
    description: 'Records stock movements and counts; cannot edit product data',
    permissions: ['catalog.read', 'inventory.read', 'inventory.write', 'orders.read', 'orders.fulfill', 'purchasing.read'],
  },
  {
    code: 'sync_operator',
    name: 'Sync operator',
    description: 'Triggers sync and resolves conflicts; cannot edit product data',
    permissions: ['catalog.read', 'inventory.read', 'sync.operate', 'orders.read', 'orders.fulfill', 'orders.review', 'customers.read', 'collections.read', 'purchasing.read'],
  },
  {
    code: 'readonly',
    name: 'Read only',
    description: 'Read-only access to the product library, inventory and orders',
    permissions: ['catalog.read', 'inventory.read', 'orders.read', 'collections.read', 'purchasing.read'],
  },
];

export function isPermission(p: string): p is Permission {
  return p in PERMISSIONS;
}
