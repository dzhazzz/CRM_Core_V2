import { isJson, isRecord, requestOptions, withinRequestBudget } from '../../api/transport';
import { isEntityCode, pageSizes } from './entities-model';
import type { EntityChange, EntityField, EntityInput, PageSize } from './entities-model';

const prefix = '/api/v1/entities';
export const entityUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$(?![\s\S])/;
export const systemFieldTypes = {
  id: 'integer', created_at: 'timestamptz', updated_at: 'timestamptz',
  created_by: 'user_uuid', updated_by: 'user_uuid', assignees: 'user_uuid_list',
} as const;

export type EntitySummary = { id: string; name: string; code: string };
type SystemField = { id: string; name: string; key: keyof typeof systemFieldTypes; type: string };
export type EntityDetail = EntitySummary & { description: string | null; systemFields: SystemField[] };
export type EntitiesPage = { items: EntitySummary[]; page: number; pageSize: PageSize; total: number };

const failureStatuses = {
  session_required: 401, permission_denied: 403, permission_unavailable: 503,
  request_rejected: 403, csrf_invalid: 403, entity_not_found: 404,
  invalid_request: 400, invalid_json: 400, duplicate_field: 400, method_not_allowed: 405,
  request_timeout: 408, payload_too_large: 413, unsupported_media_type: 415,
  entity_code_conflict: 409, entity_name_conflict: 409, entity_has_records: 409, entity_has_dependencies: 409,
  validation_failed: 422, entity_operation_failed: 500, auth_unavailable: 503,
  entities_unavailable: 503, entity_outcome_unknown: 503,
} as const;

type EntityError = keyof typeof failureStatuses | 'unverified_response';
export type EntityResult<T> = { ok: true; value: T } |
  { ok: false; code: EntityError; fields?: Partial<Record<EntityField, string>> };

const fieldErrors = ['required', 'invalid_type', 'invalid_characters', 'invalid_format', 'too_long', 'immutable'];
const fieldNames = ['name', 'code', 'description'] as const;

function asSummary(value: unknown): EntitySummary | undefined {
  if (!isRecord(value) || typeof value.id !== 'string' || !entityUuid.test(value.id) ||
      typeof value.name !== 'string' || !value.name || typeof value.code !== 'string' || !isEntityCode(value.code)) return;
  return { id: value.id, name: value.name, code: value.code };
}

function asDetail(value: unknown): EntityDetail | undefined {
  const summary = asSummary(value);
  if (!summary || !isRecord(value) || (value.description !== null && typeof value.description !== 'string') ||
      !Array.isArray(value.systemFields) || value.systemFields.length !== 6) return;
  const keys = Object.keys(systemFieldTypes) as SystemField['key'][];
  const fields: SystemField[] = [];
  for (const [index, raw] of value.systemFields.entries()) {
    const key = keys[index];
    if (!isRecord(raw) || typeof raw.id !== 'string' || !entityUuid.test(raw.id) ||
        typeof raw.name !== 'string' || !raw.name || raw.key !== key || raw.type !== systemFieldTypes[key]) return;
    fields.push({ id: raw.id, name: raw.name, key, type: systemFieldTypes[key] });
  }
  if (new Set(fields.map(field => field.id)).size !== fields.length) return;
  return { ...summary, description: value.description, systemFields: fields };
}

function asPage(value: unknown, requested: number, pageSize: PageSize, code?: string): EntitiesPage | undefined {
  if (!isRecord(value) || value.pageSize !== pageSize || typeof value.total !== 'number' ||
      !Number.isSafeInteger(value.total) || value.total < 0 ||
      value.page !== Math.min(requested, Math.max(Math.ceil(value.total / pageSize), 1)) ||
      !Array.isArray(value.items) || value.items.length !== Math.min(pageSize, value.total - (value.page - 1) * pageSize)) return;
  const items = value.items.map(asSummary);
  if (items.some(item => !item) || (code && (value.total > 1 || items.some(item => item?.code !== code)))) return;
  return { items: items as EntitySummary[], page: value.page, pageSize, total: value.total };
}

function failed(value: unknown, status: number): EntityResult<never> | undefined {
  if (!isRecord(value) || !isRecord(value.error) || typeof value.error.code !== 'string' ||
      !Object.hasOwn(failureStatuses, value.error.code)) return;
  const code = value.error.code as keyof typeof failureStatuses;
  if (failureStatuses[code] !== status) return;
  if (code !== 'validation_failed') return { ok: false, code };
  if (!Array.isArray(value.error.fields) || !value.error.fields.length) return;
  const fields: Partial<Record<EntityField, string>> = {};
  for (const entry of value.error.fields) {
    if (!isRecord(entry) || !fieldNames.includes(entry.field as EntityField) ||
        typeof entry.code !== 'string' || !fieldErrors.includes(entry.code)) return;
    fields[entry.field as EntityField] = entry.code;
  }
  return { ok: false, code, fields };
}

async function exchange<T>(path: string, method: 'GET' | 'POST' | 'PATCH' | 'DELETE', signal: AbortSignal,
  deserialize: (value: unknown, response: Response) => T | undefined, status: number,
  mutation?: { csrf: string; body?: EntityInput | EntityChange }): Promise<EntityResult<T>> {
  const unknown = (): EntityResult<T> => ({ ok: false, code: mutation ? 'entity_outcome_unknown' : 'unverified_response' });
  try {
    return await withinRequestBudget(18_000, signal, async active => {
      const response = await fetch(path, {
        ...requestOptions, signal: active, method,
        headers: mutation ? {
          'X-CRM-CSRF': mutation.csrf, ...(mutation.body ? { 'Content-Type': 'application/json' } : {}),
        } : undefined,
        body: mutation?.body ? JSON.stringify(mutation.body) : undefined,
      });
      if (response.status === 204 && status === 204) {
        const value = deserialize(undefined, response);
        return value === undefined ? unknown() : { ok: true, value };
      }
      if (!isJson(response)) return unknown();
      const json: unknown = await response.json();
      if (response.status !== status) return failed(json, response.status) ?? unknown();
      const value = deserialize(json, response);
      return value === undefined ? unknown() : { ok: true, value };
    });
  } catch {
    return unknown();
  }
}

export function getEntitiesPage(page: number, pageSize: PageSize, signal: AbortSignal, code?: string) {
  const params = new URLSearchParams({ page: String(page), pageSize: String(pageSize) });
  if (code) params.set('code', code);
  return exchange(prefix + '?' + params.toString(), 'GET', signal, value => asPage(value, page, pageSize, code), 200);
}

export function getEntity(id: string, signal: AbortSignal) {
  return exchange(prefix + '/' + id, 'GET', signal, value => detailWithId(value, id), 200);
}

function detailWithId(value: unknown, id: string) {
  const detail = asDetail(value);
  return detail?.id === id ? detail : undefined;
}

export function createEntity(body: EntityInput, csrf: string, signal: AbortSignal) {
  return exchange(prefix, 'POST', signal, (value, response) => {
    const detail = asDetail(value);
    return detail?.code === body.code && response.headers.get('Location') === prefix + '/' + detail.id ? detail : undefined;
  }, 201, { csrf, body });
}

export function updateEntity(id: string, body: EntityChange, csrf: string, signal: AbortSignal) {
  return exchange(prefix + '/' + id, 'PATCH', signal, value => detailWithId(value, id), 200, { csrf, body });
}

export function deleteEntity(id: string, csrf: string, signal: AbortSignal) {
  return exchange(prefix + '/' + id, 'DELETE', signal, () => true, 204, { csrf });
}
