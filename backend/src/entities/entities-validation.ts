import { EntityFailure } from './entities-errors.js';
import type { FieldError } from './entities-errors.js';
import { unicode17CaseFolding } from './unicode-17-case-folding.js';

export type EntityName = { name: string; nameKey: string };
export type EntityChange = { name?: EntityName; description?: string | null };
export type EntityCreate = { name: EntityName; code: string; description: string | null };
export type EntityListQuery = { page: number; pageSize: number; code: string | null };

const letter = /^\p{L}$/u;
const mark = /^[\p{Mn}\p{Mc}]$/u;
const digitPunctuationOrSpace = /^[\p{Nd}\p{P}\p{Zs}]$/u;
const ignorable = /\p{Default_Ignorable_Code_Point}/u;
const emoji = /\p{Emoji}/u;

export function assertEntityUnicodeRuntime(): void {
  if (process.versions.unicode !== '17.0') throw new Error('Entity validation requires Unicode 17.0');
}

export function isEntityCode(value: unknown): value is string {
  return typeof value === 'string' && value.length <= 64 &&
    /^[a-z][a-z0-9]*(?:_[a-z0-9]+)*$(?![\s\S])/.test(value);
}

export function normalizeEntityName(value: unknown): EntityName | FieldError['code'] {
  if (typeof value !== 'string') return 'invalid_type';
  let followsLetter = false;
  for (const char of value) {
    if (ignorable.test(char) || (emoji.test(char) && !/^[0-9#*]$/.test(char))) return 'invalid_characters';
    if (letter.test(char)) {
      followsLetter = true;
    } else if (digitPunctuationOrSpace.test(char)) {
      followsLetter = false;
    } else if (!followsLetter || !mark.test(char)) {
      return 'invalid_characters';
    }
  }

  const name = value.replace(/\p{Zs}+/gu, ' ').replace(/^ | $/g, '').normalize('NFC');
  if (!name) return 'required';
  if (Array.from(name).length > 128) return 'too_long';

  let folded = '';
  for (const char of name.normalize('NFD')) {
    folded += unicode17CaseFolding.get(char.codePointAt(0)!) ?? char;
  }
  return { name, nameKey: folded.normalize('NFC') };
}

function normalizeDescription(value: unknown): { value: string | null } | FieldError['code'] {
  if (value === null) return { value: null };
  if (typeof value !== 'string') return 'invalid_type';
  const lines = value.replace(/\r\n?/g, '\n');
  if (/[\p{Cc}\p{Cs}]/u.test(lines.replace(/[\n\t]/g, ''))) return 'invalid_characters';
  if (Array.from(lines).length > 2_000) return 'too_long';
  return { value: /^[\p{Zs}\n\t]*$/u.test(lines) ? null : lines };
}

export function validateEntityCreate(body: Record<string, unknown>): EntityCreate {
  if (Object.keys(body).some(field => !['name', 'code', 'description'].includes(field))) {
    throw new EntityFailure('invalid_request');
  }
  const fields: FieldError[] = [];
  const name = Object.hasOwn(body, 'name') ? normalizeEntityName(body.name) : 'required';
  if (typeof name === 'string') fields.push({ field: 'name', code: name });
  const code = body.code;
  if (!isEntityCode(code)) {
    const error = !Object.hasOwn(body, 'code') || code === '' ? 'required' :
      typeof code !== 'string' ? 'invalid_type' : code.length > 64 ? 'too_long' : 'invalid_format';
    fields.push({ field: 'code', code: error });
  }
  const description = normalizeDescription(Object.hasOwn(body, 'description') ? body.description : null);
  if (typeof description === 'string') fields.push({ field: 'description', code: description });
  if (typeof name === 'string' || typeof description === 'string' || !isEntityCode(code)) {
    throw new EntityFailure('validation_failed', fields);
  }
  return { name, code, description: description.value };
}

export function validateEntityPatch(body: Record<string, unknown>): EntityChange {
  const keys = Object.keys(body);
  if (!keys.length || keys.some(field => !['name', 'code', 'description'].includes(field))) {
    throw new EntityFailure('invalid_request');
  }
  const fields: FieldError[] = [];
  const changes: EntityChange = {};
  if (Object.hasOwn(body, 'name')) {
    const name = normalizeEntityName(body.name);
    if (typeof name === 'string') fields.push({ field: 'name', code: name });
    else changes.name = name;
  }
  if (Object.hasOwn(body, 'code')) fields.push({ field: 'code', code: 'immutable' });
  if (Object.hasOwn(body, 'description')) {
    const description = normalizeDescription(body.description);
    if (typeof description === 'string') fields.push({ field: 'description', code: description });
    else changes.description = description.value;
  }
  if (fields.length) throw new EntityFailure('validation_failed', fields);
  return changes;
}

export function parseEntityListQuery(query: string): EntityListQuery {
  const result: EntityListQuery = { page: 1, pageSize: 25, code: null };
  if (!query) return result;
  const pairs = query.split('&');
  if (query.length > 256 || pairs.length > 3) throw new EntityFailure('invalid_request');

  const seen = new Set<string>();
  for (const pair of pairs) {
    const match = /^(page|pageSize|code)=([a-z0-9_]+)$(?![\s\S])/.exec(pair);
    if (!match || seen.has(match[1])) throw new EntityFailure('invalid_request');
    const [, key, value] = match;
    seen.add(key);
    switch (key) {
      case 'page':
        if (!/^[1-9][0-9]*$/.test(value) || Number(value) > 2_147_483_647) {
          throw new EntityFailure('invalid_request');
        }
        result.page = Number(value);
        break;
      case 'pageSize':
        if (!['10', '25', '50', '100'].includes(value)) throw new EntityFailure('invalid_request');
        result.pageSize = Number(value);
        break;
      case 'code':
        if (!isEntityCode(value)) throw new EntityFailure('invalid_request');
        result.code = value;
        break;
    }
  }
  return result;
}
