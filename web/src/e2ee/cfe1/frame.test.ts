// @vitest-environment node
import { afterEach, describe, expect, it, vi } from 'vitest';
import { concat, hex, unhex, type Bytes } from './bytes';
import { layouts } from './codecs/index';
import { encodePsets } from './codecs/psets';
import { parseRed } from './codecs/red';
import { CODEC, deriveFrameKeys, KIND, ReceiveKeys, seal, SendKey, type FrameKeys, type Kind } from './core';
import { FrameOpener, FrameSealer, kidOf, type Codec, type FrameMeta, type Opened } from './frame';
import { H264_BLACK, VP8_BLACK } from './sfu-frames';
import {
  annexB,
  duo,
  filled,
  forge,
  h264Pps,
  h264Sps,
  h265Pps,
  h265Sps,
  h265Vps,
  MATERIAL,
  nalsOf,
  obu,
  outcome,
  property,
  redPacket,
  Rng,
  sample,
  samples,
  TAIL,
  trailerOf,
  watched,
  type NalCodec,
} from './testing';

const random = new Rng(4);
const vp8Key = (size = 40) => concat([unhex('1002009d012a80026801'), random.bytes(size)]);
const vp8Delta = (size = 40) => concat([unhex('31'), random.bytes(size)]);
const quiet = () => {};
const silent = { firstOpen: quiet, exhausted: quiet, noKey: quiet };
const other = unhex('ee'.repeat(32));
const dataOf = (opened: Opened) => (opened.ok ? hex(opened.data) : opened.reason);
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('отправитель без ключа', () => {
  const start = (kind: Kind) => {
    vi.useFakeTimers();
    const key = new SendKey(quiet);
    const sealer = new FrameSealer(key, kind);
    const results: (Bytes | null)[] = [];
    const send = (codec: Codec, frame: Uint8Array, meta?: FrameMeta) =>
      void sealer.seal(codec, frame, meta).then((wire) => results.push(wire));
    return { key, sealer, results, send };
  };

  it('звук ждёт 500 мс, видео — 1000 мс; наружу не выходит ничего ни до срока, ни после', async () => {
    for (const [kind, codec, wait] of [
      [KIND.microphone, 'opus', 500],
      [KIND.screenAudio, 'opus', 500],
      [KIND.camera, 'vp8', 1000],
      [KIND.screen, 'vp8', 1000],
    ] as const) {
      const { sealer, results, send } = start(kind);
      send(codec, vp8Key());
      await vi.advanceTimersByTimeAsync(wait - 1);
      expect(results).toEqual([]);
      await vi.advanceTimersByTimeAsync(1);
      expect(results).toEqual([null]);
      expect(sealer.counters).toMatchObject({ stale: 1, sealed: 0, malformed: 0 });
    }
  });

  it('ключ включён раньше срока — единица зашифрована со счётчиком 0', async () => {
    const { key, sealer } = start(KIND.camera);
    const wire = sealer.seal('vp8', vp8Key());
    await vi.advanceTimersByTimeAsync(900);
    key.activate(await deriveFrameKeys(MATERIAL, 7));
    expect(trailerOf((await wire)!)).toEqual([7, 0]);
    expect(sealer.counters).toMatchObject({ stale: 0, sealed: 1 });
    expect(sealer.keyFrameWanted()).toBe(false);
  });

  it('срок считается от прихода кадра: пришедшая 900 мс назад ждёт только 100', async () => {
    const { results, send } = start(KIND.camera);
    await vi.advanceTimersByTimeAsync(5000);
    send('vp8', vp8Key(), { arrived: performance.now() - 900 });
    await vi.advanceTimersByTimeAsync(99);
    expect(results).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(results).toEqual([null]);
  });

  it('отброшено видео — после включения ключа один раз просит ключевой кадр; отброшен звук — нет', async () => {
    const video = start(KIND.camera);
    video.send('vp8', vp8Delta());
    video.send('vp8', vp8Delta());
    await vi.advanceTimersByTimeAsync(1000);
    expect(video.sealer.keyFrameWanted(), 'ключа ещё нет — просить рано').toBe(false);
    video.key.activate(await deriveFrameKeys(MATERIAL, 1));
    expect(video.sealer.keyFrameWanted()).toBe(true);
    await vi.advanceTimersByTimeAsync(2000);
    expect(video.sealer.keyFrameWanted()).toBe(false);

    const audio = start(KIND.microphone);
    audio.send('opus', random.bytes(50));
    await vi.advanceTimersByTimeAsync(500);
    audio.key.activate(await deriveFrameKeys(MATERIAL, 1));
    expect(audio.sealer.counters.stale).toBe(1);
    expect(audio.sealer.keyFrameWanted()).toBe(false);
  });

  it('предел счётчика — exhausted, наружу ничего', async () => {
    const key = new SendKey(quiet, { limit: 1 });
    key.activate(await deriveFrameKeys(MATERIAL, 1));
    const sealer = new FrameSealer(key, KIND.camera);
    expect(await sealer.seal('vp8', vp8Key())).not.toBeNull();
    expect(await sealer.seal('vp8', vp8Key())).toBeNull();
    expect(sealer.counters).toMatchObject({ sealed: 1, exhausted: 1, stale: 0 });
  });
});

describe('предел перехода и ошибка шифрования у отправителя', () => {
  const start = async (kind: Kind) => {
    let clock = 0;
    const key = new SendKey(quiet, { now: () => clock });
    key.activate(await deriveFrameKeys(MATERIAL, 1));
    const sealer = new FrameSealer(key, kind, { now: () => clock });
    return { key, sealer, at: (ms: number) => void (clock = ms) };
  };

  it('после предела — key-expired, отдельно от stale; ключевой просят, когда включён годный ключ', async () => {
    const { key, sealer, at } = await start(KIND.camera);
    key.expire(1, 100);
    expect(await sealer.seal('vp8', vp8Key())).not.toBeNull();
    at(5000);
    expect(await sealer.seal('vp8', vp8Delta(), { arrived: 4000 })).toBeNull();
    expect(sealer.counters).toMatchObject({ sealed: 1, 'key-expired': 1, stale: 0 });
    expect(sealer.keyFrameWanted(), 'ключ есть, но пар не выдаёт').toBe(false);
    key.expire(2, 5000);
    key.activate(await deriveFrameKeys(other, 2));
    expect(sealer.keyFrameWanted(), 'и у включённого после предела — тоже').toBe(false);
    key.activate(await deriveFrameKeys(random.bytes(32), 3));
    expect([sealer.keyFrameWanted(), sealer.keyFrameWanted()]).toEqual([true, false]);
  });

  it('звук после предела просьбы ключевого кадра не поднимает', async () => {
    const { key, sealer } = await start(KIND.microphone);
    key.expire(1, 0);
    expect(await sealer.seal('opus', random.bytes(20), { arrived: -500 })).toBeNull();
    expect(sealer.counters['key-expired']).toBe(1);
    key.activate(await deriveFrameKeys(other, 2));
    expect(sealer.keyFrameWanted()).toBe(false);
  });

  it('шифрование кончилось ошибкой — наружу ничего, failed; пара истрачена, и следующая единица её не берёт', async () => {
    const { sealer } = await start(KIND.camera);
    const encrypt = vi.spyOn(crypto.subtle, 'encrypt');
    encrypt.mockRejectedValueOnce(new DOMException('x', 'OperationError'));
    expect(await sealer.seal('vp8', vp8Delta())).toBeNull();
    expect(sealer.counters).toMatchObject({ failed: 1, sealed: 0, 'key-unsendable': 0 });
    expect(sealer.keyFrameWanted()).toBe(false);
    expect(trailerOf((await sealer.seal('vp8', vp8Delta()))!)).toEqual([1, 1]);
    encrypt.mockRejectedValueOnce(new DOMException('x', 'OperationError'));
    expect(await sealer.seal('vp8', vp8Key())).toBeNull();
    expect(sealer.counters).toMatchObject({ failed: 2, 'key-unsendable': 1 });
    expect(sealer.keyFrameWanted(), 'не ушёл ключевой — просят новый').toBe(true);
    expect(trailerOf((await sealer.seal('vp8', vp8Key()))!)).toEqual([1, 3]);
  });

  it('RED: единица не вышла — нет пакета, и избыточным блоком она потом не станет', async () => {
    const { sealer } = await start(KIND.microphone);
    const [a, b] = [random.bytes(20), random.bytes(21)];
    vi.spyOn(crypto.subtle, 'encrypt').mockRejectedValueOnce(new DOMException('x', 'OperationError'));
    expect(await sealer.seal('red', redPacket([a]), { rtpTimestamp: 0 })).toBeNull();
    const wire = (await sealer.seal('red', redPacket([a, b]), { rtpTimestamp: 960 }))!;
    expect(parseRed(wire)!.map(({ data }) => trailerOf(data))).toEqual([[1, 1]]);
    expect(sealer.counters).toMatchObject({ failed: 1, sealed: 1, 'red-miss': 1 });
  });
});

describe('пустой кадр', () => {
  it('проходит как есть у обеих сторон и счётчика не тратит', async () => {
    const { sealer, opener } = await duo(KIND.camera);
    const empty = new Uint8Array(0);
    expect(await sealer.seal('vp8', empty)).toEqual(empty);
    expect(await opener.open('vp8', empty)).toEqual({ ok: true, data: empty, via: 'empty' });
    expect(trailerOf((await sealer.seal('vp8', vp8Key()))!)).toEqual([1, 0]);
    expect([sealer.counters.empty, opener.counters.empty]).toEqual([1, 1]);
  });

  it('проходит и без ключа отправки', async () => {
    const sealer = new FrameSealer(new SendKey(quiet), KIND.microphone);
    expect(await sealer.seal('opus', new Uint8Array(0))).toEqual(new Uint8Array(0));
  });
});

describe('приёмник: порядок проверок', () => {
  it('раскладка не разобрана и единица короче хвоста — malformed, ключи не тронуты', async () => {
    const { opener, receive, log } = await duo(KIND.camera);
    for (const [codec, frame] of [
      ['vp8', vp8Key().subarray(0, 12)],
      ['vp9', random.bytes(TAIL)],
      ['av1', unhex('32ff01')],
      ['h264', random.bytes(200).fill(7)],
      ['red', unhex('ef0f')],
    ] as const)
      expect(await opener.open(codec, frame), codec).toEqual({ ok: false, reason: 'malformed' });
    expect(opener.counters.malformed).toBe(5);
    expect([receive.live(1)[0]!.failures, log]).toEqual([0, []]);
  });

  it('пределы раскладки сверяются до ключа: нет ни отказа на его счёте, ни события «нет ключа»', async () => {
    const receive = new ReceiveKeys({ ...silent, noKey: () => expect.unreachable('до ключа не дошло') });
    const tiles = (count: number) => concat(Array.from({ length: count }, () => obu(4, random.bytes(1))));
    for (const [codec, frame] of [
      ['av1', concat([tiles(256), obu(4, random.bytes(40))])],
      ['av1', concat([obu(1, random.bytes(1025)), obu(6, random.bytes(40))])],
      ['av1', obu(1, random.bytes(60), { size: false })],
      ['h264', concat([unhex('ff'), annexB(concat([unhex('658884'), random.bytes(60), unhex('80')]))])],
    ] as const)
      expect(await new FrameOpener(receive, KIND.camera).open(codec, frame)).toEqual({
        ok: false,
        reason: 'malformed',
      });
  });

  it('номера нет — no-key с номером и событие, одно на 250 мс', async () => {
    let clock = 0;
    const { opener, sealer, log } = await duo(KIND.camera, { now: () => clock });
    const wire = (await sealer.seal('vp8', vp8Key()))!;
    wire[wire.length - 1] = 9;
    expect(await opener.open('vp8', wire)).toEqual({ ok: false, reason: 'no-key', kid: 9 });
    clock = 249;
    await opener.open('vp8', wire);
    expect(log).toEqual(['no-key 9']);
    clock = 250;
    await opener.open('vp8', wire);
    expect(log).toEqual(['no-key 9', 'no-key 9']);
    expect(opener.counters['no-key']).toBe(3);
  });

  it('номер заранее — тот же, по которому ищет ключ расшифровщик: у каждого кодека и у RED', async () => {
    const generation = 7;
    const stranger = () => new ReceiveKeys(silent);
    const check = async (codec: Codec, kind: Kind, wire: Uint8Array) => {
      const opened = await new FrameOpener(stranger(), kind).open(codec, wire);
      expect(opened, codec).toEqual({ ok: false, reason: 'no-key', kid: generation });
      expect(kidOf(codec, kind, wire), codec).toBe(generation);
    };
    const { sealer } = await duo(KIND.camera, { generation });
    const frames: [Codec, Uint8Array][] = [
      ['vp8', vp8Key()],
      ['vp8', vp8Delta()],
      ['vp9', concat([unhex('82'), random.bytes(40)])],
      ['av1', concat([obu(1, random.bytes(11)), obu(6, random.bytes(60))])],
      ...samples.flatMap(({ codec, frames }) =>
        frames.slice(0, 3).map(({ data }): [Codec, Uint8Array] => [codec, data]),
      ),
    ];
    for (const [codec, data] of frames) await check(codec, KIND.camera, (await sealer.seal(codec, data))!);
    expect(new Set(frames.map(([codec]) => codec)).size).toBe(5);
    const { sealer: voice } = await duo(KIND.microphone, { generation });
    await check('opus', KIND.microphone, (await voice.seal('opus', random.bytes(40)))!);
    await voice.seal('red', redPacket([random.bytes(40)]), { rtpTimestamp: 960 });
    const packet = redPacket([random.bytes(40), random.bytes(40)]);
    await check('red', KIND.microphone, (await voice.seal('red', packet, { rtpTimestamp: 1920 }))!);
  });

  it('номера заранее нет: кадр пустой, самого сервера, не разобран', () => {
    for (const [codec, kind, frame] of [
      ['vp8', KIND.camera, new Uint8Array(0)],
      ['vp8', KIND.camera, VP8_BLACK],
      ['h264', KIND.camera, H264_BLACK],
      ['vp8', KIND.camera, vp8Delta(8)],
      ['red', KIND.microphone, unhex('ef')],
      ['red', KIND.microphone, concat([unhex('6f'), random.bytes(4)])],
    ] as const)
      expect(kidOf(codec, kind, frame), codec).toBeNull();
  });

  it('два ключа под одним номером: открывает нужный, отказ — только неподошедшему', async () => {
    const { opener, sealer, receive, log } = await duo(KIND.camera, { generation: 5 });
    receive.add(await deriveFrameKeys(other, 5 + 256));
    const frame = vp8Key();
    expect(dataOf(await opener.open('vp8', (await sealer.seal('vp8', frame))!))).toBe(hex(frame));
    expect(receive.live(5).map((key) => [key.keys.generation, key.failures, key.opened])).toEqual([
      [261, 1, false],
      [5, 0, true],
    ]);
    expect(log).toEqual(['first 5']);
  });

  it('ключ пришёл позже кадра: no-key не оставил следа, тот же вызов после установки открывает', async () => {
    const { sealer, keys } = await duo(KIND.camera);
    const late = new ReceiveKeys(silent);
    const opener = new FrameOpener(late, KIND.camera, { order: 'enforce' });
    const frame = vp8Key();
    const wire = (await sealer.seal('vp8', frame, { rtpTimestamp: 100 }))!;
    const meta = { rtpTimestamp: 100 };
    expect(outcome(await opener.open('vp8', wire, meta))).toBe('no-key');
    late.add(keys);
    expect(dataOf(await opener.open('vp8', wire, meta))).toBe(hex(frame));
  });

  it('номер заглушённого ключа — no-key и событие, после возврата открыта', async () => {
    const { sealer, opener, receive, log } = await duo(KIND.camera);
    const wire = (await sealer.seal('vp8', vp8Key()))!;
    receive.silence(1, true);
    expect(outcome(await opener.open('vp8', wire))).toBe('no-key');
    expect(log).toEqual(['no-key 1']);
    receive.silence(1, false);
    expect(outcome(await opener.open('vp8', wire))).toBe('cfe1');
  });

  it('единица другого ключа того же поколения — auth и счёт отказов этого ключа', async () => {
    const { opener, receive, log } = await duo(KIND.camera, { failureLimit: 2 });
    const { sealer } = await duo(KIND.camera, { material: other });
    const forged = async () => (await sealer.seal('vp8', vp8Key()))!;
    expect(await opener.open('vp8', await forged())).toEqual({ ok: false, reason: 'auth', kid: 1 });
    expect(receive.live(1)[0]!.failures).toBe(1);
    expect(outcome(await opener.open('vp8', await forged()))).toBe('auth');
    expect(log).toEqual(['exhausted 1']);
    expect(outcome(await opener.open('vp8', await forged())), 'ключ отключён').toBe('no-key');
  });

  it('повтор в окне — replay-seen, старше окна — replay-old; seen у одного из ключей важнее old', async () => {
    const { opener, keys, receive } = await duo(KIND.camera, { generation: 2 });
    const unit = async (counter: number) => {
      const layout = layouts.vp8.plain(vp8Key(), TAIL)!;
      return layout.join(await seal(keys, counter, KIND.camera, CODEC.vp8, layout.aad, layout.body));
    };
    const first = await unit(0);
    const far = await unit(5000);
    expect(outcome(await opener.open('vp8', first))).toBe('cfe1');
    expect(outcome(await opener.open('vp8', first))).toBe('replay-seen');
    expect(outcome(await opener.open('vp8', far))).toBe('cfe1');
    expect(outcome(await opener.open('vp8', first))).toBe('replay-old');
    expect(outcome(await opener.open('vp8', far))).toBe('replay-seen');
    expect(opener.counters).toMatchObject({ 'replay-seen': 2, 'replay-old': 1, auth: 0 });
    // Второй ключ под тем же номером: его окно пусто, метка на нём не сходится — но исход называет окно первого.
    receive.add(await deriveFrameKeys(other, 2 + 256));
    expect(outcome(await opener.open('vp8', far))).toBe('replay-seen');
    expect(outcome(await opener.open('vp8', first))).toBe('replay-old');
    receive.delivered(receive.live(2)[0]!, KIND.screen, 0);
    expect(outcome(await opener.open('vp8', first)), 'seen и old вместе').toBe('replay-seen');
  });

  it('окно двигает только сошедшаяся метка', async () => {
    const { opener, sealer, receive } = await duo(KIND.camera);
    await opener.open('vp8', (await sealer.seal('vp8', vp8Key()))!);
    const forged = (await sealer.seal('vp8', vp8Delta()))!;
    const real = forged.slice();
    forged.set(unhex('000186a1'), forged.length - 5); // вершина + 100 000
    expect(outcome(await opener.open('vp8', forged))).toBe('auth');
    expect(receive.live(1)[0]!.window.top).toBe(0);
    expect(outcome(await opener.open('vp8', real))).toBe('cfe1');
  });

  it('два приёмника одного отправителя: единицу принимает ровно один, даже если открывают сразу оба', async () => {
    const { opener, sealer, receive } = await duo(KIND.camera);
    const second = new FrameOpener(receive, KIND.camera);
    const first = (await sealer.seal('vp8', vp8Key()))!;
    expect(outcome(await opener.open('vp8', first))).toBe('cfe1');
    expect(outcome(await second.open('vp8', first))).not.toBe('cfe1');
    for (let i = 0; i < 50; i++) {
      const wire = (await sealer.seal('vp8', vp8Key()))!;
      const both = await Promise.all([opener.open('vp8', wire), second.open('vp8', wire)]);
      expect(both.map(outcome).toSorted()).toEqual(['cfe1', 'replay-seen']);
    }
  });

  it('ключ снят, заглушён, отключён или поставлен заново, пока единица расшифровывалась, — no-key', async () => {
    const frame = vp8Key();
    for (const [title, change, event] of [
      ['снят', (receive, _) => receive.remove(1), true],
      ['заглушён', (receive, _) => receive.silence(1, true), true],
      ['отключён', (receive, _) => receive.failed(receive.live(1)[0]!), true],
      [
        'поставлен заново',
        (receive, keys) => {
          receive.remove(1);
          receive.add(keys);
        },
        false,
      ],
    ] as [string, (receive: ReceiveKeys, keys: FrameKeys) => void, boolean][]) {
      const { sealer, receive, keys, opener, log } = await duo(KIND.camera, { failureLimit: 1 });
      const pending = opener.open('vp8', (await sealer.seal('vp8', frame))!);
      change(receive, keys);
      expect(await pending, title).toEqual({ ok: false, reason: 'no-key', kid: 1 });
      expect(opener.counters, title).toMatchObject({ ok: 0, 'no-key': 1 });
      expect(receive.highest(KIND.camera), title).toBeNull();
      // Как если бы единица пришла мигом позже: работающего ключа с её номером нет — об этом сказано.
      expect(log.includes('no-key 1'), title).toBe(event);
    }
  });

  it('снятие и установка ключа между двумя приёмниками не дают принять единицу дважды', async () => {
    const { sealer, receive, keys, opener } = await duo(KIND.camera);
    const second = new FrameOpener(receive, KIND.camera);
    const wire = (await sealer.seal('vp8', vp8Key()))!;
    // Расшифровка второго приёмника ждёт, пока первый не отдаст единицу, а ключ не поставят заново.
    const decrypt = crypto.subtle.decrypt.bind(crypto.subtle);
    let release = quiet;
    const gate = new Promise<void>((done) => (release = done));
    vi.spyOn(crypto.subtle, 'decrypt').mockImplementationOnce(async (...args) => {
      await gate;
      return decrypt(...args);
    });
    const pending = second.open('vp8', wire);
    expect(outcome(await opener.open('vp8', wire))).toBe('cfe1');
    receive.remove(1);
    receive.add(keys, { floor: receive.highest(KIND.camera)!.counter });
    release();
    expect(await pending).toEqual({ ok: false, reason: 'no-key', kid: 1 });
    expect(outcome(await opener.open('vp8', wire))).toBe('replay-old');
  });

  it('метка сошлась — событие «первый кадр», даже если кадр отброшен по порядку', async () => {
    const { sealer, receive, log } = await duo(KIND.camera);
    const opener = new FrameOpener(receive, KIND.camera);
    await opener.open('vp8', VP8_BLACK);
    expect(outcome(await opener.open('vp8', (await sealer.seal('vp8', vp8Delta()))!))).toBe('await-key');
    expect(log).toEqual(['first 1']);
  });
});

describe('общий счётчик', () => {
  it('два шифратора с одним ключом под нагрузкой: счётчики различны и без пропусков', async () => {
    const { key, sealer } = await duo(KIND.camera);
    const audio = new FrameSealer(key, KIND.microphone);
    const wires = await Promise.all(
      Array.from({ length: 2000 }, (_, i) =>
        i % 3 ? sealer.seal('vp8', vp8Delta(9)) : audio.seal('opus', random.bytes(9)),
      ),
    );
    const counters = wires.map((wire) => trailerOf(wire!)[1]);
    expect(counters.toSorted((a, b) => a - b)).toEqual(Array.from({ length: 2000 }, (_, i) => i));
  });
});

describe('ожидание ключевого кадра после заглушки', () => {
  it('VP8: дельта — await-key и в окне не отмечена, ключевой снимает ожидание', async () => {
    const { opener, sealer, receive } = await duo(KIND.camera);
    await opener.open('vp8', (await sealer.seal('vp8', vp8Key()))!);
    expect(outcome(await opener.open('vp8', VP8_BLACK))).toBe('sfu');
    const delta = (await sealer.seal('vp8', vp8Delta()))!;
    expect(await opener.open('vp8', delta)).toEqual({ ok: false, reason: 'await-key', kid: 1 });
    expect(receive.live(1)[0]!.window.check(1)).toBe('fresh');
    expect(outcome(await opener.open('vp8', (await sealer.seal('vp8', vp8Key()))!))).toBe('cfe1');
    expect(outcome(await opener.open('vp8', (await sealer.seal('vp8', vp8Delta()))!))).toBe('cfe1');
    expect(opener.counters).toMatchObject({ ok: 3, sfu: 1, 'await-key': 1 });
  });

  it('H.264: то же; ключевой, не прошедший проверку, ожидания не снимает', async () => {
    const { opener, sealer, keys } = await duo(KIND.camera);
    const { frames } = sample('h264-main-320x180');
    const open = async (frame: Uint8Array | null) => outcome(await opener.open('h264', frame!));
    expect(await open(H264_BLACK)).toBe('sfu');
    expect(await open(await sealer.seal('h264', frames[1]!.data))).toBe('await-key');
    expect(await open(await forge(keys, 700, 'h264', frames[10]!.data, unhex('00')))).toBe('malformed');
    expect(await open(await sealer.seal('h264', frames[11]!.data))).toBe('await-key');
    expect(await open(await sealer.seal('h264', frames[20]!.data))).toBe('cfe1');
    expect(await open(await sealer.seal('h264', frames[21]!.data))).toBe('cfe1');
  });

  it('звук после своей заглушки ничего не ждёт', async () => {
    const { opener, sealer } = await duo(KIND.microphone);
    await opener.open('opus', concat([unhex('f8fffe'), new Uint8Array(77)]));
    expect(opener.counters.sfu).toBe(1);
    expect(outcome(await opener.open('opus', (await sealer.seal('opus', random.bytes(40)))!))).toBe('cfe1');
  });
});

describe('единица потеряна до расшифровщика', () => {
  it('видео: дельты ждут ключевой кадр, как после заглушки', async () => {
    const { sealer, opener } = await duo(KIND.camera);
    const open = async (frame: Uint8Array) =>
      outcome(await opener.open('vp8', (await sealer.seal('vp8', frame))!));
    expect([await open(vp8Key()), await open(vp8Delta())]).toEqual(['cfe1', 'cfe1']);
    opener.missed();
    expect([await open(vp8Delta()), await open(vp8Delta())]).toEqual(['await-key', 'await-key']);
    expect([await open(vp8Key()), await open(vp8Delta())]).toEqual(['cfe1', 'cfe1']);
    expect(opener.counters).toMatchObject({ ok: 4, 'await-key': 2, sfu: 0 });
  });

  it('звук: ничего не меняется', async () => {
    const { sealer, opener } = await duo(KIND.microphone);
    opener.missed();
    expect(outcome(await opener.open('opus', (await sealer.seal('opus', random.bytes(40)))!))).toBe('cfe1');
  });
});

describe('наборы параметров H.264 и H.265', () => {
  const SETS = { h264: [7, 8], h265: [32, 33, 34] };
  const typeOf = (codec: NalCodec, nal: Uint8Array) =>
    codec === 'h264' ? nal[0]! & 31 : (nal[0]! >> 1) & 63;
  const setsOf = (codec: NalCodec, frame: Uint8Array) =>
    nalsOf(frame).filter((nal) => SETS[codec].includes(typeOf(codec, nal)));
  const isVcl = (codec: NalCodec, nal: Uint8Array) =>
    codec === 'h264' ? [1, 5].includes(typeOf(codec, nal)) : typeOf(codec, nal) < 32;
  /** Провод: всё до слайса — отдельно, слайс со стартовым кодом — отдельно. */
  const splitWire = (codec: NalCodec, wire: Uint8Array) => {
    const nals = nalsOf(wire);
    const at = nals.findIndex((nal) => isVcl(codec, nal));
    return { before: nals.slice(0, at), slice: annexB(...nals.slice(at)) };
  };
  /** Что декодер обязан получить: наборы, затем слайсы кадра, как они были. */
  const expected = (codec: NalCodec, sets: readonly Uint8Array[], frame: Uint8Array) => {
    const nals = nalsOf(frame);
    return hex(annexB(...sets, ...nals.slice(nals.findIndex((nal) => isVcl(codec, nal)))));
  };

  for (const { name, codec, frames } of samples)
    it(`${name}: поток целиком — выход каждого кадра есть наборы из psets и слайсы, SEI и разделителя нет`, async () => {
      const { sealer, opener } = await duo(KIND.camera, { order: 'enforce' });
      let memory: Uint8Array[] = [];
      for (const [i, { data, key }] of frames.entries()) {
        const own = setsOf(codec, data);
        if (own.length > 0) memory = own;
        const meta = { rtpTimestamp: i * 3000, stream: 11 };
        const opened = await opener.open(codec, (await sealer.seal(codec, data, meta))!, meta);
        expect(dataOf(opened), `кадр ${i}`).toBe(expected(codec, key ? memory : own, data));
      }
      expect(sealer.counters).toMatchObject({ sealed: 30, malformed: 0 });
      expect(opener.counters).toMatchObject({ ok: 30, order: 0 });
    });

  for (const [name, alien] of [
    ['h264-main-320x180', 'h264-high-1280x720'],
    ['h264-high-642x362-id5', 'h264-main-320x180'],
    ['h265-main-320x180', 'h265-main-1280x720'],
  ] as const)
    it(`${name}: открытые наборы подменены, удалены или добавлены на проводе — выход побайтно тот же`, async () => {
      const { codec, frames } = sample(name);
      const foreign = setsOf(codec, sample(alien).frames[0]!.data);
      const { sealer, keys } = await duo(KIND.camera);
      const opened = async (wire: Uint8Array) => {
        const receive = new ReceiveKeys(silent);
        receive.add(keys);
        return dataOf(await new FrameOpener(receive, KIND.camera).open(codec, wire));
      };
      for (const i of [0, 1]) {
        const wire = (await sealer.seal(codec, frames[i]!.data))!;
        const { before, slice } = splitWire(codec, wire);
        const honest = await opened(wire);
        expect(honest).toBe(expected(codec, i === 0 ? before : [], frames[i]!.data));
        const sei = codec === 'h264' ? unhex('0605ffaabb80') : unhex('4e0105ffaabb80');
        const variants = [
          foreign,
          [],
          foreign.slice(0, 1),
          [...before, ...foreign],
          [...foreign, sei],
          [sei],
        ];
        for (const [k, sets] of variants.entries())
          expect(await opened(concat([annexB(...sets), slice])), `кадр ${i}, подмена ${k}`).toBe(honest);
      }
    });

  it('на проводе до слайса — ровно наборы psets, и когда они взяты из памяти; у дельты — ничего', async () => {
    const { frames } = sample('h264-sets-once');
    const { sealer } = await duo(KIND.camera);
    const [sps, pps] = setsOf('h264', frames[0]!.data);
    const wires: Bytes[] = [];
    for (const { data } of frames) wires.push((await sealer.seal('h264', data))!);
    expect(setsOf('h264', frames[10]!.data), 'в самом кадре наборов нет').toEqual([]);
    const start = hex(annexB(sps!, pps!));
    for (const i of [0, 10, 20]) {
      const slice = nalsOf(frames[i]!.data).find((nal) => typeOf('h264', nal) === 5)!;
      expect(hex(wires[i]!).startsWith(start + '00000001' + hex(slice.subarray(0, 2))), String(i)).toBe(true);
    }
    for (const i of [1, 9, 11, 29]) expect(hex(wires[i]!)).toMatch(/^0000000141/);
    // SEI с настройками кодировщика стоит в первом кадре — на провод он не идёт.
    expect(nalsOf(frames[0]!.data).some((nal) => typeOf('h264', nal) === 6)).toBe(true);
    for (const wire of wires) expect(nalsOf(wire).some((nal) => typeOf('h264', nal) === 6)).toBe(false);
  });

  it('слишком длинный разделитель на провод не идёт, кадр уходит без него', async () => {
    for (const [codec, long, sets, slice] of [
      ['h264', '0910', [h264Sps(0), h264Pps(0, 0)], '658884'],
      ['h265', '460150', [h265Vps(), h265Sps(), h265Pps(0)], '2601af'],
    ] as const) {
      const { sealer, opener } = await duo(KIND.camera);
      const [hidden, body] = [random.bytes(400), concat([unhex(slice), random.bytes(60)])];
      const wire = (await sealer.seal(codec, annexB(concat([unhex(long), hidden]), ...sets, body)))!;
      expect(nalsOf(wire).slice(0, -1).map(hex)).toEqual(sets.map(hex));
      expect(hex(wire)).not.toContain(hex(hidden).slice(0, 32));
      expect(dataOf(await opener.open(codec, wire))).toBe(hex(annexB(...sets, body)));
    }
  });

  it('разделитель на проводе первый, перед наборами', async () => {
    const { frames } = sample('h264-aud');
    const { sealer } = await duo(KIND.camera);
    const types = async (i: number) =>
      nalsOf((await sealer.seal('h264', frames[i]!.data))!).map((nal) => typeOf('h264', nal));
    expect(await types(0)).toEqual([9, 7, 8, 5]);
    expect(await types(1)).toEqual([9, 1]);
  });

  it('psets, которых честный отправитель не выпустит, — malformed; повтор честного кадра после них проходит', async () => {
    const { keys, opener } = await duo(KIND.camera);
    const h264 = annexB(h264Sps(0), h264Pps(0, 0), concat([unhex('658884'), random.bytes(60)]));
    const h265 = annexB(concat([unhex('2601af'), random.bytes(60)]));
    const delta = annexB(concat([unhex('419a84'), random.bytes(60)]));
    const sei = unhex('0100060605ffaabb80');
    const cases: [string, NalCodec, Uint8Array, Uint8Array][] = [
      ['ключевой H.264 с n = 0', 'h264', h264, unhex('00')],
      ['ключевой H.264 без SPS', 'h264', h264, encodePsets([h264Pps(0, 0)])!],
      ['ключевой H.264 без PPS', 'h264', h264, encodePsets([h264Sps(0)])!],
      ['ключевой H.265 без VPS', 'h265', h265, encodePsets([h265Sps(), h265Pps(0)])!],
      ['ключевой H.265 с n = 0', 'h265', h265, unhex('00')],
      ['SEI среди наборов', 'h264', delta, sei],
      ['оборванная psets', 'h264', delta, unhex('01ffff67')],
      ['17 наборов', 'h264', delta, unhex('11' + '000168'.repeat(17))],
    ];
    for (const [i, [title, codec, frame, psets]] of cases.entries())
      expect(await opener.open(codec, await forge(keys, i, codec, frame, psets)), title).toEqual({
        ok: false,
        reason: 'malformed',
        kid: 1,
      });
    expect(outcome(await opener.open('h264', await forge(keys, 0, 'h264', h264, encodePsets([h264Sps(0), h264Pps(0, 0)])!)))).toBe('cfe1'); // prettier-ignore
  });

  it('номеров наборов приёмник не сверяет: полные наборы приняты и с чужими номерами', async () => {
    const { keys, opener } = await duo(KIND.camera);
    const sets = encodePsets([h264Sps(4), h264Pps(9, 8)])!;
    const wire = await forge(keys, 0, 'h264', annexB('658884aabbcc'), sets);
    expect(outcome(await opener.open('h264', wire))).toBe('cfe1');
  });

  it('симулкаст: у каждого потока своя память наборов', async () => {
    const { sealer } = await duo(KIND.camera);
    const sets = (id: number) => [h264Sps(id, 'aa' + id.toString(16).padStart(2, '0')), h264Pps(0, id)];
    const slice = concat([unhex('658884'), random.bytes(40)]);
    const seal = async (stream: number | undefined, own: Uint8Array[]) => {
      const wire = await sealer.seal('h264', annexB(...own, slice), { stream });
      return wire && splitWire('h264', wire).before.map(hex);
    };
    await seal(1, sets(1));
    await seal(2, sets(2));
    expect(await seal(1, [])).toEqual(sets(1).map(hex));
    expect(await seal(2, [])).toEqual(sets(2).map(hex));
    expect(await seal(3, []), 'поток с пустой памятью').toBeNull();
    expect(await seal(undefined, []), 'и без источника').toBeNull();
    await seal(undefined, sets(3));
    expect(await seal(undefined, [])).toEqual(sets(3).map(hex));
  });
});

describe('стартовых кодов больше предела', () => {
  for (const [codec, key, sei] of [
    ['h264', annexB(h264Sps(0), h264Pps(0, 0), '658884aabbcc'), '06'],
    ['h265', annexB(h265Vps(), h265Sps(), h265Pps(0), '2601afaabbcc'), '4e'],
  ] as const)
    it(`${codec}: malformed у обеих сторон, на приёме — прежде всякого ключа; память наборов цела`, async () => {
      const { sealer } = await duo(KIND.camera);
      const wire = (await sealer.seal(codec, key))!;
      const codes = nalsOf(key).length;
      const flood = (count: number, last: Uint8Array) => concat([filled(unhex('000001'), 3 * count), last]);
      expect(await sealer.seal(codec, flood(4096 - codes, key))).not.toBeNull();
      expect(sealer.keyFrameWanted()).toBe(false);
      expect(await sealer.seal(codec, flood(4097 - codes, key))).toBeNull();
      expect(sealer.counters).toMatchObject({ sealed: 2, malformed: 1, 'key-unsendable': 0 });
      expect(sealer.keyFrameWanted(), 'слайс за пределом: что кадр ключевой, уже не видно').toBe(false);
      expect(await sealer.seal(codec, concat([key, flood(4097 - codes, unhex(''))]))).toBeNull();
      expect(sealer.counters).toMatchObject({ sealed: 2, malformed: 2, 'key-unsendable': 1 });
      expect(sealer.keyFrameWanted(), 'ключевой не ушёл — нужен новый').toBe(true);

      const asked: number[] = [];
      const receive = new ReceiveKeys({ ...silent, noKey: (kid) => asked.push(kid) });
      const opener = new FrameOpener(receive, KIND.camera);
      expect(outcome(await opener.open(codec, flood(4097 - codes, wire)))).toBe('malformed');
      expect(asked, 'о ключе не спрашивали').toEqual([]);
      expect(outcome(await opener.open(codec, flood(4096 - codes, wire)))).toBe('no-key');
      expect(asked).toEqual([1]);

      for (const unit of ['000001', '000001' + sei])
        for (const act of ['seal', 'open'] as const) {
          const spent: unknown[] = [];
          for (const length of [2 ** 16, 2 ** 20]) {
            const { frame, work } = watched(filled(unhex(unit), length));
            if (act === 'seal') expect(await sealer.seal(codec, frame)).toBeNull();
            else expect(outcome(await opener.open(codec, frame))).toBe('malformed');
            spent.push(work);
          }
          expect(spent[1], `${act}: ${unit}`).toEqual(spent[0]);
        }
      expect(asked).toEqual([1]);
    });

  it('кадр сверх предела память наборов не меняет, как и любой неразобранный Annex B', async () => {
    const { sealer, opener } = await duo(KIND.camera);
    const bare = annexB('658884aabbcc');
    const sets = [h264Sps(0), h264Pps(0, 0)];
    await sealer.seal('h264', annexB(...sets));
    expect(await sealer.seal('h264', concat([annexB(h264Sps(7), h264Pps(0, 7)), filled(unhex('000001'), 3 * 4096), bare]))).toBeNull(); // prettier-ignore
    const wire = (await sealer.seal('h264', bare))!;
    expect(dataOf(await opener.open('h264', wire))).toBe(hex(concat([annexB(...sets), bare])));
  });
});

describe('кадр из одних наборов параметров', () => {
  const FRAMES = {
    h264: { sets: [h264Sps(3), h264Pps(0, 3)], slice: '658884', delta: '419a84' },
    h265: { sets: [h265Vps(), h265Sps(), h265Pps(0)], slice: '2601af', delta: '0201d0' },
  };

  for (const codec of ['h264', 'h265'] as const)
    it(`${codec}: наружу не идёт, но память наборов заменяет — у своего потока`, async () => {
      const { sets, slice, delta } = FRAMES[codec];
      const { sealer, opener } = await duo(KIND.camera);
      const [key, picture] = [slice, delta].map((head) => annexB(concat([unhex(head!), random.bytes(40)])));
      expect(await sealer.seal(codec, annexB(...sets), { stream: 1 })).toBeNull();
      expect(sealer.counters).toMatchObject({ malformed: 1, 'key-unsendable': 0, sealed: 0 });
      expect(sealer.keyFrameWanted()).toBe(false);
      expect(await sealer.seal(codec, key!, { stream: 2 }), 'чужой поток').toBeNull();
      const wire = (await sealer.seal(codec, key!, { stream: 1 }))!;
      expect(dataOf(await opener.open(codec, wire))).toBe(hex(concat([annexB(...sets), key!])));
      // Дельта наборов из памяти не несёт.
      const next = (await sealer.seal(codec, picture!, { stream: 1 }))!;
      expect(dataOf(await opener.open(codec, next))).toBe(hex(picture!));
    });

  it('заменяет, а не дополняет: один PPS отдельным кадром — и ключевому не хватает SPS', async () => {
    const { sealer } = await duo(KIND.camera);
    const key = annexB(concat([unhex('658884'), random.bytes(40)]));
    await sealer.seal('h264', annexB(h264Sps(0), h264Pps(0, 0)));
    expect(await sealer.seal('h264', key)).not.toBeNull();
    await sealer.seal('h264', annexB(h264Pps(0, 0)));
    expect(await sealer.seal('h264', key)).toBeNull();
  });

  it('и кадр со слайсом, который не прочесть, память заменяет: она — наборы последнего кадра, где они были', async () => {
    const { sealer, opener } = await duo(KIND.camera);
    const key = annexB(concat([unhex('658884'), random.bytes(40)]));
    await sealer.seal('h264', annexB(h264Sps(0), h264Pps(0, 0)));
    const sets = [h264Sps(7), h264Pps(0, 7)];
    expect(await sealer.seal('h264', annexB(...sets, '6500')), 'поля слайса оборваны').toBeNull();
    const wire = (await sealer.seal('h264', key))!;
    expect(dataOf(await opener.open('h264', wire))).toBe(hex(concat([annexB(...sets), key])));
  });

  it('без наборов памяти не трогает; неразобранный Annex B — тоже', async () => {
    const { sealer } = await duo(KIND.camera);
    const key = annexB(concat([unhex('658884'), random.bytes(40)]));
    await sealer.seal('h264', annexB(h264Sps(0), h264Pps(0, 0), concat([unhex('658884'), random.bytes(40)])));
    for (const frame of [
      annexB('0605ffaabb80'),
      annexB('0910'),
      concat([unhex('ff'), annexB(h264Pps(0, 0))]),
    ])
      expect(await sealer.seal('h264', frame)).toBeNull();
    expect(await sealer.seal('h264', key)).not.toBeNull();
  });
});

describe('ключевой кадр не ушёл', () => {
  const slice = (pps: string) => concat([unhex(pps), random.bytes(40)]);
  const setup = async () => {
    let clock = 0;
    const pair = await duo(KIND.camera, { now: () => clock });
    return { ...pair, at: (ms: number) => (clock = ms) };
  };

  it('пустая память, чужой номер PPS, один PPS в кадре — null, malformed, key-unsendable и одна просьба', async () => {
    const full = [h264Sps(0), h264Pps(0, 0)];
    // 658884 — номер PPS 0; 6588a0… — номер PPS 1 (ue «010»).
    for (const [title, frames] of [
      ['пустая память', [annexB(slice('658884'))]],
      ['слайс называет PPS не из памяти', [annexB(...full, slice('658884')), annexB(slice('658850'))]],
      ['один PPS', [annexB(...full, slice('658884')), annexB(h264Pps(0, 0), slice('658884'))]],
    ] as const) {
      const { sealer } = await setup();
      const wires = [];
      for (const frame of frames) wires.push(await sealer.seal('h264', frame));
      expect(wires.at(-1), title).toBeNull();
      expect(sealer.counters, title).toMatchObject({
        malformed: 1,
        'key-unsendable': 1,
        sealed: frames.length - 1,
      });
      expect([sealer.keyFrameWanted(), sealer.keyFrameWanted()], title).toEqual([true, false]);
    }
  });

  it('просьба — не чаще раза в секунду', async () => {
    const { sealer, at } = await setup();
    const bad = annexB(slice('658884'));
    await sealer.seal('h264', bad);
    expect(sealer.keyFrameWanted()).toBe(true);
    at(300);
    await sealer.seal('h264', bad);
    expect(sealer.keyFrameWanted()).toBe(false);
    at(999);
    expect(sealer.keyFrameWanted()).toBe(false);
    at(1000);
    await sealer.seal('h264', bad);
    expect([sealer.keyFrameWanted(), sealer.keyFrameWanted()]).toEqual([true, false]);
  });

  it('ключевой, который не разобрала раскладка, — тоже повод; неразобранная дельта — нет', async () => {
    for (const [codec, frame, wanted] of [
      ['h264', annexB(h264Sps(0), h264Pps(0, 0), '6500'), true],
      ['h264', annexB('4100'), false],
      ['h265', annexB('2601'), true],
      ['vp8', unhex('100200'), true],
      ['av1', unhex('32ff01'), false],
      ['av1', concat([obu(1, random.bytes(1025)), obu(6, random.bytes(9))]), true],
      ['av1', concat([obu(1, random.bytes(9)), unhex('32ff01')]), true],
      ['av1', obu(1, random.bytes(9), { size: false }), true],
      ['h264', concat([unhex('ff'), annexB('658884aa')]), true],
    ] as const) {
      const { sealer } = await setup();
      expect(await sealer.seal(codec, frame)).toBeNull();
      expect(sealer.counters).toMatchObject({ malformed: 1, 'key-unsendable': wanted ? 1 : 0 });
      expect(sealer.keyFrameWanted(), `${codec} ${hex(frame)}`).toBe(wanted);
    }
  });

  it('ключевой не ушёл до включения ключа: просьба о нём не съедает просьбу после включения', async () => {
    let clock = 0;
    const key = new SendKey(quiet, { now: () => clock });
    const sealer = new FrameSealer(key, KIND.camera, { now: () => clock });
    expect(await sealer.seal('vp8', unhex('100200'))).toBeNull();
    expect(await sealer.seal('vp8', vp8Delta(), { arrived: -2000 })).toBeNull();
    expect(sealer.counters).toMatchObject({ malformed: 1, stale: 1 });
    expect(sealer.keyFrameWanted()).toBe(true);
    clock = 5000;
    expect(sealer.keyFrameWanted()).toBe(false);
    key.activate(await deriveFrameKeys(MATERIAL, 1));
    expect(sealer.keyFrameWanted()).toBe(true);
  });
});

/** Ключевой кадр и дельта каждого видеокодека. */
const PICTURES: Record<'vp8' | 'vp9' | 'h264' | 'h265' | 'av1', { key: () => Bytes; delta: () => Bytes }> = {
  vp8: { key: vp8Key, delta: vp8Delta },
  vp9: {
    key: () => concat([unhex('82'), random.bytes(30)]),
    delta: () => concat([unhex('86'), random.bytes(30)]),
  },
  h264: {
    key: () => annexB(h264Sps(0), h264Pps(0, 0), concat([unhex('658884'), random.bytes(30)])),
    delta: () => annexB(concat([unhex('419a84'), random.bytes(30)])),
  },
  h265: {
    key: () => annexB(h265Vps(), h265Sps(), h265Pps(0), concat([unhex('2601af'), random.bytes(30)])),
    delta: () => annexB(concat([unhex('0201d0'), random.bytes(30)])),
  },
  av1: {
    key: () => concat([obu(1, unhex('0a0b0c')), obu(6, random.bytes(30))]),
    delta: () => obu(6, random.bytes(30)),
  },
};

describe('буфер вызывающего меняется, пока идёт вызов', () => {
  const CODECS = Object.keys(PICTURES) as (keyof typeof PICTURES)[];

  it('приёмник: открытые байты кадра — те, что вошли в проверенные данные', async () => {
    for (const codec of CODECS)
      for (const type of ['key', 'delta'] as const) {
        const { sealer, opener } = await duo(KIND.camera);
        const frame = PICTURES[codec][type]();
        const wire = (await sealer.seal(codec, frame))!;
        const pending = opener.open(codec, wire);
        wire.fill(0xff);
        const opened = await pending;
        // Наборы H.26x декодер получает из закрытой части, поэтому сверяется весь кадр.
        expect(dataOf(opened), `${codec}, ${type}`).toBe(hex(frame));
      }
  });

  it('отправитель: на провод идут открытые байты своего кадра, а не того, что легло в буфер потом', async () => {
    for (const codec of CODECS)
      for (const type of ['key', 'delta'] as const) {
        const { sealer, opener } = await duo(KIND.camera);
        const frame = PICTURES[codec][type]();
        const buffer = frame.slice();
        const pending = sealer.seal(codec, buffer);
        await Promise.resolve();
        await Promise.resolve();
        buffer.fill(0xff);
        const wire = (await pending)!;
        expect(dataOf(await opener.open(codec, wire)), `${codec}, ${type}`).toBe(hex(frame));
      }
  });
});

describe('порядок кадров дорожки', () => {
  /** Отправитель и приёмник видео; `sealAt` шифрует подряд, `open` отдаёт приёмнику с любой меткой времени. */
  const video = async (codec: keyof typeof PICTURES, order: 'count' | 'enforce', generation = 1) => {
    const pair = await duo(KIND.camera, { order, generation });
    const make = async (type: 'key' | 'delta') => (await pair.sealer.seal(codec, PICTURES[codec][type]()))!;
    const open = async (wire: Uint8Array, rtpTimestamp?: number) =>
      outcome(await pair.opener.open(codec, wire, { rtpTimestamp }));
    return { ...pair, make, open };
  };
  const audio = async (order: 'count' | 'enforce', count = 6) => {
    const pair = await duo(KIND.microphone, { order });
    const wires: Bytes[] = [];
    for (let i = 0; i < count; i++) wires.push((await pair.sealer.seal('opus', random.bytes(30)))!);
    const open = async (i: number, rtpTimestamp?: number) =>
      outcome(await pair.opener.open('opus', wires[i]!, { rtpTimestamp }));
    return { ...pair, open };
  };

  it('правило 1: переставленные метки — count считает и отдаёт, enforce отбрасывает и не отмечает', async () => {
    const soft = await audio('count');
    expect([await soft.open(0, 960), await soft.open(2, 1920), await soft.open(1, 2880)]).toEqual(['cfe1', 'cfe1', 'cfe1']); // prettier-ignore
    expect(soft.opener.counters).toMatchObject({ ok: 3, order: 1 });

    const strict = await audio('enforce');
    expect([await strict.open(0, 960), await strict.open(2, 1920), await strict.open(1, 2880)]).toEqual(['cfe1', 'cfe1', 'order']); // prettier-ignore
    expect(strict.opener.counters).toMatchObject({ ok: 2, order: 1, 'order-floor': 0 });
    expect(strict.receive.live(1)[0]!.window.check(1)).toBe('fresh');
    expect(await strict.open(1, 1440), 'с честной меткой та же единица принята').toBe('cfe1');
  });

  it('правило 1: опоздавший звук и перенос метки согласованы; без метки сверки нет', async () => {
    const { open, opener } = await audio('enforce');
    expect(await open(1, 0xffffff00)).toBe('cfe1');
    expect(await open(2, 0x000002c0)).toBe('cfe1');
    expect(await open(0, 0xfffffb40), 'меньший счётчик и меньшая метка').toBe('cfe1');
    expect(await open(4)).toBe('cfe1');
    expect(await open(3)).toBe('cfe1');
    expect(opener.counters).toMatchObject({ ok: 5, order: 0, 'no-timestamp': 2 });
  });

  it('порядок по умолчанию — count', async () => {
    const { receive, sealer } = await duo(KIND.microphone);
    const opener = new FrameOpener(receive, KIND.microphone);
    const [a, b] = [await sealer.seal('opus', random.bytes(9)), await sealer.seal('opus', random.bytes(9))];
    await opener.open('opus', a!, { rtpTimestamp: 5000 });
    expect(outcome(await opener.open('opus', b!, { rtpTimestamp: 4000 }))).toBe('cfe1');
    expect(opener.counters.order).toBe(1);
  });

  it('через смену поколения: прежнее поколение с меткой позже нового — order, раньше — согласовано', async () => {
    for (const [stamp, expected] of [
      [3000, 'order'],
      [1500, 'cfe1'],
    ] as const) {
      // prettier-ignore
      const { key, receive, sealer, opener } = await duo(KIND.microphone, { generation: 2, order: 'enforce' });
      const [a, b] = [await sealer.seal('opus', random.bytes(9)), await sealer.seal('opus', random.bytes(9))];
      const next = await deriveFrameKeys(other, 3);
      key.activate(next);
      receive.add(next);
      const c = await sealer.seal('opus', random.bytes(9));
      expect(outcome(await opener.open('opus', a!, { rtpTimestamp: 1000 }))).toBe('cfe1');
      expect(outcome(await opener.open('opus', c!, { rtpTimestamp: 2000 }))).toBe('cfe1');
      expect(outcome(await opener.open('opus', b!, { rtpTimestamp: stamp }))).toBe(expected);
    }
  });

  for (const codec of Object.keys(PICTURES) as (keyof typeof PICTURES)[]) {
    it(`правило 2, ${codec}: ключевая и дельта с парой меньше последней ключевой — order`, async () => {
      const { make, open, opener } = await video(codec, 'enforce');
      const [oldKey, oldDelta, key, delta] = [await make('key'), await make('delta'), await make('key'), await make('delta')]; // prettier-ignore
      expect(await open(key, 3000)).toBe('cfe1');
      expect(await open(oldDelta, 3000), 'дельта до ключевой, метка не раньше её').toBe('order');
      expect(await open(delta, 6000)).toBe('cfe1');
      expect(await open(oldKey, 9000), 'ключевая назад').toBe('order');
      expect(opener.counters).toMatchObject({ order: 2, late: 0, ok: 2 });
    });

    it(`${codec}: опоздавшая ключевая — late в обоих режимах, и ждать ключевой после неё не нужно`, async () => {
      for (const order of ['count', 'enforce'] as const) {
        const { make, open, opener, receive } = await video(codec, order);
        const [late, key, delta] = [await make('key'), await make('key'), await make('delta')];
        expect(await open(key, 3000)).toBe('cfe1');
        expect(await open(late, 1000)).toBe('late');
        expect(opener.counters).toMatchObject({ late: 1, order: 0 });
        expect(receive.live(1)[0]!.window.check(0)).toBe('fresh');
        expect(await open(delta, 6000)).toBe('cfe1');
      }
    });

    it(`правило 2, ${codec}: после отброшенной ключевой дельты ждут следующую; в count она отдана, и ждать нечего`, async () => {
      for (const [order, outcomes] of [
        ['enforce', ['order', 'await-key', 'cfe1', 'cfe1']],
        ['count', ['cfe1', 'cfe1', 'cfe1', 'cfe1']],
      ] as const) {
        const { make, open, opener } = await video(codec, order);
        const [back, first] = [await make('key'), await make('key')];
        const [delta, key, last] = [await make('delta'), await make('key'), await make('delta')];
        expect(await open(first, 3000)).toBe('cfe1');
        expect(
          [await open(back, 3000), await open(delta, 6000), await open(key, 9000), await open(last, 12_000)],
          order,
        ).toEqual(outcomes);
        expect(opener.counters.order).toBe(1);
      }
    });

    it(`правило 2, ${codec}: ключевой нового слоя после более поздних дельт старого принят, и память начата заново`, async () => {
      const { make, open, key, receive, opener } = await video(codec, 'enforce', 2);
      const first = await make('key');
      const layer = await make('key'); // ключевой нового слоя — прежнего поколения
      const layerDelta = await make('delta');
      const tail = await make('delta');
      const next = await deriveFrameKeys(other, 3);
      key.activate(next);
      receive.add(next);
      const newer = await make('delta');
      expect(await open(first, 1000)).toBe('cfe1');
      expect([await open(tail, 4000), await open(newer, 7000)]).toEqual(['cfe1', 'cfe1']);
      expect(await open(layer, 10_000), 'пара меньше отданных дельт, метка больше').toBe('cfe1');
      expect(await open(layerDelta, 13_000)).toBe('cfe1');
      expect(opener.counters).toMatchObject({ ok: 5, order: 0, late: 0 });
    });
  }

  it('опоздавшая дельта — late в обоих режимах: не нарушение и в окне не отмечена', async () => {
    for (const order of ['count', 'enforce'] as const) {
      const { make, open, opener, receive } = await video('vp8', order);
      const [first, late, key, tail] = [await make('key'), await make('delta'), await make('key'), await make('delta')]; // prettier-ignore
      await open(first, 1000);
      await open(key, 7000);
      expect(await open(late, 4000)).toBe('late');
      expect(await open(tail, 6999), 'и с большей парой').toBe('late');
      expect(opener.counters).toMatchObject({ late: 2, order: 0, ok: 2 });
      expect(receive.live(1)[0]!.window.check(1)).toBe('fresh');
    }
  });

  it('негодная psets под верной меткой — malformed и тогда, когда видео ждёт ключевой кадр', async () => {
    const { keys, opener } = await duo(KIND.camera);
    const bad = unhex('01000106'); // один набор, и тот — SEI
    const delta = annexB('419a84aabb');
    await opener.open('h264', H264_BLACK);
    expect(outcome(await opener.open('h264', await forge(keys, 0, 'h264', delta, unhex('00'))))).toBe(
      'await-key',
    );
    expect(outcome(await opener.open('h264', await forge(keys, 1, 'h264', delta, bad)))).toBe('malformed');
    expect(opener.counters).toMatchObject({ 'await-key': 1, malformed: 1 });
  });

  it('count: ключевая с нарушением, чей ключ за это время заглушили, ждать ключевой не заставляет', async () => {
    const { keys, receive, opener } = await duo(KIND.camera, { order: 'count' });
    const open = async (counter: number, frame: Uint8Array, rtpTimestamp: number, meanwhile = quiet) => {
      const layout = layouts.vp8.plain(frame, TAIL)!;
      const unit = await seal(keys, counter, KIND.camera, CODEC.vp8, layout.aad, layout.body);
      const pending = opener.open('vp8', layout.join(unit), { rtpTimestamp });
      meanwhile();
      return outcome(await pending);
    };
    expect(await open(1, vp8Key(), 3000)).toBe('cfe1');
    expect(await open(0, vp8Key(), 6000, () => receive.silence(1, true))).toBe('no-key');
    expect(opener.counters.order, 'нарушение посчитано').toBe(1);
    receive.silence(1, false);
    expect(await open(2, vp8Delta(), 9000)).toBe('cfe1');
  });

  it('ключ найден: ожидание ключевого, правило 3, опоздавшая, правила 1 и 2 — и только потом ключ и окно', async () => {
    const keys = await deriveFrameKeys(MATERIAL, 1);
    const receive = new ReceiveKeys(silent, {
      orderFloor: [{ kind: KIND.camera, generation: 1, counter: 10 }],
    });
    receive.add(keys);
    const opener = new FrameOpener(receive, KIND.camera, { order: 'enforce' });
    const open = async (counter: number, frame: Uint8Array, rtpTimestamp: number, meanwhile = quiet) => {
      const layout = layouts.vp8.plain(frame, TAIL)!;
      const unit = await seal(keys, counter, KIND.camera, CODEC.vp8, layout.aad, layout.body);
      const pending = opener.open('vp8', layout.join(unit), { rtpTimestamp });
      meanwhile();
      return outcome(await pending);
    };
    await opener.open('vp8', VP8_BLACK);
    expect(await open(5, vp8Delta(), 0), 'ниже границы, но прежде — ожидание').toBe('await-key');
    expect(await open(5, vp8Key(), 0)).toBe('order');
    expect(opener.counters['order-floor']).toBe(1);
    expect(await open(20, vp8Key(), 6000)).toBe('cfe1');
    expect(await open(9, vp8Delta(), 1000), 'и опоздавшая, но прежде — граница').toBe('order');
    expect(opener.counters).toMatchObject({ 'order-floor': 2, order: 0, late: 0 });
    expect(await open(15, vp8Delta(), 1000), 'и пара меньше ключевой, но прежде — опоздавшая').toBe('late');
    const removed = () => receive.remove(1);
    expect(await open(15, vp8Delta(), 6000, removed), 'и ключ снят, но прежде — порядок').toBe('order');
    expect(opener.counters).toMatchObject({ order: 1, late: 1, 'no-key': 0 });
  });

  it('правило 3: новая привязка не идёт назад в обоих режимах; граница чужого вида не мешает', async () => {
    const { key, receive, sealer, opener } = await duo(KIND.microphone, { generation: 1 });
    const seal = async () => (await sealer.seal('opus', random.bytes(20)))!;
    const old = await seal();
    const next = await deriveFrameKeys(other, 2);
    receive.add(next);
    key.activate(next);
    const wires: Bytes[] = [];
    for (let i = 0; i < 12; i++) wires.push(await seal());
    for (let i = 0; i <= 10; i++)
      if (i !== 5)
        expect(outcome(await opener.open('opus', wires[i]!, { rtpTimestamp: i * 960 }))).toBe('cfe1');

    const screen = new FrameOpener(receive, KIND.screenAudio, { order: 'enforce' });
    expect(outcome(await screen.open('opus', wires[5]!)), 'вид — в проверяемых данных').toBe('auth');
    const screenSealer = new FrameSealer(key, KIND.screenAudio);
    const own = (await screenSealer.seal('opus', random.bytes(9)))!;

    for (const order of ['count', 'enforce'] as const) {
      const second = new FrameOpener(receive, KIND.microphone, { order });
      expect(await second.open('opus', wires[5]!)).toEqual({ ok: false, reason: 'order', kid: 2 });
      expect(outcome(await second.open('opus', old)), 'прежнее поколение').toBe('order');
      expect(second.counters).toMatchObject({ 'order-floor': 2, order: 0, ok: 0 });
    }
    const [current, previous] = [receive.live(2)[0]!, receive.live(1)[0]!];
    expect([current.window.check(5), previous.window.check(0)]).toEqual(['fresh', 'fresh']);
    expect(outcome(await new FrameOpener(receive, KIND.microphone).open('opus', wires[11]!))).toBe('cfe1');
    expect(outcome(await screen.open('opus', own)), 'у звука показа границы нет').toBe('cfe1');
  });
});

describe('нижняя граница порядка после перезапуска воркера', () => {
  it('единица прежнего поколения, не отданная до перезапуска, после него не проходит', async () => {
    const { key, receive, sealer, opener, keys } = await duo(KIND.camera, { generation: 1 });
    const held = (await sealer.seal('vp8', vp8Key()))!;
    const next = await deriveFrameKeys(other, 2);
    key.activate(next);
    receive.add(next);
    expect(outcome(await opener.open('vp8', (await sealer.seal('vp8', vp8Key()))!))).toBe('cfe1');

    const restarted = new ReceiveKeys(silent, { orderFloor: receive.orderFloor() });
    for (const { generation, top } of receive.tops())
      restarted.add(generation === 1 ? keys : next, { floor: top });
    const after = new FrameOpener(restarted, KIND.camera);
    expect(await after.open('vp8', held)).toEqual({ ok: false, reason: 'order', kid: 1 });
    expect(after.counters['order-floor']).toBe(1);
    expect(outcome(await after.open('vp8', (await sealer.seal('vp8', vp8Key()))!))).toBe('cfe1');
  });
});

describe('свойства на случайных кадрах', () => {
  interface Made {
    codec: Codec;
    kind: Kind;
    frame: Bytes;
    /** Куски входа, которые обязаны быть закрыты, и то, что формат оставляет открытым. */
    closed: Uint8Array[];
    open: Uint8Array;
  }
  /** Кадр каждого кодека; содержимое — случайное, вырожденное (много нулей) или один повторяющийся байт. */
  const makers: ((seeded: Rng) => Made)[] = (() => {
    const body = (seeded: Rng) => {
      const size = 1 + seeded.int(200);
      const kind = seeded.int(4);
      if (kind === 0) return new Uint8Array(size).fill(seeded.pick([0, 0, 3, 255]));
      return kind === 1 ? seeded.nasty(size) : seeded.bytes(size);
    };
    const video =
      (codec: Codec, open: string, prefix: Uint8Array[] = []) =>
      (seeded: Rng) => {
        const rest = body(seeded);
        const head = unhex(open);
        const frame =
          codec === 'h264' || codec === 'h265'
            ? annexB(...prefix, concat([head, rest]))
            : concat([head, rest]);
        return {
          codec,
          kind: seeded.pick([KIND.camera, KIND.screen]),
          frame,
          closed: [rest],
          open: concat([...prefix, head]),
        };
      };
    const sei = (codec: 'h264' | 'h265', sets: Uint8Array[], open: string) => (seeded: Rng) => {
      const hidden = concat([unhex(codec === 'h264' ? '0605' : '4e0105'), seeded.bytes(30), unhex('80')]);
      const rest = body(seeded);
      const head = unhex(open);
      const frame = annexB(...sets, hidden, concat([head, rest]), concat([head, rest]));
      return { codec, kind: KIND.camera, frame, closed: [hidden, rest], open: concat([...sets, head]) };
    };
    const s264 = [h264Sps(0), h264Pps(0, 0)];
    const s265 = [h265Vps(), h265Sps(), h265Pps(0)];
    return [
      (seeded) => {
        const rest = body(seeded);
        return {
          codec: 'opus',
          kind: seeded.pick([KIND.microphone, KIND.screenAudio]),
          frame: rest,
          closed: [rest],
          open: unhex(''),
        };
      },
      video('vp8', '1002009d012a80026801'),
      video('vp8', '31'),
      video('vp9', '82'),
      video('vp9', '86'),
      video('h264', '658884', s264),
      video('h264', '419a84'),
      sei('h264', s264, '658884'),
      video('h265', '2601af', s265),
      video('h265', '0201d0'),
      sei('h265', s265, '2601af'),
      (seeded) => {
        const [seq, meta, header, tiles, junk] = [
          seeded.bytes(12),
          body(seeded),
          body(seeded),
          body(seeded),
          body(seeded),
        ];
        const frame = concat([
          obu(2, unhex('')),
          obu(1, seq),
          obu(5, meta),
          obu(15, junk),
          obu(3, header),
          obu(4, tiles),
        ]);
        return {
          codec: 'av1',
          kind: KIND.camera,
          frame,
          closed: [meta, junk, header.subarray(1), tiles],
          open: concat([seq, header.subarray(0, 1)]),
        };
      },
    ];
  })();
  const text = (data: Uint8Array) => String.fromCharCode(...data);

  property('в выходе seal нет ни одного куска закрытой части длиной 16 байт', async (seeded) => {
    for (let round = 0; round < 25; round++)
      for (const make of makers) {
        const { codec, kind, frame, closed, open } = make(seeded);
        const { sealer } = await duo(kind);
        const wire = text((await sealer.seal(codec, frame))!);
        const allowed = text(open);
        for (const piece of closed.map(text))
          for (let i = 0; i + 16 <= piece.length; i++) {
            const window = piece.slice(i, i + 16);
            if (!allowed.includes(window))
              expect(wire.includes(window), `${codec} ${hex(frame)}`).toBe(false);
          }
      }
  });

  property(
    'порча любого байта единицы — отказ или тот же самый результат, и никогда другой кадр',
    async (seeded) => {
      for (const make of makers) {
        const { codec, kind, frame } = make(seeded);
        const { sealer, keys } = await duo(kind);
        const wire = (await sealer.seal(codec, frame))!;
        const open = async (bytes: Uint8Array) => {
          const receive = new ReceiveKeys(silent);
          receive.add(keys);
          return new FrameOpener(receive, kind).open(codec, bytes);
        };
        const honest = await open(wire);
        expect(honest.ok).toBe(true);
        const nal = codec === 'h264' || codec === 'h265';
        let same = 0;
        for (let i = 0; i < wire.length; i++) {
          const bad = wire.slice();
          bad[i]! ^= 1 + seeded.int(255);
          const opened = await open(bad);
          if (opened.ok) {
            expect(nal, `${codec}: принят испорченный байт ${i}: ${hex(wire)}`).toBe(true);
            expect(hex(opened.data), `${codec}, байт ${i}`).toBe(dataOf(honest));
            same++;
          }
        }
        // Принятая порча бывает только в открытых наборах: они декодеру не идут.
        const { before } = nal ? { before: nalsOf(wire).slice(0, -1) } : { before: [] };
        expect(same).toBeLessThanOrEqual(before.reduce((sum, one) => sum + one.length + 4, 0) + 4);
      }
    },
  );

  property(
    'порча байта пакета RED: каждый отданный блок — один из настоящих, основной на месте',
    async (seeded) => {
      const frames = [seeded.bytes(20), seeded.bytes(21), seeded.bytes(22)];
      const { sealer, keys } = await duo(KIND.microphone);
      let wire: Bytes | null = null;
      for (let i = 0; i < 3; i++)
        wire = await sealer.seal('red', redPacket(frames.slice(0, i + 1)), { rtpTimestamp: i * 960 });
      for (let i = 0; i < wire!.length; i++) {
        const bad = wire!.slice();
        bad[i]! ^= 1 + seeded.int(255);
        const receive = new ReceiveKeys(silent);
        receive.add(keys);
        const opened = await new FrameOpener(receive, KIND.microphone).open('red', bad, {
          rtpTimestamp: 1920,
        });
        if (!opened.ok) continue;
        const blocks = parseRed(opened.data)!.map((block) => hex(block.data));
        expect(blocks.at(-1)).toBe(hex(frames[2]!));
        for (const block of blocks) expect(frames.map(hex)).toContain(block);
        expect(new Set(blocks).size).toBe(blocks.length);
      }
    },
  );

  property(
    'пара «ключ, счётчик» не выдаётся дважды: дорожки, слои, RED, промахи памяти, смена поколения',
    async (seeded) => {
      const { key, sealer } = await duo(KIND.camera);
      const tracks = [
        { sealer, kind: KIND.camera },
        { sealer: new FrameSealer(key, KIND.screen), kind: KIND.screen },
        { sealer: new FrameSealer(key, KIND.microphone), kind: KIND.microphone },
        { sealer: new FrameSealer(key, KIND.screenAudio), kind: KIND.screenAudio },
      ];
      const units = new Map<string, string>();
      const plains = new Map<string, string>();
      const audioFrames = Array.from({ length: 400 }, () => seeded.bytes(10));
      let generation = 1;
      for (let i = 3; i < 300; i++) {
        if (seeded.int(60) === 0) {
          const next = generation + seeded.int(3);
          if (key.activate(await deriveFrameKeys(seeded.bytes(32), next))) generation = next;
          // Прежний материал под новым номером начал бы его счётчик заново.
          expect(key.activate(await deriveFrameKeys(MATERIAL, generation + 1))).toBe(false);
        }
        const { sealer: track, kind } = seeded.pick(tracks);
        const video = kind === KIND.camera || kind === KIND.screen;
        let sent: Uint8Array[];
        if (video) {
          const made = seeded.pick(makers.slice(1))(seeded);
          const wire = (await track.seal(made.codec, made.frame, { stream: seeded.int(3) }))!;
          sent = [layouts[made.codec as 'vp8'].sealed(wire, TAIL)!.body];
        } else {
          const packet = redPacket(audioFrames.slice(i - seeded.int(4), i + 1));
          sent = parseRed((await track.seal('red', packet, { rtpTimestamp: i * 960 }))!)!.map(
            ({ data }) => data,
          );
          // Один кадр звука не существует в двух единицах: у каждой дорожки каждому кадру отвечает одна.
          for (const [k, unit] of sent.entries()) {
            const name = `${kind} ${hex(parseRed(packet)!.at(k - sent.length)!.data)}`;
            if (sent.length === parseRed(packet)!.length) {
              expect(plains.get(name) ?? hex(unit)).toBe(hex(unit));
              plains.set(name, hex(unit));
            }
          }
        }
        for (const [k, unit] of sent.entries()) {
          const pair = trailerOf(unit).join(':') + ` ${generation}`;
          const redundant = k < sent.length - 1;
          if (redundant) expect([...units.values()]).toContain(hex(unit));
          else {
            expect(units.has(pair), pair).toBe(false);
            units.set(pair, hex(unit));
          }
        }
      }
    },
  );

  property(
    'принятое однажды не принимается снова: ни там же, ни другой дорожкой, видом, кодеком, поколением',
    async (seeded) => {
      for (const make of makers) {
        const { codec, kind, frame } = make(seeded);
        const { sealer, receive, opener } = await duo(kind, { generation: 300 });
        receive.add(await deriveFrameKeys(MATERIAL, 300 - 256)); // то же материалом, другое поколение, тот же номер
        const wire = (await sealer.seal(codec, frame))!;
        expect(outcome(await opener.open(codec, wire))).toBe('cfe1');
        expect(outcome(await opener.open(codec, wire))).toBe('replay-seen');
        for (const as of Object.values(KIND))
          for (const name of ['opus', 'red', 'vp8', 'vp9', 'h264', 'h265', 'av1'] as const) {
            const again = await new FrameOpener(receive, as).open(name, wire);
            expect(again.ok, `${codec} как ${name}, вид ${as}`).toBe(false);
          }
      }
    },
  );

  property('чужие вид, кодек и поколение не открывают и нетронутую единицу', async (seeded) => {
    for (const make of makers) {
      const { codec, kind, frame } = make(seeded);
      const { sealer, keys } = await duo(kind, { generation: 300 });
      const wire = (await sealer.seal(codec, frame))!;
      const fresh = (...install: Parameters<ReceiveKeys['add']>[0][]) => {
        const receive = new ReceiveKeys(silent);
        for (const one of install) receive.add(one);
        return receive;
      };
      for (const as of Object.values(KIND))
        for (const name of ['opus', 'red', 'vp8', 'vp9', 'h264', 'h265', 'av1'] as const) {
          if (as === kind && name === codec) continue;
          const opened = await new FrameOpener(fresh(keys), as).open(name, wire);
          expect(opened.ok, `${codec} как ${name}, вид ${as}`).toBe(false);
        }
      const lapped = await deriveFrameKeys(MATERIAL, 300 - 256);
      expect(outcome(await new FrameOpener(fresh(lapped), kind).open(codec, wire))).toBe('auth');
      expect(outcome(await new FrameOpener(fresh(keys), kind).open(codec, wire))).toBe('cfe1');
    }
  });

  property('открытый кадр без шифра не проходит ни у одного кодека', async (seeded) => {
    for (let round = 0; round < 20; round++)
      for (const make of makers) {
        const { codec, kind, frame } = make(seeded);
        const { opener } = await duo(kind);
        expect((await opener.open(codec, frame)).ok, `${codec} ${hex(frame)}`).toBe(false);
      }
  });
});
