import type { IncomingMessage, ServerResponse } from 'node:http';
import { performance } from 'node:perf_hooks';
import type { RawRoute } from '../initial-setup/initial-setup-http.js';
import { requestDeadlines } from '../security/request-deadline.js';
import type { RequestDeadline } from '../security/request-deadline.js';
import { RawJsonFailure, readRawJson } from '../security/raw-json.js';
import { USERS_PATH, UsersFailure } from './users-http.js';

const profilePath = /^\/api\/v1\/users\/([0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12})$/;
const candidatePath = /^\/api\/v1\/users\/[^/]+\/*$/i;
const jsonType = /^application\/json(?:[ \t]*;[ \t]*charset[ \t]*=[ \t]*(?:utf-8|"utf-8"))?$/i;
const bodyLimit = 65_536;
const responseBudget = 15_000;

export type ProfileOperation = RequestDeadline & { beforeCommit: () => void };
const operations = new WeakMap<IncomingMessage, ProfileOperation>();

function isProfileRequest(request: IncomingMessage): boolean {
  const raw = request.url?.split('?', 1)[0] ?? '';
  const path = raw.replace(/^[a-z][a-z0-9+.-]*:\/\/[^/]+/i, '');
  if (candidatePath.test(path)) return true;
  // Recognize aliases in order to reject them. Never use a decoded path as an ID.
  const decoded = path.replace(/%([0-9a-f]{2})/gi, (_, hex: string) => String.fromCharCode(parseInt(hex, 16)))
    .replace(/[\\/]+/g, '/');
  if (candidatePath.test(decoded)) return true;
  if (!decoded.includes('/.')) return false;
  return candidatePath.test(new URL('http://profile.invalid' + (decoded.startsWith('/') ? decoded : '/')).pathname);
}

export function profileTarget(request: IncomingMessage): string {
  const match = profilePath.exec(request.url ?? '');
  if (!match) throw new UsersFailure('invalid_request');
  return match[1];
}

function reply(request: IncomingMessage, response: ServerResponse, error: UsersFailure): false {
  response.writeHead(error.getStatus(), { 'Content-Type': 'application/json; charset=utf-8' });
  response.end(request.method === 'HEAD' ? undefined : JSON.stringify(error.getResponse()));
  return false;
}

function validPatchFraming(request: IncomingMessage): boolean {
  const { 'content-length': length, 'transfer-encoding': transfer } = request.headersDistinct;
  if (request.httpVersionMajor >= 2) {
    return !transfer && (!length || (length.length === 1 && /^[1-9][0-9]*$/.test(length[0])));
  }
  if (length) return !transfer && length.length === 1 && /^[1-9][0-9]*$/.test(length[0]);
  return request.httpVersionMajor === 1 && request.httpVersionMinor === 1 &&
    transfer?.length === 1 && /^chunked$/i.test(transfer[0]);
}

function acceptProfile(request: IncomingMessage, response: ServerResponse): boolean {
  response.setHeader('Cache-Control', 'no-store');
  const http1 = request.httpVersionMajor === 1;
  if (!profilePath.test(request.url ?? '')) {
    if (http1) response.setHeader('Connection', 'close');
    return reply(request, response, new UsersFailure('invalid_request'));
  }
  if (request.method !== 'GET' && request.method !== 'PATCH') {
    if (http1) response.setHeader('Connection', 'close');
    response.setHeader('Allow', 'GET, PATCH');
    return reply(request, response, new UsersFailure('method_not_allowed'));
  }
  if (request.method === 'GET') {
    const { 'content-length': length, 'transfer-encoding': transfer } = request.headersDistinct;
    if (transfer || (length && (length.length !== 1 || length[0] !== '0'))) {
      if (http1) response.setHeader('Connection', 'close');
      return reply(request, response, new UsersFailure('invalid_request'));
    }
    return true;
  }
  if (http1) response.setHeader('Connection', 'close');
  if (!validPatchFraming(request)) return reply(request, response, new UsersFailure('invalid_request'));

  const deadline = performance.now() + responseBudget;
  const controller = new AbortController();
  let commitSent = false;
  const expire = () => controller.abort(new UsersFailure(commitSent ? 'user_update_outcome_unknown' : 'user_update_timeout'));
  const check = () => {
    if (performance.now() >= deadline) expire();
    controller.signal.throwIfAborted();
  };
  const beforeCommit = () => {
    check();
    commitSent = true;
  };
  const operation = { signal: controller.signal, check, beforeCommit };
  operations.set(request, operation);
  requestDeadlines.set(request, operation);
  const disconnect = () => controller.abort(new UsersFailure(commitSent ? 'user_update_outcome_unknown' : 'invalid_request'));
  const consumed = () => {
    if (http1 && !response.headersSent) response.removeHeader('Connection');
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
    if (!response.headersSent && !response.destroyed) reply(request, response, controller.signal.reason as UsersFailure);
  }, responseBudget).unref();
  request.once('aborted', disconnect);
  request.once('end', consumed);
  response.once('close', closed);
  response.once('finish', cleanup);
  if (request.destroyed || response.destroyed) closed();
  return true;
}

export const usersProfileRawRoute = { match: isProfileRequest, accept: acceptProfile } satisfies RawRoute;

export function profileOperation(request: IncomingMessage): ProfileOperation {
  const operation = operations.get(request);
  if (!operation) throw new UsersFailure('invalid_request');
  operation.check();
  return operation;
}

export async function readProfilePatch(request: IncomingMessage, operation: ProfileOperation): Promise<Record<string, unknown>> {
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
