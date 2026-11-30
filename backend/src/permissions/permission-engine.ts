import { Injectable } from '@nestjs/common';

export type UsersPermission = 'users:list' | 'users:create';

@Injectable()
export class PermissionEngine {
  permits(permission: UsersPermission, role: unknown): boolean {
    if ((permission !== 'users:list' && permission !== 'users:create') || (role !== 'client_admin' && role !== 'user')) {
      throw new Error('Unrecognized permission or role');
    }
    return role === 'client_admin';
  }
}
