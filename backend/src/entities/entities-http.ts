import type { IncomingMessage, ServerResponse } from 'node:http';
import type { RawRoute } from '../initial-setup/initial-setup-http.js';
import { hasNoRawBody, matchesRawPath, replyRawError, startRawOperation, validRawBodyFraming } from '../security/raw-http.js';
import type { RawRequestOperation } from '../security/raw-http.js';
import { RawJsonFailure, readRawJson } from '../security/raw-json.js';
import { EntityFailure } from './entities-errors.js';

export const ENTITIES_PATH = '/api/v1/entities';
const candidatePath = /^\/api\/v1\/entities(?:\/.*)?$/i;
export const uuid = '[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}';
const detailPath = new RegExp('^' + ENTITIES_PATH + '/' + uuid + '$(?![\\s\\S])');
const fieldsPath = new RegExp('^' + ENTITIES_PATH + '/(' + uuid + ')/fields(?:/(' + uuid + '))?$(?![\\s\\S])');
const recordsPath = new RegExp('^' + ENTITIES_PATH + '/(' + uuid + ')/records(?:/([1-9][0-9]{0,9}))?$(?![\\s\\S])');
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
    const path = raw.split('?', 1)[0];
    const collection = path === ENTITIES_PATH;
    const fields = fieldsPath.exec(raw);
    const records = recordsPath.exec(path);
    if ((!collection && !fields && !records && !detailPath.test(raw)) ||
        (records?.[2] && (Number(records[2]) > 2_147_483_647 || raw !== path))) {
      return reject(request, response, new EntityFailure('invalid_request'));
    }

    const methods = records ? (records[2] ? ['GET', 'PATCH'] : ['GET', 'POST']) :
      collection || (fields && !fields[2]) ? ['GET', 'POST'] : ['GET', 'PATCH', 'DELETE'];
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
    const operation = startRawOperation(request, response, requestBudget, hasBody, (afterCommit, disconnected) => {
      if (afterCommit) return new EntityFailure(records ? 'record_outcome_unknown' :
        fields ? 'field_outcome_unknown' : 'entity_outcome_unknown');
      if (disconnected) return new EntityFailure('invalid_request');
      return new EntityFailure(records ? 'records_unavailable' : fields ? 'fields_unavailable' : 'entities_unavailable');
    });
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

export function fieldTarget(request: IncomingMessage): { entityId: string; fieldId?: string } {
  const match = fieldsPath.exec(request.url ?? '');
  if (!match) throw new EntityFailure('invalid_request');
  return { entityId: match[1], fieldId: match[2] };
}

export function recordTarget(request: IncomingMessage) {
  const raw = request.url ?? '';
  const separator = raw.indexOf('?');
  const path = separator < 0 ? raw : raw.slice(0, separator);
  const match = recordsPath.exec(path);
  if (!match) throw new EntityFailure('invalid_request');
  return {
    entityId: match[1], recordId: match[2] ? Number(match[2]) : undefined,
    query: separator < 0 ? undefined : raw.slice(separator + 1),
  };
}

export async function readEntityBody(request: IncomingMessage, operation: RawRequestOperation,
  policy?: { maxBytes: number; rejectNestedDuplicates: true }): Promise<Record<string, unknown>> {
  operation.check();
  const { 'content-type': type, 'content-encoding': encoding, 'content-length': length } = request.headersDistinct;
  if (type?.length !== 1 || !jsonType.test(type[0]) ||
      (encoding && (encoding.length !== 1 || encoding[0].toLowerCase() !== 'identity'))) {
    throw new EntityFailure('unsupported_media_type');
  }
  const limit = policy?.maxBytes ?? maxBodyBytes;
  if (length && Number(length[0]) > limit) throw new EntityFailure('payload_too_large');
  try {
    const body = await readRawJson(request, limit, operation.signal, policy?.rejectNestedDuplicates);
    operation.check();
    return body;
  } catch (error) {
    operation.check();
    if (error instanceof RawJsonFailure) throw new EntityFailure(error.code);
    throw error;
  }
}
