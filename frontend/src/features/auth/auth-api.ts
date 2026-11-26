import { loginError } from '../../api/credentials';
import { isJson, isRecord, requestOptions, withinRequestBudget } from '../../api/transport';

const prefix = '/api/v1/auth';
const statusFor = {
  invalid_request: 400, invalid_credentials: 401, session_required: 401,
  request_rejected: 403, csrf_invalid: 403, setup_required: 409,
  payload_too_large: 413, unsupported_media_type: 415, rate_limited: 429, auth_busy: 429,
  auth_unavailable: 503, auth_outcome_unknown: 503,
} as const;

export type AuthError = keyof typeof statusFor | 'unverified_response';
export type Session = { user: { id: string; login: string; displayName: string }; expiresAt: string; csrfToken: string };
type Failure = { ok: false; code: AuthError; retryAt?: number };
type Result<T> = { ok: true; value: T } | Failure;
export type Credentials = { login: string; password: string };

function sessionBody(body: unknown): body is Session {
  if (!isRecord(body) || Object.keys(body).length !== 3 || !isRecord(body.user) ||
      Object.keys(body.user).length !== 3) return false;
  const { id, login, displayName } = body.user;
  const { expiresAt, csrfToken } = body;
  return typeof id === 'string' && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(id) &&
    typeof login === 'string' && !loginError(login) &&
    typeof displayName === 'string' && displayName.trim().length > 0 && [...displayName].length <= 128 &&
    !/[\p{Cc}\p{Cs}]/u.test(displayName) &&
    typeof expiresAt === 'string' && Date.parse(expiresAt) > Date.now() &&
    new Date(expiresAt).toISOString() === expiresAt &&
    typeof csrfToken === 'string' && /^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/.test(csrfToken);
}

export function retryDeadline(value: string | null, now = Date.now()): number | undefined {
  if (!value) return;
  if (/^\d+$/.test(value)) {
    const deadline = now + Number(value) * 1000;
    if (Number.isSafeInteger(deadline)) return deadline;
  } else {
    const deadline = Date.parse(value);
    // Retry-After accepts delta-seconds or an HTTP-date, not an arbitrary Date.parse input.
    if (Number.isFinite(deadline) && new Date(deadline).toUTCString() === value) return deadline;
  }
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
  check: (response: Response) => Promise<Result<T>>, init: RequestInit, signal: AbortSignal,
): Promise<Result<T>> {
  try {
    return await withinRequestBudget(init.method === 'POST' ? 30_000 : 15_000, signal, async requestSignal => {
      const response = await fetch(`${prefix}/${action}`, { ...requestOptions, ...init, signal: requestSignal });
      if (response.redirected) return { ok: false, code: 'unverified_response' };
      if (response.status === success) return check(response);
      return isJson(response) ? failure(response, await response.json()) : { ok: false, code: 'unverified_response' };
    });
  } catch {
    return { ok: false, code: 'unverified_response' };
  }
}

async function readSession(response: Response): Promise<Result<Session>> {
  const body: unknown = isJson(response) ? await response.json() : undefined;
  return sessionBody(body) ? { ok: true, value: body } : { ok: false, code: 'unverified_response' };
}

export function getSession(signal: AbortSignal) {
  return request('session', 200, readSession, {}, signal);
}

export function login({ login, password }: Credentials, signal: AbortSignal) {
  return request('login', 200, readSession, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-CRM-Auth': '1' },
    body: JSON.stringify({ login, password: password.normalize('NFC') }),
  }, signal);
}

export function logout(csrfToken: string, signal: AbortSignal) {
  return request('logout', 204, async response => (await response.text()) === ''
    ? { ok: true, value: undefined } : { ok: false, code: 'unverified_response' },
  { method: 'POST', headers: { 'X-CRM-CSRF': csrfToken } }, signal);
}
