import { useEffect, useRef, useState } from 'react';
import type { FormEvent, ReactNode } from 'react';
import { loginError, passwordError } from '../../api/credentials';
import { Button } from '../../ui/Button';
import { FormField } from '../../ui/FormField';
import { Notice } from '../../ui/Notice';
import { PasswordToggle } from '../../ui/PasswordToggle';
import type { Credentials } from './auth-api';
import type { LoginFeedback } from './useAuthentication';

const icons = {
  lock: <><rect x="5" y="10" width="14" height="11" rx="2" /><path d="M8 10V7a4 4 0 1 1 8 0v3m-4 5v2" /></>,
  user: <><circle cx="12" cy="7.5" r="4" /><path d="M4 22v-2a5 5 0 0 1 5-5h6a5 5 0 0 1 5 5v2" /></>,
  clock: <><circle cx="12" cy="12" r="9" /><path d="M12 7v5h5" /></>,
  error: <><circle cx="12" cy="12" r="9" /><path d="M12 7v6m0 3v.1" /></>,
  warning: <><path d="M10.3 4.6a2 2 0 0 1 3.4 0l7.5 13A2 2 0 0 1 19.5 21h-15a2 2 0 0 1-1.7-3.4z" /><path d="M12 9v4m0 3v.1" /></>,
};

function Icon({ name, size = 16 }: { name: keyof typeof icons; size?: number }) {
  return <svg aria-hidden="true" width={size} height={size} viewBox="0 0 24 24" fill="none"
    stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round">{icons[name]}</svg>;
}

function Panel({ children }: { children: ReactNode }) {
  return <main className="auth-main" aria-labelledby="auth-heading"><section className="auth-panel">{children}</section></main>;
}

function Heading({ icon, title, children }: { icon: 'lock' | 'clock'; title: string; children: ReactNode }) {
  return <div className="auth-heading">
    <span className="auth-heading-icon"><Icon name={icon} size={28} /></span>
    <h1 id="auth-heading" tabIndex={-1}>{title}</h1>
    <p>{children}</p>
  </div>;
}

export function AuthWait({ outcome }: { outcome?: 'login' | 'logout' }) {
  const text = outcome === 'login' ? 'Не удалось подтвердить результат входа.'
    : outcome === 'logout' ? 'Не удалось подтвердить результат выхода.' : 'Пожалуйста, подождите…';
  return <Panel><div role="status">
    <Heading icon="lock" title={outcome ? 'Проверяем состояние сессии' : 'Проверяем состояние системы'}>{text}</Heading>
    <div className="auth-standalone-spinner"><span className="auth-spinner" aria-hidden="true" /></div>
  </div></Panel>;
}

export function AuthUnavailable({ onRetry }: { onRetry: () => void }) {
  const retry = useRef<HTMLDivElement>(null);
  useEffect(() => { retry.current?.querySelector('button')?.focus(); }, []);
  return <Panel>
    <Heading icon="clock" title="CRM временно недоступна">
      Не удалось проверить состояние системы. Повторите попытку позже.
    </Heading>
    <div ref={retry} className="auth-single-action"><Button onClick={onRetry}>Повторить проверку</Button></div>
  </Panel>;
}

export function AuthCoordinationBlocked({ issue, onRetry }: { issue: 'pending' | 'unavailable'; onRetry: () => void }) {
  if (issue === 'pending') return <Panel>
    <Heading icon="lock" title="Состояние сессии не подтверждено">
      Полностью завершите работу браузера, включая его фоновые процессы. Затем запустите браузер и очистите
      данные сайта CRM до нового входа. Локальные настройки представлений таблиц будут удалены.
    </Heading>
  </Panel>;

  return <Panel>
    <Heading icon="clock" title="Координация сессии недоступна">
      Проверьте, что CRM открыта по HTTPS в поддерживаемом браузере и что хранение данных сайта разрешено.
    </Heading>
    <div className="auth-single-action"><Button onClick={onRetry}>Повторить проверку</Button></div>
  </Panel>;
}

const messages = {
  invalid_credentials: 'Неверный логин или пароль.',
  invalid_request: 'Не удалось обработать запрос. Проверьте введённые данные и повторите попытку.',
  request_rejected: 'Не удалось выполнить запрос. Обновите страницу и повторите попытку.',
  session_required: 'Войдите в систему повторно.',
  login_unconfirmed: 'Не удалось подтвердить вход. Войдите повторно.',
  logout_unconfirmed: 'Не удалось подтвердить выход. Действующей сессии нет.',
};

function retrySeconds(retryAt: number | undefined) {
  return retryAt === undefined ? 0 : Math.max(0, Math.ceil((retryAt - Date.now()) / 1000));
}

function LoginNotice({ feedback, seconds }: { feedback: LoginFeedback; seconds: number }) {
  const { code, retryAt } = feedback;
  if (code === 'rate_limited' || code === 'auth_busy') {
    if (retryAt !== undefined && seconds === 0) return null;
    const time = [Math.floor(seconds / 60), seconds % 60].map(value => String(value).padStart(2, '0')).join(':');
    return <Notice tone="warning" icon={<Icon name="warning" />}>
      <strong>{code === 'rate_limited' ? 'Слишком много попыток входа.' : 'Система занята.'}</strong>{' '}
      {retryAt === undefined ? 'Повторите попытку позже.' : <span aria-live="off">Повторите попытку через {time}.</span>}
    </Notice>;
  }
  const info = code === 'session_required' || code === 'login_unconfirmed' || code === 'logout_unconfirmed';
  const text = code === 'invalid_credentials' || info ? messages[code]
    : code === 'request_rejected' || code === 'csrf_invalid' ? messages.request_rejected : messages.invalid_request;
  return <Notice tone={info ? 'info' : 'error'} icon={<Icon name="error" />}>{text}</Notice>;
}

export function LoginForm({ pending, feedback, signIn }: {
  pending: boolean; feedback?: LoginFeedback; signIn: (credentials: Credentials) => Promise<void>;
}) {
  const [login, setLogin] = useState('');
  const [password, setPassword] = useState('');
  const [visible, setVisible] = useState(false);
  const [errors, setErrors] = useState<{ login?: string; password?: string }>({});
  const [now, setNow] = useState(Date.now);
  const loginInput = useRef<HTMLInputElement>(null);
  const passwordInput = useRef<HTMLInputElement>(null);
  const deadline = feedback?.retryAt;
  const seconds = deadline === undefined ? 0 : Math.max(0, Math.ceil((deadline - now) / 1000));

  useEffect(() => {
    if (feedback?.code === 'invalid_credentials') passwordInput.current?.focus();
  }, [feedback]);

  useEffect(() => {
    if (deadline === undefined) return;
    setNow(Date.now());
    if (!retrySeconds(deadline)) return;
    const timer = window.setInterval(() => {
      setNow(Date.now());
      if (!retrySeconds(deadline)) clearInterval(timer);
    }, 250);
    return () => clearInterval(timer);
  }, [deadline]);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (pending || retrySeconds(deadline)) return;
    const invalidLogin = loginError(login);
    const invalidPassword = passwordError(password);
    if (invalidLogin || invalidPassword) {
      setErrors({
        login: invalidLogin && (invalidLogin === 'required' ? 'Введите логин.' : 'Проверьте формат логина.'),
        password: invalidPassword && (invalidPassword === 'required' ? 'Введите пароль.' : 'Проверьте формат пароля.'),
      });
      (invalidLogin ? loginInput : passwordInput).current?.focus();
      return;
    }
    setErrors({});
    setVisible(false);
    try {
      await signIn({ login, password });
    } finally {
      setPassword('');
    }
  }

  return <Panel>
    <Heading icon="lock" title="Вход в CRM">Введите логин и пароль для входа в систему.</Heading>
    <form className="auth-form" onSubmit={event => void submit(event)} noValidate aria-busy={pending}>
      {feedback && <LoginNotice feedback={feedback} seconds={seconds} />}
      <fieldset disabled={pending} aria-label="Учётные данные">
        <FormField id="auth-login" label="Логин" error={errors.login}>{attributes =>
          <div className="auth-input">
            <Icon name="user" />
            <input {...attributes} ref={loginInput} required autoComplete="username" autoCapitalize="none"
              spellCheck={false} value={login} onChange={event => {
                setLogin(event.currentTarget.value);
                setErrors(previous => ({ ...previous, login: undefined }));
              }} />
          </div>}
        </FormField>
        <FormField id="auth-password" label="Пароль" error={errors.password}>{attributes =>
          <div className="auth-input auth-input--password">
            <Icon name="lock" />
            <input {...attributes} ref={passwordInput} required type={visible ? 'text' : 'password'}
              autoComplete="current-password" autoCapitalize="none" spellCheck={false} value={password}
              onChange={event => {
                setPassword(event.currentTarget.value);
                setErrors(previous => ({ ...previous, password: undefined }));
              }} />
            <PasswordToggle field="auth-password" visible={visible} onToggle={() => setVisible(value => !value)} />
          </div>}
        </FormField>
        <Button type="submit" variant="primary" disabled={pending || seconds > 0} data-pending={pending}>
          {pending && <span className="auth-spinner" aria-hidden="true" />}
          {pending ? 'Выполняется вход…' : 'Войти'}
        </Button>
      </fieldset>
    </form>
  </Panel>;
}
