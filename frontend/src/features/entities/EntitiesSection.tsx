import { useEffect, useId, useRef, useState } from 'react';
import type { RefObject } from 'react';
import { Button } from '../../ui/Button';
import { Notice } from '../../ui/Notice';
import type { RunProtected, WorkspaceSession } from '../auth/useAuthentication';
import { getEntitiesPage } from './entities-api';
import type { EntitiesPage, EntityResult } from './entities-api';
import { EntityPopup } from './EntityPopup';
import type { EntityTarget } from './EntityPopup';
import { pageSizes } from './entities-model';
import type { PageSize } from './entities-model';
import './entities.css';

export type EntityAccess = 'checking' | 'available' | 'denied' | 'unavailable';
type Listing =
  | { kind: 'available'; page: EntitiesPage }
  | { kind: 'checking' | 'denied' | 'unavailable' };
type Reading = { page: number; pageSize: PageSize };

export function entityAccess(result: EntityResult<unknown>): Exclude<EntityAccess, 'checking'> {
  if (result.ok) return 'available';
  return result.code === 'permission_denied' ? 'denied' : 'unavailable';
}

type Props = {
  heading: RefObject<HTMLHeadingElement | null>;
  workspace: WorkspaceSession;
  runProtected: RunProtected;
  access: EntityAccess;
  takeInitial: () => EntityResult<EntitiesPage> | undefined;
  onAccess: (kind: EntityAccess) => void;
  feedback?: string;
};

export function EntitiesSection({ heading, workspace, runProtected, access, takeInitial, onAccess, feedback }: Props) {
  const [list, setList] = useState<Listing>({ kind: 'checking' });
  const [reading, setReading] = useState<Reading>({ page: 1, pageSize: 25 });
  const [popup, setPopup] = useState<EntityTarget>();
  const [message, setMessage] = useState('');
  const readControl = useRef<AbortController>(null);
  const openControl = useRef<AbortController>(null);
  const opener = useRef<HTMLElement>(null);
  const pageSizeId = useId();
  const ready = access !== 'checking';

  useEffect(() => {
    heading.current?.focus({ preventScroll: true });
    return () => openControl.current?.abort();
  }, [heading]);

  useEffect(() => {
    if (!ready) return;
    const controller = new AbortController();
    readControl.current = controller;
    void runProtected<EntityResult<EntitiesPage>>(workspace, controller.signal, async signal => {
      const result = takeInitial() ?? await getEntitiesPage(reading.page, reading.pageSize, signal);
      return !result.ok && result.code === 'session_required' ? { sessionRequired: true } : { value: result };
    }, result => {
      onAccess(entityAccess(result));
      if (result.ok) setList({ kind: 'available', page: result.value });
      else {
        setList({ kind: result.code === 'permission_denied' ? 'denied' : 'unavailable' });
        // A list outage must not discard an independently verified card or its draft.
        if (result.code !== 'entities_unavailable') setPopup(undefined);
      }
    });
    return () => controller.abort();
  }, [workspace, runProtected, ready, takeInitial, onAccess, reading]);

  function load(page: number, pageSize: PageSize) {
    readControl.current?.abort();
    openControl.current?.abort();
    setList({ kind: 'checking' });
    setReading({ page, pageSize });
  }

  function show(target: EntityTarget, trigger: HTMLElement) {
    if (list.kind !== 'available' || readControl.current?.signal.aborted) return;
    openControl.current?.abort();
    const controller = new AbortController();
    openControl.current = controller;
    void runProtected(workspace, controller.signal, async () => ({ value: undefined }), () => {
      opener.current = trigger;
      setMessage('');
      setPopup(target);
    });
  }

  function close() {
    openControl.current?.abort();
    setPopup(undefined);
    queueMicrotask(() => {
      const source = opener.current;
      if (source?.isConnected) source.focus({ preventScroll: true });
      if (document.activeElement !== source) heading.current?.focus({ preventScroll: true });
      opener.current = null;
    });
  }

  function accessLost(denied: boolean) {
    readControl.current?.abort();
    openControl.current?.abort();
    const kind = denied ? 'denied' : 'unavailable';
    onAccess(kind);
    setList({ kind });
    setMessage('');
    setPopup(undefined);
    queueMicrotask(() => heading.current?.focus({ preventScroll: true }));
  }

  const page = list.kind === 'available' ? list.page : undefined;
  const last = page ? Math.max(1, Math.ceil(page.total / page.pageSize)) : 1;
  const start = page && page.total > 0 ? (page.page - 1) * page.pageSize + 1 : 0;
  return <>
    <div className="workspace-panel-heading">
      <h1 id="workspace-heading" tabIndex={-1} ref={heading}>Конструктор сущностей</h1>
      {(page || (access === 'available' && list.kind === 'checking')) && <Button variant="primary" aria-haspopup="dialog" disabled={!page}
        onClick={event => show({ kind: 'create' }, event.currentTarget)}>Создать сущность</Button>}
    </div>
    {feedback && <Notice>{feedback}</Notice>}
    {message && <Notice>{message}</Notice>}
    <div className="entities-list" aria-busy={list.kind === 'checking'}>
      {list.kind === 'checking' && <Notice>Загрузка сущностей…</Notice>}
      {list.kind === 'denied' && <Notice tone="error">Нет доступа к конструктору сущностей.</Notice>}
      {list.kind === 'unavailable' && <>
        <Notice tone="error">Не удалось загрузить список сущностей.</Notice>
        <Button onClick={() => { heading.current?.focus(); load(reading.page, reading.pageSize); }}>Повторить</Button>
      </>}
      {page && <>
        <table aria-label="Сущности">
          <thead><tr><th scope="col">Название</th><th scope="col">Системный код</th></tr></thead>
          <tbody>{page.items.map(entity => <tr key={entity.id}>
            <td><button className="entity-row-action" type="button" aria-haspopup="dialog"
              onClick={event => show({ kind: 'detail', id: entity.id }, event.currentTarget)}>{entity.name}</button></td>
            <td><code>{entity.code}</code></td>
          </tr>)}</tbody>
        </table>
        {page.total === 0 && <p className="entities-empty">Сущностей пока нет</p>}
      </>}
    </div>
    {list.kind !== 'denied' && <div className="entities-pagination" role="group" aria-label="Страницы сущностей">
      <span role="status">{page && (page.total
        ? (start + '–' + (start + page.items.length - 1) + ' из ' + page.total)
        : '0 из 0')}</span>
      <label htmlFor={pageSizeId}>Строк на странице</label>
      <select id={pageSizeId} value={reading.pageSize} disabled={!page}
        onChange={event => load(1, Number(event.target.value) as PageSize)}>
        {pageSizes.map(size => <option key={size} value={size}>{size}</option>)}
      </select>
      <div>
        <Button aria-label="Предыдущая страница" disabled={!page || page.page <= 1}
          onClick={() => page && load(page.page - 1, page.pageSize)}>‹</Button>
        <span aria-label="Текущая страница">{page ? page.page + ' / ' + last : '—'}</span>
        <Button aria-label="Следующая страница" disabled={!page || page.page >= last}
          onClick={() => page && load(page.page + 1, page.pageSize)}>›</Button>
      </div>
    </div>}
    {popup && <EntityPopup key={popup.kind === 'create' ? 'create' : popup.id}
      target={popup} workspace={workspace} runProtected={runProtected}
      close={close} accessLost={accessLost} changed={notice => {
        if (notice) setMessage(notice);
        load(page?.page ?? reading.page, reading.pageSize);
      }} />}
  </>;
}
