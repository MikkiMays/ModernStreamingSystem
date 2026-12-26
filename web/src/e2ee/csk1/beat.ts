import { type Bytes, concat, equal, Reader, u32 } from './bytes';
import {
  assertUnwipedKey,
  generationNumber,
  hasPrefix,
  isGeneration,
  MEMBER_BYTES,
  prefix,
  SECRET_BYTES,
  sized,
} from './derive';
import { hmac } from './prim';

/**
 * Отметка `beat` — 61 байт (`csk1-wire.md`, §10.5): по ней получатель узнаёт последний номер сообщения чата автора и
 * то, что у автора уже новое поколение. Больше ни на что не влияет.
 */

const TYPE_BEAT = 0x30;
/** Метка — первые 16 байт HMAC: отметка идёт часто, а подделать 128 бит всё равно нельзя. */
const MAC_BYTES = 16;

export interface Beat {
  room: Bytes;
  member: Bytes;
  g: number;
  /** Номер последнего сообщения чата автора; 0 — он ещё ничего не писал. */
  chatSeq: number;
  bytes: Bytes;
}

async function truncatedMac(beatKey: Bytes, head: Bytes): Promise<Bytes> {
  return (await hmac(sized(beatKey, SECRET_BYTES, 'beat key'), head)).slice(0, MAC_BYTES);
}

/** Затёртый ключ — `RangeError`: такую отметку посчитал бы всякий. */
export async function buildBeat(
  room: Bytes,
  member: Bytes,
  g: number,
  chatSeq: number,
  beatKey: Bytes,
): Promise<Beat> {
  assertUnwipedKey(beatKey);
  const head = concat(
    prefix(TYPE_BEAT, room),
    sized(member, MEMBER_BYTES, 'member'),
    generationNumber(g),
    u32(chatSeq),
  );
  const own = { room: room.slice(), member: member.slice(), g, chatSeq };
  return { ...own, bytes: concat(head, await truncatedMac(beatKey, head)) };
}

/** Только формат: поколение видно и тому, у кого ключа ещё нет, — по нему он и поймёт, что пора просить. */
export function parseBeat(bytes: Bytes, room: Bytes): Beat | null {
  const whole = bytes.slice();
  const reader = new Reader(whole);
  if (!hasPrefix(reader, TYPE_BEAT, room)) return null;
  const member = reader.take(MEMBER_BYTES);
  const g = reader.u32();
  const chatSeq = reader.u32();
  const mac = reader.take(MAC_BYTES);
  if (!member || !isGeneration(g) || chatSeq === null || !mac || !reader.done) return null;
  return { room: room.slice(), member, g, chatSeq, bytes: whole };
}

/** Метка сошлась. Усечённую метку `subtle.verify` не проверит — сравнение своё, за постоянное время (§1). */
export async function beatAuthentic(beat: Beat, beatKey: Bytes): Promise<boolean> {
  const at = beat.bytes.length - MAC_BYTES;
  const [head, mac] = [beat.bytes.slice(0, at), beat.bytes.slice(at)];
  return equal(await truncatedMac(beatKey, head), mac);
}
