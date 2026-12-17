import { activeSession, authorizationContext } from '../auth/auth.guard.js';
import type { AuthenticatedRequest } from '../auth/auth.guard.js';
import { checkAuthOrigin, checkCsrf, sessionDigest, sessionSecret } from '../auth/auth-http.js';
import type { SessionActor } from '../auth/session-write-check.js';
import type { PermissionEngine } from '../permissions/permission-engine.js';
import { EntityFailure } from './entities-errors.js';

type EntityPermission = 'entities:manage' | 'records:manage';

export function requireEntityPermission(permissions: PermissionEngine, role: unknown,
  permission: EntityPermission = 'entities:manage'): void {
  let allowed: boolean;
  try {
    allowed = permissions.permits(permission, role);
  } catch {
    throw new EntityFailure('permission_unavailable');
  }
  if (allowed !== true) throw new EntityFailure(allowed === false ? 'permission_denied' : 'permission_unavailable');
}

export function requireEntityRequest(permissions: PermissionEngine, request: AuthenticatedRequest,
  permission?: EntityPermission): string {
  const userId = request[activeSession]?.user?.id;
  const authorization = request[authorizationContext];
  if (!userId || !authorization || authorization.userId !== userId) {
    throw new EntityFailure('permission_unavailable');
  }
  requireEntityPermission(permissions, authorization.role, permission);
  return userId;
}

export function entityMutationActor(permissions: PermissionEngine, request: AuthenticatedRequest,
  origin: string, permission?: EntityPermission): SessionActor {
  const userId = requireEntityRequest(permissions, request, permission);
  checkAuthOrigin(request, origin);
  const secret = sessionSecret(request);
  try {
    checkCsrf(request, secret);
    return { userId, digest: sessionDigest(secret) };
  } finally {
    secret.fill(0);
  }
}
