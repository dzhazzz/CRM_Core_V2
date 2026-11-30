import { cropFields, fieldCodes, optionalFields, requiredFields } from './setup-validation';
import type { Errors, Options, SetupInput } from './setup-validation';
import { isJson, isRecord as record, requestOptions, retryDeadline, withinRequestBudget } from '../../api/transport';

const prefix = '/api/v1/initial-setup';
const timeouts = { status: 15_000, options: 15_000, complete: 105_000, reconcile: 15_000 };
const statuses = {
  invalid_request: 400, invalid_json: 400, duplicate_field: 400, setup_request_rejected: 403,
  request_timeout: 408, setup_completed: 409, payload_too_large: 413, unsupported_media_type: 415,
  validation_failed: 422, setup_busy: 429, setup_state_invalid: 500, setup_failed: 500,
  database_unavailable: 503, setup_lock_timeout: 503, setup_outcome_unknown: 503,
} as const;

export type ErrorCode = keyof typeof statuses | 'unverified_response';
type Failure = { ok: false; code: ErrorCode; fields?: Errors; retryAt?: number };
type Result<T> = { ok: true; value: T } | Failure;

function contains<T extends string>(values: readonly T[], value: unknown): value is T {
  return typeof value === 'string' && (values as readonly string[]).includes(value);
}

function statusBody(value: unknown): value is { completed: boolean } {
  return record(value) && Object.keys(value).length === 1 && typeof value.completed === 'boolean';
}

function completedBody(value: unknown): value is { completed: true } {
  return statusBody(value) && value.completed;
}

function choices(value: unknown): value is string[] {
  return Array.isArray(value) && value.length > 0 && value.every((item) =>
    typeof item === 'string' && item.length > 0 && !/[\p{Cc}\p{Cs}]/u.test(item)) && new Set(value).size === value.length;
}

function optionsBody(value: unknown): value is Options {
  return record(value) && Object.keys(value).length === 3 &&
    choices(value.languages) && choices(value.currencies) && choices(value.timeZones);
}

function knownCode(value: unknown): value is keyof typeof statuses {
  return typeof value === 'string' && Object.hasOwn(statuses, value);
}

function failure(response: Response, body: unknown): Failure {
  if (!record(body) || !record(body.error) || !knownCode(body.error.code) || statuses[body.error.code] !== response.status) {
    return { ok: false, code: 'unverified_response' };
  }
  const { code, fields } = body.error;
  if (code === 'setup_busy') {
    return { ok: false, code, retryAt: retryDeadline(response.headers.get('Retry-After')) ?? Date.now() + 1000 };
  }
  if (code !== 'validation_failed' || !Array.isArray(fields)) return { ok: false, code };
  const errors: Errors = {};
  for (const detail of fields) {
    if (!record(detail) || !contains(fieldCodes, detail.code)) continue;
    if (contains(requiredFields, detail.field) || contains(optionalFields, detail.field)) {
      errors[detail.field] = detail.code;
    } else if (detail.field === 'avatar' || contains(cropFields, detail.field)) {
      errors.avatar ??= detail.code;
    }
  }
  return { ok: false, code, fields: errors };
}

function multipart(input: SetupInput): FormData {
  const body = new FormData();
  for (const field of requiredFields) body.set(field, input[field]);
  for (const field of optionalFields) {
    const value = input[field];
    if (value) body.set(field, value);
  }
  if (input.avatar) {
    const { image, crop } = input.avatar;
    body.set('avatarCropX', String(crop.x));
    body.set('avatarCropY', String(crop.y));
    body.set('avatarCropSize', String(crop.size));
    body.set('avatarImageWidth', String(image.width));
    body.set('avatarImageHeight', String(image.height));
    body.set('avatar', image.file);
  }
  return body;
}

async function request<T>(
  action: 'status' | 'options' | 'complete', timeout: number, check: (body: unknown) => body is T,
  signal?: AbortSignal, input?: SetupInput,
): Promise<Result<T>> {
  try {
    return await withinRequestBudget<Result<T>>(timeout, signal, async (requestSignal) => {
      const response = await fetch(`${prefix}/${action}`, {
        ...requestOptions, signal: requestSignal,
        ...(input && {
          method: 'POST',
          headers: { 'X-CRM-Setup': '1' },
          body: multipart(input),
        }),
      });
      if (response.redirected || !isJson(response)) {
        return { ok: false, code: 'unverified_response' };
      }
      const body: unknown = await response.json();
      if (response.status !== 200) return failure(response, body);
      return check(body) ? { ok: true, value: body } : { ok: false, code: 'unverified_response' };
    });
  } catch {
    return { ok: false, code: 'unverified_response' };
  }
}

export function getStatus(signal?: AbortSignal, reconciliation = false) {
  return request('status', reconciliation ? timeouts.reconcile : timeouts.status, statusBody, signal);
}

export function getOptions(signal?: AbortSignal) {
  return request('options', timeouts.options, optionsBody, signal);
}

export function complete(input: SetupInput, signal?: AbortSignal) {
  return request('complete', timeouts.complete, completedBody, signal, input);
}
