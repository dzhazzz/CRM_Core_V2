import { Injectable } from '@nestjs/common';

@Injectable()
export class PermissionEngine {
  permits(permission: 'users:list', role: unknown): boolean {
    if (permission !== 'users:list' || (role !== 'client_admin' && role !== 'user')) {
      throw new Error('Unrecognized permission or role');
    }
    return role === 'client_admin';
  }
}
