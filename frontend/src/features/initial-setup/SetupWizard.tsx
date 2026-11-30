import { useCallback, useEffect, useReducer, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import { Button } from '../../ui/Button';
import { Notice } from '../../ui/Notice';
import { AdminStep } from './AdminStep';
import { CompanyStep } from './CompanyStep';
import { SetupHeading, SetupLayout } from './SetupLayout';
import { SetupResult } from './SetupResult';
import { complete, getOptions, getStatus } from './setup-api';
import { initialState, reducer } from './setup-state';
import { adminFields, toInput, validate } from './setup-validation';
import type { ValueField } from './setup-validation';
import { errorMessages } from './messages.ru';

function deviceZone() {
  return new Intl.DateTimeFormat().resolvedOptions().timeZone ?? '';
}

export function SetupWizard({ onContinue }: { onContinue: () => void }) {
  const [state, dispatch] = useReducer(reducer, undefined, initialState);
  const [preparingAvatar, setPreparingAvatar] = useState(false);
  const request = useRef<AbortController | null>(null);
  const submitting = useRef(false);

  const nextRequest = useCallback(() => {
    request.current?.abort();
    const controller = new AbortController();
    request.current = controller;
    return controller;
  }, []);

  const load = useCallback(async (statusChecked = false) => {
    const controller = nextRequest();
    submitting.current = false;
    dispatch({ type: 'reset' });
    if (!statusChecked) {
      const status = await getStatus(controller.signal);
      if (request.current !== controller) return;
      if (!status.ok) {
        dispatch({ type: 'offline', message: status.code });
        return;
      }
      if (status.value.completed) {
        onContinue();
        return;
      }
    }
    dispatch({ type: 'phase', phase: 'options' });
    const options = await getOptions(controller.signal);
    if (request.current !== controller) return;
    if (options.ok) dispatch({ type: 'ready', options: options.value, deviceZone: deviceZone() });
    else if (options.code === 'setup_completed') onContinue();
    else dispatch({ type: 'offline', message: options.code });
  }, [nextRequest, onContinue]);

  useEffect(() => {
    void load(true);
    return () => {
      const active = request.current;
      request.current = null;
      active?.abort();
      submitting.current = false;
    };
  }, [load]);

  useEffect(() => {
    const target = state.focus?.target;
    if (target) document.getElementById(target === 'heading' ? 'setup-heading' : target === 'notice' ? 'setup-error' : target)?.focus();
  }, [state.focus]);

  useEffect(() => {
    const retryAt = state.retryAt;
    if (retryAt === undefined) return;
    let timer: ReturnType<typeof setTimeout>;
    function wait(deadline: number) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) dispatch({ type: 'retry-ready', retryAt: deadline });
      else timer = setTimeout(() => wait(deadline), Math.min(remaining, 2 ** 31 - 1));
    }
    wait(retryAt);
    return () => clearTimeout(timer);
  }, [state.retryAt]);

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
    if (submitting.current || preparingAvatar || (state.step === 'company' && state.retryAt !== undefined) ||
        !state.options || (state.phase !== 'editing' && state.phase !== 'error')) return;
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
    const result = await complete(toInput(state.values, state.avatar), controller.signal);
    if (request.current !== controller) return;
    if (result.ok || result.code === 'setup_completed') {
      dispatch({ type: 'finish', phase: result.ok ? 'success' : 'completed' });
    } else if (result.code === 'setup_outcome_unknown' || result.code === 'unverified_response') {
      dispatch({ type: 'uncertain' });
      await reconcile(controller);
    } else {
      submitting.current = false;
      dispatch({ type: 'error', errors: result.fields ?? {}, message: result.code, retryAt: result.retryAt });
    }
  }

  function renderContent() {
    const change = (field: ValueField, value: string) => dispatch({ type: 'change', field, value });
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
          <p className="description">Предыдущая попытка может ещё выполняться. Пароль очищен.</p>
          {state.phase === 'unconfirmed' && <div className="actions"><Button onClick={recheck}>Проверить статус</Button></div>}
          {state.phase === 'resume' && <div className="actions"><Button onClick={() => {
            submitting.current = false;
            dispatch({ type: 'resume' });
          }}>Вернуться к форме</Button></div>}
        </>;
      case 'success':
      case 'completed':
        return <SetupResult success={state.phase === 'success'} onContinue={onContinue} />;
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
            {admin ? <AdminStep values={state.values} errors={state.errors} change={change} avatar={state.avatar}
              changeAvatar={avatar => dispatch({ type: 'avatar', avatar })} prepareAvatar={setPreparingAvatar} />
              : state.options && <CompanyStep values={state.values} errors={state.errors} change={change} options={state.options} />}
            <div className="actions">
              {!admin && <Button onClick={() => dispatch({ type: 'step', step: 'admin' })}>Назад</Button>}
              <Button variant="primary" type="submit" disabled={admin ? preparingAvatar : state.retryAt !== undefined}>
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
