import { activeSession, authorizationContext } from '../auth/auth.guard.js';
import type { AuthenticatedRequest } from '../auth/auth.guard.js';
import type { PermissionEngine } from '../permissions/permission-engine.js';
import { EntityFailure } from './entities-errors.js';

export function requireEntityPermission(permissions: PermissionEngine, role: unknown): void {
  let allowed: boolean;
  try {
    allowed = permissions.permits('entities:manage', role);
  } catch {
    throw new EntityFailure('permission_unavailable');
  }
  if (allowed !== true) throw new EntityFailure(allowed === false ? 'permission_denied' : 'permission_unavailable');
}

export function requireEntityRequest(permissions: PermissionEngine, request: AuthenticatedRequest): string {
  const userId = request[activeSession]?.user?.id;
  const authorization = request[authorizationContext];
  if (!userId || !authorization || authorization.userId !== userId) {
    throw new EntityFailure('permission_unavailable');
  }
  requireEntityPermission(permissions, authorization.role);
  return userId;
}
