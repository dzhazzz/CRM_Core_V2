import { Controller, Get, Inject, Patch, Post, Req, Res } from '@nestjs/common';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { performance } from 'node:perf_hooks';
import { finished } from 'node:stream/promises';
import type { AuthenticatedRequest } from '../auth/auth.guard.js';
import { PUBLIC_ORIGIN } from '../config/config.module.js';
import { PermissionEngine } from '../permissions/permission-engine.js';
import { stopHttpPipelining } from '../security/raw-http.js';
import { RAW_JSON_BODY_TIMEOUT_MS } from '../security/raw-json.js';
import { EntityFailure } from './entities-errors.js';
import { ENTITIES_PATH, entityOperation, readEntityBody, recordTarget } from './entities-http.js';
import { entityMutationActor, requireEntityRequest } from './entities-permission.js';
import { writeRecordChunk } from './records-serialization.js';
import { RecordsService } from './records.service.js';
import { parseRecordChange, parseRecordQuery, recordValueLimit } from './records-validation.js';

const uploadDrainBeforeReplyMs = 250;

function replyRecordTooLarge(request: IncomingMessage, response: ServerResponse, error: EntityFailure,
  deadline: number): Promise<void> {
  const body = JSON.stringify(error.getResponse());
  stopHttpPipelining(request);
  const headers = {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    ...(request.httpVersionMajor === 1 ? { Connection: 'close' } : {}),
  };
  if (request.complete || request.destroyed) {
    response.writeHead(413, headers).end(body);
    return Promise.resolve();
  }
  // Give an upload already in flight a short chance to reach its framing boundary.
  // For a slow or stalled upload, send the complete 413 before closing the socket.
  return new Promise(resolve => {
    let discarded = 0;
    const remaining = Math.max(0, deadline - performance.now());
    const reply = setTimeout(send, Math.min(uploadDrainBeforeReplyMs, remaining)).unref();
    const timer = setTimeout(finish, remaining).unref();
    function send() {
      if (!response.destroyed && !response.headersSent) response.writeHead(413, headers).write(body);
    }
    function finish() {
      clearTimeout(reply);
      clearTimeout(timer);
      request.off('data', discard);
      request.off('end', finish);
      request.off('error', finish);
      request.off('close', finish);
      response.off('close', finish);
      response.off('finish', finish);
      if (!response.destroyed && !response.writableEnded) {
        send();
        response.end();
      }
      resolve();
    }
    function discard(chunk: Buffer) {
      discarded += chunk.byteLength;
      if (discarded > recordValueLimit + 1) {
        request.pause();
        finish();
      }
    }
    request.on('data', discard);
    request.once('end', finish);
    request.once('error', finish);
    request.once('close', finish);
    response.once('close', finish);
    response.once('finish', finish);
    request.resume();
  });
}

@Controller(ENTITIES_PATH + '/:entityId/records')
export class RecordsController {
  constructor(
    private readonly records: RecordsService,
    private readonly permissions: PermissionEngine,
    @Inject(PUBLIC_ORIGIN) private readonly origin: string,
  ) {}

  @Get()
  list(@Req() request: AuthenticatedRequest, @Res() response: ServerResponse) {
    return this.read(request, response, false);
  }

  @Get(':recordId')
  get(@Req() request: AuthenticatedRequest, @Res() response: ServerResponse) {
    return this.read(request, response, true);
  }

  @Post()
  create(@Req() request: AuthenticatedRequest, @Res() response: ServerResponse) {
    return this.save(request, response, false);
  }

  @Patch(':recordId')
  update(@Req() request: AuthenticatedRequest, @Res() response: ServerResponse) {
    return this.save(request, response, true);
  }

  private async read(request: AuthenticatedRequest, response: ServerResponse, detail: boolean) {
    const operation = entityOperation(request);
    requireEntityRequest(this.permissions, request, 'records:manage');
    const { entityId, recordId, query } = recordTarget(request);
    const write = writeRecordChunk(response, operation);
    try {
      if (detail) {
        await this.records.get(entityId, recordId!, operation, write);
      } else {
        const chunks = await this.records.list(entityId, parseRecordQuery(query), operation);
        for (const chunk of chunks) await write(chunk);
      }
      operation.check();
      response.end();
      await finished(response, { signal: operation.signal, cleanup: true });
    } catch (error) {
      if (response.headersSent || response.destroyed) response.destroy();
      else throw error;
    }
  }

  private async save(request: AuthenticatedRequest, response: ServerResponse, patch: boolean) {
    const operation = entityOperation(request);
    const { entityId, recordId } = recordTarget(request);
    const actor = entityMutationActor(this.permissions, request, this.origin, 'records:manage');
    const bodyDeadline = Math.min(operation.deadline, performance.now() + RAW_JSON_BODY_TIMEOUT_MS);
    try {
      const body = await readEntityBody(request, operation, { maxBytes: recordValueLimit, rejectNestedDuplicates: true });
      await this.records.save(actor, entityId, recordId, parseRecordChange(body, patch), operation, id => {
        response.statusCode = patch ? 200 : 201;
        if (!patch) response.setHeader('Location', ENTITIES_PATH + '/' + entityId + '/records/' + id);
      }, writeRecordChunk(response, operation));
      operation.check();
      response.end();
      await finished(response, { signal: operation.signal, cleanup: true });
    } catch (error) {
      if (response.headersSent || response.destroyed) response.destroy();
      else if (error instanceof EntityFailure && error.code === 'payload_too_large') {
        return replyRecordTooLarge(request, response, error, bodyDeadline);
      } else {
        response.removeHeader('Location');
        throw error;
      }
    } finally {
      actor.digest.fill(0);
    }
  }
}
