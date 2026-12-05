import { loginError, passwordError } from '../../api/credentials';
import { callingCodes } from './phone-codes';
import type { CroppedAvatar } from './avatar-image';

export const accountFields = ['login', 'email', 'password'] as const;
export const profileFields = ['lastName', 'firstName', 'middleName', 'position'] as const;
export const contactFields = ['phone', 'telegram', 'whatsapp', 'max'] as const;
export const companyFields = ['companyName', 'language', 'baseCurrency', 'timeZone'] as const;
export const adminFields = [...accountFields, ...profileFields, ...contactFields, 'avatar'] as const;
export const requiredFields = [...accountFields, 'lastName', 'firstName', ...companyFields] as const;
export const optionalFields = ['middleName', 'position', ...contactFields] as const;
export const cropFields = ['avatarCropX', 'avatarCropY', 'avatarCropSize', 'avatarImageWidth', 'avatarImageHeight'] as const;
type RequiredField = typeof requiredFields[number];
type OptionalField = typeof optionalFields[number];
export type TextField = RequiredField | OptionalField;
export type FormField = TextField | 'avatar';
export type Values = Record<TextField, string> & { phoneRegion: string };
export type ValueField = keyof Values;
export type SetupInput = Record<RequiredField, string> & Partial<Record<OptionalField, string>> & { avatar?: CroppedAvatar };
export type Options = { languages: string[]; currencies: string[]; timeZones: string[] };

export const fieldCodes = ['required', 'invalid_type', 'invalid_character', 'invalid_format', 'invalid_length', 'unsupported_value'] as const;
export type FieldCode = typeof fieldCodes[number];
export type Errors = Partial<Record<FormField, FieldCode>>;

export function emptyValues(): Values {
  return {
    login: '', email: '', password: '', lastName: '', firstName: '', middleName: '', position: '',
    phone: '', phoneRegion: 'RU', telegram: '', whatsapp: '', max: '',
    companyName: '', language: '', baseCurrency: '', timeZone: '',
  };
}

export function phoneNumber(raw: string, region: string): string | null {
  if (!raw.trim()) return '';
  if (!/^[+0-9 ()-]+$/.test(raw)) return null;
  const compact = raw.replace(/[ ()-]/g, '');
  const code = callingCodes[region];
  if (!code && region !== '') return null;
  const prefix = code ? `+${code}` : '';
  const international = compact.startsWith('+') ? compact : prefix + compact;
  return international.startsWith(prefix) && international.length > prefix.length &&
    /^\+[1-9][0-9]{1,14}$/.test(international) ? international : null;
}

function allowedValues(field: 'language' | 'baseCurrency' | 'timeZone', options: Options) {
  switch (field) {
    case 'language': return options.languages;
    case 'baseCurrency': return options.currencies;
    case 'timeZone': return options.timeZones;
  }
}

function normalized(field: TextField, values: Values): string {
  const raw = values[field];
  switch (field) {
    case 'phone': return phoneNumber(raw, values.phoneRegion) ?? raw;
    case 'email': return raw.trim();
    case 'password': return raw.normalize('NFC');
    case 'login':
    case 'language':
    case 'baseCurrency':
    case 'timeZone': return raw;
    default: return raw.normalize('NFC').trim();
  }
}

function validateField(field: TextField, values: Values, options: Options): FieldCode | undefined {
  const raw = values[field];
  if (field === 'login') return loginError(raw);
  if (field === 'password') return passwordError(raw);
  if (/[\p{Cc}\p{Cs}]/u.test(raw)) return 'invalid_character';
  if (field === 'phone' && phoneNumber(raw, values.phoneRegion) === null) return 'invalid_format';
  const value = normalized(field, values);
  if (!value) return requiredFields.some(required => required === field) ? 'required' : undefined;
  if (new TextEncoder().encode(value).length > 4096) return 'invalid_length';
  switch (field) {
    case 'email': return /^[^\s@]+@[^\s@]+$/u.test(value) ? undefined : 'invalid_format';
    case 'lastName':
    case 'firstName':
    case 'middleName':
    case 'position':
    case 'companyName': return [...value].length > (field === 'companyName' ? 200 : 100) ? 'invalid_length' : undefined;
    case 'language':
    case 'baseCurrency':
    case 'timeZone': return allowedValues(field, options).includes(value) ? undefined : 'unsupported_value';
  }
}

export function validate(values: Values, options: Options, fields: readonly FormField[] = [...adminFields, ...companyFields]): Errors {
  const errors: Errors = {};
  for (const field of fields) {
    if (field === 'avatar') continue;
    const error = validateField(field, values, options);
    if (error) errors[field] = error;
  }
  return errors;
}

export function toInput(values: Values, avatar?: CroppedAvatar): SetupInput {
  const input: SetupInput = {
    login: values.login,
    email: normalized('email', values),
    password: normalized('password', values),
    firstName: normalized('firstName', values),
    lastName: normalized('lastName', values),
    companyName: normalized('companyName', values),
    language: values.language,
    baseCurrency: values.baseCurrency,
    timeZone: values.timeZone,
  };
  for (const field of optionalFields) {
    const value = normalized(field, values);
    if (value) input[field] = value;
  }
  if (avatar) input.avatar = avatar;
  return input;
}

export function groupZones(zones: string[]) {
  const groups = new Map<string, string[]>();
  for (const zone of zones) {
    const boundary = zone.indexOf('/');
    const region = boundary < 0 ? 'Другие' : zone.slice(0, boundary);
    if (!groups.has(region)) groups.set(region, []);
    groups.get(region)!.push(zone);
  }
  return groups;
}
