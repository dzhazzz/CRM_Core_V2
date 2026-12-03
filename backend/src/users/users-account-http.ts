import type { IncomingMessage, ServerResponse } from 'node:http';
import type { RawRoute } from '../initial-setup/initial-setup-http.js';
import { UsersFailure } from './users-http.js';
import { acceptUsersJson, matchesUsersPath, replyUsersError } from './users-json-http.js';

const accountPath = /^\/api\/v1\/users\/([0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12})\/(status|password-reset)$/;
const candidatePath = /^\/api\/v1\/users\/[^/]+\/(status|password-reset)\/*$/i;

export const accountActions = {
  status: {
    method: 'PATCH', permission: 'users:status:update', timeout: 'user_status_timeout',
    outcomeUnknown: 'user_status_outcome_unknown', failed: 'user_status_failed',
  },
  'password-reset': {
    method: 'POST', permission: 'users:password:reset', timeout: 'user_password_reset_timeout',
    outcomeUnknown: 'user_password_reset_outcome_unknown', failed: 'user_password_reset_failed',
  },
} as const;
export type AccountAction = keyof typeof accountActions;

export function accountTarget(request: IncomingMessage, action: AccountAction): string {
  const match = accountPath.exec(request.url ?? '');
  if (!match || match[2] !== action) throw new UsersFailure('invalid_request');
  return match[1];
}

function acceptAccountRequest(request: IncomingMessage, response: ServerResponse): boolean {
  response.setHeader('Cache-Control', 'no-store');
  const match = accountPath.exec(request.url ?? '');
  if (!match) {
    if (request.httpVersionMajor === 1) response.setHeader('Connection', 'close');
    return replyUsersError(request, response, new UsersFailure('invalid_request'));
  }
  const action = accountActions[match[2] as AccountAction];
  if (request.method !== action.method) {
    if (request.httpVersionMajor === 1) response.setHeader('Connection', 'close');
    response.setHeader('Allow', action.method);
    return replyUsersError(request, response, new UsersFailure('method_not_allowed'));
  }
  return acceptUsersJson(request, response, action);
}

export const usersAccountRawRoute = {
  match: request => matchesUsersPath(request, candidatePath),
  accept: acceptAccountRequest,
} satisfies RawRoute;
