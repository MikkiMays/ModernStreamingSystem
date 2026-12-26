import { type Bytes, concat, equal, Reader, u32, u8 } from './bytes';
import { hasPrefix, HID_BYTES, MEMBER_BYTES, prefix, SECRET_BYTES, sized } from './derive';
import { hmac, hmacVerify, importEcdhPublic, importSignPublic, sha256, sign, verify } from './prim';

/**
 * Карточка участника `hello` и запись о картинке `profile` (`csk1-wire.md`, §3).
 *
 * Карточка связывает строку встречи с двумя открытыми ключами, именем и картинкой. Первая принятая карточка строки
 * закрепляется, но это уже состояние встречи: здесь — только байты, подпись и доказательство ссылки.
 */

const TYPE_HELLO = 0x01;
const TYPE_PROFILE = 0x02;

const POINT_BYTES = 65;
const SIGNATURE_BYTES = 64;
const PROOF_BYTES = 32;
/** SHA-256 байтов картинки; 32 нулевых байта — картинки нет (§3.1). */
const AVATAR_BYTES = 32;
const NAME_MAX_BYTES = 120;
/** Карточка с именем в один байт без доказательства и с именем в 120 байт с ним (§15). */
const CARD_MIN_BYTES = 267;
const CARD_MAX_BYTES = 418;

const FLAG_PLAIN = 0x00;
const FLAG_PROOF = 0x01;

export interface CardCore {
  room: Bytes;
  member: Bytes;
  /** Открытый ключ подписи строки, 65 байт. */
  ik: Bytes;
  /** Открытый ключ согласования строки, 65 байт. */
  ek: Bytes;
  name: string;
  avatar: Bytes;
  /** Поколение секрета ссылки; у карточки без доказательства — 0. */
  gen: number;
}

export interface Card extends CardCore {
  /** Есть, только если `flag = 0x01`. */
  proof: Bytes | null;
  core: Bytes;
  signed: Bytes;
  signature: Bytes;
  bytes: Bytes;
  /** `H(signed)` — подпись в него не входит. */
  helloId: Bytes;
  /** Первые 16 байт `helloId` — для списков получателей. */
  hid: Bytes;
  ikKey: CryptoKey;
  ekKey: CryptoKey;
}

const encoder = new TextEncoder();
// `ignoreBOM: true` — метку порядка байтов в начале имени НЕ выбрасывать: молча пропущенная, она миновала бы перечень
// ниже. `fatal` — неверный UTF-8 отвергается, а не заменяется знаком U+FFFD.
const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

/**
 * Знаки, которых в имени нет (§3.1), — промежутками, оба конца включительно: управляющие, невидимые и меняющие
 * направление соседнего текста. Имя показывают многие места трёх клиентов, а разбор — один, поэтому правило здесь.
 *
 * Перечень закреплён версией протокола: ни таблиц, ни свойств Юникода, иначе два клиента с разными его версиями
 * разошлись бы в том, верна ли карточка. U+200C, U+200D, селекторы начертания и письмо справа налево допустимы.
 */
const REFUSED_IN_NAME: readonly (readonly [number, number])[] = [
  [0x0000, 0x001f],
  [0x007f, 0x009f],
  [0x00ad, 0x00ad],
  [0x061c, 0x061c],
  [0x200b, 0x200b],
  [0x200e, 0x200f],
  [0x2028, 0x202e],
  [0x2060, 0x206f],
  [0xfeff, 0xfeff],
  [0xfff9, 0xfffb],
];

function refusedInName(sign: string): boolean {
  const point = sign.codePointAt(0)!;
  return REFUSED_IN_NAME.some(([first, last]) => point >= first && point <= last);
}

/** Имя из байтов карточки: от 1 до 120 байт верного UTF-8 без запрещённых знаков (§3.1), иначе `null`. */
export function readName(bytes: Bytes | null): string | null {
  if (!bytes || bytes.length < 1 || bytes.length > NAME_MAX_BYTES) return null;
  try {
    const name = decoder.decode(bytes);
    return Array.from(name).some(refusedInName) ? null : name;
  } catch {
    return null;
  }
}

/**
 * Имя для своей карточки из того, что ввёл человек (§3.1). Пустая строка — имени не осталось: запасное подставляет
 * вызывающий.
 *
 * Непустой результат сборка карточки принимает всегда. Порядок шагов важен: NFC удлиняет некоторые знаки, поэтому
 * обрезка — после неё, а знаки убираются за один проход, чтобы половины разорванного знака не срослись в новый.
 */
export function cardName(raw: string): string {
  const kept = Array.from(raw).filter((sign) => !refusedInName(sign) && !/^[\ud800-\udfff]$/.test(sign));
  let name = '';
  let size = 0;
  for (const sign of kept.join('').normalize('NFC').trim()) {
    size += encoder.encode(sign).length;
    if (size > NAME_MAX_BYTES) break;
    name += sign;
  }
  return name.trimEnd();
}

/** Своё имя сборка молча не чистит: это дело `cardName`, а здесь негодное имя — ошибка вызывающего. */
function writeName(name: string): Bytes {
  const bytes = encoder.encode(name);
  // Непарный суррогат `TextEncoder` молча заменил бы, и в карточке стояло бы не то имя, с которым человек вошёл.
  if (readName(bytes) !== name)
    throw new RangeError('csk1: name must be 1 to 120 bytes of UTF-8 without control signs');
  return bytes;
}

/**
 * Собрать и подписать свою карточку (§3.1). `linkProofKey` — `LK` поколения `core.gen`; `null` — секрета ссылки у
 * клиента нет: `flag = 0x00`, и поколение тогда обязано быть нулём.
 */
export async function buildCard(
  core: CardCore,
  linkProofKey: Bytes | null,
  ikPrivate: CryptoKey,
): Promise<Card> {
  if (!linkProofKey && core.gen !== 0) throw new RangeError('csk1: card without a proof must have gen 0');
  if (equal(core.ik, core.ek)) throw new RangeError('csk1: IK and EK must differ');
  const name = writeName(core.name);
  const [room, member] = [core.room.slice(), core.member.slice()];
  const head = concat(
    prefix(TYPE_HELLO, room),
    sized(member, MEMBER_BYTES, 'member'),
    sized(core.ik, POINT_BYTES, 'IK'),
    sized(core.ek, POINT_BYTES, 'EK'),
    u8(name.length),
    name,
    sized(core.avatar, AVATAR_BYTES, 'avatar'),
    u8(core.gen),
  );
  const proof = linkProofKey && (await hmac(sized(linkProofKey, SECRET_BYTES, 'link proof key'), head));
  const signed = concat(head, u8(proof ? FLAG_PROOF : FLAG_PLAIN), proof ?? new Uint8Array(0));
  const card = await acceptCard(concat(signed, await sign(ikPrivate, signed)), room, member);
  // Своя карточка проходит ту же проверку, что и чужая: не те ключи всплывут здесь, а не отказом у всей встречи.
  if (!card) throw new RangeError('csk1: card keys are not a valid P-256 pair');
  return card;
}

/**
 * «Карточка принимается», §3.1: разбор; `ROOM` этой встречи; `MEMBER` — строка, за которую ядро карточку отдало; обе
 * точки импортируются; `IK ≠ EK`; подпись верна. Иначе — `null`.
 *
 * Неверное доказательство ссылки — не ошибка карточки: участник просто не проверен (`cardProves`). Совпадение ключей
 * с карточкой другой строки — тоже: личного ключа у повторившего нет.
 */
export async function acceptCard(bytes: Bytes, room: Bytes, deliveredFor: Bytes): Promise<Card | null> {
  // Копия — до первого `await`: проверено и сохранено будет одно и то же, что бы ни стало с буфером вызывающего.
  const [whole, ownRoom] = [bytes.slice(), room.slice()];
  const reader = new Reader(whole);
  if (!hasPrefix(reader, TYPE_HELLO, ownRoom)) return null;
  const member = reader.take(MEMBER_BYTES);
  const ik = reader.take(POINT_BYTES);
  const ek = reader.take(POINT_BYTES);
  const name = readName(reader.take(reader.u8() ?? 0));
  const avatar = reader.take(AVATAR_BYTES);
  const gen = reader.u8();
  const flag = reader.u8();
  const proof = flag === FLAG_PROOF ? reader.take(PROOF_BYTES) : null;
  const signature = reader.take(SIGNATURE_BYTES);
  if (!member || !ik || !ek || name === null || !avatar || gen === null || !signature || !reader.done)
    return null;
  if (flag !== FLAG_PROOF && (flag !== FLAG_PLAIN || gen !== 0)) return null;
  if (!equal(member, deliveredFor) || equal(ik, ek)) return null;

  const signed = whole.slice(0, whole.length - SIGNATURE_BYTES);
  const core = signed.slice(0, signed.length - 1 - (proof?.length ?? 0));
  const [ikKey, ekKey] = await Promise.all([importSignPublic(ik), importEcdhPublic(ek)]);
  if (!ikKey || !ekKey || !(await verify(ikKey, signature, signed))) return null;
  const helloId = await sha256(signed);
  return {
    room: ownRoom,
    member,
    ik,
    ek,
    name,
    avatar,
    gen,
    proof,
    core,
    signed,
    signature,
    bytes: whole,
    helloId,
    hid: helloId.slice(0, HID_BYTES),
    ikKey,
    ekKey,
  };
}

/**
 * `helloId` и `hid` по байтам карточки БЕЗ проверки подписи и без разбора: только длина и хэш. Годится, чтобы дёшево
 * узнать уже известную карточку; фактом о строке не является, и закреплять по нему нельзя. `null` — длина не карточки.
 */
export async function unverifiedCardIds(bytes: Bytes): Promise<{ helloId: Bytes; hid: Bytes } | null> {
  if (bytes.length < CARD_MIN_BYTES || bytes.length > CARD_MAX_BYTES) return null;
  const helloId = await sha256(bytes.slice(0, bytes.length - SIGNATURE_BYTES));
  return { helloId, hid: helloId.slice(0, HID_BYTES) };
}

/**
 * `linked`, §3.1: у карточки есть доказательство этого поколения секрета ссылки, и оно сошлось с `core`. Считает
 * каждый сам, у кого есть секрет; чужому слову «проверен» устройство не верит.
 */
export async function cardProves(card: Card, linkProofKey: Bytes, gen: number): Promise<boolean> {
  sized(linkProofKey, SECRET_BYTES, 'link proof key');
  if (card.proof === null || card.gen !== gen) return false;
  return hmacVerify(linkProofKey, card.core.slice(), card.proof.slice());
}

export interface Profile {
  member: Bytes;
  counter: number;
  avatar: Bytes;
  bytes: Bytes;
}

/** Запись о новой картинке (§3.2). Счётчик — с единицы: у самой карточки он 0, и запись с нулём не примет никто. */
export async function buildProfile(
  room: Bytes,
  member: Bytes,
  counter: number,
  avatar: Bytes,
  ikPrivate: CryptoKey,
): Promise<Profile> {
  if (counter === 0) throw new RangeError('csk1: profile counter starts at 1');
  const signed = concat(
    prefix(TYPE_PROFILE, room),
    sized(member, MEMBER_BYTES, 'member'),
    u32(counter),
    sized(avatar, AVATAR_BYTES, 'avatar'),
  );
  const own = { member: member.slice(), counter, avatar: avatar.slice() };
  return { ...own, bytes: concat(signed, await sign(ikPrivate, signed)) };
}

/**
 * §3.2: подписана ключом закреплённой карточки этой же строки, и счётчик больше `lastCounter` — последнего принятого
 * для неё (у карточки он 0). Иначе — `null`.
 */
export async function acceptProfile(
  bytes: Bytes,
  room: Bytes,
  card: Card,
  lastCounter: number,
): Promise<Profile | null> {
  const whole = bytes.slice();
  const reader = new Reader(whole);
  if (!hasPrefix(reader, TYPE_PROFILE, room)) return null;
  const member = reader.take(MEMBER_BYTES);
  const counter = reader.u32();
  const avatar = reader.take(AVATAR_BYTES);
  const signature = reader.take(SIGNATURE_BYTES);
  if (!member || counter === null || !avatar || !signature || !reader.done) return null;
  if (!equal(member, card.member) || counter <= lastCounter) return null;
  const signed = whole.slice(0, whole.length - SIGNATURE_BYTES);
  return (await verify(card.ikKey, signature, signed)) ? { member, counter, avatar, bytes: whole } : null;
}
