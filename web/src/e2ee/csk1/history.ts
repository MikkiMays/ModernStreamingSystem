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
 * В `ask` первым стоит просящий, в `hist` — отвечающий: в обоих первой идёт строка отправителя. Кому и что можно
 * отдать, решает состояние встречи; `helloId` автора из записи сверяет вызывающий.
 */

const TYPE_ASK = 0x21;
const TYPE_HIST = 0x22;
/** Пар в запросе и записей в ответе — не больше. */
const ITEMS_MAX = 128;
const IV_BYTES = 12;
const TAG_BYTES = 16;
const ENTRY_BYTES = 88;

/** Ключ чата: `key = CC[e]`, годится для поколений `e … until`. */
export const WHAT_CHAT = 1;
/** Ключ доски: `key = BK[e]`, `until = e`. */
export const WHAT_BOARD = 2;

const isWhat = (what: number | null): what is 1 | 2 => what === WHAT_CHAT || what === WHAT_BOARD;

/** Порядок пар и записей: по автору, затем по поколению (§10.4). Один автор с разными поколениями — не повтор. */
const inOrder = (items: { author: Bytes; g: number }[]) =>
  ascending(items.map(({ author, g }) => concat(author, u32(g))));

export interface Ask {
  room: Bytes;
  requester: Bytes;
  responder: Bytes;
  nonce: Bytes;
  what: 1 | 2;
  wants: { author: Bytes; g: number }[];
  bytes: Bytes;
}

/** Пары — по возрастанию (`author`, `g`), без повторов; пустой список и нарушение порядка — `RangeError`. */
export function buildAsk({ room, requester, responder, nonce, what, wants }: Omit<Ask, 'bytes'>): Ask {
  if (!isWhat(what)) throw new RangeError('csk1: unknown kind of content keys');
  if (wants.length < 1 || wants.length > ITEMS_MAX)
    throw new RangeError('csk1: ask must have 1 to 128 pairs');
  const pairs = wants.map(({ author, g }) => ({ author: sized(author, MEMBER_BYTES, 'member').slice(), g }));
  const bytes = concat(
    prefix(TYPE_ASK, room),
    sized(requester, MEMBER_BYTES, 'member'),
    sized(responder, MEMBER_BYTES, 'member'),
    sized(nonce, NONCE_BYTES, 'nonce'),
    u8(what),
    u8(pairs.length),
    ...pairs.flatMap(({ author, g }) => [author, generationNumber(g)]),
  );
  if (!inOrder(pairs)) throw new RangeError('csk1: ask must be sorted and unique');
  return {
    room: room.slice(),
    requester: requester.slice(),
    responder: responder.slice(),
    nonce: nonce.slice(),
    what,
    wants: pairs,
    bytes,
  };
}

export function parseAsk(bytes: Bytes, room: Bytes): Ask | null {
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
  const wants: Ask['wants'] = [];
  for (let i = 0; i < count; i++) {
    const [author, g] = [reader.take(MEMBER_BYTES), reader.u32()];
    if (!author || !isGeneration(g)) return null;
    wants.push({ author, g });
  }
  if (!reader.done || !inOrder(wants)) return null;
  return { room: room.slice(), requester, responder, nonce, what, wants, bytes: whole };
}

/** Запись ответа — 88 байт. */
export interface HistEntry {
  author: Bytes;
  helloId: Bytes;
  e: number;
  until: number;
  key: Bytes;
}

export interface Hist {
  room: Bytes;
  responder: Bytes;
  requester: Bytes;
  nonce: Bytes;
  what: 1 | 2;
  count: number;
  body: Bytes;
  box: Bytes;
  bytes: Bytes;
}

/** Правила записей (§10.4): порядок без повторов, поколения в пределах, `until ≥ e` у чата и `until = e` у доски. */
function entriesValid(what: 1 | 2, entries: HistEntry[]): boolean {
  return (
    inOrder(entries.map(({ author, e }) => ({ author, g: e }))) &&
    entries.every(
      ({ e, until }) =>
        isGeneration(e) && isGeneration(until) && (what === WHAT_CHAT ? until >= e : until === e),
    )
  );
}

/**
 * Собрать и запечатать ответ (§10.4). Пустой список — верный ответ «у меня этого нет». `iv` — 12 случайных байт.
 * Затёртый ключ в любой записи — `RangeError`.
 */
export async function buildHist(
  pair: PairKey,
  head: Omit<Hist, 'count' | 'body' | 'box' | 'bytes'>,
  responder: Card,
  requester: Card,
  entries: HistEntry[],
  iv: Bytes,
): Promise<Hist> {
  const { room, nonce, what } = head;
  if (!isWhat(what)) throw new RangeError('csk1: unknown kind of content keys');
  if (!equal(head.responder, responder.member) || !equal(head.requester, requester.member))
    throw new RangeError('csk1: hist members must match the cards');
  if (!equal(room, responder.room) || !equal(room, requester.room))
    throw new RangeError('csk1: hist cards must be of the same meeting');
  if (entries.length > ITEMS_MAX) throw new RangeError('csk1: hist must have at most 128 entries');
  const items = entries.flatMap(({ author, helloId, e, until, key }) => [
    sized(author, MEMBER_BYTES, 'member'),
    sized(helloId, HELLO_ID_BYTES, 'helloId'),
    u32(e),
    u32(until),
    sized(key, SECRET_BYTES, 'content key'),
  ]);
  entries.forEach(({ key }) => assertUnwipedKey(key));
  if (!entriesValid(what, entries))
    throw new RangeError('csk1: hist entries break the order or the until rule');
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

/** Формат. Пакет не открывается, но длина его обязана отвечать `count`: `28 + 88·count` байт. */
export async function parseHist(bytes: Bytes, room: Bytes): Promise<Hist | null> {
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
  if (box.length !== IV_BYTES + ENTRY_BYTES * count + TAG_BYTES) return null;
  const body = whole.slice(0, whole.length - box.length);
  return { room: room.slice(), responder, requester, nonce, what, count, body, box, bytes: whole };
}

function readEntries(plain: Bytes, { count, what }: Hist): HistEntry[] | null {
  const reader = new Reader(plain);
  const entries: HistEntry[] = [];
  for (let i = 0; i < count; i++) {
    const author = reader.take(MEMBER_BYTES);
    const helloId = reader.take(HELLO_ID_BYTES);
    const [e, until] = [reader.u32(), reader.u32()];
    const key = reader.take(SECRET_BYTES);
    if (!author || !helloId || e === null || until === null || !key) break;
    entries.push({ author, helloId, e, until, key });
  }
  if (entries.length === count && reader.done && entriesValid(what, entries)) return entries;
  // Ключи отвергнутого ответа — уже копии: сами собой они из памяти не уйдут.
  wipe(...entries.map(({ key }) => key));
  return null;
}

/**
 * Открыть ответ, адресованный мне, и проверить записи. Одна неверная запись отвергает ответ целиком (§1): `null`.
 * Пустой список — ответ «этого нет», а не отказ.
 */
export async function openHist(
  pair: PairKey,
  hist: Hist,
  responder: Card,
  me: Card,
): Promise<HistEntry[] | null> {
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
