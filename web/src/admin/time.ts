/**
 * Время пульта. Окна работ задаются по Москве (пояс продукта и людей; UTC+3 без перехода на летнее время с 2014
 * года), а смотрящему рядом показывается и его местное время. Ядро получает ISO-8601 со смещением `+03:00`.
 */
export const MOSCOW_OFFSET_MIN = 180;
export const MOSCOW_ZONE = 'Europe/Moscow';
export const WINDOW_MAX_MIN = 6 * 60;

export type Wall = { day: string; time: string };

const DAY = /^(\d{4})-(\d{2})-(\d{2})$/;
const TIME = /^([01]?\d|2[0-3])[:.]?([0-5]\d)$/;

/** «4:00», «0400», «04.00» → «04:00»; не время — `null`. */
export function normalizeTime(value: string): string | null {
  const match = TIME.exec(value.trim());
  if (!match) return null;
  return `${match[1]!.padStart(2, '0')}:${match[2]}`;
}

/** Московские дата и время → момент (мс); неверный ввод — `null`. */
export function fromMoscow({ day, time }: Wall): number | null {
  const d = DAY.exec(day);
  const hm = normalizeTime(time);
  if (!d || !hm) return null;
  const [h, m] = hm.split(':').map(Number) as [number, number];
  const utc = Date.UTC(Number(d[1]), Number(d[2]) - 1, Number(d[3]), h, m) - MOSCOW_OFFSET_MIN * 60_000;
  // 31 февраля и прочие несуществующие даты Date.UTC молча переносит — их отвергаем.
  const back = toMoscow(utc);
  return back.day === day ? utc : null;
}

/** Момент → московские дата `ГГГГ-ММ-ДД` и время `ЧЧ:ММ`. */
export function toMoscow(ms: number): Wall {
  const shifted = new Date(ms + MOSCOW_OFFSET_MIN * 60_000).toISOString();
  return { day: shifted.slice(0, 10), time: shifted.slice(11, 16) };
}

/** ISO-8601 со смещением Москвы — так окно уходит в ядро: `2026-12-07T04:00:00+03:00`. */
export function moscowIso(ms: number): string {
  const { day, time } = toMoscow(ms);
  return `${day}T${time}:00+03:00`;
}

/** Момент для человека: «7 дек., 04:00» в заданном поясе (по умолчанию — московском). */
export function wallText(ms: number, zone: string = MOSCOW_ZONE): string {
  return new Date(ms).toLocaleString('ru-RU', {
    timeZone: zone,
    day: 'numeric',
    month: 'short',
    hour: '2-digit',
    minute: '2-digit',
  });
}

/** Пояс смотрящего; если он и есть московский (или совпадает с ним по смещению) — `null`: второй строки не надо. */
export function localZone(now = Date.now()): string | null {
  let zone: string;
  try {
    zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  } catch {
    return null;
  }
  if (!zone || zone === MOSCOW_ZONE) return null;
  return -new Date(now).getTimezoneOffset() === MOSCOW_OFFSET_MIN ? null : zone;
}

/** Округлить вверх до 5 минут: начало «через 15 минут» не бывает «в 14:07». */
export function roundUp5(ms: number): number {
  const step = 5 * 60_000;
  return Math.ceil(ms / step) * step;
}

export type RangeProblem = 'startInvalid' | 'endInvalid' | 'startPast' | 'endBeforeStart' | 'tooLong';

/**
 * Проверка окна «с — по». `start` — начало (для «Начать сейчас» — момент конца отсрочки), `end` — обещанный
 * конец (может не задаваться). Окно ядро держит не дольше 6 ч от начала — длиннее не пускаем сразу.
 */
export function checkRange(
  start: number | null,
  end: number | null | undefined,
  { now = Date.now(), future = true }: { now?: number; future?: boolean } = {},
): RangeProblem | null {
  if (start === null) return 'startInvalid';
  if (future && start < now) return 'startPast';
  if (end === undefined) return null;
  if (end === null) return 'endInvalid';
  if (end <= start) return 'endBeforeStart';
  if (end - start > WINDOW_MAX_MIN * 60_000) return 'tooLong';
  return null;
}
