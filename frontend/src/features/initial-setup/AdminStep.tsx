import { useState } from 'react';
import { PasswordToggle } from '../../ui/PasswordToggle';
import { FormField } from '../../ui/FormField';
import { fieldMessage, hints, labels } from './messages.ru';
import { adminFields } from './setup-validation';
import type { Errors, FormField as Field, Values } from './setup-validation';

export type StepProps = { values: Values; errors: Errors; change: (field: Field, value: string) => void };

export function AdminStep({ values, errors, change }: StepProps) {
  const [visible, setVisible] = useState({ password: false, confirmPassword: false });
  return adminFields.map((field) => {
    const error = errors[field];
    const secret = field === 'password' || field === 'confirmPassword';
    return (
      <FormField key={field} id={field} label={labels[field]} hint={hints[field]} error={error && fieldMessage(field, error)}>
        {(attributes) => (
          <div className={secret ? 'password-field' : undefined}>
            <input {...attributes} required value={values[field]}
              type={secret && !visible[field] ? 'password' : 'text'}
              autoComplete={secret ? 'new-password' : field === 'login' ? 'username' : 'nickname'}
              autoCapitalize={field === 'login' || secret ? 'none' : undefined}
              spellCheck={field === 'login' || secret ? false : undefined}
              onChange={(event) => change(field, event.currentTarget.value)} />
            {secret && <PasswordToggle field={field} visible={visible[field]}
              label={field === 'password' ? 'пароль' : 'подтверждение пароля'}
              onToggle={() => setVisible({ ...visible, [field]: !visible[field] })} />}
          </div>
        )}
      </FormField>
    );
  });
}
