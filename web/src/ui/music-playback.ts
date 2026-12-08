/**
 * Счёт времени и предсказание нажатий для музыкальной панели — без React и без сети.
 *
 * Панель раньше держала всё это внутри одного компонента на шестьсот строк: и разметку, и
 * арифметику позиции, и правила, по которым нажатие показывается до ответа сервера. Проверить
 * можно было только глазами. Здесь остались ровно те части, которые можно спросить напрямую.
 */

import type { MusicClock, MusicSource, MusicState, MusicTrack } from '../core/services';
import { clockPosition } from '../media/music-sync';

/** Источники, которые панель предлагает. `telegram` из `MusicSource` — нет: музыки из беседы больше нет. */
export const MUSIC_SOURCES: MusicSource[] = ['upload', 'yandex', 'youtube', 'soundcloud'];

/** Минуты и секунды. Отрицательное и дробное приводится к тому, что можно показать. */
export function formatDuration(value: number) {
  const seconds = Math.max(0, Math.floor(value));
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;
}

/** Источники, которые сервер и правда предлагает, в порядке, понятном человеку. */
export function offeredSources(offered: string[] | undefined): MusicSource[] {
  const known = (offered ?? MUSIC_SOURCES).filter((value): value is MusicSource =>
    (MUSIC_SOURCES as string[]).includes(value),
  );
  return MUSIC_SOURCES.filter((source) => known.includes(source));
}

/**
 * Что показывать: ответ сервера или ещё не подтверждённое нажатие.
 *
 * Каждое состояние несёт номер ревизии, поэтому таймеры не нужны. Предсказание живёт ровно
 * до первого состояния новее того, из которого оно было построено, — им может оказаться и
 * ответ на саму команду, и очередной опрос.
 */
export interface Foresight {
  base: number;
  patch: Partial<MusicState>;
}

export function foresee(served: MusicState | undefined, foresight: Foresight | null) {
  if (!served) return undefined;
  if (!foresight || served.revision > foresight.base) return served;
  const next = { ...served, ...foresight.patch };
  // Часы службы (`clock`) о нажатии ещё не знают — до ответа игла идёт по часам нажатия. Другое место или
  // другой трек (перемотка, «следующий», «назад») — стоящие часы на нём: служба поставит туда же `position` и
  // до своего `anchor` будет стоять (`needlePosition`), поэтому игла не прыгает ни на нажатии, ни на ответе.
  // «Пауза» — часов нет: где игла встанет, знает только отсчёт без часов (`legacyNeedle`). «Продолжить» —
  // прежние часы паузы: до старта стоять на её месте. Очередь и повтор иглу не двигают — часы те же.
  const track = next.queue[0];
  if (next.position !== served.position || track?.id !== served.queue[0]?.id)
    return { ...next, clock: track ? standing(track.id, next.position) : null };
  if (next.paused && !served.paused) return { ...next, clock: null };
  return next;
}

/** Часы, которые стоят на месте `position` трека: на паузе место от времени не зависит. */
const standing = (trackId: string, position: number): MusicClock => ({
  trackId,
  position,
  anchor: 0,
  paused: true,
  url: null,
  next: null,
});

export function foresightSpent(served: MusicState | undefined, foresight: Foresight | null) {
  return !!foresight && !!served && served.revision > foresight.base;
}

/**
 * Где игла сейчас: последняя известная позиция плюс то, что прошло с тех пор.
 *
 * `behindMs` — на сколько мы слышим музыку позже, чем её отправил издатель (запас буфера приёма,
 * `MediaSession.musicPlayoutMs`, R03): позиция службы — время отправки, а игла должна совпадать со
 * звуком у этого человека. На паузе звука нет — вычитать нечего; раньше нуля игла не уходит.
 */
export function playbackPosition(
  anchor: { position: number; at: number },
  now: number,
  playing: boolean,
  limit: number,
  behindMs = 0,
) {
  if (!playing) return Math.min(limit, anchor.position);
  const moved = Math.max(0, now - anchor.at) / 1000;
  return Math.min(limit, Math.max(0, anchor.position + moved - behindMs / 1000));
}

/**
 * Отсчёт иглы без часов: место `position` в момент `at` (мс, `Date.now()`) и идёт ли оно дальше (`moving`).
 * `heard` — это уже слышимое место (показанная игла или часы службы), запас буфера из него не вычитается.
 * `served` и `trackId` — позиция службы и трек, от которых отсчёт взят: их смена начинает его заново.
 */
export interface NeedleAnchor {
  served: number;
  trackId: string | undefined;
  position: number;
  at: number;
  moving: boolean;
  heard: boolean;
}

/**
 * Игла без часов на этот кадр и отсчёт для следующего (`playbackPosition`). Новая позиция службы или другой трек
 * (ответ, нажатие) — отсчёт от них. Звук встал или пошёл (пауза до ответа службы, голод издателя, подгрузка) —
 * от того места, что игла показывала в этот миг. Иначе с долгим опросом, где позиции из ответа бывает и 20 с,
 * нажатие «пауза» отбрасывало бы иглу назад, а продолжение после долгой паузы — вперёд на всю паузу.
 */
export function legacyNeedle(
  previous: NeedleAnchor | null,
  input: {
    served: number;
    trackId: string | undefined;
    playing: boolean;
    now: number;
    limit: number;
    behindMs: number;
  },
): { anchor: NeedleAnchor; position: number } {
  const { served, trackId, playing, now, limit, behindMs } = input;
  const shown = (anchor: NeedleAnchor, moving: boolean) =>
    playbackPosition(anchor, now, moving, limit, moving && !anchor.heard ? behindMs : 0);
  let anchor: NeedleAnchor;
  if (!previous || previous.served !== served || previous.trackId !== trackId)
    anchor = { served, trackId, position: served, at: now, moving: playing, heard: false };
  else if (previous.moving !== playing)
    anchor = {
      ...previous,
      position: shown(previous, previous.moving),
      at: now,
      moving: playing,
      heard: previous.heard || previous.moving,
    };
  else anchor = previous;
  return { anchor, position: shown(anchor, playing) };
}

/**
 * Игла стоит по часам службы: отсчёт без часов продолжит от этого места, если часы снимет нажатие (`foresee`), —
 * без скачка к позиции из последнего ответа.
 */
export function followClock(
  anchor: NeedleAnchor,
  position: number,
  now: number,
  moving: boolean,
): NeedleAnchor {
  return { ...anchor, position, at: now, moving, heard: true };
}

/**
 * Где игла по общим часам службы (`MusicState.clock`, `core/server-clock.ts`): одно место у всех слушателей —
 * и у тех, кто играет файл с устройства, и у живой дорожки бота (там это приближение в пределах полсекунды:
 * издатель стартует по тем же часам). `serverNow` — время службы, мс; `null` — часы не сверены или служба их
 * не знает (404 на `/services/time`). Часов нет, они не сверены или они другого трека (очередь уже ушла
 * дальше) — `legacy`, прежний расчёт по позиции издателя (`playbackPosition`).
 */
export function needlePosition(state: MusicState, serverNow: number | null, legacy: number): number {
  const clock = state.clock;
  const current = state.queue[0];
  if (!clock || serverNow === null || clock.trackId !== current?.id) return legacy;
  // Старт служба назначает на `LEAD_MS` вперёд, и до `anchor` все стоят на `position` (`playback.settle`):
  // место раньше него было бы скачком иглы назад после своей же перемотки или «продолжить».
  const at = clock.paused ? serverNow : Math.max(serverNow, clock.anchor);
  return clockPosition(clock, at, current.duration);
}

/** После скольких секунд трека «назад» начинает его сначала, а не возвращает предыдущий. */
export const RESTART_AFTER = 3;

/**
 * Предсказание «назад» (R44, DECISIONS Р-14): дольше трёх секунд — тот же трек с начала. Иначе служба
 * вернёт предыдущий из своей истории, а какой он — знает только она: ждём её ответа.
 */
export function afterPrevious(position: number): Partial<MusicState> | undefined {
  return position > RESTART_AFTER ? { position: 0 } : undefined;
}

/** Очередь после «следующий трек»: с повтором он уходит в конец, без — насовсем. */
export function afterSkip(state: MusicState): Partial<MusicState> {
  return {
    queue: state.repeat ? [...state.queue.slice(1), ...state.queue.slice(0, 1)] : state.queue.slice(1),
    position: 0,
  };
}

/** Очередь после «поставить следующим»: трек встаёт сразу за тем, что играет. */
export function afterPromote(state: MusicState, track: MusicTrack): Partial<MusicState> {
  const rest = state.queue.filter((t) => t.id !== track.id);
  return { queue: [...rest.slice(0, 1), track, ...rest.slice(1)] };
}

/** Очередь после «убрать трек». Позиция обнуляется, только если убрали текущий. */
export function afterRemove(state: MusicState, trackId: string): Partial<MusicState> {
  return {
    queue: state.queue.filter((t) => t.id !== trackId),
    position: state.queue[0]?.id === trackId ? 0 : state.position,
  };
}

/**
 * Очередь после «переставить» (перетаскивание, стрелки на ручке): трек встаёт на место `index`.
 * Первое место — играющий трек, поэтому не раньше второго; дальше конца — в конец. Так же считает
 * служба (`music.py`, команда `move`), и предсказание совпадает с ответом.
 */
export function afterMove(state: MusicState, trackId: string, index: number): Partial<MusicState> {
  const from = state.queue.findIndex((t) => t.id === trackId);
  if (from < 1) return {};
  const rest = state.queue.filter((t) => t.id !== trackId);
  const to = Math.min(Math.max(1, index), rest.length);
  return { queue: [...rest.slice(0, to), state.queue[from]!, ...rest.slice(to)] };
}

/**
 * Куда встанет перетаскиваемый трек: сколько строк очереди (кроме него самого) выше указателя.
 * `middles` — середины этих строк по вертикали, сверху вниз; первая — играющий трек.
 */
export function dropIndex(middles: number[], y: number): number {
  return Math.max(1, middles.filter((middle) => middle < y).length);
}

/** Что в поле «Найти трек или вставить ссылку»: запрос, ссылка площадки или чужая ссылка. */
export type MusicQuery =
  | { kind: 'empty' }
  | { kind: 'text'; text: string }
  | { kind: 'link'; source: 'youtube' | 'soundcloud' | 'yandex'; url: string }
  | { kind: 'foreign' };

const LINK_SOURCES: [RegExp, 'youtube' | 'soundcloud' | 'yandex'][] = [
  [/^(?:(?:www|m|music)\.)?youtube\.com$|^(?:www\.)?youtu\.be$/, 'youtube'],
  [/^(?:(?:www|m)\.)?soundcloud\.com$/, 'soundcloud'],
  [/^music\.yandex\.(?:ru|com|kz|by|uz)$/, 'yandex'],
];

/**
 * Подсказка интерфейсу, а не проверка: какую ссылку открыть каким путём, решает служба. Здесь — только
 * чтобы ссылка не уходила в поиск как текст, а чужая ссылка получала ответ сразу, без запроса.
 */
export function classifyQuery(value: string): MusicQuery {
  const text = value.trim().replace(/\s+/g, ' ');
  if (!text) return { kind: 'empty' };
  if (!/^https?:\/\//i.test(text)) return { kind: 'text', text };
  let host: string;
  try {
    host = new URL(text).hostname.toLowerCase();
  } catch {
    return { kind: 'foreign' };
  }
  const found = LINK_SOURCES.find(([pattern]) => pattern.test(host));
  return found ? { kind: 'link', source: found[1], url: text } : { kind: 'foreign' };
}
