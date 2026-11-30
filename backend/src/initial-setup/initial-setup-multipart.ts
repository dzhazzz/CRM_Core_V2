import type { Readable } from 'node:stream';
import { MultipartAvatarError as MultipartSetupError, readAvatarMultipart } from '../file-storage/avatar-multipart.js';
import type { MultipartInput, MultipartStorage } from '../file-storage/avatar-multipart.js';
import { normalizePassword, validateLogin } from '../security/credentials.js';
import { normalizeUserText } from '../security/user-fields.js';
import { setupOptions } from './initial-setup-options.js';

export { maxAvatarBody as maxSetupBody, MultipartAvatarError as MultipartSetupError, SetupUploadCleanupError }
  from '../file-storage/avatar-multipart.js';
export type { MultipartInput } from '../file-storage/avatar-multipart.js';

const requiredFields = [
  'login', 'lastName', 'firstName', 'email', 'password', 'companyName', 'language', 'baseCurrency', 'timeZone',
] as const;
const optionalFields = ['middleName', 'position', 'phone', 'telegram', 'whatsapp', 'max'] as const;
const names = new Set<string>([...requiredFields, ...optionalFields]);

type RequiredField = typeof requiredFields[number];
type OptionalField = typeof optionalFields[number];
export type SetupFields = Record<RequiredField, string> & Record<OptionalField, string | null>;

function invalidField(field: string, code: string): never {
  throw new MultipartSetupError('validation_failed', field, code);
}

function validateFields(values: Map<string, string>): SetupFields {
  const result = {} as SetupFields;
  for (const field of requiredFields) {
    const raw = values.get(field);
    if (raw === undefined || raw.length === 0) invalidField(field, 'required');
    if (field === 'login') {
      const code = validateLogin(raw);
      if (code) invalidField(field, code);
      result.login = raw;
    } else if (field === 'password') {
      const password = normalizePassword(raw);
      if ('code' in password) invalidField(field, password.code);
      result.password = password.value;
    } else if (field === 'language' || field === 'baseCurrency' || field === 'timeZone') {
      const allowed: readonly string[] = field === 'language' ? setupOptions.languages :
        field === 'baseCurrency' ? setupOptions.currencies : setupOptions.timeZones;
      if (!allowed.includes(raw)) invalidField(field, 'unsupported_value');
      result[field] = raw;
    } else {
      result[field] = validateText(field, raw);
      if (!result[field]) invalidField(field, 'required');
    }
  }
  for (const field of optionalFields) {
    const raw = values.get(field);
    result[field] = raw === undefined ? null : validateText(field, raw) || null;
  }
  return result;
}

function validateText(field: string, raw: string): string {
  const maxLength = field === 'companyName' ? 200 :
    ['lastName', 'firstName', 'middleName', 'position'].includes(field) ? 100 : undefined;
  const result = normalizeUserText(field, raw, maxLength);
  if ('code' in result) invalidField(field, result.code);
  return result.value;
}

export function readSetupMultipart(body: Readable, input: MultipartInput, storage: MultipartStorage) {
  return readAvatarMultipart(body, input, storage, {
    names, validateFields, partLimit: 22, fileLimit: 1, fieldLimit: 20,
  });
}
