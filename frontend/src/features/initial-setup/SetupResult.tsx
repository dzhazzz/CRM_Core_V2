import { Notice } from '../../ui/Notice';

export function SetupResult({ success }: { success: boolean }) {
  return (
    <>
      <h1 id="setup-heading" tabIndex={-1}>{success ? 'Настройка завершена' : 'CRM уже настроена'}</h1>
      <Notice>{success ? 'Первый администратор и компания созданы.' : 'Первоначальная настройка уже выполнена.'}</Notice>
      <p className="description">Вход в систему пока недоступен.</p>
    </>
  );
}
