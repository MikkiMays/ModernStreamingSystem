import { randomInt } from 'node:crypto';
import { readFileSync } from 'node:fs';
import process from 'node:process';
import { expect, it } from 'vitest';
import { concat, hex, unhex, type Bytes } from './bytes';
import { leb128 } from './codecs/av1';
import { layouts } from './codecs/index';
import { buildRed } from './codecs/red';
import {
  CODEC,
  deriveFrameKeys,
  KIND,
  readTrailer,
  ReceiveKeys,
  seal,
  SendKey,
  type FrameKeys,
  type Kind,
} from './core';
import { FrameOpener, FrameSealer, type Opened } from './frame';
import type { Layout } from './layout';

/** Общее для тестов модуля. В сборку не попадает: импортируют его только тесты. */

/** Материал ключа из §2 спецификации: `00 01 … 1f`. */
export const MATERIAL = unhex('000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f');

/** Случайность с зерном (mulberry32): упавший прогон повторяется по числу из сообщения. */
export class Rng {
  private state: number;
  constructor(readonly seed: number) {
    this.state = seed >>> 0;
  }
  private next(): number {
    this.state = (this.state + 0x6d2b79f5) >>> 0;
    let t = this.state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return (t ^ (t >>> 14)) >>> 0;
  }
  /** Целое от 0 до `limit`, не включая его. */
  int(limit: number): number {
    return Math.floor((this.next() / 2 ** 32) * limit);
  }
  pick<T>(items: readonly T[]): T {
    return items[this.int(items.length)]!;
  }
  bytes(length: number): Bytes {
    return Uint8Array.from({ length }, () => this.int(256));
  }
  /** Кусок, где много нулей и единиц: на нём ломается неправильное экранирование. */
  nasty(length: number): Bytes {
    return Uint8Array.from({ length }, () => this.pick([0, 0, 0, 1, 2, 3, 4, 255]));
  }
}

/** Свойство на случайных данных: при падении в сообщении стоит зерно, `CFE1_SEED=<число>` его повторяет. */
export function property(name: string, body: (random: Rng) => Promise<void> | void, timeout = 30_000) {
  it(
    name,
    async () => {
      const seed = process.env.CFE1_SEED ? Number(process.env.CFE1_SEED) : randomInt(2 ** 32 - 1);
      try {
        await body(new Rng(seed));
      } catch (error) {
        if (error instanceof Error) error.message = `CFE1_SEED=${seed}: ${error.message}`;
        throw error;
      }
    },
    timeout,
  );
}

/** Кадр Annex B из NAL: у каждого стартовый код в четыре байта. */
export const annexB = (...nals: (string | Uint8Array)[]) =>
  concat(nals.flatMap((nal) => [unhex('00000001'), typeof nal === 'string' ? unhex(nal) : nal]));

export function obu(type: number, payload: Uint8Array, options: { ext?: number; size?: boolean } = {}) {
  const sized = options.size !== false;
  const header = [(type << 3) | (options.ext === undefined ? 0 : 4) | (sized ? 2 : 0)];
  if (options.ext !== undefined) header.push(options.ext);
  return concat([new Uint8Array(header), sized ? leb128(payload.length) : new Uint8Array(0), payload]);
}

/** Пакет RED, где каждый блок старше следующего на `step` отсчётов; последний — основной. */
export const redPacket = (frames: readonly Uint8Array[], step = 960) =>
  buildRed(frames.map((data, i) => ({ payloadType: 111, offset: (frames.length - 1 - i) * step, data })));

/** Мегабайт повторяющегося куска: на нём видно зацикливание и квадратичный разбор. */
const mega = ['00', 'ff', '80', '000001', '00000167', '00000165', '1200', '0a00', 'ef000001', '32ff'].map(
  (text) => {
    const unit = unhex(text);
    const out = new Uint8Array(2 ** 20);
    out.set(unit);
    for (let done = unit.length; done < out.length; done *= 2)
      out.set(out.subarray(0, Math.min(done, out.length - done)), done);
    return out;
  },
);

/** Заведомо негодные входы для разборщиков: случайные, вырожденные, обрезанные и огромные (1 МБ). */
export function garbage(random: Rng, sample: Uint8Array): Uint8Array[] {
  return [
    ...Array.from({ length: 400 }, () => random.bytes(random.int(60))),
    ...Array.from({ length: 400 }, () => random.nasty(random.int(60))),
    ...Array.from(sample, (_, i) => sample.subarray(0, i)),
    ...mega,
    random.bytes(2 ** 20),
  ];
}

/** Метка и хвост единицы видео: на столько шифр удлиняет закрытую часть. */
export const TAIL = 21;

interface TwoWay<Sent extends Layout> {
  plain(frame: Uint8Array, tail: number): Sent | null;
  sealed(frame: Uint8Array, tail: number): Layout | null;
}

/** Дорога кадра без самого шифра: закрытая часть удлиняется на `tail`, на приёме хвост снимается. */
export function travel<Sent extends Layout>(codec: TwoWay<Sent>, frame: Uint8Array, tail = TAIL) {
  const sent = codec.plain(frame, tail)!;
  const unit = concat([sent.body, new Uint8Array(tail).fill(0xee)]);
  const wire = sent.join(unit);
  const got = codec.sealed(wire, tail)!;
  expect(hex(got.body)).toBe(hex(unit));
  expect(hex(got.aad), 'both sides must agree on aad').toBe(hex(sent.aad));
  expect(got.key).toBe(sent.key);
  return { sent, wire, out: got.join(sent.body) };
}

/** Беззнаковый код Голомба — строкой битов. */
export function ue(value: number): string {
  const code = (value + 1).toString(2);
  return '0'.repeat(code.length - 1) + code;
}

/** NAL из заголовка и битов: дополнен до байта и с байтами эмуляции, как его написал бы кодировщик. */
export function nalOf(header: string, bits: string): Bytes {
  const padded = bits + '1' + '0'.repeat(7 - (bits.length % 8));
  const out: number[] = [];
  let zeros = 0;
  for (const text of padded.match(/.{8}/g)!) {
    const byte = parseInt(text, 2);
    if (zeros >= 2 && byte <= 3) {
      out.push(3);
      zeros = 0;
    }
    out.push(byte);
    zeros = byte === 0 ? zeros + 1 : 0;
  }
  return concat([unhex(header), new Uint8Array(out)]);
}

const bitsOf = (text: string) =>
  Array.from(unhex(text), (byte) => byte.toString(2).padStart(8, '0')).join('');
/** Наборы параметров с заданными номерами; остальное в них — заглушка: шифратор читает только номера. */
export const h264Sps = (id: number, rest = 'dac0a016') =>
  nalOf('67', bitsOf('42c01f') + ue(id) + bitsOf(rest));
export const h264Pps = (id: number, sps: number, rest = '3c') => nalOf('68', ue(id) + ue(sps) + bitsOf(rest));
export const h265Vps = (rest = '0c01ffff') => concat([unhex('4001'), unhex(rest)]);
export const h265Sps = (rest = '0101600080') => concat([unhex('4201'), unhex(rest)]);
export const h265Pps = (id: number, sps = 0) => nalOf('4401', ue(id) + ue(sps) + bitsOf('c0'));

export type NalCodec = 'h264' | 'h265';
export interface SampleFrame {
  key: boolean;
  slicePps: number;
  /** Наборы до первого слайса по порядку; номера — из `ffmpeg -bsf:v trace_headers`. */
  sets: { type: number; pps?: number; sps?: number }[];
  data: Bytes;
}
export interface Sample {
  name: string;
  codec: NalCodec;
  frames: SampleFrame[];
}

/** Настоящие потоки libx264 и libx265: по 30 кадров, ключевой — каждый десятый. Команды — в журнале шага. */
export const samples: Sample[] = (
  JSON.parse(readFileSync(new URL('./codecs/h26x-fixtures.json', import.meta.url), 'utf8')) as (Omit<
    Sample,
    'frames'
  > & { frames: (Omit<SampleFrame, 'data'> & { data: string })[] })[]
).map(({ frames, ...rest }) => ({
  ...rest,
  frames: frames.map((frame) => ({ ...frame, data: unhex(frame.data) })),
}));
export const sample = (name: string) => samples.find((one) => one.name === name)!;

/** Разрезать кадр Annex B на NAL — попросту, строкой: независимо от разбора в модуле. */
export function nalsOf(frame: Uint8Array): Bytes[] {
  const text = hex(frame).match(/../g)!.join(' ') + ' ';
  return text
    .split('00 00 01 ')
    .slice(1)
    .map((nal, i, all) => unhex(i < all.length - 1 ? nal.replace(/(00 )+$/, '') : nal));
}

/** Повторять `unit`, пока не наберётся `length` байт. */
export const filled = (unit: Uint8Array, length: number): Bytes =>
  Uint8Array.from({ length }, (_, i) => unit[i % unit.length]!);

/** Кадр, который считает, сколько байт из него прочли и сколько окон в нём открыли: работа видна без часов. */
export function watched(frame: Uint8Array): { frame: Uint8Array; work: { reads: number; views: number } } {
  const work = { reads: 0, views: 0 };
  const proxy = new Proxy(frame, {
    get(target, name) {
      if (typeof name === 'string' && /^\d+$/.test(name)) work.reads++;
      if (name === 'subarray') work.views++;
      const value: unknown = Reflect.get(target, name, target);
      return typeof value === 'function' ? (value.bind(target) as unknown) : value;
    },
  });
  return { frame: proxy, work };
}

/** Пара «отправитель — приёмник» с одним материалом; события ключей приёма — в `log`. */
export async function duo(
  kind: Kind,
  options: {
    generation?: number;
    material?: Uint8Array;
    order?: 'count' | 'enforce';
    now?: () => number;
    failureLimit?: number;
  } = {},
) {
  const { generation = 1, material = MATERIAL, order, now, failureLimit } = options;
  const keys = await deriveFrameKeys(material, generation);
  const key = new SendKey(() => {}, { now });
  key.activate(keys);
  const log: string[] = [];
  const receive = new ReceiveKeys(
    {
      firstOpen: (g) => log.push(`first ${g}`),
      exhausted: (g) => log.push(`exhausted ${g}`),
      noKey: (kid) => log.push(`no-key ${kid}`),
    },
    { now, failureLimit },
  );
  receive.add(keys);
  return {
    key,
    keys,
    receive,
    log,
    sealer: new FrameSealer(key, kind, { now }),
    opener: new FrameOpener(receive, kind, { order }),
  };
}

/** Исход одним словом: дорога принятого или причина отказа. */
export const outcome = (opened: Opened) => (opened.ok ? opened.via : opened.reason);

/** Кадр H.26x с произвольным началом закрытой части и заданным счётчиком — такой, какого `FrameSealer` не выпустит. */
export async function forge(
  keys: FrameKeys,
  counter: number,
  codec: NalCodec,
  frame: Uint8Array,
  psets: Uint8Array,
  kind: Kind = KIND.camera,
): Promise<Bytes> {
  const layout = layouts[codec].plain(frame, TAIL)!;
  const plain = concat([psets, layout.body]);
  return layout.join(await seal(keys, counter, kind, CODEC[codec], layout.aad, plain));
}

/** Счётчик и номер ключа из хвоста единицы. */
export const trailerOf = (unit: Uint8Array) => {
  const { counter, kid } = readTrailer(unit);
  return [kid, counter] as const;
};
