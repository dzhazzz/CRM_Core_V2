import { Button } from './Button';

export function PasswordToggle({ field, label = 'пароль', visible, onToggle }: {
  field: string; label?: string; visible: boolean; onToggle: () => void;
}) {
  return <Button variant="quiet" aria-label={`${visible ? 'Скрыть' : 'Показать'} ${label}`}
    aria-controls={field} onClick={onToggle}>
    <svg aria-hidden="true" width="16" height="16" viewBox="0 0 16 16" fill="none"
      stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
      <path d="M1.3 8s2.5-4.3 6.7-4.3S14.7 8 14.7 8 12.2 12.3 8 12.3 1.3 8 1.3 8Z" />
      <circle cx="8" cy="8" r="1.8" />
      {visible && <path d="m2.3 2.3 11.4 11.4" />}
    </svg>
  </Button>;
}
