import { useEffect, useRef, useState } from 'react';
import type { PointerEvent, SVGProps } from 'react';
import { Button } from '../../ui/Button';
import { usePreviewUrl } from '../../ui/usePreviewUrl';
import { centerCrop, orientationTransform, quantizeCrop } from './avatar-image';
import type { AvatarImage, Crop } from './avatar-image';

export function AvatarArtwork({ image, url }: { image: AvatarImage; url: string }) {
  return <image href={url} width={image.rawWidth} height={image.rawHeight} preserveAspectRatio="none"
    transform={orientationTransform(image.orientation, image.rawWidth, image.rawHeight)} />;
}

type Props = {
  image: AvatarImage; onApply: (crop: Crop) => void; onCancel: () => void;
  busy?: boolean; error?: string;
};

export function AvatarCropDialog({ image, onApply, onCancel, busy = false, error }: Props) {
  const [crop, setCrop] = useState(() => centerCrop(image));
  const [zoom, setZoom] = useState(100);
  const dialog = useRef<HTMLDialogElement>(null);
  const drag = useRef<{ element: SVGSVGElement; pointerId: number; x: number; y: number; crop: Crop; pixelsPerCssPixel: number } | null>(null);
  const url = usePreviewUrl(image.preview);
  const originalSide = Math.min(image.width, image.height);
  const maxZoom = Math.min(800, originalSide * 100);
  const { x, y, size } = crop;
  const margin = size / 9;
  const viewportSide = size + 2 * margin;

  useEffect(() => {
    const element = dialog.current!;
    element.showModal();
    return () => element.close();
  }, []);

  function changeZoom(value: number) {
    if (busy) return;
    const nextSide = originalSide * 100 / value;
    setZoom(value);
    setCrop(current => quantizeCrop(image, current.x + (current.size - Math.round(nextSide)) / 2,
      current.y + (current.size - Math.round(nextSide)) / 2, nextSide));
  }

  function startDrag(event: PointerEvent<SVGSVGElement>) {
    if (busy || !event.isPrimary || event.button !== 0) return;
    const element = event.currentTarget;
    element.setPointerCapture(event.pointerId);
    drag.current = { element, pointerId: event.pointerId, x: event.clientX, y: event.clientY, crop,
      pixelsPerCssPixel: viewportSide / element.getBoundingClientRect().width };
  }

  function moveDrag(event: PointerEvent<SVGSVGElement>) {
    const start = drag.current;
    if (busy || !start || start.pointerId !== event.pointerId) return;
    setCrop(quantizeCrop(image, start.crop.x - (event.clientX - start.x) * start.pixelsPerCssPixel,
      start.crop.y - (event.clientY - start.y) * start.pixelsPerCssPixel, start.crop.size));
  }

  const scene: SVGProps<SVGSVGElement> = {
    viewBox: `${x - margin} ${y - margin} ${viewportSide} ${viewportSide}`,
    onPointerDown: startDrag,
    onPointerMove: moveDrag,
    onLostPointerCapture: () => { drag.current = null; },
    onKeyDown: event => {
      const directions: Record<string, [number, number]> = { ArrowLeft: [1, 0], ArrowRight: [-1, 0],
        ArrowUp: [0, 1], ArrowDown: [0, -1] };
      const direction = directions[event.key];
      if (!direction) return;
      event.preventDefault();
      if (busy) return;
      const increment = event.shiftKey ? Math.max(1, Math.round(size / 20)) : 1;
      setCrop(current => quantizeCrop(image, current.x + increment * direction[0],
        current.y + increment * direction[1], current.size));
    },
  };

  function apply() {
    if (busy || !url) return;
    const active = drag.current;
    drag.current = null;
    if (active?.element.hasPointerCapture(active.pointerId)) active.element.releasePointerCapture(active.pointerId);
    onApply(crop);
  }

  return <dialog ref={dialog} className="setup-crop-dialog" aria-labelledby="setup-crop-title"
    onCancel={event => { event.preventDefault(); onCancel(); }}>
    <div className="setup-crop-header">
      <h2 id="setup-crop-title">Кадрирование аватара</h2>
      <Button aria-label="Закрыть окно кадрирования" onClick={onCancel}>
        <svg aria-hidden="true" width="16" height="16" viewBox="0 0 16 16">
          <path d="m4 4 8 8m0-8-8 8" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
        </svg>
      </Button>
    </div>
    <div className="setup-crop-body">
      <svg {...scene} className="setup-crop-scene" tabIndex={busy ? -1 : 0} role="group" aria-disabled={busy || undefined}
        aria-label="Положение изображения. Используйте клавиши со стрелками, чтобы его переместить.">
        {url && <AvatarArtwork image={image} url={url} />}
        <path fill="black" opacity=".58" fillRule="evenodd"
          d={`M${x - margin} ${y - margin}h${viewportSide}v${viewportSide}h${-viewportSide}Z M${x} ${y}h${size}v${size}h${-size}Z`} />
        <rect x={x} y={y} width={size} height={size} className="setup-crop-frame" vectorEffect="non-scaling-stroke" />
        {[1 / 3, 2 / 3].map(third => <path key={third} className="setup-crop-grid" vectorEffect="non-scaling-stroke"
          d={`M${x + size * third} ${y}v${size} M${x} ${y + size * third}h${size}`} />)}
      </svg>
      <div className="setup-crop-scale">
        <span aria-hidden="true">−</span>
        <input type="range" aria-label="Масштаб изображения" aria-valuetext={`${zoom}%`}
          min={100} max={maxZoom} step={1} value={zoom} disabled={busy || maxZoom === 100}
          onChange={event => changeZoom(event.currentTarget.valueAsNumber)} />
        <span aria-hidden="true">+</span>
        <output aria-hidden="true">{zoom}%</output>
      </div>
      {busy ? <p role="status">Применяем кадрирование…</p> :
        error ? <p className="field-error" role="alert">{error}</p> : <p>Переместите изображение и настройте масштаб</p>}
    </div>
    <div className="actions setup-crop-actions">
      <Button onClick={onCancel}>Отмена</Button>
      <Button variant="primary" onClick={apply} disabled={busy || !url}>Применить</Button>
    </div>
  </dialog>;
}
