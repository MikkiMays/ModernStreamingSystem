import type { Admission } from '../api/types';
import { linkFragment, type LinkFragment } from './link-fragment';

/**
 * Что устройство помнит о шифрованных встречах: режим, секрет ссылки, код и имя, с которым в них вошли (Р-192, Р-194).
 *
 * РЕЖИМ. Шифрованная встреча открытой не становится, и о режиме говорит сервер. Устройство, которое в ней уже было или
 * пришло по ссылке с секретом, знает ответ заранее: не назвали режим — это не та встреча, и входить в неё, как в
 * открытую, нельзя ({@link modeRefusal}). Номер встречи в ответе — тоже слово сервера: поэтому каждая дорога сначала
 * говорит, чего ждёт ({@link Expectation}), а ответ сверяется с этим.
 *
 * СЕКРЕТ. С устройства он не уходит: ни в запрос, ни в журнал, ни в отчёт. Из адреса — в память страницы, а когда
 * встреча назвалась шифрованной — в хранилище устройства, иначе вход из истории или избранного был бы входом «по коду».
 * Секрет ссылки в открытую встречу в хранилище не попадает.
 *
 * Хранилище закрыто, переполнено или с чужой записью — память до закрытия страницы, без ошибки: вход от неё не зависит.
 */
const KEY = 'cord:e2ee:rooms:v1';
/** Срок — с последнего входа. */
const KEEP_MS = 90 * 24 * 60 * 60 * 1000;
/** Лишние — самые давние. */
const ROOMS_MAX = 300;

interface Room {
  mode: number;
  /** Секрет — той же записью, что в адресе: `k=…` и, если есть, `&kg=…`. */
  link?: string;
  /** Код, которым сюда вошли, а без него — тот, что назвал сервер: набранный снова, он ведёт сюда же. */
  code?: string;
  /** Имя, которое набрал человек: его подписывает устройство. Нет — имя дала служба Telegram. */
  name?: string;
  /** Последний вход. */
  at: number;
}
type Rooms = Map<string, Room>;

/** Секреты ссылок, с которыми пришли на эту страницу (или созданные на ней). */
const noted = new Map<string, LinkFragment>();
/** Имена, с которыми вошли на этой странице; `null` — человек его не набирал: имя дала служба Telegram. */
const names = new Map<string, string | null>();
/** Запомненное этой страницей: остаётся с ней, даже если хранилище не взяло. */
const kept: Rooms = new Map();

const isMode = (mode: unknown): mode is number => Number.isInteger(mode) && (mode as number) > 0;
const isRoom = (value: unknown): value is Room => {
  const room = Object(value) as Room;
  return isMode(room.mode) && Number.isFinite(room.at);
};
const written = ({ k, kg }: LinkFragment) => (kg === null ? `k=${k}` : `k=${k}&kg=${kg}`);

function fromDevice(): Rooms {
  try {
    const saved = JSON.parse(localStorage.getItem(KEY) ?? 'null') as unknown;
    return new Map(
      Object.entries(Object(saved) as object).filter((entry): entry is [string, Room] => isRoom(entry[1])),
    );
  } catch {
    return new Map();
  }
}

function toDevice(rooms: Rooms): void {
  try {
    localStorage.setItem(KEY, JSON.stringify(Object.fromEntries(rooms)));
  } catch {
    /* Хранилище закрыто или полно: запомнит страница. */
  }
}

/** Живые записи, новые сверху. Встречу могла записать и соседняя вкладка: верна та запись, что новее. */
function living(device: Rooms): Rooms {
  const rooms = new Map(device);
  for (const [id, room] of kept) if (room.at >= (device.get(id)?.at ?? 0)) rooms.set(id, room);
  const since = Date.now() - KEEP_MS;
  return new Map(
    [...rooms]
      .filter(([, { at }]) => at > since)
      .sort(([, a], [, b]) => b.at - a.at)
      .slice(0, ROOMS_MAX),
  );
}

/** Прочесть — и стереть с устройства то, чему вышел срок. */
function recall(roomId: string): Room | null {
  const device = fromDevice();
  const rooms = living(device);
  if ([...device.keys()].some((id) => !rooms.has(id))) toDevice(rooms);
  return rooms.get(roomId) ?? null;
}

/**
 * Секрет из только что разобранной ссылки (или только что созданный): в памяти страницы, по номеру встречи. Живёт, какой
 * бы дорогой человек потом ни вошёл: страница подменяет ссылку «недавней встречей», и секрет с ней не теряется.
 */
export function noteLinkSecret(roomId: string, secret: LinkFragment): void {
  noted.set(roomId, secret);
}

/** Вошли: под каким именем — раньше, чем встреча открылась. `null` — имя дала служба Telegram, прежнее не годится. */
export function noteName(roomId: string, typed: string | null): void {
  names.set(roomId, typed);
}

/** Имя, которое набрал человек, входя в эту встречу; `null` — не набирал или о ней ничего не известно. */
export function typedName(roomId: string): string | null {
  const noted = names.get(roomId);
  if (noted !== undefined) return noted;
  const { name } = recall(roomId) ?? {};
  return typeof name === 'string' ? name : null;
}

/** Что ещё известно о входе: код, который набрал человек (`typed`), и код, который назвал сервер (`told`). */
interface EntryDetails {
  typed?: string;
  told?: string;
}

/**
 * Встреча шифрована (`mode` — число из снимка): запомнить режим и перенести в хранилище секрет её ссылки, если он есть.
 * Секрет из новой ссылки заменяет прежний: ссылку человеку дали только что.
 */
export function rememberMode(roomId: string, mode: number, { typed, told }: EntryDetails = {}): void {
  if (!isMode(mode)) return;
  const [secret, name] = [secretFor(roomId), typedName(roomId)];
  const code = typed ?? recall(roomId)?.code ?? told;
  kept.set(roomId, {
    mode,
    ...(secret ? { link: written(secret) } : {}),
    ...(code ? { code } : {}),
    ...(name ? { name } : {}),
    at: Date.now(),
  });
  toDevice(living(fromDevice()));
}

export function rememberedMode(roomId: string): number | null {
  return recall(roomId)?.mode ?? null;
}

/** Секрет ссылки этой страницы, а без него — запомненный устройством. */
export function secretFor(roomId: string): LinkFragment | null {
  const { link } = recall(roomId) ?? {};
  return noted.get(roomId) ?? (typeof link === 'string' ? linkFragment(link) : null);
}

/** Почему встреча обязана быть шифрованной: её такой создают, в ссылке был секрет, такой её здесь уже знают. */
type Must = 'created' | 'link' | 'remembered';

/**
 * Чего дорога во встречу ждёт от сервера — со слов человека и устройства, а не из самого ответа. Дорога, которая не знает
 * ничего, говорит и это: {@link UNKNOWN}.
 */
export interface Expectation {
  /** Встреча, в которую входят; `null` — дорога её не знает: новая, набранный код, беседа Telegram. */
  room: string | null;
  /** Обязана быть шифрованной; `null` — дорога этого не требует, но память устройства спросят и о ней. */
  encrypted: Must | null;
}
export const UNKNOWN: Expectation = { room: null, encrypted: null };

/** Входят в эту встречу. `was` — страница сама видела её шифрованной: память устройства могла этого и не взять. */
export function towards(roomId: string, was = false): Expectation {
  const remembered = was || living(fromDevice()).has(roomId);
  return { room: roomId, encrypted: noted.has(roomId) ? 'link' : remembered ? 'remembered' : null };
}

/**
 * Входят по коду. Во что он ведёт, говорит сервер, — но если под ним здесь уже были в шифрованной встрече, ведёт он в
 * неё же.
 */
export function towardsCode(code: string): Expectation {
  const known = [...living(fromDevice())].find(([, room]) => room.code === code);
  return known ? towards(known[0]) : UNKNOWN;
}

/** Открыта не та встреча (`room`) — или та, но не шифрованной, а должна быть. */
export type ModeRefusal = 'room' | Must;

/**
 * Вправе ли устройство войти этим пропуском: `null` — да. Сначала — та ли это встреча, потом — шифрована ли, если это
 * обязательно: так велит дорога или помнит устройство. Ничего не запоминает и не стирает.
 */
export function modeRefusal(
  { roomId, snapshot }: Pick<Admission, 'roomId' | 'snapshot'>,
  expect: Expectation,
): ModeRefusal | null {
  if (expect.room !== null && expect.room !== roomId) return 'room';
  if (isMode(snapshot.e2ee)) return null;
  return expect.encrypted ?? towards(roomId).encrypted;
}

/**
 * Ссылка-приглашение для показа и буфера: к `…#invite=…` дописан секрет этой встречи, если устройство его помнит.
 * Остальное — ссылка-код, адрес, где секрет уже есть, — как пришло. Только для человека: всё, что уходит в сеть и в
 * хранилище, берёт адрес ядра без секрета.
 */
export function shareLink(url: string, roomId: string): string;
export function shareLink(url: string | null, roomId: string): string | null;
export function shareLink(url: string | null, roomId: string): string | null {
  if (!url?.includes('#invite=') || /[#&]k=/.test(url)) return url;
  const secret = secretFor(roomId);
  return secret ? `${url}&${written(secret)}` : url;
}
