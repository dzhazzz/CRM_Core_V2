import { Buffer } from 'node:buffer';
import { SetupFailure } from './initial-setup-http.js';
import { setupOptions } from './initial-setup-options.js';

const fields = ['login', 'displayName', 'password', 'companyName', 'language', 'baseCurrency', 'timeZone'] as const;
type Field = typeof fields[number];
export type SetupInput = Record<Field, string>;
const knownFields: ReadonlySet<string> = new Set(fields);

type FieldError = 'required' | 'invalid_type' | 'invalid_character' | 'invalid_format' |
  'invalid_length' | 'unsupported_value';

function normalize(field: Field, value: string): { value: string } | { code: FieldError } {
  if (/[\p{Cc}\p{Cs}]/u.test(value)) return { code: 'invalid_character' };
  switch (field) {
    case 'login':
      if (value.length < 3 || value.length > 64) return { code: 'invalid_length' };
      if (!/^[a-z0-9][a-z0-9._-]{2,63}$/.test(value)) return { code: 'invalid_format' };
      break;
    case 'displayName':
    case 'companyName': {
      value = value.normalize('NFC').trim();
      const length = [...value].length;
      if (length < 1 || length > (field === 'displayName' ? 128 : 200)) return { code: 'invalid_length' };
      break;
    }
    case 'password': {
      value = value.normalize('NFC');
      const length = [...value].length;
      if (length < 15 || length > 128 || Buffer.byteLength(value, 'utf8') > 512) {
        return { code: 'invalid_length' };
      }
      break;
    }
    case 'language':
    case 'baseCurrency':
    case 'timeZone': {
      const allowed: readonly string[] = field === 'language' ? setupOptions.languages :
        field === 'baseCurrency' ? setupOptions.currencies : setupOptions.timeZones;
      if (!allowed.includes(value)) return { code: 'unsupported_value' };
      break;
    }
  }
  return { value };
}

export function validateSetupInput(input: unknown): SetupInput {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new SetupFailure('invalid_request');
  if (Object.keys(input).some((key) => !knownFields.has(key))) throw new SetupFailure('validation_failed');
  const errors: { field: Field; code: FieldError }[] = [];
  const raw = input as Record<string, unknown>;
  const result = {} as SetupInput;
  for (const field of fields) {
    const value = raw[field];
    if (!Object.hasOwn(raw, field)) {
      errors.push({ field, code: 'required' });
    } else if (typeof value !== 'string') {
      errors.push({ field, code: 'invalid_type' });
    } else {
      const checked = normalize(field, value);
      if ('code' in checked) errors.push({ field, code: checked.code });
      else result[field] = checked.value;
    }
  }
  if (errors.length) throw new SetupFailure('validation_failed', errors);
  return result;
}
