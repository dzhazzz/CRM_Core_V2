import { Notice } from '../../ui/Notice';
import { SetupHeading } from './SetupLayout';

export function SetupResult({ success }: { success: boolean }) {
  return (
    <div className={success ? 'setup-result setup-result--success' : 'setup-result'}>
      <SetupHeading icon={success ? 'success' : 'locked'} title={success ? 'Настройка завершена' : 'CRM уже настроена'} />
      <Notice>{success ? 'Первый администратор и компания созданы.' : 'Первоначальная настройка уже выполнена.'}</Notice>
      <p className="description">Вход в систему пока недоступен.</p>
    </div>
  );
}
