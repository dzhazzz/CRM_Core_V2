import { isJson, isRecord, requestOptions, withinRequestBudget } from '../../api/transport';
import { entityUuid, systemFieldTypes } from './entities-api';
import { isCustomFieldCode, systemCodes } from './fields-model';
import type { CustomFieldSummary, FieldChange, FieldDetail, FieldErrors, FieldInput, FieldList, FieldParameter,
  SystemFieldSummary } from './fields-model';

const errorStatus = {
  invalid_request: 400, invalid_json: 400, duplicate_field: 400, session_required: 401,
  permission_denied: 403, request_rejected: 403, csrf_invalid: 403, entity_not_found: 404, field_not_found: 404,
  method_not_allowed: 405, request_timeout: 408, field_code_conflict: 409, field_name_conflict: 409,
  system_field_delete_forbidden: 409, field_list_limit_exceeded: 409, field_multiline_conflict: 409,
  payload_too_large: 413, unsupported_media_type: 415, validation_failed: 422, field_operation_failed: 500,
  auth_unavailable: 503, permission_unavailable: 503, fields_unavailable: 503, field_outcome_unknown: 503,
} as const;
const parameters: readonly FieldParameter[] = ['name', 'code', 'type', 'isRequired', 'defaultValue', 'isMultiline'];
const validation = ['required', 'invalid_type', 'invalid_characters', 'invalid_format', 'too_long', 'immutable'];
export type FieldFailure = { ok: false; code: keyof typeof errorStatus | 'unverified_response'; fields?: FieldErrors };
export type FieldResult<T> = { ok: true; value: T } | FieldFailure;

function summary(value: unknown): SystemFieldSummary | CustomFieldSummary | undefined {
  if (!isRecord(value) || typeof value.id !== 'string' || !entityUuid.test(value.id) ||
      typeof value.name !== 'string' || !value.name || typeof value.code !== 'string') return;
  const { id, name, code, type, isRequired } = value;
  const key = systemCodes.find(item => item === code);
  if (key) {
    if (type !== systemFieldTypes[key] || isRequired !== true) return;
    return { id, name, code: key, type: systemFieldTypes[key], isRequired };
  }
  if (type === 'string' && typeof isRequired === 'boolean' && isCustomFieldCode(code)) {
    return { id, name, code, type, isRequired };
  }
}

function asList(value: unknown): FieldList | undefined {
  if (!isRecord(value) || !Array.isArray(value.systemFields) || value.systemFields.length !== systemCodes.length ||
      !Array.isArray(value.customFields)) return;
  const systemFields: SystemFieldSummary[] = [], customFields: CustomFieldSummary[] = [];
  const ids = new Set<string>(), codes = new Set<string>();
  for (const [index, raw] of value.systemFields.entries()) {
    const item = summary(raw);
    if (!item || item.type === 'string' || item.code !== systemCodes[index] || ids.has(item.id)) return;
    systemFields.push(item);
    ids.add(item.id);
  }
  for (const raw of value.customFields) {
    const item = summary(raw);
    if (!item || item.type !== 'string' || ids.has(item.id) || codes.has(item.code)) return;
    customFields.push(item);
    ids.add(item.id);
    codes.add(item.code);
  }
  return { systemFields, customFields };
}

function asDetail(value: unknown): FieldDetail | undefined {
  const item = summary(value);
  if (!item || !isRecord(value)) return;
  if (item.type === 'string') {
    if (value.isSystem !== false || typeof value.isMultiline !== 'boolean' ||
        (value.defaultValue !== null && typeof value.defaultValue !== 'string')) return;
    return { ...item, isSystem: false, defaultValue: value.defaultValue, isMultiline: value.isMultiline };
  }
  if (value.isSystem === true && !Object.hasOwn(value, 'defaultValue') && !Object.hasOwn(value, 'isMultiline')) {
    return { ...item, isSystem: true };
  }
}

function failed(response: Response, body: unknown): FieldFailure | undefined {
  if (!isRecord(body) || !isRecord(body.error) || typeof body.error.code !== 'string' ||
      !Object.hasOwn(errorStatus, body.error.code)) return;
  const code = body.error.code as keyof typeof errorStatus;
  if (errorStatus[code] !== response.status) return;
  if (code !== 'validation_failed') return { ok: false, code };
  if (!Array.isArray(body.error.fields) || !body.error.fields.length) return;
  const fields: FieldErrors = {};
  for (const entry of body.error.fields) {
    if (!isRecord(entry) || typeof entry.field !== 'string' || typeof entry.code !== 'string' ||
        !validation.includes(entry.code)) return;
    if (parameters.includes(entry.field as FieldParameter)) fields[entry.field as FieldParameter] = entry.code;
  }
  return { ok: false, code, fields };
}

async function exchange<T>(path: string, method: 'GET' | 'POST' | 'PATCH' | 'DELETE', signal: AbortSignal,
  status: number, parse: (data: unknown, response: Response) => T | undefined,
  mutation?: { csrf: string; body?: FieldInput | FieldChange }): Promise<FieldResult<T>> {
  const unknown: FieldFailure = { ok: false, code: mutation ? 'field_outcome_unknown' : 'unverified_response' };
  try {
    return await withinRequestBudget<FieldResult<T>>(18_000, signal, async active => {
      const response = await fetch(path, { ...requestOptions, signal: active, method,
        headers: mutation && { 'X-CRM-CSRF': mutation.csrf, ...(mutation.body && { 'Content-Type': 'application/json' }) },
        body: mutation?.body && JSON.stringify(mutation.body),
      });
      if (status === 204 && response.status === status) {
        const value = parse(undefined, response);
        return value === undefined ? unknown : { ok: true, value };
      }
      if (!isJson(response)) return unknown;
      const data: unknown = await response.json();
      if (response.status !== status) return failed(response, data) ?? unknown;
      const value = parse(data, response);
      return value === undefined ? unknown : { ok: true, value };
    });
  } catch {
    return unknown;
  }
}

const collection = (entity: string) => '/api/v1/entities/' + entity + '/fields';
const itemPath = (entity: string, field: string) => collection(entity) + '/' + field;
const withId = (id: string) => (data: unknown) => {
  const item = asDetail(data);
  return item?.id === id ? item : undefined;
};

export const getFields = (entity: string, signal: AbortSignal) =>
  exchange(collection(entity), 'GET', signal, 200, asList);
export const getField = (entity: string, field: string, signal: AbortSignal) =>
  exchange(itemPath(entity, field), 'GET', signal, 200, withId(field));
export const createField = (entity: string, body: FieldInput, csrf: string, signal: AbortSignal) =>
  exchange(collection(entity), 'POST', signal, 201, (data, response) => {
    const item = asDetail(data);
    return item && !item.isSystem && item.code === body.code &&
      response.headers.get('Location') === itemPath(entity, item.id) ? item : undefined;
  }, { csrf, body });
export const updateField = (entity: string, field: string, body: FieldChange, csrf: string, signal: AbortSignal) =>
  exchange(itemPath(entity, field), 'PATCH', signal, 200, withId(field), { csrf, body });
export const deleteField = (entity: string, field: string, csrf: string, signal: AbortSignal) =>
  exchange(itemPath(entity, field), 'DELETE', signal, 204, () => true, { csrf });

export function fieldAccessLost(failure: FieldFailure): boolean {
  return failure.code === 'permission_denied' || failure.code === 'permission_unavailable' || failure.code === 'auth_unavailable';
}
