import type { IncomingMessage, ServerResponse } from 'node:http';
import type { RawRoute } from '../initial-setup/initial-setup-http.js';
import { hasNoRawBody, matchesRawPath, replyRawError, startRawOperation, validRawBodyFraming } from '../security/raw-http.js';
import type { RawRequestOperation } from '../security/raw-http.js';
import { RawJsonFailure, readRawJson } from '../security/raw-json.js';
import { EntityFailure } from './entities-errors.js';

export const ENTITIES_PATH = '/api/v1/entities';
const candidatePath = /^\/api\/v1\/entities(?:\/.*)?$/i;
const detailPath = /^\/api\/v1\/entities\/[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$(?![\s\S])/;
const jsonType = /^application\/json(?:[ \t]*;[ \t]*charset[ \t]*=[ \t]*(?:utf-8|"utf-8"))?$/i;
const maxBodyBytes = 32_768;
const requestBudget = 15_000;
const operations = new WeakMap<IncomingMessage, RawRequestOperation>();

function reject(request: IncomingMessage, response: ServerResponse, error: EntityFailure): false {
  if (request.httpVersionMajor === 1) response.setHeader('Connection', 'close');
  return replyRawError(request, response, error);
}

export const entitiesRawRoute = {
  match: request => matchesRawPath(request, candidatePath),
  accept(request, response) {
    response.setHeader('Cache-Control', 'no-store');
    const raw = request.url ?? '';
    const collection = raw.split('?', 1)[0] === ENTITIES_PATH;
    if (!collection && !detailPath.test(raw)) {
      return reject(request, response, new EntityFailure('invalid_request'));
    }

    const methods = collection ? ['GET', 'POST'] : ['GET', 'PATCH', 'DELETE'];
    const method = request.method ?? '';
    if (!methods.includes(method)) {
      response.setHeader('Allow', methods.join(', '));
      return reject(request, response, new EntityFailure('method_not_allowed'));
    }

    const hasBody = method === 'POST' || method === 'PATCH';
    if ((method !== 'GET' && raw.includes('?')) || !(hasBody ? validRawBodyFraming(request) : hasNoRawBody(request))) {
      return reject(request, response, new EntityFailure('invalid_request'));
    }
    if (hasBody && request.httpVersionMajor === 1) response.setHeader('Connection', 'close');
    const operation = startRawOperation(request, response, requestBudget, hasBody, (afterCommit, disconnected) =>
      new EntityFailure(afterCommit ? 'entity_outcome_unknown' : disconnected ? 'invalid_request' : 'entities_unavailable'));
    operations.set(request, operation);
    return true;
  },
} satisfies RawRoute;

export function entityOperation(request: IncomingMessage): RawRequestOperation {
  const operation = operations.get(request);
  if (!operation) throw new EntityFailure('invalid_request');
  operation.check();
  return operation;
}

export function entityTarget(request: IncomingMessage): string {
  const raw = request.url ?? '';
  if (!detailPath.test(raw)) throw new EntityFailure('invalid_request');
  return raw.slice(ENTITIES_PATH.length + 1);
}

export async function readEntityBody(request: IncomingMessage, operation: RawRequestOperation): Promise<Record<string, unknown>> {
  operation.check();
  const { 'content-type': type, 'content-encoding': encoding, 'content-length': length } = request.headersDistinct;
  if (type?.length !== 1 || !jsonType.test(type[0]) ||
      (encoding && (encoding.length !== 1 || encoding[0].toLowerCase() !== 'identity'))) {
    throw new EntityFailure('unsupported_media_type');
  }
  if (length && Number(length[0]) > maxBodyBytes) throw new EntityFailure('payload_too_large');
  try {
    const body = await readRawJson(request, maxBodyBytes, operation.signal);
    operation.check();
    return body;
  } catch (error) {
    operation.check();
    if (error instanceof RawJsonFailure) throw new EntityFailure(error.code);
    throw error;
  }
}
