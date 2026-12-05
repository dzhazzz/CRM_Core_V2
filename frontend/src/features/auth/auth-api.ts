import { loginError } from '../../api/credentials';
import { isJson, isRecord, requestOptions, retryDeadline, withinRequestBudget } from '../../api/transport';

const prefix = '/api/v1/auth';
const statusFor = {
  invalid_request: 400, invalid_credentials: 401, session_required: 401,
  request_rejected: 403, csrf_invalid: 403, setup_required: 409,
  payload_too_large: 413, unsupported_media_type: 415, rate_limited: 429, auth_busy: 429,
  auth_unavailable: 503, auth_outcome_unknown: 503,
} as const;

export type AuthError = keyof typeof statusFor | 'unverified_response';
export type Session = {
  user: { id: string; login: string; lastName: string; firstName: string; middleName: string | null };
  expiresAt: string;
  csrfToken: string;
};
type Failure = { ok: false; code: AuthError; retryAt?: number };
export type AuthResult<T> = { ok: true; value: T } | Failure;
export type Credentials = { login: string; password: string };

function isName(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.trim() === value &&
    [...value].length <= 100 && !/[\p{Cc}\p{Cs}]/u.test(value);
}

function sessionBody(body: unknown): body is Session {
  if (!isRecord(body) || Object.keys(body).length !== 3 || !isRecord(body.user) ||
      Object.keys(body.user).length !== 5) return false;
  const { id, login, lastName, firstName, middleName } = body.user;
  const { expiresAt, csrfToken } = body;
  return typeof id === 'string' && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(id) &&
    typeof login === 'string' && !loginError(login) &&
    isName(lastName) && isName(firstName) && (middleName === null || isName(middleName)) &&
    typeof expiresAt === 'string' && Date.parse(expiresAt) > Date.now() &&
    new Date(expiresAt).toISOString() === expiresAt &&
    typeof csrfToken === 'string' && /^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/.test(csrfToken);
}

function failure(response: Response, body: unknown): Failure {
  if (isRecord(body) && isRecord(body.error) && typeof body.error.code === 'string' &&
      Object.hasOwn(statusFor, body.error.code)) {
    const code = body.error.code as keyof typeof statusFor;
    if (statusFor[code] === response.status) {
      return response.status === 429 ? { ok: false, code, retryAt: retryDeadline(response.headers.get('retry-after')) }
        : { ok: false, code };
    }
  }
  return { ok: false, code: 'unverified_response' };
}

async function request<T>(
  action: 'login' | 'session' | 'logout', success: 200 | 204,
  check: (body: unknown, text: string) => AuthResult<T>, init: RequestInit, signal: AbortSignal,
  onFinalHeaders?: () => void,
): Promise<AuthResult<T>> {
  const unverified: Failure = { ok: false, code: 'unverified_response' };
  const path = `${prefix}/${action}`;
  try {
    return await withinRequestBudget(init.method === 'POST' ? 30_000 : 15_000, signal, async requestSignal => {
      const response = await fetch(path, { ...requestOptions, ...init, signal: requestSignal });
      requestSignal.throwIfAborted();
      if (response.redirected) return unverified;
      if (onFinalHeaders) {
        if (response.type !== 'basic' || response.url !== new URL(path, location.href).href || response.status < 200) {
          return unverified;
        }
        onFinalHeaders();
      }
      const text = await response.text();
      const body: unknown = response.status !== 204 && isJson(response) ? JSON.parse(text) : undefined;
      return response.status === success ? check(body, text) : failure(response, body);
    });
  } catch {
    return unverified;
  }
}

function readSession(body: unknown): AuthResult<Session> {
  return sessionBody(body) ? { ok: true, value: body } : { ok: false, code: 'unverified_response' };
}

export function getSession(signal: AbortSignal) {
  return request('session', 200, readSession, {}, signal);
}

export function login({ login, password }: Credentials, signal: AbortSignal, onFinalHeaders: () => void) {
  return request('login', 200, readSession, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-CRM-Auth': '1' },
    body: JSON.stringify({ login, password: password.normalize('NFC') }),
  }, signal, onFinalHeaders);
}

export function logout(csrfToken: string, signal: AbortSignal, onFinalHeaders: () => void) {
  return request('logout', 204, (_body, text) => text === ''
    ? { ok: true, value: undefined } : { ok: false, code: 'unverified_response' },
  { method: 'POST', headers: { 'X-CRM-CSRF': csrfToken } }, signal, onFinalHeaders);
}
