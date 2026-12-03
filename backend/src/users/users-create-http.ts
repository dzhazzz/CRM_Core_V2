import type { IncomingMessage, ServerResponse } from 'node:http';
import { performance } from 'node:perf_hooks';
import { maxAvatarBody } from '../file-storage/avatar-multipart.js';
import type { RawRoute } from '../initial-setup/initial-setup-http.js';
import { UsersFailure, USERS_PATH } from './users-http.js';

export const maxUsersJson = 65_536;
export const createResponseTimeout = 90_000;
const jsonType = /^application\/json(?:[ \t]*;[ \t]*charset[ \t]*=[ \t]*(?:utf-8|"utf-8"))?$/i;
const multipartType = /^multipart\/form-data[ \t]*;[ \t]*boundary[ \t]*=[ \t]*(?:"([0-9A-Za-z'()+_,./:=? -]{1,70})"|([0-9A-Za-z'+_.-]{1,70}))$/i;

export type CreateOperation = {
  deadline: number;
  signal: AbortSignal;
  commitSent: boolean;
};

export type CreateBody = { kind: 'json' | 'multipart'; contentType: string; contentLength?: number };

const operations = new WeakMap<IncomingMessage, CreateOperation>();

function reply(response: ServerResponse, error: UsersFailure): false {
  response.writeHead(error.getStatus(), { 'Content-Type': 'application/json; charset=utf-8' });
  response.end(JSON.stringify(error.getResponse()));
  return false;
}

function validFraming(request: IncomingMessage): boolean {
  const { 'content-length': length, 'transfer-encoding': transfer } = request.headersDistinct;
  if (length) return !transfer && length.length === 1 && /^[1-9][0-9]*$/.test(length[0]);
  if (transfer) return request.httpVersionMajor === 1 && request.httpVersionMinor === 1 &&
    transfer.length === 1 && /^chunked$/i.test(transfer[0]);
  return request.httpVersionMajor >= 2;
}

export function acceptUsersCreate(request: IncomingMessage, response: ServerResponse): boolean {
  response.setHeader('Cache-Control', 'no-store');
  // Do not drain incomplete or rejected request bodies merely to reuse the socket.
  if (request.httpVersionMajor === 1) response.setHeader('Connection', 'close');
  if (request.method !== 'POST' || request.url !== USERS_PATH || !validFraming(request)) {
    return reply(response, new UsersFailure('invalid_request'));
  }

  const cancellation = new AbortController();
  const operation = { deadline: performance.now() + createResponseTimeout, signal: cancellation.signal, commitSent: false };
  operations.set(request, operation);
  const disconnect = () => cancellation.abort(new UsersFailure('invalid_request'));
  const cleanup = () => {
    clearTimeout(timer);
    request.off('aborted', disconnect);
    response.off('close', closed);
    response.off('finish', cleanup);
  };
  const closed = () => {
    if (!response.writableFinished) disconnect();
    cleanup();
  };
  // This timer includes the AuthGuard and permission checks, before the controller is called.
  const timer = setTimeout(() => {
    const failure = new UsersFailure(operation.commitSent ? 'user_create_outcome_unknown' : 'user_create_timeout');
    cancellation.abort(failure);
    if (!response.headersSent && !response.destroyed) reply(response, failure);
  }, createResponseTimeout).unref();
  request.once('aborted', disconnect);
  response.once('close', closed);
  response.once('finish', cleanup);
  if (request.destroyed || response.destroyed) closed();
  return true;
}

export function usersCreateOperation(request: IncomingMessage): CreateOperation {
  const operation = operations.get(request);
  if (!operation) throw new UsersFailure('invalid_request');
  operation.signal.throwIfAborted();
  return operation;
}

export function usersCreateBody(request: IncomingMessage): CreateBody {
  const { 'content-encoding': encoding, 'content-type': type, 'content-length': length } = request.headersDistinct;
  if (type?.length !== 1 || (encoding && (encoding.length !== 1 || !/^identity$/i.test(encoding[0])))) {
    throw new UsersFailure('unsupported_media_type');
  }
  const contentType = type[0];
  const contentLength = length ? Number(length[0]) : undefined;
  if (jsonType.test(contentType)) {
    if (contentLength !== undefined && contentLength > maxUsersJson) throw new UsersFailure('payload_too_large');
    return { kind: 'json', contentType, contentLength };
  }
  if (/^multipart\/form-data(?:[ \t]*;|$)/i.test(contentType)) {
    return usersMultipartBody(request);
  }
  throw new UsersFailure('unsupported_media_type');
}

export function usersMultipartBody(request: IncomingMessage): {
  kind: 'multipart'; contentType: string; contentLength?: number;
} {
  const { 'content-encoding': encoding, 'content-type': type, 'content-length': length } = request.headersDistinct;
  if (type?.length !== 1 || !/^multipart\/form-data(?:[ \t]*;|$)/i.test(type[0]) ||
      (encoding && (encoding.length !== 1 || !/^identity$/i.test(encoding[0])))) {
    throw new UsersFailure('unsupported_media_type');
  }
  const contentType = type[0];
  const boundary = multipartType.exec(contentType);
  if (!boundary || (boundary[1] ?? boundary[2]).endsWith(' ')) throw new UsersFailure('invalid_request');
  const contentLength = length ? Number(length[0]) : undefined;
  if (contentLength !== undefined && contentLength > maxAvatarBody) throw new UsersFailure('payload_too_large');
  return { kind: 'multipart', contentType, contentLength };
}

function encodedUsersAlias(request: IncomingMessage): boolean {
  const path = request.url?.split('?', 1)[0] ?? '';
  if (!path.includes('%')) return false;
  try {
    return decodeURIComponent(path).replace(/\/+$/, '').toLowerCase() === USERS_PATH;
  } catch {
    return false;
  }
}

export const usersCreateRawRoute = {
  method: 'post', path: USERS_PATH, accept: acceptUsersCreate, alias: encodedUsersAlias,
} satisfies RawRoute;
