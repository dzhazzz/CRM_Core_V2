import { Controller, Delete, Get, HttpCode, Inject, Put, Req, Res } from '@nestjs/common';
import type { ServerResponse } from 'node:http';
import { Writable } from 'node:stream';
import { activeSession } from '../auth/auth.guard.js';
import type { AuthenticatedRequest } from '../auth/auth.guard.js';
import { checkAuthOrigin, checkCsrf, sessionDigest, sessionSecret } from '../auth/auth-http.js';
import { PUBLIC_ORIGIN } from '../config/config.module.js';
import { PermissionEngine } from '../permissions/permission-engine.js';
import { requireUsersRequest } from '../permissions/users-permission.js';
import { avatarTarget } from './users-avatar-http.js';
import { UsersAvatarService } from './users-avatar.service.js';
import { usersMultipartBody } from './users-create-http.js';
import { USERS_PATH } from './users-http.js';
import { usersJsonOperation } from './users-json-http.js';
import { profileUpdatePermission } from './users-profile.service.js';

@Controller(USERS_PATH)
export class UsersAvatarController {
  constructor(
    private readonly avatars: UsersAvatarService,
    private readonly permissions: PermissionEngine,
    @Inject(PUBLIC_ORIGIN) private readonly origin: string,
  ) {}

  @Get(':userId/avatar')
  async get(@Req() request: AuthenticatedRequest, @Res() response: ServerResponse): Promise<void> {
    const id = avatarTarget(request);
    requireUsersRequest(request, this.permissions, 'users:profile:read');
    const cancellation = new AbortController();
    const close = () => cancellation.abort();
    response.once('close', close);
    if (response.destroyed) close();
    try {
      // Keep the HTTP response writable if File Storage fails before sending its first bytes.
      await this.avatars.download(id, { signal: cancellation.signal, check: () => cancellation.signal.throwIfAborted() },
        sizeBytes => new Writable({
          write(chunk: Buffer, _encoding, callback) {
            if (!response.headersSent) {
              response.setHeader('Content-Type', 'image/webp');
              response.setHeader('Content-Disposition', 'inline');
              response.setHeader('X-Content-Type-Options', 'nosniff');
              response.setHeader('Content-Length', sizeBytes);
            }
            response.write(chunk, callback);
          },
        }));
      response.end();
    } catch (error) {
      if (response.headersSent || response.destroyed) response.destroy();
      else throw error;
    } finally {
      response.off('close', close);
    }
  }

  @Put(':userId/avatar')
  @HttpCode(204)
  put(@Req() request: AuthenticatedRequest): Promise<void> {
    return this.update(request, true);
  }

  @Delete(':userId/avatar')
  @HttpCode(204)
  delete(@Req() request: AuthenticatedRequest): Promise<void> {
    return this.update(request, false);
  }

  private async update(request: AuthenticatedRequest, upload: boolean): Promise<void> {
    const operation = usersJsonOperation(request);
    const id = avatarTarget(request);
    const userId = request[activeSession]?.user.id;
    requireUsersRequest(request, this.permissions, profileUpdatePermission(userId === id));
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
      const input = upload ? { body: request, input: usersMultipartBody(request) } : undefined;
      await this.avatars.update(id, { userId, digest }, operation, input);
    } finally {
      digest.fill(0);
    }
  }
}
