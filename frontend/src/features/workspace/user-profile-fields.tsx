import { useState } from 'react';
import { loginError, passwordError } from '../../api/credentials';
import { FormField } from '../../ui/FormField';
import { PasswordToggle } from '../../ui/PasswordToggle';
import { PhoneField } from '../initial-setup/PhoneField';
import { callingCodes } from '../initial-setup/phone-codes';
import { phoneNumber } from '../initial-setup/setup-validation';
import type { Failure, UserFields } from './user-profile-api';

const main = ['lastName', 'firstName', 'middleName', 'position', 'login', 'email'] as const;
const contacts = ['phone', 'telegram', 'whatsapp', 'max'] as const;
const keys = [...main, ...contacts];
export type Field = typeof keys[number] | 'password';
export type Draft = Record<Field | 'region', string>;
export type FieldErrors = Partial<Record<Field | 'avatar', string>>;
export const passwordHint = '15–128 символов. Крайние пробелы входят в пароль.';
const labels: Record<Field, string> = {
  lastName: 'Фамилия', firstName: 'Имя', middleName: 'Отчество', login: 'Логин', email: 'E-mail',
  position: 'Должность', password: 'Пароль', phone: 'Телефон', telegram: 'Telegram', whatsapp: 'WhatsApp', max: 'MAX',
};
const required = new Set<Field>(['lastName', 'firstName', 'login', 'email', 'password']);
const selfFields = new Set<Field>(['lastName', 'firstName', 'middleName', ...contacts]);
const encoder = new TextEncoder();
const errorMessages: Record<string, string> = {
  required: 'Заполните поле.', invalid_type: 'Проверьте значение.', invalid_character: 'Есть недопустимые символы.',
  invalid_format: 'Проверьте формат.', invalid_length: 'Проверьте длину значения.',
};

export function makeDraft(profile?: UserFields): Draft {
  const values = Object.fromEntries(keys.map(key => [key, profile?.[key] ?? ''])) as Record<keyof UserFields, string>;
  const phone = values.phone;
  const [first, next] = Object.entries(callingCodes)
    .filter(([, code]) => phone.startsWith('+' + code) && phone.length > code.length + 1)
    .sort(([, a], [, b]) => b.length - a.length);
  // A shared calling code identifies the number's prefix, but not a single country.
  const country = first && first[1] !== next?.[1] ? first : undefined;
  if (country) values.phone = phone.slice(1 + country[1].length);
  return { ...values, region: country?.[0] ?? (phone ? '' : 'RU'), password: '' };
}

function valueOf(field: Field, draft: Draft) {
  const raw = draft[field];
  if (field === 'login') return raw;
  if (field === 'email') return raw.trim();
  if (field === 'password') return raw.normalize('NFC');
  if (field === 'phone') return phoneNumber(raw, draft.region) ?? raw;
  return raw.normalize('NFC').trim();
}

export function fieldError(field: Field, draft: Draft): string | undefined {
  const raw = draft[field];
  const value = valueOf(field, draft);
  const credentials = field === 'login' ? loginError(raw) : field === 'password' ? passwordError(raw) : undefined;
  if (credentials) return field === 'password' && credentials === 'invalid_length' ? passwordHint : errorMessages[credentials];
  if (/[\p{Cc}\p{Cs}]/u.test(raw)) return errorMessages.invalid_character;
  if (encoder.encode(raw).length > 4096) return errorMessages.invalid_length;
  if (!value) return required.has(field) ? errorMessages.required : undefined;
  if (field === 'phone' && phoneNumber(raw, draft.region) === null) return 'Введите телефон с кодом страны.';
  if (field === 'email' && !/^[^\s\p{White_Space}@]+@[^\s\p{White_Space}@]+$/u.test(value)) return 'Введите адрес E-mail.';
  if (['firstName', 'lastName', 'middleName', 'position'].includes(field) && [...value].length > 100) return errorMessages.invalid_length;
  if (['telegram', 'whatsapp', 'max'].includes(field) && [...value].length > 256) return errorMessages.invalid_length;
}

export function creation(draft: Draft) {
  const fields: Field[] = [...keys, 'password'];
  const values = Object.fromEntries(fields.map(field => [field, valueOf(field, draft) || null])) as UserFields & { password: string };
  return { values, errors: validate(fields, draft) };
}

export function profileChanges(draft: Draft, original: Draft, self: boolean) {
  const fields = keys.filter(field => (!self || selfFields.has(field)) &&
    (draft[field] !== original[field] || (field === 'phone' && draft.region !== original.region)) &&
    (valueOf(field, draft) !== valueOf(field, original) || Boolean(fieldError(field, draft))));
  const values = Object.fromEntries(fields.map(field => [field, valueOf(field, draft) || null])) as Partial<UserFields>;
  return { values, errors: validate(fields, draft) };
}

function validate(fields: readonly Field[], draft: Draft): FieldErrors {
  const errors: FieldErrors = {};
  for (const field of fields) {
    const message = fieldError(field, draft);
    if (message) errors[field] = message;
  }
  return errors;
}

export function errorsFrom(failure: Failure): FieldErrors {
  if (failure.code === 'login_conflict') return { login: 'Этот логин уже используется.' };
  if (failure.code === 'email_conflict') return { email: 'Этот E-mail уже используется.' };
  const errors: FieldErrors = {};
  for (const field of [...keys, 'password', 'avatar'] as const) {
    const code = failure.fields?.[field];
    if (code) errors[field] = Object.hasOwn(errorMessages, code) ? errorMessages[code] : 'Проверьте значение.';
  }
  if (Object.keys(failure.fields ?? {}).some(field => field.startsWith('avatarCrop') || field.startsWith('avatarImage'))) {
    errors.avatar = 'Выберите область кадрирования заново.';
  }
  return errors;
}

export function focusError(form: HTMLFormElement | null) {
  const invalid = form?.querySelector<HTMLElement>('[aria-invalid="true"], [data-form-error]');
  invalid?.focus();
}

export function PasswordInput({ id, label, value, error, onChange }: {
  id: string; label: string; value: string; error?: string; onChange: (value: string) => void;
}) {
  const [visible, setVisible] = useState(false);
  return <FormField id={id} label={label} error={error} hint={passwordHint}>
    {props => <div className="password-field">
      <input {...props} type={visible ? 'text' : 'password'} required autoComplete="new-password" value={value}
        spellCheck={false} autoCapitalize="none" placeholder="Введите пароль" onChange={event => onChange(event.target.value)} />
      <PasswordToggle field={id} visible={visible} onToggle={() => setVisible(!visible)} />
    </div>}
  </FormField>;
}

export function ProfileFields({ profile, draft, creating, self, errors, onChange }: {
  profile?: UserFields; draft?: Draft; creating?: boolean; self?: boolean; errors?: FieldErrors;
  onChange?: (key: keyof Draft, value: string) => void;
}) {
  function field(key: Field) {
    if (!draft || !onChange) return <div key={key} className="users-detail"><dt>{labels[key]}</dt>
      <dd>{key !== 'password' && profile?.[key] || '—'}</dd></div>;
    if (key === 'phone') return <PhoneField key={key} countryName number={draft.phone} region={draft.region} error={errors?.phone}
      onNumber={value => onChange('phone', value)} onRegion={region => {
        if (!draft.region) {
          const international = phoneNumber(draft.phone, region);
          if (international) onChange('phone', international.slice(1 + callingCodes[region].length));
        }
        onChange('region', region);
      }} />;
    if (key === 'password') return <PasswordInput key={key} id="users-password" label={labels.password} error={errors?.password}
      value={draft.password} onChange={value => onChange('password', value)} />;
    const readOnly = Boolean(self && !selfFields.has(key));
    return <FormField key={key} id={'users-' + key} label={labels[key]} required={required.has(key) && !readOnly} error={errors?.[key]}>
      {props => <input {...props} required={required.has(key) && !readOnly} readOnly={readOnly} value={draft[key]}
        inputMode={key === 'email' ? 'email' : undefined} onChange={event => onChange(key, event.target.value)} />}
    </FormField>;
  }
  return <div className="users-profile-groups">
    {([{ title: 'Основные данные', fields: creating ? [...main, 'password'] : main },
      { title: 'Контакты', fields: contacts }] satisfies { title: string; fields: readonly Field[] }[]).map(group =>
      <section key={group.title} className="users-profile-group">
        <h3>{group.title}</h3>
        {draft ? <div className="users-profile-inputs">{group.fields.map(field)}</div> : <dl>{group.fields.map(field)}</dl>}
      </section>)}
  </div>;
}
