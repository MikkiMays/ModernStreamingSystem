import { be32, concat, own, type Bytes } from '../bytes';
import type { CodecLayout, Layout } from '../layout';

/**
 * AV1: кадр — последовательность OBU. Пакетизатор WebRTC снимает размеры со всех OBU и выбрасывает типы 2, 8 и 15, а
 * сборщик дописывает каждому канонический LEB128. Кадр переживает путь байт в байт, если таких OBU в нём уже нет,
 * размер есть у каждого, а хвост единицы лежит внутри последнего OBU и учтён в его размере.
 */
const SEQUENCE_HEADER = 1;
const DROPPED = new Set([2, 8, 15]);
/** Заголовок кадра и кадр: в первом байте нагрузки — `show_existing_frame` и `frame_type`, их читает сервер. */
const OPEN_FIRST_BYTE = new Set([3, 6]);
/** OBU в кадре, считая выбрасываемые: приёмник разбирает кадр до всякой проверки ключа, и цена разбора ограничена. */
const MAX_OBUS = 256;
/** Открытая нагрузка заголовков последовательности, в сумме по кадру. Наибольший допустимый стандартом — ≈400 байт. */
const MAX_OPEN_SEQUENCE = 1024;

interface Obu {
  type: number;
  /** Заголовок с поднятым `obu_has_size_field` и байт расширения, если он есть. */
  header: Uint8Array;
  payload: Uint8Array;
}

export function leb128(value: number): Bytes {
  const out: number[] = [];
  do {
    const low = value % 128;
    value = Math.floor(value / 128);
    out.push(value > 0 ? low | 0x80 : low);
  } while (value > 0);
  return new Uint8Array(out);
}

/** Прочитанное до конца кадра — или до места, где он перестал разбираться (`whole: false`). */
function readObus(frame: Uint8Array): { obus: Obu[]; sequence: boolean; whole: boolean } {
  const obus: Obu[] = [];
  let sequence = false;
  const stop = (whole: boolean) => ({ obus, sequence, whole });
  let at = 0;
  while (at < frame.length) {
    if (obus.length === MAX_OBUS) return stop(false);
    const first = frame[at++]!;
    if (first & 0x80) return stop(false);
    const type = (first >> 3) & 15;
    if (type === SEQUENCE_HEADER) sequence = true;
    const extended = (first & 4) !== 0;
    if (extended && at >= frame.length) return stop(false);
    const header = extended ? new Uint8Array([first | 2, frame[at++]!]) : new Uint8Array([first | 2]);
    let size = frame.length - at;
    // Открытый целиком OBU обязан назвать свой конец: иначе открытым стало бы всё, что стоит в кадре за ним.
    if (type === SEQUENCE_HEADER && !(first & 2)) return stop(false);
    if (first & 2) {
      size = 0;
      let done = false;
      for (let i = 0; i < 8 && at < frame.length && !done; i++) {
        const byte = frame[at++]!;
        size += (byte & 127) * 2 ** (7 * i);
        done = (byte & 128) === 0;
      }
      if (!done || at + size > frame.length) return stop(false);
    }
    obus.push({ type, header, payload: frame.subarray(at, at + size) });
    at += size;
  }
  return stop(true);
}

export function parseObus(frame: Uint8Array): Obu[] | null {
  const { obus, whole } = readObus(frame);
  return whole ? obus : null;
}

/** `tail` — сколько байт в конце последнего OBU занимают метка и хвост: на отправке их ещё нет. */
function split(frame: Uint8Array, tail: number): Layout | null {
  const obus = parseObus(frame)?.filter((one) => !DROPPED.has(one.type));
  const last = obus?.at(-1);
  if (!obus || !last || last.payload.length < tail) return null;
  const aad: Uint8Array[] = [];
  const secret: Uint8Array[] = [];
  const plan: { header: Uint8Array; open: Uint8Array; secret: number }[] = [];
  let sequence = 0;
  for (const { type, header, payload } of obus) {
    const length = payload.length - (payload === last.payload ? tail : 0);
    const clear = type === SEQUENCE_HEADER ? length : OPEN_FIRST_BYTE.has(type) ? Math.min(1, length) : 0;
    if (type === SEQUENCE_HEADER && (sequence += clear) > MAX_OPEN_SEQUENCE) return null;
    const open = own(payload.subarray(0, clear));
    // Длина нагрузки — тоже в проверяемых данных: шифр один на склейку, и без неё границу между OBU можно было бы
    // сдвинуть при тех же байтах и той же метке.
    aad.push(header, be32(length), open);
    secret.push(payload.subarray(clear, length));
    plan.push({ header, open, secret: length - clear });
  }
  if (tail > 0) secret.push(last.payload.subarray(last.payload.length - tail));
  return {
    aad: concat(aad),
    body: concat(secret),
    key: obus.some((one) => one.type === SEQUENCE_HEADER),
    join(body) {
      const out: Uint8Array[] = [];
      let at = 0;
      plan.forEach((one, i) => {
        const end = i === plan.length - 1 ? body.length : at + one.secret;
        out.push(one.header, leb128(one.open.length + end - at), one.open, body.subarray(at, end));
        at = end;
      });
      return concat(out);
    },
  };
}

export const av1: CodecLayout = {
  plain: (frame) => split(frame, 0),
  sealed: split,
  key: (frame) => readObus(frame).sequence,
};
