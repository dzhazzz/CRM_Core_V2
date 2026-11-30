import { HttpException } from '@nestjs/common';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { RawRoute } from '../initial-setup/initial-setup-http.js';

export const USERS_PATH = '/api/v1/users';

const statuses = {
  invalid_request: 400,
  permission_denied: 403,
  cursor_stale: 409,
  permission_unavailable: 503,
  users_unavailable: 503,
  users_list_failed: 500,
} as const;

export class UsersFailure extends HttpException {
  constructor(readonly code: keyof typeof statuses) {
    super({ error: { code } }, statuses[code]);
  }
}

export function usersQueryString(url: string): string {
  const separator = url.indexOf('?');
  return separator < 0 ? '' : url.slice(separator + 1);
}

function acceptUsersRequest(request: IncomingMessage, response: ServerResponse): boolean {
  response.setHeader('Cache-Control', 'no-store');
  const length = request.headersDistinct['content-length'];
  const invalidBody = request.headersDistinct['transfer-encoding'] !== undefined ||
    (length !== undefined && (length.length !== 1 || length[0] !== '0'));
  const path = request.url?.split('?', 1)[0];
  if (!invalidBody && request.method === 'GET' && path === USERS_PATH) return true;

  if (invalidBody && request.httpVersionMajor === 1) response.setHeader('Connection', 'close');
  const error = new UsersFailure('invalid_request');
  response.writeHead(error.getStatus(), { 'Content-Type': 'application/json; charset=utf-8' });
  response.end(JSON.stringify(error.getResponse()));
  return false;
}

export const usersRawRoute = {
  method: 'get', path: USERS_PATH, accept: acceptUsersRequest,
} satisfies RawRoute;
