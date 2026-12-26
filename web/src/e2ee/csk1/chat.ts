import { type Bytes, concat, fromBase64Url, label, Reader, toBase64Url, u32, u8 } from './bytes';
import type { Card } from './card';
import { assertUnwipedKey, generationNumber, isGeneration, LABEL, wipe } from './derive';
import { aesGcmOpen, aesGcmSeal, sha256, sign, verify } from './prim';

/**
 * Конверт сообщения чата (`csk1-wire.md`, §10.1).
 *
 * Ключ чата автора знают все его получатели, поэтому авторство держит не он, а подпись внутри конверта. Длина текста
 * видна лишь с точностью до 32 байт. `kind` здесь — просто байт: его значения задаёт чат.
 */

const VERSION = 0x01;
const MARK = 'e1:';
const NONCE_BYTES = 12;
const TAG_BYTES = 16;
const SIGNATURE_BYTES = 64;
const BLOCK_BYTES = 32;
/** `seq`, `kind`, длина тела и подпись: столько в открытом тексте и у пустого тела. */
const PLAIN_MIN_BYTES = 4 + 1 + 4 + SIGNATURE_BYTES;

/** Предел двоичного вида; строго то же, что `e1:` и не больше 32 768 знаков base64url в строке. */
export const ENVELOPE_MAX_BYTES = 24_576;
const ENVELOPE_MAX_SIGNS = MARK.length + (ENVELOPE_MAX_BYTES / 3) * 4;

export interface ChatMessage {
  /** С единицы на строку автора. */
  seq: number;
  kind: number;
  payload: Bytes;
}

/** Чьё сообщение: встреча и строка автора — своими копиями, потому что нужны и после первого ожидания. */
type Author = Pick<Card, 'room' | 'member'>;
const ownCopy = ({ room, member }: Card): Author => ({ room: room.slice(), member: member.slice() });

/** Проверяемые данные шифра: чей конверт, какой встречи и какого поколения. */
function envelopeAad(author: Author, g: number): Bytes {
  return concat(label(LABEL.chatAad), author.room, author.member, generationNumber(g));
}

/** Что подписывает автор. Метка — не та, что в `aad`; тело входит хэшем. */
async function signedData(author: Author, g: number, { seq, kind, payload }: ChatMessage): Promise<Bytes> {
  return concat(
    label(LABEL.chatSignature),
    author.room,
    author.member,
    generationNumber(g),
    u32(seq),
    u8(kind),
    await sha256(payload),
  );
}

/**
 * Запечатать сообщение ключом чата `CK[g]` своего поколения. `nonce` — 12 случайных байт, новые на каждое сообщение.
 * Не помещается в предел конверта или ключ затёрт — `RangeError`.
 */
export async function sealChat(
  chatKey: Bytes,
  author: Card,
  g: number,
  message: ChatMessage,
  ikPrivate: CryptoKey,
  nonce: Bytes,
): Promise<string> {
  assertUnwipedKey(chatKey);
  const { seq, kind } = message;
  if (seq === 0) throw new RangeError('csk1: chat seq starts at 1');
  const length = Math.ceil((PLAIN_MIN_BYTES + message.payload.length) / BLOCK_BYTES) * BLOCK_BYTES;
  if (1 + 4 + NONCE_BYTES + length + TAG_BYTES > ENVELOPE_MAX_BYTES)
    throw new RangeError('csk1: chat message is too long');
  const own = ownCopy(author);
  const payload = message.payload.slice();
  const iv = nonce.slice();
  // Ключ нужен после подписи. Поколение, затёртое тем временем, запечатало бы сообщение нулями.
  const key = chatKey.slice();
  try {
    const signature = await sign(ikPrivate, await signedData(own, g, { seq, kind, payload }));
    const plain = new Uint8Array(length);
    // Остаток до кратного 32 — нули: от 0 до 31 байта.
    plain.set(concat(u32(seq), u8(kind), u32(payload.length), payload, signature));
    const sealed = await aesGcmSeal(key, iv, plain, envelopeAad(own, g));
    return MARK + toBase64Url(concat(u8(VERSION), u32(g), iv, sealed));
  } finally {
    wipe(key);
  }
}

function split(envelope: string): { g: number; nonce: Bytes; sealed: Bytes } | null {
  // Конверт приходит из JSON: строка он или нет, никто не обещал.
  if (typeof envelope !== 'string') return null;
  if (envelope.length > ENVELOPE_MAX_SIGNS || !envelope.startsWith(MARK)) return null;
  const bytes = fromBase64Url(envelope.slice(MARK.length));
  if (!bytes) return null;
  const reader = new Reader(bytes);
  if (reader.u8() !== VERSION) return null;
  const g = reader.u32();
  const nonce = reader.take(NONCE_BYTES);
  const sealed = reader.rest();
  const length = sealed.length - TAG_BYTES;
  if (!isGeneration(g) || !nonce || length < PLAIN_MIN_BYTES || length % BLOCK_BYTES !== 0) return null;
  return { g, nonce, sealed };
}

/** Что видно без ключа: поколение автора; версия и длины при этом сверены. `null` — не конверт или вовсе не строка. */
export function readEnvelope(envelope: string): { g: number } | null {
  const parts = split(envelope);
  return parts && { g: parts.g };
}

/**
 * Открыть конверт ключом чата автора на поколении этого конверта: расшифровка, строгий разбор, подпись автора.
 * `null` — любое несовпадение; отличить «не тот ключ» от «не тот автор» по ответу нельзя.
 */
export async function openChat(
  chatKey: Bytes,
  author: Card,
  envelope: string,
): Promise<(ChatMessage & { g: number }) | null> {
  const parts = split(envelope);
  if (!parts) return null;
  const { g, nonce, sealed } = parts;
  const own = ownCopy(author);
  const plain = await aesGcmOpen(chatKey, nonce, sealed, envelopeAad(own, g));
  if (!plain) return null;
  const reader = new Reader(plain);
  const seq = reader.u32();
  const kind = reader.u8();
  const payload = reader.take(reader.u32() ?? -1);
  const signature = reader.take(SIGNATURE_BYTES);
  const padding = reader.rest();
  if (!seq || kind === null || !payload || !signature) return null;
  // Дополнение — только нули и меньше блока: у одного сообщения один открытый текст.
  if (padding.length >= BLOCK_BYTES || padding.some((byte) => byte !== 0)) return null;
  const message = { seq, kind, payload };
  if (!(await verify(author.ikKey, signature, await signedData(own, g, message)))) return null;
  return { ...message, g };
}
