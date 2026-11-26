import { HttpException } from '@nestjs/common';
import type { INestApplication } from '@nestjs/common';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { RawJsonFailure, readRawJson } from '../security/raw-json.js';

export const SETUP_PATH = '/api/v1/initial-setup';
export const SETUP_COMPLETE_ACTION = 'complete';
const SETUP_COMPLETE_PATH = `${SETUP_PATH}/${SETUP_COMPLETE_ACTION}`;
const MAX_BODY_BYTES = 8192;
const JSON_TYPE = /^application\/json(?:\s*;\s*charset\s*=\s*(?:utf-8|"utf-8"))?$/i;

const statuses = {
  invalid_request: 400, invalid_json: 400, duplicate_field: 400,
  setup_request_rejected: 403, request_timeout: 408, setup_completed: 409,
  payload_too_large: 413, unsupported_media_type: 415, validation_failed: 422,
  setup_busy: 429, setup_state_invalid: 500, setup_failed: 500,
  database_unavailable: 503, setup_lock_timeout: 503, setup_outcome_unknown: 503,
} as const;

export class SetupFailure extends HttpException {
  constructor(
    readonly code: keyof typeof statuses,
    fields?: readonly { field: string; code: string }[],
  ) {
    super({ error: fields ? { code, fields } : { code } }, statuses[code]);
  }
}

export function registerHttpBodyParsers(
  app: INestApplication,
  rawRoutes: readonly { method: 'get' | 'post'; path: string }[] = [],
): void {
  if (!('useBodyParser' in app) || typeof app.useBodyParser !== 'function') {
    throw new Error('NestJS Express body parsers are unavailable');
  }
  const rawRequests = new WeakSet<IncomingMessage>();
  // Match with the same Express router as the controller, including aliases
  // that the controller must reject before anything reads their body.
  const adapter = app.getHttpAdapter();
  for (const { method, path } of [{ method: 'post' as const, path: SETUP_COMPLETE_PATH }, ...rawRoutes]) {
    adapter[method](path, (request: IncomingMessage, _response: ServerResponse, next) => {
      rawRequests.add(request);
      next?.();
    });
  }

  const parseOtherBodies = (mediaType: string) =>
    (request: IncomingMessage & { is(type: string): string | false | null }) =>
      !rawRequests.has(request) && Boolean(request.is(mediaType));

  app.useBodyParser('json', { type: parseOtherBodies('application/json') });
  app.useBodyParser('urlencoded', {
    type: parseOtherBodies('application/x-www-form-urlencoded'),
    extended: true,
  });
}

export function checkSetupPost(request: IncomingMessage): void {
  // Check the raw URL in the same handler that can perform the write.
  if (request.url !== SETUP_COMPLETE_PATH) throw new SetupFailure('invalid_request');
  const headers = request.headersDistinct;
  const site = headers['sec-fetch-site'];
  if (headers['x-crm-setup']?.length !== 1 || headers['x-crm-setup'][0] !== '1' ||
      (site && (site.length !== 1 || site[0] !== 'same-origin'))) {
    throw new SetupFailure('setup_request_rejected');
  }
  const type = headers['content-type'];
  const encoding = headers['content-encoding'];
  if (type?.length !== 1 || !JSON_TYPE.test(type[0]) ||
      (encoding && (encoding.length !== 1 || encoding[0].toLowerCase() !== 'identity'))) {
    throw new SetupFailure('unsupported_media_type');
  }
  if (Number(request.headers['content-length']) > MAX_BODY_BYTES) {
    throw new SetupFailure('payload_too_large');
  }
}

export async function readSetupJson(request: IncomingMessage): Promise<unknown> {
  try {
    return await readRawJson(request, MAX_BODY_BYTES);
  } catch (error) {
    if (error instanceof RawJsonFailure) throw new SetupFailure(error.code);
    throw error;
  }
}
