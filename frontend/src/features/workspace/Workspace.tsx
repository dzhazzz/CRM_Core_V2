import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { Button } from '../../ui/Button';
import { Notice } from '../../ui/Notice';
import type { RunProtected, WorkspaceSession } from '../auth/useAuthentication';
import { EntitiesSection, entityAccess } from '../entities/EntitiesSection';
import type { EntityAccess } from '../entities/EntitiesSection';
import { getEntitiesPage } from '../entities/entities-api';
import type { EntitiesPage, EntityResult } from '../entities/entities-api';
import { getUserAvatar, getUsersPage } from './users-api';
import type { UsersPageResult } from './users-api';
import { UsersTable, UsersTablePlaceholder } from './UsersTable';
import { UsersPopup } from './UsersPopup';
import type { UserTarget } from './UsersPopup';
import { userIdPattern } from './user-profile-api';
import type { UserProfile } from './user-profile-api';
import './workspace.css';

const icons = {
  product: <path d="M8 1.5l5.5 3.2v6.6L8 14.5l-5.5-3.2V4.7z M2.5 4.7L8 8l5.5-3.3M8 8v6.5" />,
  users: <><circle cx="6" cy="5" r="2.1" /><path d="M1.8 13v-1.6A3.2 3.2 0 0 1 5 8.2h2a3.2 3.2 0 0 1 3.2 3.2V13M10.4 3.1a2.1 2.1 0 0 1 0 4.1m.8 1.3a3 3 0 0 1 3 3V13" /></>,
  entities: <path d="M2 2.5h5v5H2zm7 0h5v5H9zm-7 6h5v5H2zm7 0h5v5H9z" />,
  account: <><circle cx="8" cy="5" r="2.6" /><path d="M2.8 14v-1a4 4 0 0 1 4-4h2.4a4 4 0 0 1 4 4v1" /></>,
  logout: <path d="M7 2.5H3v11h4m3-8l3 2.5-3 2.5M6 8h7" />,
  plus: <path d="M8 3v10M3 8h10" />,
};

function WorkspaceIcon({ name, size = 16 }: { name: keyof typeof icons; size?: number }) {
  return <svg aria-hidden="true" width={size} height={size} viewBox="0 0 16 16" fill="none"
    stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">{icons[name]}</svg>;
}

type Access = Exclude<UsersPageResult, { kind: 'cursor_stale' }> | { kind: 'checking' };
type Props = {
  workspace: WorkspaceSession;
  feedback?: string;
  onLogout: () => void;
  suspended: boolean;
  runProtected: RunProtected;
};

export function Workspace({
  workspace, feedback, suspended, onLogout, runProtected,
}: Props) {
  const { user } = workspace.session;
  const [avatarUrl, setAvatarUrl] = useState<string>();
  const avatarResource = useRef<string>(undefined);
  const [access, setAccess] = useState<Access>({ kind: 'checking' });
  const [entities, setEntities] = useState<EntityAccess>('checking');
  const entitiesSeed = useRef<EntityResult<EntitiesPage>>(undefined);
  const [attempt, setAttempt] = useState(0);
  const [section, setSection] = useState(() => location.hash);
  const [popup, setPopup] = useState<UserTarget>();
  // Workspace is keyed by the session revision, while each Popup can be closed independently.
  const pendingCreateLogin = useRef<string>(undefined);
  const [updated, setUpdated] = useState('');
  const [refresh, setRefresh] = useState(0);
  const [listReady, setListReady] = useState(false);
  const [avatarRefresh, setAvatarRefresh] = useState(0);
  const [identity, setIdentity] = useState<UserProfile>();
  const focusReturn = useRef<HTMLElement>(null);
  const usersRequested = section === '#users';
  const entitiesRequested = section === '#entities';
  const heading = useRef<HTMLHeadingElement>(null);
  const denyList = useCallback(() => setAccess({ kind: 'denied' }), []);
  const takeEntitiesSeed = useCallback(() => {
    const seed = entitiesSeed.current;
    entitiesSeed.current = undefined;
    return seed;
  }, []);
  const showAvatar = useCallback((blob: Blob | null) => {
    if (avatarResource.current) URL.revokeObjectURL(avatarResource.current);
    avatarResource.current = blob ? URL.createObjectURL(blob) : undefined;
    setAvatarUrl(avatarResource.current);
  }, []);
  const reportIdentity = useCallback((profile: UserProfile) => {
    if (profile.id === user.id) setIdentity(profile);
  }, [user.id]);
  const retryList = () => {
    setAccess({ kind: 'checking' });
    setAttempt(value => value + 1);
    heading.current?.focus();
  };

  useLayoutEffect(() => {
    const readLocation = () => setSection(location.hash);
    window.addEventListener('hashchange', readLocation);
    readLocation();
    return () => window.removeEventListener('hashchange', readLocation);
  }, []);

  useEffect(() => {
    heading.current?.focus();
  }, []);

  useEffect(() => () => {
    if (avatarResource.current) URL.revokeObjectURL(avatarResource.current);
  }, []);

  useLayoutEffect(() => {
    if (suspended) {
      setPopup(undefined);
      setUpdated('');
      entitiesSeed.current = undefined;
    }
  }, [suspended]);

  useEffect(() => {
    const controller = new AbortController();
    void runProtected<{ list: UsersPageResult; avatar: Blob | null }>(workspace, controller.signal, async signal => {
      const [list, avatar] = await Promise.all([
        getUsersPage(signal), attempt === 0 ? getUserAvatar(user.id, signal) : null,
      ]);
      if (list.kind === 'session_required' || avatar === 'session_required') return { sessionRequired: true };
      return { value: { list, avatar } };
    }, ({ list, avatar }) => {
      setAccess(list.kind === 'cursor_stale' ? { kind: 'unavailable' } : list);
      if (attempt === 0) showAvatar(avatar);
    });
    return () => controller.abort();
  }, [workspace, user.id, attempt, runProtected, showAvatar]);

  useEffect(() => {
    const controller = new AbortController();
    void runProtected<EntityResult<EntitiesPage>>(workspace, controller.signal, async signal => {
      const result = await getEntitiesPage(1, 25, signal);
      return !result.ok && result.code === 'session_required' ? { sessionRequired: true } : { value: result };
    }, result => {
      entitiesSeed.current = result;
      setEntities(entityAccess(result));
    });
    return () => controller.abort();
  }, [workspace, runProtected]);

  useEffect(() => {
    if (!avatarRefresh) return;
    const controller = new AbortController();
    void runProtected(workspace, controller.signal, async signal => {
      const avatar = await getUserAvatar(user.id, signal);
      return avatar === 'session_required' ? { sessionRequired: true } : { value: avatar };
    }, avatar => showAvatar(avatar ?? null));
    return () => controller.abort();
  }, [avatarRefresh, user.id, workspace, runProtected, showAvatar]);

  const canList = !suspended && access.kind === 'available';
  const canListEntities = !suspended && (entities === 'available' || (canList && entities === 'unavailable'));
  const inUsersSection = section === '' || usersRequested;
  const accountConfirmed = !suspended && (access.kind !== 'checking' || attempt > 0);
  function showPopup(target: UserTarget, trigger: HTMLElement | null = document.activeElement as HTMLElement | null) {
    focusReturn.current = trigger;
    setUpdated('');
    setPopup(target);
  }
  const linkedId = section.startsWith('#profile/') ? section.slice(9) : '';
  const target = popup ?? (userIdPattern.test(linkedId)
    ? { kind: 'profile', id: linkedId, administrative: false } as const : undefined);
  const openProfile = (trigger: HTMLElement) => {
    void runProtected(workspace, workspace.controller.signal, async () => ({ value: undefined }),
      () => showPopup({ kind: 'profile', id: user.id, administrative: false }, trigger));
  };
  const displayUser = identity ?? user;
  const displayName = displayUser.firstName + ' ' + displayUser.lastName;
  const account = <>
    <span className="workspace-avatar" aria-hidden="true">
      {avatarUrl ? <img key={avatarUrl} src={avatarUrl} alt="" onError={() => {
        void runProtected(workspace, workspace.controller.signal, async () => ({ value: undefined }), () => {
          if (avatarResource.current === avatarUrl) showAvatar(null);
        });
      }} />
        : ([...displayUser.firstName][0] + [...displayUser.lastName][0]).toLocaleUpperCase('ru')}
    </span>
    <span className="workspace-name">{displayName}</span>
  </>;

  return <div className="workspace">
    <header className="workspace-top">
      <span className="workspace-product"><WorkspaceIcon name="product" size={20} />CRM_Core_V2</span>
      <div className="workspace-actions">
        {accountConfirmed && <Button variant="quiet" data-workspace-profile aria-label="Открыть свой профиль"
          onClick={event => openProfile(event.currentTarget)}><span className="workspace-account">{account}</span></Button>}
        <Button onClick={onLogout}><WorkspaceIcon name="logout" />Выйти</Button>
      </div>
    </header>
    <div className="workspace-layout">
      <div className="workspace-context">
        {(canList || canListEntities || accountConfirmed) && <nav aria-label="Рабочая навигация">
          {canList && <a href="#users" tabIndex={0} aria-current={inUsersSection ? 'page' : undefined} onClick={event => {
            event.preventDefault();
            void runProtected(workspace, workspace.controller.signal, async () => ({ value: undefined }), () => {
              location.hash = 'users';
              setSection(location.hash);
            });
          }}><WorkspaceIcon name="users" />Пользователи</a>}
          {canListEntities && <a href="#entities" aria-current={entitiesRequested ? 'page' : undefined} onClick={event => {
            event.preventDefault();
            void runProtected(workspace, workspace.controller.signal, async () => ({ value: undefined }), () => {
              location.hash = 'entities';
              setSection(location.hash);
            });
          }}><WorkspaceIcon name="entities" />Конструктор сущностей</a>}
          {accountConfirmed && <Button variant="quiet" onClick={event => openProfile(event.currentTarget)}>
            <WorkspaceIcon name="account" />Мой профиль
          </Button>}
        </nav>}
      </div>
      <main id={entitiesRequested ? 'entities' : 'users'} className="workspace-panel" aria-labelledby="workspace-heading">
        {entitiesRequested && !suspended ? <EntitiesSection heading={heading} workspace={workspace} runProtected={runProtected}
          access={entities} takeInitial={takeEntitiesSeed} onAccess={setEntities} feedback={feedback} /> : <>
          <div className="workspace-panel-heading">
            <h1 id="workspace-heading" tabIndex={-1} ref={heading}>
              {entitiesRequested ? 'Конструктор сущностей'
                : canList || usersRequested || access.kind === 'unavailable' ? 'Пользователи' : 'Рабочая область'}
            </h1>
            {canList && inUsersSection && <Button variant="primary" disabled={!listReady} onClick={event => {
              const trigger = event.currentTarget;
              void runProtected(workspace, workspace.controller.signal, async () => ({ value: undefined }),
                () => showPopup({ kind: 'create' }, trigger));
            }}><WorkspaceIcon name="plus" />Создать</Button>}
          </div>
          {feedback && <Notice>{feedback}</Notice>}
          {updated && <Notice>{updated}</Notice>}
          {(suspended || access.kind === 'checking') && <UsersTablePlaceholder kind="checking" />}
          {!suspended && access.kind === 'denied' && usersRequested && <UsersTablePlaceholder kind="denied" />}
          {!suspended && access.kind === 'unavailable' && <UsersTablePlaceholder kind="unavailable" retry={retryList} />}
        </>}
        {access.kind === 'available' && <UsersTable initialPage={access.page} workspace={workspace} runProtected={runProtected}
          section={!suspended && inUsersSection ? section : null} refresh={refresh} onDenied={denyList}
          onReady={setListReady} onOpenUser={(id, trigger) => showPopup({ kind: 'profile', id, administrative: true }, trigger)} />}
      </main>
    </div>
    {!suspended && target && <UsersPopup key={target.kind === 'create' ? 'create' : target.id + String(target.administrative)}
      target={target} workspace={workspace} runProtected={runProtected} reportIdentity={reportIdentity}
      pendingCreateLogin={pendingCreateLogin}
      close={() => {
        setPopup(undefined);
        if (!popup && linkedId) {
          history.replaceState(null, '', location.pathname + location.search);
          setSection('');
        }
        queueMicrotask(() => {
          const previous = focusReturn.current;
          if (previous?.isConnected) previous.focus({ preventScroll: true });
          if (document.activeElement !== previous) heading.current?.focus({ preventScroll: true });
          focusReturn.current = null;
        });
      }}
      changed={(message, avatarId) => {
        setUpdated(message);
        if (access.kind === 'available') setRefresh(value => value + 1);
        if (avatarId === user.id) {
          showAvatar(null);
          setAvatarRefresh(value => value + 1);
        }
      }} />}
  </div>;
}
