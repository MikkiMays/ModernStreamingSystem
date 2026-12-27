// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { hex, unhex } from '../cfe1/bytes';
import { deriveFrameKeys, KIND, ReceiveKeys, SendKey, type Kind } from '../cfe1/core';
import { FrameOpener, FrameSealer } from '../cfe1/frame';
import { VP8_BLACK } from '../cfe1/sfu-frames';
import { trailerOf } from '../cfe1/testing';
import { startWorker, type EngineOptions, type Transformer, type WorkerScope } from './engine';
import type { FromWorker, PipeOptions, ToWorker } from './messages';
import type { EncodedFrame, Media } from './pipes';
import {
  advance,
  bytesOf,
  fakeClock,
  filling,
  frame,
  idle,
  until,
  vp9Delta,
  vp9Key,
  type TestFrame,
} from './testing';

const now = () => performance.now();
const VP9 = 'video/VP9';
const OPUS = 'audio/opus';
/** Материал поколения: свой у каждого, чтобы подмена ключа была видна. */
const material = (generation: number, device = 1) =>
  Uint8Array.from({ length: 32 }, (_, i) =>
    i === 31 ? 1 + (generation >> 8) : (i * 7 + generation * 13 + device * 101) & 0xff || 1,
  );

beforeEach(() => {
  fakeClock();
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

type Init = Omit<Extract<ToWorker, { t: 'init' }> & Omit<Extract<ToWorker, { t: 'arm' }>, 't'>, 't'>;
function bench(options: EngineOptions = {}, init: Partial<Init> | null = {}) {
  const sent: FromWorker[] = [];
  const scope: WorkerScope = {
    onrtctransform: null,
    onmessage: null,
    onmessageerror: null,
    // Настоящий `postMessage` копирует — и здесь копия.
    postMessage: (message) => sent.push(structuredClone(message)),
  };
  startWorker(scope, { now, ...options });
  const tell = (message: ToWorker) => scope.onmessage!({ data: structuredClone(message) });
  const arm = ({ expires = [], terms = [] }: Partial<Init> = {}) => tell({ t: 'arm', expires, terms });
  const begin = ({
    holdMs = 0,
    order = { audio: 'count', video: 'count' },
    floors = [],
  }: Partial<Init> = {}) => tell({ t: 'init', holdMs, order, floors });
  const start = (more: Partial<Init> = {}) => {
    begin(more);
    arm(more);
  };
  if (init) start(init);

  const end = (id: number, role: PipeOptions['role'], media: Media, methods = true) => {
    const out: TestFrame[] = [];
    const asked: number[] = [];
    let source!: ReadableStreamDefaultController<EncodedFrame>;
    const ask = () => {
      asked.push(now());
      return Promise.resolve();
    };
    let broken = false;
    const transformer: Transformer = {
      options: { id, role, media },
      readable: new ReadableStream({ start: (controller) => void (source = controller) }),
      writable: new WritableStream({
        write(one) {
          if (broken) throw new Error('x');
          out.push(one as TestFrame);
        },
      }),
      ...(methods && (role === 'send' ? { generateKeyFrame: ask } : { sendKeyFrameRequest: ask })),
    };
    scope.onrtctransform!({ transformer });
    return {
      out,
      asked,
      push: async (...frames: TestFrame[]) => {
        for (const one of frames) source.enqueue(one);
        await idle();
      },
      close: () => source.close(),
      break: () => (broken = true),
    };
  };
  const of = <T extends FromWorker['t']>(t: T) =>
    sent.filter((message): message is Extract<FromWorker, { t: T }> => message.t === t);
  let request = 0;
  const stats = () => {
    tell({ t: 'stats', request: ++request });
    return of('stats').find((reply) => reply.request === request)!.stats;
  };
  const pipe = (id: number) => stats().pipes.find((one) => one.id === id)!;
  const receiveKey = async (
    generation: number,
    more: { floor?: number; silent?: boolean } = {},
    device = 1,
  ) => {
    const replies = of('receive-key-set').length;
    tell({ t: 'receive-key', identity: 'a', generation, key: material(generation, device), ...more });
    await until(() => of('receive-key-set').length > replies, 'receive-key-set');
    return of('receive-key-set').at(-1)!.ok;
  };
  const sendKey = async (generation: number, device = 1) => {
    const replies = of('send-key-set').length;
    tell({ t: 'send-key', generation, key: material(generation, device) });
    await until(() => of('send-key-set').length > replies, 'send-key-set');
    return of('send-key-set').at(-1)!.ok;
  };
  const bindReceiver = (id: number, kind: Kind, identity = 'a') =>
    tell({ t: 'bind-receiver', id, identity, kind, mode: 'user' });
  return { scope, sent, tell, begin, arm, start, end, of, stats, pipe, receiveKey, sendKey, bindReceiver };
}

/** Чужой отправитель: выпускает единицы под своим ключом по порядку. */
async function peer(kind: Kind, generation: number, device = 1) {
  const key = new SendKey(() => {}, { now });
  key.activate(await deriveFrameKeys(material(generation, device), generation));
  const sealer = new FrameSealer(key, kind, { now });
  let stamp = 0;
  const video = kind === KIND.camera || kind === KIND.screen;
  return async (data: Uint8Array = video ? vp9Key(generation) : filling(generation)) => {
    const at = generation * 100_000 + stamp++ * 3000;
    const wire = await sealer.seal(video ? 'vp9' : 'opus', data, { rtpTimestamp: at });
    return frame(video ? VP9 : OPUS, wire!, { stamp: at });
  };
}
const sameUnit = (one: TestFrame, data: Uint8Array) =>
  frame(one.getMetadata().mimeType, data, { stamp: one.getMetadata().rtpTimestamp });
/** Поколение и счётчик ушедшей единицы. */
const pairOf = (one: EncodedFrame) => trailerOf(bytesOf(one));

describe('начало', () => {
  it('воркер говорит, что поднялся; до init концы не подключены, после — кадры целы', async () => {
    const { end, start, sent, tell, sendKey } = bench({}, null);
    expect(sent).toEqual([{ t: 'ready', now: now() }]);
    const camera = end(1, 'send', 'video');
    tell({ t: 'bind-sender', id: 1, kind: KIND.camera });
    await sendKey(1);
    await camera.push(frame(VP9, vp9Key()));
    expect(camera.out).toHaveLength(0);
    start();
    await idle();
    expect(camera.out).toHaveLength(1);
  });

  it('часы — свои, и воркер называет их показание там, где страница о них судит', async () => {
    let ahead = 12_345;
    const mine = () => performance.now() + ahead;
    const { of, tell, end, bindReceiver, receiveKey, stats } = bench({ now: mine });
    expect(of('ready')).toEqual([{ t: 'ready', now: 12_345 }]);
    const one = end(1, 'receive', 'audio');
    bindReceiver(1, KIND.microphone);
    await receiveKey(1);
    await one.push(await (await peer(KIND.microphone, 1))());
    ahead += 5;
    await advance(1000);
    stats();
    expect(of('first-open')).toMatchObject([{ at: 12_345, now: 12_345 }]);
    expect(of('tops')).toMatchObject([{ now: 13_350 }]);
    expect(of('stats')).toMatchObject([{ now: 13_350 }]);
    tell({ t: 'drop-key', identity: 'a', generation: 1 });
    expect(of('tops').at(-1)).toMatchObject({ now: 13_350 });
  });
});

describe('до сообщения arm', () => {
  /** Отправитель и приёмник со всем, что им нужно, — кроме него. */
  async function silent(more: { before?(all: ReturnType<typeof bench>): void } = {}) {
    const all = bench({}, null);
    const camera = all.end(1, 'send', 'video');
    const remote = all.end(2, 'receive', 'video');
    all.begin();
    all.tell({ t: 'bind-sender', id: 1, kind: KIND.camera });
    all.bindReceiver(2, KIND.camera);
    more.before?.(all);
    await all.sendKey(1);
    await all.receiveKey(1);
    const next = await peer(KIND.camera, 1);
    await camera.push(frame(VP9, vp9Key(3)));
    await remote.push(await next());
    await advance(30_000);
    await idle();
    expect([camera.out, remote.out]).toEqual([[], []]);
    expect(all.of('first-open')).toEqual([]);
    return { ...all, camera, remote, next };
  }

  it('не уходит и не открывается ничего, какие бы ключи ни стояли; пришло — всё дождавшееся идёт', async () => {
    const { arm, camera, remote } = await silent();
    arm();
    await idle();
    expect(camera.out.map(pairOf)).toEqual([[1, 0]]);
    expect(remote.out).toHaveLength(1);
  });

  it('пределы и сроки действуют раньше первого кадра', async () => {
    const { arm, camera, remote, of, sendKey } = await silent();
    arm({
      expires: [{ upTo: 1, at: now() }],
      terms: [{ identity: 'a', generation: 1, silentAt: null, dropAt: now() }],
    });
    await camera.push(frame(VP9, vp9Key(4)));
    expect([camera.out, remote.out]).toEqual([[], []]);
    expect(of('first-open')).toEqual([]);
    await sendKey(2);
    await idle();
    expect(camera.out.map(pairOf)).toEqual([
      [2, 0],
      [2, 1],
    ]);
  });

  it('срок ключа, который ещё выводится или ждёт своей очереди за снятием прежнего, не теряется', async () => {
    const { arm, remote, tell, next, of } = await silent();
    // Вывод второго занимает очередь: снятие первого и он же, поставленный заново, исполнятся уже после arm.
    tell({ t: 'receive-key', identity: 'a', generation: 2, key: material(2) });
    tell({ t: 'drop-key', identity: 'a', generation: 1 });
    tell({ t: 'receive-key', identity: 'a', generation: 1, key: material(1) });
    const terms = [1, 2].map((generation) => ({ identity: 'a', generation, silentAt: now(), dropAt: null }));
    arm({ terms });
    await until(() => of('receive-key-set').length === 3);
    await remote.push(await next(), await (await peer(KIND.camera, 2))());
    await advance(1000);
    await idle();
    expect(remote.out).toEqual([]);
    // Метку такая единица проверить успевает, и об этом сказано; наружу она не выходит.
    expect(of('first-open').map(({ generation }) => generation)).not.toContain(2);
  });

  it('ключ, срок которого вышел, не открывает ничего, что бы ни ждало в очереди за ним', async () => {
    const { arm, remote, tell, next, of } = await silent();
    // Вывод второго ключа не кончится никогда: до конца очереди дело не дойдёт.
    vi.spyOn(crypto.subtle, 'importKey').mockReturnValue(new Promise(() => {}));
    tell({ t: 'receive-key', identity: 'a', generation: 2, key: material(2) });
    arm({ terms: [{ identity: 'a', generation: 1, silentAt: now(), dropAt: null }] });
    await remote.push(await next());
    await idle();
    expect(remote.out).toEqual([]);
    expect(of('first-open')).toEqual([]);
  });

  it('сообщения концам ждут вместе с ними: их не меньше, чем послано, и они не стареют', async () => {
    const hold = (all: ReturnType<typeof bench>) => {
      for (let i = 0; i < 100; i++) all.tell({ t: 'hold', ms: i, id: 2 });
      all.tell({ t: 'send-key-frame' });
    };
    const { arm, camera, stats } = await silent({ before: hold });
    arm();
    await idle();
    expect(camera.asked).toHaveLength(1);
    expect(stats()).toMatchObject({ dropped: 0, failed: 0 });
  });

  it('негодное сообщение arm останавливает отправку', async () => {
    const { arm, camera, of } = await silent();
    arm({ expires: [{ upTo: NaN, at: 0 }] });
    await idle();
    expect(camera.out).toEqual([]);
    expect(of('failed')).toEqual([{ t: 'failed', about: 'arm' }]);
  });
});

describe('ключ отправки', () => {
  /** Отправитель камеры с видом дорожки. */
  function camera(options?: EngineOptions, init?: Partial<Init>) {
    const all = bench(options, init);
    const one = all.end(1, 'send', 'video');
    all.tell({ t: 'bind-sender', id: 1, kind: KIND.camera });
    return { ...all, camera: one };
  }
  const unit = (fill = 1) => frame(VP9, vp9Key(fill));

  it('привязка раньше преобразования и ключ раньше привязки — единица уходит и открывается этим ключом', async () => {
    const { tell, end, sendKey } = bench();
    tell({ t: 'bind-sender', id: 7, kind: KIND.screen });
    await sendKey(1);
    const screen = end(7, 'send', 'video');
    await screen.push(unit(5));
    const keys = new ReceiveKeys({ firstOpen() {}, exhausted() {}, noKey() {} });
    keys.add(await deriveFrameKeys(material(1), 1));
    const opened = await new FrameOpener(keys, KIND.screen).open('vp9', bytesOf(screen.out[0]!));
    expect(opened.ok && hex(opened.data)).toBe(hex(vp9Key(5)));
  });

  it('ключ позже кадра и привязки: кадр дождался', async () => {
    const { camera: one, sendKey } = camera();
    await one.push(unit());
    expect(one.out).toHaveLength(0);
    expect(await sendKey(1)).toBe(true);
    await idle();
    expect(one.out.map(pairOf)).toEqual([[1, 0]]);
  });

  it('два ключа подряд — действует последний; отменённый не включался', async () => {
    const { camera: one, tell, of } = camera();
    tell({ t: 'send-key', generation: 1, key: material(1) });
    tell({ t: 'send-key', generation: 2, key: material(2) });
    await until(() => of('send-key-set').length === 2);
    expect(of('send-key-set').map(({ generation, ok }) => [generation, ok])).toEqual([
      [1, false],
      [2, true],
    ]);
    await one.push(unit());
    expect(one.out.map(pairOf)).toEqual([[2, 0]]);
  });

  it('старое поколение отвергнуто, счётчик идёт дальше под прежним ключом', async () => {
    const { camera: one, sendKey, stats } = camera();
    await sendKey(5);
    await one.push(unit());
    expect(await sendKey(4)).toBe(false);
    await one.push(unit());
    expect(one.out.map(pairOf)).toEqual([
      [5, 0],
      [5, 1],
    ]);
    expect(stats()).toMatchObject({ generation: 5, halted: false });
  });

  it.each([true, false])(
    'второй ключ того же поколения останавливает отправку (вывод закончен: %s)',
    async (done) => {
      const { camera: one, tell, of, stats } = camera();
      tell({ t: 'send-key', generation: 3, key: material(3) });
      if (done) await until(() => of('send-key-set').length === 1);
      tell({ t: 'send-key', generation: 3, key: material(4) });
      await until(() => of('send-key-set').length === 2);
      await one.push(unit());
      expect(one.out).toHaveLength(0);
      expect(of('send-key-set').filter(({ ok }) => ok)).toHaveLength(done ? 1 : 0);
      expect(stats().halted).toBe(true);
    },
  );

  it('ключ, который не включился, останавливает отправку: ни прежним ключом, ни следующим', async () => {
    const { camera: one, tell, of, sendKey, stats } = camera();
    await sendKey(1);
    await one.push(unit());
    tell({ t: 'send-key', generation: 2, key: material(1) });
    await until(() => of('send-key-set').length === 2);
    expect(of('send-key-set').at(-1)).toEqual({ t: 'send-key-set', generation: 2, ok: false });
    await one.push(unit());
    expect(await sendKey(3)).toBe(false);
    await one.push(unit());
    expect(one.out.map(pairOf)).toEqual([[1, 0]]);
    expect(stats()).toMatchObject({ generation: 1, halted: true });
  });

  it('поколение меньше того, что сейчас выводится, отвергнуто и вывода не отменяет', async () => {
    const { camera: one, tell, of } = camera();
    tell({ t: 'send-key', generation: 3, key: material(3) });
    tell({ t: 'send-key', generation: 2, key: material(2) });
    await until(() => of('send-key-set').length === 2);
    expect(of('send-key-set').map(({ generation, ok }) => [generation, ok])).toEqual([
      [2, false],
      [3, true],
    ]);
    await one.push(unit());
    const keys = new ReceiveKeys({ firstOpen() {}, exhausted() {}, noKey() {} });
    keys.add(await deriveFrameKeys(material(3), 3));
    expect((await new FrameOpener(keys, KIND.camera).open('vp9', bytesOf(one.out[0]!))).ok).toBe(true);
  });

  it('байты ключа затёрты: и включённого, и отвергнутого', async () => {
    const { scope, of } = camera();
    const [first, second] = [material(2), material(1)];
    scope.onmessage!({ data: { t: 'send-key', generation: 2, key: first } });
    scope.onmessage!({ data: { t: 'send-key', generation: 1, key: second } });
    const received = material(9);
    scope.onmessage!({ data: { t: 'receive-key', identity: 'a', generation: 9, key: received } });
    await until(() => of('send-key-set').length === 2 && of('receive-key-set').length === 1);
    expect([first, second, received].map(hex)).toEqual(Array(3).fill('00'.repeat(32)));
  });

  it('счётчик дошёл до порога — просьба сменить поколение, одна', async () => {
    const { camera: one, sendKey, of } = camera({ thresholds: { rotateAt: 2 } });
    await sendKey(3);
    for (let i = 0; i < 5; i++) await one.push(unit());
    expect(of('rotate')).toEqual([{ t: 'rotate', generation: 3 }]);
  });

  it('три просьбы ключевого кадра за 200 мс — вызов сразу и вызов через секунду; звука просьба не касается', async () => {
    const { camera: one, tell, end } = camera();
    const second = end(2, 'send', 'video');
    const microphone = end(3, 'send', 'audio');
    const start = now();
    for (let i = 0; i < 3; i++) {
      tell({ t: 'send-key-frame' });
      await advance(100);
    }
    await advance(3000);
    for (const { asked } of [one, second]) expect(asked.map((at) => at - start)).toEqual([0, 1000]);
    expect(microphone.asked).toEqual([]);
  });

  it('своя просьба трубы и просьба слоя ключей в одну секунду — вызов сразу и вызов по её истечении', async () => {
    const { camera: one, tell, sendKey, pipe, of } = camera();
    await one.push(unit());
    await advance(1000);
    await idle();
    await sendKey(1);
    const start = now();
    await one.push(frame(VP9, vp9Delta()));
    await advance(300);
    tell({ t: 'send-key-frame' });
    await advance(3000);
    expect(one.asked.map((at) => at - start)).toEqual([0, 1000]);
    expect(pipe(1).send).toMatchObject({ stale: 1, keyFrameRequests: 2 });
    expect(of('key-frame-unmet')).toEqual([]);
  });

  it('нет метода у преобразования или вызов отклонён — посчитано, а об отправителе странице сказано', async () => {
    const { tell, end, pipe, scope, sendKey, of } = bench();
    end(1, 'send', 'video', false);
    end(2, 'receive', 'video', false);
    const out: EncodedFrame[] = [];
    const rejecting = () => Promise.reject(new DOMException('x', 'InvalidStateError'));
    scope.onrtctransform!({
      transformer: {
        options: { id: 3, role: 'send', media: 'video' },
        readable: new ReadableStream({ start: (controller) => controller.enqueue(unit()) }),
        writable: new WritableStream({ write: (one) => void out.push(one as EncodedFrame) }),
        generateKeyFrame: rejecting,
      },
    });
    tell({ t: 'send-key-frame' });
    tell({ t: 'key-frame', id: 2 });
    await idle();
    expect([1, 2, 3].map((id) => pipe(id).keyFrameUnavailable)).toEqual([1, 1, 1]);
    // Приёмнику страница помочь не может: просьба шла к чужому кодировщику.
    expect(of('key-frame-unmet')).toEqual([1, 3].map((id) => ({ t: 'key-frame-unmet', id })));
    tell({ t: 'bind-sender', id: 3, kind: KIND.camera });
    await sendKey(1);
    await idle();
    expect(out).toHaveLength(1);
  });

  describe('предел перехода', () => {
    it('до срока единица уходит; после ждёт и не уходит; ключ большего поколения успел — уходит под ним', async () => {
      const { camera: one, tell, sendKey, pipe } = camera();
      await sendKey(3);
      tell({ t: 'send-expire', upTo: 3, at: now() + 500 });
      await advance(499);
      await one.push(unit());
      expect(one.out.map(pairOf)).toEqual([[3, 0]]);
      await advance(1);
      await one.push(unit());
      expect(one.out).toHaveLength(1);
      await advance(1000);
      await idle();
      expect(pipe(1).send).toMatchObject({ keyExpired: 1, stale: 0 });
      await one.push(unit());
      await advance(900);
      await sendKey(4);
      await idle();
      expect(one.out.map(pairOf)).toEqual([
        [3, 0],
        [4, 0],
      ]);
    });

    it('ключ поколения не больше предела, включённый после срока, не шифрует; срок в прошлом — сразу', async () => {
      const { camera: one, tell, sendKey } = camera();
      tell({ t: 'send-expire', upTo: 3, at: now() - 1 });
      expect(await sendKey(3)).toBe(true);
      await one.push(unit());
      await advance(1000);
      await idle();
      expect(one.out).toHaveLength(0);
    });

    it('пределы копятся: поколение 3 молчит с первого, 4 — со второго, 6 шифрует; поздний ранний не отодвигает', async () => {
      const { camera: one, tell, sendKey } = camera();
      await sendKey(3);
      const start = now();
      tell({ t: 'send-expire', upTo: 3, at: start + 100 });
      tell({ t: 'send-expire', upTo: 5, at: start + 200 });
      await one.push(unit());
      await advance(100);
      await one.push(unit());
      expect(one.out.map(pairOf)).toEqual([[3, 0]]);
      await sendKey(4);
      await idle();
      expect(one.out.map(pairOf)).toEqual([
        [3, 0],
        [4, 0],
      ]);
      await advance(100);
      await one.push(unit());
      expect(one.out).toHaveLength(2);
      await sendKey(6);
      await idle();
      expect(one.out.map(pairOf).at(-1)).toEqual([6, 0]);
    });

    it('пределов у ключа не больше, чем ещё не наступивших, — сколько бы ключей ни сменилось', async () => {
      const { tell, sendKey } = camera();
      const activate = vi.spyOn(SendKey.prototype, 'activate');
      let most = 0;
      for (let generation = 1; generation <= 500; generation++) {
        await sendKey(generation);
        tell({ t: 'send-expire', upTo: generation, at: now() + 2000 });
        tell({ t: 'send-expire', upTo: generation - 1, at: now() + 1500 });
        const { limits } = activate.mock.contexts[0] as unknown as { limits: unknown[] };
        most = Math.max(most, limits.length);
        await advance(1000);
      }
      expect(most).toBeLessThanOrEqual(4);
    });

    it('предел, который покрыт прежним, до ключа не доходит; негодный — останавливает отправку и тогда', async () => {
      const { tell, scope, stats } = camera({}, { expires: [{ upTo: 5, at: now() + 100 }] });
      const expire = vi.spyOn(SendKey.prototype, 'expire');
      tell({ t: 'send-expire', upTo: 5, at: now() + 100 });
      tell({ t: 'send-expire', upTo: 4, at: now() + 200 });
      expect(expire).not.toHaveBeenCalled();
      tell({ t: 'send-expire', upTo: 6, at: now() + 200 });
      await advance(200);
      for (let i = 0; i < 5; i++) tell({ t: 'send-expire', upTo: i, at: now() + i });
      expect(expire).toHaveBeenCalledTimes(1);
      expect(stats().halted).toBe(false);
      scope.onmessage!({ data: { t: 'send-expire', upTo: 1.5, at: 0 } });
      expect(stats().halted).toBe(true);
    });

    it('новый воркер знает прежние пределы из arm', async () => {
      const { camera: one, sendKey } = camera({}, { expires: [{ upTo: 4, at: 0 }] });
      await sendKey(4);
      await one.push(unit());
      expect(one.out).toHaveLength(0);
      await sendKey(5);
      await idle();
      expect(one.out.map(pairOf)).toEqual([[5, 0]]);
    });

    it.each([NaN, undefined, null, '9e99'])('миг, который не число (%s), уже наступил', async (at) => {
      const { camera: one, scope, sendKey, stats } = camera();
      await sendKey(2);
      scope.onmessage!({ data: { t: 'send-expire', upTo: 2, at: at as unknown as number } });
      await one.push(unit());
      expect(one.out).toHaveLength(0);
      await sendKey(3);
      await idle();
      expect(one.out.map(pairOf)).toEqual([[3, 0]]);
      expect(stats()).toMatchObject({ failed: 0, halted: false });
    });
  });

  describe('сообщение отправки не применилось', () => {
    const bad = {
      'предел с негодным поколением': { t: 'send-expire', upTo: -1, at: 0 },
      'предел без поколения': { t: 'send-expire', at: 0 },
      'ключ не той длины': { t: 'send-key', generation: 2, key: new Uint8Array(31) },
      'ключ с негодным поколением': { t: 'send-key', generation: 2.5, key: material(2) },
      'сообщение неизвестного вида': { t: 'whatever' },
      'не сообщение': undefined,
    };
    it.each(Object.entries(bad))('%s: дальше не уходит ничего, приём работает', async (_, message) => {
      const all = camera();
      const { camera: one, scope, sendKey, of, stats, end, bindReceiver, receiveKey, tell } = all;
      await sendKey(1);
      await one.push(unit());
      scope.onmessage!({ data: message as unknown as ToWorker });
      await idle();
      await one.push(unit(), frame(VP9, new Uint8Array(0)));
      expect(one.out).toHaveLength(1);
      expect(await sendKey(9)).toBe(false);
      await one.push(unit());
      expect(one.out).toHaveLength(1);
      const known = (message as { t?: string } | undefined)?.t;
      expect(of('failed')).toEqual([{ t: 'failed', about: known?.startsWith('send') ? known : 'unknown' }]);
      expect(stats()).toMatchObject({ failed: 1, halted: true });

      const camera2 = end(2, 'receive', 'video');
      bindReceiver(2, KIND.camera);
      await receiveKey(1);
      await camera2.push(await (await peer(KIND.camera, 1))());
      expect(camera2.out).toHaveLength(1);
      tell({ t: 'send-key-frame' });
    });

    it('сообщение не разобрал сам движок — отправка остановлена', async () => {
      const { camera: one, scope, sendKey, of } = camera();
      await sendKey(1);
      scope.onmessageerror!();
      await one.push(unit());
      expect(one.out).toHaveLength(0);
      expect(of('failed')).toEqual([{ t: 'failed', about: 'unknown' }]);
    });

    it('негодное сообщение приёма или привязки отправку не трогает', async () => {
      const { camera: one, scope, sendKey, of, tell, stats } = camera();
      await sendKey(1);
      scope.onmessage!({
        data: { t: 'receive-key', identity: 'a', generation: 1, key: new Uint8Array(5) },
      });
      tell({ t: 'bind-sender', id: 1, kind: KIND.microphone });
      await until(() => of('failed').length === 2);
      await one.push(unit());
      expect(one.out).toHaveLength(1);
      expect(
        of('failed')
          .map(({ about }) => about)
          .sort(),
      ).toEqual(['bind-sender', 'receive-key']);
      expect(stats()).toMatchObject({ failed: 2, halted: false });
    });
  });
});

describe('ключи приёма', () => {
  async function camera(options?: EngineOptions, init?: Partial<Init>) {
    const all = bench(options, init);
    const one = all.end(1, 'receive', 'video');
    all.bindReceiver(1, KIND.camera);
    return { ...all, camera: one, unit: await peer(KIND.camera, 1) };
  }

  it('единицы раньше ключа ждут, событие no-key одно на 250 мс; ключ пришёл — ушли по порядку', async () => {
    const { camera: one, unit, of, receiveKey } = await camera();
    const units = [await unit(), await unit(vp9Delta()), await unit(vp9Delta())];
    await one.push(units[0]!);
    await one.push(units[1]!);
    await one.push(units[2]!);
    expect(one.out).toHaveLength(0);
    expect(of('no-key')).toEqual([{ t: 'no-key', identity: 'a', kid: 1 }]);
    expect(await receiveKey(1)).toBe(true);
    await idle();
    expect(one.out.map(({ id }) => id)).toEqual(units.map(({ id }) => id));
  });

  it('дали ключ только нового поколения: первая единица под ним открыта сразу, прежние отпущены до срока', async () => {
    const { camera: one, unit, of, receiveKey, pipe } = await camera();
    const later = await peer(KIND.camera, 2);
    for (const data of [vp9Key(), vp9Delta(), vp9Delta()]) await one.push(await unit(data));
    expect(await receiveKey(2)).toBe(true);
    await idle();
    expect(pipe(1).waiting).toBe(3);
    const started = performance.now();
    const next = await later(vp9Key());
    await one.push(next);
    expect(one.out.map(({ id }) => id)).toEqual([next.id]);
    expect(performance.now()).toBe(started);
    expect(of('first-open')).toMatchObject([{ identity: 'a', generation: 2 }]);
    expect(pipe(1).receive).toMatchObject({ overtaken: 3, unknownKey: 3, expired: 0, opened: 1 });
  });

  it('заглушённый ключ — no-key; после возврата единицы открываются, а окно прежнее', async () => {
    const { camera: one, unit, tell, receiveKey, pipe, of } = await camera();
    await receiveKey(1);
    const first = await unit();
    const wire = bytesOf(first).slice();
    await one.push(first);
    tell({ t: 'silence-key', identity: 'a', generation: 1, silent: true });
    await one.push(await unit());
    expect(one.out).toHaveLength(1);
    expect(of('no-key')).toHaveLength(1);
    tell({ t: 'silence-key', identity: 'a', generation: 1, silent: false });
    await idle();
    expect(one.out).toHaveLength(2);
    await one.push(sameUnit(first, wire));
    expect(one.out).toHaveLength(2);
    expect(pipe(1).receive).toMatchObject({ replaySeen: 1, opened: 2 });
  });

  it('ключ, пришедший с пометкой silent, молчит, пока его не вернут', async () => {
    const { camera: one, unit, tell, receiveKey } = await camera();
    expect(await receiveKey(1, { silent: true })).toBe(true);
    await one.push(await unit());
    expect(one.out).toHaveLength(0);
    tell({ t: 'silence-key', identity: 'a', generation: 1, silent: false });
    await idle();
    expect(one.out).toHaveLength(1);
  });

  it('тот же ключ второй раз — ok, окно прежнее; другой ключ того же поколения — отказ, работает первый', async () => {
    const { camera: one, unit, receiveKey, pipe } = await camera();
    await receiveKey(1);
    const first = await unit();
    const wire = bytesOf(first).slice();
    await one.push(first);
    expect(await receiveKey(1)).toBe(true);
    await one.push(sameUnit(first, wire));
    expect(pipe(1).receive!.replaySeen).toBe(1);
    expect(await receiveKey(1, {}, 2)).toBe(false);
    await one.push(await unit());
    expect(one.out).toHaveLength(2);
  });

  it('модуль ключ не поставил — ok: false; вытесненный пятым ключом сообщает вершину', async () => {
    const { receiveKey, of } = await camera();
    for (const generation of [257, 513, 769, 1025]) expect(await receiveKey(generation)).toBe(true);
    expect(await receiveKey(1)).toBe(false);
    expect(await receiveKey(1281)).toBe(true);
    expect(of('tops').flatMap(({ tops }) => tops)).toEqual([{ identity: 'a', generation: 257, top: -1 }]);
  });

  it('floor: единица со счётчиком не больше него — replay-old', async () => {
    const { camera: one, unit, receiveKey, pipe } = await camera();
    await receiveKey(1, { floor: 1 });
    await one.push(await unit(), await unit(), await unit());
    expect(one.out).toHaveLength(1);
    expect(pipe(1).receive!.replayOld).toBe(2);
  });

  it('первая сошедшаяся метка — один раз на ключ, с мигом по часам воркера', async () => {
    const { camera: one, unit, receiveKey, of } = await camera();
    await receiveKey(1);
    await advance(5000);
    const at = now();
    await one.push(await unit(), await unit());
    await advance(5000);
    expect(of('first-open')).toEqual([{ t: 'first-open', identity: 'a', generation: 1, at, now: at }]);
  });

  it('счёт отказов дошёл до предела — событие exhausted, единицы дальше ждут другого ключа', async () => {
    const { camera: one, receiveKey, of } = await camera({ thresholds: { failureLimit: 2 } });
    await receiveKey(1);
    const wrong = await peer(KIND.camera, 1, 2);
    await one.push(await wrong(), await wrong(), await wrong());
    expect(of('exhausted')).toEqual([{ t: 'exhausted', identity: 'a', generation: 1 }]);
    expect(of('no-key')).toHaveLength(1);
  });

  it('сообщения одного отправителя действуют по порядку, хотя ключ выводится не сразу', async () => {
    const { camera: one, tell, unit, of } = await camera();
    const key = () => material(1);
    tell({ t: 'receive-key', identity: 'a', generation: 1, key: key() });
    tell({ t: 'drop-key', identity: 'a', generation: 1 });
    await one.push(await unit());
    expect(of('receive-key-set')).toHaveLength(1);
    expect(one.out).toHaveLength(0);
    tell({ t: 'receive-key', identity: 'a', generation: 1, key: key() });
    tell({ t: 'silence-key', identity: 'a', generation: 1, silent: true });
    await one.push(await unit());
    expect(one.out).toHaveLength(0);
    tell({ t: 'silence-key', identity: 'a', generation: 1, silent: false });
    await idle();
    expect(one.out).toHaveLength(2);
  });

  describe('сроки', () => {
    it('с silentAt единица ждёт, снятый срок возвращает ключ с прежним окном — без сообщений в сам миг', async () => {
      const { camera: one, unit, tell, receiveKey, of, pipe } = await camera();
      await receiveKey(1);
      tell({ t: 'key-times', identity: 'a', generation: 1, silentAt: now() + 100, dropAt: null });
      await advance(99);
      const first = await unit();
      const wire = bytesOf(first).slice();
      await one.push(first);
      expect(one.out).toHaveLength(1);
      await advance(1);
      await one.push(await unit());
      expect(one.out).toHaveLength(1);
      expect(of('no-key')).toHaveLength(1);
      tell({ t: 'key-times', identity: 'a', generation: 1, silentAt: null, dropAt: null });
      await idle();
      expect(one.out).toHaveLength(2);
      await one.push(sameUnit(first, wire));
      expect(pipe(1).receive!.replaySeen).toBe(1);
    });

    it('с dropAt ключа нет, вершина сообщена сразу; поставленный заново старого не примет', async () => {
      const { camera: one, unit, tell, receiveKey, of, pipe } = await camera();
      await receiveKey(1);
      const first = await unit();
      const wire = bytesOf(first).slice();
      await one.push(first);
      tell({ t: 'key-times', identity: 'a', generation: 1, silentAt: null, dropAt: now() + 100 });
      await advance(100);
      expect(of('tops')).toHaveLength(0);
      await one.push(await unit());
      expect(one.out).toHaveLength(1);
      expect(of('tops')).toMatchObject([
        {
          t: 'tops',
          tops: [{ identity: 'a', generation: 1, top: 0 }],
          floors: [{ identity: 'a', kind: KIND.camera, generation: 1, counter: 0 }],
        },
      ]);
      expect(await receiveKey(1)).toBe(true);
      await idle();
      expect(one.out).toHaveLength(2);
      tell({ t: 'unbind-receiver', id: 1 });
      await one.push(sameUnit(first, wire));
      tell({ t: 'bind-receiver', id: 1, identity: 'a', kind: KIND.screen, mode: 'user' });
      await idle();
      expect(one.out).toHaveLength(2);
      expect(pipe(1).receive!.replayOld).toBe(1);
    });

    it('срок наступил, пока единица расшифровывалась, — декодеру она не достаётся', async () => {
      const { camera: one, unit, tell, receiveKey } = await camera();
      await receiveKey(1);
      tell({ t: 'key-times', identity: 'a', generation: 1, silentAt: now() + 100, dropAt: null });
      const native = crypto.subtle.decrypt.bind(crypto.subtle);
      vi.spyOn(crypto.subtle, 'decrypt').mockImplementationOnce((...args) => {
        vi.advanceTimersByTime(100);
        return native(...args);
      });
      await one.push(await unit());
      expect(one.out).toHaveLength(0);
    });

    it('снятие наступило без единой единицы, ключ поставлен заново — он работает, вершина прежняя', async () => {
      const { camera: one, unit, tell, receiveKey, pipe, of } = await camera();
      await receiveKey(1, { floor: 0 });
      tell({ t: 'key-times', identity: 'a', generation: 1, silentAt: null, dropAt: now() + 100 });
      await advance(100);
      expect(await receiveKey(1)).toBe(true);
      expect(of('tops').at(-1)!.tops).toEqual([{ identity: 'a', generation: 1, top: 0 }]);
      await one.push(await unit(), await unit());
      expect(one.out).toHaveLength(1);
      expect(pipe(1).receive).toMatchObject({ replayOld: 1, opened: 1 });
    });

    it('срок, пришедший раньше ключа, действует и на него; не число — уже наступил', async () => {
      const { camera: one, unit, tell, scope, receiveKey } = await camera();
      tell({ t: 'key-times', identity: 'a', generation: 1, silentAt: now() + 100, dropAt: null });
      await receiveKey(1);
      await one.push(await unit());
      expect(one.out).toHaveLength(1);
      await advance(100);
      await one.push(await unit());
      expect(one.out).toHaveLength(1);
      tell({ t: 'key-times', identity: 'a', generation: 1, silentAt: null, dropAt: null });
      await idle();
      expect(one.out).toHaveLength(2);
      for (const silentAt of [NaN, undefined, 'x'] as unknown as number[]) {
        scope.onmessage!({ data: { t: 'key-times', identity: 'a', generation: 1, silentAt, dropAt: null } });
        await one.push(await unit());
        expect(one.out).toHaveLength(2);
        tell({ t: 'unbind-receiver', id: 1 });
        tell({ t: 'bind-receiver', id: 1, identity: 'a', kind: KIND.camera, mode: 'user' });
      }
    });

    it('снятый срок не возвращает ключ, заглушённый сообщением, и наоборот', async () => {
      const { camera: one, unit, tell, receiveKey } = await camera();
      await receiveKey(1, { silent: true });
      const times = (silentAt: number | null) =>
        tell({ t: 'key-times', identity: 'a', generation: 1, silentAt, dropAt: null });
      times(now() - 1);
      await one.push(await unit());
      times(null);
      await idle();
      expect(one.out).toHaveLength(0);
      times(now() - 1);
      tell({ t: 'silence-key', identity: 'a', generation: 1, silent: false });
      await idle();
      expect(one.out).toHaveLength(0);
      times(null);
      await idle();
      expect(one.out).toHaveLength(1);
    });
  });

  describe('вершины и границы', () => {
    it('раз в секунду и только изменившиеся', async () => {
      const { camera: one, unit, receiveKey, of } = await camera();
      await receiveKey(1);
      await receiveKey(2);
      await advance(3000);
      expect(of('tops')).toHaveLength(0);
      await one.push(await unit(), await unit());
      await advance(999);
      expect(of('tops')).toHaveLength(0);
      await advance(1);
      expect(of('tops')).toMatchObject([
        {
          t: 'tops',
          tops: [{ identity: 'a', generation: 1, top: 1 }],
          floors: [{ identity: 'a', kind: KIND.camera, generation: 1, counter: 1 }],
        },
      ]);
      await advance(5000);
      expect(of('tops')).toHaveLength(1);
      await one.push(await (await peer(KIND.camera, 2))());
      await advance(1000);
      expect(of('tops').at(-1)!.tops).toEqual([{ identity: 'a', generation: 2, top: 0 }]);
    });

    it('новый воркер с границами из init: не больше границы — отброшена, следующая принята', async () => {
      const floors = [
        { identity: 'a', kind: KIND.camera, generation: 1, counter: 1 },
        { identity: 'a', kind: KIND.screen, generation: 1, counter: 70 },
      ];
      const { camera: one, unit, receiveKey, of, pipe } = await camera({}, { floors });
      await receiveKey(1);
      await one.push(await unit(), await unit(), await unit());
      expect(one.out).toHaveLength(1);
      expect(pipe(1).receive!.orderFloor).toBe(2);
      await advance(1000);
      expect(of('tops').at(-1)!.floors).toEqual([{ ...floors[0]!, counter: 2 }]);
    });
  });

  describe('устройство ушло или сменилось', () => {
    it('ключей и границ прежнего нет: его единицы — no-key, первое поколение нового проходит', async () => {
      const { camera: one, tell, receiveKey, of } = await camera();
      const old = await peer(KIND.camera, 5);
      await receiveKey(5);
      await one.push(await old());
      expect(one.out).toHaveLength(1);
      tell({ t: 'forget', identity: 'a' });
      expect(of('forgotten')).toEqual([{ t: 'forgotten', identity: 'a' }]);
      await one.push(await old());
      expect(of('no-key')).toEqual([{ t: 'no-key', identity: 'a', kid: 5 }]);
      await advance(1000);
      await idle();
      const fresh = await peer(KIND.camera, 1, 2);
      expect(await receiveKey(1, {}, 2)).toBe(true);
      await one.push(await fresh());
      expect(one.out).toHaveLength(2);
      await advance(1000);
      expect(of('tops').at(-1)!.floors).toEqual([
        { identity: 'a', kind: KIND.camera, generation: 1, counter: 0 },
      ]);
    });

    it('границы из init и ключ, который ещё выводился, новому устройству не достаются', async () => {
      const {
        camera: one,
        tell,
        unit,
        of,
        receiveKey,
      } = await camera({}, { floors: [{ identity: 'a', kind: KIND.camera, generation: 9, counter: 1 }] });
      tell({ t: 'receive-key', identity: 'a', generation: 1, key: material(1) });
      tell({ t: 'receive-key', identity: 'a', generation: 2, key: material(2) });
      tell({ t: 'forget', identity: 'a' });
      await idle();
      expect(of('receive-key-set')).toHaveLength(0);
      await one.push(await unit());
      expect(one.out).toHaveLength(0);
      await receiveKey(1);
      await idle();
      expect(one.out).toHaveLength(1);
    });
  });

  describe('единица прежнего устройства ещё расшифровывалась', () => {
    it('ни событий о нём, ни самой единицы страница и декодер не получают', async () => {
      const { camera: one, unit, tell, receiveKey, sent } = await camera();
      await receiveKey(1);
      tell({ t: 'key-times', identity: 'a', generation: 1, silentAt: null, dropAt: now() + 100 });
      const native = crypto.subtle.decrypt.bind(crypto.subtle);
      let before = 0;
      vi.spyOn(crypto.subtle, 'decrypt').mockImplementationOnce((...args) => {
        tell({ t: 'forget', identity: 'a' });
        before = sent.length;
        vi.advanceTimersByTime(100);
        return native(...args);
      });
      await one.push(await unit());
      expect(one.out).toHaveLength(0);
      expect(sent.slice(before)).toEqual([]);
    });

    it('ключи, ждавшие своей очереди, затёрты', async () => {
      const { scope } = await camera();
      const waiting = [material(1), material(2), material(3)];
      waiting.forEach((key, i) =>
        scope.onmessage!({ data: { t: 'receive-key', identity: 'a', generation: i + 1, key } }),
      );
      scope.onmessage!({ data: { t: 'forget', identity: 'a' } });
      await idle();
      expect(waiting.map(hex)).toEqual(Array(3).fill('00'.repeat(32)));
    });
  });

  it('первая отданная единица видео — один раз на привязку и снова после новой; от заглушки сервера её нет', async () => {
    const { camera: one, unit, receiveKey, bindReceiver, of } = await camera();
    await receiveKey(1);
    await one.push(frame('video/VP8', VP8_BLACK));
    expect(one.out).toHaveLength(1);
    expect(of('first-emit')).toHaveLength(0);
    await one.push(await unit(), await unit());
    expect(of('first-emit')).toEqual([{ t: 'first-emit', id: 1 }]);
    bindReceiver(1, KIND.camera);
    await one.push(await unit());
    expect(of('first-emit')).toHaveLength(2);
  });

  it('просьба ключевого кадра приёмника зовёт метод преобразования', async () => {
    const { camera: one, tell, pipe } = await camera();
    tell({ t: 'key-frame', id: 1 });
    expect(one.asked).toHaveLength(1);
    expect(pipe(1)).toMatchObject({ keyFrameUnavailable: 0, receive: { keyFrameRequests: 1 } });
  });

  it('ключ одного участника не открывает кадры другого', async () => {
    const { camera: one, unit, receiveKey, bindReceiver, end, pipe } = await camera();
    await receiveKey(1);
    const second = end(2, 'receive', 'video');
    bindReceiver(2, KIND.camera, 'b');
    await second.push(await unit());
    expect(second.out).toHaveLength(0);
    expect(pipe(2).waiting).toBe(1);
    await one.push(await unit());
    expect(one.out).toHaveLength(1);
  });

  it('строгий порядок — свой у звука и у видео', async () => {
    const {
      camera: one,
      receiveKey,
      pipe,
    } = await camera({}, { order: { audio: 'count', video: 'enforce' } });
    await receiveKey(1);
    const key = new SendKey(() => {}, { now });
    key.activate(await deriveFrameKeys(material(1), 1));
    const sealer = new FrameSealer(key, KIND.camera, { now });
    const wires = [];
    for (let i = 0; i < 3; i++) wires.push((await sealer.seal('vp9', i ? vp9Delta(i) : vp9Key()))!);
    // Метка времени второй единицы раньше, чем у первой, а счётчик больше: сервер переписал метку.
    await one.push(
      frame(VP9, wires[0]!, { stamp: 1000 }),
      frame(VP9, wires[2]!, { stamp: 4000 }),
      frame(VP9, wires[1]!, { stamp: 7000 }),
    );
    expect(one.out).toHaveLength(2);
    expect(pipe(1).receive!.order).toBe(1);
  });
});

describe('концы', () => {
  it('удержание стерео задаётся всем и одному; отпустить можно по номеру', async () => {
    const { end, tell, receiveKey, bindReceiver } = bench({}, { holdMs: 580 });
    const music = [1, 2, 3].map((id) => end(id, 'receive', 'audio'));
    for (const id of [1, 2, 3]) bindReceiver(id, KIND.microphone);
    await receiveKey(1);
    tell({ t: 'hold', ms: 0, id: 2 });
    const unit = await peer(KIND.microphone, 1);
    const stereo = () => unit(Uint8Array.from({ length: 300 }, (_, i) => (i ? 1 : 0xfc)));
    for (const one of music) await one.push(await stereo());
    expect(music.map(({ out }) => out.length)).toEqual([0, 1, 0]);
    tell({ t: 'release', id: 1 });
    expect(music.map(({ out }) => out.length)).toEqual([1, 1, 0]);
    tell({ t: 'hold', ms: 0 });
    const late = end(4, 'receive', 'audio');
    bindReceiver(4, KIND.microphone);
    await late.push(await stereo());
    expect(late.out).toHaveLength(1);
  });

  it('сообщения раньше преобразования: не больше 64 на конец и не дольше 10 с', async () => {
    const { tell, end, sendKey, stats } = bench();
    await sendKey(1);
    tell({ t: 'bind-sender', id: 1, kind: KIND.camera });
    await advance(10_001);
    const late = end(1, 'send', 'video');
    await late.push(frame(VP9, vp9Key()));
    expect(late.out).toHaveLength(0);
    expect(stats().dropped).toBe(1);
    for (let i = 0; i < 70; i++) tell({ t: 'release', id: 2 });
    expect(stats().dropped).toBe(7);
  });

  it('поток конца закрыт — записи о нём нет, остальные работают', async () => {
    const { end, tell, sendKey, stats } = bench();
    await sendKey(1);
    const [first, second] = [end(1, 'send', 'video'), end(2, 'send', 'video')];
    for (const id of [1, 2]) tell({ t: 'bind-sender', id, kind: KIND.camera });
    first.close();
    await idle();
    expect(stats().pipes.map(({ id }) => id)).toEqual([2]);
    await second.push(frame(VP9, vp9Key()));
    expect(second.out).toHaveLength(1);
  });

  it('запись в поток сломалась — остальные концы живы', async () => {
    const { end, tell, sendKey, stats } = bench();
    await sendKey(1);
    const [first, second] = [end(1, 'send', 'video'), end(2, 'send', 'video')];
    for (const id of [1, 2]) tell({ t: 'bind-sender', id, kind: KIND.camera });
    first.break();
    await first.push(frame(VP9, vp9Key()), frame(VP9, vp9Key()));
    await second.push(frame(VP9, vp9Key()));
    expect(second.out).toHaveLength(1);
    expect(stats().pipes.map(({ id }) => id)).toEqual([2]);
  });

  it('конец закрыла страница: движок поток сам не закрывает', async () => {
    const { end, tell, sendKey, stats } = bench();
    await sendKey(1);
    const one = end(1, 'send', 'video');
    tell({ t: 'bind-sender', id: 1, kind: KIND.camera });
    tell({ t: 'end', id: 1 });
    await idle();
    expect(stats().pipes).toEqual([]);
    expect(one.out).toHaveLength(0);
  });

  it('преобразование того же конца поставлено заново — работает новое', async () => {
    const { end, tell, sendKey, stats } = bench();
    await sendKey(1);
    const old = end(1, 'send', 'video');
    tell({ t: 'bind-sender', id: 1, kind: KIND.camera });
    tell({ t: 'send-key-frame' });
    tell({ t: 'send-key-frame' });
    const again = end(1, 'send', 'video');
    tell({ t: 'bind-sender', id: 1, kind: KIND.camera });
    await again.push(frame(VP9, vp9Key()));
    expect(again.out).toHaveLength(1);
    await advance(2000);
    expect(old.asked).toHaveLength(1);
    await expect(old.push(frame(VP9, vp9Key()))).rejects.toThrow();
    expect(old.out).toHaveLength(0);
    expect(stats().pipes).toHaveLength(1);
  });

  it('предел очередей — один на все приёмники воркера', async () => {
    const { end, pipe } = bench({ thresholds: { queueBytes: 1000 } });
    const [first, second] = [end(1, 'receive', 'video'), end(2, 'receive', 'video')];
    await first.push(frame(VP9, vp9Key(1, 900)));
    await second.push(frame(VP9, vp9Key(1, 900)));
    expect([1, 2].map((id) => pipe(id).receive!.queueFull)).toEqual([0, 1]);
  });

  it('старый путь: потоки приходят сообщением, просьб ключевого кадра там нет', async () => {
    const { scope, sendKey, tell, pipe } = bench();
    const out: EncodedFrame[] = [];
    scope.onmessage!({
      data: {
        t: 'streams',
        id: 4,
        role: 'send',
        media: 'video',
        readable: new ReadableStream({ start: (controller) => controller.enqueue(frame(VP9, vp9Key())) }),
        writable: new WritableStream({ write: (one) => void out.push(one as EncodedFrame) }),
      },
    });
    tell({ t: 'bind-sender', id: 4, kind: KIND.camera });
    await sendKey(1);
    await idle();
    expect(out).toHaveLength(1);
    tell({ t: 'send-key-frame' });
    expect(pipe(4)).toMatchObject({ api: 'streams', keyFrameUnavailable: 1 });
  });

  it('преобразование без описания конца ничего не роняет', async () => {
    const { scope, of, stats } = bench();
    scope.onrtctransform!({
      transformer: { readable: new ReadableStream(), writable: new WritableStream() },
    });
    expect(of('failed')).toHaveLength(1);
    expect(stats()).toMatchObject({ failed: 1, halted: false, pipes: [] });
  });

  it('в ответе stats — только числа, виды и признаки: ни строки участника, ни байт', async () => {
    const { end, bindReceiver, stats, receiveKey } = bench();
    end(1, 'receive', 'video');
    end(2, 'send', 'audio');
    bindReceiver(1, KIND.camera, 'secret-name');
    await receiveKey(1);
    const words: unknown[] = [];
    JSON.stringify(stats(), (_, value: unknown) => {
      if (value !== null && !['number', 'boolean', 'object'].includes(typeof value)) words.push(value);
      return value;
    });
    expect(new Set(words)).toEqual(new Set(['receive', 'send', 'video', 'audio', 'script', 'user']));
  });

  describe('страница самопроверки', () => {
    it('видит кадр до шифрования и после расшифровки, портит байты после шифра и снимает наборы до него', async () => {
      const seen: [PipeOptions['role'], string][] = [];
      const { end, tell, sendKey, receiveKey, bindReceiver } = bench({
        tap: ({ role }, one) => seen.push([role, hex(bytesOf(one))]),
        strip: (_, data) => (data[1] === 9 ? unhex('86aabb') : data),
        tamper: (_, data) => {
          const copy = data.slice();
          if (data[1] !== undefined && copy.length === 24) copy[copy.length - 1]! ^= 1;
          return copy;
        },
      });
      await sendKey(1);
      await receiveKey(1);
      const [out, back] = [end(1, 'send', 'video'), end(2, 'receive', 'video')];
      tell({ t: 'bind-sender', id: 1, kind: KIND.camera });
      bindReceiver(2, KIND.camera);
      await out.push(frame(VP9, vp9Key(5), { stamp: 1 }), frame(VP9, vp9Key(9), { stamp: 2 }));
      expect(pairOf(out.out[0]!)).toEqual([1, 0]);
      expect(pairOf(out.out[1]!)).toEqual([0, 1]);
      await back.push(...out.out);
      expect(seen).toEqual([
        ['send', hex(vp9Key(5))],
        ['send', '86aabb'],
        ['receive', hex(vp9Key(5))],
      ]);
    });
  });
});
