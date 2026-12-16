import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import type { FormEvent, KeyboardEvent, ReactNode } from 'react';
import { Button } from '../../ui/Button';
import { FormField } from '../../ui/FormField';
import { Notice } from '../../ui/Notice';
import type { RunProtected, WorkspaceSession } from '../auth/useAuthentication';
import { UserDialog } from '../workspace/user-profile-dialog';
import { createEntity, deleteEntity, getEntitiesPage, getEntity, updateEntity } from './entities-api';
import type { EntityDetail, EntityResult } from './entities-api';
import { changedEntityFields, normalizeEntityDescription, suggestEntityCode, validateEntityDraft } from './entities-model';
import type { EntityDraft, EntityField, FieldErrors } from './entities-model';
import { FieldsPanel } from './FieldsPanel';

export type EntityTarget = { kind: 'create' } | { kind: 'detail'; id: string };
type Screen = 'create' | 'loading' | 'read-error' | 'view' | 'edit' | 'delete' | 'discard';
type Mutation = 'create' | 'update' | 'delete';
type Message = { text: string; tone?: 'error' | 'info' };
type Tab = 'settings' | 'fields';

const empty = { name: '', code: '', description: '' };
const fieldLabels = { name: 'Название', code: 'Системный код', description: 'Описание' };
const fieldMessages: Record<string, string> = {
  required: 'Заполните поле.', invalid_type: 'Введите текст.', invalid_characters: 'Поле содержит недопустимые символы.',
  invalid_format: 'Используйте строчные латинские буквы и цифры, разделённые одиночным подчёркиванием. Начните с буквы.',
  too_long: 'Превышена допустимая длина.', immutable: 'Системный код изменить нельзя.',
  entity_name_conflict: 'Сущность с таким названием уже существует.',
  entity_code_conflict: 'Сущность с таким системным кодом уже существует.',
};
const messages: Record<string, string> = {
  entity_not_found: 'Сущность не найдена.',
  entity_has_records: 'Удаление невозможно: у сущности есть записи.',
  entity_has_dependencies: 'Удаление невозможно: у сущности есть зависимости.',
  csrf_invalid: 'Не удалось подтвердить безопасность запроса. Обновите страницу.',
  request_rejected: 'Запрос отклонён. Обновите страницу.',
  request_timeout: 'Истекло время приёма данных. Повторите попытку.',
  payload_too_large: 'Превышен допустимый размер запроса.',
};
const unknownText = 'Не удалось подтвердить результат.';
const readError = 'Не удалось получить данные сущности. Повторите попытку.';

type Props = {
  target: EntityTarget;
  workspace: WorkspaceSession;
  runProtected: RunProtected;
  close: () => void;
  changed: (message?: string) => void;
  accessLost: (denied: boolean) => void;
};

function draftFrom(entity: EntityDetail): EntityDraft {
  return { name: entity.name, code: entity.code, description: entity.description ?? '' };
}

function Verification({ detail }: { detail: EntityDetail }) {
  return <section className="entity-current">
    <h3>Текущее сохранённое состояние</h3>
    <dl><dt>Название</dt><dd>{detail.name}</dd>
      <dt>Описание</dt><dd className="entity-description">{detail.description ?? '—'}</dd></dl>
  </section>;
}

export function EntityPopup({ target, workspace, runProtected, close, changed, accessLost }: Props) {
  const [screen, setScreen] = useState<Screen>(target.kind === 'create' ? 'create' : 'loading');
  const [detail, setDetail] = useState<EntityDetail>();
  const [draft, setDraft] = useState<EntityDraft>(empty);
  const [fields, setFields] = useState<FieldErrors>({});
  const [message, setMessage] = useState<Message>();
  const [busy, setBusy] = useState(false);
  const [unknown, setUnknown] = useState<Mutation>();
  const [verified, setVerified] = useState<EntityDetail>();
  const [discard, setDiscard] = useState<{ from: 'create' | 'edit'; to: 'close' | 'view' | 'fields' }>();
  const [tab, setTab] = useState<Tab>('settings');
  const [fieldQuery, setFieldQuery] = useState('');
  const operation = useRef<AbortController>(null);
  const formId = useId();
  const fieldId = (field: EntityField) => formId + '-' + field;
  const creating = screen === 'create';
  const dirty = Object.keys(changedEntityFields(draft, detail ?? { ...empty, description: null })).length > 0;
  const draftTouched = draft.name !== '' || draft.code !== '' || draft.description !== '';
  const csrf = workspace.session.csrfToken;

  useLayoutEffect(() => () => {
    operation.current?.abort();
    operation.current = null;
  }, []);

  useLayoutEffect(() => {
    const field = (['name', 'code', 'description'] as const).find(name => fields[name]);
    if (field) document.getElementById(formId + '-' + field)?.focus();
  }, [fields, formId]);

  function execute<T>(exchange: (signal: AbortSignal) => Promise<EntityResult<T>>,
    publish: (result: EntityResult<T>) => void, onVerificationError?: () => void) {
    if (operation.current) return;
    const controller = new AbortController();
    operation.current = controller;
    setBusy(true);
    function finish() {
      if (operation.current !== controller || controller.signal.aborted) return false;
      operation.current = null;
      setBusy(false);
      return true;
    }
    void runProtected<EntityResult<T>>(workspace, controller.signal, async signal => {
      const result = await exchange(signal);
      return !result.ok && result.code === 'session_required' ? { sessionRequired: true } : { value: result };
    }, result => {
      if (!finish()) return;
      if (!result.ok && (result.code === 'permission_denied' || result.code === 'permission_unavailable')) {
        accessLost(result.code === 'permission_denied');
      } else {
        publish(result);
      }
    }, onVerificationError && (() => {
      if (finish()) onVerificationError();
    })).finally(finish);
  }

  function protectedAction(action: () => void) {
    execute(async () => ({ ok: true, value: true }), action);
  }

  function readDetail(id: string) {
    setScreen('loading');
    setMessage(undefined);
    execute(signal => getEntity(id, signal), result => {
      if (result.ok) {
        setDetail(result.value);
        setScreen('view');
      } else {
        setMessage({ text: messages[result.code] ?? readError, tone: 'error' });
        setScreen('read-error');
      }
    });
  }

  // The target stays fixed for the lifetime of this dialog.
  useEffect(() => {
    if (target.kind === 'detail') readDetail(target.id);
  }, [target]);

  function edit() {
    if (!detail) return;
    protectedAction(() => {
      setDraft(draftFrom(detail));
      setFields({});
      setMessage(undefined);
      setVerified(undefined);
      setScreen('edit');
    });
  }

  function selectTab(destination: Tab) {
    if (busy || operation.current || !detail || tab === destination) return;
    protectedAction(() => {
      if (screen === 'edit' && dirty) {
        setDiscard({ from: 'edit', to: 'fields' });
        setScreen('discard');
        return;
      }
      if (screen === 'edit') setScreen('view');
      setTab(destination);
    });
  }

  function navigateTabs(event: KeyboardEvent<HTMLButtonElement>, current: Tab) {
    if (busy || !['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
    event.preventDefault();
    const destination = event.key === 'Home' ? 'settings' : event.key === 'End' ? 'fields' :
      current === 'settings' ? 'fields' : 'settings';
    document.getElementById(formId + '-tab-' + destination)?.focus();
  }

  function change(field: EntityField, value: string) {
    setFields(previous => ({ ...previous, [field]: undefined,
      ...(creating && field === 'name' ? { code: undefined } : {}) }));
    setDraft(previous => ({ ...previous, [field]: value,
      ...(creating && field === 'name' ? { code: suggestEntityCode(value) } : {}) }));
  }

  function requestClose(destination: 'close' | 'view' = 'close') {
    if (operation.current) return;
    if ((screen === 'edit' && dirty) || (screen === 'create' && draftTouched)) {
      protectedAction(() => {
        setDiscard({ from: screen, to: destination });
        setScreen('discard');
      });
    } else if (destination === 'view' && detail) {
      protectedAction(() => {
        setUnknown(undefined);
        setVerified(undefined);
        setMessage(undefined);
        setScreen('view');
      });
    } else {
      if (unknown) changed();
      close();
    }
  }

  function showUnknown(mutation: Mutation) {
    setUnknown(mutation);
    setFields({});
    setMessage({ text: unknownText, tone: 'error' });
  }

  function mutationError(mutation: Mutation, result: Extract<EntityResult<unknown>, { ok: false }>) {
    if (result.code === 'entity_outcome_unknown') {
      showUnknown(mutation);
      return;
    }
    if (mutation === 'delete') setScreen('view');
    if (result.code === 'validation_failed' && result.fields) {
      setFields(result.fields);
    } else if (result.code === 'entity_code_conflict' || result.code === 'entity_name_conflict') {
      setFields({ [result.code === 'entity_code_conflict' ? 'code' : 'name']: result.code });
    } else {
      setMessage({ text: messages[result.code] ?? 'Не удалось выполнить операцию. Повторите попытку.', tone: 'error' });
    }
  }

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (operation.current || unknown || (!creating && (!detail || !dirty))) return;
    const invalid = validateEntityDraft(draft, creating);
    setFields(invalid);
    setMessage(undefined);
    if (Object.keys(invalid).length) return;
    const mutation = creating ? 'create' : 'update';
    const current = detail;
    execute(signal => current
      ? updateEntity(current.id, changedEntityFields(draft, current), csrf, signal)
      : createEntity({ ...draft, description: normalizeEntityDescription(draft.description) === null ? null : draft.description }, csrf, signal),
    result => {
      if (!result.ok) return mutationError(mutation, result);
      setDetail(result.value);
      setVerified(undefined);
      setTab('settings');
      setScreen('view');
      changed(creating ? 'Сущность создана.' : 'Изменения сохранены.');
    }, () => showUnknown(mutation));
  }

  function remove() {
    if (!detail || unknown) return;
    execute(signal => deleteEntity(detail.id, csrf, signal), result => {
      if (!result.ok) return mutationError('delete', result);
      changed('Сущность удалена.');
      close();
    }, () => showUnknown('delete'));
  }

  function verify() {
    const previous = detail;
    if (!unknown) return;
    execute<EntityDetail | null>(async signal => {
      if (previous) return getEntity(previous.id, signal);
      const matching = await getEntitiesPage(1, 25, signal, draft.code);
      if (!matching.ok) return matching;
      const match = matching.value.items[0];
      return match ? getEntity(match.id, signal) : { ok: true, value: null };
    }, result => {
      if (!result.ok) {
        if (result.code === 'entity_not_found' && unknown === 'delete') {
          changed('Сущность с этим идентификатором сейчас не найдена.');
          close();
        } else {
          setMessage({ text: result.code === 'entity_not_found' && unknown === 'update'
            ? 'Сущность с этим идентификатором сейчас не найдена. Черновик сохранён в форме.'
            : unknownText + ' ' + readError, tone: 'error' });
        }
        return;
      }
      setUnknown(undefined);
      const current = result.value;
      if (!current) {
        setMessage({ text: 'Сущность с этим кодом сейчас не найдена.' });
        changed();
        return;
      }
      setDetail(current);
      changed();
      if (unknown === 'update' && previous) {
        const intent = changedEntityFields(draft, previous);
        setDraft({ ...draftFrom(current),
          ...(Object.hasOwn(intent, 'name') ? { name: draft.name } : {}),
          ...(Object.hasOwn(intent, 'description') ? { description: draft.description } : {}),
        });
        setVerified(current);
        setMessage({ text: 'Состояние проверено. Черновик сохранён в форме.' });
      } else {
        setScreen('view');
        setMessage({ text: 'Показано текущее состояние сущности.' });
      }
    });
  }

  function cancelDiscard() {
    if (discard) protectedAction(() => setScreen(discard.from));
  }

  function discardDraft() {
    if (unknown) changed();
    if (discard?.to === 'view' || discard?.to === 'fields') {
      protectedAction(() => {
        setDraft(detail ? draftFrom(detail) : empty);
        setFields({});
        setMessage(undefined);
        setVerified(undefined);
        setUnknown(undefined);
        if (discard.to === 'fields') setTab('fields');
        setScreen('view');
      });
    } else close();
  }

  function notice() {
    return message && <Notice tone={message.tone}>{message.text}</Notice>;
  }

  const checkButton = unknown && <Button variant="primary" disabled={busy} onClick={verify}>Проверить состояние</Button>;
  let title = 'Карточка сущности';
  let actions: ReactNode;
  let content: ReactNode;
  if (creating || screen === 'edit') {
    title = creating ? 'Создать сущность' : 'Редактировать сущность';
    content = <>
      {notice()}
      {verified && <Verification detail={verified} />}
      <form className="entity-fields" id={formId} onSubmit={submit} noValidate aria-busy={busy}>
        {(['name', ...(creating ? ['code' as const] : []), 'description'] as const).map(field =>
          <FormField key={field} id={fieldId(field)} label={fieldLabels[field]} required={field !== 'description'}
            hint={field === 'code' ? 'После создания системный код изменить нельзя' : undefined}
            error={fields[field] && fieldMessages[fields[field]]}>
            {attributes => field === 'description'
              ? <textarea {...attributes} rows={4} value={draft[field]} readOnly={busy || Boolean(unknown)}
                  onChange={event => change(field, event.target.value)} />
              : <input {...attributes} value={draft[field]} required readOnly={busy || Boolean(unknown)}
                  data-dialog-initial-focus={field === 'name' ? true : undefined}
                  autoCapitalize={field === 'code' ? 'none' : undefined} spellCheck={field === 'code' ? false : undefined}
                  onChange={event => change(field, event.target.value)} />}
          </FormField>)}
      </form>
    </>;
    actions = <>
      <Button disabled={busy} onClick={() => requestClose(creating ? 'close' : 'view')}>Отмена</Button>
      {unknown ? checkButton : <Button form={formId} type="submit" variant="primary"
        disabled={busy || (!creating && !dirty)}>{creating ? 'Создать' : 'Сохранить'}</Button>}
    </>;
  } else if (screen === 'discard') {
    title = 'Отменить изменения?';
    content = <p>Введённые данные будут потеряны.</p>;
    actions = <>
      <Button data-dialog-initial-focus disabled={busy} onClick={cancelDiscard}>Продолжить редактирование</Button>
      <Button variant="primary" disabled={busy} onClick={discardDraft}>Отменить изменения</Button>
    </>;
  } else if (screen === 'delete' && detail) {
    title = 'Удалить сущность „' + detail.name + '“?';
    content = <>{notice()}<p>Операция необратима. Собственные системные поля будут удалены вместе с сущностью.</p></>;
    actions = <>
      <Button data-dialog-initial-focus disabled={busy} onClick={() => requestClose(unknown ? 'close' : 'view')}>Отмена</Button>
      {unknown ? checkButton : <Button variant="primary" data-entity-danger disabled={busy} onClick={remove}>Удалить сущность</Button>}
    </>;
  } else if (screen === 'view' && detail) {
    title = detail.name;
    content = <>
      {notice()}
      <dl className="entity-detail" data-dialog-initial-focus tabIndex={-1}>
        <dt>Системный код</dt><dd><code>{detail.code}</code></dd>
        <dt>Описание</dt><dd className="entity-description">{detail.description ?? '—'}</dd>
      </dl>
    </>;
    actions = <>
      <Button disabled={busy} onClick={() => protectedAction(() => { setMessage(undefined); setScreen('delete'); })}>Удалить</Button>
      <Button disabled={busy} variant="primary" onClick={edit}>Редактировать</Button>
    </>;
  } else {
    content = <div data-dialog-initial-focus tabIndex={-1}>
      {screen === 'loading' ? <Notice>Загрузка сущности…</Notice> : notice()}
    </div>;
    actions = screen === 'read-error' && target.kind === 'detail' && message?.text !== messages.entity_not_found
      ? <Button variant="primary" disabled={busy} onClick={() => readDetail(target.id)}>Повторить</Button>
      : <Button onClick={close}>Закрыть</Button>;
  }

  if (detail && (screen === 'view' || screen === 'edit')) {
    const showFields = tab === 'fields';
    if (showFields) {
      content = <FieldsPanel key={detail.id} entityId={detail.id} query={fieldQuery} setQuery={setFieldQuery}
        workspace={workspace} runProtected={runProtected} accessLost={accessLost} entityMissing={() => {
          changed('Сущность и поле с этими идентификаторами сейчас не найдены.');
          close();
        }} />;
      actions = <Button disabled={busy} onClick={() => requestClose()}>Закрыть</Button>;
    }
    content = <>
      <div className="entity-tabs" role="tablist" aria-label="Карточка сущности">
        {(['settings', 'fields'] as const).map(item =>
          <button key={item} type="button" role="tab" id={formId + '-tab-' + item}
            aria-selected={tab === item} aria-controls={formId + '-panel-' + item}
            tabIndex={tab === item ? 0 : -1} disabled={busy}
            data-dialog-initial-focus={showFields && item === 'fields' ? true : undefined}
            onClick={() => selectTab(item)} onKeyDown={event => navigateTabs(event, item)}>
            {item === 'settings' ? 'Настройки' : 'Поля'}
          </button>)}
      </div>
      {(['settings', 'fields'] as const).map(item =>
        <div key={item} role="tabpanel" id={formId + '-panel-' + item}
          aria-labelledby={formId + '-tab-' + item} hidden={tab !== item}
          tabIndex={tab === item && screen === 'view' ? 0 : undefined}>
          {tab === item ? content : null}
        </div>)}
    </>;
  }

  return <UserDialog key={screen} title={title} className="entity-dialog" small={screen === 'delete' || screen === 'discard'}
    busy={screen !== 'loading' && busy}
    close={screen === 'discard' ? cancelDiscard : screen === 'loading' ? close : () => requestClose()}
    actions={actions}>{content}</UserDialog>;
}
