import { activeSession, authorizationContext } from '../auth/auth.guard.js';
import type { AuthenticatedRequest } from '../auth/auth.guard.js';
import { checkAuthOrigin, checkCsrf, sessionDigest, sessionSecret } from '../auth/auth-http.js';
import type { SessionActor } from '../auth/session-write-check.js';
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

export function entityMutationActor(permissions: PermissionEngine, request: AuthenticatedRequest,
  origin: string): SessionActor {
  const userId = requireEntityRequest(permissions, request);
  checkAuthOrigin(request, origin);
  const secret = sessionSecret(request);
  try {
    checkCsrf(request, secret);
    return { userId, digest: sessionDigest(secret) };
  } finally {
    secret.fill(0);
  }
}
