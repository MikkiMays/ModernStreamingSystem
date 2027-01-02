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
 * СЕКРЕТ. С устройства он не уходит: ни в запрос, ни в журнал, ни в отчёт. С нажатием «Войти» — в память страницы, а
 * когда встреча назвалась шифрованной — в хранилище устройства, иначе вход из истории или избранного был бы входом «по
 * коду». Секрет ссылки в открытую встречу в хранилище не попадает.
 *
 * ДОВЕРИЕ. У кого есть секрет, того устройство впускает само, поэтому молча он меняться не должен (Р-199). Первый
 * остаётся в силе (Р-196), а встрече, известной без секрета, его даёт только человек — на экране входа
 * ({@link linkAgainst}).
 *
 * Хранилище закрыто, переполнено или с чужой записью — память до закрытия страницы, без ошибки: вход от неё не зависит.
 */
const KEY = 'cord:e2ee:rooms:v1';

/** Какую встречу человек начинает: его выбор — одна из двух плит главной (Р-210), и до конца создания он не меняется. */
export type MeetingKind = 'open' | 'sealed';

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
  /** Этот код набрал человек: назови сервер его же у другой встречи, вести он будет сюда. */
  typed?: true;
  /** Имя, которое набрал человек: его подписывает устройство. Нет — имя дала служба Telegram. */
  name?: string;
  /** Последний вход. */
  at: number;
}
type Rooms = Map<string, Room>;

/** Секреты ссылок, по которым на этой странице входили, и созданных на ней встреч. */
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
function recallAll(): Rooms {
  const device = fromDevice();
  const rooms = living(device);
  if ([...device.keys()].some((id) => !rooms.has(id))) toDevice(rooms);
  return rooms;
}
const recall = (roomId: string): Room | null => recallAll().get(roomId) ?? null;

const linkOf = ({ link }: Room): LinkFragment | null =>
  typeof link === 'string' ? linkFragment(link) : null;

/** Секрет, с которым на этом устройстве уже входили в эту встречу. */
function storedSecret(roomId: string): LinkFragment | null {
  const known = recall(roomId);
  return known && linkOf(known);
}

/**
 * Секрет ссылки, по которой входят (или только что созданный), — в памяти страницы, по номеру встречи. Зовёт это сам
 * вход, а не разбор ссылки: что её открыли, ещё не значит, что ей поверили.
 *
 * С секретом сюда уже входили — другой не принимается (Р-196): ссылку с кодом встречи и любым секретом может написать
 * каждый, кто знает девять цифр, и после неё устройство впускало бы написавшего само, а своих держало бы у двери.
 */
export function noteLinkSecret(roomId: string, secret: LinkFragment): void {
  const own = storedSecret(roomId);
  if (!own || written(own) === written(secret)) noted.set(roomId, secret);
}

/** Человек вошёл, не взяв секрета ссылки: странице он больше не нужен. */
export function dropLinkSecret(roomId: string): void {
  noted.delete(roomId);
}

/** Чем ссылка меняет то, кому устройство доверяет: у него секрет другой — или секрета нет, хотя во встрече уже были. */
export type LinkDispute = 'other' | 'asks';

/** `null` — ничем: встреча незнакома или секрет тот же. `was` — страница сама видела её шифрованной. */
export function linkAgainst(roomId: string, secret: LinkFragment, was = false): LinkDispute | null {
  const own = storedSecret(roomId);
  if (own) return written(own) === written(secret) ? null : 'other';
  return was || recall(roomId) ? 'asks' : null;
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

/**
 * Что ещё известно о входе: код, который набрал человек (`typed`), код, который назвал сервер (`told`), и секрет, с
 * которым человек решил войти в знакомую встречу (`link`).
 */
interface EntryDetails {
  typed?: string;
  told?: string;
  link?: LinkFragment;
}

/**
 * Встреча шифрована (`mode` — число из снимка): запомнить режим и перенести в хранилище секрет её ссылки, если он есть.
 * С этого входа секрет закреплён за встречей.
 */
export function rememberMode(roomId: string, mode: number, { typed, told, link }: EntryDetails = {}): void {
  if (!isMode(mode)) return;
  const [secret, name] = [secretFor(roomId) ?? link, typedName(roomId)];
  const before = recall(roomId);
  const code = typed ?? before?.code ?? told;
  kept.set(roomId, {
    mode,
    ...(secret ? { link: written(secret) } : {}),
    ...(code ? { code } : {}),
    ...(typed || before?.typed ? { typed: true } : {}),
    ...(name ? { name } : {}),
    at: Date.now(),
  });
  toDevice(living(fromDevice()));
}

export function rememberedMode(roomId: string): number | null {
  return recall(roomId)?.mode ?? null;
}
/** Все встречи, о которых {@link rememberedMode} что-то знает, — одним чтением: в списке до сотни строк. */
export const rememberedRooms = (): string[] => [...recallAll().keys()];

/**
 * Секрет знакомой встречи — тот, с которым в неё вошли, или никакого; незнакомой — ссылки, по которой входят.
 * Спрашивается каждый раз: пока ссылка ждала на экране входа, соседняя вкладка могла войти по своей — или по коду.
 */
export function secretFor(roomId: string): LinkFragment | null {
  const known = recall(roomId);
  return known ? linkOf(known) : (noted.get(roomId) ?? null);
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
  /**
   * Что известно вместо номера: код, которым входят, а `null` — встречу только что создали, и кода её никто не знал. Код
   * даётся встрече один раз, при создании, и устройство помнит его с первого входа. Поэтому знакомая встреча под другим
   * кодом — не та, в которую шли, а новой знакомая быть не может (Р-196).
   */
  code?: string | null;
}
export const UNKNOWN: Expectation = { room: null, encrypted: null };
/** Встречу создают. */
export const NEW: Expectation = { ...UNKNOWN, code: null };

/** Входят в эту встречу. `was` — страница сама видела её шифрованной: память устройства могла этого и не взять. */
export function towards(roomId: string, was = false): Expectation {
  const remembered = was || living(fromDevice()).has(roomId);
  return { room: roomId, encrypted: noted.has(roomId) ? 'link' : remembered ? 'remembered' : null };
}

/**
 * Входят по коду. Во что он ведёт, говорит сервер, — но если под ним здесь уже были в шифрованной встрече, ведёт он в
 * неё же. Встреч под одним кодом устройство знает две — верна та, для которой его набирали, а не та, у которой его назвал
 * сервер.
 */
export function towardsCode(code: string): Expectation {
  const known = [...living(fromDevice())].filter(([, room]) => room.code === code);
  const [roomId] = known.find(([, room]) => room.typed) ?? known[0] ?? [];
  return roomId ? towards(roomId) : { ...UNKNOWN, code };
}

/** Эту встречу здесь помнят — и не под этим кодом. */
function knownOtherwise(roomId: string, code: string | null): boolean {
  const known = living(fromDevice()).get(roomId);
  return known !== undefined && known.code !== code;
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
  const { room, encrypted, code } = expect;
  if (room !== null ? room !== roomId : code !== undefined && knownOtherwise(roomId, code)) return 'room';
  if (isMode(snapshot?.e2ee)) return null;
  return encrypted ?? towards(roomId).encrypted;
}

/** Адреса встреч Cord, как их пишут ядро и эта страница: вход по коду и приглашение — `parseInvite` читает оба. */
const MEETING_PATH = /^\/join\/(?:\d{9}|([0-9a-f-]{36})#invite=[A-Za-z0-9_-]{43})$/;

/**
 * Чем дописать секрет к адресу этой встречи; `null` — адрес не её. Приглашение называет ядро, и верить ему на слово
 * нельзя: на похожем сервере секрет из фрагмента прочла бы чужая страница. Поэтому адрес сверяется целиком, знак в знак,
 * а не по частям: за приглашением или в запросе поместился бы второй адрес, и секрет встал бы в его хвост.
 */
function joint(url: string, roomId: string): '#' | '&' | null {
  const { origin } = location;
  const own = url.startsWith(`${origin}/`) ? MEETING_PATH.exec(url.slice(origin.length)) : null;
  if (!own) return null;
  const [, invited] = own;
  if (invited === undefined) return '#';
  return invited === roomId ? '&' : null;
}

/**
 * Адрес встречи с её секретом: к приглашению этой встречи и ко входу по коду он дописан, если устройство его помнит. Не
 * помнит — адрес как пришёл. Помнит, а адрес не этой встречи — `null`: ссылкой на неё он не служит (Р-196). Другого
 * места, где пишется фрагмент, нет. Только для человека, через `inviteLink`: всё, что уходит в сеть и в хранилище, берёт
 * адрес ядра.
 */
export function shareLink(url: string, roomId: string): string | null {
  const secret = secretFor(roomId);
  if (!secret) return url;
  const glue = joint(url, roomId);
  return glue && `${url}${glue}${written(secret)}`;
}
