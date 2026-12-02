import { validateLogin } from '../security/credentials.js';
import { normalizeUserText } from '../security/user-fields.js';
import { invalidUserField } from './users-create.dto.js';
import { UsersFailure } from './users-http.js';

const selfFields = ['lastName', 'firstName', 'middleName', 'phone', 'telegram', 'whatsapp', 'max'] as const;
const adminFields = [...selfFields, 'login', 'email', 'position'] as const;
const ownFields = new Set<string>(selfFields);
const otherFields = new Set<string>(adminFields);
const required = new Set<ProfileField>(['login', 'email', 'lastName', 'firstName']);
const lengths: Partial<Record<ProfileField, number>> = {
  lastName: 100, firstName: 100, middleName: 100, position: 100,
  telegram: 256, whatsapp: 256, max: 256,
};

export type ProfileField = typeof adminFields[number];
export type ProfileChanges = Map<ProfileField, string | null>;

export function checkProfileFields(fields: readonly string[], own: boolean): void {
  const allowed = own ? ownFields : otherFields;
  if (!fields.length || fields.some(field => !allowed.has(field))) throw new UsersFailure('invalid_request');
}

export function validateProfilePatch(body: Record<string, unknown>, own: boolean): ProfileChanges {
  const fields = Object.keys(body);
  checkProfileFields(fields, own);
  const changes: ProfileChanges = new Map();
  for (const field of fields as ProfileField[]) {
    const raw = body[field];
    if (raw === null || raw === '') {
      if (required.has(field)) invalidUserField(field, 'required');
      changes.set(field, null);
      continue;
    }
    if (typeof raw !== 'string') invalidUserField(field, 'invalid_type');
    if (Buffer.byteLength(raw, 'utf8') > 4096) throw new UsersFailure('payload_too_large');
    if (field === 'login') {
      const code = validateLogin(raw);
      if (code) invalidUserField(field, code);
      changes.set(field, raw);
      continue;
    }
    const result = normalizeUserText(field, raw, lengths[field]);
    if ('code' in result) invalidUserField(field, result.code);
    if (!result.value && required.has(field)) invalidUserField(field, 'required');
    changes.set(field, result.value || null);
  }
  return changes;
}
