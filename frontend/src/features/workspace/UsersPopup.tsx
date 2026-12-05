import { useCallback, useEffect, useRef, useState } from 'react';
import type { RefObject } from 'react';
import { Button } from '../../ui/Button';
import { getSession } from '../auth/auth-api';
import type { RunProtected, WorkspaceSession } from '../auth/useAuthentication';
import type { CroppedAvatar } from '../initial-setup/avatar-image';
import {
  changeStatus, createUser, findCreatedLogin, readAvatar, readProfile, resetPassword, saveAvatar, saveProfile,
} from './user-profile-api';
import type { Failure, Result, UserProfile } from './user-profile-api';
import { creation, errorsFrom, fieldError, focusError, makeDraft, PasswordInput, ProfileFields, profileChanges } from './user-profile-fields';
import type { Draft, FieldErrors } from './user-profile-fields';
import { ProfileAvatar, ProfileIcon, UserDialog } from './user-profile-dialog';
import type { CropAcceptance } from './user-profile-dialog';
import './user-profile.css';

export type UserTarget = { kind: 'create' } | { kind: 'profile'; id: string; administrative: boolean };
type Props = {
  target: UserTarget; workspace: WorkspaceSession; runProtected: RunProtected;
  pendingCreateLogin: RefObject<string | undefined>;
  close: () => void; changed: (message: string, avatarId?: string) => void; reportIdentity: (profile: UserProfile) => void;
};
type Confirmation = 'status' | 'password' | 'avatar' | 'discard-edit' | 'discard-close';
type Mutation = 'create' | 'profile' | 'status' | 'password' | 'avatar';

function messageFor(failure: Failure): string {
  switch (failure.code) {
    case 'permission_denied':
    case 'request_rejected':
    case 'csrf_invalid': return 'У вас нет доступа к этому действию.';
    case 'user_not_found': return 'Пользователь не найден.';
    case 'payload_too_large': return 'Превышен допустимый размер данных.';
    case 'unsupported_media_type': return 'Формат данных не поддерживается.';
    case 'request_timeout': return 'Данные не удалось передать вовремя.';
    case 'invalid_request':
    case 'invalid_json':
    case 'duplicate_field':
    case 'validation_failed': return 'Проверьте введённые данные.';
    case 'auth_busy': return 'Обработка паролей временно занята. Повторите вручную.';
    case 'login_check_unavailable': return 'Не удалось проверить логин. Повторите попытку вручную.';
    default: return 'Не удалось выполнить действие. Проверьте подключение и повторите попытку.';
  }
}

async function checkWorkspaceSession(workspace: WorkspaceSession, signal: AbortSignal): Promise<Failure | undefined> {
  const check = await getSession(signal);
  if (!check.ok) return { kind: 'failure', code: check.code === 'session_required' ? check.code : 'session_unconfirmed' };
  const expected = workspace.session;
  if (signal.aborted || check.value.user.id !== expected.user.id || check.value.csrfToken !== expected.csrfToken ||
      check.value.expiresAt !== expected.expiresAt) {
    return { kind: 'failure', code: 'session_unconfirmed' };
  }
}

type OperationMode = 'read' | 'write' | 'crop' | 'remove-avatar' | 'transition';

function useOperation(workspace: WorkspaceSession, runProtected: RunProtected) {
  const operation = useRef<AbortController>(null);
  const [busyMode, setBusyMode] = useState<Exclude<OperationMode, 'transition'>>();
  useEffect(() => () => operation.current?.abort(), []);
  const run = useCallback(async <T,>(
    exchange: (signal: AbortSignal) => Promise<Result<T>>, publish: (result: Result<T>) => void, mode: OperationMode = 'read',
    cancellation?: AbortSignal, onRecoveredVerificationError?: () => void,
  ) => {
    if (operation.current || workspace.controller.signal.aborted || cancellation?.aborted) return;
    const controller = new AbortController();
    const cancel = () => controller.abort();
    cancellation?.addEventListener('abort', cancel, { once: true });
    operation.current = controller;
    if (mode !== 'transition') setBusyMode(mode);
    try {
      await runProtected<Result<T>>(workspace, controller.signal, async signal => {
        const sessionFailure = mode === 'write' ? await checkWorkspaceSession(workspace, signal) : undefined;
        const result = sessionFailure ?? await exchange(signal);
        return result.kind === 'failure' && result.code === 'session_required' ? { sessionRequired: true } : { value: result };
      }, publish, onRecoveredVerificationError);
    } finally {
      cancellation?.removeEventListener('abort', cancel);
      if (operation.current === controller) operation.current = null;
      if (mode !== 'transition' && !workspace.controller.signal.aborted &&
          (!controller.signal.aborted || cancellation?.aborted)) setBusyMode(undefined);
    }
  }, [workspace, runProtected]);
  return { busy: busyMode !== undefined, busyMode, run };
}

const anEmptyResult = async (): Promise<Result<null>> => ({ kind: 'success', value: null });

export function UsersPopup({ target, workspace, runProtected, pendingCreateLogin, close, changed, reportIdentity }: Props) {
  const creating = target.kind === 'create';
  const id = target.kind === 'profile' ? target.id : undefined;
  const self = id === workspace.session.user.id;
  const administrative = target.kind === 'profile' && target.administrative && !self;
  const [profile, setProfile] = useState<UserProfile>();
  const [photo, setPhoto] = useState<string>();
  const [photoUnavailable, setPhotoUnavailable] = useState(false);
  const currentPhoto = useRef<string>(undefined);
  const [readError, setReadError] = useState('');
  const [denied, setDenied] = useState(false);
  const [draft, setDraft] = useState<Draft>(makeDraft);
  const [original, setOriginal] = useState<Draft>(makeDraft);
  const [newAvatar, setNewAvatar] = useState<CroppedAvatar>();
  const [preparing, setPreparing] = useState(false);
  const [editing, setEditing] = useState(false);
  const [confirm, setConfirm] = useState<Confirmation>();
  const [errors, setErrors] = useState<FieldErrors>({});
  const [problem, setProblem] = useState('');
  const [notice, setNotice] = useState('');
  const [loginToCheck, setLoginToCheck] = useState(() => creating ? pendingCreateLogin.current : undefined);
  const [unknownMutation, setUnknownMutation] = useState<Exclude<Mutation, 'create'>>();
  const unknown = loginToCheck ? 'create' : unknownMutation;
  const [unknownDialog, setUnknownDialog] = useState(Boolean(loginToCheck));
  const [lookup, setLookup] = useState<'failed' | 'present' | 'absent'>();
  const [retryAt, setRetryAt] = useState<number>();
  const form = useRef<HTMLFormElement>(null);
  const resetForm = useRef<HTMLFormElement>(null);
  const [newPassword, setNewPassword] = useState('');
  const { busy, busyMode, run } = useOperation(workspace, runProtected);
  const csrf = workspace.session.csrfToken;

  const read = useCallback(async (onRead?: (profile: UserProfile) => void) => {
    if (!id) return;
    await run(async signal => {
      const result = await readProfile(id, signal);
      if (result.kind === 'failure') return result;
      const avatar = result.value.hasAvatar ? await readAvatar(id, signal) : { kind: 'absent' } as const;
      if (avatar.kind === 'session_required') return { kind: 'failure', code: 'session_required' };
      return { kind: 'success', value: { profile: result.value, avatar } };
    }, result => {
      if (result.kind === 'failure') {
        setProfile(undefined);
        setReadError(messageFor(result));
        return;
      }
      const { profile, avatar } = result.value;
      if (currentPhoto.current) URL.revokeObjectURL(currentPhoto.current);
      currentPhoto.current = avatar.kind === 'photo' ? URL.createObjectURL(avatar.blob) : undefined;
      setPhoto(currentPhoto.current);
      setPhotoUnavailable(avatar.kind === 'unavailable');
      setProfile(profile);
      setReadError('');
      if (self) reportIdentity(profile);
      onRead?.(profile);
    });
  }, [id, reportIdentity, run, self]);
  useEffect(() => { void read(); }, [read]);
  useEffect(() => () => { if (currentPhoto.current) URL.revokeObjectURL(currentPhoto.current); }, []);
  useEffect(() => {
    if (!retryAt) return;
    const timer = setTimeout(() => setRetryAt(undefined), Math.min(2_147_483_647, Math.max(0, retryAt - Date.now())));
    return () => clearTimeout(timer);
  }, [retryAt]);
  useEffect(() => {
    if (Object.keys(errors).length || problem) focusError(confirm === 'password' ? resetForm.current : form.current);
  }, [errors, problem, confirm]);

  function guard(publish: () => void) { void run(anEmptyResult, publish, 'transition'); }

  function fail(result: Failure, action: Mutation) {
    if (result.code.endsWith('outcome_unknown')) {
      if (action === 'create') {
        setLoginToCheck(pendingCreateLogin.current);
        setDraft(value => ({ ...value, password: '' }));
      } else {
        setUnknownMutation(action);
      }
      setLookup(undefined);
      setUnknownDialog(true);
      setConfirm(undefined);
      setProblem('');
      if (action === 'password') setNewPassword('');
      return;
    }
    const fields = errorsFrom(result);
    setErrors(fields);
    setProblem(Object.keys(fields).length ? '' : messageFor(result));
    setRetryAt(result.retryAt);
    if (['permission_denied', 'request_rejected', 'csrf_invalid'].includes(result.code)) {
      setDenied(true);
      setEditing(false);
      setConfirm(undefined);
      setNewPassword('');
      if (creating) setDraft(value => ({ ...value, password: '' }));
    }
    if (result.code === 'user_not_found') {
      setProfile(undefined);
      setConfirm(undefined);
      setEditing(false);
      setReadError(messageFor(result));
    }
  }

  function change(field: keyof Draft, value: string) {
    setDraft(current => ({ ...current, [field]: value }));
    if (field !== 'region') setErrors(current => ({ ...current, [field]: undefined }));
    setProblem('');
  }

  function submit() {
    if (busy || preparing || denied || unknown || (!creating && (!editing || !id))) return;
    setProblem('');
    if (creating) {
      const { values, errors } = creation(draft);
      setErrors(errors);
      if (Object.keys(errors).length) return;
      void run(async signal => {
        if (pendingCreateLogin.current) return { kind: 'failure', code: 'outcome_unknown' };
        const lookup = await findCreatedLogin(values.login, signal);
        if (lookup.kind === 'failure') return lookup;
        if (lookup.value) return { kind: 'failure', code: 'login_conflict' };
        const sessionFailure = await checkWorkspaceSession(workspace, signal);
        if (sessionFailure) return sessionFailure;
        // Keep the submitted login even if suspension closes the form before a response can be verified.
        pendingCreateLogin.current = values.login;
        return createUser(values, newAvatar, csrf, signal);
      }, result => {
        if (result.kind === 'success' || !result.code.endsWith('outcome_unknown')) pendingCreateLogin.current = undefined;
        if (result.kind === 'failure') fail(result, 'create');
        else { changed('Пользователь создан.'); close(); }
      }, 'write');
    } else if (id) {
      const { values, errors } = profileChanges(draft, original, self);
      setErrors(errors);
      if (Object.keys(errors).length) return;
      if (!Object.keys(values).length) { guard(() => setEditing(false)); return; }
      void run(signal => saveProfile(id, values, csrf, signal), result => {
        if (result.kind === 'failure') fail(result, 'profile');
        else {
          setProfile(result.value);
          setEditing(false);
          setNotice('Профиль сохранён.');
          if (self) reportIdentity(result.value);
          changed('Профиль сохранён.');
        }
      }, 'write');
    }
  }

  const dirty = Object.keys(draft).some(key => draft[key as keyof Draft] !== original[key as keyof Draft]) || Boolean(newAvatar);
  const editable = Boolean((self || administrative) && !denied && profile && !unknown);
  const available = !busy && !preparing;
  function requestClose(cancelEdit = false) {
    if (!available) return;
    if ((creating || editing) && dirty) setConfirm(cancelEdit ? 'discard-edit' : 'discard-close');
    else if (cancelEdit) guard(() => { setEditing(false); setErrors({}); setProblem(''); });
    else close();
  }
  function dismissConfirm() {
    if (busy) return;
    setConfirm(undefined);
    setNewPassword('');
    setErrors({});
    setProblem('');
  }

  async function mutateAvatar(next?: CroppedAvatar, acceptance?: CropAcceptance) {
    if (!id || !editable || busy || (preparing && !next)) return;
    setProblem('');
    setErrors({});
    let saved = false;
    await run(signal => {
      if (signal.aborted) return Promise.resolve({ kind: 'failure', code: 'session_unconfirmed' } as const);
      acceptance?.accept();
      return saveAvatar(id, next, csrf, signal);
    }, result => {
      if (result.kind === 'failure') {
        if (acceptance && result.code === 'session_unconfirmed') {
          acceptance.verificationFailed();
          return;
        }
        fail(result, 'avatar');
        if (result.fields) setErrors(value => ({ ...value, avatar: value.avatar ?? 'Проверьте выбранное изображение.' }));
        if (!result.code.endsWith('outcome_unknown')) setConfirm(undefined);
      } else {
        saved = true;
        setConfirm(undefined);
        setNotice(next ? 'Аватар сохранён.' : 'Аватар удалён.');
        changed(next ? 'Аватар сохранён.' : 'Аватар удалён.', id);
      }
    }, 'write', acceptance?.signal);
    if (saved && !workspace.controller.signal.aborted) void read();
  }

  function confirmMutation() {
    if (busy || !id || !profile || !editable) return;
    setProblem('');
    if (confirm === 'avatar') void mutateAvatar();
    if (confirm === 'status' && administrative) {
      const status = profile.status === 'active' ? 'disabled' : 'active';
      void run(signal => changeStatus(id, status, csrf, signal), result => {
        if (result.kind === 'failure') fail(result, 'status');
        else {
          setProfile({ ...profile, status: result.value });
          dismissConfirmAfterSuccess('Статус изменён.');
          changed('Статус изменён.');
        }
      }, 'write');
    }
    if (confirm === 'password' && administrative && !retryAt) {
      const error = fieldError('password', { ...draft, password: newPassword });
      setErrors(error ? { password: error } : {});
      if (error) return;
      void run(signal => resetPassword(id, newPassword.normalize('NFC'), csrf, signal), result => {
        if (result.kind === 'failure') fail(result, 'password');
        else dismissConfirmAfterSuccess('Пароль сброшен. Сессия пользователя отозвана.');
      }, 'write');
    }
  }
  function dismissConfirmAfterSuccess(message: string) {
    setConfirm(undefined);
    setNewPassword('');
    setNotice(message);
  }
  function reconcileProfile() {
    void read(profile => {
      const message = 'Отображается текущее состояние. Исход предыдущего запроса не подтверждён.';
      setEditing(false);
      setUnknownMutation(undefined);
      setNotice(message);
      changed(message, profile.id);
    });
  }

  function inspectUnknown() {
    if (!unknown || busy) return;
    if (loginToCheck) {
      void run(signal => findCreatedLogin(loginToCheck, signal), result => {
        setLookup(result.kind === 'failure' ? 'failed' : result.value ? 'present' : 'absent');
      });
    } else if (unknown !== 'password') {
      setUnknownDialog(false);
      reconcileProfile();
    }
  }

  const name = profile ? profile.firstName + ' ' + profile.lastName : '';
  const title = creating ? 'Создание пользователя' : self ? 'Мой профиль' : administrative ? 'Карточка пользователя' : 'Профиль коллеги';
  const confirmTitle = confirm === 'password' ? 'Сбросить пароль' : confirm === 'avatar' ? 'Удалить аватар' :
    confirm === 'status' ? (profile?.status === 'active' ? 'Деактивировать пользователя' : 'Активировать пользователя') : 'Несохранённые изменения';
  const discard = confirm === 'discard-edit' || confirm === 'discard-close';
  const formMode = creating || editing;
  const busyLabel = busyMode === 'crop' ? 'Применяем кадрирование…' : busyMode === 'remove-avatar' ? 'Удаляем аватар…' :
    creating ? 'Создаём пользователя…' : 'Выполняем операцию…';

  return <>
    <UserDialog title={title} close={() => requestClose()} busy={!available} actions={<>
      <Button disabled={!available} onClick={() => requestClose(editing)}>{formMode ? 'Отмена' : 'Закрыть'}</Button>
      {formMode ? <Button variant="primary" type="submit" form="users-profile-form"
        disabled={!available || denied || Boolean(unknown || retryAt)}>{creating ? 'Создать' : 'Сохранить'}</Button>
        : editable && <Button variant="primary" disabled={!available} onClick={() => guard(() => {
          const values = makeDraft(profile);
          setDraft(values);
          setOriginal(values);
          setErrors({});
          setProblem('');
          setEditing(true);
        })}><ProfileIcon kind="edit" />Редактировать</Button>}
    </>}>
      <form ref={form} id="users-profile-form" noValidate onSubmit={event => { event.preventDefault(); submit(); }}>
        {busy && <p role="status">{profile || creating ? busyLabel : 'Загружаем профиль…'}</p>}
        {problem && !confirm && <p className="users-dialog-error" role="alert" data-form-error tabIndex={-1}>{problem}</p>}
        {notice && <p role="status" className="users-dialog-info">{notice}</p>}
        {unknown && !unknownDialog && <p role="status" className="users-dialog-warning">
          Результат предыдущего запроса неизвестен. <Button onClick={() => {
            if (loginToCheck) guard(() => setUnknownDialog(true));
            else setUnknownDialog(true);
          }}>Подробнее</Button>
        </p>}
        {readError && <div role="alert" className="users-dialog-error">{readError}
          {readError !== 'Пользователь не найден.' && <Button disabled={busy} onClick={unknown ? reconcileProfile : () => void read()}>Повторить</Button>}</div>}
        {(creating || profile) && <div className="users-profile-intro">
          <ProfileAvatar profile={profile} url={photo} draft={newAvatar} editable={creating ? !denied && !unknown : editable}
            error={errors.avatar} unavailable={photoUnavailable} busy={busy} onPreparing={setPreparing}
            onCrop={(avatar, acceptance) => creating ? run(anEmptyResult, () => {
              setNewAvatar(avatar);
              setErrors(value => ({ ...value, avatar: undefined }));
              acceptance.accept();
            }, 'crop', acceptance.signal, acceptance.verificationFailed) : mutateAvatar(avatar, acceptance)}
            onRemove={() => {
              if (creating) void run(anEmptyResult, () => setNewAvatar(undefined), 'remove-avatar');
              else guard(() => setConfirm('avatar'));
            }} />
          <div>
            <h3 className={creating ? 'users-avatar-label' : undefined}>{creating ? 'Аватар' : editing ? 'Редактирование профиля' : name}</h3>
            {creating ? <p>Необязательно. JPG, PNG или WebP, до 5 МБ.</p> : profile && <>
              {profile.position && <p>{profile.position}</p>}
              <span className="users-status" data-status={profile.status}>{profile.status === 'active' ? '✓ Активен' : 'Неактивен'}</span>
            </>}
          </div>
        </div>}
        {(creating || profile) && <fieldset className="users-profile-fieldset" disabled={busy || denied || Boolean(loginToCheck)}>
          <ProfileFields profile={profile} draft={formMode ? draft : undefined} creating={creating} self={self}
            errors={errors} onChange={change} />
        </fieldset>}
      </form>
      {profile && administrative && editable && !editing && <section className="users-profile-account">
        <div><h3>Управление учётной записью</h3><p>Статус и пароль изменяются отдельно.</p></div>
        <div><Button disabled={!available} onClick={() => guard(() => { setProblem(''); setConfirm('status'); })}>
          {profile.status === 'active' ? 'Деактивировать' : 'Активировать'}
        </Button><Button disabled={!available} onClick={() => guard(() => { setProblem(''); setConfirm('password'); })}><ProfileIcon kind="lock" />Сбросить пароль</Button></div>
      </section>}
    </UserDialog>
    {confirm && <UserDialog title={confirmTitle} small busy={busy} close={dismissConfirm} actions={<>
      <Button data-dialog-initial-focus disabled={busy} onClick={dismissConfirm}>{discard ? 'Продолжить редактирование' : 'Отмена'}</Button>
      {discard ? <Button variant="primary" onClick={() => {
        if (confirm === 'discard-close') close();
        else guard(() => { setEditing(false); dismissConfirm(); });
      }}>Выйти без сохранения</Button> : <Button variant="primary" disabled={busy || (confirm === 'password' && Boolean(retryAt))}
        type={confirm === 'password' ? 'submit' : 'button'} form={confirm === 'password' ? 'users-reset-form' : undefined}
        onClick={confirm === 'password' ? undefined : confirmMutation}>
        {confirm === 'status' ? (profile?.status === 'active' ? 'Деактивировать' : 'Активировать') :
          confirm === 'avatar' ? 'Удалить' : 'Сбросить пароль'}
      </Button>}
    </>}>
      {discard ? <p>Введённые изменения будут потеряны.</p> : confirm === 'password' ?
        <form ref={resetForm} id="users-reset-form" noValidate onSubmit={event => { event.preventDefault(); confirmMutation(); }}>
          <p>Задайте новый пароль для <strong>{name}</strong>. Действующая сессия будет отозвана.</p>
          <PasswordInput id="users-new-password" label="Новый пароль" value={newPassword} error={errors.password}
            onChange={value => { setNewPassword(value); setErrors({}); setProblem(''); }} />
          {problem && <p className="users-dialog-error" role="alert" data-form-error tabIndex={-1}>{problem}</p>}
        </form> : <p>{confirm === 'avatar' ? <>Фотография пользователя <strong>{name}</strong> будет заменена инициалами.</> :
          profile?.status === 'active' ? <><strong>{name}</strong> потеряет доступ к CRM. Действующая сессия будет отозвана.</>
            : <><strong>{name}</strong> сможет войти в CRM с текущим паролем.</>}</p>}
      {busy && <p role="status">{busyLabel}</p>}
      {problem && confirm !== 'password' && <p className="users-dialog-error" role="alert">{problem}</p>}
    </UserDialog>}
    {unknownDialog && <UserDialog title="Результат операции неизвестен" small close={() => setUnknownDialog(false)} busy={busy}
      actions={<><Button data-dialog-initial-focus onClick={() => setUnknownDialog(false)} disabled={busy}>Закрыть</Button>
        {loginToCheck && (lookup === 'absent' || lookup === 'present') ? <Button variant="primary" disabled={busy} onClick={() => guard(() => {
          pendingCreateLogin.current = undefined;
          setLoginToCheck(undefined);
          setUnknownDialog(false);
          setNotice(lookup === 'present'
            ? 'Запись с точным логином найдена. Исход предыдущего запроса и пароль не подтверждены.'
            : 'Запись с точным логином не найдена. Исход предыдущего запроса не подтверждён.');
        })}>Вернуться к форме</Button>
          : unknown !== 'password' && <Button variant="primary" disabled={busy} onClick={inspectUnknown}>
          {unknown === 'create' ? 'Проверить логин' : 'Обновить профиль'}
        </Button>}</>}>
      <div className="users-dialog-warning" role="alert"><strong>Подтверждение не получено</strong>
        <p>{loginToCheck ? <>Проверьте точный логин <strong>{loginToCheck}</strong> перед новой попыткой.</> : unknown === 'password'
          ? 'У сброса пароля нет проверки результата.' : 'Проверьте актуальные данные профиля перед новым сохранением.'}</p>
      </div>
      {lookup && <p role="status">{lookup === 'failed' ? 'Не удалось проверить логин.'
        : lookup === 'present' ? 'Запись с точным логином найдена. Это не подтверждает исход запроса или пароль.'
          : 'При проверке запись с точным логином не найдена. Это не подтверждает откат запроса.'}</p>}
    </UserDialog>}
  </>;
}
