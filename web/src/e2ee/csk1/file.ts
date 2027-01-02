import { type Bytes, bytesToUuid, concat, label, Reader, u32, u8, uuidToBytes } from './bytes';
import { LABEL, ROOM_BYTES, SECRET_BYTES, sized } from './derive';
import { aesGcmOpen, aesGcmSeal } from './prim';

/**
 * Файл чата (`csk1-wire.md`, «Файлы»): байты на сервере и сообщение вида `2`, которое о них говорит.
 *
 * **На сервере.** Файл и нули за ним, до ступени, — содержимое; оно не бывает пустым. Содержимое порезано на куски по
 * 64 КиБ, короче бывает только последний. Каждый запечатан отдельно и длиннее своего содержимого на 16 байт метки; куски
 * идут подряд, заголовка нет. Номер куска и то, последний ли он, несёт `nonce`, а файл и встречу — проверяемые данные.
 *
 * **Счёт получателя** — от одной длины шифртекста `L`, и больше ни от чего: кусков `n = ⌈L / 65 552⌉`, последний занимает
 * `L − (n − 1) · 65 552` байт. Годится только `17 ≤` последний `≤ 65 552` и `L ≤ 104 857 600`. Первые `n − 1` открываются
 * как «не последний», `n`-й — как «последний»: обрезанное, дописанное, переставленное или чужое не откроется. Открытого
 * должно хватить на размер из сообщения; что за ним — отрезается и не разбирается. Ступени получатель не знает.
 *
 * **Один кусок запечатывают один раз**: `nonce` — это номер куска, и другое содержимое под тем же номером и ключом
 * раскрыло бы оба. Держит это тот, кто зовёт {@link sealFileChunk}.
 */

/** Кусок содержимого и метка за ним. */
export const FILE_CHUNK_BYTES = 65_536;
export const FILE_TAG_BYTES = 16;
const SEALED_CHUNK_BYTES = FILE_CHUNK_BYTES + FILE_TAG_BYTES;
/** Больше шифртекста не бывает — что бы ни позволял сервер. */
export const FILE_MAX_BYTES = 104_857_600;
/** Самая малая ступень; каждая следующая крупнее на двадцатую, с округлением вверх. */
const STEP_MIN = 1024;

const NOTE_VERSION = 0x01;
const ID_BYTES = 16;
const NAME_MAX_BYTES = 1024;

/** Сколько содержимого помещается в `limit` байт шифртекста. */
function contentWithin(limit: number): number {
  const full = Math.floor(limit / SEALED_CHUNK_BYTES);
  return full * FILE_CHUNK_BYTES + Math.max(0, limit - full * SEALED_CHUNK_BYTES - FILE_TAG_BYTES);
}
const CONTENT_MAX_BYTES = contentWithin(FILE_MAX_BYTES);

/** До какого размера дополнить файл: точный размер выдаёт известный файл. `null` — файл не помещается в предел. */
export function contentSize(size: number, limit = FILE_MAX_BYTES): number | null {
  if (!Number.isInteger(size) || size < 0) throw new RangeError('csk1: file size must be a whole number');
  const most = contentWithin(Math.min(limit, FILE_MAX_BYTES));
  if (size > most || most === 0) return null;
  let step = STEP_MIN;
  while (step < size) step += Math.ceil(step / 20);
  return Math.min(step, most);
}

/** Сколько займёт содержимое на сервере. */
export const sealedSize = (content: number): number =>
  content + Math.ceil(content / FILE_CHUNK_BYTES) * FILE_TAG_BYTES;

/** Встреча и номер файла у ядра: к ним кусок привязан. */
export interface FilePlace {
  room: Bytes;
  id: string;
}

function idBytes(id: string): Bytes {
  const bytes = uuidToBytes(id);
  if (!bytes) throw new RangeError('csk1: file id must be a canonical uuid');
  return bytes;
}

const chunkNonce = (index: number, last: boolean): Bytes =>
  concat(new Uint8Array(7), u32(index), u8(last ? 1 : 0));
const fileAad = ({ room, id }: FilePlace): Bytes =>
  concat(label(LABEL.file), sized(room, ROOM_BYTES, 'room'), idBytes(id));

/** Запечатать кусок содержимого: под одним ключом один номер — только один раз. */
export async function sealFileChunk(
  key: Bytes,
  place: FilePlace,
  index: number,
  last: boolean,
  plain: Bytes,
): Promise<Bytes> {
  if (!plain.length || plain.length > FILE_CHUNK_BYTES || (!last && plain.length < FILE_CHUNK_BYTES))
    throw new RangeError('csk1: only the last file chunk may be short, and none is empty');
  return aesGcmSeal(key.slice(), chunkNonce(index, last), plain.slice(), fileAad(place));
}

/** Что о файле говорит сообщение вида `2`. Имя здесь — как его назвал автор: вычистит его тот, кто покажет. */
export interface FileNote {
  /** Номер у ядра, канонической записью. */
  id: string;
  /** Ключ этого файла, и только его. */
  key: Bytes;
  /** Размер без дополнения. */
  size: number;
  name: string;
}

/**
 * Открыть файл по мере того, как приходят его байты; `take` получает содержимое по порядку, без дополнения. `false` — файл
 * повреждён, и всё отданное в `take` надо выбросить: годится он только целиком. Ошибка чтения — ошибкой и выходит.
 */
export async function openFile(
  { id, key, size }: Pick<FileNote, 'id' | 'key' | 'size'>,
  room: Bytes,
  pieces: AsyncIterable<Uint8Array>,
  take: (plain: Bytes) => void,
): Promise<boolean> {
  const [own, aad] = [key.slice(), fileAad({ room, id })];
  const chunk = new Uint8Array(SEALED_CHUNK_BYTES);
  let [filled, index, left, total] = [0, 0, size, 0];
  const open = async (last: boolean): Promise<boolean> => {
    const plain = await aesGcmOpen(own, chunkNonce(index++, last), chunk.subarray(0, filled), aad);
    if (!plain) return false;
    filled = 0;
    if (left > 0) take(plain.subarray(0, left));
    left = Math.max(0, left - plain.length);
    return true;
  };
  for await (const piece of pieces) {
    total += piece.length;
    if (total > FILE_MAX_BYTES) return false;
    for (let at = 0; at < piece.length;) {
      // Полный кусок ждёт следующего байта: пока его нет, он может оказаться последним.
      if (filled === SEALED_CHUNK_BYTES && !(await open(false))) return false;
      const part = piece.subarray(at, at + SEALED_CHUNK_BYTES - filled);
      chunk.set(part, filled);
      filled += part.length;
      at += part.length;
    }
  }
  return filled > FILE_TAG_BYTES && (await open(true)) && left === 0;
}

/** Тело сообщения о файле. Негодное — ошибка вызывающего: вычистить имя и сверить размер он обязан раньше. */
export function buildFileNote({ id, key, size, name }: FileNote): Bytes {
  if (!Number.isInteger(size) || size < 0 || size > CONTENT_MAX_BYTES)
    throw new RangeError('csk1: file size is out of range');
  const text = new TextEncoder().encode(name);
  const head = concat(u8(NOTE_VERSION), idBytes(id), sized(key, SECRET_BYTES, 'file key'), u32(0), u32(size));
  const payload = concat(head, text);
  // Непарный суррогат `TextEncoder` молча заменил бы другим знаком.
  const read = readFileNote(payload);
  if (read === null || read === 'newer' || read.name !== name)
    throw new RangeError('csk1: file name must be 1 to 1024 bytes of UTF-8');
  return payload;
}

/** `null` — не разобрать; `newer` — тело новой версии: его покажет новая страница. */
export function readFileNote(payload: Bytes): FileNote | 'newer' | null {
  const reader = new Reader(payload);
  const version = reader.u8();
  if (version === null) return null;
  if (version !== NOTE_VERSION) return 'newer';
  const id = reader.take(ID_BYTES);
  const key = reader.take(SECRET_BYTES);
  const [high, size] = [reader.u32(), reader.u32()];
  const name = reader.rest();
  if (!id || !key || high !== 0 || size === null || size > CONTENT_MAX_BYTES) return null;
  if (!name.length || name.length > NAME_MAX_BYTES) return null;
  try {
    const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
    return { id: bytesToUuid(id), key, size, name: decoder.decode(name) };
  } catch {
    return null;
  }
}
