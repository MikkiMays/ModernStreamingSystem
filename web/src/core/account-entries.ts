import type { EnterTarget } from './telegram-account';

/**
 * Встречи, в которые эта вкладка вошла из аккаунта Telegram (шаг 6, задача 7; решение 19, Ruling 7 сверки).
 *
 * Пропуск такой встречи — аккаунта, а не устройства: в «Недавние» устройства (`cord:recent:v1`) он не пишется
 * (`recordVisit`), а «Выйти» стирает и допуски этих встреч во вкладке (`forgetAccountEntries`). Цель входа нужна
 * перезагрузке и концу встречи: в встречу беседы (`place`) вернуться можно только через службу, а не пропуском.
 *
 * Отметки — в `sessionStorage` (живут, пока открыта вкладка, как и её допуски `cord:session:`), ничего в
 * `localStorage`. Кроме того, страница помнит, какие встречи открывала из аккаунта, до своей перезагрузки: «Выйти»
 * посреди встречи (или в соседней вкладке) стирает отметки, а уход из уже идущей встречи всё равно не должен
 * положить её пропуск в «Недавние» (Review Focus 1). Вход в ту же встречу с устройства снимает и это.
 *
 * Модуль без зависимостей: его читают и «Недавние» (`core/recent-meetings.ts`), и клиент аккаунта.
 */
const KEY = 'cord:tg-entered:v1';

/** Встречи, открытые из аккаунта на этой странице, — до её перезагрузки (см. выше). */
const seen = new Set<string>();

function isTarget(value: unknown): value is EnterTarget {
  if (!value || typeof value !== 'object') return false;
  const keys = Object.keys(value);
  if (keys.length !== 1) return false;
  const target = value as Record<string, unknown>;
  return (
    (keys[0] === 'room' && typeof target.room === 'string') ||
    (keys[0] === 'place' && typeof target.place === 'string')
  );
}

function read(): Record<string, EnterTarget> {
  try {
    const saved = JSON.parse(sessionStorage.getItem(KEY) ?? 'null') as unknown;
    if (!saved || typeof saved !== 'object' || Array.isArray(saved)) return {};
    return Object.fromEntries(
      Object.entries(saved as Record<string, unknown>).filter((entry): entry is [string, EnterTarget] =>
        isTarget(entry[1]),
      ),
    );
  } catch {
    return {};
  }
}

function write(entries: Record<string, EnterTarget>) {
  try {
    if (Object.keys(entries).length) sessionStorage.setItem(KEY, JSON.stringify(entries));
    else sessionStorage.removeItem(KEY);
  } catch {
    /* Хранилище закрыто — отметка живёт только в памяти страницы (`seen`). */
  }
}

/** Цель входа из аккаунта — `room` или `place`, иначе `null`: годится и для чужих сообщений вкладок. */
export function readTarget(value: unknown): EnterTarget | null {
  return isTarget(value) ? ('room' in value ? { room: value.room } : { place: value.place }) : null;
}

/** Вкладка вошла во встречу `roomId` из аккаунта с целью `target`. */
export function markAccountEntry(roomId: string, target: EnterTarget) {
  const clean = readTarget(target);
  if (!clean) return;
  seen.add(roomId);
  write({ ...read(), [roomId]: clean });
}

/** Во встречу вошли не из аккаунта (с устройства): её пропуск снова пропуск устройства. */
export function unmarkAccountEntry(roomId: string) {
  seen.delete(roomId);
  const entries = read();
  if (!(roomId in entries)) return;
  delete entries[roomId];
  write(entries);
}

/** С какой целью вкладка вошла во встречу из аккаунта; `null` — вошла не из аккаунта (или после «Выйти»). */
export function accountEntryOf(roomId: string): EnterTarget | null {
  return read()[roomId] ?? null;
}

/** Встреча открыта из аккаунта — её пропуск в «Недавние» устройства не идёт. */
export function enteredByAccount(roomId: string): boolean {
  return seen.has(roomId) || roomId in read();
}

/** Встречи вкладки, открытые из аккаунта. */
export function accountEntryIds(): string[] {
  return Object.keys(read());
}

/** Стереть отметки вкладки (память страницы о встречах, где она сидит, остаётся — см. выше). */
export function clearAccountEntries() {
  write({});
}
