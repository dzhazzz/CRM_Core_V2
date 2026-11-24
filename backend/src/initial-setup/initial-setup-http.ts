import { HttpException } from '@nestjs/common';
import type { INestApplication } from '@nestjs/common';
import type { IncomingMessage, ServerResponse } from 'node:http';

export const SETUP_PATH = '/api/v1/initial-setup';
export const SETUP_COMPLETE_ACTION = 'complete';
const SETUP_COMPLETE_PATH = `${SETUP_PATH}/${SETUP_COMPLETE_ACTION}`;
const MAX_BODY_BYTES = 8192;
const BODY_TIMEOUT_MS = 5000;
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

export function registerHttpBodyParsers(app: INestApplication): void {
  if (!('useBodyParser' in app) || typeof app.useBodyParser !== 'function') {
    throw new Error('NestJS Express body parsers are unavailable');
  }
  const rawRequests = new WeakSet<IncomingMessage>();
  // Match with the same Express router as the controller, including aliases
  // that the controller must reject before anything reads their body.
  app.getHttpAdapter().post(SETUP_COMPLETE_PATH, (request: IncomingMessage, _response: ServerResponse, next) => {
    rawRequests.add(request);
    next?.();
  });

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

function readBody(request: IncomingMessage): Promise<Buffer> {
  if (request.destroyed || request.readableEnded) {
    return Promise.reject(new SetupFailure('invalid_request'));
  }
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    const timer = setTimeout(() => fail('request_timeout'), BODY_TIMEOUT_MS);
    function cleanup() {
      clearTimeout(timer);
      request.off('data', data);
      request.off('end', end);
      request.off('close', interrupted);
      request.off('error', interrupted);
    }
    function fail(code: 'request_timeout' | 'payload_too_large' | 'invalid_request') {
      cleanup();
      request.pause();
      reject(new SetupFailure(code));
    }
    function interrupted() { fail('invalid_request'); }
    function data(chunk: Buffer) {
      size += chunk.byteLength;
      if (size > MAX_BODY_BYTES) {
        fail('payload_too_large');
        return;
      }
      chunks.push(chunk);
    }
    function end() {
      cleanup();
      resolve(Buffer.concat(chunks, size));
    }
    request.on('data', data);
    request.once('end', end);
    request.once('close', interrupted);
    request.once('error', interrupted);
  });
}

export async function readSetupJson(request: IncomingMessage): Promise<unknown> {
  const body = await readBody(request);
  let text: string;
  let value: unknown;
  try {
    text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(body);
    value = JSON.parse(text);
  } catch {
    throw new SetupFailure('invalid_json');
  } finally {
    body.fill(0);
  }
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new SetupFailure('invalid_request');
  }
  // JSON.parse validates syntax. Scan structural tokens only to recover duplicate top-level keys.
  const keys = new Set<string>();
  let depth = 0;
  let nextIsKey = false;
  for (const [token] of text.matchAll(/"(?:[^"\\]|\\[\s\S])*"|[{}\[\],:]/g)) {
    if (token === '{' || token === '[') {
      depth++;
      if (depth === 1) nextIsKey = true;
    } else if (token === '}' || token === ']') {
      depth--;
    } else if (depth === 1 && token === ',') {
      nextIsKey = true;
    } else if (depth === 1 && nextIsKey && token.startsWith('"')) {
      const key = JSON.parse(token) as string;
      if (keys.has(key)) throw new SetupFailure('duplicate_field');
      keys.add(key);
      nextIsKey = false;
    }
  }
  return value;
}
