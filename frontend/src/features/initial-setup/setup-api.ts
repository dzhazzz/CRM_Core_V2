import { fieldCodes, inputFields } from './setup-validation';
import type { Errors, FieldCode, InputField, Options, SetupInput } from './setup-validation';

const prefix = '/api/v1/initial-setup';
const timeouts = { status: 15_000, options: 15_000, complete: 30_000, reconcile: 15_000 };
const statuses = {
  invalid_request: 400, invalid_json: 400, duplicate_field: 400, setup_request_rejected: 403,
  request_timeout: 408, setup_completed: 409, payload_too_large: 413, unsupported_media_type: 415,
  validation_failed: 422, setup_busy: 429, setup_state_invalid: 500, setup_failed: 500,
  database_unavailable: 503, setup_lock_timeout: 503, setup_outcome_unknown: 503,
} as const;

export type ErrorCode = keyof typeof statuses | 'unverified_response';
type Failure = { ok: false; code: ErrorCode; fields?: Errors };
type Result<T> = { ok: true; value: T } | Failure;

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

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

function failure(status: number, body: unknown): Failure {
  if (!record(body) || !record(body.error) || !knownCode(body.error.code) || statuses[body.error.code] !== status) {
    return { ok: false, code: 'unverified_response' };
  }
  const { code, fields } = body.error;
  if (code !== 'validation_failed' || !Array.isArray(fields)) return { ok: false, code };
  const errors: Partial<Record<InputField, FieldCode>> = {};
  for (const detail of fields) {
    if (record(detail) && contains(inputFields, detail.field) && contains(fieldCodes, detail.code)) {
      errors[detail.field] = detail.code;
    }
  }
  return { ok: false, code, fields: errors };
}

async function request<T>(
  action: 'status' | 'options' | 'complete', timeout: number, check: (body: unknown) => body is T,
  signal?: AbortSignal, input?: SetupInput,
): Promise<Result<T>> {
  const controller = new AbortController();
  const abort = () => controller.abort();
  if (signal?.aborted) abort();
  signal?.addEventListener('abort', abort, { once: true });
  const timer = setTimeout(abort, timeout);
  const cancelled = new Promise<never>((_resolve, reject) => {
    if (controller.signal.aborted) reject(new Error('Request cancelled'));
    else controller.signal.addEventListener('abort', () => reject(new Error('Request cancelled')), { once: true });
  });
  try {
    const exchange = async (): Promise<Result<T>> => {
      if (controller.signal.aborted) return { ok: false, code: 'unverified_response' };
      const response = await fetch(`${prefix}/${action}`, {
        mode: 'same-origin', credentials: 'same-origin', cache: 'no-store', redirect: 'error',
        signal: controller.signal,
        ...(input && {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-CRM-Setup': '1' },
          body: JSON.stringify(Object.fromEntries(inputFields.map((field) => [field, input[field]]))),
        }),
      });
      if (response.redirected || response.headers.get('content-type')?.split(';')[0].trim().toLowerCase() !== 'application/json') {
        return { ok: false, code: 'unverified_response' };
      }
      const body: unknown = await response.json();
      if (response.status !== 200) return failure(response.status, body);
      return check(body) ? { ok: true, value: body } : { ok: false, code: 'unverified_response' };
    };
    return await Promise.race([exchange(), cancelled]);
  } catch {
    return { ok: false, code: 'unverified_response' };
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', abort);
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
