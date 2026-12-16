import { useId, useLayoutEffect, useRef, useState } from 'react';
import type { ClipboardEvent, FormEvent, ReactNode } from 'react';
import { Button } from '../../ui/Button';
import { FormField } from '../../ui/FormField';
import { Notice } from '../../ui/Notice';
import type { RunProtected, WorkspaceSession } from '../auth/useAuthentication';
import { UserDialog } from '../workspace/user-profile-dialog';
import { suggestEntityCode } from './entities-model';
import { createField, deleteField, fieldAccessLost, getField, getFields, updateField } from './fields-api';
import type { FieldFailure, FieldResult } from './fields-api';
import { changedFieldSettings, emptyFieldDraft, fieldDraftFrom, fieldTypeLabels, lineBreak,
  normalizeFieldDefault, validateFieldDraft } from './fields-model';
import type { FieldDetail, FieldDraft, FieldErrors, FieldParameter } from './fields-model';

type Screen = 'create' | 'loading' | 'read-error' | 'view' | 'edit' | 'delete';
type Mutation = 'create' | 'update' | 'delete';
type Message = { text: string; tone?: 'error' };
type Props = {
  entityId: string; fieldId?: string; workspace: WorkspaceSession; runProtected: RunProtected;
  close: (refresh: boolean, notice?: string) => void; entityMissing: () => void;
  accessLost: (denied: boolean) => void;
};
const labels = {
  name: 'Название', code: 'Системный код', type: 'Тип поля', isRequired: 'Обязательное поле',
  defaultValue: 'Значение по умолчанию', isMultiline: 'Многострочный режим',
};
const unknownText = 'Не удалось подтвердить результат.';
const removedText = 'Поле было удалено';
const messages: Record<string, string> = {
  entity_not_found: 'Сущность не найдена.',
  field_not_found: removedText,
  field_list_limit_exceeded: 'Изменение превысит допустимый размер списка полей.',
  system_field_delete_forbidden: 'Системное поле нельзя удалить.',
  field_multiline_conflict: 'Сохранённые значения содержат переносы строк.',
  csrf_invalid: 'Не удалось подтвердить безопасность запроса. Обновите страницу.',
  request_rejected: 'Запрос отклонён. Обновите страницу.',
  request_timeout: 'Истекло время приёма данных. Повторите попытку.',
  payload_too_large: 'Превышен допустимый размер запроса.',
};
const parameterErrors: Record<string, string> = {
  required: 'Заполните поле.', invalid_type: 'Проверьте значение.', invalid_characters: 'Поле содержит недопустимые символы.',
  invalid_format: 'Начните со строчной латинской буквы. Используйте строчные латинские буквы, цифры и одиночные подчёркивания.',
  too_long: 'Превышена допустимая длина.', immutable: 'Параметр нельзя изменить.', reserved: 'Код зарезервирован для системного поля.',
  line_break: 'Удалите переносы строк или включите многострочный режим.',
  field_code_conflict: 'Поле с таким системным кодом уже существует.',
  field_name_conflict: 'Поле с таким названием уже существует.',
};

function Values({ detail }: { detail: FieldDetail }) {
  return <dl className="entity-detail" data-dialog-initial-focus tabIndex={-1}>
    <dt>{labels.name}</dt><dd>{detail.name}</dd>
    <dt>{labels.code}</dt><dd><code>{detail.code}</code></dd>
    <dt>{labels.type}</dt><dd>{fieldTypeLabels[detail.type]}</dd>
    <dt>Обязательность</dt><dd>{detail.isRequired ? 'Да' : 'Нет'}</dd>
    {!detail.isSystem && <>
      <dt>{labels.defaultValue}</dt><dd className="entity-description">{detail.defaultValue ?? '—'}</dd>
      <dt>{labels.isMultiline}</dt><dd>{detail.isMultiline ? 'Да' : 'Нет'}</dd>
    </>}
  </dl>;
}

export function FieldPopup({ entityId, fieldId, workspace, runProtected, close, entityMissing, accessLost }: Props) {
  const [screen, setScreen] = useState<Screen>(fieldId ? 'loading' : 'create');
  const [detail, setDetail] = useState<FieldDetail>();
  const [draft, setDraft] = useState<FieldDraft>(emptyFieldDraft);
  const [errors, setErrors] = useState<FieldErrors>({});
  const [message, setMessage] = useState<Message>();
  const [busy, setBusy] = useState<'reading' | 'saving' | 'deleting' | 'checking'>();
  const [unknown, setUnknown] = useState<Mutation>();
  const [checked, setChecked] = useState<FieldDetail>();
  const [missing, setMissing] = useState(false);
  const [discard, setDiscard] = useState(false);
  const refresh = useRef(false);
  const operation = useRef<AbortController>(null);
  const defaultArea = useRef<HTMLTextAreaElement>(null);
  const pasteCaret = useRef<number>(undefined);
  const formId = useId();
  const inputId = (parameter: FieldParameter) => formId + '-' + parameter;
  const creating = screen === 'create';
  const draftTouched = (Object.keys(emptyFieldDraft) as (keyof FieldDraft)[])
    .some(key => draft[key] !== emptyFieldDraft[key]);
  const patch = detail ? changedFieldSettings(draft, detail) : {};
  const dirty = Object.keys(patch).length > 0;
  const breaks = !draft.isMultiline && lineBreak.test(draft.defaultValue);
  const frozen = Boolean(busy || unknown || missing || (creating && checked));
  const csrf = workspace.session.csrfToken;

  function execute<T>(phase: NonNullable<typeof busy>,
    exchange: (signal: AbortSignal) => Promise<FieldResult<T>>, publish: (result: FieldResult<T>) => void,
    verificationFailed?: () => void) {
    if (operation.current) return;
    const controller = new AbortController();
    operation.current = controller;
    setBusy(phase);
    function finish() {
      if (operation.current !== controller || controller.signal.aborted) return false;
      operation.current = null;
      setBusy(undefined);
      return true;
    }
    void runProtected<FieldResult<T>>(workspace, controller.signal, async signal => {
      const result = await exchange(signal);
      return !result.ok && result.code === 'session_required' ? { sessionRequired: true } : { value: result };
    }, result => {
      if (!finish()) return;
      if (!result.ok && fieldAccessLost(result)) accessLost(result.code === 'permission_denied');
      else publish(result);
    }, verificationFailed && (() => { if (finish()) verificationFailed(); })).finally(finish);
  }

  function protectedAction(action: () => void) {
    execute('checking', async () => ({ ok: true, value: true }), action);
  }

  function readCard(id: string) {
    setScreen('loading');
    execute('reading', signal => getField(entityId, id, signal), result => {
      if (result.ok) {
        setDetail(result.value);
        setScreen('view');
      } else {
        if (result.code === 'field_not_found' || result.code === 'entity_not_found') {
          setMissing(true);
          refresh.current = true;
        }
        setMessage({ text: messages[result.code] ?? 'Не удалось загрузить карточку поля.', tone: 'error' });
        setScreen('read-error');
      }
    });
  }

  // The key changes when the parent or selected field changes.
  useLayoutEffect(() => {
    if (fieldId) readCard(fieldId);
    return () => {
      operation.current?.abort();
      operation.current = null;
    };
  }, [entityId, fieldId]);

  useLayoutEffect(() => {
    const invalid = (Object.keys(labels) as FieldParameter[]).find(parameter => errors[parameter]);
    if (invalid) document.getElementById(formId + '-' + invalid)?.focus();
  }, [errors, formId]);

  useLayoutEffect(() => {
    const caret = pasteCaret.current;
    if (caret === undefined || !defaultArea.current) return;
    pasteCaret.current = undefined;
    defaultArea.current.focus();
    defaultArea.current.setSelectionRange(caret, caret);
  }, [draft.defaultValue]);

  function update<K extends keyof FieldDraft>(key: K, value: FieldDraft[K]) {
    if (frozen) return;
    setDraft(current => ({ ...current, [key]: value,
      ...(creating && key === 'name' ? { code: suggestEntityCode(String(value)) } : {}) }));
    setErrors(current => ({ ...current, [key]: undefined,
      ...(key === 'isMultiline' ? { defaultValue: undefined } : {}),
      ...(creating && key === 'name' ? { code: undefined } : {}) }));
  }

  function pasteDefault(event: ClipboardEvent<HTMLInputElement>) {
    if (frozen) return;
    const text = event.clipboardData.getData('text/plain');
    if (!lineBreak.test(text)) return;
    event.preventDefault();
    const { selectionStart, selectionEnd } = event.currentTarget;
    const first = selectionStart ?? draft.defaultValue.length;
    // Textareas normalize CR/CRLF to LF for editing. Keep the line breaks visible.
    const lines = text.replace(/\r\n?/g, '\n');
    pasteCaret.current = first + lines.length;
    update('defaultValue', draft.defaultValue.slice(0, first) + lines +
      draft.defaultValue.slice(selectionEnd ?? first));
  }

  function closeCard() {
    if (busy === 'reading') {
      operation.current?.abort();
      operation.current = null;
      close(refresh.current);
    } else if (!operation.current) {
      if ((screen === 'edit' && dirty) || (creating && draftTouched)) {
        protectedAction(() => setDiscard(true));
      } else close(refresh.current || Boolean(unknown));
    }
  }

  function showUnknown(mutation: Mutation) {
    setUnknown(mutation);
    setErrors({});
    setMessage({ text: unknownText, tone: 'error' });
    refresh.current = true;
  }

  function mutationError(mutation: Mutation, error: FieldFailure) {
    if (error.code === 'field_outcome_unknown') return showUnknown(mutation);
    if (mutation === 'delete') setScreen('view');
    if (error.code === 'field_not_found' || error.code === 'entity_not_found') {
      setMissing(true);
      refresh.current = true;
    }
    if (error.code === 'field_name_conflict' || error.code === 'field_code_conflict') {
      setErrors({ [error.code === 'field_name_conflict' ? 'name' : 'code']: error.code });
    } else if (error.code === 'validation_failed' && error.fields && Object.keys(error.fields).length) {
      setErrors(error.fields);
    } else {
      setMessage({ text: messages[error.code] ?? 'Не удалось выполнить операцию. Повторите попытку.', tone: 'error' });
    }
  }

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (frozen || operation.current || (!creating && (!detail || !dirty))) return;
    const problems = validateFieldDraft(draft, creating, detail?.isSystem === true);
    setErrors(problems);
    setMessage(undefined);
    if (Object.keys(problems).length) return;
    const current = detail;
    const normalized = normalizeFieldDefault(draft.defaultValue, draft.isMultiline);
    const mutation = creating ? 'create' : 'update';
    execute('saving', signal => creating
      ? createField(entityId, { ...draft, type: 'string', defaultValue: 'value' in normalized ? normalized.value : null }, csrf, signal)
      : updateField(entityId, current!.id, patch, csrf, signal), result => {
      if (!result.ok) return mutationError(mutation, result);
      refresh.current = true;
      setDetail(result.value);
      setChecked(undefined);
      setScreen('view');
      setMessage({ text: creating ? 'Поле создано' : 'Изменения сохранены' });
    }, () => showUnknown(mutation));
  }

  function remove() {
    if (!detail || detail.isSystem || unknown || missing) return;
    execute('deleting', signal => deleteField(entityId, detail.id, csrf, signal), result => {
      if (!result.ok) return mutationError('delete', result);
      close(true, 'Поле удалено');
    }, () => showUnknown('delete'));
  }

  function verify() {
    if (!unknown) return;
    execute<FieldDetail | null>('checking', async signal => {
      if (unknown !== 'create' && detail) return getField(entityId, detail.id, signal);
      const list = await getFields(entityId, signal);
      if (!list.ok) return list;
      const match = list.value.customFields.find(item => item.code === draft.code);
      return match ? getField(entityId, match.id, signal) : { ok: true, value: null };
    }, result => {
      if (!result.ok) {
        if (result.code === 'entity_not_found' && unknown === 'delete') {
          entityMissing();
        } else if (result.code === 'field_not_found' && unknown === 'delete') {
          close(true, 'Поле с этим идентификатором сейчас не найдено.');
        } else if ((result.code === 'field_not_found' || result.code === 'entity_not_found') && unknown === 'update') {
          setMissing(true);
          setUnknown(undefined);
          setMessage({ text: messages[result.code], tone: 'error' });
        } else {
          setMessage({ text: unknownText + ' Не удалось проверить состояние поля.', tone: 'error' });
        }
        return;
      }
      setUnknown(undefined);
      const current = result.value;
      if (!current) {
        setMessage({ text: 'Поле с этим системным кодом сейчас не найдено.' });
        return;
      }
      if (unknown === 'create') {
        setChecked(current);
        setMessage({ text: 'Найдено поле с этим системным кодом. Показано его текущее состояние.' });
      } else if (unknown === 'update') {
        const fresh = fieldDraftFrom(current);
        setDraft({ ...fresh,
          ...(Object.hasOwn(patch, 'name') ? { name: draft.name } : {}),
          ...(Object.hasOwn(patch, 'isRequired') ? { isRequired: draft.isRequired } : {}),
          ...(Object.hasOwn(patch, 'defaultValue') ? { defaultValue: draft.defaultValue } : {}),
          ...(Object.hasOwn(patch, 'isMultiline') ? { isMultiline: draft.isMultiline } : {}),
        });
        setDetail(current);
        setChecked(current);
        setMessage({ text: 'Состояние проверено. Черновик сохранён в форме.' });
      } else {
        setDetail(current);
        setScreen('view');
        setMessage({ text: 'Поле сейчас существует. Показано его текущее состояние.' });
      }
    });
  }

  function beginEdit() {
    if (!detail) return;
    protectedAction(() => {
      setDraft(fieldDraftFrom(detail));
      setErrors({});
      setMessage(undefined);
      setScreen('edit');
    });
  }

  function cancelEdit() {
    if (!detail) return;
    protectedAction(() => {
      setDraft(fieldDraftFrom(detail));
      setErrors({});
      setUnknown(undefined);
      setChecked(undefined);
      setMessage(undefined);
      setScreen('view');
    });
  }

  const hints = message && <Notice tone={message.tone}>{message.text}</Notice>;
  const progress = busy && busy !== 'reading' && <Notice>{{
    saving: 'Сохранение…', deleting: 'Удаление…', checking: 'Проверка…',
  }[busy]}</Notice>;
  const verifyButton = <Button variant="primary" disabled={Boolean(busy)} onClick={verify}>Проверить состояние</Button>;
  const errorFor = (name: FieldParameter) => {
    const code = name === 'defaultValue' && breaks ? 'line_break' : errors[name];
    return code && parameterErrors[code];
  };
  let title = 'Карточка поля';
  let content: ReactNode;
  let actions: ReactNode;
  if (discard) {
    title = 'Закрыть без сохранения?';
    content = <p>Введённые данные будут потеряны.</p>;
    actions = <>
      <Button data-dialog-initial-focus onClick={() => setDiscard(false)}>Продолжить редактирование</Button>
      <Button variant="primary" onClick={() => close(refresh.current || Boolean(unknown))}>Закрыть без сохранения</Button>
    </>;
  } else if (creating || screen === 'edit') {
    title = creating ? 'Создать поле' : 'Редактировать поле';
    content = <>
      {hints}{progress}
      {checked && <section className="entity-current">
        <h3>Текущее сохранённое состояние</h3><Values detail={checked} />
      </section>}
      <form className="entity-fields" id={formId} onSubmit={submit} noValidate aria-busy={Boolean(busy)}>
        <FormField id={inputId('name')} label={labels.name} error={errorFor('name')}>
          {attributes => <input {...attributes} required data-dialog-initial-focus value={draft.name} readOnly={frozen}
            onChange={event => update('name', event.target.value)} />}
        </FormField>
        {creating ? <>
          <FormField id={inputId('code')} label={labels.code} error={errorFor('code')}>
            {attributes => <input {...attributes} required autoCapitalize="none" spellCheck={false} value={draft.code}
              readOnly={frozen} onChange={event => update('code', event.target.value)} />}
          </FormField>
          <FormField id={inputId('type')} label={labels.type} error={errorFor('type')}>
            {attributes => <select {...attributes} defaultValue="string" disabled={frozen}>
              <option value="string">Строка</option>
            </select>}
          </FormField>
        </> : detail && <dl className="entity-detail">
          <dt>{labels.code}</dt><dd><code>{detail.code}</code></dd>
          <dt>{labels.type}</dt><dd>{fieldTypeLabels[detail.type]}</dd>
          {detail.isSystem && <><dt>Обязательность</dt><dd>Да</dd></>}
        </dl>}
        {detail?.isSystem !== true && <>
          {checkbox('isRequired')}
          <FormField id={inputId('defaultValue')} label={labels.defaultValue} required={false} error={errorFor('defaultValue')}>
            {attributes => draft.isMultiline || breaks
              ? <textarea {...attributes} ref={defaultArea} rows={4} value={draft.defaultValue} readOnly={frozen}
                  onChange={event => update('defaultValue', event.target.value)} />
              : <input {...attributes} value={draft.defaultValue} readOnly={frozen}
                  onPaste={pasteDefault} onChange={event => update('defaultValue', event.target.value)} />}
          </FormField>
          {checkbox('isMultiline')}
        </>}
      </form>
    </>;
    actions = <>
      <Button disabled={Boolean(busy)} onClick={creating || missing || unknown ? closeCard : cancelEdit}>Отмена</Button>
      {unknown ? verifyButton : creating && checked ? <Button variant="primary" disabled={Boolean(busy)}
        onClick={() => protectedAction(() => { setDetail(checked); setChecked(undefined); setScreen('view'); })}>
        Открыть найденное поле</Button>
        : <Button variant="primary" form={formId} type="submit"
            disabled={frozen || breaks || (creating ? !draftTouched : !dirty)}>Сохранить</Button>}
    </>;
  } else if (screen === 'delete' && detail) {
    title = 'Удалить поле „' + detail.name + '“?';
    content = <>{hints}{progress}<p>Удаление необратимо. Значения этого поля будут потеряны, включая записи в корзине.</p></>;
    actions = <>
      <Button data-dialog-initial-focus disabled={Boolean(busy)} onClick={() => {
        if (unknown) closeCard();
        else protectedAction(() => setScreen('view'));
      }}>Отмена</Button>
      {unknown ? verifyButton : <Button variant="primary" data-entity-danger disabled={Boolean(busy)}
        onClick={remove}>Удалить поле</Button>}
    </>;
  } else if (screen === 'view' && detail) {
    title = detail.name;
    content = <>{hints}{progress}<Values detail={detail} /></>;
    actions = <>
      {!detail.isSystem && <Button disabled={Boolean(busy) || missing} onClick={() => protectedAction(() => {
        setMessage(undefined);
        setScreen('delete');
      })}>Удалить</Button>}
      <Button variant="primary" disabled={Boolean(busy) || missing} onClick={beginEdit}>Редактировать</Button>
    </>;
  } else {
    content = <div data-dialog-initial-focus tabIndex={-1}>
      {screen === 'loading' ? <Notice>Загрузка поля…</Notice> : hints}
    </div>;
    actions = screen === 'read-error' && fieldId && !missing
      ? <Button variant="primary" onClick={() => readCard(fieldId)}>Повторить</Button>
      : <Button onClick={closeCard}>Закрыть</Button>;
  }

  function checkbox(parameter: 'isRequired' | 'isMultiline') {
    const error = errorFor(parameter);
    const id = inputId(parameter);
    return <div>
      <label className="field-checkbox" htmlFor={id}>
        <input id={id} type="checkbox" checked={draft[parameter]} disabled={frozen}
          aria-invalid={Boolean(error) || undefined} aria-describedby={error ? id + '-error' : undefined}
          onChange={event => update(parameter, event.target.checked)} />
        {labels[parameter]}
      </label>
      {error && <p className="field-error" id={id + '-error'}>{error}</p>}
    </div>;
  }

  return <UserDialog key={discard ? 'discard' : screen} title={title} className="entity-dialog field-dialog"
    small={discard || screen === 'delete'} busy={Boolean(busy && busy !== 'reading')}
    close={discard ? () => setDiscard(false) : closeCard} actions={actions}>{content}</UserDialog>;
}
