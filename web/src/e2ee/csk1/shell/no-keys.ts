import type { Member, Ms } from '../state';

/** Сколько событий одного отправителя ждёт очереди и сколько их берётся за секунду. */
export const NO_KEYS_MAX = 4;
const WINDOW_MS: Ms = 1000;

/** Взятое событие; `waiting` снимает тот, кто его подал. */
export interface Taken {
  waiting: boolean;
}
interface Entry extends Taken {
  from: Member;
  kid: number;
  at: Ms;
}

/**
 * События слоя медиа «кадры есть, ключа нет»: один предел на отправителя, какие бы номера ключей он ни назвал.
 *
 * Честной смене ключа хватает: номеров в пути — два-три, и каждый слышен сразу и не реже раза в секунду. Номер, чьё
 * событие ещё ждёт, второй раз не встаёт: сказать ему нечего. Отброшенное не потеряно — пока кадры идут без ключа, слой
 * медиа повторяет событие сам.
 */
export class NoKeys {
  private taken: Entry[] = [];

  /** `at` — миг прихода; `null` — не брать. */
  admit(from: Member, kid: number, at: Ms): Taken | null {
    this.taken = this.taken.filter((it) => it.waiting || at < it.at + WINDOW_MS);
    const own = this.taken.filter((it) => it.from === from);
    if (own.length >= NO_KEYS_MAX || own.some((it) => it.waiting && it.kid === kid)) return null;
    const entry: Entry = { from, kid, at, waiting: true };
    this.taken.push(entry);
    return entry;
  }

  /** Сколько событий помнится. */
  get size(): number {
    return this.taken.length;
  }
}
