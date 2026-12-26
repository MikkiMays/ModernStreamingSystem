// @vitest-environment node
import { createDecipheriv, hkdfSync } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { hex, unhex } from './bytes';
import {
  aadFor,
  CODEC,
  comparePairs,
  deriveFrameKeys,
  KIND,
  nonceFor,
  ReceiveKeys,
  ReplayWindow,
  seal,
  SendKey,
  tagBytesOf,
  unseal,
  WINDOW_SIZE,
  type Kind,
  type KindPair,
  type ReceiveKeyEvents,
} from './core';
import { MATERIAL, property } from './testing';

const keysOf = (generation: number, material: Uint8Array = MATERIAL) => deriveFrameKeys(material, generation);
const other = unhex('ff'.repeat(32));

describe('ключ, соль, nonce', () => {
  it('независимая реализация (node:crypto) и числа §2 спецификации дают тот же ключ и ту же соль', async () => {
    const keys = await keysOf(7);
    const empty = new Uint8Array(0);
    const aead = new Uint8Array(hkdfSync('sha256', MATERIAL, empty, 'cord-e2ee/1 frame key', 32));
    const salt = new Uint8Array(hkdfSync('sha256', MATERIAL, empty, 'cord-e2ee/1 frame salt', 12));
    expect(hex(aead)).toBe('3b712f449595db49a368430261051b248284fa526f88dc36d46b69747b365987');
    expect(hex(salt)).toBe('ce05f62ca677544e3214e964');
    expect(hex(keys.salt)).toBe(hex(salt));
    expect([keys.generation, keys.kid]).toEqual([7, 7]);
    // Ключ не извлекается — сверяем делом: шифрует модуль, расшифровывает node:crypto.
    const open = unhex('aa');
    const unit = await seal(keys, 5, KIND.camera, CODEC.vp9, open, unhex('deadbeef'));
    const decipher = createDecipheriv('aes-256-gcm', aead, nonceFor(salt, 5));
    decipher.setAAD(aadFor(KIND.camera, CODEC.vp9, 7, 5, open));
    decipher.setAuthTag(unit.subarray(4, 20));
    expect(hex(decipher.update(unit.subarray(0, 4)))).toBe('deadbeef');
    decipher.final();
    expect(hex(unit.subarray(20))).toBe('0000000507');
  });

  it('своя копия материала затирается, и когда вывод не удался; материал вызывающего цел', async () => {
    const importKey = vi.spyOn(crypto.subtle, 'importKey');
    const derive = vi.spyOn(crypto.subtle, 'deriveBits');
    const material = MATERIAL.slice();
    await deriveFrameKeys(material, 1);
    derive.mockRejectedValueOnce(new DOMException('x', 'OperationError'));
    await expect(deriveFrameKeys(material, 2)).rejects.toThrow();
    const copies = importKey.mock.calls.map(([, data]) => data as unknown as Uint8Array);
    vi.restoreAllMocks();
    expect(copies).toHaveLength(2);
    for (const copy of copies) {
      expect(copy).not.toBe(material);
      expect(copy.every((byte) => byte === 0)).toBe(true);
    }
    expect(hex(material)).toBe(hex(MATERIAL));
  });

  it('ключ AES не извлекается', async () => {
    const { aead } = await keysOf(1);
    expect(aead.extractable).toBe(false);
    await expect(crypto.subtle.exportKey('raw', aead)).rejects.toThrow();
  });

  it('nonce: счётчик ложится в последние четыре байта поверх соли, соль не портится', async () => {
    expect(hex(nonceFor((await keysOf(1)).salt, 1))).toBe('ce05f62ca677544e3214e965');
    const salt = unhex('ffffffffffffffff00000000');
    expect(hex(nonceFor(salt, 0x01020304))).toBe('ffffffffffffffff01020304');
    expect(hex(nonceFor(salt, 0xffffffff))).toBe('ffffffffffffffffffffffff');
    expect(hex(salt)).toBe('ffffffffffffffff00000000');
  });

  it('материал не 32 байта и поколение вне u32 — исключение, и материала в тексте исключения нет', async () => {
    for (const size of [0, 31, 33, 64]) {
      const failure = await deriveFrameKeys(new Uint8Array(size).fill(0xab), 1).catch((e: unknown) => e);
      expect(failure).toBeInstanceOf(RangeError);
      expect(String(failure)).not.toMatch(/ab|171/);
    }
    for (const generation of [-1, 1.5, 2 ** 32, Number.NaN])
      await expect(deriveFrameKeys(MATERIAL, generation)).rejects.toThrow(RangeError);
  });

  it('номер ключа — младший байт поколения', async () => {
    const kids = await Promise.all([255, 256, 257, 0xffffffff].map(async (g) => (await keysOf(g)).kid));
    expect(kids).toEqual([255, 0, 1, 255]);
  });
});

describe('единица', () => {
  it('AAD: «CFE1» ‖ набор ‖ вид ‖ кодек ‖ поколение ‖ счётчик ‖ открытое', () => {
    expect(hex(aadFor(KIND.screen, CODEC.h265, 0x01020304, 9, unhex('f0aa')))).toBe(
      '43464531' + '01' + '03' + '05' + '01020304' + '00000009' + 'f0aa',
    );
    expect(hex(aadFor(KIND.microphone, CODEC.opus, 0xffffffff, 0xfffffffe, unhex('')))).toBe(
      '43464531' + '01' + '00' + '01' + 'ffffffff' + 'fffffffe',
    );
  });

  it('виды и кодеки — номера §1', () => {
    expect(KIND).toEqual({ microphone: 0, screenAudio: 1, camera: 2, screen: 3 });
    expect(CODEC).toEqual({ opus: 1, vp8: 2, vp9: 3, h264: 4, h265: 5, av1: 6 });
  });

  it('метка — 8 байт у звука и 16 у видео: длину назначает вид дорожки; туда-обратно; чужое любое поле AAD или изменённый байт — null', async () => {
    const keys = await keysOf(300);
    const plain = Uint8Array.from({ length: 100 }, (_, i) => i);
    const open = unhex('82');
    for (const [kind, codec, tag] of [
      [KIND.microphone, CODEC.opus, 8],
      [KIND.screenAudio, CODEC.opus, 8],
      [KIND.camera, CODEC.vp9, 16],
      [KIND.screen, CODEC.vp9, 16],
    ] as const) {
      expect(tagBytesOf(kind)).toBe(tag);
      const unit = await seal(keys, 1, kind, codec, open, plain);
      expect(unit.length).toBe(100 + tag + 5);
      expect(hex(unit.subarray(-5))).toBe('000000012c');
      expect(await unseal(keys, 1, kind, codec, open, unit)).toEqual(plain);
      expect(await unseal(keys, 1, (kind ^ 1) as Kind, codec, open, unit), 'чужой вид').toBeNull();
      expect(await unseal(keys, 1, kind, CODEC.vp8, open, unit), 'чужой кодек').toBeNull();
      expect(
        await unseal({ ...keys, generation: 300 - 256 }, 1, kind, codec, open, unit),
        'чужое поколение под тем же номером',
      ).toBeNull();
      expect(await unseal(keys, 2, kind, codec, open, unit), 'чужой счётчик').toBeNull();
      expect(await unseal(keys, 1, kind, codec, unhex('83'), unit), 'открытый байт').toBeNull();
      expect(await unseal(await keysOf(300, other), 1, kind, codec, open, unit), 'чужой ключ').toBeNull();
      const bad = unit.slice();
      bad[50]! ^= 1;
      expect(await unseal(keys, 1, kind, codec, open, bad), 'шифртекст').toBeNull();
    }
  });

  it('единица короче метки и хвоста — null, а не исключение', async () => {
    const keys = await keysOf(1);
    for (const size of [0, 4, 5, 20])
      expect(
        await unseal(keys, 0, KIND.camera, CODEC.vp8, unhex(''), new Uint8Array(size)),
        String(size),
      ).toBeNull();
  });

  it('счётчик 2³² и дальше не шифруется', async () => {
    const keys = await keysOf(1);
    const attempt = (counter: number) =>
      seal(keys, counter, KIND.camera, CODEC.vp8, unhex('01'), unhex('02'));
    expect((await attempt(2 ** 32 - 1)).length).toBe(1 + 16 + 5);
    for (const counter of [2 ** 32, 2 ** 33, -1, 0.5])
      await expect(attempt(counter)).rejects.toThrow(RangeError);
  });
});

describe('порядок пар', () => {
  it('меньшее поколение раньше, в одном поколении — меньший счётчик', () => {
    const pair = (generation: number, counter: number) => ({ generation, counter });
    expect(comparePairs(pair(2, 900), pair(3, 5))).toBeLessThan(0);
    expect(comparePairs(pair(3, 5), pair(2, 900))).toBeGreaterThan(0);
    expect(comparePairs(pair(3, 5), pair(3, 6))).toBeLessThan(0);
    expect(comparePairs(pair(3, 6), pair(3, 5))).toBeGreaterThan(0);
    expect(comparePairs(pair(3, 5), pair(3, 5))).toBe(0);
    expect(comparePairs(pair(1, 0), pair(0xffffffff, 0))).toBeLessThan(0);
  });
});

describe('окно повтора', () => {
  it('повтор, край окна, опоздавший в пределах окна', () => {
    const window = new ReplayWindow();
    expect(window.top).toBe(-1);
    expect(window.check(0)).toBe('fresh');
    window.accept(0);
    expect(window.check(0)).toBe('seen');
    window.accept(4095);
    expect(window.check(0)).toBe('seen');
    expect(window.check(1)).toBe('fresh');
    window.accept(4096);
    expect(window.check(0)).toBe('old');
    expect(window.check(1)).toBe('fresh');
    window.accept(1);
    expect(window.check(1)).toBe('seen');
    expect(window.top).toBe(4096);
  });

  it('скачок на 10 000: всё прежнее — old, новое у края — fresh', () => {
    const window = new ReplayWindow();
    for (let i = 0; i < 100; i++) window.accept(i);
    window.accept(10_099);
    expect(window.check(99)).toBe('old');
    expect(window.check(10_099 - 4096)).toBe('old');
    expect(window.check(10_099 - 4095)).toBe('fresh');
    expect(window.check(10_099)).toBe('seen');
  });

  property('совпадает с простой моделью на случайных последовательностях, в том числе у 2³²', (random) => {
    for (const start of [0, 0, 2 ** 31 - 3000, 2 ** 32 - 60_000]) {
      const window = new ReplayWindow();
      const seen = new Set<number>();
      let top = -1;
      for (let i = 0; i < 20_000; i++) {
        const base = top < 0 ? start : top;
        const jump = random.int(400) === 0 ? 10_000 : random.int(6000) - 5000;
        const counter = Math.min(
          2 ** 32 - 1,
          Math.max(0, random.int(3) ? base + jump : base + random.int(3)),
        );
        const expected = counter <= top - 4096 ? 'old' : seen.has(counter) ? 'seen' : 'fresh';
        expect(window.check(counter)).toBe(expected);
        if (expected !== 'fresh') continue;
        window.accept(counter);
        seen.add(counter);
        top = Math.max(top, counter);
        expect(window.top).toBe(top);
      }
    }
  });

  it('нижняя граница: всё до неё включительно — old, следующий — fresh; вершина не бывает ниже границы', () => {
    const window = new ReplayWindow(1000);
    for (const counter of [0, 999, 1000]) expect(window.check(counter)).toBe('old');
    expect(window.check(1001)).toBe('fresh');
    expect(window.check(900_000)).toBe('fresh');
    expect(window.top, 'ничего не принято — вершина и есть граница').toBe(1000);
    window.accept(1000);
    expect(window.top).toBe(1000);
    window.accept(1001);
    expect(window.check(1001)).toBe('seen');
    expect(window.check(1000)).toBe('old');
    expect(window.top).toBe(1001);
  });

  it('отметка непринимаемого счётчика не портит окно', () => {
    const window = new ReplayWindow();
    window.accept(WINDOW_SIZE + 5);
    window.accept(5);
    expect(window.check(WINDOW_SIZE + 5)).toBe('seen');
    expect(window.check(5)).toBe('old');
  });
});

describe('ключ отправки', () => {
  beforeEach(() => void vi.useFakeTimers());
  afterEach(() => void vi.useRealTimers());
  const quiet = () => {};
  const inMs = (ms: number) => performance.now() + ms;
  const counterOf = (taken: Awaited<ReturnType<SendKey['take']>>) =>
    typeof taken === 'string' ? taken : [taken.keys.generation, taken.counter];

  it('без ключа ждёт и получает пару после включения; ждавшие — в порядке вызова', async () => {
    const key = new SendKey(quiet);
    expect(key.generation).toBeNull();
    const waiting = [key.take(inMs(500)), key.take(inMs(1000)), key.take(inMs(500))];
    let done = 0;
    for (const one of waiting) void one.then(() => done++);
    await vi.advanceTimersByTimeAsync(400);
    expect(done).toBe(0);
    expect(key.activate(await keysOf(3))).toBe(true);
    expect((await Promise.all(waiting)).map(counterOf)).toEqual([[3, 0], [3, 1], [3, 2]]); // prettier-ignore
    expect(key.generation).toBe(3);
  });

  it('не дождалась к сроку — stale, и включённый после этого ключ начинает счётчик с нуля', async () => {
    const key = new SendKey(quiet);
    const outcomes: unknown[] = [];
    void key.take(inMs(500)).then((taken) => outcomes.push(counterOf(taken)));
    void key.take(inMs(1000)).then((taken) => outcomes.push(counterOf(taken)));
    await vi.advanceTimersByTimeAsync(499);
    expect(outcomes).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(outcomes).toEqual(['stale']);
    await vi.advanceTimersByTimeAsync(500);
    expect(outcomes).toEqual(['stale', 'stale']);
    expect(vi.getTimerCount()).toBe(0);
    key.activate(await keysOf(1));
    expect(counterOf(await key.take(inMs(0)))).toEqual([1, 0]);
  });

  it('срок уже прошёл: без ключа — сразу stale, с ключом — пара', async () => {
    const key = new SendKey(quiet);
    expect(await key.take(inMs(-1))).toBe('stale');
    key.activate(await keysOf(1));
    expect(counterOf(await key.take(inMs(-1)))).toEqual([1, 0]);
  });

  it('ключ, включённый позже срока, просроченной единице не достаётся, даже если таймер опоздал', async () => {
    let clock = 0;
    const key = new SendKey(quiet, { now: () => clock });
    const late = key.take(500);
    const live = key.take(1000);
    clock = 700;
    key.activate(await keysOf(1));
    expect(await late).toBe('stale');
    expect(counterOf(await live)).toEqual([1, 0]);
  });

  it('пара выдаётся синхронно: счётчик с нуля, без повторов у трёх одновременных потребителей', async () => {
    const key = new SendKey(quiet);
    key.activate(await keysOf(1));
    const [first, second] = [key.take(0), key.take(0)];
    expect([counterOf(await first), counterOf(await second)]).toEqual([[1, 0], [1, 1]]); // prettier-ignore
    const got: number[] = [];
    const consumer = async () => {
      for (let i = 0; i < 200; i++) {
        const taken = await key.take(0);
        if (typeof taken !== 'string') got.push(taken.counter);
      }
    };
    await Promise.all([consumer(), consumer(), consumer()]);
    expect(got.toSorted((a, b) => a - b)).toEqual(Array.from({ length: 600 }, (_, i) => i + 2));
  });

  it('поколение включается один раз: повторно и с меньшим номером — отказ, прежний счётчик продолжается', async () => {
    const key = new SendKey(quiet);
    expect(key.activate(await keysOf(5))).toBe(true);
    await key.take(0);
    await key.take(0);
    expect(key.activate(await keysOf(5)), 'то же поколение').toBe(false);
    expect(key.activate(await keysOf(5, other)), 'то же поколение, другой материал').toBe(false);
    expect(key.activate(await keysOf(4)), 'меньшее').toBe(false);
    expect(key.generation).toBe(5);
    expect(counterOf(await key.take(0))).toEqual([5, 2]);
    expect(key.activate(await keysOf(6, other))).toBe(true);
    expect(counterOf(await key.take(0))).toEqual([6, 0]);
    expect(key.activate(await keysOf(5)), 'после большего').toBe(false);
    expect(counterOf(await key.take(0))).toEqual([6, 1]);
  });

  it('те же байты ключа под другим номером не включаются, сколько бы ключей ни прошло', async () => {
    const key = new SendKey(quiet);
    expect(key.activate(await keysOf(5))).toBe(true);
    await key.take(0);
    expect(key.activate(await keysOf(6)), 'тот же материал, номер больше').toBe(false);
    expect(key.generation).toBe(5);
    expect(counterOf(await key.take(0)), 'прежний счётчик продолжается').toEqual([5, 1]);
    expect(key.activate(await keysOf(7, other))).toBe(true);
    expect(key.activate(await keysOf(8)), 'и через один ключ').toBe(false);
    expect(key.activate(await keysOf(8, other))).toBe(false);
    expect(counterOf(await key.take(0))).toEqual([7, 0]);
  });

  it('новый SendKey о поколениях прежнего не знает', async () => {
    // «Поколение отдаётся воркеру отправки один раз за жизнь страницы» держит управляющий поток (§4 п. 1), а не модуль:
    // после перезапуска воркера здесь пусто, и отличить уже отданное поколение от нового нечем.
    const before = new SendKey(quiet);
    before.activate(await keysOf(5));
    const after = new SendKey(quiet);
    expect(after.activate(await keysOf(5))).toBe(true);
  });

  it('порог смены — ровно один раз на ключ; предел — exhausted, следующее поколение его снимает', async () => {
    const rotated: number[] = [];
    const key = new SendKey((generation) => rotated.push(generation), { rotateAt: 8, limit: 16 });
    key.activate(await keysOf(1));
    for (let i = 0; i < 8; i++) await key.take(0);
    expect(rotated).toEqual([]);
    expect(counterOf(await key.take(0))).toEqual([1, 8]);
    expect(rotated).toEqual([1]);
    for (let i = 9; i < 16; i++) expect(counterOf(await key.take(0))).toEqual([1, i]);
    expect(await key.take(inMs(1000))).toBe('exhausted');
    expect(await key.take(inMs(1000))).toBe('exhausted');
    expect(rotated).toEqual([1]);
    key.activate(await keysOf(2, other));
    expect(counterOf(await key.take(0))).toEqual([2, 0]);
    for (let i = 1; i < 16; i++) await key.take(0);
    expect(rotated).toEqual([1, 2]);
  });

  it('пороги можно только уменьшить', () => {
    expect(() => new SendKey(quiet, { rotateAt: 2 ** 31, limit: 2 ** 32 })).not.toThrow();
    expect(() => new SendKey(quiet, { rotateAt: 2 ** 31 + 1 })).toThrow(RangeError);
    expect(() => new SendKey(quiet, { limit: 2 ** 32 + 1 })).toThrow(RangeError);
    expect(() => new SendKey(quiet, { limit: Number.NaN })).toThrow(RangeError);
  });
});

describe('предел перехода у ключа отправки', () => {
  beforeEach(() => void vi.useFakeTimers());
  afterEach(() => void vi.useRealTimers());
  /** Часы стоят, пока их не переведут: таймеры при этом молчат, и срок сверяет только сам ключ. */
  const setup = () => {
    let clock = 0;
    const key = new SendKey(() => {}, { now: () => clock });
    const log: unknown[] = [];
    const take = (deadline = 1e6) =>
      void key
        .take(deadline)
        .then((taken) =>
          log.push(typeof taken === 'string' ? taken : [taken.keys.generation, taken.counter]),
        );
    /** Исходы, накопленные с прошлого вопроса. */
    const settled = async () => {
      for (let i = 0; i < 5; i++) await Promise.resolve();
      return log.splice(0);
    };
    const activate = async (generation: number) =>
      key.activate(await keysOf(generation, new Uint8Array(32).fill(generation)));
    return { key, take, settled, activate, at: (ms: number) => void (clock = ms) };
  };

  it('до мига ключ выдаётся, с мига единицы ждут; их получает поколение больше upTo — в порядке вызова', async () => {
    const { key, take, settled, activate, at } = setup();
    await activate(5);
    key.expire(5, 1000);
    at(999);
    take();
    expect(await settled()).toEqual([[5, 0]]);
    at(1000);
    take();
    take();
    expect(await settled(), 'ни одной пары, хотя таймеры не срабатывали').toEqual([]);
    expect([key.generation, key.usable]).toEqual([5, false]);
    at(1500);
    expect(await activate(6)).toBe(true);
    expect(key.usable).toBe(true);
    take();
    expect(await settled()).toEqual([[6, 0], [6, 1], [6, 2]]); // prettier-ignore
    expect(vi.getTimerCount()).toBe(0);
  });

  it('не дождалась из-за предела — key-expired, без ключа вовсе — stale', async () => {
    const { key, take, settled, activate, at } = setup();
    take(100);
    at(100);
    await vi.advanceTimersByTimeAsync(100);
    expect(await settled()).toEqual(['stale']);
    await activate(1);
    key.expire(1, 200);
    at(300);
    take(300);
    expect(await settled(), 'срок единицы уже вышел').toEqual(['key-expired']);
    take(400);
    at(400);
    await vi.advanceTimersByTimeAsync(100);
    expect(await settled(), 'срок вышел в ожидании').toEqual(['key-expired']);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('срок единицы вышел, а её таймер опоздал: решает то, чего она ждала', async () => {
    const { key, take, settled, activate, at } = setup();
    take(100); // ждёт ключа
    at(150);
    key.expire(1, 0);
    await activate(1);
    expect(await settled()).toEqual(['stale']);
    take(200); // ждёт из-за предела
    take(900);
    at(250);
    await activate(2);
    expect(await settled()).toEqual(['key-expired', [2, 0]]);
  });

  it('поколение не больше upTo, включённое после мига, принято, но пар не выдаёт', async () => {
    const { key, take, settled, activate, at } = setup();
    await activate(5);
    key.expire(7, 1000);
    at(1000);
    take();
    for (const generation of [6, 7]) {
      expect(await activate(generation)).toBe(true);
      expect(key.generation).toBe(generation);
      take();
      expect(await settled()).toEqual([]);
    }
    expect(await activate(8)).toBe(true);
    expect(await settled()).toEqual([[8, 0], [8, 1], [8, 2]]); // prettier-ignore
  });

  it('предел с мигом в прошлом действует сразу, и названный до первого ключа тоже', async () => {
    const { key, take, settled, activate, at } = setup();
    at(500);
    key.expire(3, 400);
    await activate(3);
    take();
    expect(await settled()).toEqual([]);
    await activate(4);
    take();
    expect(await settled()).toEqual([[4, 0], [4, 1]]); // prettier-ignore
    key.expire(4, 500);
    take();
    expect(await settled()).toEqual([]);
  });

  for (const [title, order] of [
    ['по порядку', [0, 1, 2]],
    ['в обратном порядке', [2, 1, 0]],
  ] as const)
    it(`пределы копятся (${title}): для поколения действует наименьший миг среди тех, чей upTo не меньше`, async () => {
      const limits = [
        [5, 1000],
        [7, 3000],
        [9, 5000],
      ] as const;
      const { key, take, settled, activate, at } = setup();
      for (const i of order) key.expire(limits[i]![0], limits[i]![1]);
      const next = async (ms: number) => {
        at(ms);
        take();
        return settled();
      };
      await activate(4);
      expect(await next(999)).toEqual([[4, 0]]);
      expect(await next(1000), 'первый предел').toEqual([]);
      await activate(6);
      expect(await settled()).toEqual([[6, 0]]);
      expect(await next(2999), 'первый предел шестого не касается').toEqual([[6, 1]]);
      expect(await next(3000), 'а второй — касается').toEqual([]);
      await activate(8);
      expect(await settled()).toEqual([[8, 0]]);
      // Поздний предел с большим upTo и меньшим мигом останавливает и тех, у кого был свой, более поздний.
      key.expire(20, 4000);
      expect(await next(3999)).toEqual([[8, 1]]);
      expect(await next(4000)).toEqual([]);
      await activate(20);
      expect(await settled()).toEqual([]);
      await activate(21);
      expect(await settled()).toEqual([[21, 0]]);
    });

  // Предел приходит сообщением другого потока, и типы его там не держат.
  for (const at of [Number.NaN, undefined, null, '9000', {}, 9000n] as unknown[] as number[])
    it(`миг не число (${typeof at}: ${String(at)}) — предел уже наступил, а не потерян`, async () => {
      const { key, take, settled, activate, at: clock } = setup();
      clock(10);
      await activate(5);
      take();
      key.expire(5, at);
      expect(key.usable).toBe(false);
      take(100);
      take();
      expect(await settled(), 'выдана только пара до предела').toEqual([[5, 0]]);
      clock(100);
      await vi.advanceTimersByTimeAsync(100);
      expect(await settled()).toEqual(['key-expired']);
      take();
      expect(await settled(), 'пришедшая позже ждёт').toEqual([]);
      await activate(6);
      expect(key.usable).toBe(true);
      take();
      expect(await settled()).toEqual([[6, 0], [6, 1], [6, 2]]); // prettier-ignore
    });

  it('миг Infinity не наступает никогда и другим пределам не мешает', async () => {
    const { key, take, settled, activate, at } = setup();
    await activate(5);
    key.expire(5, Number.POSITIVE_INFINITY);
    at(1e5);
    take();
    expect(await settled()).toEqual([[5, 0]]);
    key.expire(5, 2e5);
    at(2e5);
    take();
    expect(await settled()).toEqual([]);
  });

  it('негодное поколение предела — исключение при любом миге; прежние пределы целы', async () => {
    const { key, take, settled, activate, at } = setup();
    await activate(5);
    key.expire(5, 1000);
    for (const upTo of [Number.NaN, -1, 1.5, 2 ** 32, Number.POSITIVE_INFINITY, '5', null] as number[])
      for (const instant of [0, Number.NaN])
        expect(() => key.expire(upTo, instant), String(upTo)).toThrow(RangeError);
    at(999);
    take();
    expect(await settled()).toEqual([[5, 0]]);
    at(1000);
    take();
    expect(await settled()).toEqual([]);
  });
});

describe('ключи приёма', () => {
  const setup = (failureLimit?: number, orderFloor?: readonly KindPair[]) => {
    const log: string[] = [];
    let clock = 1000;
    const events: ReceiveKeyEvents = {
      firstOpen: (generation) => log.push(`first ${generation}`),
      exhausted: (generation) => log.push(`exhausted ${generation}`),
      noKey: (kid) => log.push(`no-key ${kid}`),
    };
    const keys = new ReceiveKeys(events, { failureLimit, orderFloor, now: () => clock });
    return { keys, log, tick: (ms: number) => (clock += ms) };
  };
  const generations = (keys: ReceiveKeys, kid: number) => keys.live(kid).map((key) => key.keys.generation);
  const add = async (keys: ReceiveKeys, ...list: number[]) => {
    for (const generation of list) keys.add(await keysOf(generation));
  };
  const only = (keys: ReceiveKeys, kid: number) => keys.live(kid)[0]!;

  it('под одним номером — от старшего поколения к младшему; чужой номер — пусто', async () => {
    const { keys } = setup();
    await add(keys, 1, 513, 257, 2);
    expect(generations(keys, 1)).toEqual([513, 257, 1]);
    expect(generations(keys, 2)).toEqual([2]);
    expect(generations(keys, 3)).toEqual([]);
  });

  it('пятый под номером вытесняет наименьшее поколение из пяти, соседний номер не трогает', async () => {
    const { keys } = setup();
    await add(keys, 257, 1, 769, 513, 2);
    expect(keys.add(await keysOf(1025))).toBe('installed');
    expect(generations(keys, 1)).toEqual([1025, 769, 513, 257]);
    expect(generations(keys, 2)).toEqual([2]);
  });

  it('пятый — сам наименьший: не ставится, и стоящие целы', async () => {
    const { keys } = setup();
    await add(keys, 257, 513, 769, 1025);
    expect(keys.add(await keysOf(1))).toBe('oldest');
    expect(generations(keys, 1)).toEqual([1025, 769, 513, 257]);
    keys.remove(1025);
    expect(keys.add(await keysOf(1)), 'место освободилось').toBe('installed');
  });

  it('ключ, снятый и поставленный снова, продолжает прежнее окно, какую границу ни назови', async () => {
    const { keys } = setup();
    const material = await keysOf(4);
    const top = () => keys.tops().find((one) => one.generation === 4)!.top;
    keys.add(material);
    keys.delivered(only(keys, 4), KIND.camera, 500);
    for (const [floor, expected] of [
      [undefined, 500],
      [-1, 500],
      [499, 500],
      [700, 700],
      [undefined, 700],
    ] as const) {
      keys.remove(4);
      expect(keys.add(material, { floor })).toBe('installed');
      expect(top(), String(floor)).toBe(expected);
      expect(only(keys, 4).window.check(expected)).toBe('old');
      expect(only(keys, 4).window.check(expected + 1)).toBe('fresh');
    }
  });

  it('вытесненный пятым — тоже снятый: его вершина помнится', async () => {
    const { keys } = setup();
    await add(keys, 1);
    keys.delivered(only(keys, 1), KIND.camera, 90);
    await add(keys, 257, 513, 769, 1025);
    expect(generations(keys, 1)).toEqual([1025, 769, 513, 257]);
    keys.remove(1025);
    keys.add(await keysOf(1));
    expect(keys.live(1).at(-1)!.window.check(90)).toBe('old');
  });

  it('помнит 64 снятых поколения; дальше забывает наименьшее, и не большие его уже не ставятся', async () => {
    const { keys } = setup();
    const material = await keysOf(0);
    const at = (generation: number) => ({ ...material, generation, kid: generation & 0xff });
    keys.add(at(5)); // стоит всё это время
    for (let g = 10; g < 74; g++) {
      keys.add(at(g));
      keys.delivered(only(keys, g), KIND.camera, g);
      keys.remove(g);
    }
    expect(keys.add(at(10)), 'ровно 64 — помнятся все').toBe('installed');
    expect(only(keys, 10).window.check(10)).toBe('old');
    keys.remove(10);
    expect(keys.add(at(3)), 'не снимался, и ничего не забыто').toBe('installed');
    keys.remove(3);
    // Снято 65 поколений, забыто наименьшее — третье.
    expect([3, 2, 0].map((g) => keys.add(at(g)))).toEqual(['retired', 'retired', 'retired']);
    expect(keys.add(at(4))).toBe('installed');
    keys.add(at(300));
    keys.remove(300);
    expect(keys.add(at(10)), 'забыто десятое').toBe('retired');
    expect(keys.add(at(11))).toBe('installed');
    // Стоящие ключи от этого не страдают, но снятый после этого ключ забытого возраста не вернётся.
    expect(keys.delivered(only(keys, 5), KIND.camera, 1)).toBe('ok');
    keys.remove(5);
    expect(keys.add(at(5))).toBe('retired');
  });

  it('черта забытого не опускается, когда позже забыто меньшее поколение', async () => {
    const { keys } = setup();
    const material = await keysOf(0);
    const at = (generation: number) => ({ ...material, generation, kid: generation & 0xff });
    keys.add(at(5)); // стоит, пока снимают 65 больших
    for (let g = 10; g < 75; g++) {
      keys.add(at(g));
      keys.delivered(only(keys, g), KIND.camera, g);
      keys.remove(g);
    }
    expect(keys.add(at(10)), 'забыто десятое').toBe('retired');
    keys.remove(5); // 65-е в памяти и наименьшее: забывается само
    expect(keys.add(at(5))).toBe('retired');
    expect(keys.add(at(10)), 'окно десятого началось бы с нуля').toBe('retired');
    expect(keys.add(at(11))).toBe('installed');
  });

  it('место в памяти снятых — по номеру: поставленное снова его освобождает, снятое снова занимает прежнее', async () => {
    const { keys } = setup();
    const material = await keysOf(0);
    const at = (generation: number) => ({ ...material, generation, kid: generation & 0xff });
    const cycle = (g: number) => {
      expect(keys.add(at(g)), `поколение ${g}`).toBe('installed');
      keys.remove(g);
    };
    for (let g = 10; g < 74; g++) cycle(g); // память полна: 10…73
    expect(keys.add(at(10))).toBe('installed'); // вернулось — и места в памяти не держит
    cycle(300); // 64-е: ничего не забыто
    expect(keys.add(at(9)), 'ничего не забыто: ставится и меньшее').toBe('installed');
    keys.remove(10); // снято последним, но по номеру наименьшее — забывается оно, а не одиннадцатое
    expect(keys.add(at(10))).toBe('retired');
    cycle(11);
  });

  it('снимать неизвестное поколение нечего: в памяти снятых его нет', async () => {
    const { keys } = setup();
    for (let g = 0; g < 200; g++) keys.remove(g);
    expect(keys.add(await keysOf(1))).toBe('installed');
    expect(keys.tops()).toEqual([{ generation: 1, top: -1 }]);
  });

  it('уже стоящее поколение второй раз не ставится — исключение; после снятия можно', async () => {
    const { keys } = setup();
    const material = await keysOf(4);
    keys.add(material);
    expect(() => keys.add(material)).toThrow();
    keys.silence(4, true);
    expect(() => keys.add(material), 'заглушённое тоже стоит').toThrow();
    keys.remove(4);
    expect(() => keys.add(material)).not.toThrow();
  });

  it('помнит номера, которые у отправителя когда-либо были', async () => {
    const { keys } = setup();
    await add(keys, 256);
    expect([keys.everHad(0), keys.everHad(1)]).toEqual([true, false]);
    keys.remove(256);
    expect(keys.everHad(0)).toBe(true);
  });

  it('отказы считаются на ключ; на пределе ключ отключается, событие — одно, заглушка его не возвращает', async () => {
    const { keys, log } = setup(8);
    await add(keys, 1, 257);
    const bad = keys.live(1)[1]!;
    for (let i = 0; i < 7; i++) keys.failed(bad);
    expect(bad.failures).toBe(7);
    expect(generations(keys, 1)).toEqual([257, 1]);
    expect(log).toEqual([]);
    keys.failed(bad);
    expect(generations(keys, 1)).toEqual([257]);
    expect(log).toEqual(['exhausted 1']);
    keys.failed(bad); // проверка, начатая до отключения
    expect(log).toEqual(['exhausted 1']);
    keys.silence(1, true);
    keys.silence(1, false);
    expect(generations(keys, 1)).toEqual([257]);
    expect(only(keys, 1).failures).toBe(0);
  });

  it('предел отказов по умолчанию — 2¹⁶', async () => {
    const { keys, log } = setup();
    await add(keys, 1);
    const key = only(keys, 1);
    for (let i = 0; i < 65_535; i++) keys.failed(key);
    expect(log).toEqual([]);
    keys.failed(key);
    expect(log).toEqual(['exhausted 1']);
  });

  it('первая сошедшаяся метка — событие ровно один раз на ключ', async () => {
    const { keys, log } = setup();
    await add(keys, 1, 2);
    expect(only(keys, 1).opened).toBe(false);
    keys.verified(only(keys, 1));
    keys.verified(only(keys, 1));
    keys.verified(only(keys, 2));
    expect(only(keys, 1).opened).toBe(true);
    expect(log).toEqual(['first 1', 'first 2']);
  });

  it('заглушённого ключа нет, после возврата он с прежним окном и счётом отказов', async () => {
    const { keys } = setup();
    await add(keys, 1);
    const key = only(keys, 1);
    expect(keys.delivered(key, KIND.camera, 50)).toBe('ok');
    keys.failed(key);
    keys.silence(1, true);
    expect(generations(keys, 1)).toEqual([]);
    keys.silence(1, false);
    expect(only(keys, 1).failures).toBe(1);
    expect(only(keys, 1).window.check(50)).toBe('seen');
    expect(() => keys.silence(9, true), 'неизвестное поколение').not.toThrow();
  });

  it('нижняя граница окна — у ключа, поставленного с ней', async () => {
    const { keys } = setup();
    keys.add(await keysOf(1), { floor: 70 });
    expect(only(keys, 1).window.check(70)).toBe('old');
    expect(only(keys, 1).window.check(71)).toBe('fresh');
  });

  it('отметка спрашивает и сам ключ: снятый, заглушённый и отключённый — no-key, окно не тронуто', async () => {
    const { keys } = setup(1);
    const material = await keysOf(1);
    const held = () => only(keys, 1);
    keys.add(material);
    const first = held();
    keys.silence(1, true);
    expect(keys.delivered(first, KIND.camera, 7)).toBe('no-key');
    keys.silence(1, false);
    expect(keys.delivered(first, KIND.camera, 7)).toBe('ok');
    keys.remove(1);
    expect(keys.delivered(first, KIND.camera, 8), 'снят').toBe('no-key');
    keys.add(material);
    expect(keys.delivered(first, KIND.camera, 8), 'поставлен заново — это другой ключ').toBe('no-key');
    expect(held().window.check(8)).toBe('fresh');
    const second = held();
    keys.failed(second);
    expect(keys.delivered(second, KIND.camera, 8), 'отключён').toBe('no-key');
    expect(keys.highest(KIND.camera)).toEqual({ generation: 1, counter: 7 });
  });

  it('отметка спрашивает окно ещё раз: уже отмеченный счётчик — replay-seen', async () => {
    const { keys } = setup();
    await add(keys, 1);
    const key = only(keys, 1);
    expect(keys.delivered(key, KIND.camera, 7)).toBe('ok');
    expect(keys.delivered(key, KIND.camera, 7)).toBe('replay-seen');
    expect(keys.delivered(key, KIND.microphone, 7), 'окно общее на все дорожки').toBe('replay-seen');
    expect(keys.highest(KIND.microphone)).toBeNull();
  });

  it('наибольшая отданная пара — по всем ключам, своя у каждого вида, переживает снятие ключа', async () => {
    const { keys } = setup();
    await add(keys, 2, 3);
    expect(keys.highest(KIND.camera)).toBeNull();
    keys.delivered(only(keys, 3), KIND.camera, 5);
    keys.delivered(only(keys, 2), KIND.camera, 900);
    expect(keys.highest(KIND.camera)).toEqual({ generation: 3, counter: 5 });
    expect(keys.highest(KIND.screen)).toBeNull();
    keys.delivered(only(keys, 2), KIND.microphone, 901);
    expect(keys.highest(KIND.microphone)).toEqual({ generation: 2, counter: 901 });
    keys.remove(3);
    expect(keys.highest(KIND.camera)).toEqual({ generation: 3, counter: 5 });
  });

  it('нижняя граница порядка: названная при создании — уже наибольшая отданная, и вниз она не идёт', async () => {
    const floor = [
      { kind: KIND.camera, generation: 3, counter: 40 },
      { kind: KIND.microphone, generation: 2, counter: 7 },
    ];
    const { keys } = setup(undefined, floor);
    expect(keys.orderFloor(), 'ничего не отдано — сообщается сама граница').toEqual(floor);
    expect(keys.highest(KIND.camera)).toEqual({ generation: 3, counter: 40 });
    expect(keys.highest(KIND.screen)).toBeNull();
    await add(keys, 2, 3);
    keys.delivered(only(keys, 2), KIND.camera, 9000);
    keys.delivered(only(keys, 3), KIND.camera, 39);
    keys.delivered(only(keys, 3), KIND.screen, 38);
    expect(keys.orderFloor()).toEqual([...floor, { kind: KIND.screen, generation: 3, counter: 38 }]);
    keys.delivered(only(keys, 3), KIND.camera, 41);
    expect(keys.highest(KIND.camera)).toEqual({ generation: 3, counter: 41 });
    const again = setup(undefined, keys.orderFloor()).keys;
    expect(again.orderFloor(), 'второй перезапуск подряд').toEqual(keys.orderFloor());
    const twice = setup(undefined, [floor[0]!, { ...floor[0]!, generation: 1 }]).keys;
    expect(twice.highest(KIND.camera), 'две границы одного вида — действует большая').toEqual({
      generation: 3,
      counter: 40,
    });
  });

  it('состояние отправителя — в самом объекте: новый начинает с пустого', async () => {
    // «Отправитель» — устройство: сменилась карточка — прежний объект выбрасывается со всем, что помнил (§6).
    const before = setup();
    const material = await keysOf(0);
    const at = (generation: number) => ({ ...material, generation, kid: generation & 0xff });
    for (let g = 1; g <= 70; g++) {
      before.keys.add(at(g));
      before.keys.delivered(only(before.keys, g), KIND.camera, 500);
      before.keys.remove(g);
    }
    expect(before.keys.add(at(1))).toBe('retired');
    const { keys } = setup();
    expect([keys.highest(KIND.camera), keys.orderFloor(), keys.tops(), keys.everHad(1)]).toEqual([null, [], [], false]); // prettier-ignore
    expect(keys.add(at(1))).toBe('installed');
    expect(only(keys, 1).window.check(500)).toBe('fresh');
    expect(keys.delivered(only(keys, 1), KIND.camera, 0)).toBe('ok');
  });

  it('вершины окон — по каждому стоящему ключу', async () => {
    const { keys } = setup();
    await add(keys, 1, 2);
    keys.delivered(only(keys, 1), KIND.camera, 12);
    keys.silence(1, true);
    expect(keys.tops().toSorted((a, b) => a.generation - b.generation)).toEqual([
      { generation: 1, top: 12 },
      { generation: 2, top: -1 },
    ]);
  });

  it('вершина окна с границей: ничего не принято — граница, принято — счётчик единицы', async () => {
    const { keys } = setup();
    keys.add(await keysOf(1), { floor: 70 });
    expect(keys.tops()).toEqual([{ generation: 1, top: 70 }]);
    keys.delivered(only(keys, 1), KIND.camera, 71);
    expect(keys.tops()).toEqual([{ generation: 1, top: 71 }]);
  });

  it('два перезапуска подряд при молчащем отправителе: доложенная вершина держит границу', async () => {
    const before = setup().keys;
    await add(before, 1);
    before.delivered(only(before, 1), KIND.camera, 500);
    const material = await keysOf(1);
    let reported = before.tops();
    for (let restart = 0; restart < 2; restart++) {
      const { keys } = setup();
      for (const { top } of reported) keys.add(material, { floor: top });
      reported = keys.tops();
      expect(reported).toEqual([{ generation: 1, top: 500 }]);
      expect(only(keys, 1).window.check(500), 'принятое до перезапуска').toBe('old');
      expect(only(keys, 1).window.check(501)).toBe('fresh');
    }
  });

  it('«нет ключа» — не чаще раза в 250 мс на номер', () => {
    const { keys, log, tick } = setup();
    keys.missing(9);
    keys.missing(9);
    tick(249);
    keys.missing(9);
    expect(log).toEqual(['no-key 9']);
    keys.missing(10);
    expect(log).toEqual(['no-key 9', 'no-key 10']);
    tick(1);
    keys.missing(9);
    expect(log).toEqual(['no-key 9', 'no-key 10', 'no-key 9']);
  });
});
