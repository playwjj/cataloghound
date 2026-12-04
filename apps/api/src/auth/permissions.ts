/** Permission codes. Menus are shown and actions enabled by these codes. */
export const PERMISSIONS = {
  'catalog.read': 'View product library',
  'catalog.write': 'Edit products, variants and media',
  'catalog.publish': 'Publish product versions',
  'catalog.structure': 'Manage categories, attributes and templates',
  'sync.operate': 'Trigger sync jobs and resolve conflicts',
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
    permissions: ['catalog.read', 'catalog.write', 'catalog.publish'],
  },
  {
    code: 'sync_operator',
    name: 'Sync operator',
    description: 'Triggers sync and resolves conflicts; cannot edit product data',
    permissions: ['catalog.read', 'sync.operate'],
  },
  {
    code: 'readonly',
    name: 'Read only',
    description: 'Read-only access to the product library',
    permissions: ['catalog.read'],
  },
];

export function isPermission(p: string): p is Permission {
  return p in PERMISSIONS;
}
