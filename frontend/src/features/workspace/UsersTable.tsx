import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { FormEvent, PointerEvent, ReactNode } from 'react';
import { Button } from '../../ui/Button';
import type { RunProtected, WorkspaceSession } from '../auth/useAuthentication';
import {
  canPaginateUsersQuery, defaultUsersQuery, defaultUsersSortDir, getUserAvatar, getUsersPage, usersPageSizes, usersQueryString,
} from './users-api';
import type { UsersFilters, UsersListItem, UsersPage, UsersPageResult, UsersPageSize, UsersQuery, UsersSortKey } from './users-api';
import {
  clampWidth, columns, createDateFormatter, defaultColumns, displayDate, filterDraft, filterKeys,
  isDateColumn, loadColumns, saveColumns, validateFilter,
} from './users-table-model';
import type { Column, ColumnId } from './users-table-model';
import './users-table.css';

const icons = {
  settings: <><path d="M6.5 2h3l.4 1.6 1.2.7 1.6-.4 1.5 2.6-1.2 1.1V9l1.2 1.1-1.5 2.6-1.6-.4-1.2.7-.4 1.6h-3l-.4-1.6-1.2-.7-1.6.4-1.5-2.6L3 9V7.6L1.8 6.5l1.5-2.6 1.6.4 1.2-.7z" /><circle cx="8" cy="8.3" r="2" /></>,
  filter: <path d="M2.5 3.5h11l-4.1 4.7v3.4l-2.8 1.3V8.2z" />,
  sort: <path d="M5 12V4M2.8 6.2 5 4l2.2 2.2M11 4v8m-2.2-2.2L11 12l2.2-2.2" />,
  up: <path d="m4 10 4-4 4 4" />,
  down: <path d="m4 6 4 4 4-4" />,
  previous: <path d="m10 4-4 4 4 4" />,
  next: <path d="m6 4 4 4-4 4" />,
  plus: <path d="M8 3v10M3 8h10" />,
  retry: <path d="M13.5 7a5.6 5.6 0 1 0-1.2 4.6M13.5 3.5V7H10" />,
  error: <path d="M8 2.5 14 13H2L8 2.5Zm0 4v2.8m0 1.8h.01" />,
  lock: <path d="M4.5 7V5a3.5 3.5 0 0 1 7 0v2M3 7h10v7H3zm5 3v1.5" />,
};
function Icon({ name }: { name: keyof typeof icons }) {
  return <svg aria-hidden="true" width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor"
    strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">{icons[name]}</svg>;
}

type Scope = { workspace: WorkspaceSession; runProtected: RunProtected };
type TableRequest = { query: UsersQuery; history: (string | undefined)[]; reuseInitial?: true };
type ListResult = { kind: 'available'; page: UsersPage } | { kind: 'unavailable' };
type Admission = { section: string };
type Publication = { request: TableRequest; admission: Admission; result: ListResult };
type Panel = { anchor: HTMLButtonElement; id: 'columns' | UsersSortKey };
const initialRequest: TableRequest = { query: defaultUsersQuery, history: [undefined], reuseInitial: true };
const queryTooLong = 'Сократите значения фильтров, чтобы запрос с курсором не превышал 4096 байт.';

function TableAvatar({ item, workspace, runProtected }: Scope & { item: UsersListItem }) {
  const box = useRef<HTMLSpanElement>(null);
  const [photo, setPhoto] = useState<{ url: string; signal: AbortSignal } | { unavailable: true }>();
  useEffect(() => {
    if (!item.hasAvatar || !box.current) return;
    const controller = new AbortController();
    let url: string | undefined;
    const load = () => {
      void runProtected(workspace, controller.signal, async signal => {
        const avatar = await getUserAvatar(item.id, signal);
        return avatar === 'session_required' ? { sessionRequired: true } : { value: avatar };
      }, avatar => {
        url = avatar ? URL.createObjectURL(avatar) : undefined;
        setPhoto(url ? { url, signal: controller.signal } : { unavailable: true });
      });
    };
    const observer = new IntersectionObserver(entries => {
      if (!entries.some(entry => entry.isIntersecting)) return;
      observer.disconnect();
      load();
    });
    observer.observe(box.current);
    return () => {
      controller.abort();
      observer.disconnect();
      if (url) URL.revokeObjectURL(url);
    };
  }, [workspace, runProtected, item.id, item.hasAvatar]);
  return <span ref={box} className="workspace-avatar users-avatar" title={
    !item.hasAvatar ? 'Фотография не установлена' : photo && 'unavailable' in photo ? 'Фотография недоступна' : undefined
  }>
    {photo && 'url' in photo ? <img key={photo.url} alt="" src={photo.url} onError={() => {
      // The browser can report a decode failure after the avatar read lock was released.
      void runProtected(workspace, photo.signal, async () => ({ value: undefined }), () => {
        setPhoto(current => current === photo ? { unavailable: true } : current);
      });
    }} />
      : ([...item.firstName][0] + [...item.lastName][0]).toLocaleUpperCase('ru')}
  </span>;
}

function TableState({ kind, action, checking }: {
  kind: 'loading' | 'unavailable' | 'empty' | 'filtered' | 'denied'; action?: () => void; checking?: boolean;
}) {
  if (kind === 'loading') return <div className="users-state users-state--loading" role="status">
    <span className="users-spinner" aria-hidden="true" />
    {checking ? 'Проверяем доступ к разделу «Пользователи»…' : 'Загружаем пользователей…'}
  </div>;
  const title = {
    unavailable: 'Не удалось загрузить пользователей.',
    denied: 'Нет доступа к разделу',
    empty: 'Нет пользователей',
    filtered: 'Ничего не найдено',
  }[kind];
  const description = {
    unavailable: 'Проверьте подключение и повторите загрузку.',
    denied: 'Список пользователей доступен администратору.',
    empty: '',
    filtered: 'По выбранным фильтрам пользователей нет.',
  }[kind];
  return <div className="users-state">
    <span className="users-state-icon"><Icon name={kind === 'denied' ? 'lock' : kind === 'unavailable' ? 'error' : 'filter'} /></span>
    <strong role={kind === 'denied' || kind === 'unavailable' ? 'alert' : 'status'}>{title}</strong>
    {description && <span>{description}</span>}
    {action && <Button onClick={action}>
      <Icon name={kind === 'unavailable' ? 'retry' : 'filter'} />{kind === 'unavailable' ? 'Повторить' : 'Очистить фильтры'}
    </Button>}
  </div>;
}

function Pager({ size, count, previous, next, onSize }: {
  size: UsersPageSize; count?: number; previous?: () => void; next?: () => void; onSize?: (size: UsersPageSize) => void;
}) {
  return <div className="users-pager">
    <span aria-live="polite">{count === undefined ? '' : 'Записей на странице: ' + count}</span>
    <div>
      <label>На странице <select aria-label="На странице" value={size} disabled={!onSize}
        onChange={event => onSize?.(Number(event.currentTarget.value) as UsersPageSize)}>
        {usersPageSizes.map(value => <option key={value} value={value}>{value}</option>)}
      </select></label>
      <Button disabled={!previous} onClick={previous}><Icon name="previous" />Назад</Button>
      <Button disabled={!next} onClick={next}><Icon name="next" />Далее</Button>
    </div>
  </div>;
}

function Skeleton({ count }: { count: number }) {
  return Array.from({ length: 9 }, (_, row) => <tr key={row} aria-hidden="true">
    {Array.from({ length: count }, (_, column) => <td key={column}><span className="users-skeleton"
      style={{ inlineSize: (24 + (row * 17 + column * 11) % 28) + '%' }} /></td>)}
  </tr>);
}

export function UsersTablePlaceholder({ kind, retry }: {
  kind: 'checking' | 'unavailable' | 'denied'; retry?: () => void;
}) {
  if (kind === 'denied') return <div className="users-denied"><TableState kind="denied" /></div>;
  return <div className="users-table-view">
    <div className="users-grid" aria-busy={kind === 'checking'}>
      <div className="users-scroll"><table aria-label="Пользователи">
        <thead><tr><th scope="col">Фамилия</th><th scope="col">Имя</th></tr></thead>
        <tbody>{kind === 'checking' && <Skeleton count={2} />}</tbody>
      </table></div>
      <TableState kind={kind === 'checking' ? 'loading' : kind} checking={kind === 'checking'} action={retry} />
    </div>
    <Pager size={25} />
  </div>;
}

function ColumnSettings({ view, commit }: { view: Column[]; commit: (columns: Column[]) => void }) {
  const [draft, setDraft] = useState(view);
  const visibleCount = draft.filter(column => column.visible).length;
  function move(index: number, step: number) {
    const next = [...draft];
    [next[index], next[index + step]] = [next[index + step], next[index]];
    setDraft(next);
  }
  return <>
    <h2>Настройка столбцов</h2>
    <div className="users-column-options">
      {draft.map(({ id, visible }, index) => <div key={id}>
        <label><input type="checkbox" checked={visible} disabled={visible && visibleCount === 1}
          onChange={event => setDraft(draft.map(column => column.id === id
            ? { ...column, visible: event.target.checked } : column))} />{columns[id].label}</label>
        <Button variant="quiet" aria-label={'Выше: ' + columns[id].label} disabled={index === 0}
          onClick={() => move(index, -1)}><Icon name="up" /></Button>
        <Button variant="quiet" aria-label={'Ниже: ' + columns[id].label} disabled={index === draft.length - 1}
          onClick={() => move(index, 1)}><Icon name="down" /></Button>
      </div>)}
    </div>
    <div className="users-popover-actions">
      <Button variant="quiet" onClick={() => commit(defaultColumns())}>Сбросить</Button>
      <Button variant="primary" onClick={() => commit(draft)}>Применить</Button>
    </div>
  </>;
}

function FilterPanel({ id, query, format, apply }: {
  id: UsersSortKey; query: UsersQuery; format: Intl.DateTimeFormat; apply: (filters: UsersFilters) => boolean;
}) {
  const [draft, setDraft] = useState(() => filterDraft(id, query.filters, format));
  const [error, setError] = useState('');
  function submit(event: FormEvent) {
    event.preventDefault();
    if (event.currentTarget.querySelector('input:invalid')) {
      setError('Проверьте введённую дату и время.');
      return;
    }
    const next = validateFilter(id, draft.from, draft.to, format);
    if (typeof next === 'string') { setError(next); return; }
    const filters = { ...query.filters };
    for (const key of filterKeys(id)) {
      if (!key) continue;
      if (next[key]) filters[key] = next[key];
      else delete filters[key];
    }
    if (!apply(filters)) setError(queryTooLong);
  }
  const label = 'Фильтр: ' + columns[id].label;
  const clear = () => {
    const filters = { ...query.filters };
    for (const key of filterKeys(id)) if (key) delete filters[key];
    if (!apply(filters)) setError(queryTooLong);
  };
  return <form onSubmit={submit} noValidate>
    <h2>{label}</h2>
    {isDateColumn(id) ? <div className="users-filter-fields">
      <small>Часовой пояс: {format.resolvedOptions().timeZone}</small>
      <label>С (включительно)<input type="datetime-local" value={draft.from} aria-invalid={Boolean(error)}
        aria-describedby={error ? 'users-filter-error' : undefined}
        onChange={event => setDraft({ ...draft, from: event.target.value })} /></label>
      <label>До (исключительно)<input type="datetime-local" value={draft.to} aria-invalid={Boolean(error)}
        aria-describedby={error ? 'users-filter-error' : undefined}
        onChange={event => setDraft({ ...draft, to: event.target.value })} /></label>
    </div> : id === 'status' ? <select aria-label={label} value={draft.from}
      onChange={event => setDraft({ ...draft, from: event.target.value })}>
      <option value="">Все</option><option value="active">Активен</option><option value="disabled">Неактивен</option>
    </select> : <input aria-label={label} value={draft.from} aria-invalid={Boolean(error)}
      aria-describedby={error ? 'users-filter-error' : undefined}
      onChange={event => setDraft({ ...draft, from: event.target.value })} />}
    {error && <p id="users-filter-error" className="users-input-error" role="alert">{error}</p>}
    <div className="users-popover-actions">
      <Button variant="quiet" onClick={clear}>Очистить</Button>
      <Button variant="primary" type="submit">Применить</Button>
    </div>
  </form>;
}

export function UsersTable({ initialPage, section, workspace, runProtected, onDenied, onOpenUser, refresh, onReady }: Scope & {
  initialPage: UsersPage; section: string | null; onDenied: () => void; refresh: number; onReady: (ready: boolean) => void;
  onOpenUser: (id: string, trigger: HTMLElement | null) => void;
}) {
  const [request, setRequest] = useState(initialRequest);
  const [published, setPublished] = useState<Publication>();
  const cached = useRef<{ request: TableRequest; refresh: number; result: ListResult }>(undefined);
  const lastRefresh = useRef(refresh);
  const savedScroll = useRef<{ top: number; left: number }>(undefined);
  const [view, setView] = useState(() => loadColumns(workspace.session.user.id));
  const [viewWarning, setViewWarning] = useState(false);
  const [queryError, setQueryError] = useState('');
  const [gridWidth, setGridWidth] = useState(0);
  const [panel, setPanel] = useState<Panel>();
  const [popoverPosition, setPopoverPosition] = useState({ left: 0, top: 0 });
  const grid = useRef<HTMLDivElement>(null);
  const scroll = useRef<HTMLDivElement>(null);
  const popover = useRef<HTMLDivElement>(null);
  const settingsButton = useRef<HTMLButtonElement>(null);
  const returnFocus = useRef<HTMLButtonElement | 'settings'>(undefined);
  const visible = view.filter(column => column.visible);
  const admission = useMemo(() => section === null ? null : { section }, [section]);
  const liveAdmission = useRef<typeof admission>(null);
  const currentPublication = useRef(published);
  const currentView = useRef(view);
  const query = request.query;
  const cursor = request.history.at(-1);
  // Cached pages have to be admitted again each time the table is reattached or made visible.
  const current = published?.request === request && published.admission === admission
    ? published.result : undefined;
  const page = current?.kind === 'available' ? current.page : undefined;
  const format = useMemo(() => createDateFormatter(page?.timeZone ?? initialPage.timeZone), [page?.timeZone, initialPage.timeZone]);

  useLayoutEffect(() => {
    const element = grid.current;
    if (!element || !admission) return;
    const observer = new ResizeObserver(() => setGridWidth(element.clientWidth));
    setGridWidth(element.clientWidth);
    observer.observe(element);
    return () => observer.disconnect();
  }, [admission]);

  useLayoutEffect(() => {
    if (lastRefresh.current !== refresh) {
      lastRefresh.current = refresh;
      if (scroll.current) savedScroll.current = { top: scroll.current.scrollTop, left: scroll.current.scrollLeft };
    }
    liveAdmission.current = null;
    setPublished(undefined);
    setPanel(undefined);
    onReady(false);
    if (!admission) return;
    const controller = new AbortController();
    void runProtected<Exclude<UsersPageResult, { kind: 'session_required' }>>(workspace, controller.signal, async signal => {
      const result = cached.current?.request === request && cached.current.refresh === refresh ? cached.current.result
        : request.reuseInitial && refresh === 0 ? { kind: 'available', page: initialPage } as const
        : await getUsersPage(signal, query, cursor);
      return result.kind === 'session_required' ? { sessionRequired: true } : { value: result };
    }, result => {
      if (location.hash !== admission.section) return;
      if (result.kind === 'denied') { onDenied(); return; }
      if (result.kind === 'cursor_stale' && cursor) {
        setRequest({ query, history: [undefined] });
        return;
      }
      const accepted: ListResult = result.kind === 'available' ? result : { kind: 'unavailable' };
      cached.current = accepted.kind === 'available' ? { request, refresh, result: accepted } : undefined;
      liveAdmission.current = admission;
      setPublished({ request, admission, result: accepted });
      onReady(accepted.kind === 'available');
    });
    return () => controller.abort();
  }, [admission, request, query, cursor, initialPage, workspace, runProtected, onDenied, onReady, refresh]);

  useLayoutEffect(() => {
    if (page && scroll.current && savedScroll.current) {
      const position = savedScroll.current;
      savedScroll.current = undefined;
      scroll.current.scrollTop = position.top;
      scroll.current.scrollLeft = position.left;
    }
  }, [page]);

  useLayoutEffect(() => {
    if (panel) {
      popover.current?.querySelector<HTMLElement>('input:not(:disabled), select, button:not(:disabled)')?.focus({ preventScroll: true });
    } else if (returnFocus.current) {
      const target = returnFocus.current === 'settings' ? settingsButton.current : returnFocus.current;
      returnFocus.current = undefined;
      target?.focus({ preventScroll: true });
    }
  }, [panel]);
  useEffect(() => {
    if (!panel) return;
    const onOutside = (event: globalThis.PointerEvent) => {
      if (event.target instanceof Node && !popover.current?.contains(event.target) && !panel.anchor.contains(event.target)) {
        setPanel(undefined);
      }
    };
    const onEscape = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        closePanel(panel.anchor);
      }
    };
    const updatePosition = () => positionPanel(panel.id, panel.anchor);
    const scroller = scroll.current;
    document.addEventListener('pointerdown', onOutside);
    document.addEventListener('keydown', onEscape);
    window.addEventListener('resize', updatePosition);
    scroller?.addEventListener('scroll', updatePosition);
    return () => {
      document.removeEventListener('pointerdown', onOutside);
      document.removeEventListener('keydown', onEscape);
      window.removeEventListener('resize', updatePosition);
      scroller?.removeEventListener('scroll', updatePosition);
    };
  }, [panel]);

  function closePanel(anchor = panel?.anchor) {
    if (anchor) returnFocus.current = anchor;
    setPanel(undefined);
  }
  function togglePanel(id: Panel['id'], anchor: HTMLButtonElement) {
    if (panel?.id === id) { closePanel(anchor); return; }
    positionPanel(id, anchor);
    setPanel({ id, anchor });
  }
  function positionPanel(id: Panel['id'], anchor: HTMLButtonElement) {
    const bounds = grid.current?.getBoundingClientRect();
    if (!bounds) return;
    const button = anchor.getBoundingClientRect();
    const width = Math.min(id === 'columns' ? 304 : 252, bounds.width - 16);
    const left = id === 'columns' ? button.left - bounds.left : button.right - bounds.left - width;
    setPopoverPosition({ left: Math.max(8, Math.min(left, bounds.width - width - 8)), top: button.bottom - bounds.top + 6 });
  }
  function replaceQuery(next: UsersQuery): boolean {
    if (!canPaginateUsersQuery(next)) return false;
    setQueryError('');
    closePanel();
    if (usersQueryString(next) === usersQueryString(query)) return true;
    setRequest({ query: next, history: [undefined] });
    if (scroll.current) {
      scroll.current.scrollTop = 0;
      scroll.current.focus({ preventScroll: true });
    }
    return true;
  }
  function changeQuery(next: UsersQuery) {
    if (!replaceQuery(next)) setQueryError(queryTooLong);
  }
  function go(history: TableRequest['history']) {
    const target = history.at(-1);
    if (target && !canPaginateUsersQuery(query, target)) {
      setQueryError(queryTooLong);
      return;
    }
    setQueryError('');
    closePanel();
    setRequest({ query, history });
    if (scroll.current) scroll.current.scrollTop = 0;
  }
  function protect(action: () => void) {
    const saved = published;
    if (!saved || !admission) return;
    void runProtected(workspace, workspace.controller.signal, async () => ({ value: undefined }), () => {
      if (liveAdmission.current === admission && currentPublication.current === saved &&
          location.hash === admission.section) action();
    });
  }
  function commitView(next: Column[]) {
    protect(() => {
      setView(next);
      setViewWarning(!saveColumns(workspace.session.user.id, next));
      returnFocus.current = 'settings';
      setPanel(undefined);
    });
  }
  function resize(id: ColumnId, value: number) {
    // A keyboard resize or a completed pointer drag changes only this width.
    protect(() => {
      const next = currentView.current.map(column => column.id === id ? { ...column, width: clampWidth(value) } : column);
      setView(next);
      setViewWarning(!saveColumns(workspace.session.user.id, next));
    });
  }
  function beginResize(event: PointerEvent<HTMLSpanElement>, id: ColumnId) {
    if (event.button !== 0 || !page) return;
    const handle = event.currentTarget;
    const start = event.clientX;
    const width = handle.closest('th')?.getBoundingClientRect().width ?? columns[id].width;
    handle.setPointerCapture(event.pointerId);
    const finish = () => {
      handle.style.removeProperty('--resize-offset');
      handle.onpointermove = null;
      handle.onpointerup = null;
      handle.onlostpointercapture = null;
    };
    handle.onpointermove = move => {
      handle.style.setProperty('--resize-offset', (clampWidth(width + move.clientX - start) - width) + 'px');
    };
    handle.onpointerup = end => {
      finish();
      if (Math.abs(end.clientX - start) >= 1) resize(id, width + end.clientX - start);
    };
    handle.onlostpointercapture = finish;
  }
  useLayoutEffect(() => {
    currentPublication.current = published;
    currentView.current = view;
  }, [published, view]);

  if (!admission) return null;
  const nextCursor = page?.nextCursor;
  const hasFilters = Object.keys(query.filters).length > 0;
  const defaultPair = visible.length === 2 && visible.every(column =>
    !column.width && (column.id === 'lastName' || column.id === 'firstName'));
  const narrow = gridWidth > 0 && gridWidth <= 610;
  const widths = visible.map((column, index) => {
    const width = column.width ?? (defaultPair ? 200 : columns[column.id].width + (index === 0 ? 32 : 0));
    if (!narrow) return width;
    return Math.max(width, column.id === 'avatar' ? (index === 0 ? 116 : 64) : (index === 0 ? 216 : 174));
  });
  const baseWidth = widths.reduce((total, width) => total + width, 0);
  const autoColumns = visible.filter(column => column.width === undefined).length;
  const extraWidth = autoColumns ? Math.max(0, gridWidth - baseWidth) / autoColumns : 0;
  const tableWidth = baseWidth + extraWidth * autoColumns;
  const activate = (item: UsersListItem, trigger: HTMLElement | null) => {
    protect(() => onOpenUser(item.id, trigger));
  };
  const fullName = (item: UsersListItem) => [item.lastName, item.firstName, item.middleName].filter(Boolean).join(' ');

  function cell(id: ColumnId, item: UsersListItem): { node: ReactNode; title?: string } {
    if (id === 'avatar') return { node: <TableAvatar item={item} workspace={workspace} runProtected={runProtected} /> };
    if (id === 'status') return { node: <span className="users-status" data-status={item.status}>
      {item.status === 'active' ? '✓ Активен' : 'Неактивен'}
    </span> };
    const value = item[id];
    const label = value ? (isDateColumn(id) ? displayDate(format, value) : value) : '—';
    return { node: label, title: label };
  }

  return <div className="users-table-view">
    {viewWarning && <p className="users-input-error" role="status">Не удалось сохранить настройки столбцов в браузере.</p>}
    {queryError && <p className="users-input-error" role="alert">{queryError}</p>}
    <div className="users-grid" ref={grid} aria-busy={!current} data-has-rows={Boolean(page?.items.length)}>
      <div className="users-scroll" ref={scroll} tabIndex={0} aria-label="Прокрутка таблицы пользователей">
        <table aria-label="Пользователи" style={{ width: tableWidth }}>
          <colgroup>{visible.map((column, index) => <col key={column.id}
            style={{ width: widths[index] + (column.width === undefined ? extraWidth : 0) }} />)}</colgroup>
          <thead><tr>{visible.map(({ id }, index) => {
            const sorted = id === query.sortBy;
            const filtered = id !== 'avatar' && filterKeys(id).some(key => key && query.filters[key] !== undefined);
            return <th key={id} scope="col" aria-sort={sorted ? query.sortDir === 'asc' ? 'ascending' : 'descending' : undefined}>
              <div className="users-heading">
                {index === 0 && <Button ref={settingsButton} variant="quiet" aria-label="Настроить столбцы" aria-haspopup="dialog"
                  aria-expanded={panel?.id === 'columns'} disabled={!page}
                  onClick={event => togglePanel('columns', event.currentTarget)}><Icon name="settings" /></Button>}
                <span title={columns[id].label}>{columns[id].label}</span>
                {id !== 'avatar' && <>
                  <Button variant="quiet" disabled={!page} aria-label={'Сортировка: ' + columns[id].label}
                    onClick={() => changeQuery({ ...query, sortBy: id,
                      sortDir: sorted ? query.sortDir === 'asc' ? 'desc' : 'asc' : defaultUsersSortDir(id) })}>
                    <Icon name={sorted ? query.sortDir === 'asc' ? 'up' : 'down' : 'sort'} />
                  </Button>
                  <span className="users-filter-toggle" data-filtered={filtered}>
                    <Button variant="quiet" disabled={!page} aria-haspopup="dialog" aria-expanded={panel?.id === id}
                      aria-label={'Фильтр: ' + columns[id].label + (filtered ? ' (активен)' : '')}
                      onClick={event => togglePanel(id, event.currentTarget)}><Icon name="filter" /></Button>
                  </span>
                </>}
              </div>
              <span className="users-resize" role="separator" aria-orientation="vertical"
                aria-label={'Ширина столбца: ' + columns[id].label}
                aria-valuemin={112} aria-valuemax={1600} aria-valuenow={clampWidth(visible[index].width ?? widths[index] + extraWidth)}
                tabIndex={page ? 0 : -1} onPointerDown={event => beginResize(event, id)}
                onKeyDown={event => {
                  if (!page || (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight')) return;
                  event.preventDefault();
                  const width = event.currentTarget.closest('th')?.getBoundingClientRect().width ?? columns[id].width;
                  resize(id, width + (event.key === 'ArrowLeft' ? -16 : 16));
                }} />
            </th>;
          })}</tr></thead>
          <tbody>
            {!current && <Skeleton count={visible.length} />}
            {page?.items.map(item => <tr key={item.id}
              onClick={event => activate(item, event.currentTarget.querySelector('.users-row-action'))}>
              {visible.map(({ id }, index) => {
                const value = cell(id, item);
                return <td key={id} title={value.title}>{index === 0
                  ? <button type="button" className="users-row-action" aria-label={'Открыть профиль: ' + fullName(item)}
                    onClick={event => { event.stopPropagation(); activate(item, event.currentTarget); }}>{value.node}</button>
                  : value.node}</td>;
              })}
            </tr>)}
          </tbody>
        </table>
      </div>
      {!current && <TableState kind="loading" />}
      {current?.kind === 'unavailable' && <TableState kind="unavailable" action={() => go(request.history)} />}
      {page?.items.length === 0 && <TableState kind={hasFilters ? 'filtered' : 'empty'}
        action={hasFilters ? () => replaceQuery({ ...query, filters: {} }) : undefined} />}
      {panel && page && <div ref={popover} className={'users-popover' + (panel.id === 'columns' ? ' users-popover--columns' : '')}
        role="dialog" aria-label={panel.id === 'columns' ? 'Настройка столбцов' : 'Фильтр: ' + columns[panel.id].label}
        style={popoverPosition} onKeyDown={event => {
          if (event.key !== 'Escape') return;
          event.preventDefault();
          event.stopPropagation();
          closePanel(panel.anchor);
        }}>
        {panel.id === 'columns' ? <ColumnSettings view={view} commit={commitView} />
          : <FilterPanel key={panel.id} id={panel.id} query={query} format={format}
            apply={filters => replaceQuery({ ...query, filters })} />}
      </div>}
    </div>
    <Pager size={query.pageSize} count={page?.items.length}
      previous={page && request.history.length > 1 ? () => go(request.history.slice(0, -1)) : undefined}
      next={nextCursor ? () => go([...request.history, nextCursor]) : undefined}
      onSize={page ? pageSize => changeQuery({ ...query, pageSize }) : undefined} />
  </div>;
}
