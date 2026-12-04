import { SetMetadata } from '@nestjs/common';
import type { Permission } from './permissions.js';

export const PUBLIC_KEY = 'ch:public';
export const PERMISSIONS_KEY = 'ch:permissions';

/** Skip authentication for this route. */
export const Public = () => SetMetadata(PUBLIC_KEY, true);

/** Require all listed permissions. */
export const RequirePermissions = (...permissions: Permission[]) =>
  SetMetadata(PERMISSIONS_KEY, permissions);
