import { Notice } from '../../ui/Notice';
import { Button } from '../../ui/Button';
import { SetupHeading } from './SetupLayout';

export function SetupResult({ success, onContinue }: { success: boolean; onContinue: () => void }) {
  return (
    <div className={success ? 'setup-result setup-result--success' : 'setup-result'}>
      <SetupHeading icon={success ? 'success' : 'locked'} title={success ? 'Настройка завершена' : 'CRM уже настроена'} />
      <Notice>{success ? 'Первый администратор и компания созданы.' : 'Первоначальная настройка уже выполнена.'}</Notice>
      <p className="description">Войдите в CRM, чтобы начать работу.</p>
      <div className="actions"><Button variant="primary" onClick={onContinue}>Перейти ко входу</Button></div>
    </div>
  );
}
