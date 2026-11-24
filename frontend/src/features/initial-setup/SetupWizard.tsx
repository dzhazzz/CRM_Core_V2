import { useCallback, useEffect, useReducer, useRef } from 'react';
import type { FormEvent } from 'react';
import { flushSync } from 'react-dom';
import { Button } from '../../ui/Button';
import { Notice } from '../../ui/Notice';
import { AdminStep } from './AdminStep';
import { CompanyStep } from './CompanyStep';
import { SetupHeading, SetupLayout } from './SetupLayout';
import { SetupResult } from './SetupResult';
import { complete, getOptions, getStatus } from './setup-api';
import { initialState, reducer } from './setup-state';
import { adminFields, toInput, validate } from './setup-validation';
import type { FormField } from './setup-validation';
import { errorMessages } from './messages.ru';

function deviceZone() {
  return new Intl.DateTimeFormat().resolvedOptions().timeZone ?? '';
}

export function SetupWizard() {
  const [state, dispatch] = useReducer(reducer, undefined, initialState);
  const request = useRef<AbortController | null>(null);
  const submitting = useRef(false);

  const nextRequest = useCallback(() => {
    request.current?.abort();
    const controller = new AbortController();
    request.current = controller;
    return controller;
  }, []);

  const load = useCallback(async () => {
    const controller = nextRequest();
    submitting.current = false;
    dispatch({ type: 'reset' });
    const status = await getStatus(controller.signal);
    if (request.current !== controller) return;
    if (!status.ok) {
      dispatch({ type: 'offline', message: status.code });
    } else if (status.value.completed) {
      dispatch({ type: 'finish', phase: 'completed' });
    } else {
      dispatch({ type: 'phase', phase: 'options' });
      const options = await getOptions(controller.signal);
      if (request.current !== controller) return;
      if (options.ok) dispatch({ type: 'ready', options: options.value, deviceZone: deviceZone() });
      else if (options.code === 'setup_completed') dispatch({ type: 'finish', phase: 'completed' });
      else dispatch({ type: 'offline', message: options.code });
    }
  }, [nextRequest]);

  useEffect(() => {
    const cancel = () => {
      const active = request.current;
      request.current = null;
      active?.abort();
      submitting.current = false;
    };
    const leaving = () => {
      cancel();
      // Clear the live DOM before the browser can cache the document.
      flushSync(() => dispatch({ type: 'reset' }));
    };
    const restored = (event: PageTransitionEvent) => {
      if (event.persisted) void load();
    };
    window.addEventListener('pagehide', leaving);
    window.addEventListener('pageshow', restored);
    void load();
    return () => {
      cancel();
      window.removeEventListener('pagehide', leaving);
      window.removeEventListener('pageshow', restored);
    };
  }, [load]);

  useEffect(() => {
    const target = state.focus?.target;
    if (target) document.getElementById(target === 'heading' ? 'setup-heading' : target === 'notice' ? 'setup-error' : target)?.focus();
  }, [state.focus]);

  async function reconcile(controller: AbortController) {
    const result = await getStatus(controller.signal, true);
    if (request.current !== controller) return;
    if (result.ok && result.value.completed) dispatch({ type: 'finish', phase: 'completed' });
    else dispatch({ type: 'reconciled', canResume: result.ok });
  }

  function recheck() {
    if (state.phase !== 'unconfirmed') return;
    dispatch({ type: 'phase', phase: 'reconciling' });
    void reconcile(nextRequest());
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (submitting.current || !state.options || (state.phase !== 'editing' && state.phase !== 'error')) return;
    submitting.current = true;
    dispatch({ type: 'phase', phase: 'validating' });
    const errors = validate(state.values, state.options, state.step === 'admin' ? adminFields : undefined);
    if (Object.keys(errors).length) {
      submitting.current = false;
      dispatch({ type: 'error', errors });
      return;
    }
    if (state.step === 'admin') {
      submitting.current = false;
      dispatch({ type: 'step', step: 'company' });
      return;
    }
    dispatch({ type: 'phase', phase: 'posting' });
    const controller = nextRequest();
    const result = await complete(toInput(state.values), controller.signal);
    if (request.current !== controller) return;
    if (result.ok || result.code === 'setup_completed') {
      dispatch({ type: 'finish', phase: result.ok ? 'success' : 'completed' });
    } else if (result.code === 'setup_outcome_unknown' || result.code === 'unverified_response') {
      dispatch({ type: 'uncertain' });
      await reconcile(controller);
    } else {
      submitting.current = false;
      dispatch({ type: 'error', errors: result.fields ?? {}, message: result.code });
    }
  }

  function renderContent() {
    const change = (field: FormField, value: string) => dispatch({ type: 'change', field, value });
    switch (state.phase) {
      case 'status':
      case 'options':
        return <>
          <h1 id="setup-heading" tabIndex={-1}>Первоначальная настройка</h1>
          <Notice>{state.phase === 'status' ? 'Проверяем состояние установки…' : 'Загружаем справочники…'}</Notice>
        </>;
      case 'offline':
        return <>
          <h1 id="setup-heading" tabIndex={-1}>Настройка недоступна</h1>
          <Notice tone="error">{errorMessages[state.message ?? 'unverified_response']}</Notice>
          <div className="actions"><Button onClick={() => void load()}>Проверить снова</Button></div>
        </>;
      case 'reconciling':
      case 'unconfirmed':
      case 'resume':
        return <>
          <h1 id="setup-heading" tabIndex={-1}>Проверка результата настройки</h1>
          <Notice tone={state.phase === 'unconfirmed' ? 'error' : 'info'}>
            {state.phase === 'reconciling' ? 'Проверяем состояние установки…' : state.phase === 'unconfirmed'
              ? 'Получить состояние установки пока не удалось.' : 'Настройка пока не отмечена как завершённая.'}
          </Notice>
          <p className="description">Предыдущая попытка может ещё выполняться. Пароли очищены.</p>
          {state.phase === 'unconfirmed' && <div className="actions"><Button onClick={recheck}>Проверить статус</Button></div>}
          {state.phase === 'resume' && <div className="actions"><Button onClick={() => {
            submitting.current = false;
            dispatch({ type: 'resume' });
          }}>Вернуться к форме</Button></div>}
        </>;
      case 'success':
      case 'completed':
        return <SetupResult success={state.phase === 'success'} />;
    }

    const admin = state.step === 'admin';
    const posting = state.phase === 'posting';
    return (
      <>
        <SetupHeading icon={admin ? 'admin' : 'company'} title={admin ? 'Администратор' : 'Компания'}>
          {admin ? 'Создайте учётную запись первого администратора системы.' : 'Укажите основные параметры компании.'}
        </SetupHeading>
        {state.message && <Notice tone="error" id="setup-error">{errorMessages[state.message]}</Notice>}
        {posting && <Notice>Сохраняем настройки…</Notice>}
        <form onSubmit={(event) => void submit(event)} noValidate aria-busy={posting}>
          <fieldset disabled={posting} aria-labelledby="setup-heading">
            {admin ? <AdminStep values={state.values} errors={state.errors} change={change} />
              : state.options && <CompanyStep values={state.values} errors={state.errors} change={change} options={state.options} />}
            <div className="actions">
              {!admin && <Button onClick={() => dispatch({ type: 'step', step: 'admin' })}>Назад</Button>}
              <Button variant="primary" type="submit">
                {admin ? 'Далее' : 'Завершить настройку'}
                {admin && (
                  <svg aria-hidden="true" width="20" height="20" viewBox="0 0 20 20"
                    fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round">
                    <path d="M3 10h14m-6-6 6 6-6 6" />
                  </svg>
                )}
              </Button>
            </div>
          </fieldset>
        </form>
      </>
    );
  }

  const showSteps = state.phase !== 'success' && state.phase !== 'completed';
  return <SetupLayout step={state.step} showSteps={showSteps}>{renderContent()}</SetupLayout>;
}
