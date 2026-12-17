import { EntityFailure } from './entities-errors.js';
import { normalizeFieldValue } from './fields-validation.js';

export const recordValueLimit = 4_194_304;
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

function uuidKey(value: unknown): string | undefined {
  return typeof value === 'string' && value.length === 36 && uuid.test(value) ? value.toLowerCase() : undefined;
}

export type RecordListQuery = { page: number; pageSize: number; fieldIds: string[] };
export type RecordChange = { values: Map<string, unknown>; assignees?: string[] };
export type RecordField = { id: string; required: boolean; multiline: boolean; defaultValue: string | null };
export type StoredValues = Record<string, string>;

export function invalidRecordQuery(): never {
  throw new EntityFailure('validation_failed', undefined, 400);
}

export function parseRecordQuery(raw: string | undefined): RecordListQuery {
  const result: RecordListQuery = { page: 1, pageSize: 25, fieldIds: [] };
  if (raw === undefined) return result;
  if (Buffer.byteLength(raw, 'utf8') > 4096) invalidRecordQuery();
  const seen = new Set<string>();
  const decode = (value: string): string => {
    try {
      return decodeURIComponent(value);
    } catch {
      invalidRecordQuery();
    }
  };
  for (const pair of raw.split('&')) {
    const separator = pair.indexOf('=');
    if (separator <= 0) invalidRecordQuery();
    const key = decode(pair.slice(0, separator));
    const value = decode(pair.slice(separator + 1));
    if (!value || seen.has(key)) invalidRecordQuery();
    seen.add(key);
    switch (key) {
      case 'page':
        if (!/^[1-9][0-9]{0,9}$(?![\s\S])/.test(value) || Number(value) > 2_147_483_647) invalidRecordQuery();
        result.page = Number(value);
        break;
      case 'pageSize':
        if (!['10', '25', '50', '100'].includes(value)) invalidRecordQuery();
        result.pageSize = Number(value);
        break;
      case 'fieldIds': {
        const ids = new Set<string>();
        for (const entry of value.split(',')) {
          const id = uuidKey(entry);
          if (!id || ids.has(id)) invalidRecordQuery();
          ids.add(id);
        }
        result.fieldIds = [...ids];
        break;
      }
      default:
        invalidRecordQuery();
    }
  }
  return result;
}

export function parseRecordChange(body: Record<string, unknown>, patch: boolean): RecordChange {
  const keys = Object.keys(body);
  if ((patch && !keys.length) || keys.some(key => key !== 'fieldValues' && key !== 'assignees')) {
    throw new EntityFailure('invalid_request');
  }
  const result: RecordChange = { values: new Map() };
  if (Object.hasOwn(body, 'fieldValues')) {
    const values = body.fieldValues;
    if (values === null || typeof values !== 'object' || Array.isArray(values)) {
      throw new EntityFailure('validation_failed');
    }
    for (const [key, value] of Object.entries(values)) {
      const id = uuidKey(key);
      if (!id || result.values.has(id) || (value !== null && typeof value !== 'string')) {
        throw new EntityFailure('validation_failed');
      }
      result.values.set(id, value);
    }
  }
  if (Object.hasOwn(body, 'assignees')) {
    if (!Array.isArray(body.assignees) || !body.assignees.length) throw new EntityFailure('validation_failed');
    const ids = new Set<string>();
    for (const value of body.assignees) {
      const id = uuidKey(value);
      if (!id || ids.has(id)) throw new EntityFailure('validation_failed');
      ids.add(id);
    }
    result.assignees = [...ids];
  }
  return result;
}

export async function resolveRecordValues(fields: AsyncIterable<RecordField>, input: RecordChange['values'],
  previous: StoredValues | undefined, assigneesChanged: boolean) {
  const values: StoredValues = {};
  let bytes = 2; // The braces remain even when every field is empty.
  let count = 0;
  let matched = 0;
  let changed = !previous || assigneesChanged;
  let requiredMissing = false;
  for await (const field of fields) {
    let value: string | null = previous ? previous[field.id] ?? null : field.defaultValue;
    if (input.has(field.id)) {
      matched++;
      const normalized = normalizeFieldValue(input.get(field.id), field.multiline);
      if (typeof normalized === 'string') throw new EntityFailure('validation_failed');
      value = normalized.value;
    }
    if (value !== (previous?.[field.id] ?? null)) changed = true;
    if (value === null) {
      requiredMissing ||= field.required;
    } else {
      bytes += Buffer.byteLength(JSON.stringify(field.id) + ':' + JSON.stringify(value), 'utf8') + (count ? 1 : 0);
      if (bytes > recordValueLimit) throw new EntityFailure('record_limit_exceeded');
      values[field.id] = value;
      count++;
    }
  }
  if (matched !== input.size || (changed && requiredMissing)) throw new EntityFailure('validation_failed');
  return { values, changed };
}
