import { Controller, Get, Inject, Patch, Req } from '@nestjs/common';
import { activeSession } from '../auth/auth.guard.js';
import type { AuthenticatedRequest } from '../auth/auth.guard.js';
import { checkAuthOrigin, checkCsrf, sessionDigest, sessionSecret } from '../auth/auth-http.js';
import { PUBLIC_ORIGIN } from '../config/config.module.js';
import { PermissionEngine } from '../permissions/permission-engine.js';
import { requireUsersRequest } from '../permissions/users-permission.js';
import { USERS_PATH } from './users-http.js';
import { profileTarget } from './users-profile-http.js';
import { readUsersJson, usersJsonOperation } from './users-json-http.js';
import { profileUpdatePermission, UsersProfileService } from './users-profile.service.js';
import type { UserProfile } from './users-profile.service.js';

@Controller(USERS_PATH)
export class UsersProfileController {
  constructor(
    private readonly profiles: UsersProfileService,
    private readonly permissions: PermissionEngine,
    @Inject(PUBLIC_ORIGIN) private readonly origin: string,
  ) {}

  @Get(':userId')
  get(@Req() request: AuthenticatedRequest): Promise<UserProfile> {
    const id = profileTarget(request);
    requireUsersRequest(request, this.permissions, 'users:profile:read');
    return this.profiles.get(id);
  }

  @Patch(':userId')
  async update(@Req() request: AuthenticatedRequest): Promise<UserProfile> {
    const operation = usersJsonOperation(request);
    const id = profileTarget(request);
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
      const body = await readUsersJson(request, operation);
      const profile = await this.profiles.update(id, { userId, digest }, body, operation);
      operation.check();
      return profile;
    } finally {
      digest.fill(0);
    }
  }
}
