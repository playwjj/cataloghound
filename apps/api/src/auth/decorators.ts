import { SetMetadata } from '@nestjs/common';
import type { Permission } from './permissions.js';

export const PUBLIC_KEY = 'ch:public';
export const PERMISSIONS_KEY = 'ch:permissions';

/** Skip authentication for this route. */
export const Public = () => SetMetadata(PUBLIC_KEY, true);

export const PASSWORD_CHANGE_KEY = 'ch:allow-pending-password-change';

/**
 * Reachable while the signed-in user still has to change their password
 * (every other route answers 403 password_change_required).
 */
export const AllowPendingPasswordChange = () => SetMetadata(PASSWORD_CHANGE_KEY, true);

/** Require all listed permissions. */
export const RequirePermissions = (...permissions: Permission[]) =>
  SetMetadata(PERMISSIONS_KEY, permissions);
