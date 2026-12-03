import { Controller, HttpCode, Inject, Patch, Post, Req, Res } from '@nestjs/common';
import type { ServerResponse } from 'node:http';
import { activeSession } from '../auth/auth.guard.js';
import type { AuthenticatedRequest } from '../auth/auth.guard.js';
import { AuthFailure, checkAuthOrigin, checkCsrf, sessionDigest, sessionSecret } from '../auth/auth-http.js';
import { PUBLIC_ORIGIN } from '../config/config.module.js';
import { PermissionEngine } from '../permissions/permission-engine.js';
import { requireUsersRequest } from '../permissions/users-permission.js';
import { accountActions, accountTarget } from './users-account-http.js';
import type { AccountAction } from './users-account-http.js';
import { UsersAccountService } from './users-account.service.js';
import { USERS_PATH, UsersFailure } from './users-http.js';
import { readUsersJson, usersJsonOperation } from './users-json-http.js';

@Controller(USERS_PATH)
export class UsersAccountController {
  constructor(
    private readonly accounts: UsersAccountService,
    private readonly permissions: PermissionEngine,
    @Inject(PUBLIC_ORIGIN) private readonly origin: string,
  ) {}

  @Patch(':userId/status')
  updateStatus(@Req() request: AuthenticatedRequest) {
    return this.update(request, 'status');
  }

  @Post(':userId/password-reset')
  @HttpCode(204)
  async resetPassword(@Req() request: AuthenticatedRequest, @Res({ passthrough: true }) response: ServerResponse) {
    try {
      await this.update(request, 'password-reset');
    } catch (error) {
      if (error instanceof AuthFailure && error.retryAfter !== undefined && !response.headersSent && !response.destroyed) {
        response.setHeader('Retry-After', error.retryAfter);
      }
      throw error;
    }
  }

  private async update(request: AuthenticatedRequest, action: AccountAction) {
    const operation = usersJsonOperation(request);
    const id = accountTarget(request, action);
    requireUsersRequest(request, this.permissions, accountActions[action].permission);
    const userId = request[activeSession].user.id;
    if (userId === id) throw new UsersFailure('permission_denied');
    checkAuthOrigin(request, this.origin);
    const secret = sessionSecret(request);
    let digest: Buffer;
    try {
      checkCsrf(request, secret);
      digest = sessionDigest(secret);
    } finally {
      secret.fill(0);
    }
    try {
      const body = await readUsersJson(request, operation);
      return await this.accounts.update(id, { userId, digest }, action, body, operation);
    } finally {
      digest.fill(0);
    }
  }
}
