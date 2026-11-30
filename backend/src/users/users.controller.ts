import { Controller, Get, HttpCode, Inject, Post, Req, Res, UseGuards } from '@nestjs/common';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { AuthFailure, checkAuthOrigin, checkCsrf, sessionDigest, sessionSecret } from '../auth/auth-http.js';
import { activeSession } from '../auth/auth.guard.js';
import type { AuthenticatedRequest } from '../auth/auth.guard.js';
import { PUBLIC_ORIGIN } from '../config/config.module.js';
import { UsersCreateGuard } from '../permissions/users-create.guard.js';
import { usersCreateBody, usersCreateOperation } from './users-create-http.js';
import { UsersCreateService } from './users-create.service.js';
import type { CreateUserResponse } from './users-create.sql.js';
import { UsersListGuard } from '../permissions/users-list.guard.js';
import { USERS_PATH, usersQueryString } from './users-http.js';
import { parseUsersListQuery } from './users-list-query.js';
import { UsersListService } from './users-list.service.js';
import type { UsersListResponse } from './users-list.service.js';

@Controller(USERS_PATH)
export class UsersController {
  constructor(
    private readonly users: UsersListService,
    private readonly createUser: UsersCreateService,
    @Inject(PUBLIC_ORIGIN) private readonly origin: string,
  ) {}

  @Get()
  @UseGuards(UsersListGuard)
  list(@Req() request: IncomingMessage): Promise<UsersListResponse> {
    return this.users.list(parseUsersListQuery(usersQueryString(request.url ?? '')));
  }

  @Post()
  @HttpCode(201)
  @UseGuards(UsersCreateGuard)
  async create(
    @Req() request: AuthenticatedRequest,
    @Res({ passthrough: true }) response: ServerResponse,
  ): Promise<CreateUserResponse> {
    const operation = usersCreateOperation(request);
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
      const input = usersCreateBody(request);
      const created = await this.createUser.create(request, input, { userId: request[activeSession].user.id, digest }, operation);
      operation.signal.throwIfAborted();
      return created;
    } catch (error) {
      if (error instanceof AuthFailure && error.retryAfter !== undefined && !response.headersSent) {
        response.setHeader('Retry-After', String(error.retryAfter));
      }
      throw error;
    } finally {
      digest.fill(0);
    }
  }
}
