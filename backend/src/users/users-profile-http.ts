import type { IncomingMessage, ServerResponse } from 'node:http';
import type { RawRoute } from '../initial-setup/initial-setup-http.js';
import { acceptUsersJson, matchesUsersPath, replyUsersError } from './users-json-http.js';
import { UsersFailure } from './users-http.js';

const profilePath = /^\/api\/v1\/users\/([0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12})$/;
const candidatePath = /^\/api\/v1\/users\/[^/]+\/*$/i;

export function profileTarget(request: IncomingMessage): string {
  const match = profilePath.exec(request.url ?? '');
  if (!match) throw new UsersFailure('invalid_request');
  return match[1];
}

function acceptProfile(request: IncomingMessage, response: ServerResponse): boolean {
  response.setHeader('Cache-Control', 'no-store');
  const http1 = request.httpVersionMajor === 1;
  if (!profilePath.test(request.url ?? '')) {
    if (http1) response.setHeader('Connection', 'close');
    return replyUsersError(request, response, new UsersFailure('invalid_request'));
  }
  if (request.method !== 'GET' && request.method !== 'PATCH') {
    if (http1) response.setHeader('Connection', 'close');
    response.setHeader('Allow', 'GET, PATCH');
    return replyUsersError(request, response, new UsersFailure('method_not_allowed'));
  }
  if (request.method === 'GET') {
    const { 'content-length': length, 'transfer-encoding': transfer } = request.headersDistinct;
    if (transfer || (length && (length.length !== 1 || length[0] !== '0'))) {
      if (http1) response.setHeader('Connection', 'close');
      return replyUsersError(request, response, new UsersFailure('invalid_request'));
    }
    return true;
  }
  return acceptUsersJson(request, response, { timeout: 'user_update_timeout', outcomeUnknown: 'user_update_outcome_unknown' });
}

export const usersProfileRawRoute = {
  match: request => matchesUsersPath(request, candidatePath),
  accept: acceptProfile,
} satisfies RawRoute;
