import { Controller, Delete, Get, HttpCode, Inject, Patch, Post, Req, Res } from '@nestjs/common';
import type { ServerResponse } from 'node:http';
import type { AuthenticatedRequest } from '../auth/auth.guard.js';
import { PUBLIC_ORIGIN } from '../config/config.module.js';
import { PermissionEngine } from '../permissions/permission-engine.js';
import { ENTITIES_PATH, entityOperation, entityTarget, readEntityBody } from './entities-http.js';
import { entityMutationActor, requireEntityRequest } from './entities-permission.js';
import { EntitiesService } from './entities.service.js';
import { parseEntityListQuery, validateEntityCreate, validateEntityPatch } from './entities-validation.js';

@Controller(ENTITIES_PATH)
export class EntitiesController {
  constructor(
    private readonly entities: EntitiesService,
    private readonly permissions: PermissionEngine,
    @Inject(PUBLIC_ORIGIN) private readonly origin: string,
  ) {}

  @Get()
  list(@Req() request: AuthenticatedRequest) {
    const operation = entityOperation(request);
    requireEntityRequest(this.permissions, request);
    const raw = request.url ?? '';
    const separator = raw.indexOf('?');
    const query = parseEntityListQuery(separator === -1 ? '' : raw.slice(separator + 1));
    return this.entities.list(query, operation);
  }

  @Get(':entityId')
  get(@Req() request: AuthenticatedRequest) {
    const operation = entityOperation(request);
    requireEntityRequest(this.permissions, request);
    return this.entities.get(entityTarget(request), operation);
  }

  @Post()
  @HttpCode(201)
  async create(@Req() request: AuthenticatedRequest, @Res({ passthrough: true }) response: ServerResponse) {
    const operation = entityOperation(request);
    const actor = entityMutationActor(this.permissions, request, this.origin);
    try {
      const input = validateEntityCreate(await readEntityBody(request, operation));
      const entity = await this.entities.create(actor, input, operation);
      response.setHeader('Location', ENTITIES_PATH + '/' + entity.id);
      return entity;
    } finally {
      actor.digest.fill(0);
    }
  }

  @Patch(':entityId')
  async update(@Req() request: AuthenticatedRequest) {
    const operation = entityOperation(request);
    const id = entityTarget(request);
    const actor = entityMutationActor(this.permissions, request, this.origin);
    try {
      const input = validateEntityPatch(await readEntityBody(request, operation));
      return await this.entities.update(actor, id, input, operation);
    } finally {
      actor.digest.fill(0);
    }
  }

  @Delete(':entityId')
  @HttpCode(204)
  async delete(@Req() request: AuthenticatedRequest) {
    const operation = entityOperation(request);
    const id = entityTarget(request);
    const actor = entityMutationActor(this.permissions, request, this.origin);
    try {
      await this.entities.delete(actor, id, operation);
    } finally {
      actor.digest.fill(0);
    }
  }
}
