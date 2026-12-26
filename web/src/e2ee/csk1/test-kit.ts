import { vi } from 'vitest';
import type { Bytes } from './bytes';
import { buildCard, type Card } from './card';
import type { Generation } from './derive';
import { type EcdhPair, generateEcdhPair, generateSignPair, type SignPair } from './prim';

/**
 * Помощники тестов модуля. В `index.ts` не входят, из кода модуля не зовутся.
 *
 * Случайность в тестах — с зерном: упавшая проверка называет его в сообщении, и `CSK1_SEED=<зерно>` повторяет
 * прогон в точности. Ключам и `iv` продукта этот генератор не годится и в них не попадает.
 */

/** Байты из записи hex; пробелы для чтения допустимы. */
export function hex(text: string): Bytes {
  const clean = text.replace(/\s+/g, '');
  if (!/^(?:[0-9a-f]{2})*$/.test(clean)) throw new RangeError('test-kit: not a hex string');
  return Uint8Array.from({ length: clean.length / 2 }, (_, i) =>
    Number.parseInt(clean.slice(2 * i, 2 * i + 2), 16),
  );
}

export function toHex(bytes: Uint8Array): string {
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
}

/** Байты `from, from + 1, …` — разные и узнаваемые в выводе. */
export function sequence(length: number, from = 0): Bytes {
  return Uint8Array.from({ length }, (_, i) => (from + i) & 0xff);
}

/** Копия с перевёрнутым битом: `bit` считается от старшего бита первого байта. */
export function flip(bytes: Uint8Array, bit = 0): Bytes {
  const copy = Uint8Array.from(bytes);
  copy[bit >> 3] = copy[bit >> 3]! ^ (0x80 >> (bit & 7));
  return copy;
}

/** Копия, где с места `at` стоят байты `part`. */
export function patch(bytes: Uint8Array, at: number, part: Uint8Array | number[]): Bytes {
  const copy = Uint8Array.from(bytes);
  copy.set(part, at);
  return copy;
}

export interface Random {
  /** Целое от `from` до `to` включительно. */
  int(from: number, to: number): number;
  bytes(length: number): Bytes;
  pick<T>(items: readonly T[]): T;
}

function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return (t ^ (t >>> 14)) >>> 0;
  };
}

export function random(seed: number): Random {
  const next = mulberry32(seed);
  const int = (from: number, to: number) => from + (next() % (to - from + 1));
  return {
    int,
    bytes: (length) => Uint8Array.from({ length }, () => int(0, 255)),
    pick: (items) => items[int(0, items.length - 1)]!,
  };
}

/** Проверить свойство на `runs` случайных примерах. Зерно упавшего примера — в сообщении. */
export async function property(runs: number, check: (random: Random) => Promise<void> | void): Promise<void> {
  const fixed = process.env.CSK1_SEED;
  const start = fixed ? Number(fixed) : crypto.getRandomValues(new Uint32Array(1))[0]!;
  for (let run = 0; run < (fixed ? 1 : runs); run++) {
    const seed = (start + run) >>> 0;
    try {
      await check(random(seed));
    } catch (cause) {
      const reason = cause instanceof Error ? cause.message : String(cause);
      throw new Error(`CSK1_SEED=${seed}: ${reason}`, { cause });
    }
  }
}

/** Встреча всех тестов. */
export const ROOM = sequence(16, 0x10);

/** Участник: строка, обе пары ключей и карточка. */
export interface Person {
  member: Bytes;
  ik: SignPair;
  ek: EcdhPair;
  card: Card;
}

/** Новый участник с настоящими ключами. С `proofKey` карточка доказывает ссылку поколения `gen`. */
export async function person(
  member: Bytes,
  options: { name?: string; avatar?: Bytes; proofKey?: Bytes; gen?: number } = {},
): Promise<Person> {
  const [ik, ek] = await Promise.all([generateSignPair(), generateEcdhPair()]);
  const { name = 'Guest', avatar = new Uint8Array(32), proofKey = null, gen = 0 } = options;
  const core = { room: ROOM, member, ik: ik.publicRaw, ek: ek.publicRaw, name, avatar, gen };
  return { member, ik, ek, card: await buildCard(core, proofKey, ik.privateKey) };
}

/**
 * Выполнить `run` и вернуть, какие байты секретов после него остались в памяти не затёртыми.
 *
 * Каждый секрет модуля проходит через WebCrypto: сырой ключ — в `importKey`, открытый текст — в `encrypt` и из
 * `decrypt`, выведенное — из `deriveBits`. Здесь остаются ссылки на эту самую память. `owned` называет то, что
 * затирать нельзя: входы вызывающего и его ответ. Значений в ответе нет — только откуда байты. `broken` — номер
 * вызова `deriveBits`, который не удастся.
 */
export async function unwiped<T>(
  run: () => Promise<T>,
  owned: (result: T) => Uint8Array[],
  broken = -1,
): Promise<{ result: T; seen: number; left: string[] }> {
  const { subtle } = crypto;
  const seen: { from: string; memory: Uint8Array }[] = [];
  const view = (data: BufferSource) =>
    ArrayBuffer.isView(data)
      ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
      : new Uint8Array(data);
  const { importKey, encrypt, decrypt, deriveBits } = subtle;
  let derived = 0;
  const spies = [
    vi.spyOn(subtle, 'importKey').mockImplementation((...args: unknown[]) => {
      const [format, data, algorithm] = args as [string, BufferSource, string | { name: string }];
      const name = typeof algorithm === 'string' ? algorithm : algorithm.name;
      // Точки P-256 — открытые ключи, не секрет.
      if (format === 'raw' && !name.startsWith('EC'))
        seen.push({ from: `importKey ${name}`, memory: view(data) });
      return Reflect.apply(importKey, subtle, args) as Promise<CryptoKey>;
    }),
    vi.spyOn(subtle, 'encrypt').mockImplementation((...args) => {
      seen.push({ from: 'encrypt', memory: view(args[2]) });
      return Reflect.apply(encrypt, subtle, args) as Promise<ArrayBuffer>;
    }),
    vi.spyOn(subtle, 'decrypt').mockImplementation(async (...args) => {
      const plain = (await Reflect.apply(decrypt, subtle, args)) as ArrayBuffer;
      seen.push({ from: 'decrypt', memory: view(plain) });
      return plain;
    }),
    vi.spyOn(subtle, 'deriveBits').mockImplementation(async (...args) => {
      if (derived++ === broken) throw new Error('test-kit: refused');
      const bits = (await Reflect.apply(deriveBits, subtle, args)) as ArrayBuffer;
      seen.push({ from: 'deriveBits', memory: view(bits) });
      return bits;
    }),
  ];
  try {
    const result = await run();
    const kept = new Set<ArrayBufferLike>(owned(result).map((bytes) => bytes.buffer));
    const left = seen.filter(({ memory }) => !kept.has(memory.buffer) && memory.some((byte) => byte !== 0));
    return { result, seen: seen.length, left: left.map(({ from }) => from) };
  } finally {
    for (const spy of spies) spy.mockRestore();
  }
}

/** Память всех ключей поколения — ответ вызывающему, затирать её модуль не вправе. Чьи они — не секрет. */
export function secretsOf({ room: _room, sender: _sender, ...rest }: Generation): Uint8Array[] {
  return Object.values(rest).filter((value) => value instanceof Uint8Array);
}
