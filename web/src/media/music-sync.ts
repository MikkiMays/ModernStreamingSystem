import type { MusicClock } from '../core/services';

/**
 * Синхронизация локального плеера музыки с общими часами — чистая арифметика, без DOM и без часов
 * машины: текущее время сервера, место плеера и задержка вывода приходят параметрами. Плеер
 * (`music-player.ts`) раз в четверть секунды спрашивает `planSync` и делает то, что тот ответил.
 */

/** Расхождение до 8 мс не трогаем: оно меньше шага, с которым браузер отчитывается о своём месте. */
export const SYNC_QUIET_S = 0.008;
/** Дальше четверти секунды скоростью не догоняют (на 2 % это 12 с и больше) — перемотка. */
export const SYNC_SEEK_S = 0.25;
/** Доля расхождения, уходящая в скорость: 30 мс — это 1,5 %. */
export const RATE_GAIN = 0.5;
/** Потолок подстройки: сдвиг тона до 2 % на секунду-другую не слышен. */
export const RATE_LIMIT = 0.02;

type Timing = Pick<MusicClock, 'position' | 'anchor' | 'paused'>;

/**
 * Какое место трека (с) должно звучать в момент `serverNow` (мс по часам службы). То же считает служба
 * (`playback.expected`): на паузе — `position`, иначе `position` плюс прошедшее с `anchor`. До `anchor`
 * место меньше `position`, у трека с начала — отрицательное: он ещё не начался.
 */
export function expectedPosition(clock: Timing, serverNow: number): number {
  if (clock.paused) return clock.position;
  return clock.position + (serverNow - clock.anchor) / 1000;
}

/**
 * Место для показа — зажато в `[0, duration]`. Длительность может быть ещё не известна (`NaN` у
 * `<audio>` до метаданных) — тогда сверху не зажимаем; часы без числа — ноль, а не `NaN` на экране.
 */
export function clockPosition(clock: Timing, serverNow: number, duration: number): number {
  const expected = expectedPosition(clock, serverNow);
  if (!Number.isFinite(expected)) return 0;
  const end = Number.isNaN(duration) ? Number.POSITIVE_INFINITY : Math.max(0, duration);
  return Math.min(end, Math.max(0, expected));
}

export type SyncAction = { kind: 'none' } | { kind: 'rate'; rate: number } | { kind: 'seek'; to: number };

/** Задержка и цена перемотки — неотрицательные секунды; чего браузер не сообщил или сообщил вздор — ноль. */
const seconds = (value: number) => (Number.isFinite(value) && value > 0 ? value : 0);

/**
 * Что сделать плееру, который должен играть: `expected` — общее место сейчас, `currentTime` — место
 * элемента, `outputLatency` — сколько звук идёт от элемента до динамика, `seekCost` — сколько занимает
 * сама перемотка.
 *
 * - стоит или ушёл дальше `SYNC_SEEK_S` — перемотка туда, где общее место окажется, когда она
 *   закончится и звук дойдёт до динамика;
 * - разошёлся больше `SYNC_QUIET_S` — скорость: опережает — медленнее, отстаёт — быстрее, не дальше
 *   `RATE_LIMIT`;
 * - иначе `none`: плеер ставит скорость 1.
 *
 * Пороги строгие: ровно на пороге действует более мягкая ступень. Памяти у функции нет — зазора между
 * «начать подстройку» и «закончить» нет тоже: скорость у порога тишины отличается от единицы на 0,4 %,
 * и дребезг вокруг него не слышен.
 *
 * Паузу и ожидание до `anchor` решает плеер — по часам, а не по этому ответу: функция не знает, пора ли
 * играть. Она лишь не отвечает вздором: место без числа — `none` (плеер не трогаем), а перемотка не
 * уходит раньше начала файла.
 */
export function planSync(input: {
  expected: number;
  currentTime: number;
  outputLatency: number;
  playing: boolean;
  seekCost: number;
}): SyncAction {
  const { expected, currentTime, playing } = input;
  if (!Number.isFinite(expected) || !Number.isFinite(currentTime)) return { kind: 'none' };
  const latency = seconds(input.outputLatency);
  const drift = currentTime - expected - latency;
  if (!playing || Math.abs(drift) > SYNC_SEEK_S)
    return { kind: 'seek', to: Math.max(0, expected + latency + seconds(input.seekCost)) };
  if (Math.abs(drift) > SYNC_QUIET_S)
    return { kind: 'rate', rate: 1 - Math.min(RATE_LIMIT, Math.max(-RATE_LIMIT, drift * RATE_GAIN)) };
  return { kind: 'none' };
}

/**
 * Громкость локальной музыки — та же, что была бы у живой дорожки бота (`AudioLayer`, `ui/Stage.tsx`):
 * личный ползунок участника «Музыка» поверх общей громкости, «не слышу никого» — тишина. Негодное
 * число (`NaN`, минус) — тишина: узел усиления такого не принимает.
 */
export function musicGain(
  volumes: Record<string, number>,
  participantId: string | null,
  deafened: boolean,
  outputVolume: number,
): number {
  if (deafened) return 0;
  const own = participantId === null ? 1 : (volumes[participantId] ?? 1);
  const gain = (own * outputVolume) / 100;
  return Number.isFinite(gain) && gain > 0 ? gain : 0;
}
