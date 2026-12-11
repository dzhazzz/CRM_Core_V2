import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { Button } from '../../ui/Button';
import { usePreviewUrl } from '../../ui/usePreviewUrl';
import { AvatarArtwork, AvatarCropDialog } from '../initial-setup/AvatarCropDialog';
import { AvatarError, prepareAvatar } from '../initial-setup/avatar-image';
import type { AvatarImage, CroppedAvatar } from '../initial-setup/avatar-image';
import { decodeImage } from './user-profile-api';
import type { UserProfile } from './user-profile-api';

export function ProfileIcon({ kind }: { kind: 'edit' | 'lock' }) {
  return <svg aria-hidden="true" width="16" height="16" viewBox="0 0 16 16" fill="none"
    stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
    {kind === 'edit' ? <path d="M3 10.5 10 3.5a1.4 1.4 0 0 1 2 0l.5.5a1.4 1.4 0 0 1 0 2l-7 7-3 .5.5-3ZM9 4.5l2.5 2.5" />
      : <><rect x="3.5" y="7" width="9" height="6" rx="1" /><path d="M5.5 7V5a2.5 2.5 0 1 1 5 0v2M8 9.5V11" /></>}
  </svg>;
}

export function UserDialog({ title, children, actions, small, close, busy, className }: {
  title: string; children: ReactNode; actions: ReactNode; small?: boolean; close: () => void; busy?: boolean;
  className?: string;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  useLayoutEffect(() => {
    const element = dialog.current;
    element?.showModal();
    element?.querySelector<HTMLElement>('[data-dialog-initial-focus]')?.focus({ preventScroll: true });
    return () => element?.close();
  }, []);
  return <dialog ref={dialog} className={['users-dialog', small && 'users-dialog--small', className].filter(Boolean).join(' ')}
    aria-labelledby={titleId}
    onCancel={event => {
      if (event.target !== event.currentTarget) return;
      event.preventDefault();
      if (!busy) close();
    }}>
    <div className="users-dialog-frame">
      <header className="users-dialog-heading">
        <h2 id={titleId}>{title}</h2>
        <Button variant="quiet" aria-label="Закрыть" disabled={busy} onClick={close}>×</Button>
      </header>
      <div className="users-dialog-body">{children}</div>
      <footer className="users-dialog-actions">{actions}</footer>
    </div>
  </dialog>;
}

const colors = [
  ['#2055BA', '#EAF1FC'], ['#2F7049', '#EAF4EC'], ['#805400', '#FFF3DB'], ['#735097', '#F3EBFA'],
] as const;

export type CropAcceptance = {
  signal: AbortSignal; accept: () => void; verificationFailed: () => void;
};

export function ProfileAvatar({ profile, url, draft, editable, busy, error, unavailable, onCrop, onRemove, onPreparing }: {
  profile?: UserProfile; url?: string; draft?: CroppedAvatar; editable: boolean; busy?: boolean; error?: string;
  unavailable?: boolean; onCrop: (value: CroppedAvatar, acceptance: CropAcceptance) => Promise<void>;
  onRemove: () => void; onPreparing?: (value: boolean) => void;
}) {
  const [menu, setMenu] = useState(false);
  const [candidate, setCandidate] = useState<AvatarImage>();
  const [loading, setLoading] = useState(false);
  const [issue, setIssue] = useState('');
  const [cropError, setCropError] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const tools = useRef<HTMLDivElement>(null);
  const selection = useRef(0);
  const cropAttempt = useRef<AbortController>(null);
  const restoreFocus = useRef(false);
  const currentPreview = usePreviewUrl(draft?.image.preview);
  const exists = Boolean(profile?.hasAvatar || draft);
  const errorId = useId();
  const palette = colors[parseInt(profile?.id.slice(-2) ?? '0', 16) % colors.length];
  const initials = profile ? ([...profile.firstName][0] + [...profile.lastName][0]).toLocaleUpperCase('ru') : '';
  useEffect(() => () => { selection.current++; }, []);
  useEffect(() => {
    if (!candidate && !busy && restoreFocus.current) {
      restoreFocus.current = false;
      trigger.current?.focus();
    }
  }, [candidate, busy]);
  useEffect(() => {
    if (!menu) return;
    tools.current?.querySelector('button')?.focus();
    const dismiss = (event: PointerEvent) => {
      if (event.target instanceof Node && !tools.current?.contains(event.target) && event.target !== trigger.current) setMenu(false);
    };
    document.addEventListener('pointerdown', dismiss);
    return () => document.removeEventListener('pointerdown', dismiss);
  }, [menu]);

  async function load(file: File) {
    const ticket = ++selection.current;
    setIssue('');
    setLoading(true);
    onPreparing?.(true);
    try {
      const prepared = await prepareAvatar(file);
      if (ticket !== selection.current) return;
      await decodeImage(prepared.preview);
      if (ticket === selection.current) setCandidate(prepared);
    } catch (failure) {
      if (ticket === selection.current) {
        setIssue(failure instanceof AvatarError && failure.code === 'invalid_length'
          ? 'Выберите непустой файл размером до 5 МБ.' : 'Выберите статический JPG, PNG или WebP до 16 миллионов пикселей.');
        onPreparing?.(false);
      }
    } finally {
      if (ticket === selection.current) setLoading(false);
    }
  }

  function closeCrop() {
    restoreFocus.current = true;
    setCandidate(undefined);
    setCropError(false);
    onPreparing?.(false);
  }

  return <div className="users-profile-avatar-block">
    <div className="users-profile-avatar-box">
      <div className="users-profile-avatar" style={{ color: palette[0], background: palette[1] }}>
        {draft && currentPreview ? <svg role="img" aria-label="Предпросмотр аватара"
          viewBox={[draft.crop.x, draft.crop.y, draft.crop.size, draft.crop.size].join(' ')}>
          <AvatarArtwork image={draft.image} url={currentPreview} />
        </svg> : url ? <img alt="Аватар" src={url} /> : profile ? initials : <svg aria-hidden="true" viewBox="0 0 32 32"
          fill="none" stroke="currentColor" strokeWidth="1.5"><circle cx="16" cy="11" r="5" /><path d="M7 26v-2a6 6 0 0 1 6-6h6a6 6 0 0 1 6 6v2" /></svg>}
      </div>
      {editable && <>
        <input ref={input} hidden type="file" disabled={loading || busy} accept="image/jpeg,image/png,image/webp,.jpg,.jpeg,.png,.webp"
          onChange={event => {
            const file = event.currentTarget.files?.[0];
            event.currentTarget.value = '';
            if (file) void load(file);
          }} />
        <Button ref={trigger} aria-label="Действия с аватаром" aria-expanded={menu} disabled={loading || busy}
          aria-invalid={Boolean(error || issue) || undefined} aria-describedby={error || issue ? errorId : undefined}
          onClick={() => setMenu(!menu)}>⋯</Button>
        {menu && <div ref={tools} className="users-avatar-menu" role="group" aria-label="Действия с аватаром"
          onKeyDown={event => {
            if (event.key !== 'Escape') return;
            event.preventDefault();
            event.stopPropagation();
            setMenu(false);
            trigger.current?.focus();
          }}>
          <Button variant="quiet" disabled={loading || busy} onClick={() => {
            setMenu(false);
            trigger.current?.focus();
            input.current?.click();
          }}>{exists ? 'Изменить' : 'Загрузить'}</Button>
          {exists && <Button variant="quiet" disabled={loading || busy} onClick={() => {
            setMenu(false);
            trigger.current?.focus();
            onRemove();
          }}>Удалить</Button>}
        </div>}
      </>}
    </div>
    {loading && <span role="status">Загружаем изображение…</span>}
    {unavailable && <span role="status">Фотография временно недоступна.</span>}
    {(error || issue) && <span id={errorId} className="field-error" role="alert">{issue || error}</span>}
    {candidate && <AvatarCropDialog image={candidate} busy={busy}
      error={cropError ? 'Не удалось проверить сессию. Примените кадр повторно.' : undefined}
      onCancel={() => { cropAttempt.current?.abort(); closeCrop(); }}
      onApply={async crop => {
        if (busy || cropAttempt.current) return;
        const attempt = new AbortController();
        cropAttempt.current = attempt;
        setCropError(false);
        try {
          await onCrop({ image: candidate, crop }, {
            signal: attempt.signal,
            accept: () => { cropAttempt.current = null; closeCrop(); },
            verificationFailed: () => setCropError(true),
          });
        } finally {
          if (cropAttempt.current === attempt) cropAttempt.current = null;
        }
      }} />}
  </div>;
}
