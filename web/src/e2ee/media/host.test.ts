// @vitest-environment node
import { describe, expect, it, vi } from 'vitest';
import { hex } from '../cfe1/bytes';
import { deriveFrameKeys, KIND, ReceiveKeys, SendKey } from '../cfe1/core';
import { FrameOpener, FrameSealer } from '../cfe1/frame';
import { startWorker, type Transformer, type WorkerScope } from './engine';
import { MediaCipher, type Breach, type CipherOptions } from './host';
import type { CipherStats, FromWorker, ToWorker } from './messages';
import { KeyStore } from './key-store';
import { cipherSupport } from './support';
import { advance, bytesOf, frame, idle, until, vp9Key, type TestFrame } from './testing';
import { another, bench, living, material, page, STATS } from './testing-host';
import { fakeRtc, FakeWorker } from './testing-rtc';

const zeros = new Uint8Array(32);
const reported = page();
/** Столько сообщений у воркера, которому ещё ничего не поручали: `init` и `arm`. */
const QUIET = 2;

describe('что умеет движок', () => {
  it.each([
    [{}, { api: 'script', closedFailure: true }],
    [{ closedFailure: false }, { api: 'script', closedFailure: false }],
    [{ api: 'streams' }, { api: 'streams', closedFailure: true }],
    [
      { api: null, closedFailure: false },
      { api: null, closedFailure: false },
    ],
  ] as const)('%j → %j', (options, expected) => {
    fakeRtc(options);
    expect(cipherSupport()).toEqual(expected);
  });
  it('WebRTC нет вовсе — не умеет ничего', () => {
    vi.stubGlobal('RTCPeerConnection', undefined);
    expect(cipherSupport()).toEqual({ api: null, closedFailure: false });
  });
  it.each(['script', 'streams'] as const)('%s только у одного из концов — нечем шифровать', (api) => {
    for (const end of ['Sender', 'Receiver'] as const) {
      const web = fakeRtc({ api });
      for (const name of ['transform', 'createEncodedStreams'])
        Reflect.deleteProperty(web[end].prototype, name);
      expect(cipherSupport().api).toBeNull();
    }
  });
  it('соединение не создалось — на молчание конца не рассчитываем, даже если признак прочитан', () => {
    const { Connection } = fakeRtc();
    vi.stubGlobal(
      'RTCPeerConnection',
      class extends Connection {
        constructor(config: Record<string, unknown>) {
          super(config);
          throw new DOMException('x', 'UnknownError');
        }
      },
    );
    expect(cipherSupport()).toEqual({ api: 'script', closedFailure: false });
  });
});

describe('перехваты', () => {
  it('преобразование стоит на обеих сторонах сразу после addTransceiver и addTrack', () => {
    const { web, worker } = bench();
    const pc = web.connect();
    const camera = pc.addTransceiver(web.track('video'));
    const sender = pc.addTrack(web.track('audio'));
    const [, microphone] = pc.getTransceivers();
    for (const [end, role, media] of [
      [camera.sender, 'send', 'video'],
      [camera.receiver, 'receive', 'video'],
      [sender, 'send', 'audio'],
      [microphone!.receiver, 'receive', 'audio'],
    ] as const) {
      expect(web.transformOf(end)).toMatchObject({ worker: worker(), options: { role, media } });
    }
    expect(new Set(web.state.made.map(({ options }) => options.id)).size).toBe(4);
  });

  it('приёмник чужого описания покрыт ещё до конца применения; второй раз преобразование не ставится', async () => {
    const { web } = bench();
    const pc = web.connect();
    const applied = pc.setRemoteDescription({ type: 'offer', sdp: 'audio video' });
    expect(pc.getTransceivers().map(({ receiver }) => !!web.transformOf(receiver))).toEqual([true, true]);
    await applied;
    await pc.setRemoteDescription({ type: 'offer', sdp: '' });
    expect(web.state.made).toHaveLength(4);
  });

  it('перед применением своего описания покрыто и то, что появилось в обход', async () => {
    const { web } = bench();
    const pc = web.connect();
    const one = pc.sneak('video');
    const applied = pc.setLocalDescription();
    expect([one.sender, one.receiver].map((end) => !!web.transformOf(end))).toEqual([true, true]);
    await applied;
    expect(web.state.applied).toEqual(['local']);
  });

  it('чужое присваивание на покрытом конце не проходит и посчитано, на непокрытом — проходит', () => {
    const { web, cipher } = bench();
    const pc = web.connect();
    const { receiver, sender } = pc.addTransceiver('video');
    const ours = web.transformOf(receiver);
    (receiver as unknown as { transform: unknown }).transform = null;
    (sender as unknown as { transform: unknown }).transform = {};
    expect(web.transformOf(receiver)).toBe(ours);
    expect(web.transformOf(sender)).toBeTruthy();
    expect(cipher.foreignTransforms).toBe(2);
    const other = web.connect().sneak('video').receiver as unknown as { transform: unknown };
    other.transform = 'theirs';
    expect(web.transformOf(other)).toBe('theirs');
    expect(cipher.foreignTransforms).toBe(2);
  });

  it('настройка соединения — прежняя и с признаком закрытого отказа', () => {
    const { cipher } = bench();
    expect(cipher.rtcConfig({ iceTransportPolicy: 'relay' })).toEqual({
      iceTransportPolicy: 'relay',
      encodedInsertableStreams: true,
    });
  });

  it('старый путь: потоки уходят воркеру', () => {
    const { web, worker } = bench({ api: 'streams' });
    web.connect().addTransceiver('video');
    expect(
      worker()
        .of('streams')
        .map(({ role, media }) => [role, media]),
    ).toEqual([
      ['send', 'video'],
      ['receive', 'video'],
    ]);
  });

  describe('преобразование не встало', () => {
    it('там, где отказ закрыт самим движком, — событие, и соединение живёт', async () => {
      const { web, breaches } = bench();
      web.state.failTransform = ({ role }) => role === 'send';
      const pc = web.connect();
      const { sender } = pc.addTransceiver('audio');
      expect(breaches).toEqual([
        { type: 'uncovered', end: sender, role: 'send', media: 'audio', error: 'InvalidStateError' },
      ]);
      await pc.setLocalDescription();
      await pc.setRemoteDescription({ type: 'answer', sdp: '' });
      expect(breaches).toHaveLength(1);
    });

    it.each([
      ['движок открыт при отказе', { closedFailure: false }, { encodedInsertableStreams: true }],
      ['соединение создано без признака', { closedFailure: true }, {}],
    ])('%s — описания этого соединения дальше отклоняются, другого — нет', async (_, rtc, config) => {
      const { web, breaches } = bench(rtc);
      web.state.failTransform = true;
      const pc = web.connect(config);
      pc.addTransceiver('video');
      web.state.failTransform = false;
      expect(breaches).toHaveLength(2);
      await expect(pc.setLocalDescription()).rejects.toMatchObject({ name: 'OperationError' });
      await expect(pc.setRemoteDescription({ type: 'offer', sdp: 'video' })).rejects.toMatchObject({
        name: 'OperationError',
      });
      expect(web.state.applied).toEqual([]);
      await web.connect(config).setLocalDescription();
      expect(web.state.applied).toEqual(['local']);
    });

    it('преобразование не встало уже в самом setLocalDescription — оно и отклонено', async () => {
      const { web } = bench({ closedFailure: false });
      const pc = web.connect();
      pc.sneak('video');
      web.state.failTransform = true;
      await expect(pc.setLocalDescription()).rejects.toMatchObject({ name: 'OperationError' });
      expect(web.state.applied).toEqual([]);
    });

    it('движок промолчал, но преобразования на конце нет — это тоже «не встало»', () => {
      const { web, breaches, cipher } = bench();
      cipher.dispose();
      const setter = { configurable: true, get: () => null, set() {} };
      Object.defineProperty(web.Sender.prototype, 'transform', setter);
      const next = new MediaCipher({
        createWorker: () => new FakeWorker() as unknown as Worker,
        events: { breach: (what: Breach) => breaches.push(what) } as unknown as CipherOptions['events'],
      });
      living(next);
      next.install();
      web.connect().addTransceiver('video');
      expect(breaches).toMatchObject([{ type: 'uncovered', role: 'send', media: 'video' }]);
    });

    it('движок преобразований не умеет — не покрыт никто, и согласования нет', async () => {
      const { web, breaches } = bench({ api: null, closedFailure: false });
      const pc = web.connect();
      pc.addTransceiver('audio');
      expect(breaches).toHaveLength(2);
      await expect(pc.setLocalDescription()).rejects.toThrow();
    });
  });
});

describe('привязки', () => {
  it('уходят с номером конца; конец чужого соединения — uncovered, и воркеру не уходит ничего', () => {
    const { web, cipher, worker, breaches } = bench();
    const { sender, receiver } = web.connect().addTransceiver('video');
    cipher.bindSender(sender, KIND.screen);
    cipher.bindReceiver(receiver, 'a', KIND.camera, 'user', 's');
    cipher.unbindReceiver(receiver, 's');
    expect(worker().posted.slice(QUIET)).toEqual([
      { t: 'bind-sender', id: web.idOf(sender), kind: KIND.screen },
      { t: 'bind-receiver', id: web.idOf(receiver), identity: 'a', kind: KIND.camera, mode: 'user' },
      { t: 'unbind-receiver', id: web.idOf(receiver) },
    ]);
    const stranger = web.unseen().sneak('audio');
    cipher.bindReceiver(stranger.receiver as unknown as RTCRtpReceiver, 'a', KIND.microphone, 'user', 's');
    cipher.unbindReceiver(stranger.receiver as unknown as RTCRtpReceiver, 's');
    expect(worker().posted).toHaveLength(QUIET + 3);
    expect(breaches).toMatchObject([{ type: 'uncovered', role: 'receive', media: 'audio' }]);
  });

  it('SDK назвал приёмник раньше нашего обработчика track — конец покрыт тут же', () => {
    const { web, cipher, worker, breaches } = bench();
    const pc = web.connect();
    pc.addTransceiver('audio');
    const late = pc.sneak('video').receiver as unknown as RTCRtpReceiver;
    cipher.bindReceiver(late, 'a', KIND.camera, 'user', 's');
    expect(breaches).toEqual([]);
    expect(worker().of('bind-receiver')).toMatchObject([{ id: web.idOf(late) }]);
  });

  it('вид дорожки даёт вызывающий в миг появления отправителя; его ошибка SDK не достаётся', () => {
    const { web, cipher, worker } = bench();
    const pc = web.connect();
    const clone = web.track('video');
    cipher.resolveSender = (_, track) => (track === clone ? KIND.camera : null);
    const { sender } = pc.addTransceiver(clone);
    pc.addTransceiver(web.track('video'));
    pc.addTransceiver('video');
    const added = pc.addTrack(clone);
    expect(worker().of('bind-sender')).toEqual([
      { t: 'bind-sender', id: web.idOf(sender), kind: KIND.camera },
      { t: 'bind-sender', id: web.idOf(added), kind: KIND.camera },
    ]);
    cipher.resolveSender = () => {
      throw new Error('x');
    };
    expect(web.transformOf(pc.addTransceiver(clone).sender)).toBeTruthy();
    expect(reported).toHaveLength(1);
  });

  it('удержание: всем, одному, отпустить', () => {
    const { web, cipher, worker } = bench();
    const { receiver } = web.connect().addTransceiver('audio');
    cipher.setHold(580);
    cipher.setHold(0, receiver);
    cipher.releaseHold(receiver);
    const id = web.idOf(receiver);
    expect(worker().posted.slice(QUIET)).toEqual([
      { t: 'hold', ms: 580 },
      { t: 'hold', ms: 0, id },
      { t: 'release', id },
    ]);
  });

  it('закрытое соединение убирает свои концы — и у воркера', () => {
    const { web, worker } = bench();
    const pc = web.connect();
    const { sender, receiver } = pc.addTransceiver('video');
    pc.close();
    expect(worker().of('end')).toEqual([]);
    web.connect().addTransceiver('video');
    expect(
      worker()
        .of('end')
        .map(({ id }) => id),
    ).toEqual([web.idOf(sender), web.idOf(receiver)]);
  });
});

describe('ключ отправки', () => {
  it('поколение уходит один раз и только большим; копия вызывающего цела, своей нет', () => {
    const { cipher, worker } = bench();
    const key = material(3);
    expect(cipher.setSendKey(3, key)).toBe('sent');
    expect(hex(key)).toBe(hex(material(3)));
    key.fill(0);
    expect(cipher.setSendKey(3, material(4))).toBe('old');
    expect(cipher.setSendKey(2, material(2))).toBe('old');
    expect(cipher.setSendKey(4, material(4))).toBe('sent');
    expect(
      worker()
        .of('send-key')
        .map((one) => [one.generation, hex(one.key)]),
    ).toEqual([
      [3, hex(material(3))],
      [4, hex(material(4))],
    ]);
  });

  it('своя копия ключа отправки затёрта сразу после отправки', () => {
    const { cipher, worker } = bench();
    const seen: Uint8Array[] = [];
    const post = worker().postMessage.bind(worker());
    worker().postMessage = (message) => {
      if (message.t === 'send-key') seen.push(message.key);
      post(message);
    };
    const mine = material(1);
    cipher.setSendKey(1, mine);
    expect(seen[0]).not.toBe(mine);
    expect(hex(seen[0]!)).toBe(hex(zeros));
    expect(hex(worker().of('send-key')[0]!.key)).toBe(hex(material(1)));
  });

  it('негодное — ошибка до любой работы: нули, длина, поколение; счётчик поколений не сдвинут', () => {
    const { cipher, worker, log } = bench();
    for (const act of [
      () => cipher.setSendKey(1, zeros),
      () => cipher.setSendKey(1, new Uint8Array(31).fill(1)),
      () => cipher.setSendKey(1.5, material(1)),
      () => cipher.setSendKey(-1, material(1)),
      () => cipher.setSendKey(2 ** 32, material(1)),
      () => cipher.addReceiveKey('a', 1, zeros),
      () => cipher.addReceiveKey('a', 1, new Uint8Array(33).fill(1)),
      () => cipher.addReceiveKey('a', NaN, material(1)),
      () => cipher.expireSendKeys(-1, 0),
      () => cipher.expireSendKeys(1.5, 0),
      () => cipher.expireSendKeys(2 ** 32, 0),
    ])
      expect(act).toThrow(RangeError);
    expect(worker().posted.map(({ t }) => t)).toEqual(['init', 'arm']);
    expect(log).toEqual([]);
    expect(cipher.setSendKey(1, material(1))).toBe('sent');
    cipher.addReceiveKey('a', 1, material(1));
    expect(worker().posted.map(({ t }) => t)).toEqual(['init', 'arm', 'send-key', 'receive-key']);
  });

  it('просьба ключевого кадра и предел перехода уходят; миг, который не число, — уже наступившим', () => {
    const { cipher, worker } = bench();
    cipher.requestKeyFrame();
    cipher.expireSendKeys(3, 100);
    cipher.expireSendKeys(4, NaN);
    cipher.expireSendKeys(5, (() => 0) as unknown as number); // такого не скопировал бы и сам postMessage
    expect(worker().posted.slice(QUIET)).toEqual([
      { t: 'send-key-frame' },
      { t: 'send-expire', upTo: 3, at: 100 },
      { t: 'send-expire', upTo: 4, at: Number.NEGATIVE_INFINITY },
      { t: 'send-expire', upTo: 5, at: Number.NEGATIVE_INFINITY },
    ]);
  });

  it('пределов у страницы не больше, чем ещё не наступивших, — сколько бы ключей ни сменилось', async () => {
    const { cipher, worker, die } = bench();
    for (let generation = 1; generation <= 500; generation++) {
      cipher.setSendKey(generation, material(generation));
      cipher.expireSendKeys(generation - 1, performance.now() + 2000);
      await advance(1000);
    }
    die();
    const { expires } = worker().of('arm')[0]!;
    expect(expires.length).toBeLessThanOrEqual(3);
    expect(expires.at(-1)!.upTo).toBe(499);
  });

  describe('байты ключа отправки — один раз за жизнь страницы', () => {
    it('те же байты под другим поколением не уходят; отказ ничего не меняет', () => {
      const { cipher, worker } = bench();
      expect(cipher.setSendKey(1, material(1))).toBe('sent');
      expect(cipher.setSendKey(2, material(1))).toBe('reused');
      expect(worker().of('send-key')).toHaveLength(1);
      expect(cipher.setSendKey(2, material(2))).toBe('sent');
      // Сначала — поколение: прежнее остаётся прежним, какими бы ни были байты.
      expect(cipher.setSendKey(2, material(2))).toBe('old');
      expect(cipher.setSendKey(2, material(3))).toBe('old');
      expect(cipher.setSendKey(3, material(3))).toBe('sent');
    });

    it('помнит их страница, а не воркер и не экземпляр', () => {
      const { cipher, die } = bench();
      cipher.setSendKey(1, material(1));
      die();
      expect(cipher.setSendKey(2, material(1))).toBe('reused');
      cipher.dispose();
      const next = another();
      expect(next.cipher.setSendKey(1, material(1))).toBe('reused');
      expect(next.cipher.setSendKey(1, material(2))).toBe('sent');
      expect(next.worker().of('send-key')).toHaveLength(1);
    });

    it('ключ помечен до того, как ушёл: воркер его не принял — второй раз он всё равно не уйдёт', () => {
      const { cipher, worker } = bench();
      const post = worker().postMessage.bind(worker());
      worker().postMessage = () => {
        throw new DOMException('x', 'DataCloneError');
      };
      expect(() => cipher.setSendKey(1, material(1))).toThrow();
      worker().postMessage = post;
      expect(cipher.setSendKey(2, material(1))).toBe('reused');
    });

    it('ключ, который никуда не ушёл, не помечен: воркера не было, поколение прежнее', () => {
      const { cipher, die, worker } = bench();
      cipher.setSendKey(5, material(5));
      expect(cipher.setSendKey(5, material(6))).toBe('old');
      expect(cipher.setSendKey(6, material(6))).toBe('sent');
      for (let i = 0; i < 3; i++) die();
      worker().onerror!();
      expect(cipher.setSendKey(7, material(7))).toBe('off');
      const next = another();
      expect(next.cipher.setSendKey(1, material(7))).toBe('sent');
    });
  });

  it.each(['init', 'arm', 'send-key', 'send-expire', 'unknown'] as const)(
    'воркер не применил %s и отправку остановил — страница об этом знает',
    (about) => {
      const { worker, breaches } = bench();
      worker().say({ t: 'failed', about });
      expect(breaches).toEqual([{ type: 'control', about }]);
    },
  );

  it('воркер не применил сообщение отправки — breach control, один на воркер; о приёме — молча', () => {
    const { worker, breaches, die, cipher } = bench();
    worker().say({ t: 'failed', about: 'receive-key' });
    worker().say({ t: 'failed', about: 'bind-receiver' });
    expect(breaches).toEqual([]);
    worker().say({ t: 'failed', about: 'send-expire' });
    worker().say({ t: 'failed', about: 'unknown' });
    expect(breaches).toEqual([{ type: 'control', about: 'send-expire' }]);
    die();
    cipher.setSendKey(1, material(1));
    cipher.setSendKey(2, material(2));
    worker().say({ t: 'send-key-set', generation: 1, ok: false });
    worker().say({ t: 'send-key-set', generation: 2, ok: true });
    expect(breaches).toHaveLength(1);
    worker().say({ t: 'send-key-set', generation: 2, ok: false });
    expect(breaches[1]).toEqual({ type: 'control', about: 'send-key' });
  });
});

describe('часы воркера — его собственные', () => {
  const terms = { silentAt: 2000, dropAt: null };

  it('до ready мигов не уходит никаких; после — одно arm, и пустое тоже', () => {
    const web = fakeRtc();
    const workers: FakeWorker[] = [];
    const cipher = living(
      new MediaCipher({
        createWorker: () => {
          const worker = new FakeWorker();
          worker.ahead = 300;
          workers.push(worker);
          return worker as unknown as Worker;
        },
        events: { restarted() {}, breach() {} } as unknown as CipherOptions['events'],
      }),
    );
    cipher.install();
    web.connect().addTransceiver('video');
    cipher.expireSendKeys(3, 1000);
    cipher.setReceiveKeyTimes('a', 1, terms);
    cipher.setReceiveKeyTimes('a', 2, { silentAt: null, dropAt: 2100 });
    cipher.addReceiveKey('a', 1, material(1));
    const [first] = workers;
    expect(JSON.stringify(first!.posted)).not.toMatch(/"(at|silentAt|dropAt)"/);
    first!.say({ t: 'ready' });
    expect(first!.of('arm')).toEqual([
      {
        t: 'arm',
        expires: [{ upTo: 3, at: 700 }],
        terms: [
          { identity: 'a', generation: 1, silentAt: 1700, dropAt: null },
          { identity: 'a', generation: 2, silentAt: null, dropAt: 1800 },
        ],
      },
    ]);
    first!.onerror!();
    // У нового воркера часы свои.
    workers[1]!.ahead = -50;
    expect(workers[1]!.of('arm')).toEqual([]);
    workers[1]!.say({ t: 'ready' });
    expect(workers[1]!.of('arm')).toMatchObject([
      { expires: [{ upTo: 3, at: 1050 }], terms: [{ silentAt: 2050 }, { dropAt: 2150 }] },
    ]);
    const quiet = another();
    expect(quiet.worker().of('arm')).toEqual([{ t: 'arm', expires: [], terms: [] }]);
  });

  it('разницу уточняет каждое сообщение с показанием часов; сомнение решается в пользу раннего мига', async () => {
    const { cipher, worker, log } = bench();
    /** Сообщение, которое шло `late` мс. */
    const late = (ms: number) => {
      worker().ahead = 1000 + ms;
      worker().say({ t: 'tops', tops: [], floors: [] });
    };
    // Первое слово воркера было при нулевой разнице; пусть теперь его часы отстают на 1000.
    worker().onerror!();
    worker().ahead = 1040;
    worker().say({ t: 'ready' });
    cipher.expireSendKeys(1, 5000);
    late(3);
    cipher.expireSendKeys(2, 6000);
    late(700);
    cipher.setReceiveKeyTimes('a', 1, terms);
    expect(worker().of('send-expire')).toEqual([
      { t: 'send-expire', upTo: 1, at: 3960 },
      { t: 'send-expire', upTo: 2, at: 4997 },
    ]);
    expect(worker().of('key-times')).toEqual([
      { t: 'key-times', identity: 'a', generation: 1, silentAt: 997, dropAt: null },
    ]);
    await advance(2000);
    log.length = 0;
    worker().say({ t: 'first-open', identity: 'a', generation: 1, at: 500 });
    worker().say({ t: 'first-open', identity: 'a', generation: 2, at: 999 });
    expect(log).toEqual([
      ['firstOpen', 'a', 1, 1503],
      ['firstOpen', 'a', 2, 2000],
    ]);
  });

  it('срок ключа, который не число, — уже наступивший, и воркеру уходит таким же', () => {
    const { cipher, worker } = bench();
    worker().ahead = 100;
    cipher.setReceiveKeyTimes('a', 1, { silentAt: '9e99' as unknown as number, dropAt: NaN });
    expect(worker().of('key-times')).toEqual([
      {
        t: 'key-times',
        identity: 'a',
        generation: 1,
        silentAt: Number.NEGATIVE_INFINITY,
        dropAt: Number.NEGATIVE_INFINITY,
      },
    ]);
  });
});

describe('события воркера', () => {
  it('доходят до вызывающего; ошибка его обработчика слой не роняет', async () => {
    const { worker, log, cipher } = bench();
    await advance(10);
    worker().say({ t: 'rotate', generation: 1 });
    worker().say({ t: 'first-open', identity: 'a', generation: 1, at: 5 });
    worker().say({ t: 'no-key', identity: 'a', kid: 7 });
    expect(log).toEqual([
      ['rotate', 1],
      ['firstOpen', 'a', 1, 5],
      ['noKey', 'a', 7],
    ]);
    log.push = () => {
      throw new Error('x');
    };
    worker().say({ t: 'rotate', generation: 2 });
    expect(reported).toHaveLength(1);
    cipher.requestKeyFrame();
    expect(worker().of('send-key-frame')).toHaveLength(1);
  });

  it('о прежнем устройстве после forget не приходит ничего, пока воркер не подтвердил', async () => {
    const { worker, log, cipher, die } = bench();
    await advance(10);
    cipher.addReceiveKey('a', 5, material(5));
    cipher.forget('a');
    cipher.addReceiveKey('a', 1, material(1));
    const old: Parameters<FakeWorker['say']>[0][] = [
      { t: 'first-open', identity: 'a', generation: 5, at: 0 },
      { t: 'exhausted', identity: 'a', generation: 1 },
      { t: 'no-key', identity: 'a', kid: 5 },
      { t: 'receive-key-set', identity: 'a', generation: 1, ok: false },
      {
        t: 'tops',
        tops: [{ identity: 'a', generation: 1, top: 900 }],
        floors: [{ identity: 'a', kind: KIND.camera, generation: 5, counter: 9 }],
      },
    ];
    for (const message of old) worker().say(message);
    expect(log).toEqual([]);
    worker().say({ t: 'forgotten', identity: 'a' });
    worker().say({ t: 'first-open', identity: 'a', generation: 1, at: 3 });
    expect(log).toEqual([['firstOpen', 'a', 1, 3]]);
    die();
    expect(worker().of('init')[0]!.floors).toEqual([]);
    expect(worker().of('receive-key')).toEqual([
      { t: 'receive-key', identity: 'a', generation: 1, key: material(1) },
    ]);
  });

  it('снимали дважды — события пойдут после второго подтверждения; у нового воркера прежних нет', async () => {
    const { worker, log, cipher, die } = bench();
    await advance(10);
    const open = (at: number) => worker().say({ t: 'first-open', identity: 'a', generation: 1, at });
    cipher.forget('a');
    cipher.forget('a');
    worker().say({ t: 'forgotten', identity: 'a' });
    open(1);
    expect(log).toEqual([]);
    worker().say({ t: 'forgotten', identity: 'a' });
    open(2);
    cipher.forget('a');
    die();
    open(3);
    expect(log).toEqual([['firstOpen', 'a', 1, 2], ['restarted'], ['firstOpen', 'a', 1, 3]]);
  });
});

describe('воркер умер', () => {
  it('новый: преобразования, привязки, удержание и ключи приёма — заново, ключ отправки — нет', () => {
    const { web, cipher, workers, worker, log, die } = bench({}, { holdMs: 100 });
    const { sender, receiver } = web.connect().addTransceiver('video');
    const sound = web.connect().addTransceiver('audio').receiver;
    cipher.setHold(580);
    cipher.setHold(0, sound);
    cipher.setSendKey(1, material(1));
    cipher.bindSender(sender, KIND.camera);
    cipher.bindReceiver(receiver, 'a', KIND.camera, 'user', 's');
    cipher.bindReceiver(sound, 'a', KIND.microphone, 'user', 's');
    cipher.unbindReceiver(sound, 's');
    cipher.addReceiveKey('a', 1, material(1));
    cipher.addReceiveKey('a', 2, material(2));
    cipher.silenceReceiveKey('a', 1, true);
    cipher.setReceiveKeyTimes('a', 2, { silentAt: 1e15, dropAt: 2e15 });
    cipher.addReceiveKey('b', 7, material(7));
    cipher.removeReceiveKey('b', 7);
    worker().say({
      t: 'tops',
      tops: [{ identity: 'a', generation: 1, top: 70 }],
      floors: [{ identity: 'a', kind: KIND.camera, generation: 1, counter: 70 }],
    });
    const start = MediaCipher.clock();
    cipher.expireSendKeys(1, start + 500);
    cipher.expireSendKeys(3, start + 900);
    cipher.expireSendKeys(2, start + 950); // лишний: предел 3 наступит раньше и покрывает поколение 2
    die();
    expect(workers).toHaveLength(2);
    expect(workers[0]!.terminated).toBe(true);
    expect(log).toEqual([['restarted']]);
    for (const end of [sender, receiver, sound]) expect(web.transformOf(end)!.worker).toBe(worker());

    const { posted } = worker();
    expect(posted[0]).toEqual({
      t: 'init',
      holdMs: 580,
      order: { audio: 'count', video: 'count' },
      floors: [{ identity: 'a', kind: KIND.camera, generation: 1, counter: 70 }],
    });
    expect(worker().of('arm')).toEqual([
      {
        t: 'arm',
        expires: [
          { upTo: 1, at: start + 500 },
          { upTo: 3, at: start + 900 },
        ],
        terms: [{ identity: 'a', generation: 2, silentAt: 1e15, dropAt: 2e15 }],
      },
    ]);
    expect(worker().of('send-key')).toEqual([]);
    expect(worker().of('receive-key')).toEqual([
      { t: 'receive-key', identity: 'a', generation: 1, key: material(1), floor: 70, silent: true },
      { t: 'receive-key', identity: 'a', generation: 2, key: material(2) },
    ]);
    expect(worker().of('key-times')).toEqual([]);
    expect(worker().of('bind-sender')).toEqual([
      { t: 'bind-sender', id: web.idOf(sender), kind: KIND.camera },
    ]);
    expect(worker().of('bind-receiver')).toMatchObject([{ id: web.idOf(receiver), identity: 'a' }]);
    expect(worker().of('hold')).toEqual([{ t: 'hold', ms: 0, id: web.idOf(sound) }]);
    expect(worker().of('key-frame')).toEqual([{ t: 'key-frame', id: web.idOf(receiver) }]);
  });

  it('предел, который покрыл прежние, один и остаётся; удержание для всех снимает отдельные', () => {
    const { web, cipher, worker, die } = bench();
    const { receiver } = web.connect().addTransceiver('audio');
    cipher.expireSendKeys(1, 500);
    cipher.expireSendKeys(2, 600);
    cipher.expireSendKeys(3, NaN);
    cipher.setHold(0, receiver);
    cipher.setHold(580);
    die();
    expect(worker().of('init')).toMatchObject([{ holdMs: 580 }]);
    expect(worker().of('arm')).toMatchObject([{ expires: [{ upTo: 3, at: Number.NEGATIVE_INFINITY }] }]);
    expect(worker().of('hold')).toEqual([]);
  });

  it('прежнее поколение новому воркеру не уходит, следующее — уходит, и с ним просьба ключевого кадра', () => {
    const { cipher, worker, die } = bench();
    cipher.setSendKey(5, material(5));
    expect(worker().of('send-key-frame')).toHaveLength(0);
    die();
    expect(cipher.setSendKey(5, material(5))).toBe('old');
    expect(worker().of('send-key')).toEqual([]);
    expect(cipher.setSendKey(6, material(6))).toBe('sent');
    expect(cipher.setSendKey(7, material(7))).toBe('sent');
    expect(
      worker()
        .posted.slice(QUIET)
        .map(({ t }) => t),
    ).toEqual(['send-key', 'send-key-frame', 'send-key']);
  });

  it('граница окна не опускается: два перезапуска без tops; меньшая вершина её не трогает', () => {
    const { cipher, worker, die } = bench();
    cipher.addReceiveKey('a', 1, material(1));
    const top = (value: number) =>
      worker().say({ t: 'tops', tops: [{ identity: 'a', generation: 1, top: value }], floors: [] });
    const floor = () => worker().of('receive-key')[0]!.floor;
    top(300);
    die();
    expect(floor()).toBe(300);
    die();
    expect(floor()).toBe(300);
    top(20);
    die();
    expect(floor()).toBe(300);
  });

  it('граница порядка тоже не опускается', () => {
    const { worker, die } = bench();
    const floor = (generation: number, counter: number) =>
      worker().say({
        t: 'tops',
        tops: [],
        floors: [{ identity: 'a', kind: KIND.screen, generation, counter }],
      });
    floor(2, 5);
    floor(1, 900);
    floor(2, 3);
    die();
    expect(worker().of('init')[0]!.floors).toEqual([
      { identity: 'a', kind: KIND.screen, generation: 2, counter: 5 },
    ]);
  });

  it('не дошедшее до нового воркера от прежнего не действует', () => {
    const { workers, log, die } = bench();
    die();
    log.length = 0;
    workers[0]!.onmessage?.({ data: { t: 'rotate', generation: 1 } });
    workers[0]!.onerror?.();
    expect(log).toEqual([]);
    expect(workers).toHaveLength(2);
  });

  it('три перезапуска за минуту — можно, четвёртый — worker-lost; дальше новые концы не покрыты', async () => {
    const { web, workers, die, breaches, cipher, worker, log } = bench();
    for (let i = 0; i < 3; i++) die();
    expect(workers).toHaveLength(4);
    expect(breaches).toEqual([]);
    worker().onerror!();
    expect(breaches).toEqual([{ type: 'worker-lost' }]);
    expect(workers).toHaveLength(4);
    expect(log.filter(([name]) => name === 'restarted')).toHaveLength(3);
    web.connect().addTransceiver('video');
    expect(breaches.slice(1)).toMatchObject([{ type: 'uncovered' }, { type: 'uncovered' }]);
    expect(cipher.setSendKey(9, material(9))).toBe('off');
    await expect(cipher.stats()).rejects.toThrow();
  });

  it('минута — ровно минута: на её исходе прежние смерти уже не в счёт', async () => {
    for (const [ms, lost] of [
      [53_999, [{ type: 'worker-lost' }]],
      [54_000, []],
    ] as const) {
      const { worker, die, breaches } = bench();
      // Первые две — в один миг, третья — через три секунды, и ещё три ушли на её паузу.
      for (let i = 0; i < 3; i++) die();
      await advance(ms);
      worker().onerror!();
      expect(breaches).toEqual(lost);
    }
  });

  it('worker-lost: остановлены все концы открытых соединений, как после конца сеанса; закрытых — не тронуты', async () => {
    for (const api of ['script', 'streams'] as const) {
      const { web, die, worker, breaches, cipher } = bench({ api });
      const [open, gone] = [web.connect(), web.connect()];
      const track = web.track('video');
      const [one, two] = [open, gone].map((pc) => pc.addTransceiver(track));
      gone.close();
      cipher.bindReceiver(one!.receiver, 'a', KIND.camera, 'user', 's');
      if (api === 'script') for (let i = 0; i < 3; i++) die();
      worker().onerror!();
      expect(breaches).toEqual([{ type: 'worker-lost' }]);
      expect([web.replaced(one!.sender), web.replaced(two!.sender)]).toEqual([[null], []]);
      expect([one!.receiver.track.enabled, two!.receiver.track.enabled]).toEqual([false, true]);
      expect(track.enabled).toBe(true);
      await expect(one!.sender.replaceTrack(track)).rejects.toThrow('stopped');
      // Приёмник снова кому-то нужен — а открывать его нечем.
      cipher.bindReceiver(one!.receiver, 'b', KIND.camera, 'user', 's');
      expect(one!.receiver.track.enabled).toBe(false);
    }
  });

  it('перезапуски реже — не предел', async () => {
    const { workers, die, breaches } = bench();
    for (let i = 0; i < 6; i++) {
      die();
      await advance(21_000);
    }
    expect(workers).toHaveLength(7);
    expect(breaches).toEqual([]);
  });

  describe('перезапуск считается состоявшимся, когда новый воркер поднялся и знает сроки', () => {
    it('до этого события нет, и ключ отправки ему не отдают; байты ключа при этом не потрачены', () => {
      const seen: unknown[] = [];
      const { cipher, worker, log } = bench(
        {},
        { events: { restarted: () => seen.push(cipher.setSendKey(2, material(2))) } as never },
      );
      cipher.setSendKey(1, material(1));
      worker().onerror!();
      expect(worker().of('init')).toHaveLength(1);
      expect(cipher.setSendKey(2, material(2))).toBe('off');
      expect(seen).toEqual([]);
      worker().say({ t: 'ready' });
      expect(seen).toEqual(['sent']);
      expect(worker().posted.map(({ t }) => t)).toEqual(['init', 'arm', 'send-key', 'send-key-frame']);
      worker().say({ t: 'ready' });
      expect(seen).toHaveLength(1);
      expect(log).toEqual([]);
    });

    it('не поднялся — попытка потрачена, сказать нечего; вторая через секунду, третья через три', async () => {
      const { workers, worker, breaches, log } = bench();
      worker().onerror!();
      const steps = [
        [9999, 2],
        [1, 2], // срок вышел: вторая попытка — через секунду
        [999, 2],
        [1, 3],
        [10_000, 3], // третья — через три
        [2999, 3],
        [1, 4],
        [9999, 4],
      ];
      for (const [ms, count] of steps) {
        await advance(ms!);
        expect([ms, workers.length]).toEqual([ms, count]);
      }
      expect(breaches).toEqual([]);
      await advance(1);
      expect(breaches).toEqual([{ type: 'worker-lost' }]);
      await advance(60_000);
      expect(workers).toHaveLength(4);
      expect(log).toEqual([]);
    });
  });

  describe('воркера ещё нет, и новый — после паузы', () => {
    /** Прежний умер дважды: до следующего — секунда. */
    function paused(createWorker?: () => FakeWorker, rtc = {}) {
      const all = bench(rtc, {}, createWorker);
      const pc = all.web.connect();
      const old = pc.addTransceiver('audio');
      all.die();
      all.worker().onerror!();
      expect(all.workers).toHaveLength(2);
      return { ...all, pc, old };
    }

    /** Движок, который собирает преобразование и на умершем воркере, — и тот, который этого не умеет. */
    const ENGINES = [
      ['движок берёт и умерший воркер', { closedFailure: true }],
      ['движок умершего воркера не берёт', { closedFailure: false }],
    ] as const;

    it.each(ENGINES)('%s: новый конец закрыт сразу, а с новым воркером — его', async (_, rtc) => {
      const { web, pc, workers, worker, cipher, breaches } = paused(undefined, rtc);
      const dead = worker();
      const { sender, receiver } = pc.addTransceiver('video');
      const quiet = pc.addTransceiver('audio').receiver;
      quiet.track.enabled = false;
      // Преобразования нет — открытого всё равно не показать: приёмник выключен, пока оно не встанет.
      const closed = (end: RTCRtpReceiver) => (rtc.closedFailure ? web.transformOf(end)!.worker : null);
      for (const end of [receiver, quiet]) expect(closed(end)).toBe(rtc.closedFailure ? dead : null);
      expect(receiver.track.enabled).toBe(rtc.closedFailure);
      cipher.bindSender(sender, KIND.camera);
      cipher.bindReceiver(receiver, 'a', KIND.camera, 'user', 's');
      cipher.addReceiveKey('a', 1, material(1));
      expect(receiver.track.enabled).toBe(rtc.closedFailure);
      const done: string[] = [];
      void pc.setLocalDescription({ type: 'offer', sdp: '' }).then(() => done.push('local'));
      void pc.setRemoteDescription({ type: 'offer', sdp: 'audio' }).then(() => done.push('remote'));
      await advance(999);
      expect([done, web.state.applied, workers.length]).toEqual([[], [], 2]);
      await advance(1);
      expect(done).toEqual(['local', 'remote']);
      expect(workers).toHaveLength(3);
      for (const one of pc.getTransceivers())
        for (const end of [one.sender, one.receiver]) expect(web.transformOf(end)!.worker).toBe(worker());
      expect(worker().of('bind-sender')).toEqual([
        { t: 'bind-sender', id: web.idOf(sender), kind: KIND.camera },
      ]);
      expect(worker().of('bind-receiver')).toMatchObject([{ id: web.idOf(receiver), identity: 'a' }]);
      expect(worker().of('receive-key')).toHaveLength(1);
      expect([receiver.track.enabled, quiet.track.enabled]).toEqual([true, false]);
      expect(web.replaced(sender)).toEqual([]);
      expect(breaches).toEqual([]);
    });

    it.each(ENGINES)('%s: описание уже применялось — приёмник закрыт в самом событии `track`', (_, rtc) => {
      const { web, pc, worker, breaches } = paused(undefined, rtc);
      const late = pc.sneak('video');
      pc.give(late, 's');
      expect(web.transformOf(late.receiver)?.worker ?? null).toBe(rtc.closedFailure ? worker() : null);
      expect(late.receiver.track!.enabled).toBe(rtc.closedFailure);
      expect(breaches).toEqual([]);
    });

    it.each([
      [...ENGINES[0], ['local'], ['worker-lost']],
      [...ENGINES[1], [], ['uncovered', 'uncovered', 'worker-lost']],
    ] as const)('%s, а нового так и не стало — остановлены все', async (_, rtc, applied, events) => {
      let left = 2;
      const createWorker = () => {
        if (left-- === 0) throw new Error('x');
        return new FakeWorker();
      };
      const { web, pc, old, breaches, cipher } = paused(createWorker, rtc);
      const { sender, receiver } = pc.addTransceiver(web.track('video'));
      const answer = pc.setLocalDescription().then(
        () => 'applied',
        (error: Error) => error.message,
      );
      await advance(1000);
      expect(await answer).toMatch(applied.length ? 'applied' : 'not covered');
      expect(web.state.applied).toEqual(applied);
      expect(breaches.map(({ type }) => type)).toEqual(events);
      expect([web.replaced(sender), web.replaced(old.sender)]).toEqual([[null], [null]]);
      // Привязка, сказанная позже, его не включает.
      cipher.bindReceiver(receiver, 'a', KIND.camera, 'user', 's');
      expect([receiver.track.enabled, old.receiver.track.enabled]).toEqual([false, false]);
    });

    it('новый воркер есть, а преобразование на него не встало — остановлен и прежний конец, и новый', async () => {
      const { web, pc, old, breaches, worker } = paused();
      const { sender, receiver } = pc.addTransceiver(web.track('video'));
      web.state.failTransform = true;
      await advance(1000);
      expect([web.replaced(sender), web.replaced(old.sender)]).toEqual([[null], [null]]);
      expect([receiver.track.enabled, old.receiver.track.enabled]).toEqual([false, false]);
      expect(breaches).toHaveLength(4);
      // О каждом — по разу на воркер; то, что воркеров больше не будет, об остановленных не добавляет ничего.
      worker().onerror!();
      await advance(3000);
      worker().onerror!();
      expect(breaches.map(({ type }) => type)).toEqual([
        ...Array<string>(8).fill('uncovered'),
        'worker-lost',
      ]);
    });

    it.each(ENGINES)('%s: дождавшийся нового воркера больше не ждёт', async (_, rtc) => {
      const { pc, worker, breaches } = paused(undefined, rtc);
      pc.addTransceiver('video');
      await advance(1000);
      worker().onerror!();
      await advance(3000);
      worker().onerror!();
      expect(breaches).toEqual([{ type: 'worker-lost' }]);
    });

    it('остановлен совсем — следующий воркер его не возвращает, и новая привязка тоже', async () => {
      const { web, pc, cipher, worker, breaches } = paused();
      const { receiver } = pc.addTransceiver('video');
      web.state.failTransform = true;
      await advance(1000);
      expect(breaches).toHaveLength(4);
      web.state.failTransform = false;
      worker().onerror!();
      await advance(3000);
      cipher.bindReceiver(receiver, 'a', KIND.camera, 'user', 's');
      expect(receiver.track.enabled).toBe(false);
    });

    it.each(ENGINES)(
      '%s: соединение закрыли, не дождавшись, — о его концах сказать нечего',
      async (_, rtc) => {
        const { web, pc, breaches, worker, workers } = paused(undefined, rtc);
        const { sender, receiver } = pc.addTransceiver(web.track('video'));
        const wish = receiver.track.enabled;
        pc.close();
        await advance(1000);
        worker().onerror!();
        await advance(3000);
        worker().onerror!();
        expect(workers).toHaveLength(4);
        expect(breaches).toEqual([{ type: 'worker-lost' }]);
        expect(web.replaced(sender)).toEqual([]);
        expect(receiver.track.enabled).toBe(wish);
      },
    );

    it('описание с другой стороны, пришедшее в паузе, — тоже без H.264, с которым шифр не работает', async () => {
      const { web, pc } = paused();
      const sdp = (types: string) =>
        [
          'v=0',
          `m=video 9 UDP/TLS/RTP/SAVPF ${types}`,
          'a=rtpmap:96 VP8/90000',
          'a=rtpmap:97 H264/90000',
          'a=fmtp:97 packetization-mode=0',
          '',
        ].join('\r\n');
      void pc.setRemoteDescription({ type: 'offer', sdp: sdp('97 96') });
      expect(web.state.remote).toEqual([]);
      await advance(1000);
      const [[given]] = web.state.remote as [[{ sdp: string }]];
      expect(given.sdp.split('\r\n')[1]).toBe('m=video 9 UDP/TLS/RTP/SAVPF 96');
    });

    it('сеанс кончился — ждать нечего: описание отклонено, воркера не будет', async () => {
      const { web, pc, workers, cipher } = paused();
      const { sender } = pc.addTransceiver(web.track('video'));
      const applied = expect(pc.setRemoteDescription({ type: 'offer', sdp: '' })).rejects.toThrow(
        'not covered',
      );
      cipher.dispose();
      await applied;
      expect(web.replaced(sender)).toEqual([null]);
      expect(vi.getTimerCount()).toBe(0);
      await advance(5000);
      expect(workers).toHaveLength(2);
    });

    it('спросить счётчики не у кого', async () => {
      const { cipher } = paused();
      await expect(cipher.stats()).rejects.toThrow('no worker');
    });
  });

  it('на старом пути нового воркера нет: потоки ушли с прежним', () => {
    const { workers, worker, breaches, log } = bench({ api: 'streams' });
    worker().onerror!();
    expect(breaches).toEqual([{ type: 'worker-lost' }]);
    expect(workers).toHaveLength(1);
    expect(log).toEqual([]);
  });

  it('новый воркер не создался — worker-lost, без исключения наружу', () => {
    let first = true;
    const { breaches, worker } = bench({}, {}, () => {
      if (!first) throw new Error('x');
      first = false;
      return new FakeWorker();
    });
    worker().onmessageerror!();
    expect(breaches).toEqual([{ type: 'worker-lost' }]);
  });
  it('новый воркер не принял первого же сообщения — тоже, и остановлен', () => {
    let first = true;
    const { breaches, worker, workers } = bench({}, {}, () => {
      const one = new FakeWorker();
      if (!first)
        one.postMessage = () => {
          throw new Error('x');
        };
      first = false;
      return one;
    });
    worker().onerror!();
    expect(breaches).toEqual([{ type: 'worker-lost' }]);
    expect(workers.map(({ terminated }) => terminated)).toEqual([true, true]);
  });

  it('преобразование на новый воркер не встало — uncovered', () => {
    const { web, worker, breaches } = bench();
    web.connect().addTransceiver('video');
    web.state.failTransform = ({ role }) => role === 'receive';
    worker().onerror!();
    expect(breaches).toMatchObject([{ type: 'uncovered', role: 'receive', media: 'video' }]);
  });

  it('событие последнее, если обработчик в нём же закончил сеанс', () => {
    const seen: unknown[] = [];
    const { web, cipher } = bench({}, {
      events: {
        breach: ({ type }: Breach) => {
          seen.push(type);
          cipher.dispose();
        },
      },
    } as never);
    web.state.failTransform = true;
    web.connect().addTransceiver('video');
    expect(seen).toEqual(['uncovered']);
  });

  describe('молчание', () => {
    it('ответ stats приходит вызывающему', async () => {
      const { cipher, worker } = bench();
      const asked = cipher.stats();
      const { request } = worker().of('stats')[0]!;
      worker().say({ t: 'stats', request, stats: { ...STATS, generation: 4 } });
      expect(await asked).toMatchObject({ generation: 4 });
    });

    it('нет ответа 3 с — новый воркер; прежний вопрос отклонён', async () => {
      const { cipher, workers } = bench();
      const asked = cipher.stats();
      const lost = expect(asked).rejects.toThrow();
      await advance(2999);
      expect(workers).toHaveLength(1);
      await advance(1);
      expect(workers).toHaveLength(2);
      await lost;
    });

    it('таймер опоздал вместе со страницей (сон, замерший поток) — о воркере он не говорит ничего', async () => {
      const { cipher, workers, worker } = bench();
      const asked = cipher.stats();
      const real = performance.now.bind(performance);
      const jump = vi.spyOn(performance, 'now').mockImplementation(() => real() + 60_000);
      await advance(3000);
      expect(workers).toHaveLength(1);
      worker().say({ t: 'stats', request: worker().of('stats')[0]!.request, stats: STATS });
      await asked;
      jump.mockRestore();
    });

    it('воркер ещё поднимается — срок ответа не идёт; не поднялся за 10 с — новый', async () => {
      const { cipher, workers, worker } = bench();
      worker().onerror!(); // новый воркер, `ready` от него нет
      expect(workers).toHaveLength(2);
      const asked = cipher.stats();
      const lost = expect(asked).rejects.toThrow();
      await advance(9999);
      expect(workers).toHaveLength(2);
      await advance(1);
      await lost;
      await advance(1000);
      expect(workers).toHaveLength(3);
      worker().say({ t: 'ready' });
      await advance(60_000);
      expect(workers).toHaveLength(3);
    });

    it('вопрос задан до того, как воркер поднялся: срок пошёл с его начала', async () => {
      const { cipher, workers, worker } = bench();
      worker().onerror!();
      const lost = expect(cipher.stats()).rejects.toThrow();
      await advance(9000);
      worker().say({ t: 'ready' });
      await advance(2999);
      expect(cipher.setSendKey(1, material(1))).toBe('sent');
      await advance(1);
      await lost;
      expect(cipher.setSendKey(2, material(2))).toBe('off');
      await advance(1000);
      expect(workers).toHaveLength(3);
    });
  });
});

describe('ключи приёма ради нового воркера', () => {
  const key = () => material(1);

  it('вызывающий затёр свой буфер — ушёл настоящий ключ, и новому воркеру тоже', () => {
    const { cipher, worker, die } = bench();
    const mine = key();
    cipher.addReceiveKey('a', 1, mine);
    mine.fill(0);
    expect(hex(worker().of('receive-key')[0]!.key)).toBe(hex(key()));
    die();
    expect(hex(worker().of('receive-key')[0]!.key)).toBe(hex(key()));
  });

  it.each([
    ['removeReceiveKey', (cipher: MediaCipher) => cipher.removeReceiveKey('a', 1)],
    ['forget', (cipher: MediaCipher) => cipher.forget('a')],
    ['dispose', (cipher: MediaCipher) => cipher.dispose()],
    [
      'exhausted',
      (_: MediaCipher, worker: FakeWorker) => worker.say({ t: 'exhausted', identity: 'a', generation: 1 }),
    ],
    [
      'ключ отвергнут',
      (_: MediaCipher, worker: FakeWorker) =>
        worker.say({ t: 'receive-key-set', identity: 'a', generation: 1, ok: false }),
    ],
  ])('%s: сохранённые байты — нули, и новому воркеру ключ не уходит', (name, act) => {
    const add = vi.spyOn(KeyStore.prototype, 'add');
    const { cipher, worker, die } = bench();
    cipher.addReceiveKey('a', 1, key());
    const kept = add.mock.results[0]!.value as Extract<ToWorker, { t: 'receive-key' }>;
    expect(hex(kept.key)).toBe(hex(key()));
    act(cipher, worker());
    expect(hex(kept.key)).toBe(hex(zeros));
    if (name === 'dispose') return;
    die();
    expect(worker().of('receive-key')).toEqual([]);
  });

  it('срок снятия вышел — байты затёрты, новому воркеру ключ не уходит, поставленный заново — с границей', () => {
    const add = vi.spyOn(KeyStore.prototype, 'add');
    const { cipher, worker, die } = bench();
    cipher.addReceiveKey('a', 1, key());
    worker().say({ t: 'tops', tops: [{ identity: 'a', generation: 1, top: 900 }], floors: [] });
    cipher.setReceiveKeyTimes('a', 1, { silentAt: null, dropAt: MediaCipher.clock() + 100 });
    vi.advanceTimersByTime(100);
    die();
    expect(worker().of('receive-key')).toEqual([]);
    expect(hex((add.mock.results[0]!.value as { key: Uint8Array }).key)).toBe(hex(zeros));
    cipher.addReceiveKey('a', 1, key());
    expect(worker().of('receive-key')).toMatchObject([{ floor: 900 }]);
    expect(worker().of('key-times')).toEqual([]);
  });

  it('снятый с вершиной 900 и поставленный заново — с границей не меньше; вершина, пришедшая позже снятия, тоже в счёт', () => {
    const { cipher, worker, die } = bench();
    const top = (value: number) =>
      worker().say({ t: 'tops', tops: [{ identity: 'a', generation: 1, top: value }], floors: [] });
    cipher.addReceiveKey('a', 1, key());
    top(850);
    cipher.removeReceiveKey('a', 1);
    top(900);
    top(860);
    die();
    cipher.addReceiveKey('a', 1, key());
    expect(worker().of('receive-key')).toMatchObject([{ floor: 900 }]);
  });

  it('помнятся 64 снятых поколения; не больше забытого — отказ, и воркеру не уходит ничего', () => {
    const { cipher, worker, log } = bench();
    for (let generation = 1; generation <= 66; generation++) {
      cipher.addReceiveKey('a', generation, material(generation));
      cipher.removeReceiveKey('a', generation);
    }
    const sent = worker().posted.length;
    cipher.addReceiveKey('a', 2, material(2));
    expect(log).toEqual([['keyRefused', 'a', 2]]);
    expect(worker().posted).toHaveLength(sent);
    cipher.addReceiveKey('a', 3, material(3));
    expect(worker().posted).toHaveLength(sent + 1);
  });

  it('забытое не возвращается, когда снимают ключ ещё старше; пометки без ключа места в памяти не занимают', () => {
    const { cipher, log } = bench();
    for (let generation = 1; generation <= 67; generation++)
      cipher.addReceiveKey('a', generation, material(generation));
    for (let generation = 2; generation <= 67; generation++) cipher.removeReceiveKey('a', generation);
    cipher.removeReceiveKey('a', 1);
    cipher.addReceiveKey('a', 2, material(2));
    expect(log).toEqual([['keyRefused', 'a', 2]]);
    for (let generation = 1; generation <= 70; generation++) {
      cipher.silenceReceiveKey('b', generation, true);
      cipher.removeReceiveKey('b', generation);
    }
    cipher.addReceiveKey('b', 1, material(1));
    expect(log).toHaveLength(1);
  });

  it('пометка, пришедшая раньше ключа, уходит и новому воркеру', () => {
    const { cipher, worker, die } = bench();
    cipher.silenceReceiveKey('a', 1, true);
    die();
    expect(worker().of('silence-key')).toEqual([
      { t: 'silence-key', identity: 'a', generation: 1, silent: true },
    ]);
    cipher.addReceiveKey('a', 1, key());
    expect(worker().of('receive-key')).toMatchObject([{ silent: true }]);
  });

  it('отключённый ключ не ставится снова: keyRefused, сообщения воркеру нет', () => {
    const { cipher, worker, log } = bench();
    cipher.addReceiveKey('a', 1, key());
    worker().say({ t: 'exhausted', identity: 'a', generation: 1 });
    const sent = worker().posted.length;
    cipher.addReceiveKey('a', 1, key());
    expect(log).toEqual([
      ['exhausted', 'a', 1],
      ['keyRefused', 'a', 1],
    ]);
    expect(worker().posted).toHaveLength(sent);
  });

  it('воркер ключ не поставил — keyRefused', () => {
    const { cipher, worker, log } = bench();
    cipher.addReceiveKey('a', 1, key());
    worker().say({ t: 'receive-key-set', identity: 'a', generation: 1, ok: true });
    expect(log).toEqual([]);
    worker().say({ t: 'receive-key-set', identity: 'a', generation: 1, ok: false });
    expect(log).toEqual([['keyRefused', 'a', 1]]);
  });

  it('другой ключ того же поколения — keyRefused, остаётся первый; тот же — не отказ', () => {
    const { cipher, worker, log, die } = bench();
    cipher.addReceiveKey('a', 1, key());
    cipher.addReceiveKey('a', 1, key());
    expect(log).toEqual([]);
    cipher.addReceiveKey('a', 1, material(2));
    expect(log).toEqual([['keyRefused', 'a', 1]]);
    die();
    expect(
      worker()
        .of('receive-key')
        .map((one) => hex(one.key)),
    ).toEqual([hex(key())]);
  });

  it('forget: новому воркеру не уходит об этом отправителе ничего, первое поколение — без границы', () => {
    const { cipher, worker, die } = bench();
    cipher.addReceiveKey('a', 1, key());
    worker().say({
      t: 'tops',
      tops: [{ identity: 'a', generation: 1, top: 9 }],
      floors: [{ identity: 'a', kind: KIND.camera, generation: 1, counter: 9 }],
    });
    worker().say({ t: 'exhausted', identity: 'a', generation: 1 });
    cipher.forget('a');
    die();
    expect(worker().posted.map(({ t }) => t)).toEqual(['init', 'arm']);
    expect(worker().of('init')[0]!.floors).toEqual([]);
    cipher.addReceiveKey('a', 1, key());
    expect(worker().of('receive-key')).toEqual([
      { t: 'receive-key', identity: 'a', generation: 1, key: key() },
    ]);
    worker().say({ t: 'receive-key-set', identity: 'a', generation: 1, ok: false });
  });
});

describe('ключевой кадр, которого воркер добиться не может', () => {
  /** Два отправителя видео и то, о ком сказано событием. */
  function unmet() {
    const all = bench();
    const pc = all.web.connect();
    const senders = [1, 2].map(() => pc.addTransceiver(all.web.track('video')).sender);
    const say = (i: number) => all.worker().say({ t: 'key-frame-unmet', id: all.web.idOf(senders[i]) });
    const asked = () =>
      all.log
        .filter(([name]) => name === 'keyFrame')
        .map(([, sender]) => senders.indexOf(sender as RTCRtpSender));
    return { ...all, pc, senders, say, asked };
  }

  it('сказано странице — с самим отправителем', () => {
    const { say, asked } = unmet();
    say(1);
    say(0);
    expect(asked()).toEqual([1, 0]);
  });

  it('не чаще раза в секунду на отправителя; лишняя просьба отложена, а не потеряна, — и через перезапуск', async () => {
    const { say, asked, die } = unmet();
    say(0);
    await advance(300);
    say(0);
    say(1);
    die();
    say(0);
    expect(asked()).toEqual([0, 1]);
    await advance(699);
    expect(asked()).toEqual([0, 1]);
    await advance(1);
    expect(asked()).toEqual([0, 1, 0]);
    await advance(5000);
    expect(asked()).toEqual([0, 1, 0]);
    say(0);
    expect(asked()).toEqual([0, 1, 0, 0]);
  });

  it('о конце, которого нет или которого уже не будет, сказать нечего', async () => {
    const { say, asked, worker, pc, cipher } = unmet();
    worker().say({ t: 'key-frame-unmet', id: 999 });
    say(0);
    say(0);
    say(1);
    say(1);
    pc.close();
    await advance(1000);
    expect(asked()).toEqual([0, 1]);
    cipher.dispose();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('соединение закрылось только что — тоже', () => {
    const { say, asked, pc } = unmet();
    pc.close();
    say(0);
    expect(asked()).toEqual([]);
  });

  it('конец сеанса снимает и отложенное', () => {
    const { say, asked, cipher } = unmet();
    say(0);
    say(0);
    cipher.dispose();
    expect(vi.getTimerCount()).toBe(0);
    expect(asked()).toEqual([0]);
  });
});

describe('сторожа', () => {
  type Pipe = CipherStats['pipes'][number];
  /** Воркер, который отвечает на `stats` сразу: счётчики концов — в `counts`. */
  function guarded(options: Partial<CipherOptions> = {}) {
    const counts = new Map<number, { role: string; in: number; emitted: number; empty: number }>();
    let silent = false;
    class Answering extends FakeWorker {
      override postMessage(message: ToWorker, transfer?: Transferable[]) {
        super.postMessage(message, transfer);
        if (message.t !== 'stats' || silent) return;
        const pipes = [...counts].map(
          ([id, count]) =>
            ({
              id,
              send: count.role === 'send' ? count : null,
              receive: count.role === 'receive' ? count : null,
            }) as unknown as Pipe,
        );
        const reply = { t: 'stats', request: message.request, stats: { ...STATS, pipes } } as const;
        queueMicrotask(() => this.say(reply));
      }
    }
    const all = bench({}, { watchMs: 2000, ...options }, () => new Answering());
    const pc = all.web.connect();
    const at = (end: unknown) => {
      const id = all.web.idOf(end);
      const { role } = all.web.transformOf(end)!.options;
      if (!counts.has(id)) counts.set(id, { role, in: 0, emitted: 0, empty: 0 });
      return counts.get(id)!;
    };
    const rtp = (end: unknown, stats: object) => {
      (end as { stats: object[] }).stats = [{ type: 'codec' }, stats];
    };
    return { ...all, pc, at, rtp, mute: () => (silent = true) };
  }

  /** Срок сторожа и второй снимок: без него не судят никого. */
  const interval = () => advance(2250);

  it('отправитель мимо воркера: второй снимок подтвердил — дорожка снята, и событие', async () => {
    const { web, pc, at, rtp, breaches } = guarded();
    const { sender } = pc.addTransceiver(web.track('video'));
    at(sender);
    rtp(sender, { type: 'outbound-rtp', packetsSent: 100, framesEncoded: 10 });
    await advance(2000);
    rtp(sender, { type: 'outbound-rtp', packetsSent: 400, framesEncoded: 70 });
    await advance(2000);
    expect(breaches).toEqual([]);
    await advance(250);
    expect(breaches).toEqual([{ type: 'bypass', end: sender, role: 'send', media: 'video', missed: 60 }]);
    expect(web.replaced(sender)).toEqual([null]);
  });

  it('приёмник, снятый сторожем, новый воркер сам не включает', async () => {
    const { pc, at, rtp, breaches, die } = guarded();
    const { receiver } = pc.addTransceiver('video');
    at(receiver);
    for (const framesDecoded of [10, 70]) {
      rtp(receiver, { type: 'inbound-rtp', framesDecoded, framesReceived: framesDecoded });
      await interval();
    }
    expect(breaches).toMatchObject([{ type: 'bypass', end: receiver }]);
    die();
    expect(receiver.track.enabled).toBe(false);
  });

  describe('приёмник, который снял сторож', () => {
    /** Преобразования на нём нет, и сделал это не слой: мимо воркера прошло видео потока `a`. */
    async function tripped() {
      const all = guarded();
      const { pc, web, cipher, at, rtp, breaches } = all;
      const transceiver = pc.addTransceiver('video');
      const { receiver } = transceiver;
      const { track } = receiver;
      const give = (stream: string) => pc.give(transceiver, stream);
      const bind = (stream: string) => cipher.bindReceiver(receiver, 'p', KIND.camera, 'user', stream);
      give('a');
      bind('a');
      cipher.setHold(80, receiver);
      const id = web.idOf(receiver);
      at(receiver);
      const set = (value: unknown) => void ((receiver as unknown as { native: unknown }).native = value);
      set(null);
      for (const framesDecoded of [10, 70]) {
        rtp(receiver, { type: 'inbound-rtp', framesDecoded });
        await interval();
      }
      expect(breaches.map(({ type }) => type)).toEqual(['bypass']);
      expect(track.enabled).toBe(false);
      return { ...all, receiver, track, give, bind, id, set };
    }

    it.each<[string, string, (all: Awaited<ReturnType<typeof tripped>>) => void]>([
      ['новая привязка', 'a', ({ bind }) => bind('a')],
      [
        'новый поток, названный раньше события',
        'b',
        ({ bind, give }) => {
          bind('b');
          give('b');
        },
      ],
    ])('%s включает его только с преобразованием, поставленным заново', async (_, stream, again) => {
      const all = await tripped();
      const { web, worker, receiver, track, id } = all;
      worker().posted.length = 0;
      again(all);
      expect(web.transformOf(receiver)?.worker).toBe(worker());
      expect(track.enabled).toBe(true);
      // Номер новый: сообщение, обогнавшее преобразование, не достанется прежней трубе.
      const next = web.idOf(receiver);
      expect(next).not.toBe(id);
      expect(worker().posted.filter(({ t }) => t !== 'stats' && t !== 'unbind-receiver')).toMatchObject([
        { t: 'end', id },
        { t: 'hold', id: next, ms: 80 },
        { t: 'key-frame', id: next },
        { t: 'bind-receiver', id: next, identity: 'p' },
      ]);
      // Дальше это обычный конец: он один, и привязывают его под новым номером.
      all.bind(stream);
      expect(
        worker()
          .of('bind-receiver')
          .map(({ id }) => id),
      ).toEqual([next, next]);
      all.die();
      expect(
        worker()
          .of('bind-receiver')
          .map(({ id }) => id),
      ).toEqual([next]);
    });

    it('один поток, без привязки, — и чужая привязка — не включают ничего', async () => {
      const { web, cipher, receiver, track, give, bind } = await tripped();
      cipher.unbindReceiver(receiver, 'a');
      give('b');
      bind('c');
      expect(track.enabled).toBe(false);
      expect(web.transformOf(receiver)).toBeNull();
      give('c');
      expect(track.enabled).toBe(true);
    });

    it('снят только наш выключатель: что просила страница, то и вышло', async () => {
      const { track, bind } = await tripped();
      track.enabled = true;
      track.enabled = false;
      bind('a');
      expect(track.enabled).toBe(false);
      track.enabled = true;
      bind('a');
      expect(track.enabled).toBe(true);
    });

    it('за включённым снова смотрят: обход найден ещё раз', async () => {
      const { rtp, receiver, track, bind, set, breaches } = await tripped();
      bind('a');
      set(null);
      for (const framesDecoded of [100, 200, 300]) {
        rtp(receiver, { type: 'inbound-rtp', framesDecoded });
        await interval();
      }
      expect(breaches.map(({ type }) => type)).toEqual(['bypass', 'bypass']);
      expect(track.enabled).toBe(false);
    });

    it.each(['движок отказал', 'движок промолчал, но преобразования на конце нет'])(
      '%s — остался выключен, и сказано один раз',
      async (how) => {
        const { web, rtp, receiver, track, bind, breaches } = await tripped();
        if (how === 'движок отказал') web.state.failTransform = true;
        else Object.defineProperty(receiver, 'transform', { get: () => null, set() {} });
        bind('a');
        expect(track.enabled).toBe(false);
        web.state.failTransform = false;
        bind('a');
        for (const framesDecoded of [100, 200, 300]) {
          rtp(receiver, { type: 'inbound-rtp', framesDecoded });
          await interval();
        }
        expect(track.enabled).toBe(false);
        expect(breaches.map(({ type }) => type)).toEqual(['bypass', 'uncovered']);
      },
    );

    it('привязан, пока воркера нет, — включён вместе с новым воркером, не раньше', async () => {
      const { web, worker, workers, receiver, track, bind, die, breaches, set, rtp } = await tripped();
      die();
      worker().onerror!();
      expect(workers).toHaveLength(2);
      bind('a');
      expect(track.enabled).toBe(false);
      await advance(1000);
      expect(workers).toHaveLength(3);
      expect(web.transformOf(receiver)!.worker).toBe(worker());
      expect(track.enabled).toBe(true);
      expect(worker().of('bind-receiver')).toMatchObject([{ id: web.idOf(receiver) }]);
      expect(breaches.map(({ type }) => type)).toEqual(['bypass']);
      // И за ним снова смотрят.
      set(null);
      for (const framesDecoded of [100, 200, 300]) {
        rtp(receiver, { type: 'inbound-rtp', framesDecoded });
        await interval();
      }
      expect(breaches.map(({ type }) => type)).toEqual(['bypass', 'bypass']);
    });
  });

  it('остановленный отправитель молчит — больше сказать нечего; идёт всё равно — остановлен снова', async () => {
    const { web, pc, at, rtp, breaches } = guarded();
    const { sender } = pc.addTransceiver(web.track('audio'));
    at(sender);
    const step = async (packetsSent: number) => {
      rtp(sender, { type: 'outbound-rtp', packetsSent });
      await interval();
    };
    for (const packets of [0, 100, 100, 100, 100]) await step(packets);
    expect(breaches).toHaveLength(1);
    await step(200);
    expect(breaches).toHaveLength(2);
    expect(web.replaced(sender)).toEqual([null, null]);
  });

  it('и самый медленный поток: по кадру за опрос — сумма своё наберёт', async () => {
    const { cipher, web, pc, at, rtp, breaches } = guarded();
    const { sender } = pc.addTransceiver(web.track('video'));
    const { receiver } = pc.addTransceiver('video');
    cipher.bindReceiver(receiver, 'a', KIND.screen, 'user', 's');
    at(sender).in = at(receiver).in = at(receiver).emitted = 900;
    for (let i = 0; i < 6; i++) {
      rtp(sender, { type: 'outbound-rtp', packetsSent: 5000 + i, framesEncoded: 900 + i });
      rtp(receiver, { type: 'inbound-rtp', framesReceived: 900 + i });
      await advance(2000);
    }
    expect(breaches.map((one) => 'end' in one && one.end)).toEqual([sender, receiver]);
  });

  it('приёмник: дорожка выключена, событие одно на привязку', async () => {
    const { cipher, pc, at, rtp, breaches } = guarded();
    const video = pc.addTransceiver('video').receiver;
    const audio = pc.addTransceiver('audio').receiver;
    cipher.bindReceiver(video, 'a', KIND.camera, 'user', 's');
    let flowed = 0;
    const step = async (videoSeen: number) => {
      flowed += 60;
      rtp(video, { type: 'inbound-rtp', framesReceived: flowed });
      rtp(audio, { type: 'inbound-rtp', packetsReceived: flowed });
      at(video).in += videoSeen;
      at(video).emitted += videoSeen;
      at(audio).in += 60;
      await interval();
    };
    for (let i = 0; i < 3; i++) await step(60);
    expect(breaches).toEqual([]);
    await step(0);
    expect(breaches).toEqual([{ type: 'bypass', end: video, role: 'receive', media: 'video', missed: 60 }]);
    expect([video.track.enabled, audio.track.enabled]).toEqual([false, true]);
    for (let i = 0; i < 4; i++) await step(0);
    expect(breaches).toHaveLength(1);
    // Новой привязке прежнее не в счёт.
    cipher.bindReceiver(video, 'b', KIND.camera, 'user', 's');
    for (let i = 0; i < 3; i++) await step(60);
    expect(breaches).toHaveLength(1);
    await step(0);
    expect(breaches).toHaveLength(2);
  });

  it('приёмник видео: чужие кадры вперемешку с честными; пустые единицы запаса не дают', async () => {
    const { cipher, pc, at, rtp, breaches } = guarded();
    const { receiver } = pc.addTransceiver('video');
    cipher.bindReceiver(receiver, 'a', KIND.camera, 'user', 's');
    let received = 0;
    const step = async (extra: number) => {
      const count = at(receiver);
      count.in += 20;
      count.emitted += 20;
      count.empty += 10;
      received += 10 + extra;
      rtp(receiver, { type: 'inbound-rtp', framesReceived: received });
      await advance(2000);
    };
    for (let i = 0; i < 4; i++) await step(0);
    for (let i = 0; i < 4; i++) await step(1);
    await advance(250);
    expect(breaches).toMatchObject([{ type: 'bypass', end: receiver, missed: 4 }]);
  });

  it('привязали заново — запас прежнего потока новому не достаётся', async () => {
    const { cipher, pc, at, rtp, breaches } = guarded();
    const { receiver } = pc.addTransceiver('video');
    const count = at(receiver);
    const step = async (handed: number, framesReceived: number) => {
      count.emitted = count.in += handed;
      rtp(receiver, { type: 'inbound-rtp', framesReceived });
      await advance(2000);
    };
    cipher.bindReceiver(receiver, 'a', KIND.camera, 'user', 's');
    await step(100, 100);
    cipher.bindReceiver(receiver, 'b', KIND.camera, 'user', 's');
    // Счётчик движка у нового потока свой, и к снимку он уже больше прежнего.
    await step(110, 110);
    await step(10, 125);
    await advance(250);
    expect(breaches).toMatchObject([{ type: 'bypass', end: receiver, missed: 5 }]);
  });

  it('подозрение, которого второй снимок не подтвердил, — не тревога, а наибольшее расхождение видно в stats', async () => {
    const { web, cipher, pc, at, rtp, breaches } = guarded();
    const { sender } = pc.addTransceiver(web.track('video'));
    at(sender);
    rtp(sender, { type: 'outbound-rtp', packetsSent: 0, framesEncoded: 0 });
    await advance(2000);
    rtp(sender, { type: 'outbound-rtp', packetsSent: 300, framesEncoded: 5 });
    await advance(2050);
    at(sender).in++;
    await advance(6000);
    expect(breaches).toEqual([]);
    expect(web.replaced(sender)).toEqual([]);
    expect((await cipher.stats()).pipes).toMatchObject([{ excess: 5 }]);
  });

  it('дорожку снять не дали — она выключена', async () => {
    const { web, pc, at, rtp } = guarded();
    const { sender } = pc.addTransceiver(web.track('audio'));
    at(sender);
    (sender as unknown as { replaceTrack: unknown }).replaceTrack = () => Promise.reject(new Error('x'));
    rtp(sender, { type: 'outbound-rtp', packetsSent: 0 });
    await advance(2000);
    rtp(sender, { type: 'outbound-rtp', packetsSent: 100 });
    await interval();
    expect(sender.track!.enabled).toBe(false);
  });

  it('у воркера такого конца нет, а медиа идёт — тоже мимо; конец появился только что — не тревога', async () => {
    const { web, pc, at, rtp, breaches } = guarded();
    const [late, lost] = [web.track('audio'), web.track('audio')].map(
      (track) => pc.addTransceiver(track).sender,
    );
    const step = async (packetsSent: number) => {
      for (const sender of [late, lost]) rtp(sender, { type: 'outbound-rtp', packetsSent });
      await interval();
    };
    await step(100);
    at(late);
    await step(200);
    expect(breaches).toHaveLength(1);
    expect((lost as unknown as { replaced: unknown[] }).replaced).toEqual([null]);
  });

  it('честный поток, пауза и кадры, пришедшие между опросами, тревоги не дают', async () => {
    const { web, pc, at, rtp, breaches, worker } = guarded();
    const { sender } = pc.addTransceiver(web.track('video'));
    let packets = 0;
    let frames = 0;
    rtp(sender, { type: 'outbound-rtp', packetsSent: 0, framesEncoded: 0 });
    at(sender);
    await advance(2000);
    // Кадр замечен воркером уже после первого вопроса, а пакеты движок успел посчитать.
    const post = worker().postMessage.bind(worker());
    let asked = 0;
    worker().postMessage = (message, transfer) => {
      if (message.t === 'stats' && ++asked % 2 === 0) at(sender).in++;
      post(message, transfer);
    };
    for (let i = 0; i < 10; i++) {
      packets += 200;
      rtp(sender, { type: 'outbound-rtp', packetsSent: packets, framesEncoded: ++frames });
      await advance(2000);
    }
    for (let i = 0; i < 5; i++) await advance(2000);
    expect(breaches).toEqual([]);
  });

  it('кадр попал между двумя вопросами воркеру, а пакеты ушли уже после — честному в следующем интервале зачтён', async () => {
    const { web, pc, at, rtp, breaches, worker } = guarded();
    const { sender } = pc.addTransceiver(web.track('audio'));
    at(sender);
    rtp(sender, { type: 'outbound-rtp', packetsSent: 0 });
    const post = worker().postMessage.bind(worker());
    let asked = 0;
    worker().postMessage = (message, transfer) => {
      if (message.t === 'stats' && ++asked === 2) at(sender).in += 30;
      post(message, transfer);
    };
    await advance(2000);
    rtp(sender, { type: 'outbound-rtp', packetsSent: 30 });
    await interval();
    expect(breaches).toEqual([]);
  });

  it('отданное декодеру между двумя вопросами расхождением не считается вовсе', async () => {
    const { cipher, pc, at, rtp, worker } = guarded();
    const { receiver } = pc.addTransceiver('video');
    cipher.bindReceiver(receiver, 'a', KIND.camera, 'user', 's');
    const count = at(receiver);
    count.emitted = count.in = 30;
    const post = worker().postMessage.bind(worker());
    let asked = 0;
    worker().postMessage = (message, transfer) => {
      if (message.t === 'stats' && ++asked % 2 === 0 && asked > 2) count.emitted = count.in += 30;
      post(message, transfer);
    };
    for (let i = 1; i < 5; i++) {
      rtp(receiver, { type: 'inbound-rtp', framesReceived: 30 * i });
      await advance(2000);
    }
    expect((await cipher.stats()).pipes).toMatchObject([{ excess: 0 }]);
  });

  it('воркер умер посреди опроса — снимок от двух разных воркеров не сравнивается', async () => {
    const { web, pc, at, rtp, breaches, die } = guarded();
    const { sender } = pc.addTransceiver(web.track('audio'));
    at(sender);
    const native = pc.getStats;
    pc.getStats = () => {
      pc.getStats = native;
      die();
      return native();
    };
    let packets = 0;
    const step = async () => {
      rtp(sender, { type: 'outbound-rtp', packetsSent: (packets += 100) });
      await interval();
    };
    await step();
    await step();
    expect(breaches).toEqual([]);
    await step();
    expect(breaches).toHaveLength(1);
  });

  it('воркер умер, пока ждали кадр, — по счётчикам нового о прежнем не судят', async () => {
    const { web, pc, at, rtp, breaches, die, workers } = guarded();
    const { sender } = pc.addTransceiver(web.track('audio'));
    at(sender);
    rtp(sender, { type: 'outbound-rtp', packetsSent: 0 });
    await advance(2000);
    rtp(sender, { type: 'outbound-rtp', packetsSent: 100 });
    await advance(2100);
    die();
    await advance(1000);
    expect(workers).toHaveLength(2);
    expect(breaches).toEqual([]);
  });

  it('после перезапуска воркера первый интервал не судится, следующий — судится', async () => {
    const { web, pc, at, rtp, breaches, die } = guarded();
    const { sender } = pc.addTransceiver(web.track('audio'));
    let packets = 0;
    const step = async () => {
      rtp(sender, { type: 'outbound-rtp', packetsSent: (packets += 100) });
      await interval();
    };
    at(sender).in = 0;
    await step();
    die();
    await step();
    expect(breaches).toEqual([]);
    await step();
    expect(breaches).toHaveLength(1);
  });

  it('ошибка getStats — не тревога, и опрос продолжается', async () => {
    const { web, pc, at, rtp, breaches } = guarded();
    const { sender } = pc.addTransceiver(web.track('audio'));
    at(sender);
    const natives = [pc.getStats, sender.getStats] as const;
    rtp(sender, { type: 'outbound-rtp', packetsSent: 0 });
    await advance(2000);
    pc.getStats = sender.getStats = () => Promise.reject(new Error('x'));
    rtp(sender, { type: 'outbound-rtp', packetsSent: 500 });
    await interval();
    expect(breaches).toEqual([]);
    [pc.getStats, sender.getStats] = natives;
    await interval();
    expect(breaches).toHaveLength(1);
  });

  it('соединение спрошено один раз, сколько бы концов у него ни было', async () => {
    const { pc } = guarded();
    for (let i = 0; i < 5; i++) pc.addTransceiver('audio');
    await advance(2000);
    expect(pc.asked).toBe(1);
  });

  describe('соединение, о котором движок не отвечает', () => {
    const never = () => new Promise<never>(() => {});
    /** Два соединения: одно не отвечает, на другом звук идёт мимо воркера. */
    function pair(silent: (pc: ReturnType<typeof guarded>['pc']) => void) {
      const all = guarded({ watchMs: 500 });
      const other = all.web.connect();
      const { sender: quiet, receiver } = other.addTransceiver(all.web.track('video'));
      const { sender } = all.pc.addTransceiver(all.web.track('audio'));
      all.at(sender);
      silent(other);
      let packets = 0;
      const step = async (grown = 100) => {
        all.rtp(sender, { type: 'outbound-rtp', packetsSent: (packets += grown) });
        await advance(500);
      };
      const said = () => all.log.filter(([name]) => name === 'unwatched');
      return { ...all, other, quiet, receiver, sender, step, said };
    }

    it('за остальными смотрят в том же темпе: обход найден тогда же, когда и без молчащего', async () => {
      const found = [];
      for (const silent of [false, true]) {
        const { step, breaches, sender, quiet, web } = pair((pc) => {
          if (silent) pc.getStats = never;
        });
        let steps = 0;
        while (breaches.length === 0 && steps < 40) {
          await step();
          steps++;
        }
        found.push(steps);
        expect(breaches).toMatchObject([{ type: 'bypass', end: sender }]);
        expect(web.replaced(quiet)).toEqual([]);
      }
      expect(found[1]).toBe(found[0]);
    });

    it('молчит и сам конец, которого спросили отдельно, — остальных это не держит', async () => {
      const { step, breaches, sender } = pair((pc) => {
        pc.getStats = () => Promise.reject(new Error('x'));
        for (const one of pc.getTransceivers()) one.sender.getStats = one.receiver.getStats = never;
      });
      for (let i = 0; i < 6; i++) await step();
      expect(breaches[0]).toMatchObject({ type: 'bypass', end: sender });
    });

    it('ответ дольше срока не в счёт — ни в своём опросе, ни позже; спрошено заново', async () => {
      const answers: ((rows: object[]) => void)[] = [];
      const { pc, web, at, breaches } = guarded({ watchMs: 500 });
      const { sender } = pc.addTransceiver(web.track('video'));
      at(sender);
      pc.getStats = () =>
        new Promise((resolve) =>
          answers.push((rows) =>
            resolve(new Map(rows.map((row, i) => [`${i}`, row])) as unknown as RTCStatsReport),
          ),
        );
      const flow = (framesEncoded: number) => [{ type: 'outbound-rtp', mid: '0', framesEncoded }];
      await advance(500);
      answers.shift()!(flow(10));
      await advance(500);
      expect(answers).toHaveLength(1);
      await advance(1999);
      expect(answers).toHaveLength(1);
      // Срок вышел: ответ уже ничей.
      await advance(501);
      answers.shift()!(flow(500));
      await advance(0);
      expect(answers).toHaveLength(1);
      answers.shift()!(flow(12));
      await advance(499);
      expect(breaches).toEqual([]);
      // Обход виден только по своевременным ответам — с прежнего начала счёта.
      for (let i = 0; i < 2; i++) {
        await advance(500);
        while (answers.length > 0) answers.shift()!(flow(40));
        await advance(0);
      }
      expect(breaches).toMatchObject([{ type: 'bypass', missed: 30 }]);
    });

    it('закрыто во время отчёта — опрос его кончился сразу, и никто о нём больше не спрашивает', async () => {
      const { pc, web, breaches, log, cipher } = guarded({ watchMs: 500 });
      const track = web.track('video');
      const { sender, receiver } = pc.addTransceiver(track);
      let asked = 0;
      pc.getStats = () => {
        asked++;
        return never();
      };
      await advance(500);
      const timers = vi.getTimerCount();
      pc.close();
      expect(vi.getTimerCount()).toBe(timers - 1);
      await advance(20_000);
      expect(asked).toBe(1);
      expect([breaches, log]).toEqual([[], []]);
      expect([web.replaced(sender), receiver.track.enabled, track.enabled]).toEqual([[], true, true]);
      cipher.dispose();
      expect(vi.getTimerCount()).toBe(0);
    });

    it('открытое молчит десять секунд — событие `unwatched`, одно; медиа не остановлено', async () => {
      const { step, said, other, quiet, receiver, web, breaches } = pair((pc) => (pc.getStats = never));
      for (let i = 0; i < 19; i++) await step(0);
      expect(said()).toEqual([]);
      for (let i = 0; i < 8; i++) await step(0);
      expect(said()).toEqual([['unwatched', other]]);
      for (let i = 0; i < 80; i++) await step(0);
      expect(said()).toHaveLength(1);
      expect([breaches, web.replaced(quiet), receiver.track.enabled]).toEqual([[], [], true]);
    });

    describe('замолчало, об этом сказано — и ответило снова', () => {
      /** Соединение, которое молчит, пока не велят ответить; по нему идёт звук. */
      async function recovered() {
        const all = guarded({ watchMs: 500 });
        const { pc, web, at, rtp, log, breaches } = all;
        const { sender } = pc.addTransceiver(web.track('audio'));
        const worked = at(sender);
        const native = pc.getStats;
        let packetsSent = 0;
        const step = async (steps: number, packets: number, seen: number) => {
          for (let i = 0; i < steps; i++) {
            worked.in += seen;
            rtp(sender, { type: 'outbound-rtp', packetsSent: (packetsSent += packets) });
            await advance(500);
          }
        };
        const mute = (silent: boolean) => void (pc.getStats = silent ? never : native);
        const said = () => log.filter(([name]) => name === 'unwatched').length;
        await step(4, 25, 25);
        mute(true);
        await step(40, 25, 25);
        expect(said()).toBe(1);
        mute(false);
        await step(8, 25, 25);
        expect([said(), breaches]).toEqual([1, []]);
        return { sender, step, mute, said, breaches };
      }

      it('сторож смотрит за ним, как прежде: обход найден', async () => {
        const { sender, step, breaches } = await recovered();
        await step(4, 100, 0);
        expect(breaches[0]).toMatchObject({ type: 'bypass', end: sender });
      });

      it('новое молчание — новое событие, и опять одно', async () => {
        const { step, mute, said, breaches } = await recovered();
        mute(true);
        await step(18, 25, 25);
        expect(said()).toBe(1);
        await step(60, 25, 25);
        expect(said()).toBe(2);
        expect(breaches).toEqual([]);
      });
    });

    it('отвечает хотя бы иногда — не молчит', async () => {
      let asked = 0;
      const { step, said } = pair((pc) => {
        const native = pc.getStats;
        pc.getStats = () => (++asked % 3 === 0 ? native() : never());
      });
      for (let i = 0; i < 80; i++) await step(0);
      expect(asked).toBeGreaterThan(9);
      expect(said()).toEqual([]);
    });

    const refuse = () => Promise.reject(new Error('x'));
    const fail = () => {
      throw new Error('x');
    };
    it.each([
      ['отвечает только ошибкой', refuse, refuse],
      ['бросает исключение вместо ответа', fail, fail],
      ['отвечает не о всех концах', refuse, null],
    ])('%s — тоже молчит', async (_, whole, own) => {
      const { step, said, other } = pair((pc) => {
        pc.getStats = whole;
        const [{ sender, receiver }] = pc.getTransceivers() as [RTCRtpTransceiver];
        sender.getStats = own ?? never;
        if (own) receiver.getStats = own;
      });
      for (let i = 0; i < 30; i++) await step(0);
      expect(said()).toEqual([['unwatched', other]]);
    });

    it('закрыли его, когда он молчал уже почти десять секунд, — сказать нечего', async () => {
      const { step, said, other } = pair((pc) => (pc.getStats = never));
      for (let i = 0; i < 22; i++) await step(0);
      expect(said()).toEqual([]);
      const now = performance.now.bind(performance);
      vi.spyOn(performance, 'now').mockImplementation(() => now() + 5000);
      other.close();
      for (let i = 0; i < 10; i++) await step(0);
      expect(said()).toEqual([]);
    });

    it('сбой посреди опроса — пропущенный снимок, а не конец надзора', async () => {
      const { pc, step, breaches, sender } = pair(() => {});
      const native = pc.getTransceivers;
      await step();
      pc.getTransceivers = fail;
      await step();
      pc.getTransceivers = native;
      for (let i = 0; i < 4; i++) await step();
      expect(breaches[0]).toMatchObject({ type: 'bypass', end: sender });
    });

    it('страница спала — проспанное в молчание не входит', async () => {
      const { step, said } = pair((pc) => (pc.getStats = never));
      await step(0);
      // Часы ушли на минуту, а таймеры за это время не сработали ни разу.
      const now = performance.now.bind(performance);
      vi.spyOn(performance, 'now').mockImplementation(() => now() + 60_000);
      for (let i = 0; i < 20; i++) await step(0);
      expect(said()).toEqual([]);
      for (let i = 0; i < 12; i++) await step(0);
      expect(said()).toHaveLength(1);
    });

    it('сторож старта ждёт его не дольше: другому приёмнику ключевой кадр попросили', async () => {
      const { web, cipher, pc, at, rtp, worker } = guarded({ watchMs: 1e9 });
      const ids = [web.connect(), pc].map((one, i) => {
        const { receiver } = one.addTransceiver('video');
        cipher.bindReceiver(receiver, `${i}`, KIND.camera, 'user', 's');
        worker().say({ t: 'first-emit', id: web.idOf(receiver) });
        if (i === 0) one.getStats = never;
        else rtp(receiver, { type: 'inbound-rtp', framesDecoded: 1 });
        return { id: web.idOf(receiver), count: at(receiver) };
      });
      for (let i = 1; i <= 4; i++) {
        for (const { count } of ids) count.emitted = i * 15;
        await advance(500);
      }
      expect(worker().of('key-frame')).toEqual([{ t: 'key-frame', id: ids[1]!.id }]);
    });
  });

  describe('кодек, с которым шифр не работает', () => {
    const H264 = 'video/H264';
    const using = (end: unknown, ...codecs: [string, string?][]) => {
      (end as { stats: object[] }).stats = [
        ...codecs.map((_, i) => ({ type: 'outbound-rtp', framesEncoded: 0, codecId: `codec-${i}` })),
        ...codecs.map(([mimeType, sdpFmtpLine], i) => ({
          type: 'codec',
          id: `codec-${i}`,
          mimeType,
          sdpFmtpLine,
        })),
      ];
    };

    it('кодировщик работает в H.264 без нарезки — сказано один раз на кодек, и это не обход', async () => {
      const { web, pc, log, breaches } = guarded();
      const { sender } = pc.addTransceiver(web.track('video'));
      const said = () => log.filter(([name]) => name === 'unsupportedCodec').map(([, ...rest]) => rest);
      using(sender, ['video/VP8'], [H264, 'packetization-mode=1;profile-level-id=42e01f']);
      await advance(2000);
      expect(said()).toEqual([]);
      using(sender, [H264, 'packetization-mode=0'], [H264, 'packetization-mode=0'], [H264]);
      await advance(6000);
      expect(said()).toEqual([
        [sender, { mimeType: H264, fmtp: 'packetization-mode=0' }],
        [sender, { mimeType: H264, fmtp: '' }],
      ]);
      expect(breaches).toEqual([]);
    });

    it('у каждого отправителя — своё; приёмник не касается: выбирает отправитель', async () => {
      const { web, pc, log } = guarded();
      const [one, two] = [1, 2].map(() => pc.addTransceiver(web.track('video')));
      for (const { sender, receiver } of [one!, two!]) {
        using(sender, [H264]);
        (receiver as unknown as { stats: object[] }).stats = [{ type: 'inbound-rtp', codecId: 'codec-0' }];
      }
      await advance(4000);
      expect(log.map(([name, sender]) => [name, sender])).toEqual([
        ['unsupportedCodec', one!.sender],
        ['unsupportedCodec', two!.sender],
      ]);
    });
  });

  it('молчащий воркер найден опросом сам — без вызова stats снаружи; соединение закрыто — его концы сняты', async () => {
    const { pc, workers, mute, worker } = guarded();
    pc.addTransceiver('audio');
    mute();
    await advance(5000);
    expect(workers).toHaveLength(2);
    pc.close();
    worker().say({ t: 'ready' });
    const asked = worker().of('stats').length;
    await advance(10_000);
    expect(workers).toHaveLength(2);
    expect(worker().of('end')).toHaveLength(2);
    expect(worker().of('stats').length).toBe(asked);
  });

  describe('старт видео', () => {
    function started(options: Partial<CipherOptions> = {}) {
      const all = guarded({ watchMs: 1e9, ...options });
      const { receiver } = all.pc.addTransceiver('video');
      all.cipher.bindReceiver(receiver, 'a', KIND.camera, 'user', 's');
      const id = all.web.idOf(receiver);
      const step = async (emitted: number, decoded: number) => {
        all.at(receiver).emitted = emitted;
        all.rtp(receiver, { type: 'inbound-rtp', framesDecoded: decoded });
        await advance(500);
      };
      const emit = () => all.worker().say({ t: 'first-emit', id });
      const polls = () => all.worker().of('stats').length;
      const requests = () => all.worker().of('key-frame');
      return { ...all, receiver, id, step, emit, polls, requests };
    }

    it('первая единица заводит опрос раз в 500 мс; пошло — опроса больше нет', async () => {
      const { step, emit, polls, requests } = started();
      await step(1, 0);
      expect(polls()).toBe(0);
      emit();
      for (let i = 1; i <= 4; i++) await step(i * 15, i * 15);
      expect(polls()).toBe(4);
      await advance(5000);
      expect(polls()).toBe(4);
      expect(requests()).toEqual([]);
    });

    it('стоит — воркеру одна просьба с номером конца, и счёт в stats', async () => {
      const { step, emit, requests, id, cipher } = started();
      emit();
      for (let i = 1; i <= 4; i++) await step(i * 15, 1);
      expect(requests()).toEqual([{ t: 'key-frame', id }]);
      expect((await cipher.stats()).pipes.find((pipe) => pipe.id === id)).toMatchObject({
        startStalls: 1,
        startRequests: 1,
      });
    });

    it('новая привязка и новый воркер — заново; отвязка — опроса нет; чужой номер ничего не заводит', async () => {
      const { step, emit, polls, cipher, receiver, die, worker, requests } = started();
      emit();
      await step(1, 0);
      cipher.unbindReceiver(receiver, 's');
      await advance(3000);
      expect(polls()).toBe(1);
      emit(); // сообщение о снятой привязке догнало
      worker().say({ t: 'first-emit', id: 999 });
      await advance(3000);
      expect(polls()).toBe(1);
      cipher.bindReceiver(receiver, 'b', KIND.camera, 'user', 's');
      await advance(3000);
      expect(polls()).toBe(1);
      emit();
      await step(2, 0);
      expect(polls()).toBe(2);
      cipher.bindReceiver(receiver, 'c', KIND.camera, 'user', 's');
      await advance(3000);
      expect(polls()).toBe(2);
      emit();
      await step(3, 0);
      die();
      await advance(3000);
      expect(polls()).toBe(0);
      emit();
      const before = requests().length;
      for (let i = 1; i <= 4; i++) await step(i * 15, 1);
      expect(polls()).toBe(4);
      expect(requests().length - before).toBe(1);
    });

    it('привязали заново, пока спрашивали движок, — прежний снимок новому сторожу не засчитан', async () => {
      const { step, emit, polls, receiver, cipher, pc } = started();
      emit();
      for (let i = 1; i <= 3; i++) await step(i * 15, i * 15);
      const native = pc.getStats;
      pc.getStats = () => {
        pc.getStats = native;
        cipher.bindReceiver(receiver, 'b', KIND.camera, 'user', 's');
        emit();
        return native();
      };
      await step(60, 60);
      expect(polls()).toBe(4);
      await step(60, 60);
      expect(polls()).toBe(5);
    });

    it('опрос один на все приёмники', async () => {
      const { step, emit, polls, pc, cipher, worker, web } = started();
      const second = pc.addTransceiver('video').receiver;
      cipher.bindReceiver(second, 'b', KIND.camera, 'user', 's');
      emit();
      worker().say({ t: 'first-emit', id: web.idOf(second) });
      await step(1, 0);
      await step(2, 0);
      expect(polls()).toBe(2);
    });

    it('два сторожа спрашивают одно соединение, и ни один не ждёт другого', async () => {
      const { step, emit, requests, id, pc } = started({ watchMs: 500 });
      const native = pc.getStats;
      // Первым спрашивает сторож обхода — и ответа не получает.
      pc.getStats = () => {
        pc.getStats = native;
        return new Promise(() => {});
      };
      emit();
      for (let i = 1; i <= 4; i++) await step(i * 15, 1);
      expect(requests()).toEqual([{ t: 'key-frame', id }]);
    });

    it('ошибка getStats — снимок пропущен, сторож живёт', async () => {
      const { step, emit, polls, receiver, requests, pc } = started();
      const natives = [pc.getStats, receiver.getStats] as const;
      emit();
      pc.getStats = receiver.getStats = () => Promise.reject(new Error('x'));
      await step(1, 0);
      [pc.getStats, receiver.getStats] = natives;
      for (let i = 1; i <= 4; i++) await step(i * 15, 1);
      expect(polls()).toBe(5);
      expect(requests()).toHaveLength(1);
    });
  });
});

describe('dispose', () => {
  it('воркер остановлен, вопросы отклонены, события и таймеры молчат', async () => {
    const { web, cipher, workers, worker, breaches, log } = bench();
    const { receiver } = web.connect().addTransceiver('video');
    cipher.bindReceiver(receiver, 'a', KIND.camera, 'user', 's');
    worker().say({ t: 'first-emit', id: web.idOf(receiver) });
    web.state.made.length = 0;
    const asked = cipher.stats();
    const lost = expect(asked).rejects.toThrow();
    cipher.dispose();
    expect(vi.getTimerCount()).toBe(0);
    await lost;
    expect(worker().terminated).toBe(true);
    worker().onerror?.();
    await advance(60_000);
    expect(workers).toHaveLength(1);
    expect(breaches).toEqual([]);
    expect(log).toEqual([]);
    expect(cipher.setSendKey(1, material(1))).toBe('off');
    cipher.dispose();
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe('вместе с настоящим воркером', () => {
  /** Страница и `engine.ts` в одном потоке; преобразование отдаёт кадры ему. */
  function live({ origin = 0, latency = 0 } = {}) {
    class EngineWorker extends FakeWorker {
      readonly engine: { scope: WorkerScope; dead: boolean };
      constructor() {
        super();
        const engine = (this.engine = {
          dead: false,
          scope: {
            onrtctransform: null,
            onmessage: null,
            onmessageerror: null,
            postMessage: (message: FromWorker) => {
              const copy = structuredClone(message);
              const deliver = () => !engine.dead && this.deliver(copy);
              if (latency > 0) setTimeout(deliver, latency);
              else queueMicrotask(deliver);
            },
          } as WorkerScope,
        });
        startWorker(engine.scope, { now: () => performance.now() - origin });
      }
      override postMessage(message: ToWorker) {
        super.postMessage(message);
        if (!this.engine.dead) this.engine.scope.onmessage!({ data: structuredClone(message) });
      }
      /** За этого воркера говорит его двигатель; то, что вставил бы стенд, до страницы не доходит. */
      override say() {}
      private deliver(message: FromWorker) {
        this.onmessage?.({ data: message });
      }
      override terminate() {
        super.terminate();
        this.engine.dead = true;
      }
    }
    const all = bench({}, {}, () => new EngineWorker());
    /** Включить конец у нынешнего воркера — то, что делает движок событием `rtctransform`. */
    const plug = (end: unknown) => {
      const { options, worker } = all.web.transformOf(end)! as unknown as {
        options: Transformer['options'];
        worker: EngineWorker;
      };
      const out: TestFrame[] = [];
      let source!: ReadableStreamDefaultController<TestFrame>;
      worker.engine.scope.onrtctransform!({
        transformer: {
          options,
          readable: new ReadableStream({ start: (controller) => void (source = controller) }),
          writable: new WritableStream({ write: (one) => void out.push(one as TestFrame) }),
        },
      });
      return { out, push: (one: TestFrame) => source.enqueue(one) };
    };
    return { ...all, plug };
  }

  it('после смерти воркера повтор не играет, следующая единица играет, а отправка ждёт нового ключа', async () => {
    const { web, cipher, plug, workers, log } = live();
    const { sender, receiver } = web.connect().addTransceiver('video');
    cipher.bindSender(sender, KIND.camera);
    cipher.bindReceiver(receiver, 'a', KIND.camera, 'user', 's');
    cipher.setSendKey(1, material(1));
    cipher.addReceiveKey('a', 1, material(9));

    const theirs = new SendKey(() => {});
    theirs.activate(await deriveFrameKeys(material(9), 1));
    const sealer = new FrameSealer(theirs, KIND.camera);
    const wires: Uint8Array[] = [];
    for (let i = 0; i < 3; i++) wires.push((await sealer.seal('vp9', vp9Key(i)))!);
    const unit = (i: number) => frame('video/VP9', wires[i]!, { stamp: i });

    let [out, back] = [plug(sender), plug(receiver)];
    out.push(frame('video/VP9', vp9Key()));
    back.push(unit(0));
    back.push(unit(1));
    await until(() => out.out.length === 1 && back.out.length === 2, 'first worker');
    await advance(1000);
    await idle();

    workers[0]!.onerror!();
    [out, back] = [plug(sender), plug(receiver)];
    back.push(unit(1));
    back.push(unit(2));
    out.push(frame('video/VP9', vp9Key()));
    await until(() => back.out.length === 1, 'second worker');
    await idle();
    expect(hex(bytesOf(back.out[0]!))).toBe(hex(vp9Key(2)));
    expect(out.out).toHaveLength(0);
    expect(log.map(([name]) => name)).toContain('restarted');
    expect(cipher.setSendKey(2, material(2))).toBe('sent');
    await until(() => out.out.length === 1, 'new key');
    const keys = new ReceiveKeys({ firstOpen() {}, exhausted() {}, noKey() {} });
    keys.add(await deriveFrameKeys(material(2), 2));
    expect((await new FrameOpener(keys, KIND.camera).open('vp9', bytesOf(out.out[0]!))).ok).toBe(true);
    const { pipes } = await cipher.stats();
    expect(pipes).toHaveLength(2);
  });

  it.each([
    [60_000, 40],
    [-60_000, 0],
    [-1e9, 7],
  ])('начала часов расходятся на %i мс, задержка %i мс: предел — в свой миг', async (origin, latency) => {
    const { web, cipher, plug } = live({ origin, latency });
    await advance(100);
    const { sender } = web.connect().addTransceiver('video');
    cipher.bindSender(sender, KIND.camera);
    cipher.setSendKey(1, material(1));
    const { out, push } = plug(sender);
    const limit = performance.now() + 500;
    cipher.expireSendKeys(1, limit);
    // Настенные часы переводят посреди дела — для слоя не меняется ничего.
    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 3_600_000);
    vi.spyOn(performance, 'timeOrigin', 'get').mockReturnValue(5);
    let last = 0;
    for (let i = 0; i < 80; i++) {
      const before = out.length;
      push(frame('video/VP9', vp9Key(i)));
      await idle();
      if (out.length > before) last = performance.now();
      await advance(10);
    }
    expect(last).toBeLessThan(limit);
    expect(last).toBeGreaterThanOrEqual(limit - latency - 10);
  });
});
