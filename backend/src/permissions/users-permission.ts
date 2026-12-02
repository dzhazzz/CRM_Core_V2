import type { ExecutionContext } from '@nestjs/common';
import { activeSession, authorizationContext } from '../auth/auth.guard.js';
import type { AuthenticatedRequest } from '../auth/auth.guard.js';
import { UsersFailure } from '../users/users-http.js';
import type { PermissionEngine, UsersPermission } from './permission-engine.js';

export function requireUsersPermission(permissions: PermissionEngine, permission: UsersPermission, role: unknown): true {
  let permitted: boolean;
  try {
    permitted = permissions.permits(permission, role);
  } catch {
    throw new UsersFailure('permission_unavailable');
  }
  if (permitted !== true) throw new UsersFailure(permitted === false ? 'permission_denied' : 'permission_unavailable');
  return true;
}

export function requireUsersContext(
  context: ExecutionContext, permissions: PermissionEngine, permission: UsersPermission,
): true {
  const request = context.switchToHttp().getRequest<Partial<AuthenticatedRequest>>();
  return requireUsersRequest(request, permissions, permission);
}

export function requireUsersRequest(
  request: Partial<AuthenticatedRequest>, permissions: PermissionEngine, permission: UsersPermission,
): true {
  const authorization = request[authorizationContext];
  const userId = request[activeSession]?.user?.id;
  if (!authorization || !userId || authorization.userId !== userId) {
    throw new UsersFailure('permission_unavailable');
  }
  return requireUsersPermission(permissions, permission, authorization.role);
}
