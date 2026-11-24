import { useState } from 'react';
import { Button } from '../../ui/Button';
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
            {secret && <Button variant="quiet" aria-label={`${visible[field] ? 'Скрыть' : 'Показать'} ${field === 'password' ? 'пароль' : 'подтверждение пароля'}`}
              aria-controls={field} onClick={() => setVisible({ ...visible, [field]: !visible[field] })}>
              <svg aria-hidden="true" width="16" height="16" viewBox="0 0 16 16" fill="none"
                stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
                <path d="M1.3 8s2.5-4.3 6.7-4.3S14.7 8 14.7 8 12.2 12.3 8 12.3 1.3 8 1.3 8Z" />
                <circle cx="8" cy="8" r="1.8" />
                {visible[field] && <path d="m2.3 2.3 11.4 11.4" />}
              </svg>
            </Button>}
          </div>
        )}
      </FormField>
    );
  });
}
