import { isJson, isRecord, requestOptions, retryDeadline, withinRequestBudget } from '../../api/transport';
import type { CroppedAvatar } from '../initial-setup/avatar-image';
import { cropFields } from '../initial-setup/setup-validation';
import { defaultUsersQuery, getUsersPage } from './users-api';

const path = '/api/v1/users';
export const userIdPattern = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const optional = ['middleName', 'position', 'phone', 'telegram', 'whatsapp', 'max'] as const;
export type UserFields = Record<'login' | 'email' | 'firstName' | 'lastName', string> &
  Record<typeof optional[number], string | null>;
export type UserProfile = UserFields & { id: string; status: 'active' | 'disabled'; hasAvatar: boolean };
export type CreatedUser = Pick<UserProfile, 'id' | 'login' | 'status' | 'hasAvatar'> & { createdAt: string };
export type Failure = { kind: 'failure'; code: string; fields?: Record<string, string>; retryAt?: number };
export type Result<T> = { kind: 'success'; value: T } | Failure;
export type AvatarView = { kind: 'photo'; blob: Blob } | { kind: 'absent' | 'unavailable' | 'session_required' };

const knownErrors: Record<number, readonly string[]> = {
  400: ['invalid_request', 'invalid_json', 'duplicate_field'],
  401: ['session_required'], 403: ['permission_denied', 'request_rejected', 'csrf_invalid'],
  404: ['user_not_found', 'avatar_not_found'], 405: ['method_not_allowed'], 408: ['request_timeout'],
  409: ['login_conflict', 'email_conflict'], 413: ['payload_too_large'], 415: ['unsupported_media_type'],
  422: ['validation_failed'], 429: ['auth_busy'],
  500: ['user_profile_failed', 'user_create_failed', 'user_update_failed', 'user_status_failed', 'user_password_reset_failed', 'avatar_update_failed'],
  503: ['auth_unavailable', 'permission_unavailable', 'users_unavailable', 'avatar_storage_unavailable', 'avatar_cleanup_unconfirmed',
    'user_create_timeout', 'user_update_timeout', 'user_status_timeout', 'user_password_reset_timeout', 'avatar_update_timeout',
    'user_create_outcome_unknown', 'user_update_outcome_unknown', 'user_status_outcome_unknown',
    'user_password_reset_outcome_unknown', 'avatar_update_outcome_unknown'],
};

function profile(value: unknown, id: string): UserProfile | undefined {
  if (!isRecord(value) || value.id !== id || !['active', 'disabled'].some(status => value.status === status) ||
      typeof value.hasAvatar !== 'boolean' || !['login', 'email', 'firstName', 'lastName'].every(key => typeof value[key] === 'string') ||
      !optional.every(key => value[key] === null || typeof value[key] === 'string')) return;
  return value as UserProfile;
}

function created(value: unknown): CreatedUser | undefined {
  if (isRecord(value) && typeof value.id === 'string' && userIdPattern.test(value.id) &&
      typeof value.login === 'string' && value.status === 'active' && value.lastLoginAt === null &&
      typeof value.hasAvatar === 'boolean' && typeof value.createdAt === 'string' && Number.isFinite(Date.parse(value.createdAt))) {
    return value as CreatedUser;
  }
}

function readFailure(response: Response, body: unknown): Failure | undefined {
  if (response.status === 401) return { kind: 'failure', code: 'session_required' };
  if (!isRecord(body) || !isRecord(body.error)) return;
  const { code, fields } = body.error;
  if (typeof code !== 'string' || !knownErrors[response.status]?.includes(code)) return;
  const result: Failure = { kind: 'failure', code };
  if (code === 'auth_busy') result.retryAt = retryDeadline(response.headers.get('Retry-After'));
  if (code === 'validation_failed' && Array.isArray(fields)) {
    result.fields = Object.fromEntries(fields.filter(field => isRecord(field) &&
      typeof field.field === 'string' && typeof field.code === 'string').map(field => [field.field, field.code]));
  }
  return result;
}

async function exchange<T>(url: string, signal: AbortSignal, status: number, validate: (body: unknown) => T | undefined,
  mutation?: { method: 'POST' | 'PATCH' | 'PUT' | 'DELETE'; csrf: string; body?: object; budget?: number },
): Promise<Result<T>> {
  const unknown: Failure = { kind: 'failure', code: mutation ? 'outcome_unknown' : 'unavailable' };
  try {
    return await withinRequestBudget(mutation?.budget ?? (mutation ? 20_000 : 15_000), signal, async requestSignal => {
      const multipart = mutation?.body instanceof FormData;
      const headers = mutation ? new Headers({ 'X-CRM-CSRF': mutation.csrf }) : undefined;
      if (mutation?.body && !multipart) headers?.set('Content-Type', 'application/json');
      const body = multipart ? mutation.body as FormData : mutation?.body ? JSON.stringify(mutation.body) : undefined;
      const response = await fetch(url, { ...requestOptions, method: mutation?.method, headers, body, signal: requestSignal });
      if (response.status === 204 && status === 204) return { kind: 'success', value: validate(null) as T };
      if (response.status === 401) return { kind: 'failure', code: 'session_required' };
      if (!isJson(response)) {
        void response.body?.cancel().catch(() => undefined);
        return unknown;
      }
      const json: unknown = await response.json();
      if (response.status === status) {
        const value = validate(json);
        return value === undefined ? unknown : { kind: 'success', value };
      }
      return readFailure(response, json) ?? unknown;
    });
  } catch {
    return unknown;
  }
}

function avatarForm(avatar: CroppedAvatar, data?: Record<string, string | null>): FormData {
  const form = new FormData();
  for (const [field, value] of Object.entries(data ?? {})) if (value !== null) form.append(field, value);
  const { image, crop } = avatar;
  const values = [crop.x, crop.y, crop.size, image.width, image.height];
  cropFields.forEach((field, index) => form.append(field, String(values[index])));
  form.append('avatar', image.file);
  return form;
}

export const readProfile = (id: string, signal: AbortSignal) =>
  exchange(path + '/' + id, signal, 200, value => profile(value, id));

export const createUser = (data: UserFields & { password: string }, avatar: CroppedAvatar | undefined, csrf: string, signal: AbortSignal) =>
  exchange(path, signal, 201, created, { method: 'POST', csrf, body: avatar ? avatarForm(avatar, data) : data, budget: 105_000 });

export const saveProfile = (id: string, fields: Partial<UserFields>, csrf: string, signal: AbortSignal) =>
  exchange(path + '/' + id, signal, 200, value => profile(value, id), { method: 'PATCH', csrf, body: fields });

export const changeStatus = (id: string, status: UserProfile['status'], csrf: string, signal: AbortSignal) =>
  exchange(path + '/' + id + '/status', signal, 200, value => isRecord(value) && value.id === id && value.status === status ? status : undefined,
    { method: 'PATCH', csrf, body: { status } });

export const resetPassword = (id: string, password: string, csrf: string, signal: AbortSignal) =>
  exchange(path + '/' + id + '/password-reset', signal, 204, () => null, { method: 'POST', csrf, body: { password } });

export const saveAvatar = (id: string, avatar: CroppedAvatar | undefined, csrf: string, signal: AbortSignal) =>
  exchange(path + '/' + id + '/avatar', signal, 204, () => null,
    avatar ? { method: 'PUT', csrf, body: avatarForm(avatar), budget: 105_000 } : { method: 'DELETE', csrf });

export async function decodeImage(blob: Blob) {
  const url = URL.createObjectURL(blob);
  try {
    const image = new Image();
    image.src = url;
    await image.decode();
  } finally { URL.revokeObjectURL(url); }
}

export async function readAvatar(id: string, signal: AbortSignal): Promise<AvatarView> {
  try {
    return await withinRequestBudget(15_000, signal, async requestSignal => {
      const response = await fetch(path + '/' + id + '/avatar', { ...requestOptions, signal: requestSignal });
      if (response.status === 200 && response.headers.get('Content-Type')?.toLowerCase() === 'image/webp') {
        const blob = await response.blob();
        if (blob.size === 0 || blob.size > 1_048_576) return { kind: 'unavailable' };
        await decodeImage(blob);
        return { kind: 'photo', blob };
      }
      if (response.status === 404 && isJson(response) &&
        readFailure(response, await response.json())?.code === 'avatar_not_found') return { kind: 'absent' };
      void response.body?.cancel().catch(() => undefined);
      return { kind: response.status === 401 ? 'session_required' : 'unavailable' };
    });
  } catch { return { kind: 'unavailable' }; }
}

export async function findCreatedLogin(login: string, signal: AbortSignal): Promise<Result<boolean>> {
  const unavailable: Failure = { kind: 'failure', code: 'login_check_unavailable' };
  try {
    return await withinRequestBudget(20_000, signal, async requestSignal => {
      const query = { ...defaultUsersQuery, filters: { login }, sortBy: 'login', sortDir: 'asc', pageSize: 100 } as const;
      const visited = new Set<string>();
      let cursor: string | undefined;
      do {
        const result = await getUsersPage(requestSignal, query, cursor);
        if (result.kind === 'denied') return { kind: 'failure', code: 'permission_denied' };
        if (result.kind === 'session_required') return { kind: 'failure', code: 'session_required' };
        if (result.kind !== 'available') return unavailable;
        if (result.page.items.some(item => item.login === login)) return { kind: 'success', value: true };
        cursor = result.page.nextCursor ?? undefined;
        if (cursor && visited.has(cursor)) return unavailable;
        if (cursor) visited.add(cursor);
      } while (cursor);
      return { kind: 'success', value: false };
    });
  } catch { return unavailable; }
}
