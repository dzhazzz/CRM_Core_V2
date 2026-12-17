import type { HttpException } from '@nestjs/common';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { performance } from 'node:perf_hooks';
import { requestDeadlines } from './request-deadline.js';
import type { RequestDeadline } from './request-deadline.js';

export type RawRequestOperation = RequestDeadline & {
  deadline: number;
  beforeCommit: () => void;
  confirmCommit: () => void;
};

const closingConnections = new WeakSet<IncomingMessage['socket']>();

export function stopHttpPipelining(request: IncomingMessage): void {
  if (request.httpVersionMajor === 1) closingConnections.add(request.socket);
}

export function isClosingHttpConnection(request: IncomingMessage): boolean {
  return closingConnections.has(request.socket);
}

export function matchesRawPath(request: IncomingMessage, candidatePath: RegExp): boolean {
  const raw = request.url?.split('?', 1)[0] ?? '';
  const path = raw.replace(/^[a-z][a-z0-9+.-]*:\/\/[^/]+/i, '');
  if (candidatePath.test(path)) return true;
  // Recognize aliases in order to reject them. Never use a decoded path as an ID.
  const decoded = path.replace(/%([0-9a-f]{2})/gi, (_, hex: string) => String.fromCharCode(parseInt(hex, 16)))
    .replace(/[\\/]+/g, '/');
  if (candidatePath.test(decoded)) return true;
  if (!decoded.includes('/.')) return false;
  return candidatePath.test(new URL('http://raw-route.invalid' + (decoded.startsWith('/') ? decoded : '/')).pathname);
}

export function replyRawError(request: IncomingMessage, response: ServerResponse, error: HttpException): false {
  response.writeHead(error.getStatus(), { 'Content-Type': 'application/json; charset=utf-8' });
  response.end(request.method === 'HEAD' ? undefined : JSON.stringify(error.getResponse()));
  return false;
}

export function validRawBodyFraming(request: IncomingMessage): boolean {
  const { 'content-length': length, 'transfer-encoding': transfer } = request.headersDistinct;
  if (request.httpVersionMajor >= 2) {
    return !transfer && (!length || (length.length === 1 && /^[1-9][0-9]*$/.test(length[0])));
  }
  if (length) return !transfer && length.length === 1 && /^[1-9][0-9]*$/.test(length[0]);
  return request.httpVersionMajor === 1 && request.httpVersionMinor === 1 &&
    transfer?.length === 1 && /^chunked$/i.test(transfer[0]);
}

export function hasNoRawBody(request: IncomingMessage): boolean {
  const { 'content-length': length, 'transfer-encoding': transfer } = request.headersDistinct;
  return !transfer && (!length || (length.length === 1 && length[0] === '0'));
}

export function startRawOperation(
  request: IncomingMessage, response: ServerResponse, budget: number, hasBody: boolean,
  failure: (afterCommit: boolean, disconnected: boolean) => HttpException,
): RawRequestOperation {
  const http1 = request.httpVersionMajor === 1;
  const deadline = performance.now() + budget;
  const controller = new AbortController();
  let commitSent = false;
  let committed = false;
  const expire = () => controller.abort(failure(commitSent, false));
  const check = () => {
    if (performance.now() >= deadline) expire();
    controller.signal.throwIfAborted();
  };
  const beforeCommit = () => {
    check();
    commitSent = true;
  };
  const operation = { deadline, signal: controller.signal, check, beforeCommit, confirmCommit: () => { committed = true; } };
  requestDeadlines.set(request, operation);
  const disconnect = () => controller.abort(failure(commitSent, true));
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
      replyRawError(request, response, controller.signal.reason as HttpException);
    }
  }, budget).unref();
  request.once('aborted', disconnect);
  request.once('end', consumed);
  response.once('close', closed);
  response.once('finish', cleanup);
  if (request.destroyed || response.destroyed) closed();
  return operation;
}
