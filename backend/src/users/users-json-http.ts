import type { IncomingMessage, ServerResponse } from 'node:http';
import { hasNoRawBody, matchesRawPath, replyRawError, startRawOperation, validRawBodyFraming } from '../security/raw-http.js';
import type { RawRequestOperation } from '../security/raw-http.js';
import { RawJsonFailure, readRawJson } from '../security/raw-json.js';
import { UsersFailure } from './users-http.js';

export { hasNoRawBody as hasNoUsersBody, matchesRawPath as matchesUsersPath, replyRawError as replyUsersError,
  validRawBodyFraming as validUsersBodyFraming };

const jsonType = /^application\/json(?:[ \t]*;[ \t]*charset[ \t]*=[ \t]*(?:utf-8|"utf-8"))?$/i;
const bodyLimit = 65_536;
const responseBudget = 15_000;

export type UsersJsonOperation = RawRequestOperation;
const operations = new WeakMap<IncomingMessage, UsersJsonOperation>();

type DeadlineErrors = Readonly<{ timeout: UsersFailure['code']; outcomeUnknown: UsersFailure['code'] }>;

export function acceptUsersJson(
  request: IncomingMessage, response: ServerResponse, errors: DeadlineErrors,
): boolean {
  return acceptUsersMutation(request, response, errors, { hasBody: true });
}

export function acceptUsersMutation(
  request: IncomingMessage, response: ServerResponse, errors: DeadlineErrors,
  { hasBody, budget = responseBudget }: { hasBody: boolean; budget?: number },
): boolean {
  const http1 = request.httpVersionMajor === 1;
  const validFraming = hasBody ? validRawBodyFraming(request) : hasNoRawBody(request);
  if (http1 && (hasBody || !validFraming)) response.setHeader('Connection', 'close');
  if (!validFraming) {
    return replyRawError(request, response, new UsersFailure('invalid_request'));
  }

  const operation = startRawOperation(request, response, budget, hasBody, (afterCommit, disconnected) =>
    new UsersFailure(afterCommit ? errors.outcomeUnknown : disconnected ? 'invalid_request' : errors.timeout));
  operations.set(request, operation);
  return true;
}

export function usersJsonOperation(request: IncomingMessage): UsersJsonOperation {
  const operation = operations.get(request);
  if (!operation) throw new UsersFailure('invalid_request');
  operation.check();
  return operation;
}

export async function readUsersJson(request: IncomingMessage, operation: UsersJsonOperation): Promise<Record<string, unknown>> {
  operation.check();
  const { 'content-type': type, 'content-encoding': encoding, 'content-length': length } = request.headersDistinct;
  if (type?.length !== 1 || !jsonType.test(type[0]) ||
      (encoding && (encoding.length !== 1 || encoding[0] !== 'identity'))) {
    throw new UsersFailure('unsupported_media_type');
  }
  if (length && Number(length[0]) > bodyLimit) throw new UsersFailure('payload_too_large');
  try {
    const body = await readRawJson(request, bodyLimit, operation.signal);
    operation.check();
    return body;
  } catch (error) {
    operation.check();
    if (error instanceof RawJsonFailure) throw new UsersFailure(error.code);
    throw error;
  }
}
