import { Controller, Get, Req, UseGuards } from '@nestjs/common';
import type { IncomingMessage } from 'node:http';
import { UsersListGuard } from '../permissions/users-list.guard.js';
import { USERS_PATH, usersQueryString } from './users-http.js';
import { parseUsersListQuery } from './users-list-query.js';
import { UsersListService } from './users-list.service.js';
import type { UsersListResponse } from './users-list.service.js';

@Controller(USERS_PATH)
export class UsersController {
  constructor(private readonly users: UsersListService) {}

  @Get()
  @UseGuards(UsersListGuard)
  list(@Req() request: IncomingMessage): Promise<UsersListResponse> {
    return this.users.list(parseUsersListQuery(usersQueryString(request.url ?? '')));
  }
}
