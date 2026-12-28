import { ascending, type Bytes, concat, equal, Reader, u32, u8 } from './bytes';
import type { Card } from './card';
import {
  assertUnwipedKey,
  generationNumber,
  hasPrefix,
  HELLO_ID_BYTES,
  histBoxKey,
  isGeneration,
  MEMBER_BYTES,
  NONCE_BYTES,
  type PairKey,
  prefix,
  SECRET_BYTES,
  sized,
  wipe,
} from './derive';
import { aesGcmOpen, aesGcmSeal, sha256 } from './prim';

/**
 * Досылка ключей содержимого новичку: запрос `ask` и ответ `hist` (`csk1-wire.md`, §10.4).
 *
 * О сообщениях чата просят поимённо, и в ответе — ключи этих сообщений, а не ключи автора: по ним не прочесть ничего,
 * сказанного рядом или потом. О доске просят парами «автор, поколение».
 *
 * В `ask` первым стоит просящий, в `hist` — отвечающий: в обоих первой идёт строка отправителя. Кому и что можно
 * отдать, решает состояние встречи; `helloId` автора из записи сверяет вызывающий.
 */

const TYPE_ASK = 0x21;
const TYPE_HIST = 0x22;
/** Имён или пар в запросе и записей в ответе — не больше. */
const ITEMS_MAX = 128;
const MESSAGE_ID_BYTES = 16;
const IV_BYTES = 12;
const TAG_BYTES = 16;

/** Ключи сообщений чата. */
export const WHAT_CHAT = 1;
/** Ключи доски: `key = BK[e]`, `until = e`. */
export const WHAT_BOARD = 2;
type What = typeof WHAT_CHAT | typeof WHAT_BOARD;

/** Ключ одного сообщения: `id_msg`, карточка его автора и `K_msg`. */
export interface MessageKey {
  id: Bytes;
  helloId: Bytes;
  key: Bytes;
}
/** Чья доска и какого отрезка. */
export interface BoardWant {
  author: Bytes;
  g: number;
}
export interface BoardKey {
  author: Bytes;
  helloId: Bytes;
  e: number;
  until: number;
  key: Bytes;
}

interface Wants {
  [WHAT_CHAT]: Bytes;
  [WHAT_BOARD]: BoardWant;
}
interface Entries {
  [WHAT_CHAT]: MessageKey;
  [WHAT_BOARD]: BoardKey;
}

/**
 * Раскладка одного вида. Порядок — по возрастанию байтов: у запроса — того, что записано, у ответа — `order`. Разбор
 * отдаёт `null`, если значения не те, а сборка бросает.
 */
interface Form<W extends What> {
  entryBytes: number;
  wantBytes(want: Wants[W]): Bytes;
  readWant(reader: Reader): Wants[W] | null;
  /** Поля записи по порядку; ключ — последним. */
  fields(entry: Entries[W]): Bytes[];
  readEntry(reader: Reader): Entries[W] | null;
  order(entry: Entries[W]): Bytes;
  valid(entry: Entries[W]): boolean;
}

const FORMS: { [W in What]: Form<W> } = {
  [WHAT_CHAT]: {
    entryBytes: MESSAGE_ID_BYTES + HELLO_ID_BYTES + SECRET_BYTES,
    wantBytes: (id) => sized(id, MESSAGE_ID_BYTES, 'message id').slice(),
    readWant: (reader) => reader.take(MESSAGE_ID_BYTES),
    fields: ({ id, helloId, key }) => [
      sized(id, MESSAGE_ID_BYTES, 'message id'),
      sized(helloId, HELLO_ID_BYTES, 'helloId'),
      sized(key, SECRET_BYTES, 'content key'),
    ],
    readEntry(reader) {
      const id = reader.take(MESSAGE_ID_BYTES);
      const helloId = reader.take(HELLO_ID_BYTES);
      const key = reader.take(SECRET_BYTES);
      return id && helloId && key && { id, helloId, key };
    },
    order: ({ id }) => id,
    valid: () => true,
  },
  [WHAT_BOARD]: {
    entryBytes: MEMBER_BYTES + HELLO_ID_BYTES + 4 + 4 + SECRET_BYTES,
    wantBytes: ({ author, g }) => concat(sized(author, MEMBER_BYTES, 'member'), generationNumber(g)),
    readWant(reader) {
      const [author, g] = [reader.take(MEMBER_BYTES), reader.u32()];
      return author && isGeneration(g) ? { author, g } : null;
    },
    fields: ({ author, helloId, e, until, key }) => [
      sized(author, MEMBER_BYTES, 'member'),
      sized(helloId, HELLO_ID_BYTES, 'helloId'),
      u32(e),
      u32(until),
      sized(key, SECRET_BYTES, 'content key'),
    ],
    readEntry(reader) {
      const author = reader.take(MEMBER_BYTES);
      const helloId = reader.take(HELLO_ID_BYTES);
      const [e, until] = [reader.u32(), reader.u32()];
      const key = reader.take(SECRET_BYTES);
      return author && helloId && e !== null && until !== null && key
        ? { author, helloId, e, until, key }
        : null;
    },
    order: ({ author, e }) => concat(author, u32(e)),
    valid: ({ e, until }) => isGeneration(e) && until === e,
  },
};

const isWhat = (what: number | null): what is What => what === WHAT_CHAT || what === WHAT_BOARD;
function formOf<W extends What>(what: W): Form<W> {
  if (!isWhat(what)) throw new RangeError('csk1: unknown kind of content keys');
  return FORMS[what];
}

export interface Ask<W extends What = What> {
  room: Bytes;
  requester: Bytes;
  responder: Bytes;
  nonce: Bytes;
  what: W;
  wants: Wants[W][];
  bytes: Bytes;
}

/** Имена или пары — по возрастанию, без повторов; пустой список и нарушение порядка — `RangeError`. */
export function buildAsk<W extends What>(ask: Omit<Ask<W>, 'bytes'>): Ask<W> {
  const { room, requester, responder, nonce, what } = ask;
  const form = formOf(what);
  const count = ask.wants.length;
  if (count < 1 || count > ITEMS_MAX) throw new RangeError('csk1: ask must have 1 to 128 items');
  const wants = ask.wants.map((want) => form.wantBytes(want));
  if (!ascending(wants)) throw new RangeError('csk1: ask must be sorted and unique');
  const bytes = concat(
    prefix(TYPE_ASK, room),
    sized(requester, MEMBER_BYTES, 'member'),
    sized(responder, MEMBER_BYTES, 'member'),
    sized(nonce, NONCE_BYTES, 'nonce'),
    u8(what),
    u8(count),
    ...wants,
  );
  return {
    room: room.slice(),
    requester: requester.slice(),
    responder: responder.slice(),
    nonce: nonce.slice(),
    what,
    wants: wants.map((want) => form.readWant(new Reader(want))!),
    bytes,
  };
}

export function parseAsk(bytes: Bytes, room: Bytes): Ask<1> | Ask<2> | null {
  const whole = bytes.slice();
  const reader = new Reader(whole);
  if (!hasPrefix(reader, TYPE_ASK, room)) return null;
  const requester = reader.take(MEMBER_BYTES);
  const responder = reader.take(MEMBER_BYTES);
  const nonce = reader.take(NONCE_BYTES);
  const what = reader.u8();
  const count = reader.u8();
  if (!requester || !responder || !nonce || !isWhat(what)) return null;
  if (count === null || count < 1 || count > ITEMS_MAX) return null;
  const form: Form<What> = formOf(what);
  const wants: Wants[What][] = [];
  for (let i = 0; i < count; i++) {
    const want = form.readWant(reader);
    if (!want) return null;
    wants.push(want);
  }
  if (!reader.done || !ascending(wants.map((want) => form.wantBytes(want)))) return null;
  // Вид назван тем же байтом, по которому читались `wants`.
  return { room: room.slice(), requester, responder, nonce, what, wants, bytes: whole } as Ask<1> | Ask<2>;
}

export interface Hist<W extends What = What> {
  room: Bytes;
  responder: Bytes;
  requester: Bytes;
  nonce: Bytes;
  what: W;
  count: number;
  body: Bytes;
  box: Bytes;
  bytes: Bytes;
}

/** Правила записей (§10.4): порядок без повторов, у доски — ещё поколения. */
const entriesValid = <W extends What>(form: Form<W>, entries: Entries[W][]) =>
  ascending(entries.map((entry) => form.order(entry))) && entries.every((entry) => form.valid(entry));

/**
 * Собрать и запечатать ответ (§10.4). Пустой список — верный ответ «у меня этого нет». `iv` — 12 случайных байт.
 * Затёртый ключ в любой записи — `RangeError`.
 */
export async function buildHist<W extends What>(
  pair: PairKey,
  head: Omit<Hist<W>, 'count' | 'body' | 'box' | 'bytes'>,
  responder: Card,
  requester: Card,
  entries: Entries[W][],
  iv: Bytes,
): Promise<Hist<W>> {
  const { room, nonce, what } = head;
  const form = formOf(what);
  if (!equal(head.responder, responder.member) || !equal(head.requester, requester.member))
    throw new RangeError('csk1: hist members must match the cards');
  if (!equal(room, responder.room) || !equal(room, requester.room))
    throw new RangeError('csk1: hist cards must be of the same meeting');
  if (entries.length > ITEMS_MAX) throw new RangeError('csk1: hist must have at most 128 entries');
  const items = entries.flatMap((entry) => form.fields(entry));
  entries.forEach(({ key }) => assertUnwipedKey(key));
  if (!entriesValid(form, entries)) throw new RangeError('csk1: hist entries break the order or the rules');
  const body = concat(
    prefix(TYPE_HIST, room),
    responder.member,
    requester.member,
    sized(nonce, NONCE_BYTES, 'nonce'),
    u8(what),
    u8(entries.length),
  );
  const own = {
    room: room.slice(),
    responder: responder.member.slice(),
    requester: requester.member.slice(),
    nonce: nonce.slice(),
    what,
    count: entries.length,
  };
  const seal = sized(iv, IV_BYTES, 'iv').slice();
  const [from, to] = [responder.helloId.slice(), requester.helloId.slice()];
  const secrets = [concat(...items)];
  try {
    const key = await histBoxKey(pair, await sha256(body), from, to);
    secrets.push(key);
    const box = concat(seal, await aesGcmSeal(key, seal, secrets[0]!));
    return { ...own, body, box, bytes: concat(body, box) };
  } finally {
    wipe(...secrets);
  }
}

/** Формат. Пакет не открывается, но длина его обязана отвечать виду и `count`. */
export async function parseHist(bytes: Bytes, room: Bytes): Promise<Hist<1> | Hist<2> | null> {
  const whole = bytes.slice();
  const reader = new Reader(whole);
  if (!hasPrefix(reader, TYPE_HIST, room)) return null;
  const responder = reader.take(MEMBER_BYTES);
  const requester = reader.take(MEMBER_BYTES);
  const nonce = reader.take(NONCE_BYTES);
  const what = reader.u8();
  const count = reader.u8();
  const box = reader.rest();
  if (!responder || !requester || !nonce || !isWhat(what) || count === null || count > ITEMS_MAX) return null;
  if (box.length !== IV_BYTES + formOf(what).entryBytes * count + TAG_BYTES) return null;
  const body = whole.slice(0, whole.length - box.length);
  const hist: Hist = {
    ...{ room: room.slice(), responder, requester, nonce, what, count },
    ...{ body, box, bytes: whole },
  };
  return hist as Hist<1> | Hist<2>;
}

function readEntries<W extends What>(plain: Bytes, { count, what }: Hist<W>): Entries[W][] | null {
  const form = formOf(what);
  const reader = new Reader(plain);
  const entries: Entries[W][] = [];
  for (let i = 0; i < count; i++) {
    const entry = form.readEntry(reader);
    if (!entry) break;
    entries.push(entry);
  }
  if (entries.length === count && reader.done && entriesValid(form, entries)) return entries;
  // Ключи отвергнутого ответа — уже копии: сами собой они из памяти не уйдут.
  wipe(...entries.map(({ key }) => key));
  return null;
}

/**
 * Открыть ответ, адресованный мне, и проверить записи. Одна неверная запись отвергает ответ целиком (§1): `null`.
 * Пустой список — ответ «этого нет», а не отказ.
 */
export async function openHist<W extends What>(
  pair: PairKey,
  hist: Hist<W>,
  responder: Card,
  me: Card,
): Promise<Entries[W][] | null> {
  if (!equal(hist.room, responder.room) || !equal(hist.room, me.room)) return null;
  if (!equal(hist.responder, responder.member) || !equal(hist.requester, me.member)) return null;
  const [from, to] = [responder.helloId.slice(), me.helloId.slice()];
  const [iv, sealed] = [hist.box.slice(0, IV_BYTES), hist.box.slice(IV_BYTES)];
  const secrets: Bytes[] = [];
  try {
    const key = await histBoxKey(pair, await sha256(hist.body), from, to);
    secrets.push(key);
    const plain = await aesGcmOpen(key, iv, sealed);
    if (!plain) return null;
    secrets.push(plain);
    return readEntries(plain, hist);
  } finally {
    wipe(...secrets);
  }
}
