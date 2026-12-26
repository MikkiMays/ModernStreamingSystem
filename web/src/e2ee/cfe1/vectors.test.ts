// @vitest-environment node
import { createDecipheriv, hkdfSync } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import process from 'node:process';
import { format } from 'prettier';
import { describe, expect, it } from 'vitest';
import { concat, hex, unhex } from './bytes';
import { layouts } from './codecs/index';
import { decodePsets } from './codecs/psets';
import { parseRed } from './codecs/red';
import { deriveFrameKeys, isVideo, ReceiveKeys, SendKey, TRAILER } from './core';
import { FrameOpener, FrameSealer } from './frame';
import { isSfuFrame } from './sfu-frames';
import { outcome } from './testing';
import {
  buildVectors,
  type BehaviourVector,
  type FrameVector,
  type RefusalVector,
  type StubVector,
} from './vectors';

const dir = new URL('./vectors/', import.meta.url);
const COMMAND = 'CFE1_WRITE_VECTORS=1 npx vitest run src/e2ee/cfe1/vectors.test.ts';
const built = await buildVectors();
const texts = Object.fromEntries(
  await Promise.all(
    Object.entries(built).map(async ([name, list]) => [
      `${name}.json`,
      await format(JSON.stringify(list), { parser: 'json', printWidth: 110 }),
    ]),
  ),
) as Record<string, string>;

if (process.env.CFE1_WRITE_VECTORS) {
  mkdirSync(dir, { recursive: true });
  for (const [name, text] of Object.entries(texts)) writeFileSync(new URL(name, dir), text);
}

/** Дальше сверяется то, что лежит на диске: эти файлы и есть формат для других реализаций. */
const load = <T>(name: string): T[] =>
  existsSync(new URL(name, dir)) ? (JSON.parse(readFileSync(new URL(name, dir), 'utf8')) as T[]) : [];
const quiet = () => {};

describe('файлы векторов', () => {
  it(`совпадают со списком случаев байт в байт; разошлись намеренно — ${COMMAND}`, () => {
    const files = existsSync(dir) ? readdirSync(dir).toSorted() : [];
    expect(files).toEqual(Object.keys(texts).toSorted());
    for (const name of files)
      expect(readFileSync(new URL(name, dir), 'utf8') === texts[name], `${name}: ${COMMAND}`).toBe(true);
  });

  it('состав — весь список §8 спецификации', () => {
    const names = Object.values(built)
      .flat()
      .map((one) => (one as { name: string }).name);
    expect(new Set(names).size).toBe(names.length);
    expect(names).toEqual(
      expect.arrayContaining([
        'opus-g256-kid-00',
        'red-first',
        'red-repeat-from-memory',
        'red-memory-miss',
        'vp8-key',
        'vp8-delta',
        'vp9',
        'h264-key-own-sets',
        'h264-key-sets-from-memory',
        'h264-key-new-ids-replace-memory',
        'h264-key-slice-pps-not-in-memory',
        'h264-key-own-pps-only',
        'h264-delta',
        'h264-delta-with-pps',
        'h264-key-after-delta-with-pps',
        'h264-key-empty-memory',
        'h264-two-streams-first',
        'h264-two-streams-second',
        'h264-pps-255-sps-31',
        'h264-slice-type-7',
        'h264-delta-3byte-startcodes-two-slices-counter-0',
        'h264-key-sei-before-slice',
        'h264-key-delimiter-first',
        'h265-idr-own-sets',
        'h265-idr-memory-without-vps',
        'h265-cra',
        'h265-trail',
        'av1-key-dropped-obu-2-unsized-obu',
        'av1-extension-leb128-127-to-128',
        'refuse-foreign-kind',
        'refuse-foreign-codec',
        'refuse-foreign-generation',
        'refuse-counter-changed',
        'refuse-open-byte-changed',
        'refuse-obu-boundary-moved',
        'refuse-h264-key-n0',
        'refuse-h264-key-psets-without-sps',
        'refuse-h265-key-psets-without-vps',
        'refuse-psets-foreign-nal',
        'refuse-psets-truncated',
        'refuse-plain-frame',
        'refuse-shorter-than-trailer',
        'open-sets-replaced',
        'open-sps-added-to-delta',
        'sei-before-slice',
        'send-key-activated-again',
        'no-key-then-installed',
        'silenced-then-returned',
        'older-generation-with-later-timestamp',
        'late-delta',
        // Редакция 6.
        'h264-head-ends-with-one-zero',
        'h264-head-ends-with-two-zeros',
        'h265-head-ends-with-one-zero',
        'h265-head-ends-with-two-zeros',
        'av1-sequence-header-1024',
        'av1-256-obus',
        'vp9-profile-3-key',
        'h264-key-delimiter-too-long',
        'h265-idr-delimiter-too-long',
        'h264-sets-only',
        'h264-key-after-sets-only',
        'h264-key-empty-nal-before-slice',
        'av1-sequence-header-without-size',
        'h264-4096-start-codes',
        'h264-4097-start-codes',
        'h265-4096-start-codes',
        'h265-4097-start-codes',
        'refuse-h264-4097-start-codes',
        'refuse-h265-4097-start-codes',
        'av1-sequence-headers-1025',
        'av1-257-obus',
        'av1-forbidden-bit',
        'av1-only-dropped-obu',
        'vp8-key-shorter-than-10',
        'h264-bytes-before-start-code',
        'refuse-microphone-foreign-kind',
        'refuse-microphone-counter-changed',
        'refuse-microphone-tag-last-byte-changed',
        'refuse-screen-audio-foreign-kind',
        'refuse-screen-audio-counter-changed',
        'refuse-screen-audio-tag-last-byte-changed',
        'refuse-h264-start-code-inside-unit',
        'refuse-av1-257-obus',
        'refuse-av1-sequence-headers-1025',
        'opus-silence',
        'red-opus-silence',
        'vp8-black-8x8',
        'h264-black-2x2',
        'stub-opus',
        'stub-red',
        'stub-vp8',
        'stub-h264',
        'red-redundant-kept-and-marked',
        'red-redundant-already-delivered-cut',
        'red-primary-refused-marks-nothing',
        'replay-seen-and-old',
        'delta-after-stub-awaits-key',
        'late-key',
        'key-going-back-then-delta',
        'removed-and-installed-again',
        'fifth-key-under-one-number',
        'send-key-same-material-other-generation',
        'transition-limit',
        'transition-limit-instant-not-a-number',
      ]),
    );
  });

  it('каждый вектор поведения называет режим порядка, и в списке есть оба', () => {
    const orders = load<BehaviourVector>('behaviour.json').map((v) => [v.name, v.order]);
    for (const [name, order] of orders) expect(['count', 'enforce'], name).toContain(order);
    expect(new Set(orders.map(([, order]) => order)).size).toBe(2);
  });
});

/** Сверка ключа и соли: независимый расчёт (`node:crypto`), материал — из вектора. */
const derive = (material: string) => {
  const part = (info: string, size: number) =>
    new Uint8Array(hkdfSync('sha256', unhex(material), new Uint8Array(0), info, size));
  return { aead: part('cord-e2ee/1 frame key', 32), salt: part('cord-e2ee/1 frame salt', 12) };
};

/** Расшифровать единицу мимо модуля: nonce и AAD — из вектора, AES-GCM — из `node:crypto`. */
function decipher(material: string, nonce: string, aad: string, tagBytes: number, unit: Uint8Array) {
  const end = unit.length - TRAILER - tagBytes;
  const gcm = createDecipheriv('aes-256-gcm', derive(material).aead, unhex(nonce), {
    authTagLength: tagBytes,
  });
  gcm.setAAD(unhex(aad));
  gcm.setAuthTag(unit.subarray(end, end + tagBytes));
  const plain = gcm.update(unit.subarray(0, end));
  gcm.final();
  return new Uint8Array(plain);
}

describe('ключи', () => {
  for (const v of load<Record<string, string>>('keys.json'))
    it(v.name!, async () => {
      const { aead, salt } = derive(v.material!);
      expect([hex(aead), hex(salt)]).toEqual([v.frameKey, v.frameSalt]);
      expect(hex((await deriveFrameKeys(unhex(v.material!), 1)).salt)).toBe(v.frameSalt);
      const nonce = salt.slice();
      nonce[11]! ^= 1;
      expect(hex(nonce)).toBe(v.nonceForCounter1);
    });
});

const frameFiles = ['opus', 'red', 'vp8', 'vp9', 'h264', 'h265', 'av1'];
describe('положительные векторы', () => {
  // Правило нулей в конце `head`: без него единица начиналась бы стартовым кодом. Смотрится сам провод, а не модуль.
  for (const [name, start] of [
    ['h264-head-ends-with-one-zero', '0000000141980200' + '000301'],
    ['h264-head-ends-with-two-zeros', '00000001419800040000' + '0301'],
    ['h265-head-ends-with-one-zero', '0000000102018100' + '000301'],
    ['h265-head-ends-with-two-zeros', '00000001020180010000' + '0301'],
  ] as const)
    it(`${name}: байт эмуляции стоит на стыке открытого и закрытого`, () => {
      const vector = load<FrameVector>(`${name.slice(0, 4)}.json`).find((one) => one.name === name);
      expect(vector!.output!.slice(0, start.length)).toBe(start);
    });

  for (const v of frameFiles.flatMap((name) => load<FrameVector>(`${name}.json`))) {
    it(`${v.name}: независимая расшифровка`, () => {
      if (v.output === null) return expect(v).not.toHaveProperty('nonce');
      const output = unhex(v.output);
      const tail = v.tagBytes + TRAILER;
      if (v.codec === 'red') {
        const blocks = parseRed(output)!;
        expect(blocks).toHaveLength(v.units!.length);
        for (const [i, unit] of v.units!.entries())
          expect(hex(decipher(v.material, unit.nonce, unit.aad, v.tagBytes, blocks[i]!.data))).toBe(
            unit.plain,
          );
        return;
      }
      const sealed = layouts[v.codec].sealed(output, tail)!;
      const plain = decipher(v.material, v.nonce!, v.aad!, v.tagBytes, sealed.body);
      if (v.codec !== 'h264' && v.codec !== 'h265') return expect(hex(sealed.join(plain))).toBe(v.opened);
      const psets = decodePsets(v.codec, plain)!;
      expect(hex(plain.subarray(0, plain.length - psets.rest.length))).toBe(v.psets);
      const start = unhex('00000001');
      const sets = psets.sets.flatMap((set) => [start, set]);
      expect(hex(concat([...sets, sealed.join(psets.rest)]))).toBe(v.opened);
    });

    it(`${v.name}: приёмник отдаёт ожидаемое`, async () => {
      if (v.output === null) return expect(v.reason).toBe('malformed');
      const receive = new ReceiveKeys({ firstOpen: quiet, exhausted: quiet, noKey: quiet });
      receive.add(await deriveFrameKeys(unhex(v.material), v.generation));
      const opened = await new FrameOpener(receive, v.kind).open(v.codec, unhex(v.output));
      expect(opened.ok && hex(opened.data)).toBe(v.opened);
    });

    // Вектор собран низкоуровневой seal: заданный счётчик шифратор кадров не примет. Поэтому счётчик к нему подводится
    // впустую — и там, где это по силам, оба пути обязаны дать одни байты.
    if (v.counter < 1000)
      it(`${v.name}: шифратор кадров даёт те же байты`, async () => {
        const key = new SendKey(quiet);
        key.activate(await deriveFrameKeys(unhex(v.material), v.generation));
        const sealer = new FrameSealer(key, v.kind);
        let next = 0;
        const send = async (
          input: string,
          counter: number,
          meta: { stream?: number; rtpTimestamp?: number },
        ) => {
          for (; next < counter; next++) await key.take(0);
          const wire = await sealer.seal(v.codec, unhex(input), meta);
          if (wire) next++;
          return wire;
        };
        const unsent = (v.before ?? []).filter((one) => one.unsent).length;
        for (const one of v.before ?? [])
          expect((await send(one.input, one.unsent ? next : one.counter, one)) === null).toBe(
            one.unsent ?? false,
          );
        const wire = await send(v.input, v.counter, v);
        expect(wire && hex(wire)).toBe(v.output);
        expect(sealer.counters.malformed).toBe(unsent + (v.output === null ? 1 : 0));
      });
  }
});

describe('векторы отказа', () => {
  for (const v of load<RefusalVector>('refuse.json'))
    it(`${v.name}: ${v.reason}`, async () => {
      const receive = new ReceiveKeys({ firstOpen: quiet, exhausted: quiet, noKey: quiet });
      for (const { material, generation } of v.keys)
        receive.add(await deriveFrameKeys(unhex(material), generation));
      expect(outcome(await new FrameOpener(receive, v.kind).open(v.codec, unhex(v.wire)))).toBe(v.reason);
    });
});

describe('кадры-заглушки', () => {
  it('четыре, и модуль узнаёт ровно их', () => {
    const stubs = load<StubVector>('stubs.json');
    expect(stubs.map(({ codec }) => codec)).toEqual(['opus', 'red', 'vp8', 'h264']);
    for (const { name, codec, frame } of stubs) {
      expect(isSfuFrame(codec, unhex(frame)), name).toBe(true);
      expect(isSfuFrame(codec, unhex(frame + '00')), name).toBe(false);
    }
  });
});

describe('векторы поведения', () => {
  for (const v of load<BehaviourVector>('behaviour.json'))
    it(v.name, async () => {
      let clock = 0;
      const key = new SendKey(quiet, { now: () => clock });
      const queue: ReturnType<SendKey['take']>[] = [];
      const pairOf = (taken: Awaited<ReturnType<SendKey['take']>>) =>
        typeof taken === 'string' ? taken : [taken.keys.generation, taken.counter];
      const events: string[] = [];
      const receive = new ReceiveKeys({
        firstOpen: (generation) => events.push(`first-open ${generation}`),
        exhausted: (generation) => events.push(`exhausted ${generation}`),
        noKey: (kid) => events.push(`no-key ${kid}`),
      });
      const opener = new FrameOpener(receive, v.kind, { order: v.order });
      for (const [i, step] of v.steps.entries()) {
        const at = `шаг ${i}`;
        if (step.do === 'install') {
          const added = receive.add(await deriveFrameKeys(unhex(step.material), step.generation));
          expect(added, at).toBe(step.result ?? 'installed');
        } else if (step.do === 'remove') receive.remove(step.generation);
        else if (step.do === 'silence') receive.silence(step.generation, step.silent);
        else if (step.do === 'activate') {
          const accepted = key.activate(await deriveFrameKeys(unhex(step.material), step.generation));
          expect(accepted ? 'active' : 'stale-key', at).toBe(step.result);
        } else if (step.do === 'take') {
          expect(pairOf(await key.take(clock)), at).toEqual([step.generation, step.counter]);
        } else if (step.do === 'clock') clock = step.at;
        // NaN в JSON не записать: в файле на его месте null.
        else if (step.do === 'limit') key.expire(step.upTo, step.at ?? Number.NaN);
        else if (step.do === 'queue') queue.push(key.take(clock + 60_000));
        else if (step.do === 'served') {
          expect(pairOf(await queue.shift()!), at).toEqual([step.generation, step.counter]);
        } else if (step.do === 'expired') {
          expect(await key.take(clock), at).toBe('key-expired');
        } else {
          const opened = await opener.open(v.codec!, unhex(step.wire), { rtpTimestamp: step.rtpTimestamp });
          expect(outcome(opened), at).toBe(step.outcome);
          if (opened.ok) expect(hex(opened.data), at).toBe(step.opened);
        }
      }
      expect(events).toEqual(v.events);
      expect(queue).toEqual([]);
    });
});

it('виды дорожек и длины меток в векторах — по §3', () => {
  for (const v of frameFiles.flatMap((name) => load<FrameVector>(`${name}.json`)))
    expect(v.tagBytes, v.name).toBe(isVideo(v.kind) ? 16 : 8);
});
