import { Injectable } from '@nestjs/common';

export type UsersPermission = 'users:list' | 'users:create' | 'users:profile:read' |
  'users:profile:update:self' | 'users:profile:update:other' | 'users:status:update' | 'users:password:reset';

@Injectable()
export class PermissionEngine {
  permits(permission: UsersPermission | 'entities:manage' | 'records:manage', role: unknown): boolean {
    if (role !== 'client_admin' && role !== 'user') throw new Error('Unrecognized role');
    switch (permission) {
      case 'entities:manage':
      case 'records:manage':
      case 'users:list':
      case 'users:create':
      case 'users:profile:update:other':
      case 'users:status:update':
      case 'users:password:reset':
        return role === 'client_admin';
      case 'users:profile:read':
      case 'users:profile:update:self':
        return true;
      default:
        throw new Error('Unrecognized permission');
    }
  }
}
