import { HttpException } from '@nestjs/common';
import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import { normalizePassword, validateLogin } from '../security/credentials.js';
import { RawJsonFailure, readRawJson } from '../security/raw-json.js';

export const AUTH_PATH = '/api/v1/auth';
export const authRawRoutes = [
  { method: 'post', path: `${AUTH_PATH}/login` },
  { method: 'post', path: `${AUTH_PATH}/logout` },
  { method: 'get', path: `${AUTH_PATH}/session` },
] as const;

const COOKIE = '__Host-crm_session';
const COOKIE_SCOPE = 'Path=/; HttpOnly; Secure; SameSite=Lax';
const MAX_LOGIN_BYTES = 4096;
const JSON_TYPE = /^application\/json(?:\s*;\s*charset\s*=\s*(?:utf-8|"utf-8"))?$/i;
const statuses = {
  invalid_request: 400, invalid_credentials: 401, session_required: 401, request_rejected: 403,
  csrf_invalid: 403, setup_required: 409, payload_too_large: 413, unsupported_media_type: 415,
  rate_limited: 429, auth_busy: 429, auth_unavailable: 503, auth_outcome_unknown: 503,
} as const;

export class AuthFailure extends HttpException {
  constructor(readonly code: keyof typeof statuses, readonly retryAfter?: number) {
    super({ error: { code } }, statuses[code]);
  }
}

function singleHeader(request: IncomingMessage, name: string): string | undefined {
  const values = request.headersDistinct[name];
  return values?.length === 1 ? values[0] : undefined;
}

export function checkAuthRoute(request: IncomingMessage, action: 'login' | 'logout' | 'session'): void {
  if (request.url !== `${AUTH_PATH}/${action}` || request.method !== (action === 'session' ? 'GET' : 'POST')) {
    throw new AuthFailure('invalid_request');
  }
}

export function checkAuthOrigin(request: IncomingMessage, origin: string): void {
  if (singleHeader(request, 'origin') !== origin ||
      (request.headersDistinct['sec-fetch-site'] && singleHeader(request, 'sec-fetch-site') !== 'same-origin')) {
    throw new AuthFailure('request_rejected');
  }
}

export function checkNoBody(request: IncomingMessage): void {
  if (request.headers['transfer-encoding'] || Number(request.headers['content-length']) > 0) {
    throw new AuthFailure('invalid_request');
  }
}

export async function readLogin(request: IncomingMessage): Promise<{ login: string; password: string }> {
  if (singleHeader(request, 'x-crm-auth') !== '1') throw new AuthFailure('request_rejected');
  if (!JSON_TYPE.test(singleHeader(request, 'content-type') ?? '') ||
      (request.headersDistinct['content-encoding'] && singleHeader(request, 'content-encoding')?.toLowerCase() !== 'identity')) {
    throw new AuthFailure('unsupported_media_type');
  }
  if (Number(request.headers['content-length']) > MAX_LOGIN_BYTES) throw new AuthFailure('payload_too_large');

  let body: Record<string, unknown>;
  try {
    body = await readRawJson(request, MAX_LOGIN_BYTES);
  } catch (error) {
    if (error instanceof RawJsonFailure) {
      throw new AuthFailure(error.code === 'payload_too_large' ? error.code : 'invalid_request');
    }
    throw error;
  }

  if (Object.keys(body).length !== 2 || !Object.hasOwn(body, 'login') || !Object.hasOwn(body, 'password') ||
      typeof body.login !== 'string' || typeof body.password !== 'string' || validateLogin(body.login)) {
    throw new AuthFailure('invalid_request');
  }
  const password = normalizePassword(body.password);
  if ('code' in password) throw new AuthFailure('invalid_request');
  return { login: body.login, password: password.value };
}

function decodeSecret(value = ''): Buffer | undefined {
  if (!/^[A-Za-z0-9_-]{43}$/.test(value)) return;
  const raw = Buffer.from(value, 'base64url');
  if (raw.toString('base64url') === value) return raw;
}

export function sessionSecret(request: IncomingMessage): Buffer {
  const cookies = (request.headersDistinct.cookie ?? []).flatMap(line => line.split(';'));
  const own = cookies.map(part => part.trim()).filter(part => part.split('=', 1)[0].trim() === COOKIE);
  const secret = own.length === 1 && own[0].startsWith(`${COOKIE}=`)
    ? decodeSecret(own[0].slice(COOKIE.length + 1)) : undefined;
  if (!secret) throw new AuthFailure('session_required');
  return secret;
}

export function sessionDigest(secret: Buffer): Buffer {
  return createHash('sha256').update(secret).digest();
}

function csrfBytes(secret: Buffer): Buffer {
  return createHmac('sha256', secret).update('crm-auth-csrf-v1').digest();
}

export function csrfToken(secret: Buffer): string {
  return csrfBytes(secret).toString('base64url');
}

export function checkCsrf(request: IncomingMessage, secret: Buffer): void {
  const token = decodeSecret(singleHeader(request, 'x-crm-csrf'));
  if (!token || !timingSafeEqual(token, csrfBytes(secret))) throw new AuthFailure('csrf_invalid');
}

export function sessionCookie(secret?: Buffer): string {
  return `${COOKIE}=${secret?.toString('base64url') ?? ''}; ${COOKIE_SCOPE}; Max-Age=${secret ? 28800 : 0}`;
}
