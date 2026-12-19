import type { SavedRoom } from './favorite-groups';
import type { Destination } from './invitation';
import type { AccountPlace, AccountRoom, AccountRoomState } from './telegram-account';

/**
 * Общая полка вошедшего через Telegram (шаг 6, решение 23): встречи устройства (избранное на профиле, ядро) и
 * аккаунта (`shelf` ответа `web/home`, служба) одним списком без повторов. Облик — задача 11.
 *
 * Встреча на обеих полках — одна строка; входит в неё вошедший аккаунтом, кроме случая «на устройстве создатель
 * (`Favorite.owner`), в аккаунте нет» — тогда устройством: только так он вернётся ведущим. Встреча, которую главная
 * уже показывает беседой (место из `places` называет её встречу), здесь не повторяется — она в беседах; кроме
 * записи избранного её создателя: беседой он вошёл бы участником, а избранным — ведущим (решение контролёра 13).
 * Порядок — закреплённые, затем по последнему входу; групп и ручного порядка у общего списка нет (они — у полки
 * устройства).
 */
export interface ShelfEntry {
  roomId: string;
  /** Название встречи (у аккаунта — последнее известное службе). */
  title: string;
  /** Своё название у этого человека — с той полки, где оно есть; `null` — нет. */
  alias: string | null;
  code: string;
  /** На какой полке встреча. */
  source: 'device' | 'account' | 'both';
  /** Чем в неё входить: избранным устройства или аккаунтом (решение 23). */
  by: 'device' | 'account';
  pinned: boolean;
  /** Последний вход (мс): у аккаунта — с полки, у устройства — когда сохранена (дат входа ядро не отдаёт). */
  lastAt: number;
  /** Что с встречей — по ответу ядра службе; у встречи только устройства — `null`. */
  state: AccountRoomState;
  people: number;
  /** Человек — создатель встречи (на любой из полок). */
  owner: boolean;
  /** Встреча закрыта местом — привязана к беседе. */
  bound: boolean;
  /** Строки полок как есть — для меню (закрепить, переименовать, убрать). */
  device: SavedRoom | null;
  account: AccountRoom | null;
}

function time(value: string | undefined): number {
  const at = value ? Date.parse(value) : NaN;
  return Number.isFinite(at) ? at : 0;
}

function entry(device: SavedRoom | null, account: AccountRoom | null): ShelfEntry {
  const source = device && account ? 'both' : account ? 'account' : 'device';
  const by =
    source === 'both' ? (device?.owner === true && account?.owner !== true ? 'device' : 'account') : source;
  const room = (account ?? device)!;
  return {
    roomId: room.roomId,
    title: account?.title || device?.title || '',
    alias: account?.alias ?? device?.alias ?? null,
    code: account?.code || device?.code || '',
    source,
    by,
    pinned: account?.pinned === true || device?.pinned === true,
    lastAt: Math.max(account ? time(account.enteredAt) || time(account.savedAt) : 0, device?.savedAt ?? 0),
    state: account?.state ?? null,
    people: account?.people ?? 0,
    owner: account?.owner === true || device?.owner === true,
    bound: account?.bound === true,
    device,
    account,
  };
}

/** Одна полка из двух; `places` — беседы главной: их встречи в полку не идут. */
export function mergeShelves(
  device: SavedRoom[],
  account: AccountRoom[],
  places: AccountPlace[],
): ShelfEntry[] {
  const chats = new Set(places.map((place) => place.roomId).filter((roomId) => !!roomId));
  const rooms = new Map<string, { device: SavedRoom | null; account: AccountRoom | null }>();
  for (const room of device) rooms.set(room.roomId, { device: room, account: null });
  for (const room of account)
    rooms.set(room.roomId, { device: rooms.get(room.roomId)?.device ?? null, account: room });
  return [...rooms.entries()]
    .flatMap(([roomId, pair]) => {
      if (!chats.has(roomId)) return [entry(pair.device, pair.account)];
      // Создатель встречи, показанной беседой, сохраняет путь ведущего — свою запись избранного (решение 23).
      return pair.device?.owner === true ? [entry(pair.device, null)] : [];
    })
    .sort((a, b) => Number(b.pinned) - Number(a.pinned) || b.lastAt - a.lastAt);
}

/** Куда ведёт строка полки: избранное устройства или вход из аккаунта во встречу полки. */
export function destinationOf(entry: ShelfEntry): Destination {
  if (entry.by === 'device' && entry.device) return { kind: 'favorite', favorite: entry.device };
  return { kind: 'account', target: { room: entry.roomId }, title: entry.title };
}
