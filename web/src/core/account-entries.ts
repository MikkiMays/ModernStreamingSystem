import type { EnterTarget } from './telegram-account';

/**
 * Встречи, в которые эта вкладка вошла из аккаунта Telegram (шаг 6, задача 7; решение 19, Ruling 7 сверки).
 *
 * Пропуск такой встречи — аккаунта, а не устройства: на устройство он не кладётся — ни в «Недавние»
 * (`cord:recent:v1`, `recordVisit`), ни в избранное устройства (звезда — `useSaved`, «Это я» — `HostReturn`; I1
 * итоговой проверки волны Б), а «Выйти» стирает и допуски этих встреч во вкладке (`forgetAccountEntries`). Цель входа
 * нужна перезагрузке и концу встречи: в встречу беседы (`place`) вернуться можно только через службу, а не пропуском.
 *
 * Два списка вкладки, оба в `sessionStorage` (живут, пока открыта вкладка, как и её допуски `cord:session:`), ничего
 * в `localStorage`:
 * - цели входа (`cord:tg-entered:v1`) — «Выйти» их стирает;
 * - «пропуск аккаунта — на устройство не класть» (`cord:tg-passes:v1`) — только номера встреч, «Выйти» его не стирает.
 *   Встреча, открытая из аккаунта, может идти и после «Выйти» (решение 20: пропуск выданного сеанса жив): идущая
 *   встреча снова пишет допуск вкладки, перезагрузка возвращает в неё, соседняя вкладка забирает её себе — и ни один
 *   из этих путей не должен положить её пропуск ни в «Недавние», ни в избранное устройства (Review Focus 1). Снимает
 *   отметку только вход в ту же встречу с устройства.
 *
 * Модуль без зависимостей: его читают и «Недавние» (`core/recent-meetings.ts`), и клиент аккаунта.
 */
const TARGETS = 'cord:tg-entered:v1';
const PASSES = 'cord:tg-passes:v1';

/** Хранилище закрыто — «пропуск аккаунта» хотя бы в памяти страницы. */
const memory = new Set<string>();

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

function readJson(key: string): unknown {
  try {
    return JSON.parse(sessionStorage.getItem(key) ?? 'null') as unknown;
  } catch {
    return null;
  }
}

/** `false` — хранилище закрыто. */
function writeJson(key: string, value: unknown, empty: boolean): boolean {
  try {
    if (empty) sessionStorage.removeItem(key);
    else sessionStorage.setItem(key, JSON.stringify(value));
    return true;
  } catch {
    return false;
  }
}

function targets(): Record<string, EnterTarget> {
  const saved = readJson(TARGETS);
  if (!saved || typeof saved !== 'object' || Array.isArray(saved)) return {};
  return Object.fromEntries(
    Object.entries(saved as Record<string, unknown>).filter((entry): entry is [string, EnterTarget] =>
      isTarget(entry[1]),
    ),
  );
}
const writeTargets = (entries: Record<string, EnterTarget>) =>
  writeJson(TARGETS, entries, !Object.keys(entries).length);

function passes(): Set<string> {
  const saved = readJson(PASSES);
  const stored = Array.isArray(saved) ? saved.filter((id): id is string => typeof id === 'string') : [];
  return new Set([...stored, ...memory]);
}
const writePasses = (ids: Set<string>) => writeJson(PASSES, [...ids], !ids.size);

/** Цель входа из аккаунта — `room` или `place`, иначе `null`: годится и для чужих сообщений вкладок. */
export function readTarget(value: unknown): EnterTarget | null {
  return isTarget(value) ? ('room' in value ? { room: value.room } : { place: value.place }) : null;
}

/**
 * Пропуск встречи `roomId` в этой вкладке — аккаунта: в «Недавние» не писать. Сама по себе — когда встречу передала
 * соседняя вкладка, уже без цели входа (там вышли из аккаунта).
 */
export function markAccountPass(roomId: string) {
  if (!writePasses(passes().add(roomId))) memory.add(roomId);
}

/** Вкладка вошла во встречу `roomId` из аккаунта с целью `target`. */
export function markAccountEntry(roomId: string, target: EnterTarget) {
  const clean = readTarget(target);
  if (!clean) return;
  markAccountPass(roomId);
  writeTargets({ ...targets(), [roomId]: clean });
}

/** Во встречу вошли не из аккаунта (с устройства): её пропуск снова пропуск устройства. */
export function unmarkAccountEntry(roomId: string) {
  memory.delete(roomId);
  const ids = passes();
  if (ids.delete(roomId)) writePasses(ids);
  const entries = targets();
  if (!(roomId in entries)) return;
  delete entries[roomId];
  writeTargets(entries);
}

/** С какой целью вкладка вошла во встречу из аккаунта; `null` — вошла не из аккаунта (или после «Выйти»). */
export function accountEntryOf(roomId: string): EnterTarget | null {
  return targets()[roomId] ?? null;
}

/** Пропуск встречи — аккаунта: в «Недавние» устройства он не идёт (и после «Выйти», пока жива вкладка). */
export function enteredByAccount(roomId: string): boolean {
  return passes().has(roomId);
}

/** Встречи вкладки с пропуском аккаунта — в том числе те, чьи цели «Выйти» уже стёр. */
export function accountEntryIds(): string[] {
  return [...passes()];
}

/** «Выйти»: цели входа стёрты; отметка «пропуск аккаунта» остаётся до закрытия вкладки (см. выше). */
export function clearAccountEntries() {
  writeTargets({});
}
