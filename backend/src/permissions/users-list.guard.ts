import { Injectable } from '@nestjs/common';
import type { CanActivate, ExecutionContext } from '@nestjs/common';
import { activeSession, authorizationContext } from '../auth/auth.guard.js';
import type { AuthenticatedRequest } from '../auth/auth.guard.js';
import { UsersFailure } from '../users/users-http.js';
import { PermissionEngine } from './permission-engine.js';

@Injectable()
export class UsersListGuard implements CanActivate {
  constructor(private readonly permissions: PermissionEngine) {}

  canActivate(context: ExecutionContext): boolean {
    const request = context.switchToHttp().getRequest<Partial<AuthenticatedRequest>>();
    const authorization = request[authorizationContext];
    const userId = request[activeSession]?.user?.id;
    if (!authorization || !userId || authorization.userId !== userId) {
      throw new UsersFailure('permission_unavailable');
    }

    let permitted: boolean;
    try {
      permitted = this.permissions.permits('users:list', authorization.role);
    } catch {
      throw new UsersFailure('permission_unavailable');
    }
    if (permitted !== true) throw new UsersFailure(permitted === false ? 'permission_denied' : 'permission_unavailable');
    return true;
  }
}
