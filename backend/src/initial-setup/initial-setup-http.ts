import { HttpException } from '@nestjs/common';
import type { INestApplication } from '@nestjs/common';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { isClosingHttpConnection } from '../security/raw-http.js';
import { maxSetupBody } from './initial-setup-multipart.js';
import type { MultipartInput } from './initial-setup-multipart.js';

export const SETUP_PATH = '/api/v1/initial-setup';
export const SETUP_COMPLETE_ACTION = 'complete';
const SETUP_COMPLETE_PATH = `${SETUP_PATH}/${SETUP_COMPLETE_ACTION}`;
const MULTIPART_TYPE = /^multipart\/form-data(?:\s*;|$)/i;

const statuses = {
  invalid_request: 400, invalid_json: 400, duplicate_field: 400,
  setup_request_rejected: 403, request_timeout: 408, setup_completed: 409,
  payload_too_large: 413, unsupported_media_type: 415, validation_failed: 422,
  setup_busy: 429, auth_busy: 429, setup_state_invalid: 500, setup_failed: 500,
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

type RawHandler = (request: IncomingMessage, response: ServerResponse) => boolean;

export type RawRoute = {
  method: 'get' | 'post';
  path: string;
  accept?: RawHandler;
  alias?: (request: IncomingMessage) => boolean;
} | {
  match: (request: IncomingMessage) => boolean;
  accept: RawHandler;
};

export function registerHttpBodyParsers(app: INestApplication, rawRoutes: readonly RawRoute[] = []): void {
  if (!('useBodyParser' in app) || typeof app.useBodyParser !== 'function') {
    throw new Error('NestJS Express body parsers are unavailable');
  }
  const rawRequests = new WeakSet<IncomingMessage>();
  app.use((request: IncomingMessage, _response: ServerResponse, next: () => void) => {
    if (!isClosingHttpConnection(request)) next();
  });
  // Match with the same Express router as the controller, including aliases
  // that the controller must reject before anything reads their body.
  const adapter = app.getHttpAdapter();
  const routes: readonly RawRoute[] = [{ method: 'post', path: SETUP_COMPLETE_PATH }, ...rawRoutes];
  for (const route of routes) {
    const handle = (request: IncomingMessage, response: ServerResponse, next?: Function) => {
      if (route.accept && !route.accept(request, response)) return;
      rawRequests.add(request);
      next?.();
    };
    if ('match' in route) {
      app.use((request: IncomingMessage, response: ServerResponse, next: () => void) => {
        if (route.match(request)) handle(request, response, next);
        else next();
      });
    } else {
      adapter[route.method](route.path, handle);
    }
  }

  const aliasRoutes = rawRoutes.filter(route => 'method' in route && route.alias);
  if (aliasRoutes.length) {
    app.use((request: IncomingMessage, response: ServerResponse, next: () => void) => {
      const match = aliasRoutes.find(route => 'method' in route && request.method === route.method.toUpperCase() && route.alias?.(request));
      if (match?.accept && !match.accept(request, response)) return;
      next();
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

export function checkSetupPost(request: IncomingMessage): MultipartInput {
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
  if (type?.length !== 1 || !MULTIPART_TYPE.test(type[0]) ||
      (encoding && (encoding.length !== 1 || encoding[0].toLowerCase() !== 'identity'))) {
    throw new SetupFailure('unsupported_media_type');
  }
  const length = request.headers['content-length'];
  const contentLength = length === undefined ? undefined : Number(length);
  if (contentLength !== undefined && contentLength > maxSetupBody) {
    throw new SetupFailure('payload_too_large');
  }
  return { contentType: type[0], contentEncoding: encoding?.[0], contentLength };
}
