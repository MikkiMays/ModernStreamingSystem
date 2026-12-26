import { ascending, type Bytes, concat, equal, Reader, u32, u8 } from './bytes';
import type { Card } from './card';
import {
  assertUnwiped,
  boxKey,
  forward,
  type Generation,
  generationFromBox,
  generationNumber,
  hasPrefix,
  HID_BYTES,
  isGeneration,
  MEMBER_BYTES,
  type OwnGeneration,
  type PairKey,
  prefix,
  type ReceivedGeneration,
  sized,
  wipe,
} from './derive';
import { aesGcmOpen, aesGcmSeal, sha256, sign, verify } from './prim';

/**
 * Сообщение `key` и пакеты получателям (`csk1-wire.md`, §5).
 *
 * Тело объявляет поколение отправителя и список тех, кому известен его ключ; пакет несёт секрет поколения одному
 * получателю. Кому выдавать — решает состояние встречи (§6), не этот файл.
 */

const TYPE_KEY = 0x10;
const SIGNATURE_BYTES = 64;
const IV_BYTES = 12;
/** Получателей у отправителя — не больше (§5.1, §15). */
export const LIST_MAX = 64;

/** `iv` (12), `GS` (32), метка (16). */
export const BOX_FRESH_BYTES = 60;
/** `iv` (12), `GS ‖ CC ‖ BK` (96), метка (16). */
export const BOX_CONTINUED_BYTES = 124;

/** Дальше вперёд по одному телу не выводят (§8.2, 5б). */
const ADVANCE_LIMIT = 64;

/** Разобранное тело: формат и пределы сошлись, подпись НЕ проверена. Секрета по нему не получить. */
export interface KeyMessage {
  room: Bytes;
  /** Строка отправителя. */
  member: Bytes;
  g: number;
  /** Номер первого поколения отрезка. */
  run: number;
  /** `hid` получателей по 16 байт, по возрастанию, без повторов. */
  list: Bytes[];
  body: Bytes;
  /** `H(body)` — соль ключа каждого пакета; подпись в него не входит. */
  bodyHash: Bytes;
  signature: Bytes;
  bytes: Bytes;
}

/**
 * Тело, подпись которого проверена ключом `IK` карточки отправителя. Получить его можно только из `buildKey`,
 * `verifyKey` и `acceptKey`.
 */
export interface SignedKey extends KeyMessage {
  /** `helloId` карточки, чьим `IK` проверена подпись (у своего тела — своей карточки). */
  readonly signer: Bytes;
}

/**
 * Тела, прошедшие проверку. Секрет выдаётся и открывается только под телом из этого списка: похожий объект с теми же
 * полями — `TypeError` (§5.2, §8.4).
 *
 * Это защита от честной ошибки вызывающего кода — забытой проверки подписи, — а не от враждебного кода той же
 * страницы: у него и так есть все ключи. `structuredClone` и `postMessage` отметку не переносят, и так задумано: на
 * другой стороне тело проверяют заново.
 */
const verified = new WeakSet<KeyMessage>();

function assertVerified(key: SignedKey): void {
  if (!verified.has(key)) throw new TypeError('csk1: the signature of this key message was not verified');
}

const listed = (message: KeyMessage, hid: Bytes) => message.list.some((it) => equal(it, hid));

/** Поколение — той же встречи и той же карточки, что проверенное тело: от них выведены его ключи (§4). */
const sameSender = ({ room, sender }: Generation, key: SignedKey) =>
  equal(room, key.room) && equal(sender, key.signer);

/** Карточка отправителя своими копиями: она нужна и после первого ожидания, а массивы её — память вызывающего. */
const ownCopy = ({ room, member, helloId, hid, ikKey }: Card) => ({
  room: room.slice(),
  member: member.slice(),
  helloId: helloId.slice(),
  hid: hid.slice(),
  ikKey,
});

/** Собрать и подписать своё тело (§5.1). Список — уже отсортированный и без своей карточки, иначе `RangeError`. */
export async function buildKey(
  body: { g: number; run: number; list: Bytes[] },
  sender: Card,
  ikPrivate: CryptoKey,
): Promise<SignedKey> {
  const { g, run } = body;
  if (run < 1 || run > g) throw new RangeError('csk1: run must be within 1 and g');
  if (body.list.length > LIST_MAX) throw new RangeError('csk1: too many recipients');
  const list = body.list.map((hid) => sized(hid, HID_BYTES, 'hid'));
  if (!ascending(list)) throw new RangeError('csk1: recipients must be sorted and unique');
  const own = ownCopy(sender);
  const bytes = concat(
    prefix(TYPE_KEY, own.room),
    sized(own.member, MEMBER_BYTES, 'member'),
    generationNumber(g),
    u32(run),
    u8(list.length),
    ...list,
  );
  const key = await verifyAs(own, concat(bytes, await sign(ikPrivate, bytes)));
  // Собранное проходит ту же приёмку, что у получателя: свой `hid` в списке и чужой ключ подписи наружу не выйдут.
  if (!key) throw new RangeError('csk1: recipients or signing key do not fit the card of the sender');
  return key;
}

/**
 * Формат и ограничения §5.1, для которых карточка не нужна: `ROOM`, поколение, `1 ≤ run ≤ g`, не больше 64 записей,
 * строгий порядок. Подпись и строку отправителя сверяет `verifyKey`.
 */
export async function parseKey(bytes: Bytes, room: Bytes): Promise<KeyMessage | null> {
  const whole = bytes.slice();
  const reader = new Reader(whole);
  if (!hasPrefix(reader, TYPE_KEY, room)) return null;
  const member = reader.take(MEMBER_BYTES);
  const g = reader.u32();
  const run = reader.u32();
  const count = reader.u8();
  if (!member || !isGeneration(g) || run === null || count === null) return null;
  if (run < 1 || run > g || count > LIST_MAX) return null;
  const list: Bytes[] = [];
  for (let i = 0; i < count; i++) {
    const hid = reader.take(HID_BYTES);
    if (!hid) return null;
    list.push(hid);
  }
  const signature = reader.take(SIGNATURE_BYTES);
  if (!signature || !reader.done || !ascending(list)) return null;
  const body = whole.slice(0, whole.length - SIGNATURE_BYTES);
  return {
    room: room.slice(),
    member,
    g,
    run,
    list,
    body,
    bodyHash: await sha256(body),
    signature,
    bytes: whole,
  };
}

/**
 * Проверить, что тело — от этой карточки (§5.1): встреча и `MEMBER` тела — её, её `hid` в списке нет, подпись её `IK`
 * верна. Ответ — новый замороженный объект со своими копиями, прочитанный из самих подписанных байтов: что бы потом
 * ни случилось с `message`, проверенного оно не изменит.
 */
export async function verifyKey(message: KeyMessage, sender: Card): Promise<SignedKey | null> {
  return verifyAs(ownCopy(sender), message.bytes);
}

async function verifyAs(sender: ReturnType<typeof ownCopy>, bytes: Bytes): Promise<SignedKey | null> {
  const own = await parseKey(bytes, sender.room);
  if (!own || !equal(own.member, sender.member) || listed(own, sender.hid)) return null;
  if (!(await verify(sender.ikKey, own.signature, own.body))) return null;
  Object.freeze(own.list);
  const key = Object.freeze({ ...own, signer: sender.helloId });
  verified.add(key);
  return key;
}

/** Разобрать и проверить разом (§8.2, 1). `null` — не разобралось, не та встреча или не от этой карточки. */
export async function acceptKey(bytes: Bytes, room: Bytes, sender: Card): Promise<SignedKey | null> {
  const own = ownCopy(sender);
  const message = await parseKey(bytes, room);
  return message && verifyAs(own, message.bytes);
}

/**
 * Запечатать секрет поколения получателю (§5.2) — только строке из списка тела. Открытый текст выбирает тело: при
 * `run = g` — один `GS`, при `run < g` — ещё `CC` и `BK`, потому что из `GS` середины отрезка их не вывести.
 *
 * `iv` — 12 случайных байт, новые на каждый пакет: повторная выдача того же поколения идёт под тем же ключом.
 */
export async function sealBox(
  pair: PairKey,
  key: SignedKey,
  recipient: Card,
  generation: OwnGeneration,
  iv: Bytes,
): Promise<Bytes> {
  assertVerified(key);
  if (generation.origin !== 'own') throw new TypeError('csk1: only an own generation is given out');
  assertUnwiped(generation);
  if (generation.g !== key.g || generation.run !== key.run)
    throw new RangeError('csk1: generation is not the one announced by the body');
  if (!sameSender(generation, key))
    throw new RangeError('csk1: generation is of another meeting or another sender');
  if (!equal(recipient.room, key.room)) throw new RangeError('csk1: recipient is of another meeting');
  if (!listed(key, recipient.hid)) throw new RangeError('csk1: recipient is not in the list of the body');
  const nonce = sized(iv, IV_BYTES, 'iv').slice();
  const { g, run, gs, cc, bk } = generation;
  const secrets = [run === g ? gs.slice() : concat(gs, cc, bk)];
  try {
    const sealKey = await boxKey(pair, key.bodyHash, key.signer, recipient.helloId);
    secrets.push(sealKey);
    return concat(nonce, await aesGcmSeal(sealKey, nonce, secrets[0]!));
  } finally {
    wipe(...secrets);
  }
}

/**
 * Открыть свой пакет (§5.2). Моего `hid` нет в списке тела или моя карточка из другой встречи — `null` ещё до ключа:
 * секрет поколения — только тем, кого тело назвало (§8.2, 5в). `null` и тогда, когда длина не отвечает `run` тела
 * или пакет не открылся: ключ его привязан к телу, к обеим карточкам и к направлению. Секрет из одних нулей — тоже
 * `null` (`generationFromBox`).
 */
export async function openBox(
  pair: PairKey,
  key: SignedKey,
  me: Card,
  box: Bytes,
): Promise<ReceivedGeneration | null> {
  assertVerified(key);
  if (!equal(me.room, key.room) || !listed(key, me.hid)) return null;
  const { g, run, bodyHash } = key;
  const [room, signer] = [key.room.slice(), key.signer.slice()];
  if (box.length !== (run === g ? BOX_FRESH_BYTES : BOX_CONTINUED_BYTES)) return null;
  const [iv, sealed] = [box.slice(0, IV_BYTES), box.slice(IV_BYTES)];
  const secrets: Bytes[] = [];
  try {
    const sealKey = await boxKey(pair, bodyHash, signer, me.helloId);
    secrets.push(sealKey);
    const plain = await aesGcmOpen(sealKey, iv, sealed);
    if (!plain) return null;
    secrets.push(plain);
    return await generationFromBox(room, signer, g, run, plain);
  } finally {
    wipe(...secrets);
  }
}

/**
 * Вывод вперёд по подписанному телу, когда пакета нет (§8.2, 5б). `null`, если моя карточка из другой встречи или
 * моего `hid` нет в списке тела; если секрет — другой встречи или другого отправителя; если отрезок секрета — не
 * отрезок тела, если тело не новее секрета или если до него больше 64 поколений.
 *
 * Сверяется именно отрезок секрета: номера `from.g ≥ run` мало (§8.2, §8.4). Свежее поколение случайно и связи с
 * прежним отрезком не имеет (§4), так что выведенное через границу отрезка ключом отправителя не было бы. То же с
 * чужим секретом: номера и отрезки у отправителей свои и легко совпадают, а ключ вышел бы ничей.
 *
 * Затёртый секрет — ошибка вызывающего, `RangeError`, что бы ни говорило тело. Сообщением из сети до неё не довести:
 * нулевых секретов `openBox` не впускает.
 */
export async function advanceGeneration(
  key: SignedKey,
  me: Card,
  from: ReceivedGeneration,
): Promise<ReceivedGeneration | null> {
  assertVerified(key);
  if (from.origin !== 'received') throw new TypeError('csk1: only a received generation is advanced');
  assertUnwiped(from);
  if (!equal(me.room, key.room) || !listed(key, me.hid)) return null;
  if (!sameSender(from, key)) return null;
  if (from.run !== key.run || from.g >= key.g || key.g - from.g > ADVANCE_LIMIT) return null;
  return forward(from, key.g);
}
