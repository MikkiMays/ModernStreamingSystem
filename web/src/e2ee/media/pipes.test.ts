// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { concat, hex, unhex } from '../cfe1/bytes';
import { deriveFrameKeys, KIND, ReceiveKeys, SendKey, type Kind } from '../cfe1/core';
import { FrameOpener, FrameSealer } from '../cfe1/frame';
import { OPUS_SILENCE, VP8_BLACK } from '../cfe1/sfu-frames';
import { duo, redPacket } from '../cfe1/testing';
import { codecOf, QueueBudget, ReceivePipe, SendPipe, type Media, type Mode } from './pipes';
import {
  advance,
  bytesOf,
  fakeClock,
  filling,
  frame,
  h264Key,
  idle,
  vp9Delta,
  vp9Key,
  type TestFrame,
} from './testing';

const now = () => performance.now();
const other = unhex('ab'.repeat(32));
const OPUS = 'audio/opus';
const VP9 = 'video/VP9';

beforeEach(() => {
  fakeClock();
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

function sender(media: Media, key: SendKey) {
  const out: TestFrame[] = [];
  const asked: number[] = [];
  const pipe = new SendPipe<TestFrame>(media, key, {
    emit: (one) => out.push(one),
    requestKeyFrame: () => asked.push(now()),
    now,
  });
  return { pipe, out, asked };
}
function receiver(media: Media, options?: ConstructorParameters<typeof ReceivePipe>[2]) {
  const out: TestFrame[] = [];
  const log = { asked: 0, first: 0 };
  const pipe = new ReceivePipe<TestFrame>(
    media,
    { emit: (one) => out.push(one), needKeyFrame: () => log.asked++, firstEmit: () => log.first++, now },
    options,
  );
  return { pipe, out, log };
}
const emptyKeys = () => new ReceiveKeys({ firstOpen() {}, exhausted() {}, noKey() {} }, { now });
const user = (keys: ReceiveKeys, kind: Kind, mode: Mode = 'user', identity = 'a') => ({
  identity,
  kind,
  mode,
  keys,
});
const idsOf = (frames: readonly TestFrame[]) => frames.map((one) => one.id);
const camera = () => duo(KIND.camera, { now });

describe('кодек кадра', () => {
  it('берётся из mimeType; у звука без него — RED по номеру 63, иначе Opus; у видео без него кадр не разобран', () => {
    const data = filling(1);
    expect(codecOf(frame('video/H264', data), 'video')).toBe('h264');
    expect(codecOf(frame('audio/red', data), 'audio')).toBe('red');
    expect(codecOf(frame(undefined, data, { payloadType: 63 }), 'audio')).toBe('red');
    expect(codecOf(frame(undefined, data, { payloadType: 111 }), 'audio')).toBe('opus');
    expect(codecOf(frame(undefined, data), 'video')).toBeNull();
    expect(codecOf(frame('video/x-new', data), 'video')).toBeNull();
    // Кодек чужого рода — не разобран: иначе видео ушло бы под короткой меткой звука.
    expect(codecOf(frame('video/VP8', data), 'audio')).toBeNull();
  });
});

describe('отправитель', () => {
  it('до вида дорожки кадры стоят, после — уходят по порядку и зашифрованными', async () => {
    const { key, opener } = await camera();
    const { pipe, out } = sender('video', key);
    const plain = [vp9Key(1), vp9Delta(2), vp9Delta(3)];
    const sent = plain.map((data, i) => frame(VP9, data, { stamp: i }));
    const done = sent.map((one) => pipe.push(one));
    await idle();
    expect(out).toHaveLength(0);
    expect(pipe.stats.in).toBe(3);
    pipe.bind(KIND.camera);
    await Promise.all(done);
    expect(idsOf(out)).toEqual(idsOf(sent));
    for (const [i, one] of out.entries()) {
      const opened = await opener.open('vp9', bytesOf(one), { rtpTimestamp: i });
      expect(opened.ok && hex(opened.data)).toBe(hex(plain[i]!));
    }
    expect(pipe.stats).toMatchObject({
      sealed: 3,
      keyFrames: 1,
      stale: 0,
      bytesIn: 41 * 3,
      bytesOut: 62 * 3,
    });
    expect(pipe.stats.seal.count).toBe(3);
  });

  it('вида нет дольше срока кадра — кадр отброшен, и привязка его не вернёт', async () => {
    const { key } = await camera();
    const { pipe, out } = sender('video', key);
    const lost = pipe.push(frame(VP9, vp9Key()));
    await advance(2000);
    await lost;
    pipe.bind(KIND.camera);
    await pipe.push(frame(VP9, vp9Delta(9)));
    expect(out).toHaveLength(1);
    expect(pipe.stats).toMatchObject({ stale: 1, sealed: 1 });
  });

  it('ключа нет: звук ждёт полсекунды, видео секунду; старое пачкой не уходит', async () => {
    for (const [media, kind, mime, wait] of [
      ['audio', KIND.microphone, OPUS, 500],
      ['video', KIND.camera, VP9, 1000],
    ] as const) {
      const key = new SendKey(() => {}, { now });
      const { pipe, out } = sender(media, key);
      pipe.bind(kind);
      const settled: number[] = [];
      const start = now();
      for (let i = 0; i < 3; i++) {
        void pipe.push(frame(mime, vp9Key())).then(() => settled.push(now() - start));
        await advance(100);
      }
      await advance(wait - 301);
      expect(settled).toEqual([]);
      await advance(1);
      await idle();
      expect(settled, media).toEqual([wait]);
      await advance(1000);
      expect(settled).toEqual([wait, wait + 100, wait + 200]);
      expect(out).toHaveLength(0);
      expect(pipe.stats).toMatchObject({ in: 3, stale: 3, keyExpired: 0, sealed: 0 });
    }
  });

  it('вид дорожки, пришедший через 0,8 с, оставляет видео только 0,2 с на ключ', async () => {
    const { pipe, out } = sender('video', new SendKey(() => {}, { now }));
    let settled = false;
    void pipe.push(frame(VP9, vp9Key())).then(() => (settled = true));
    await advance(800);
    pipe.bind(KIND.camera);
    await advance(199);
    expect(settled).toBe(false);
    await advance(1);
    await idle();
    expect(settled).toBe(true);
    expect(out).toHaveLength(0);
    expect(pipe.stats.stale).toBe(1);
  });

  it('без вида дорожки срок у каждого кадра свой — от его прихода, а не от своей очереди ждать', async () => {
    const { key } = await camera();
    const { pipe } = sender('video', key);
    const start = now();
    const settled: number[] = [];
    void pipe.push(frame(VP9, vp9Key())).then(() => settled.push(now() - start));
    await advance(300);
    void pipe.push(frame(VP9, vp9Delta())).then(() => settled.push(now() - start));
    await advance(3000);
    expect(settled).toEqual([1000, 1300]);
  });

  it('видео отброшено в ожидании ключа — после его включения просьба ключевого кадра одна', async () => {
    const { keys } = await camera();
    const key = new SendKey(() => {}, { now });
    const { pipe, out, asked } = sender('video', key);
    pipe.bind(KIND.camera);
    void pipe.push(frame(VP9, vp9Key()));
    await advance(1500);
    expect(asked).toHaveLength(0);
    key.activate(keys);
    await pipe.push(frame(VP9, vp9Delta()));
    await pipe.push(frame(VP9, vp9Delta()));
    expect(out).toHaveLength(2);
    expect(asked).toHaveLength(1);
    await advance(5000);
    expect(pipe.stats.keyFrameRequests).toBe(1);
  });

  it('видео отброшено, пока не было вида дорожки, — просьба ключевого кадра тоже одна', async () => {
    const { key } = await camera();
    const { pipe, asked } = sender('video', key);
    void pipe.push(frame(VP9, vp9Key()));
    await advance(1000);
    pipe.bind(KIND.camera);
    await pipe.push(frame(VP9, vp9Delta()));
    await pipe.push(frame(VP9, vp9Delta()));
    expect(asked).toHaveLength(1);
  });

  it('ключевой кадр H.264 без наборов и без памяти не уходит; просьба нового — не чаще раза в секунду', async () => {
    const { key } = await camera();
    const { pipe, out, asked } = sender('video', key);
    pipe.bind(KIND.camera);
    await pipe.push(frame('video/H264', h264Key(false)));
    expect(asked).toHaveLength(1);
    await advance(300);
    await pipe.push(frame('video/H264', h264Key(false)));
    expect(out).toHaveLength(0);
    expect(asked).toHaveLength(1);
    expect(pipe.stats).toMatchObject({ malformed: 2, keyUnsendable: 2 });
    await pipe.push(frame('video/H264', h264Key(true)));
    expect(out).toHaveLength(1);
  });

  it('своя просьба и просьба слоя ключей делят предел: одна сразу, одна по истечении секунды', async () => {
    const { key } = await camera();
    const { pipe, asked } = sender('video', key);
    pipe.bind(KIND.camera);
    const start = now();
    await pipe.push(frame('video/H264', h264Key(false)));
    await advance(100);
    pipe.askKeyFrame();
    pipe.askKeyFrame();
    await advance(100);
    pipe.askKeyFrame();
    expect(asked.map((at) => at - start)).toEqual([0]);
    await advance(3000);
    expect(asked.map((at) => at - start)).toEqual([0, 1000]);
    pipe.askKeyFrame();
    expect(asked).toHaveLength(3);
  });

  it('у звука просьбы ключевого кадра нет', async () => {
    const { key } = await duo(KIND.microphone, { now });
    const { pipe, asked } = sender('audio', key);
    pipe.bind(KIND.microphone);
    pipe.askKeyFrame();
    await advance(2000);
    expect(asked).toHaveLength(0);
  });

  it('предел перехода: ждёт срок кадра и считается отдельно; ключ большего поколения успел — уходит под ним', async () => {
    const { key, receive } = await camera();
    const { pipe, out } = sender('video', key);
    pipe.bind(KIND.camera);
    key.expire(1, now());
    const lost = pipe.push(frame(VP9, vp9Key()));
    await advance(1000);
    await lost;
    expect(pipe.stats).toMatchObject({ keyExpired: 1, stale: 0 });
    const saved = pipe.push(frame(VP9, vp9Key(5)));
    await advance(900);
    const next = await deriveFrameKeys(other, 2);
    key.activate(next);
    await saved;
    expect(out).toHaveLength(1);
    receive.add(next);
    const opened = await new FrameOpener(receive, KIND.camera).open('vp9', bytesOf(out[0]!));
    expect(opened.ok && hex(opened.data)).toBe(hex(vp9Key(5)));
  });

  it('неизвестный кодек, неразобранный кадр, пустой кадр: наружу — только пустой', async () => {
    const { key } = await camera();
    const { pipe, out } = sender('video', key);
    pipe.bind(KIND.camera);
    await pipe.push(frame('video/x-new', filling(1)));
    await pipe.push(frame(undefined, filling(1)));
    await pipe.push(frame('video/H264', filling(9)));
    const empty = frame(VP9, new Uint8Array(0));
    await pipe.push(empty);
    expect(idsOf(out)).toEqual([empty.id]);
    expect(pipe.stats).toMatchObject({ malformed: 3, empty: 1, sealed: 0 });
  });

  it('ошибка внутри seal — кадр потерян и не отдан, следующий уходит; исход failed — то же', async () => {
    const { key } = await camera();
    const { pipe, out } = sender('video', key);
    pipe.bind(KIND.camera);
    vi.spyOn(FrameSealer.prototype, 'seal').mockRejectedValueOnce(new Error('x'));
    const broken = frame(VP9, vp9Delta(1));
    await pipe.push(broken);
    vi.spyOn(crypto.subtle, 'encrypt').mockRejectedValueOnce(new DOMException('x', 'OperationError'));
    await pipe.push(frame(VP9, vp9Delta(2)));
    const good = frame(VP9, vp9Delta(3));
    await pipe.push(good);
    expect(idsOf(out)).toEqual([good.id]);
    expect(pipe.stats).toMatchObject({ failed: 2, sealed: 1 });
    // Кадр так и остался у движка открытым — но наружу его не отдали.
    expect(hex(bytesOf(broken))).toBe(hex(vp9Delta(1)));
  });

  it('кадр, чьи байты не заменить, наружу не идёт: ни когда движок бросил, ни когда промолчал', async () => {
    const { key } = await camera();
    const { pipe, out } = sender('video', key);
    pipe.bind(KIND.camera);
    for (const set of [
      () => {
        throw new TypeError('x');
      },
      () => {},
    ]) {
      const stubborn = frame(VP9, vp9Delta());
      const { data } = stubborn;
      Object.defineProperty(stubborn, 'data', { get: () => data, set });
      await pipe.push(stubborn);
    }
    expect(out).toHaveLength(0);
    expect(pipe.stats.failed).toBe(2);
  });

  it('порядок отдачи равен порядку прихода, даже если первый шифруется дольше второго', async () => {
    const { key } = await camera();
    const { pipe, out } = sender('video', key);
    pipe.bind(KIND.camera);
    const native = crypto.subtle.encrypt.bind(crypto.subtle);
    vi.spyOn(crypto.subtle, 'encrypt').mockImplementationOnce(async (...args) => {
      await idle();
      return native(...args);
    });
    const sent = [frame(VP9, vp9Key()), frame(VP9, vp9Delta()), frame(VP9, vp9Delta())];
    await Promise.all(sent.map((one) => pipe.push(one)));
    expect(idsOf(out)).toEqual(idsOf(sent));
  });

  it('вид дорожки сменился: стоявшие в очереди уходят под прежним, новые — под новым; счёт общий', async () => {
    const { key, receive } = await camera();
    const { pipe, out } = sender('video', key);
    pipe.bind(KIND.camera);
    const first = pipe.push(frame(VP9, vp9Key(1)));
    pipe.bind(KIND.screen);
    await Promise.all([first, pipe.push(frame(VP9, vp9Key(2)))]);
    const camera1 = await new FrameOpener(receive, KIND.camera).open('vp9', bytesOf(out[0]!));
    const screen1 = await new FrameOpener(receive, KIND.screen).open('vp9', bytesOf(out[1]!));
    expect([camera1.ok, screen1.ok]).toEqual([true, true]);
    expect(pipe.stats.sealed).toBe(2);
  });

  it('вид чужого рода — ошибка вызывающего, и дорожка остаётся без вида', async () => {
    const { key } = await camera();
    const { pipe, out } = sender('video', key);
    expect(() => pipe.bind(KIND.microphone)).toThrow(RangeError);
    void pipe.push(frame(VP9, vp9Key()));
    await advance(1000);
    expect(out).toHaveLength(0);
  });

  it('очередь ограничена: 257-й кадр без ключа отброшен, и после ключа просят ключевой', async () => {
    const { keys } = await camera();
    const key = new SendKey(() => {}, { now });
    const { pipe, out, asked } = sender('video', key);
    pipe.bind(KIND.camera);
    const sent = Array.from({ length: 257 }, () => pipe.push(frame(VP9, vp9Delta())));
    expect(pipe.stats).toMatchObject({ in: 257, queueFull: 1 });
    key.activate(keys);
    await Promise.all(sent);
    expect(out).toHaveLength(256);
    expect(asked).toHaveLength(1);
  });

  it('закрытый конец не отдаёт ничего и не просит ключевых кадров', async () => {
    const { keys } = await camera();
    const key = new SendKey(() => {}, { now });
    const { pipe, out, asked } = sender('video', key);
    pipe.bind(KIND.camera);
    const waiting = pipe.push(frame(VP9, vp9Key()));
    pipe.askKeyFrame();
    pipe.askKeyFrame();
    pipe.close();
    key.activate(keys);
    await waiting;
    await pipe.push(frame(VP9, vp9Key()));
    await advance(5000);
    expect(out).toHaveLength(0);
    expect(asked).toHaveLength(1);
  });

  it('закрыли, пока кадр ждал вида дорожки, — с ним кончено сразу, а не через его срок', async () => {
    const { key } = await camera();
    const { pipe, out } = sender('video', key);
    const waiting = pipe.push(frame(VP9, vp9Key()));
    await idle();
    pipe.close();
    // Часы стоят: дождаться срока здесь нельзя.
    await waiting;
    expect(pipe.waiting).toBe(0);
    expect(out).toHaveLength(0);
    expect(pipe.stats.stale).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('ушедшие кадры место в очереди возвращают', async () => {
    const { key } = await camera();
    const { pipe, out } = sender('video', key);
    pipe.bind(KIND.camera);
    for (let i = 0; i < 5; i++) await pipe.push(frame(VP9, vp9Key(1, 2 ** 20)));
    expect(out).toHaveLength(5);
    expect(pipe.stats.queueFull).toBe(0);
  });

  it('шифр отдал окно большего буфера — движку уходят только его байты', async () => {
    const { key } = await camera();
    const { pipe, out } = sender('video', key);
    pipe.bind(KIND.camera);
    const wire = filling(9, 30);
    vi.spyOn(FrameSealer.prototype, 'seal').mockResolvedValue(
      concat([filling(1, 5), wire, filling(2, 5)]).subarray(5, 35),
    );
    await pipe.push(frame(VP9, vp9Key()));
    expect(out.map((one) => hex(bytesOf(one)))).toEqual([hex(wire)]);
  });

  it('конец закрыли, пока кадр шифровался, — наружу он уже не идёт', async () => {
    const { key } = await camera();
    const { pipe, out } = sender('video', key);
    pipe.bind(KIND.camera);
    const native = crypto.subtle.encrypt.bind(crypto.subtle);
    vi.spyOn(crypto.subtle, 'encrypt').mockImplementationOnce((...args) => {
      pipe.close();
      return native(...args);
    });
    await pipe.push(frame(VP9, vp9Key()));
    expect(out).toHaveLength(0);
  });

  it('время шифра — без ожидания ключа', async () => {
    const { keys } = await camera();
    const key = new SendKey(() => {}, { now });
    const { pipe } = sender('video', key);
    pipe.bind(KIND.camera);
    const waited = pipe.push(frame(VP9, vp9Key()));
    await advance(700);
    key.activate(keys);
    await waited;
    expect(pipe.stats).toMatchObject({ sealed: 1, seal: { count: 0, max: 0 } });
  });

  it('кадр дольше 5 мс посчитан отдельно: по доле таких судят о 95-м процентиле', async () => {
    const { key } = await camera();
    const { pipe } = sender('video', key);
    pipe.bind(KIND.camera);
    const native = crypto.subtle.encrypt.bind(crypto.subtle);
    for (const ms of [5, 6]) {
      vi.spyOn(crypto.subtle, 'encrypt').mockImplementationOnce((...args) => {
        vi.advanceTimersByTime(ms);
        return native(...args);
      });
      await pipe.push(frame(VP9, vp9Key()));
    }
    expect(pipe.stats.seal).toEqual({ sum: 11, count: 2, max: 6, slow: 1 });
  });

  it('RED: повтор — сохранённая единица, промах посчитан', async () => {
    const { key, opener } = await duo(KIND.microphone, { now });
    const { pipe, out } = sender('audio', key);
    pipe.bind(KIND.microphone);
    const [a, b] = [filling(1, 30), filling(2, 30)];
    await pipe.push(frame('audio/red', redPacket([a]), { stamp: 960 }));
    await pipe.push(frame('audio/red', redPacket([a, b]), { stamp: 1920 }));
    await pipe.push(frame('audio/red', redPacket([a, b]), { stamp: 960 * 40 }));
    expect(out).toHaveLength(3);
    expect(pipe.stats.redMiss).toBe(1);
    const opened = await opener.open('red', bytesOf(out[1]!), { rtpTimestamp: 1920 });
    expect(opened.ok && hex(opened.data)).toBe(hex(redPacket([a, b])));
  });
});

describe('приёмник', () => {
  /** Зашифрованный кадр камеры с меткой времени по номеру. */
  const sealed = async (sealer: FrameSealer, data: Uint8Array, stamp: number) =>
    frame(VP9, (await sealer.seal('vp9', data, { rtpTimestamp: stamp }))!, { stamp });

  it('до привязки не отдаёт ничего, даже открытый кадр; после — расшифрованное', async () => {
    const { sealer, receive } = await duo(KIND.microphone, { now });
    const { pipe, out } = receiver('audio');
    const plain = filling(3);
    await pipe.push(frame(OPUS, (await sealer.seal('opus', plain))!));
    await pipe.push(frame(OPUS, filling(4)));
    expect(out).toHaveLength(0);
    expect(pipe.stats.unbound).toBe(2);
    await pipe.bind(user(receive, KIND.microphone));
    expect(out.map((one) => hex(bytesOf(one)))).toEqual([hex(plain)]);
  });

  it('очередь без ключа: голова держит остальных, ключ пришёл — все ушли по порядку', async () => {
    const { sealer, keys } = await camera();
    const receive = emptyKeys();
    const { pipe, out, log } = receiver('video');
    await pipe.bind(user(receive, KIND.camera));
    const sent: TestFrame[] = [];
    for (let i = 0; i < 20; i++) {
      sent.push(await sealed(sealer, i ? vp9Delta(i) : vp9Key(), i));
      await pipe.push(sent[i]!);
      await advance(33);
    }
    expect(out).toHaveLength(0);
    expect(pipe.waiting).toBe(20);
    receive.add(keys);
    await pipe.wake();
    expect(idsOf(out)).toEqual(idsOf(sent));
    expect(log.asked).toBe(0);
    expect(pipe.stats).toMatchObject({ opened: 20, expired: 0, noKey: 1, unknownKey: 0 });
    expect(pipe.waiting).toBe(0);
  });

  it('просроченная голова отброшена сама, без новых кадров; дальше — до ключевого, и просьба одна', async () => {
    const { sealer, keys } = await camera();
    const receive = emptyKeys();
    const { pipe, out, log } = receiver('video');
    await pipe.bind(user(receive, KIND.camera));
    await pipe.push(await sealed(sealer, vp9Key(1), 1));
    await advance(400);
    await pipe.push(await sealed(sealer, vp9Delta(2), 2));
    await pipe.push(await sealed(sealer, vp9Delta(3), 3));
    const key = await sealed(sealer, vp9Key(4), 4);
    const delta = await sealed(sealer, vp9Delta(5), 5);
    await pipe.push(key);
    await pipe.push(delta);
    await advance(600);
    await idle();
    expect(pipe.waiting).toBe(4);
    receive.add(keys);
    await pipe.wake();
    expect(idsOf(out)).toEqual([key.id, delta.id]);
    expect(log.asked).toBe(1);
    expect(pipe.stats).toMatchObject({ expired: 1, awaitKey: 2, keyFrameRequests: 1, opened: 2 });
  });

  it('ключ пришёл позже срока: просроченное не играется, хотя открыть его уже можно', async () => {
    const { sealer, keys } = await duo(KIND.microphone, { now });
    const receive = emptyKeys();
    const { pipe, out } = receiver('audio');
    await pipe.bind(user(receive, KIND.microphone));
    await pipe.push(frame(OPUS, (await sealer.seal('opus', filling(1)))!));
    await advance(499);
    expect(pipe.waiting).toBe(1);
    await advance(1);
    await idle();
    expect(pipe.waiting).toBe(0);
    receive.add(keys);
    await pipe.wake();
    expect(out).toHaveLength(0);
    expect(pipe.stats.expired).toBe(1);
  });

  it('номер, которого у отправителя не было никогда, считается отдельно от опоздавшего ключа', async () => {
    const { sealer, keys } = await duo(KIND.microphone, { now });
    const known = emptyKeys();
    known.add(keys);
    known.remove(1);
    for (const [keysOf, expected] of [
      [known, { noKey: 1, unknownKey: 0 }],
      [emptyKeys(), { noKey: 0, unknownKey: 1 }],
    ] as const) {
      const { pipe } = receiver('audio');
      await pipe.bind(user(keysOf, KIND.microphone));
      await pipe.push(frame(OPUS, (await sealer.seal('opus', filling(1)))!));
      await advance(500);
      await idle();
      expect(pipe.stats).toMatchObject({ ...expected, expired: 1 });
    }
  });

  it('отвязка бросает очередь и не отдаёт ничего — и ту единицу, что уже расшифровывалась', async () => {
    const { sealer, receive } = await camera();
    const { pipe, out } = receiver('video');
    await pipe.bind(user(receive, KIND.camera));
    const units = [await sealed(sealer, vp9Key(), 1), await sealed(sealer, vp9Delta(), 2)];
    const done = units.map((one) => pipe.push(one));
    await pipe.unbind();
    await Promise.all(done);
    await idle();
    expect(out).toHaveLength(0);
    expect(pipe.waiting).toBe(0);
    expect(pipe.stats.abandoned).toBe(2);
  });

  it('пришедшая после отвязки единица не страдает от той, что ещё расшифровывалась', async () => {
    const { sealer, receive } = await camera();
    const { pipe, out } = receiver('video');
    await pipe.bind(user(receive, KIND.camera));
    const [before, next] = [await sealed(sealer, vp9Key(), 1), await sealed(sealer, vp9Key(), 2)];
    const old = pipe.push(before);
    void pipe.unbind();
    const fresh = pipe.push(next);
    await Promise.all([old, fresh]);
    expect(pipe.waiting).toBe(1);
    await pipe.bind(user(receive, KIND.camera));
    expect(idsOf(out)).toEqual([next.id]);
  });

  it('расшифровка сорвалась уже после отвязки — единица нового хозяина на месте', async () => {
    const { sealer, receive } = await camera();
    const { pipe, out } = receiver('video');
    await pipe.bind(user(receive, KIND.camera));
    const [before, next] = [await sealed(sealer, vp9Key(), 1), await sealed(sealer, vp9Key(), 2)];
    vi.spyOn(FrameOpener.prototype, 'open').mockRejectedValueOnce(new Error('x'));
    const old = pipe.push(before);
    void pipe.unbind();
    await Promise.all([old, pipe.push(next)]);
    expect(pipe.waiting).toBe(1);
    await pipe.bind(user(receive, KIND.camera));
    expect(idsOf(out)).toEqual([next.id]);
  });

  it('видео просрочено до привязки — после неё ждём ключевой кадр', async () => {
    const { sealer, receive } = await camera();
    const { pipe, out, log } = receiver('video');
    await pipe.push(await sealed(sealer, vp9Key(), 1));
    await advance(1000);
    await pipe.bind(user(receive, KIND.camera));
    await pipe.push(await sealed(sealer, vp9Delta(), 2));
    expect(out).toHaveLength(0);
    expect(log.asked).toBe(1);
    await pipe.push(await sealed(sealer, vp9Key(), 3));
    expect(out).toHaveLength(1);
  });

  it('приёмник сменил хозяина: кадры нового дождались его привязки', async () => {
    const a = await camera();
    const b = await duo(KIND.camera, { now, material: other });
    const { pipe, out } = receiver('video');
    await pipe.bind(user(a.receive, KIND.camera));
    await pipe.push(await sealed(a.sealer, vp9Key(), 1));
    await pipe.unbind();
    await pipe.push(await sealed(b.sealer, vp9Key(), 1));
    expect(out).toHaveLength(1);
    await pipe.bind(user(b.receive, KIND.camera, 'user', 'b'));
    expect(out).toHaveLength(2);
    expect(pipe.stats.auth).toBe(0);
  });

  it('повторная привязка: не новее уже отданного прежней — order, следующая принята', async () => {
    const { sealer, receive } = await camera();
    const units = [];
    for (let i = 0; i < 4; i++) units.push(await sealed(sealer, vp9Key(i), i));
    const { pipe, out } = receiver('video');
    await pipe.bind(user(receive, KIND.camera));
    await pipe.push(units[0]!);
    await pipe.push(units[2]!);
    await pipe.bind(user(receive, KIND.camera));
    await pipe.push(units[1]!);
    await pipe.push(units[3]!);
    expect(idsOf(out)).toEqual([units[0]!.id, units[2]!.id, units[3]!.id]);
    expect(pipe.stats).toMatchObject({ orderFloor: 1, order: 0, opened: 3 });
  });

  it('служебный участник: звук насквозь, видео — никогда; человек с открытым звуком — ни кадра', async () => {
    const music = filling(5, 200);
    const service = receiver('audio');
    await service.pipe.bind(user(emptyKeys(), KIND.microphone, 'service'));
    await service.pipe.push(frame(OPUS, music));
    expect(service.out.map((one) => hex(bytesOf(one)))).toEqual([hex(music)]);
    expect(service.pipe.stats.service).toBe(1);

    const video = receiver('video');
    await video.pipe.bind(user(emptyKeys(), KIND.camera, 'service'));
    await video.pipe.push(frame(VP9, vp9Key()));
    expect(video.out).toHaveLength(0);
    expect(video.pipe.stats).toMatchObject({ serviceVideo: 1, service: 0 });

    const { receive } = await duo(KIND.microphone, { now });
    const human = receiver('audio');
    await human.pipe.bind(user(receive, KIND.microphone));
    for (let i = 0; i < 30; i++) await human.pipe.push(frame(OPUS, filling(i, 200)));
    await advance(1000);
    await idle();
    expect(human.out).toHaveLength(0);
  });

  it('очередь человека не достаётся служебному участнику: шифртекст не звучит', async () => {
    const { sealer } = await duo(KIND.microphone, { now });
    const { pipe, out } = receiver('audio');
    await pipe.bind(user(emptyKeys(), KIND.microphone));
    await pipe.push(frame(OPUS, (await sealer.seal('opus', filling(1)))!));
    await pipe.bind(user(emptyKeys(), KIND.microphone, 'service', 'bot'));
    expect(out).toHaveLength(0);
    expect(pipe.stats.abandoned).toBe(1);
  });

  it('тот же человек стал служебным участником — его очередь открытой не уходит', async () => {
    const { sealer } = await duo(KIND.microphone, { now });
    const { pipe, out } = receiver('audio');
    const keys = emptyKeys();
    await pipe.bind(user(keys, KIND.microphone));
    await pipe.push(frame(OPUS, (await sealer.seal('opus', filling(1)))!));
    expect(pipe.waiting).toBe(1);
    await pipe.bind(user(keys, KIND.microphone, 'service'));
    expect(out).toHaveLength(0);
    expect(pipe.stats).toMatchObject({ abandoned: 1, service: 0 });
  });

  it('расшифрованное — окно большего буфера: декодеру уходят только его байты', async () => {
    const { receive } = await camera();
    const { pipe, out } = receiver('video');
    await pipe.bind(user(receive, KIND.camera));
    const plain = vp9Key(9);
    vi.spyOn(FrameOpener.prototype, 'open').mockResolvedValue({
      ok: true,
      via: 'cfe1',
      data: concat([filling(1, 5), plain, filling(2, 5)]).subarray(5, 5 + plain.length),
    } as Awaited<ReturnType<FrameOpener['open']>>);
    await pipe.push(frame(VP9, vp9Key()));
    expect(out.map((one) => hex(bytesOf(one)))).toEqual([hex(plain)]);
  });

  it('ошибка внутри open — кадр потерян, следующий принят', async () => {
    const { sealer, receive } = await camera();
    const { pipe, out } = receiver('video');
    await pipe.bind(user(receive, KIND.camera));
    vi.spyOn(FrameOpener.prototype, 'open').mockRejectedValueOnce(new Error('x'));
    await pipe.push(await sealed(sealer, vp9Key(1), 1));
    const good = await sealed(sealer, vp9Key(2), 2);
    await pipe.push(good);
    expect(idsOf(out)).toEqual([good.id]);
    expect(pipe.stats).toMatchObject({ failed: 1, opened: 1 });
  });

  it('порядок отдачи равен порядку прихода, даже если первый расшифровывается дольше', async () => {
    const { sealer, receive } = await camera();
    const { pipe, out } = receiver('video');
    await pipe.bind(user(receive, KIND.camera));
    const units = [];
    for (let i = 0; i < 3; i++) units.push(await sealed(sealer, i ? vp9Delta(i) : vp9Key(), i));
    const native = crypto.subtle.decrypt.bind(crypto.subtle);
    vi.spyOn(crypto.subtle, 'decrypt').mockImplementationOnce(async (...args) => {
      await idle();
      return native(...args);
    });
    await Promise.all(units.map((one) => pipe.push(one)));
    expect(idsOf(out)).toEqual(idsOf(units));
  });

  it('слот ключа заменили, пока единица расшифровывалась, — она подаётся ещё раз и принята', async () => {
    const { sealer, receive, keys } = await camera();
    const { pipe, out } = receiver('video');
    await pipe.bind(user(receive, KIND.camera));
    const native = crypto.subtle.decrypt.bind(crypto.subtle);
    vi.spyOn(crypto.subtle, 'decrypt').mockImplementationOnce(async (...args) => {
      receive.remove(1);
      receive.add(keys);
      return native(...args);
    });
    await pipe.push(await sealed(sealer, vp9Key(), 1));
    expect(out).toHaveLength(1);
    expect(pipe.stats).toMatchObject({ opened: 1, noKey: 0 });
  });

  it('ключ пришёл в тот миг, когда единицу уже сочли безключевой, — она не ждёт следующего повода', async () => {
    const { sealer, keys } = await camera();
    const receive = emptyKeys();
    const { pipe, out } = receiver('video');
    await pipe.bind(user(receive, KIND.camera));
    const native = FrameOpener.prototype.open;
    vi.spyOn(FrameOpener.prototype, 'open').mockImplementationOnce(async function (
      this: FrameOpener,
      ...args
    ) {
      const result = await native.apply(this, args);
      void pipe.wake().then();
      return result;
    });
    vi.spyOn(receive, 'live').mockReturnValueOnce([]).mockReturnValueOnce([]);
    receive.add(keys);
    await pipe.push(await sealed(sealer, vp9Key(), 1));
    expect(out).toHaveLength(1);
  });

  describe('пределы очереди', () => {
    it('257-я единица без ключа отброшена; после ключа видео идёт до места пропуска, дальше ждёт ключевой', async () => {
      const { sealer, keys } = await camera();
      const receive = emptyKeys();
      const { pipe, out, log } = receiver('video');
      await pipe.bind(user(receive, KIND.camera));
      for (let i = 0; i < 258; i++) await pipe.push(await sealed(sealer, i ? vp9Delta(i) : vp9Key(), i));
      expect(pipe.stats.queueFull).toBe(2);
      expect(pipe.waiting).toBe(256);
      receive.add(keys);
      await pipe.wake();
      expect(out).toHaveLength(256);
      await pipe.push(await sealed(sealer, vp9Delta(), 300));
      await pipe.push(await sealed(sealer, vp9Delta(), 301));
      expect(out).toHaveLength(256);
      expect(log.asked).toBe(1);
      const key = await sealed(sealer, vp9Key(), 302);
      await pipe.push(key);
      expect(out.at(-1)!.id).toBe(key.id);
      expect(log.asked).toBe(1);
      expect(pipe.stats.awaitKey).toBe(2);
    });

    it('отданные и отброшенные единицы место в своей очереди возвращают', async () => {
      const { sealer, receive } = await camera();
      const { pipe, out } = receiver('video');
      await pipe.bind(user(receive, KIND.camera));
      for (let i = 0; i < 5; i++) await pipe.push(await sealed(sealer, vp9Key(1, 2 ** 20), i));
      expect(out).toHaveLength(5);
      for (let i = 0; i < 5; i++) await pipe.push(frame(VP9, vp9Key(1, 2 ** 20)));
      expect(pipe.stats.queueFull).toBe(0);
    });

    it('больше 4 МиБ — отброшена', async () => {
      const { pipe } = receiver('video');
      await pipe.push(frame(VP9, vp9Key(1, 3 * 2 ** 20)));
      await pipe.push(frame(VP9, vp9Key(1, 2 * 2 ** 20)));
      await pipe.push(frame(VP9, vp9Key(1, 2 ** 19)));
      expect(pipe.stats.queueFull).toBe(1);
      expect(pipe.waiting).toBe(2);
    });

    it('общий предел занял другой приёмник; он отвязан, закрыт или его единицы вышли — место есть снова', async () => {
      const budget = new QueueBudget(1000);
      const greedy = receiver('video', { budget });
      const { pipe } = receiver('video', { budget });
      const big = () => frame(VP9, vp9Key(1, 900));
      await greedy.pipe.push(big());
      await pipe.push(big());
      expect(pipe.stats.queueFull).toBe(1);
      await greedy.pipe.unbind();
      await pipe.push(big());
      expect(pipe.stats.queueFull).toBe(1);
      expect(pipe.waiting).toBe(1);
      await advance(1000);
      await idle();
      expect(pipe.waiting).toBe(0);
      await greedy.pipe.push(big());
      expect(greedy.pipe.stats.queueFull).toBe(0);
      greedy.pipe.close();
      await pipe.push(big());
      expect(pipe.waiting).toBe(1);
      expect(budget.take(100)).toBe(false);
      budget.give(901);
      expect(budget.take(100)).toBe(true);
    });

    it('открытая единица место возвращает', async () => {
      const budget = new QueueBudget(1000);
      const { sealer, receive } = await camera();
      const { pipe, out } = receiver('video', { budget });
      await pipe.bind(user(receive, KIND.camera));
      for (let i = 0; i < 5; i++) await pipe.push(await sealed(sealer, vp9Key(1, 600), i));
      expect(out).toHaveLength(5);
      expect(budget.take(1000)).toBe(true);
    });
  });

  it('после отброшенной по сроку единицы видео дельта ждёт ключевой; у звука следующая открывается', async () => {
    const video = await camera();
    const { pipe, out, log } = receiver('video');
    const receive = emptyKeys();
    await pipe.bind(user(receive, KIND.camera));
    await pipe.push(await sealed(video.sealer, vp9Key(), 1));
    await advance(1000);
    await idle();
    receive.add(video.keys);
    await pipe.push(await sealed(video.sealer, vp9Delta(), 2));
    await pipe.push(await sealed(video.sealer, vp9Delta(), 3));
    expect(out).toHaveLength(0);
    await pipe.push(await sealed(video.sealer, vp9Key(), 4));
    await pipe.push(await sealed(video.sealer, vp9Delta(), 5));
    expect(out).toHaveLength(2);
    expect(log.asked).toBe(1);

    const audio = await duo(KIND.microphone, { now });
    const sound = receiver('audio');
    const soundKeys = emptyKeys();
    await sound.pipe.bind(user(soundKeys, KIND.microphone));
    await sound.pipe.push(frame(OPUS, (await audio.sealer.seal('opus', filling(1)))!, { stamp: 1 }));
    await advance(500);
    await idle();
    soundKeys.add(audio.keys);
    await sound.pipe.push(frame(OPUS, (await audio.sealer.seal('opus', filling(2)))!, { stamp: 2 }));
    expect(sound.out).toHaveLength(1);
    expect(sound.log.asked).toBe(0);
  });

  describe('обогнанная голова: отправитель уже шифрует ключом, который здесь есть', () => {
    /** Единицы отправителя до смены ключа (поколение 1) и после неё (поколение 2). */
    const switched = async (media: Media) => {
      const kind = media === 'video' ? KIND.camera : KIND.microphone;
      const [old, fresh] = [
        await duo(kind, { now }),
        await duo(kind, { now, generation: 2, material: other }),
      ];
      let stamp = 0;
      const by = (sealer: FrameSealer) => async (data: Uint8Array) => {
        const codec = media === 'video' ? 'vp9' : 'opus';
        const wire = (await sealer.seal(codec, data, { rtpTimestamp: ++stamp }))!;
        return frame(media === 'video' ? VP9 : OPUS, wire, { stamp });
      };
      return { kind, old: { ...old, unit: by(old.sealer) }, fresh: { ...fresh, unit: by(fresh.sealer) } };
    };
    /** Привязанный приёмник, которому прежнего ключа не давали. */
    const newcomer = async (media: Media, options?: Parameters<typeof receiver>[1]) => {
      const units = await switched(media);
      const keys = emptyKeys();
      const end = receiver(media, options);
      await end.pipe.bind(user(keys, units.kind));
      return { ...units, ...end, keys };
    };

    it('видео: впустили — первая единица под новым ключом отпускает всю очередь, часы стоят; дальше до ключевого', async () => {
      const { pipe, out, log, keys, old, fresh } = await newcomer('video');
      for (let i = 0; i < 5; i++) await pipe.push(await old.unit(i ? vp9Delta(i) : vp9Key()));
      keys.add(fresh.keys);
      await pipe.wake();
      expect(pipe.waiting, 'ключ есть, а под ним ещё никого').toBe(5);

      const started = now();
      await pipe.push(await fresh.unit(vp9Delta(6)));
      expect(pipe.waiting).toBe(0);
      expect(pipe.stats).toMatchObject({ overtaken: 5, unknownKey: 5, noKey: 0, expired: 0, awaitKey: 1 });
      await pipe.push(await fresh.unit(vp9Delta(7)));
      expect([out.length, log.asked]).toEqual([0, 1]);
      const [key, delta] = [await fresh.unit(vp9Key(8)), await fresh.unit(vp9Delta(9))];
      await pipe.push(key);
      await pipe.push(delta);
      expect(idsOf(out)).toEqual([key.id, delta.id]);
      expect(pipe.stats).toMatchObject({ opened: 2, awaitKey: 2, keyFrameRequests: 1 });
      expect(now()).toBe(started);
    });

    it('звук: следующая открывается сразу, ключевых кадров не просят; опоздавшая старая держит до следующей', async () => {
      const { pipe, out, log, keys, old, fresh } = await newcomer('audio');
      const late = await old.unit(filling(9));
      for (let i = 0; i < 5; i++) await pipe.push(await old.unit(filling(i)));
      keys.add(fresh.keys);
      const first = await fresh.unit(filling(10));
      await pipe.push(first);
      expect(idsOf(out)).toEqual([first.id]);
      expect(pipe.stats).toMatchObject({ overtaken: 5, unknownKey: 5, expired: 0, opened: 1 });

      await pipe.push(late);
      expect(pipe.waiting).toBe(1);
      const second = await fresh.unit(filling(11));
      await pipe.push(second);
      expect(idsOf(out)).toEqual([first.id, second.id]);
      expect(pipe.stats).toMatchObject({ overtaken: 6, opened: 2, keyFrameRequests: 0 });
      expect(log.asked).toBe(0);
    });

    it('ключ опоздал, а за новыми единицами пришла отставшая старая: новее живого — не обогнана, не потеряно ничего', async () => {
      const { pipe, out, keys, old, fresh } = await newcomer('audio');
      keys.add(old.keys);
      const first = await old.unit(filling(1));
      await pipe.push(first);
      const late = await old.unit(filling(2));
      const next = [await fresh.unit(filling(3)), await fresh.unit(filling(4)), await fresh.unit(filling(5))];
      for (const one of next) {
        await pipe.push(one);
        await advance(20);
      }
      await pipe.push(late);
      expect(pipe.waiting).toBe(4);
      keys.add(fresh.keys);
      await pipe.wake();
      expect(idsOf(out)).toEqual(idsOf([first, ...next, late]));
      expect(pipe.stats).toMatchObject({ overtaken: 0, expired: 0, opened: 5 });
    });

    /** Номер ключа в единице — один байт: старше он или новее, видно только по кругу, на полкруга в каждую сторону. */
    it.each<[string, number[], number, boolean]>([
      ['старше на один', [1], 2, true],
      ['новее на один', [3], 2, false],
      ['старше, круг замкнулся', [255], 256, true],
      ['новее, круг замкнулся', [256], 255, false],
      ['старше почти на полкруга', [1], 128, true],
      ['ровно полкруга — не ясно', [1], 129, false],
      ['старые и одна новее, в любом порядке', [1, 4], 3, false],
      ['новее и старая', [4, 1], 3, false],
      ['разные, все старше', [1, 2], 3, true],
    ])('ждут под номером: %s — %j перед живым %i', async (_, waiting, live, passed) => {
      const of = (generation: number) => duo(KIND.microphone, { now, generation });
      const unit = async ({ sealer }: { sealer: FrameSealer }, n: number) =>
        frame(OPUS, (await sealer.seal('opus', filling(n), { rtpTimestamp: n }))!, { stamp: n });
      const { pipe, out } = receiver('audio');
      const [keys, key] = [emptyKeys(), await of(live)];
      keys.add(key.keys);
      await pipe.bind(user(keys, KIND.microphone));
      let n = 0;
      for (const generation of waiting) await pipe.push(await unit(await of(generation), ++n));
      await pipe.push(await unit(key, ++n));
      expect([out.length, pipe.stats.overtaken]).toEqual(passed ? [1, waiting.length] : [0, 0]);
    });

    it('единицы под новым ключом пришли раньше него: ключ сам отпускает стоявших перед ними', async () => {
      const { pipe, out, keys, old, fresh } = await newcomer('video');
      for (let i = 0; i < 3; i++) await pipe.push(await old.unit(vp9Key(i)));
      const next = [await fresh.unit(vp9Key(4)), await fresh.unit(vp9Delta(5))];
      for (const one of next) await pipe.push(one);
      expect(pipe.waiting).toBe(5);
      keys.add(fresh.keys);
      await pipe.wake();
      expect(idsOf(out)).toEqual(idsOf(next));
      expect(pipe.stats).toMatchObject({ overtaken: 3, unknownKey: 3, expired: 0, opened: 2 });
    });

    it('RED: номер — у основного блока; избыточный под прежним ключом вырезан', async () => {
      const { pipe, out, keys, old, fresh } = await newcomer('audio');
      const RED = 'audio/red';
      const packet = async (frames: Uint8Array[], stamp: number) =>
        frame(RED, (await old.sealer.seal('red', redPacket(frames), { rtpTimestamp: stamp }))!, { stamp });
      await pipe.push(await packet([filling(1)], 960));
      await pipe.push(await packet([filling(1), filling(2)], 1920));
      keys.add(fresh.keys);
      // Пакет на стыке: повтор прежнего кадра — прежней единицей, основной блок — уже под новым ключом.
      expect(old.key.activate(fresh.keys)).toBe(true);
      const next = await packet([filling(2), filling(3)], 2880);
      await pipe.push(next);
      expect(idsOf(out)).toEqual([next.id]);
      expect(pipe.stats).toMatchObject({ overtaken: 2, unknownKey: 2, expired: 0, redCut: 1, redKept: 0 });
    });

    it('под новым ключом никого: номер тот же у всех — очередь ждёт, ключ пришёл — открылось всё по порядку', async () => {
      const { pipe, out, keys, old } = await newcomer('video');
      const sent: TestFrame[] = [];
      for (let i = 0; i < 4; i++) {
        sent.push(await old.unit(i ? vp9Delta(i) : vp9Key()));
        await pipe.push(sent[i]!);
        await advance(100);
      }
      expect(pipe.waiting).toBe(4);
      keys.add(old.keys);
      await pipe.wake();
      expect(idsOf(out)).toEqual(idsOf(sent));
      expect(pipe.stats).toMatchObject({ overtaken: 0, unknownKey: 0, expired: 0, opened: 4 });
    });

    it.each<[string, (keys: ReceiveKeys) => void, (keys: ReceiveKeys) => void]>([
      ['заглушён', (keys) => keys.silence(1, true), (keys) => keys.silence(1, false)],
      ['снят', (keys) => keys.remove(1), () => {}],
      ['отключён', (keys) => keys.failed(keys.live(1)[0]!), () => {}],
    ])('ключ головы был и %s — ждёт до срока, кто бы ни стоял за ней', async (title, spoil, restore) => {
      const { pipe, out, old, fresh } = await newcomer('video');
      const keys = new ReceiveKeys({ firstOpen() {}, exhausted() {}, noKey() {} }, { now, failureLimit: 1 });
      keys.add(old.keys);
      keys.add(fresh.keys);
      spoil(keys);
      await pipe.bind(user(keys, KIND.camera));
      const [head, next] = [await old.unit(vp9Key(1)), await fresh.unit(vp9Key(2))];
      await pipe.push(head);
      await advance(300);
      await pipe.push(next);
      expect([pipe.waiting, out.length, pipe.stats.overtaken]).toEqual([2, 0, 0]);
      restore(keys);
      await pipe.wake();
      if (title === 'заглушён') return expect(idsOf(out)).toEqual([head.id, next.id]);
      await advance(700);
      await idle();
      expect(idsOf(out)).toEqual([next.id]);
      expect(pipe.stats).toMatchObject({ overtaken: 0, noKey: 1, expired: 1 });
    });

    it.each<[string, () => TestFrame | Promise<TestFrame>]>([
      [
        'ключ которой был, а теперь заглушён',
        async () => {
          const { sealer } = await duo(KIND.camera, { now, generation: 3 });
          return frame(VP9, (await sealer.seal('vp9', vp9Key(3)))!);
        },
      ],
      ['пустая', () => frame(VP9, new Uint8Array(0))],
      ['заглушка медиасервера', () => frame('video/VP8', VP8_BLACK)],
      ['короче хвоста', () => frame(VP9, vp9Delta(2, 4))],
      ['неизвестного кодека', () => frame('video/x', vp9Key(2))],
      [
        'о которой движок не отвечает',
        () => ({
          ...frame(VP9, vp9Key(2)),
          getMetadata: () => {
            throw new Error('x');
          },
        }),
      ],
    ])('между старыми и новой — единица, %s: раньше срока не отброшен никто', async (_title, between) => {
      const { pipe, out, keys, old, fresh } = await newcomer('video');
      keys.add(fresh.keys);
      keys.add((await duo(KIND.camera, { now, generation: 3 })).keys);
      keys.silence(3, true);
      await pipe.push(await old.unit(vp9Key(1)));
      await advance(300);
      await pipe.push(await between());
      await advance(300);
      const next = await fresh.unit(vp9Key(4));
      await pipe.push(next);
      expect([pipe.waiting, out.length, pipe.stats.overtaken]).toEqual([3, 0, 0]);
      await advance(700);
      await idle();
      expect(out.at(-1)?.id, 'срок вышел — очередь пошла').toBe(next.id);
      expect(pipe.stats.overtaken).toBe(0);
    });

    it('живой номер подделан: старые отпущены, сама она не открыта и не отдана; настоящие после неё идут', async () => {
      const { pipe, out, log, keys, old, fresh } = await newcomer('video');
      keys.add(fresh.keys);
      for (let i = 0; i < 3; i++) await pipe.push(await old.unit(vp9Key(i)));
      const forged = await old.unit(vp9Key(4));
      new Uint8Array(forged.data).set([2], forged.data.byteLength - 1);
      await pipe.push(forged);
      expect([pipe.waiting, out.length]).toEqual([0, 0]);
      expect(pipe.stats).toMatchObject({ overtaken: 3, unknownKey: 3, auth: 1, opened: 0, failed: 0 });
      const real = [await fresh.unit(vp9Key(5)), await fresh.unit(vp9Delta(6))];
      for (const one of real) await pipe.push(one);
      expect(idsOf(out)).toEqual(idsOf(real));
      expect(log.asked).toBe(0);
    });

    it('голова под живым ключом обогнанной не бывает: расшифровщик его не увидел — она ждёт, и ключевого не ждут', async () => {
      const { pipe, out, keys, fresh } = await newcomer('video');
      keys.add(fresh.keys);
      const units = [
        await fresh.unit(vp9Key(1)),
        await fresh.unit(vp9Delta(2)),
        await fresh.unit(vp9Delta(3)),
      ];
      await pipe.push(units[0]!);
      vi.spyOn(FrameOpener.prototype, 'open')
        .mockResolvedValueOnce({ ok: false, reason: 'no-key', kid: 2 })
        .mockResolvedValueOnce({ ok: false, reason: 'no-key', kid: 2 });
      await pipe.push(units[1]!);
      expect(pipe.waiting).toBe(1);
      await pipe.push(units[2]!);
      expect(idsOf(out)).toEqual(idsOf(units));
      expect(pipe.stats).toMatchObject({ overtaken: 0, awaitKey: 0 });
    });

    it('пропуски среди старых уходят с ними; место возвращено до байта, ключевой кадр попросили один раз', async () => {
      const { old, fresh } = await switched('video');
      const units = [await old.unit(vp9Key(1, 300)), await old.unit(vp9Delta(2, 300))];
      const next = await fresh.unit(vp9Delta(3, 100));
      const size = units[0]!.data.byteLength + units[1]!.data.byteLength + next.data.byteLength;
      const budget = new QueueBudget(size);
      const { pipe, out, log } = receiver('video', { budget });
      const keys = emptyKeys();
      keys.add(fresh.keys);
      await pipe.bind(user(keys, KIND.camera));
      const big = () => old.unit(vp9Key(9, size));
      await pipe.push(units[0]!);
      await pipe.push(await big());
      await pipe.push(units[1]!);
      await pipe.push(await big());
      expect(pipe.stats.queueFull).toBe(2);
      expect(budget.take(next.data.byteLength + 1), 'занято стоящими').toBe(false);
      await pipe.push(next);
      expect(pipe.stats).toMatchObject({ overtaken: 2, unknownKey: 2, expired: 0, awaitKey: 1 });
      expect([out.length, log.asked, pipe.waiting]).toEqual([0, 1, 0]);
      expect([budget.take(size), budget.take(1)]).toEqual([true, false]);
    });

    it('привязали заново, пока голову пробовали открыть: отпущены один раз, новая привязка ждёт ключевой', async () => {
      const { pipe, out, log, keys, old, fresh } = await newcomer('video');
      for (let i = 0; i < 3; i++) await pipe.push(await old.unit(vp9Key(i)));
      keys.add(fresh.keys);
      const pushed = pipe.push(await fresh.unit(vp9Delta(4)));
      await Promise.all([pushed, pipe.bind(user(keys, KIND.camera))]);
      expect(pipe.stats).toMatchObject({ overtaken: 3, unknownKey: 3, abandoned: 0, awaitKey: 1 });
      await pipe.bind(user(keys, KIND.camera));
      await pipe.push(await fresh.unit(vp9Delta(5)));
      expect([out.length, log.asked]).toEqual([0, 1]);

      // Хозяин сменился: старое прежнего — брошено отвязкой, а не обогнано.
      await pipe.push(await old.unit(vp9Key(6)));
      const other = pipe.push(await fresh.unit(vp9Key(7)));
      await Promise.all([other, pipe.bind(user(emptyKeys(), KIND.camera, 'user', 'b'))]);
      expect(pipe.stats).toMatchObject({ overtaken: 3, abandoned: 2 });
      expect([out.length, pipe.waiting]).toEqual([0, 0]);
    });
  });

  it('askKeyFrame просит ключевой кадр у отправителя и считает просьбы', () => {
    const { pipe, log } = receiver('video');
    pipe.askKeyFrame();
    pipe.askKeyFrame();
    expect(log.asked).toBe(2);
    expect(pipe.stats.keyFrameRequests).toBe(2);
  });

  it('первая отданная единица привязки — один раз на привязку; заглушка сервера и пустой кадр не в счёт', async () => {
    const { sealer, receive } = await camera();
    const { pipe, log, out } = receiver('video');
    await pipe.bind(user(receive, KIND.camera));
    await pipe.push(frame('video/VP8', VP8_BLACK));
    await pipe.push(frame(VP9, new Uint8Array(0)));
    expect(out).toHaveLength(2);
    expect(log.first).toBe(0);
    await pipe.push(await sealed(sealer, vp9Key(), 1));
    await pipe.push(await sealed(sealer, vp9Delta(), 2));
    expect(log.first).toBe(1);
    await pipe.bind(user(receive, KIND.camera));
    await pipe.push(await sealed(sealer, vp9Key(), 3));
    expect(log.first).toBe(2);
    expect(pipe.stats).toMatchObject({ sfu: 1, empty: 1, opened: 3, emitted: 5 });
  });

  it('удержание стерео — после расшифровки: копится и уходит пачкой; моно, пустые и тишина сервера — сразу', async () => {
    const { sealer, receive } = await duo(KIND.microphone, { now });
    const stereo = concat([unhex('fc'), filling(1, 300)]); // бит s в TOC
    const { pipe, out, log } = receiver('audio', { holdMs: 580 });
    await pipe.bind(user(receive, KIND.microphone));
    const counts: number[] = [];
    for (let i = 0; i < 40; i++) {
      await pipe.push(frame(OPUS, (await sealer.seal('opus', stereo))!, { stamp: i * 960 }));
      counts.push(out.length);
      await advance(20);
    }
    expect([counts[28], counts[29], counts[39]]).toEqual([0, 30, 40]);
    const mono = receiver('audio', { holdMs: 580 });
    await mono.pipe.bind(user(receive, KIND.microphone));
    expect(log.first).toBe(0);
    const speech = concat([unhex('f8'), filling(1, 99)]);
    await mono.pipe.push(frame(OPUS, (await sealer.seal('opus', speech, { rtpTimestamp: 1 }))!));
    await mono.pipe.push(frame(OPUS, new Uint8Array(0)));
    await mono.pipe.push(frame(OPUS, OPUS_SILENCE));
    expect(mono.out).toHaveLength(3);
    expect(mono.pipe.stats.sfu).toBe(1);
  });

  it('придержанное отпускают по просьбе, а отвязка его бросает', async () => {
    const { sealer, receive } = await duo(KIND.microphone, { now });
    const stereo = concat([unhex('fc'), filling(1, 300)]);
    const { pipe, out } = receiver('audio');
    pipe.setHold(580);
    await pipe.bind(user(receive, KIND.microphone));
    await pipe.push(frame(OPUS, (await sealer.seal('opus', stereo))!, { stamp: 0 }));
    pipe.releaseHold();
    expect(out).toHaveLength(1);
    await pipe.push(frame(OPUS, (await sealer.seal('opus', stereo))!, { stamp: 0, ssrc: 2 }));
    await pipe.unbind();
    pipe.releaseHold();
    expect(out).toHaveLength(1);
  });

  it('видео под видом звука и звук под видом видео — ошибка вызывающего', () => {
    const { pipe } = receiver('audio');
    expect(() => pipe.bind(user(emptyKeys(), KIND.camera))).toThrow(RangeError);
  });

  it('счётчики — только числа', async () => {
    const { key, receive } = await camera();
    const numbers = (stats: object): unknown[] =>
      Object.values(stats).flatMap((value) =>
        typeof value === 'object' ? numbers(value as object) : [value],
      );
    const { pipe } = receiver('video');
    await pipe.bind(user(receive, KIND.camera));
    for (const value of [...numbers(sender('video', key).pipe.stats), ...numbers(pipe.stats)])
      expect(typeof value).toBe('number');
  });
});
