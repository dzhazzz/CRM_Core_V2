import { maxAvatarTextField } from '../file-storage/avatar-multipart.js';
import { normalizePassword, validateLogin } from '../security/credentials.js';
import { normalizeUserText } from '../security/user-fields.js';
import { UsersFailure } from './users-http.js';

const required = ['login', 'lastName', 'firstName', 'email', 'password'] as const;
const optional = ['middleName', 'position', 'phone', 'telegram', 'whatsapp', 'max'] as const;
export const usersCreateFields = new Set<string>([...required, ...optional]);

export type CreateUserFields = Record<typeof required[number], string> & Record<typeof optional[number], string | null>;

const lengths = new Map<string, number>([
  ['lastName', 100], ['firstName', 100], ['middleName', 100], ['position', 100],
  ['telegram', 256], ['whatsapp', 256], ['max', 256],
]);

export function invalidUserField(field: string, code: string): never {
  throw new UsersFailure('validation_failed', [{ field, code }]);
}

function validateField(field: string, input: unknown, obligatory: boolean): string | null {
  if (input === undefined || input === '' || (input === null && !obligatory)) {
    if (obligatory) invalidUserField(field, 'required');
    return null;
  }
  if (typeof input !== 'string') invalidUserField(field, 'invalid_type');
  if (Buffer.byteLength(input, 'utf8') > maxAvatarTextField) throw new UsersFailure('payload_too_large');

  if (field === 'login') {
    const code = validateLogin(input);
    if (code) invalidUserField(field, code);
    return input;
  }
  const result = field === 'password' ? normalizePassword(input) : normalizeUserText(field, input, lengths.get(field));
  if ('code' in result) invalidUserField(field, result.code);
  if (!result.value && obligatory) invalidUserField(field, 'required');
  return result.value || null;
}

function validate(read: (field: string) => unknown): CreateUserFields {
  const result = {} as CreateUserFields;
  for (const field of required) result[field] = validateField(field, read(field), true)!;
  for (const field of optional) result[field] = validateField(field, read(field), false);
  return result;
}

export function validateUsersJson(input: Record<string, unknown>): CreateUserFields {
  if (Object.keys(input).some(field => !usersCreateFields.has(field))) throw new UsersFailure('invalid_request');
  return validate(field => Object.hasOwn(input, field) ? input[field] : undefined);
}

export function validateUsersMultipart(input: ReadonlyMap<string, string>): CreateUserFields {
  return validate(field => input.get(field));
}
