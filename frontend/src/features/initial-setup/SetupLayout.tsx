import type { ReactNode } from 'react';

const steps = [
  { id: 'admin', label: 'Администратор', description: 'Создание первой учётной записи' },
  { id: 'company', label: 'Компания', description: 'Основные параметры компании' },
] as const;

type Props = {
  step: typeof steps[number]['id'];
  showSteps: boolean;
  children: ReactNode;
};

export function SetupLayout({ step, showSteps, children }: Props) {
  const currentIndex = steps.findIndex(({ id }) => id === step);
  return (
    <div className="setup-workspace">
      <aside className="setup-context" aria-labelledby="setup-context-title">
        <p className="setup-context-title" id="setup-context-title">Первоначальная настройка CRM</p>
        {showSteps && (
          <p className="setup-context-description">Выполните базовую настройку системы, чтобы начать работу.</p>
        )}
        {showSteps && (
          <ol className="setup-steps" role="list" aria-label="Шаги настройки">
            {steps.map(({ id, label, description }, index) => {
              const status = index === currentIndex ? 'current' : index < currentIndex ? 'done' : 'upcoming';
              return (
                <li key={id} className="setup-step" data-status={status} aria-current={status === 'current' ? 'step' : undefined}>
                  <span className="setup-step-number" aria-hidden="true">{index + 1}</span>
                  <div className="setup-step-details">
                    <span className="setup-step-name">{label}</span>
                    <span className="setup-step-description">{description}</span>
                    {status !== 'current' && <span className="setup-step-state">{status === 'done' ? 'Завершён' : 'Предстоит'}</span>}
                  </div>
                </li>
              );
            })}
          </ol>
        )}
      </aside>
      <main className="setup-work-area" aria-labelledby="setup-heading">
        <div className="setup-panel">{children}</div>
      </main>
    </div>
  );
}

const headingIcons = {
  admin: <><circle cx="12" cy="7.5" r="4" /><path d="M4 22v-2a5 5 0 0 1 5-5h6a5 5 0 0 1 5 5v2" /></>,
  company: <><rect x="3" y="7" width="18" height="14" rx="2" /><path d="M8 7V5a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2M3 13h18m-11 0v2h4v-2" /></>,
  success: <><circle cx="12" cy="12" r="9" /><path d="m8 12 3 3 5-6" /></>,
  locked: <><rect x="5" y="10" width="14" height="11" rx="2" /><path d="M8 10V7a4 4 0 1 1 8 0v3m-4 5v2" /></>,
};

export function SetupHeading({ icon, title, children }: {
  icon: keyof typeof headingIcons;
  title: string;
  children?: ReactNode;
}) {
  return (
    <div className="setup-heading">
      <span className="setup-heading-icon">
        <svg viewBox="0 0 24 24" width="36" height="36" aria-hidden="true"
          fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round">
          {headingIcons[icon]}
        </svg>
      </span>
      <div>
        <h1 id="setup-heading" tabIndex={-1}>{title}</h1>
        {children && <p className="description">{children}</p>}
      </div>
    </div>
  );
}
