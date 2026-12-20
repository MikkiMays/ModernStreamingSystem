import { useTranslation } from 'react-i18next';
import type { Meeting } from '../core/meeting';
import { Store } from '../core/store';
import { useStore } from './primitives';
import './own-camera-chip.css';

const QUIET = new Store<{ healing: boolean; backgroundOff: boolean; starving?: boolean }>({
  healing: false,
  backgroundOff: false,
});

/**
 * Метка на своей плитке (R189, И6): «Камера переподключается…», пока сторож камеры лечит захват, и
 * «Фон отключён», когда конвейер фона снят ради живой камеры. Только у себя и только метка — не плашка:
 * зрителям об этом не говорится, а кнопка камеры остаётся «включена». Отдельный компонент, чтобы
 * отрисовка видео на сцене (`Stage.tsx`) от него не зависела.
 *
 * С 20.12.2026 (К4) — ещё «Камера на паузе: не хватает связи»: кадры стоят, потому что кодировщику не дали полосы
 * (`CameraGuard`, `starving`). Своё превью при этом живое, и без метки человек не узнал бы, что у остальных его
 * картинка стоит; зрителям причину говорит ядро (`cameraHold`). Лечение камеры главнее, снятый фон — младше.
 */
export function OwnCameraChip({ meeting }: { meeting: Pick<Meeting, 'media'> }) {
  const { t } = useTranslation();
  const note = useStore(meeting.media.cameraNote ?? QUIET);
  const kind = note.healing
    ? 'healing'
    : note.starving
      ? 'starving'
      : note.backgroundOff
        ? 'background'
        : null;
  if (!kind) return null;
  return (
    <div className="own-camera-chip" role="status" data-kind={kind}>
      {kind === 'healing'
        ? t(($) => $.stage.cameraHealing)
        : kind === 'starving'
          ? t(($) => $.stage.cameraStarving)
          : t(($) => $.stage.backgroundOff)}
    </div>
  );
}
