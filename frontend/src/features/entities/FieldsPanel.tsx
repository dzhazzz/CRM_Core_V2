import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Button } from '../../ui/Button';
import { Notice } from '../../ui/Notice';
import type { RunProtected, WorkspaceSession } from '../auth/useAuthentication';
import { FieldPopup } from './FieldPopup';
import { fieldAccessLost, getFields } from './fields-api';
import type { FieldResult } from './fields-api';
import { fieldTypeLabels, filterFields } from './fields-model';
import type { CustomFieldSummary, FieldList, SystemFieldSummary } from './fields-model';

type Summary = CustomFieldSummary | SystemFieldSummary;
type Listing = { kind: 'loading' | 'error' } | { kind: 'ready'; value: FieldList };
type Props = {
  entityId: string; workspace: WorkspaceSession; runProtected: RunProtected;
  query: string; setQuery: (value: string) => void; entityMissing: () => void;
  accessLost: (denied: boolean) => void;
};

function FieldGroup({ title, items, empty, open }: {
  title: string; items: readonly Summary[]; empty: string; open: (id: string, trigger: HTMLButtonElement) => void;
}) {
  const heading = useId();
  return <section className="fields-group" aria-labelledby={heading}>
    <h3 id={heading}>{title}</h3>
    <div className="fields-table">
      <table aria-labelledby={heading}>
        <thead><tr>{['Название', 'Системный код', 'Тип поля', 'Обязательность'].map(label =>
          <th key={label} scope="col">{label}</th>)}</tr></thead>
        <tbody>{items.map(field => <tr key={field.id}>
          <td><button className="entity-row-action" type="button" aria-haspopup="dialog"
            onClick={event => open(field.id, event.currentTarget)}>{field.name}</button></td>
          <td><code>{field.code}</code></td>
          <td>{fieldTypeLabels[field.type]}</td>
          <td>{field.isRequired ? 'Да' : 'Нет'}</td>
        </tr>)}</tbody>
      </table>
      {!items.length && <p className="entities-empty">{empty}</p>}
    </div>
  </section>;
}

export function FieldsPanel({ entityId, workspace, runProtected, query, setQuery, entityMissing, accessLost }: Props) {
  const [list, setList] = useState<Listing>({ kind: 'loading' });
  const [filter, setFilter] = useState(query);
  const [reload, setReload] = useState(0);
  const [target, setTarget] = useState<{ id?: string }>();
  const [message, setMessage] = useState('');
  const read = useRef<AbortController>(null);
  const open = useRef<AbortController>(null);
  const search = useRef<AbortController>(null);
  const input = useRef<HTMLInputElement>(null);
  const opener = useRef<HTMLButtonElement>(null);
  const searchId = useId();
  const access = useRef(accessLost);

  useLayoutEffect(() => { access.current = accessLost; }, [accessLost]);
  useLayoutEffect(() => () => {
    read.current?.abort();
    open.current?.abort();
    search.current?.abort();
  }, []);

  useEffect(() => {
    const operation = new AbortController();
    read.current = operation;
    void runProtected<FieldResult<FieldList>>(workspace, operation.signal, async signal => {
      const result = await getFields(entityId, signal);
      return !result.ok && result.code === 'session_required' ? { sessionRequired: true } : { value: result };
    }, result => {
      if (read.current !== operation || operation.signal.aborted) return;
      if (result.ok) setList({ kind: 'ready', value: result.value });
      else if (fieldAccessLost(result)) access.current(result.code === 'permission_denied');
      else setList({ kind: 'error' });
    });
    return () => operation.abort();
  }, [entityId, reload, runProtected, workspace]);

  function searchFor(value: string) {
    setQuery(value);
    search.current?.abort();
    const operation = new AbortController();
    search.current = operation;
    void runProtected(workspace, operation.signal, async () => ({ localValue: value }), setFilter);
  }

  function show(trigger: HTMLButtonElement, id?: string) {
    if (list.kind !== 'ready') return;
    open.current?.abort();
    const operation = new AbortController();
    open.current = operation;
    void runProtected(workspace, operation.signal, async () => ({ value: undefined }), () => {
      opener.current = trigger;
      setMessage('');
      setTarget({ id });
    });
  }

  function retry() {
    read.current?.abort();
    open.current?.abort();
    setList({ kind: 'loading' });
    setReload(previous => previous + 1);
  }

  function close(refresh: boolean, notice?: string) {
    setTarget(undefined);
    if (notice) setMessage(notice);
    if (refresh) retry();
    queueMicrotask(() => {
      const button = opener.current;
      opener.current = null;
      if (!refresh && button?.isConnected) button.focus({ preventScroll: true });
      else input.current?.focus({ preventScroll: true });
    });
  }

  const value = list.kind === 'ready' ? list.value : undefined;
  const visible = useMemo(() => value && filterFields(value, filter), [value, filter]);
  return <>
    <div className="fields-toolbar">
      <div className="fields-search">
        <label htmlFor={searchId}>Поиск полей</label>
        <input id={searchId} ref={input} type="search" value={query} onChange={event => searchFor(event.target.value)} />
      </div>
      <Button variant="primary" aria-haspopup="dialog" disabled={!value || Boolean(target)}
        onClick={event => show(event.currentTarget)}>Создать поле</Button>
    </div>
    {message && <Notice>{message}</Notice>}
    <div aria-busy={list.kind === 'loading'}>
      {list.kind === 'loading' && <Notice>Загрузка полей…</Notice>}
      {list.kind === 'error' && <>
        <Notice tone="error">Не удалось загрузить список полей.</Notice>
        <Button onClick={() => { input.current?.focus(); retry(); }}>Повторить</Button>
      </>}
      {visible && value && <>
        <FieldGroup title="Системные поля" items={visible.systemFields} empty="Поля не найдены"
          open={(id, trigger) => show(trigger, id)} />
        <FieldGroup title="Пользовательские поля" items={visible.customFields}
          empty={value === visible ? 'Пользовательские поля ещё не созданы' : 'Поля не найдены'}
          open={(id, trigger) => show(trigger, id)} />
      </>}
    </div>
    {target && <FieldPopup key={target.id ?? 'create'} entityId={entityId} fieldId={target.id} workspace={workspace}
      runProtected={runProtected} close={close} entityMissing={entityMissing} accessLost={accessLost} />}
  </>;
}
