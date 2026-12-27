import { type Ms, REJOIN_EVERY_MS, REJOIN_MAX } from '../csk1/state';

/**
 * Возвраты новой строкой за это посещение — по номеру встречи. Строка у возврата новая и `Meeting` новый, а счёт общий:
 * без него страница, которой раз за разом не везёт, возвращалась бы без конца, и каждый раз все остальные меняли бы
 * ключи. Посещение кончается со страницей — память тоже.
 */
interface Rejoins {
  /** Сколько раз страница вернулась сама. */
  count: number;
  /** Миг последнего возврата, в том числе по воле человека. */
  lastAt: Ms | null;
}
const rooms = new Map<string, Rejoins>();

export function rejoinsOf(roomId: string): Rejoins {
  return { ...(rooms.get(roomId) ?? { count: 0, lastAt: null }) };
}

/**
 * Возврат начат. Нажатие человека (`byPerson`) в счёт не идёт и пределом не связано, но паузу начинает заново: она
 * бережёт не вернувшегося, а остальных (`csk1-wire.md` §9.4).
 */
export function noteRejoin(roomId: string, at: Ms, { byPerson = false } = {}): void {
  const { count } = rejoinsOf(roomId);
  rooms.set(roomId, { count: byPerson ? count : count + 1, lastAt: at });
}

/** Вправе ли страница вернуться сама: меньше `REJOIN_MAX` раз и не чаще `REJOIN_EVERY_MS`. */
export function mayRejoin(roomId: string, now: Ms): boolean {
  const { count, lastAt } = rejoinsOf(roomId);
  return count < REJOIN_MAX && (lastAt === null || now >= lastAt + REJOIN_EVERY_MS);
}
