import { EntityFailure } from './entities-errors.js';
import type { FieldError } from './entities-errors.js';
import { systemFields } from './entities.sql.js';
import { isEntityCode, normalizeEntityName } from './entities-validation.js';
import type { EntityName } from './entities-validation.js';

export type StringSettings = { isRequired: boolean; defaultValue: string | null; isMultiline: boolean };
export type FieldCreate = StringSettings & { name: EntityName; code: string };
const settings = ['isRequired', 'defaultValue', 'isMultiline'] as const;
const immutable = ['id', 'entityId', 'code', 'type', 'isSystem'] as const;
const defaults: StringSettings = { isRequired: false, defaultValue: null, isMultiline: false };

export function normalizeFieldValue(value: unknown, multiline: boolean): { value: string | null } | FieldError['code'] {
  if (value === null) return { value: null };
  if (typeof value !== 'string') return 'invalid_type';
  if (!multiline && /[\r\n\u2028\u2029]/u.test(value)) return 'invalid_characters';
  const lines = multiline ? value.replace(/\r\n|[\r\u2028\u2029]/gu, '\n') : value;
  for (const char of lines) {
    if (char !== '\t' && char !== '\n' && /[\p{Cc}\p{Cs}]/u.test(char)) return 'invalid_characters';
  }
  const space = /\p{White_Space}/u;
  let start = 0;
  let end = lines.length;
  while (start < end && space.test(lines[start])) start++;
  while (end > start && space.test(lines[end - 1])) end--;
  const normalized = lines.slice(start, end);
  let length = 0;
  for (const _char of normalized) {
    if (++length > 10_000) return 'too_long';
  }
  return { value: normalized || null };
}

function applySettings(body: Record<string, unknown>, previous: StringSettings, errors: FieldError[]): StringSettings {
  const result = { ...previous };
  for (const field of ['isRequired', 'isMultiline'] as const) {
    if (!Object.hasOwn(body, field)) continue;
    const value = body[field];
    if (typeof value !== 'boolean') errors.push({ field, code: 'invalid_type' });
    else result[field] = value;
  }
  const normalized = normalizeFieldValue(
    Object.hasOwn(body, 'defaultValue') ? body.defaultValue : previous.defaultValue, result.isMultiline);
  if (typeof normalized === 'string') errors.push({ field: 'defaultValue', code: normalized });
  else result.defaultValue = normalized.value;
  return result;
}

export function validateFieldCreate(body: Record<string, unknown>): FieldCreate {
  if (Object.keys(body).some(key => !['name', 'code', 'type', ...settings].includes(key))) {
    throw new EntityFailure('invalid_request');
  }
  const errors: FieldError[] = [];
  const name = Object.hasOwn(body, 'name') ? normalizeEntityName(body.name) : 'required';
  if (typeof name === 'string') errors.push({ field: 'name', code: name });
  const code = body.code;
  const validCode = isEntityCode(code) && !systemFields.some(field => field.key === code);
  if (!validCode) {
    errors.push({ field: 'code', code: !Object.hasOwn(body, 'code') || code === '' ? 'required' :
      typeof code !== 'string' ? 'invalid_type' : code.length > 64 ? 'too_long' : 'invalid_format' });
  }
  if (body.type !== 'string') {
    errors.push({ field: 'type', code: !Object.hasOwn(body, 'type') || body.type === '' ? 'required' :
      typeof body.type !== 'string' ? 'invalid_type' : 'invalid_format' });
  }
  const result = applySettings(body, defaults, errors);
  if (errors.length || typeof name === 'string' || !validCode) throw new EntityFailure('validation_failed', errors);
  return { name, code, ...result };
}

export function validateFieldPatch(body: Record<string, unknown>): void {
  const keys = Object.keys(body);
  if (!keys.length || keys.some(key => !['name', ...settings, ...immutable].includes(key))) {
    throw new EntityFailure('invalid_request');
  }
  const errors: FieldError[] = immutable.filter(key => Object.hasOwn(body, key))
    .map(field => ({ field, code: 'immutable' }));
  if (errors.length) throw new EntityFailure('validation_failed', errors);
}

export function resolveFieldPatch(body: Record<string, unknown>, current: EntityName & { settings?: StringSettings }) {
  const errors: FieldError[] = [];
  const name = Object.hasOwn(body, 'name') ? normalizeEntityName(body.name) : current;
  if (typeof name === 'string') errors.push({ field: 'name', code: name });
  let nextSettings: StringSettings | undefined;
  if (current.settings) {
    nextSettings = applySettings(body, current.settings, errors);
  } else {
    for (const field of settings) {
      if (Object.hasOwn(body, field)) errors.push({ field, code: 'immutable' });
    }
  }
  if (errors.length || typeof name === 'string') throw new EntityFailure('validation_failed', errors);
  return { name: name.name, nameKey: name.nameKey, settings: nextSettings };
}
