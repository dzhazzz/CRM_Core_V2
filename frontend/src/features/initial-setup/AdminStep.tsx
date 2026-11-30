import { useState } from 'react';
import { PasswordToggle } from '../../ui/PasswordToggle';
import { FormField } from '../../ui/FormField';
import { AvatarField } from './AvatarField';
import { PhoneField } from './PhoneField';
import { fieldMessage, hints, labels } from './messages.ru';
import { accountFields, contactFields, profileFields, requiredFields } from './setup-validation';
import type { CroppedAvatar } from './avatar-image';
import type { Errors, TextField, ValueField, Values } from './setup-validation';

export type StepProps = { values: Values; errors: Errors; change: (field: ValueField, value: string) => void };
type Props = StepProps & {
  avatar?: CroppedAvatar;
  changeAvatar: (avatar?: CroppedAvatar) => void;
  prepareAvatar: (busy: boolean) => void;
};

const autocomplete: Partial<Record<TextField, string>> = {
  login: 'username', email: 'email', password: 'new-password', lastName: 'family-name',
  firstName: 'given-name', middleName: 'additional-name', position: 'organization-title',
};

export function AdminStep({ values, errors, change, avatar, changeAvatar, prepareAvatar }: Props) {
  const [passwordVisible, setPasswordVisible] = useState(false);
  const groups = [
    { id: 'credentials', name: 'Учётные данные', fields: accountFields },
    { id: 'profile', name: 'Основная информация', fields: profileFields },
    { id: 'contacts', name: 'Контакты', fields: contactFields },
  ] as const;

  function renderField(field: TextField) {
    const error = errors[field];
    const message = error && fieldMessage(field, error);
    if (field === 'phone') {
      return <PhoneField key={field} number={values.phone} region={values.phoneRegion} error={message}
        onNumber={value => change('phone', value)} onRegion={value => change('phoneRegion', value)} />;
    }
    const secret = field === 'password';
    const required = requiredFields.some(name => name === field);
    const noCorrections = field === 'login' || field === 'email';
    return <FormField key={field} id={field} label={labels[field]} required={required} hint={hints[field]} error={message}>
      {attributes => secret ? <div className="password-field">
          <input {...attributes} required value={values.password} type={passwordVisible ? 'text' : 'password'}
            autoComplete="new-password" autoCapitalize="none" spellCheck={false}
            onChange={event => change(field, event.currentTarget.value)} />
          <PasswordToggle field="password" visible={passwordVisible} label="пароль"
            onToggle={() => setPasswordVisible(visible => !visible)} />
        </div> : <input {...attributes} required={required} value={values[field]} type="text"
          inputMode={field === 'email' ? 'email' : undefined} autoComplete={autocomplete[field] ?? 'off'}
          autoCapitalize={noCorrections ? 'none' : undefined} spellCheck={noCorrections ? false : undefined}
          onChange={event => change(field, event.currentTarget.value)} />}
    </FormField>;
  }

  return <>
    {groups.map(group => <section key={group.id} className="setup-form-group" aria-labelledby={`setup-group-${group.id}`}>
      <h2 id={`setup-group-${group.id}`}>{group.name}</h2>
      {group.fields.map(renderField)}
    </section>)}
    <AvatarField value={avatar} error={errors.avatar && fieldMessage('avatar', errors.avatar)}
      onChange={changeAvatar} onLoading={prepareAvatar} />
  </>;
}
