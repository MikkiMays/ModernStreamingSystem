import type { Bytes } from '../bytes';

/**
 * RED (RFC 2198): заголовки блоков открыты, каждый блок — самостоятельная единица Opus. Так сервер, не зная о
 * шифровании, режет RED на Opus для слушателя без RED и клеит обратно.
 *
 * |1|  тип нагрузки, 7  |  сдвиг метки RTP, 14  |  длина, 10  |   — четыре байта на избыточный блок
 * |0|  тип нагрузки, 7  |                                         — основной блок, один байт
 */
export const RED_BLOCK_MAX = 1023;

export interface RedBlock {
  payloadType: number;
  /** На сколько отсчётов RTP блок старше пакета; у основного — 0. */
  offset: number;
  data: Uint8Array;
}

/** Блоки в порядке пакета, основной — последним. `null` — не RED. */
export function parseRed(packet: Uint8Array): RedBlock[] | null {
  const heads: { payloadType: number; offset: number; length: number }[] = [];
  let at = 0;
  while (at < packet.length && packet[at]! & 0x80) {
    if (at + 4 > packet.length) return null;
    heads.push({
      payloadType: packet[at]! & 0x7f,
      offset: (packet[at + 1]! << 6) | (packet[at + 2]! >> 2),
      length: ((packet[at + 2]! & 3) << 8) | packet[at + 3]!,
    });
    at += 4;
  }
  if (at >= packet.length) return null;
  const primaryType = packet[at++]!;
  const blocks: RedBlock[] = [];
  for (const { payloadType, offset, length } of heads) {
    if (at + length > packet.length) return null;
    blocks.push({ payloadType, offset, data: packet.subarray(at, at + length) });
    at += length;
  }
  blocks.push({ payloadType: primaryType, offset: 0, data: packet.subarray(at) });
  return blocks;
}

/** Собрать пакет: основной блок — последний. Избыточные длиннее {@link RED_BLOCK_MAX} вызывающий не кладёт. */
export function buildRed(blocks: readonly RedBlock[]): Bytes {
  const primary = blocks.at(-1)!;
  const redundant = blocks.slice(0, -1);
  const out = new Uint8Array(
    blocks.reduce((sum, block) => sum + block.data.length, 1 + 4 * redundant.length),
  );
  let at = 0;
  for (const { payloadType, offset, data } of redundant) {
    out[at++] = 0x80 | payloadType;
    out[at++] = offset >> 6;
    out[at++] = ((offset & 0x3f) << 2) | (data.length >> 8);
    out[at++] = data.length & 0xff;
  }
  out[at++] = primary.payloadType;
  for (const { data } of blocks) {
    out.set(data, at);
    at += data.length;
  }
  return out;
}
