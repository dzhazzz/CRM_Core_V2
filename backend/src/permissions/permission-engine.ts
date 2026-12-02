import { Injectable } from '@nestjs/common';

export type UsersPermission = 'users:list' | 'users:create' | 'users:profile:read' |
  'users:profile:update:self' | 'users:profile:update:other';

@Injectable()
export class PermissionEngine {
  permits(permission: UsersPermission, role: unknown): boolean {
    if (role !== 'client_admin' && role !== 'user') throw new Error('Unrecognized role');
    switch (permission) {
      case 'users:list':
      case 'users:create':
      case 'users:profile:update:other':
        return role === 'client_admin';
      case 'users:profile:read':
      case 'users:profile:update:self':
        return true;
      default:
        throw new Error('Unrecognized permission');
    }
  }
}
