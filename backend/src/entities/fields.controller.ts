import { Controller, Delete, Get, HttpCode, Inject, Patch, Post, Req, Res } from '@nestjs/common';
import type { ServerResponse } from 'node:http';
import type { AuthenticatedRequest } from '../auth/auth.guard.js';
import { PUBLIC_ORIGIN } from '../config/config.module.js';
import { PermissionEngine } from '../permissions/permission-engine.js';
import { ENTITIES_PATH, entityOperation, fieldTarget, readEntityBody } from './entities-http.js';
import { entityMutationActor, requireEntityRequest } from './entities-permission.js';
import { validateFieldCreate, validateFieldPatch } from './fields-validation.js';
import { FieldsService } from './fields.service.js';

const bodyPolicy = { maxBytes: 131_072, rejectNestedDuplicates: true } as const;

@Controller(ENTITIES_PATH + '/:entityId/fields')
export class FieldsController {
  constructor(
    private readonly fields: FieldsService,
    private readonly permissions: PermissionEngine,
    @Inject(PUBLIC_ORIGIN) private readonly origin: string,
  ) {}

  @Get()
  async list(@Req() request: AuthenticatedRequest, @Res() response: ServerResponse) {
    const operation = entityOperation(request);
    requireEntityRequest(this.permissions, request);
    const json = await this.fields.list(fieldTarget(request).entityId, operation);
    operation.check();
    response.setHeader('Content-Type', 'application/json; charset=utf-8');
    response.end(json);
  }

  @Get(':fieldId')
  get(@Req() request: AuthenticatedRequest) {
    const operation = entityOperation(request);
    requireEntityRequest(this.permissions, request);
    const { entityId, fieldId } = fieldTarget(request);
    return this.fields.get(entityId, fieldId!, operation);
  }

  @Post()
  @HttpCode(201)
  async create(@Req() request: AuthenticatedRequest, @Res({ passthrough: true }) response: ServerResponse) {
    const operation = entityOperation(request);
    const { entityId } = fieldTarget(request);
    const actor = entityMutationActor(this.permissions, request, this.origin);
    try {
      const input = validateFieldCreate(await readEntityBody(request, operation, bodyPolicy));
      const field = await this.fields.create(actor, entityId, input, operation);
      response.setHeader('Location', ENTITIES_PATH + '/' + entityId + '/fields/' + field.id);
      return field;
    } finally {
      actor.digest.fill(0);
    }
  }

  @Patch(':fieldId')
  async update(@Req() request: AuthenticatedRequest) {
    const operation = entityOperation(request);
    const { entityId, fieldId } = fieldTarget(request);
    const actor = entityMutationActor(this.permissions, request, this.origin);
    try {
      const input = await readEntityBody(request, operation, bodyPolicy);
      validateFieldPatch(input);
      return await this.fields.update(actor, entityId, fieldId!, input, operation);
    } finally {
      actor.digest.fill(0);
    }
  }

  @Delete(':fieldId')
  @HttpCode(204)
  async delete(@Req() request: AuthenticatedRequest) {
    const operation = entityOperation(request);
    const { entityId, fieldId } = fieldTarget(request);
    const actor = entityMutationActor(this.permissions, request, this.origin);
    try {
      await this.fields.delete(actor, entityId, fieldId!, operation);
    } finally {
      actor.digest.fill(0);
    }
  }
}
