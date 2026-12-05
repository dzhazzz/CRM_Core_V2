import { useEffect, useRef, useState } from 'react';
import { Button } from '../../ui/Button';
import { usePreviewUrl } from '../../ui/usePreviewUrl';
import { AvatarArtwork, AvatarCropDialog } from './AvatarCropDialog';
import { AvatarError, prepareAvatar } from './avatar-image';
import type { AvatarImage, CroppedAvatar } from './avatar-image';

type Props = { value?: CroppedAvatar; error?: string; onChange: (value?: CroppedAvatar) => void; onLoading: (busy: boolean) => void };

async function decodePreview(preview: Blob) {
  const url = URL.createObjectURL(preview);
  try {
    const image = new Image();
    image.src = url;
    await image.decode();
  } finally {
    URL.revokeObjectURL(url);
  }
}

export function AvatarField({ value, error, onChange, onLoading }: Props) {
  const [candidate, setCandidate] = useState<AvatarImage>();
  const [loading, setLoading] = useState(false);
  const [issue, setIssue] = useState<string>();
  const picker = useRef<HTMLInputElement>(null);
  const choose = useRef<HTMLButtonElement>(null);
  const selection = useRef(0);
  const url = usePreviewUrl(value?.image.preview);
  const describedBy = `setup-avatar-hint${issue || error ? ' setup-avatar-error' : ''}`;
  useEffect(() => () => { selection.current++; onLoading(false); }, [onLoading]);

  async function load(file: File) {
    const request = ++selection.current;
    setLoading(true);
    onLoading(true);
    setIssue(undefined);
    try {
      const image = await prepareAvatar(file);
      if (selection.current !== request) return;
      await decodePreview(image.preview);
      if (selection.current === request) setCandidate(image);
    } catch (failure) {
      if (selection.current === request) setIssue(failure instanceof AvatarError && failure.code === 'invalid_length'
        ? 'Выберите непустой файл размером до 5 МБ.'
        : 'Не удалось прочитать изображение. Выберите статический JPG, PNG или WebP до 16 миллионов пикселей.');
    } finally {
      if (selection.current === request) {
        setLoading(false);
        onLoading(false);
      }
    }
  }

  function dismiss() {
    setCandidate(undefined);
    requestAnimationFrame(() => choose.current?.focus());
  }

  return <section className="setup-form-group" aria-labelledby="setup-avatar-title">
    <h2 id="setup-avatar-title">Аватар</h2>
    <div className="setup-avatar-field" aria-busy={loading}>
      <div className="setup-avatar-preview">
        {value && url ? <svg role="img" aria-label="Предпросмотр аватара"
          viewBox={`${value.crop.x} ${value.crop.y} ${value.crop.size} ${value.crop.size}`}>
          <AvatarArtwork image={value.image} url={url} />
        </svg> : <svg aria-hidden="true" viewBox="0 0 32 32" fill="none">
          <circle cx="16" cy="11" r="5" stroke="currentColor" strokeWidth="1.5" />
          <path d="M7 26v-2a6 6 0 0 1 6-6h6a6 6 0 0 1 6 6v2" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
        </svg>}
      </div>
      <input type="file" ref={picker} hidden accept="image/jpeg,image/png,image/webp,.jpg,.jpeg,.png,.webp"
        onChange={event => {
          const file = event.currentTarget.files?.[0];
          event.currentTarget.value = '';
          if (file) void load(file);
        }} />
      <div className="setup-avatar-actions">
        <Button id="avatar" ref={choose} aria-describedby={describedBy} aria-invalid={error ? true : undefined}
          disabled={loading} onClick={() => picker.current?.click()}>
          {value ? 'Заменить' : 'Выбрать изображение'}
        </Button>
        {value && <Button disabled={loading} onClick={() => {
          setIssue(undefined);
          onChange();
          choose.current?.focus();
        }}>Удалить</Button>}
      </div>
      <p id="setup-avatar-hint">JPG, PNG, WebP. До 5 МБ.</p>
      {(issue || error) && <p id="setup-avatar-error" className="field-error" role="alert">{issue ?? error}</p>}
    </div>
    {candidate && <AvatarCropDialog image={candidate} onCancel={dismiss} onApply={crop => {
      onChange({ image: candidate, crop });
      dismiss();
    }} />}
  </section>;
}
