import { type Bytes, concat, label, Reader, u32 } from './bytes';
import {
  assertUnwipedKey,
  generationNumber,
  isGeneration,
  LABEL,
  MEMBER_BYTES,
  ROOM_BYTES,
  sized,
} from './derive';
import { aesGcmOpen, aesGcmSeal } from './prim';

/**
 * Превью показа экрана (`csk1-wire.md`, §10.2). Приёмник берёт только растущую пару (`g`, `counter`) — за этим следит
 * уже состояние встречи; здесь оба числа — в проверяемых данных, так что подменить их нельзя.
 *
 * Превью не подписано: ключ `K_prev` знают все получатели отправителя, и метка говорит лишь «прислал один из них».
 */

const NONCE_BYTES = 12;
const TAG_BYTES = 16;
const HEAD_BYTES = 4 + 4 + NONCE_BYTES;
/** Сообщение целиком — не больше: столько вмещает поле превью у ядра (§10.2). */
const MESSAGE_MAX_BYTES = 15_000;
const IMAGE_MAX_BYTES = MESSAGE_MAX_BYTES - HEAD_BYTES - TAG_BYTES;

function previewAad(room: Bytes, member: Bytes, g: number, counter: number): Bytes {
  return concat(
    label(LABEL.preview),
    sized(room, ROOM_BYTES, 'room'),
    sized(member, MEMBER_BYTES, 'member'),
    generationNumber(g),
    u32(counter),
  );
}

/** `counter` — с 1 в каждом поколении, картинка — от 1 до 14 964 байт, ключ не затёрт; иначе `RangeError`. */
export async function sealPreview(
  previewKey: Bytes,
  room: Bytes,
  member: Bytes,
  g: number,
  counter: number,
  nonce: Bytes,
  image: Bytes,
): Promise<Bytes> {
  assertUnwipedKey(previewKey);
  if (counter === 0) throw new RangeError('csk1: preview counter starts at 1');
  if (image.length < 1 || image.length > IMAGE_MAX_BYTES)
    throw new RangeError('csk1: preview image must be 1 to 14964 bytes');
  const iv = nonce.slice();
  const sealed = await aesGcmSeal(previewKey, iv, image.slice(), previewAad(room, member, g, counter));
  return concat(u32(g), u32(counter), iv, sealed);
}

/** Пределы §10.2 видны без ключа, поэтому сверяются до расшифровки. */
function split(bytes: Bytes): { g: number; counter: number; nonce: Bytes; sealed: Bytes } | null {
  if (bytes.length > MESSAGE_MAX_BYTES) return null;
  const reader = new Reader(bytes);
  const g = reader.u32();
  const counter = reader.u32();
  const nonce = reader.take(NONCE_BYTES);
  const sealed = reader.rest();
  if (!isGeneration(g) || !counter || !nonce || sealed.length <= TAG_BYTES) return null;
  return { g, counter, nonce, sealed };
}

/** Что видно без ключа: по поколению приёмник выбирает ключ, по счётчику — нужно ли открывать. */
export function readPreview(bytes: Bytes): { g: number; counter: number } | null {
  const parts = split(bytes);
  return parts && { g: parts.g, counter: parts.counter };
}

export async function openPreview(
  previewKey: Bytes,
  room: Bytes,
  member: Bytes,
  bytes: Bytes,
): Promise<Bytes | null> {
  const parts = split(bytes);
  if (!parts) return null;
  return aesGcmOpen(previewKey, parts.nonce, parts.sealed, previewAad(room, member, parts.g, parts.counter));
}
