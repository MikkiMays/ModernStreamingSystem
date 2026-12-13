import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Modal, Slider } from './primitives';
import { cropRect, encodeAvatar, type AvatarCrop, type AvatarLimits } from '../core/avatar';
import { failureText } from '../core/failure';

/** Сторона окошка кадрирования в пикселях страницы. Реальный аватар меньше в четыре раза. */
const STAGE = 256;

/**
 * Выбор кадра для картинки профиля.
 *
 * ЗАЧЕМ. В кружок помещается квадрат, а снимки бывают любой формы — и вырезанный по центру
 * квадрат портрета это чаще всего подбородок и плечо. Здесь показывается ровно то, что
 * увидит комната: круглая рамка, картинку под ней можно двигать и приближать.
 *
 * Картинка не масштабируется в canvas по ходу перетаскивания: пересчитывается только кадр —
 * три числа, — а в маленький квадрат всё сводится один раз, когда человек согласился.
 */
export function AvatarCropper({
  bitmap,
  limits,
  description,
  onCancel,
  onSave,
}: {
  bitmap: ImageBitmap;
  /** Бюджет готовой картинки; не назван — бюджет комнаты (`encodeAvatar`). Хаб Telegram — `hubAvatarLimits`. */
  limits?: AvatarLimits;
  /** Пояснение под заголовком; не названо — «как показать себя комнате». Профиль хаба Telegram — своё. */
  description?: string;
  onCancel: () => void;
  onSave: (avatar: string) => void;
}) {
  const { t } = useTranslation();
  const [crop, setCrop] = useState<AvatarCrop>({ zoom: 1, x: 0.5, y: 0.5 });
  const [error, setError] = useState('');
  /**
   * Холст приходит состоянием, а не ссылкой, и это починка, а не вкусовщина.
   *
   * Диалог показывает содержимое не первым же проходом — окно открывается со своей анимацией,
   * и `<canvas>` появляется в разметке позже. Со ссылкой (`useRef`) рисующий хук успевал
   * сработать раньше: холста ещё нет, рисовать некуда, а зависимости («снимок» и «кадр») с тех
   * пор не менялись — значит, хук больше и не позвали. Выглядело это ровно так, как на это и
   * жаловались: окно кадрирования открывается чёрным, а картинка появляется от первого
   * движения ползунка приближения. Состояние заставляет хук повториться в тот момент, когда
   * холсту наконец есть куда рисовать.
   */
  const [canvas, setCanvas] = useState<HTMLCanvasElement | null>(null);
  const dragging = useRef<{ pointer: number; x: number; y: number } | null>(null);
  // Кадр — это часть исходника; сколько пикселей страницы приходится на один его пиксель,
  // зависит от приближения, и от этого же зависит, насколько «быстро» тянется картинка.
  //
  // Считается по настоящей ширине холста, а не по {@link STAGE}: на узком экране окошко
  // сжимается по месту, и картинка под пальцем уезжала бы быстрее пальца.
  const { side } = cropRect(bitmap.width, bitmap.height, crop);
  const shown = canvas?.clientWidth || STAGE;
  const scale = shown / side;

  useEffect(() => {
    const context = canvas?.getContext('2d');
    if (!canvas || !context) return;
    const { side: source, left, top } = cropRect(bitmap.width, bitmap.height, crop);
    context.clearRect(0, 0, canvas.width, canvas.height);
    context.drawImage(bitmap, left, top, source, source, 0, 0, canvas.width, canvas.height);
  }, [bitmap, canvas, crop]);

  const move = (dx: number, dy: number) =>
    setCrop((current) => ({
      ...current,
      // Тянут картинку, а кадр едет навстречу: иначе движение кажется зеркальным.
      x: Math.min(1, Math.max(0, current.x - dx / scale / bitmap.width)),
      y: Math.min(1, Math.max(0, current.y - dy / scale / bitmap.height)),
    }));

  return (
    <Modal
      open
      onOpenChange={(open) => {
        if (!open) onCancel();
      }}
      title={t(($) => $.avatar.cropper.title)}
      description={description ?? t(($) => $.avatar.cropper.description)}
    >
      <div className="avatar-crop">
        <canvas
          ref={setCanvas}
          width={STAGE}
          height={STAGE}
          className="avatar-crop-stage"
          aria-label={t(($) => $.avatar.cropper.frame)}
          onPointerDown={(e) => {
            dragging.current = { pointer: e.pointerId, x: e.clientX, y: e.clientY };
            e.currentTarget.setPointerCapture(e.pointerId);
          }}
          onPointerMove={(e) => {
            const drag = dragging.current;
            if (!drag || drag.pointer !== e.pointerId) return;
            move(e.clientX - drag.x, e.clientY - drag.y);
            dragging.current = { pointer: e.pointerId, x: e.clientX, y: e.clientY };
          }}
          onPointerUp={() => (dragging.current = null)}
          onPointerCancel={() => (dragging.current = null)}
          // Клавиатура — такой же способ выбрать кадр: шаг в десятую долю кадра.
          tabIndex={0}
          onKeyDown={(e) => {
            const step = shown / 10;
            const by: Record<string, [number, number]> = {
              ArrowLeft: [step, 0],
              ArrowRight: [-step, 0],
              ArrowUp: [0, step],
              ArrowDown: [0, -step],
            };
            const shift = by[e.key];
            if (!shift) return;
            e.preventDefault();
            move(shift[0], shift[1]);
          }}
        />
        <span className="avatar-crop-mask" aria-hidden="true" />
      </div>
      <label className="gain-setting avatar-crop-zoom">
        {t(($) => $.avatar.cropper.zoom, { value: crop.zoom.toFixed(1) })}
        <Slider
          min={100}
          max={400}
          step={1}
          value={Math.round(crop.zoom * 100)}
          aria-label={t(($) => $.avatar.cropper.zoomLabel)}
          onChange={(e) => setCrop((current) => ({ ...current, zoom: Number(e.target.value) / 100 }))}
        />
      </label>
      {error && (
        <p className="form-error" role="alert">
          {error}
        </p>
      )}
      <div className="check-actions">
        <button
          className="button primary"
          onClick={() => {
            try {
              onSave(encodeAvatar(bitmap, crop, limits));
            } catch (problem) {
              setError(failureText(problem, 'profile'));
            }
          }}
        >
          {t(($) => $.avatar.cropper.apply)}
        </button>
        <button className="button ghost" onClick={onCancel}>
          {t(($) => $.avatar.cropper.cancel)}
        </button>
      </div>
    </Modal>
  );
}
