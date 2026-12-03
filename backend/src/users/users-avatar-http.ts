import type { IncomingMessage, ServerResponse } from 'node:http';
import type { RawRoute } from '../initial-setup/initial-setup-http.js';
import { createResponseTimeout } from './users-create-http.js';
import { UsersFailure } from './users-http.js';
import { acceptUsersMutation, hasNoUsersBody, matchesUsersPath, replyUsersError } from './users-json-http.js';

const avatarPath = /^\/api\/v1\/users\/([0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12})\/avatar$/;
const candidatePath = /^\/api\/v1\/users\/[^/]+\/avatar\/*$/i;
const errors = { timeout: 'avatar_update_timeout', outcomeUnknown: 'avatar_update_outcome_unknown' } as const;

export function avatarTarget(request: IncomingMessage): string {
  const match = avatarPath.exec(request.url ?? '');
  if (!match) throw new UsersFailure('invalid_request');
  return match[1];
}

function acceptAvatar(request: IncomingMessage, response: ServerResponse): boolean {
  response.setHeader('Cache-Control', 'no-store');
  const close = () => {
    if (request.httpVersionMajor === 1) response.setHeader('Connection', 'close');
  };
  if (!avatarPath.test(request.url ?? '')) {
    close();
    return replyUsersError(request, response, new UsersFailure('invalid_request'));
  }
  switch (request.method) {
    case 'GET':
      if (hasNoUsersBody(request)) return true;
      close();
      return replyUsersError(request, response, new UsersFailure('invalid_request'));
    case 'PUT':
      return acceptUsersMutation(request, response, errors, { hasBody: true, budget: createResponseTimeout });
    case 'DELETE':
      return acceptUsersMutation(request, response, errors, { hasBody: false });
    default:
      close();
      response.setHeader('Allow', 'GET, PUT, DELETE');
      return replyUsersError(request, response, new UsersFailure('method_not_allowed'));
  }
}

export const usersAvatarRawRoute = {
  match: request => matchesUsersPath(request, candidatePath),
  accept: acceptAvatar,
} satisfies RawRoute;
