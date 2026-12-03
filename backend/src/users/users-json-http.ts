import type { IncomingMessage, ServerResponse } from 'node:http';
import { performance } from 'node:perf_hooks';
import { requestDeadlines } from '../security/request-deadline.js';
import type { RequestDeadline } from '../security/request-deadline.js';
import { RawJsonFailure, readRawJson } from '../security/raw-json.js';
import { UsersFailure } from './users-http.js';

const jsonType = /^application\/json(?:[ \t]*;[ \t]*charset[ \t]*=[ \t]*(?:utf-8|"utf-8"))?$/i;
const bodyLimit = 65_536;
const responseBudget = 15_000;

export type UsersJsonOperation = RequestDeadline & {
  deadline: number;
  beforeCommit: () => void;
  confirmCommit: () => void;
};
const operations = new WeakMap<IncomingMessage, UsersJsonOperation>();

export function matchesUsersPath(request: IncomingMessage, candidatePath: RegExp): boolean {
  const raw = request.url?.split('?', 1)[0] ?? '';
  const path = raw.replace(/^[a-z][a-z0-9+.-]*:\/\/[^/]+/i, '');
  if (candidatePath.test(path)) return true;
  // Recognize aliases in order to reject them. Never use a decoded path as an ID.
  const decoded = path.replace(/%([0-9a-f]{2})/gi, (_, hex: string) => String.fromCharCode(parseInt(hex, 16)))
    .replace(/[\\/]+/g, '/');
  if (candidatePath.test(decoded)) return true;
  if (!decoded.includes('/.')) return false;
  return candidatePath.test(new URL('http://users.invalid' + (decoded.startsWith('/') ? decoded : '/')).pathname);
}

export function replyUsersError(request: IncomingMessage, response: ServerResponse, error: UsersFailure): false {
  response.writeHead(error.getStatus(), { 'Content-Type': 'application/json; charset=utf-8' });
  response.end(request.method === 'HEAD' ? undefined : JSON.stringify(error.getResponse()));
  return false;
}

export function validUsersBodyFraming(request: IncomingMessage): boolean {
  const { 'content-length': length, 'transfer-encoding': transfer } = request.headersDistinct;
  if (request.httpVersionMajor >= 2) {
    return !transfer && (!length || (length.length === 1 && /^[1-9][0-9]*$/.test(length[0])));
  }
  if (length) return !transfer && length.length === 1 && /^[1-9][0-9]*$/.test(length[0]);
  return request.httpVersionMajor === 1 && request.httpVersionMinor === 1 &&
    transfer?.length === 1 && /^chunked$/i.test(transfer[0]);
}

type DeadlineErrors = Readonly<{ timeout: UsersFailure['code']; outcomeUnknown: UsersFailure['code'] }>;

export function acceptUsersJson(
  request: IncomingMessage, response: ServerResponse, errors: DeadlineErrors,
): boolean {
  return acceptUsersMutation(request, response, errors, { hasBody: true });
}

export function hasNoUsersBody(request: IncomingMessage): boolean {
  const { 'content-length': length, 'transfer-encoding': transfer } = request.headersDistinct;
  return !transfer && (!length || (length.length === 1 && length[0] === '0'));
}

export function acceptUsersMutation(
  request: IncomingMessage, response: ServerResponse, errors: DeadlineErrors,
  { hasBody, budget = responseBudget }: { hasBody: boolean; budget?: number },
): boolean {
  const http1 = request.httpVersionMajor === 1;
  const validFraming = hasBody ? validUsersBodyFraming(request) : hasNoUsersBody(request);
  if (http1 && (hasBody || !validFraming)) response.setHeader('Connection', 'close');
  if (!validFraming) {
    return replyUsersError(request, response, new UsersFailure('invalid_request'));
  }

  const deadline = performance.now() + budget;
  const controller = new AbortController();
  let commitSent = false;
  let committed = false;
  const expire = () => controller.abort(new UsersFailure(commitSent ? errors.outcomeUnknown : errors.timeout));
  const check = () => {
    if (performance.now() >= deadline) expire();
    controller.signal.throwIfAborted();
  };
  const beforeCommit = () => {
    check();
    commitSent = true;
  };
  const operation = { deadline, signal: controller.signal, check, beforeCommit, confirmCommit: () => { committed = true; } };
  operations.set(request, operation);
  requestDeadlines.set(request, operation);
  const disconnect = () => controller.abort(new UsersFailure(commitSent ? errors.outcomeUnknown : 'invalid_request'));
  const consumed = () => {
    if (hasBody && http1 && !response.headersSent) response.removeHeader('Connection');
  };
  const cleanup = () => {
    clearTimeout(timer);
    request.off('aborted', disconnect);
    request.off('end', consumed);
    response.off('close', closed);
    response.off('finish', cleanup);
  };
  const closed = () => {
    if (!response.writableFinished) disconnect();
    cleanup();
  };
  const timer = setTimeout(() => {
    expire();
    if (!committed && !response.headersSent && !response.destroyed) {
      replyUsersError(request, response, controller.signal.reason as UsersFailure);
    }
  }, budget).unref();
  request.once('aborted', disconnect);
  request.once('end', consumed);
  response.once('close', closed);
  response.once('finish', cleanup);
  if (request.destroyed || response.destroyed) closed();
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
