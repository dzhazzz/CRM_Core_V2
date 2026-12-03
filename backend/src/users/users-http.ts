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
  invalid_json: 400,
  duplicate_field: 400,
  user_not_found: 404,
  method_not_allowed: 405,
  request_timeout: 408,
  login_conflict: 409,
  email_conflict: 409,
  payload_too_large: 413,
  unsupported_media_type: 415,
  validation_failed: 422,
  avatar_storage_unavailable: 503,
  avatar_cleanup_unconfirmed: 503,
  avatar_not_found: 404,
  avatar_update_failed: 500,
  avatar_update_timeout: 503,
  avatar_update_outcome_unknown: 503,
  user_create_timeout: 503,
  user_create_outcome_unknown: 503,
  user_create_failed: 500,
  user_profile_failed: 500,
  user_update_failed: 500,
  user_update_timeout: 503,
  user_update_outcome_unknown: 503,
  user_status_timeout: 503,
  user_status_outcome_unknown: 503,
  user_status_failed: 500,
  user_password_reset_timeout: 503,
  user_password_reset_outcome_unknown: 503,
  user_password_reset_failed: 500,
} as const;

export class UsersFailure extends HttpException {
  constructor(readonly code: keyof typeof statuses, readonly fields?: readonly { field: string; code: string }[]) {
    super({ error: code === 'validation_failed' ? { code, fields } : { code } }, statuses[code]);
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
