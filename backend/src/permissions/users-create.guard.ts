import { Injectable } from '@nestjs/common';
import type { CanActivate, ExecutionContext } from '@nestjs/common';
import { PermissionEngine } from './permission-engine.js';
import { requireUsersContext } from './users-permission.js';

@Injectable()
export class UsersCreateGuard implements CanActivate {
  constructor(private readonly permissions: PermissionEngine) {}

  canActivate(context: ExecutionContext): boolean {
    return requireUsersContext(context, this.permissions, 'users:create');
  }
}
