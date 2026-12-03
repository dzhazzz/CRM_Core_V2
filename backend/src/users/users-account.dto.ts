import { normalizePassword } from '../security/credentials.js';
import { invalidUserField } from './users-create.dto.js';
import { UsersFailure } from './users-http.js';

export type UserStatus = 'active' | 'disabled';
export type UserStatusResponse = { id: string; status: UserStatus };

function requiredString(body: Record<string, unknown>, field: 'status' | 'password'): string {
  if (Object.keys(body).some(key => key !== field)) throw new UsersFailure('invalid_request');
  if (!Object.hasOwn(body, field) || body[field] === '') invalidUserField(field, 'required');
  const value = body[field];
  if (typeof value !== 'string') invalidUserField(field, 'invalid_type');
  return value;
}

export function validateStatus(body: Record<string, unknown>): UserStatus {
  const value = requiredString(body, 'status');
  if (value !== 'active' && value !== 'disabled') invalidUserField('status', 'invalid_format');
  return value;
}

export function validateResetPassword(body: Record<string, unknown>): string {
  const value = requiredString(body, 'password');
  if (Buffer.byteLength(value, 'utf8') > 4096) throw new UsersFailure('payload_too_large');
  const password = normalizePassword(value);
  if ('code' in password) invalidUserField('password', password.code);
  return password.value;
}
