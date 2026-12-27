// @vitest-environment node
import { EventEmitter } from 'node:events';
import { ParticipantEvent, RoomEvent, Track, type Room } from 'livekit-client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { MediaTrouble } from '../../media/encryption';
import { KIND } from '../cfe1/core';
import { MediaCipher, type CipherEvents, type HostStats } from '../media/host';
import { living, material, page } from '../media/testing-host';
import { fakeRtc, FakeWorker } from '../media/testing-rtc';
import { createEncryptedMedia, type MediaKeyEvent } from './media';

const reported = page();

/** Шифратор, которого нет: помнит, что ему говорили, и говорит то, что велит тест. */
function bench({ api = 'script' as 'script' | 'streams' | null, answer = 'sent' as string } = {}) {
  const calls: unknown[][] = [];
  const note =
    (name: string) =>
    (...args: unknown[]) =>
      void calls.push([name, ...args]);
  let events!: CipherEvents;
  let made = 0;
  const cipher = {
    support: { api, closedFailure: true },
    resolveSender: null,
    foreignTransforms: 3,
    install: vi.fn(() => {
      calls.push(['install']);
      return note('undo');
    }),
    dispose: vi.fn(note('dispose')),
    rtcConfig: (base: RTCConfiguration = {}) => ({ ...base, encodedInsertableStreams: true }),
    setSendKey: (...args: unknown[]) => {
      calls.push(['setSendKey', ...args]);
      return answer;
    },
    stats: vi.fn(() => Promise.reject<HostStats>(new Error('e2ee: no worker'))),
    ...Object.fromEntries(
      [
        'expireSendKeys',
        'requestKeyFrame',
        'addReceiveKey',
        'setReceiveKeyTimes',
        'removeReceiveKey',
        'forget',
        'bindSender',
        'bindReceiver',
        'unbindReceiver',
        'setHold',
        'releaseHold',
      ].map((name) => [name, note(name)]),
    ),
  };
  const media = createEncryptedMedia({
    cipher: (given) => {
      made++;
      events = given;
      return cipher as unknown as MediaCipher;
    },
  });
  const troubles: MediaTrouble[] = [];
  media.onTrouble((trouble) => troubles.push(trouble));
  const heard: MediaKeyEvent[] = [];
  media.keys.subscribe((event) => heard.push(event));
  const names = () => calls.map(([name]) => name);
  return {
    media,
    cipher,
    calls,
    names,
    troubles,
    heard,
    get events() {
      return events;
    },
    get made() {
      return made;
    },
  };
}
const ready = (options?: Parameters<typeof bench>[0]) => {
  const all = bench(options);
  all.media.prepare();
  all.calls.length = 0;
  return all;
};
const settle = () => vi.advanceTimersByTimeAsync(0);
const sender = {} as RTCRtpSender;

describe('подъём слоя', () => {
  it('движок без преобразований кадров — отказ, и от шифратора ничего не остаётся', () => {
    const all = bench({ api: null });
    expect(() => all.media.prepare()).toThrow();
    expect(all.names()).toEqual(['dispose']);
  });

  it('заявка на соединения берётся один раз, сколько ни поднимай', () => {
    const all = bench();
    all.media.prepare();
    all.media.prepare();
    expect(all.made).toBe(1);
    expect(all.names()).toEqual(['install']);
  });

  it('заявка не взята — отказ, и шифратор разобран; после отказа слой не поднимается', async () => {
    const all = bench();
    all.cipher.install.mockImplementationOnce(() => {
      throw new DOMException('x', 'InvalidStateError');
    });
    expect(() => all.media.prepare()).toThrow('x');
    expect(all.names()).toEqual(['dispose']);
    await all.media.close(Promise.resolve());
    expect(all.names()).toEqual(['dispose']);
  });

  it('после конца не поднимается', async () => {
    const all = ready();
    const end = all.media.close(new Promise(() => {}));
    expect(() => all.media.prepare()).toThrow();
    await vi.advanceTimersByTimeAsync(5000);
    await end;
    expect(() => all.media.prepare()).toThrow();
    expect(all.made).toBe(1);
  });

  it('соединять и подписывать комнату неподнятым слоем нельзя', async () => {
    const all = bench();
    const { room } = meeting();
    expect(() => all.media.rtcConfig()).toThrow();
    expect(() => all.media.attach(room, () => false)).toThrow();
    all.media.prepare();
    expect(all.media.rtcConfig({ iceTransportPolicy: 'relay' })).toEqual({
      iceTransportPolicy: 'relay',
      encodedInsertableStreams: true,
    });
    await all.media.close(Promise.resolve());
    expect(() => all.media.rtcConfig()).toThrow();
    expect(() => all.media.attach(room, () => false)).toThrow();
  });

  it('серверы, которых до входа ещё нет, спрашиваются при каждой сборке настроек, а не при подъёме', () => {
    const { media } = ready();
    let servers: RTCIceServer[] = [];
    const config = media.rtcConfig({
      iceTransportPolicy: 'relay',
      get iceServers() {
        return servers;
      },
    });
    servers = [{ urls: 'turns:turn.example:443' }];
    // Так же собирает настройки SDK — разворотом.
    expect({ ...config }).toEqual({
      iceTransportPolicy: 'relay',
      iceServers: servers,
      encodedInsertableStreams: true,
    });
  });

  it('свой воркер — модуль с того же источника', () => {
    fakeRtc();
    const made: unknown[][] = [];
    vi.stubGlobal(
      'Worker',
      class extends FakeWorker {
        constructor(...args: unknown[]) {
          super();
          made.push(args);
        }
      },
    );
    const media = createEncryptedMedia();
    media.prepare();
    expect(made).toHaveLength(1);
    const [url, options] = made[0]! as [URL, WorkerOptions];
    expect(url.protocol).not.toBe('blob:');
    expect(url.pathname).toMatch(/\/e2ee\/media\/worker\.ts$/);
    expect(options).toEqual({ type: 'module' });
    void media.close(Promise.resolve());
  });
});

describe('ключи', () => {
  const use = ({ keys }: ReturnType<typeof bench>['media']) => {
    const answer = keys.setSendKey(1, material(1));
    keys.expireSendKeys(1, 10);
    keys.requestKeyFrame();
    keys.setPublish(true);
    keys.addReceiveKey('a', 1, material(2));
    keys.setReceiveKeyTimes('a', 1, { silentAt: 1, dropAt: null });
    keys.removeReceiveKey('a', 1);
    keys.forget('a');
    return answer;
  };

  it('до подъёма и после конца порт ничего не делает и не бросает', async () => {
    const all = bench();
    expect(use(all.media)).toBe('off');
    all.media.prepare();
    await all.media.close(Promise.resolve());
    all.calls.length = 0;
    expect(use(all.media)).toBe('off');
    expect(all.calls).toEqual([]);
  });

  it('у поднятого слоя каждый вызов доходит до шифратора', () => {
    const all = ready();
    expect(use(all.media)).toBe('sent');
    expect(all.calls).toEqual([
      ['setSendKey', 1, material(1)],
      ['expireSendKeys', 1, 10],
      ['requestKeyFrame'],
      ['addReceiveKey', 'a', 1, material(2)],
      ['setReceiveKeyTimes', 'a', 1, { silentAt: 1, dropAt: null }],
      ['removeReceiveKey', 'a', 1],
      ['forget', 'a'],
    ]);
  });

  it('события слоя приходят событиями порта; бросивший слушатель остальных не останавливает', () => {
    const all = bench();
    const failure = new Error('слушатель');
    all.media.keys.subscribe(() => {
      throw failure;
    });
    const later: MediaKeyEvent[] = [];
    const off = all.media.keys.subscribe((event) => later.push(event));
    all.media.prepare();
    const { events } = all;
    events.restarted();
    events.rotate(4);
    events.firstOpen('a', 4, 123.5);
    events.noKey('b', 7);
    events.exhausted('a', 3);
    events.keyRefused('a', 2);
    const expected: MediaKeyEvent[] = [
      { type: 'started' },
      { type: 'counter', generation: 4 },
      { type: 'first-open', member: 'a', generation: 4, at: 123.5 },
      { type: 'no-key', member: 'b', kid: 7 },
      { type: 'exhausted', member: 'a', generation: 3 },
      { type: 'key-refused', member: 'a', generation: 2 },
    ];
    expect(all.heard).toEqual(expected);
    expect(later).toEqual(expected);
    expect(reported).toEqual(expected.map(() => failure));
    off();
    events.rotate(5);
    expect(later).toHaveLength(expected.length);
  });
});

describe('есть ли чем отправлять', () => {
  it('с ответа «ушёл воркеру», а другие ответы ничего не меняют', () => {
    for (const answer of ['old', 'reused', 'off']) {
      const all = ready({ answer });
      all.media.keys.setSendKey(1, material(1));
      expect(all.media.sending(), answer).toBe(false);
    }
    const { media } = ready();
    expect(media.sending()).toBe(false);
    media.keys.setSendKey(1, material(1));
    expect(media.sending()).toBe(true);
  });

  it('запрет публикации — нет, снятый — снова да', () => {
    const { media } = ready();
    media.keys.setSendKey(1, material(1));
    media.keys.setPublish(false);
    expect(media.sending()).toBe(false);
    media.keys.setPublish(true);
    expect(media.sending()).toBe(true);
  });

  it('у нового воркера ключа нет — до следующего ключа', () => {
    const all = ready();
    all.media.keys.setSendKey(1, material(1));
    all.events.restarted();
    expect(all.media.sending()).toBe(false);
    all.media.keys.setSendKey(2, material(2));
    expect(all.media.sending()).toBe(true);
  });

  it('предел действует со своего мига и только на поколения, которые покрыл', () => {
    const { media } = ready();
    media.keys.setSendKey(3, material(3));
    media.keys.expireSendKeys(3, performance.now() + 1000);
    // Старший предел, покрывший не всё, ничего не закрывает — и того, что закрывает, не отменяет.
    media.keys.expireSendKeys(2, performance.now());
    expect(media.sending()).toBe(true);
    vi.advanceTimersByTime(1000);
    expect(media.sending()).toBe(false);
    media.keys.setSendKey(4, material(4));
    expect(media.sending()).toBe(true);
    media.keys.expireSendKeys(4, NaN);
    expect(media.sending()).toBe(false);
  });

  it('слой потерян или кончен — отправлять нечем', async () => {
    const lost = ready();
    lost.media.keys.setSendKey(1, material(1));
    lost.events.breach({ type: 'worker-lost' });
    expect(lost.media.sending()).toBe(false);
    const { media } = ready();
    media.keys.setSendKey(1, material(1));
    await media.close(Promise.resolve());
    expect(media.sending()).toBe(false);
  });
});

describe('ответил ли воркер', () => {
  /** Чем кончилось ожидание — и кончилось ли. */
  const outcome = (ready: Promise<void>) => {
    const seen = { now: 'ждём' };
    ready.then(
      () => (seen.now = 'ответил'),
      () => (seen.now = 'отказ'),
    );
    return seen;
  };

  it('ответил на вопрос о счётчиках — готов; молчит — ждём', async () => {
    const { media, cipher } = ready();
    let answer!: (stats: HostStats) => void;
    cipher.stats.mockImplementationOnce(() => new Promise((resolve) => (answer = resolve)));
    const seen = outcome(media.ready());
    await vi.advanceTimersByTimeAsync(60_000);
    expect(seen.now).toBe('ждём');
    answer({} as HostStats);
    await settle();
    expect(seen.now).toBe('ответил');
  });

  it('воркер умер, не ответив, — ждём нового: он поднялся — готов, больше не будет — отказ', async () => {
    const [first, second] = [ready(), ready()];
    const seen = [outcome(first.media.ready()), outcome(second.media.ready())];
    await settle();
    expect(seen.map(({ now }) => now)).toEqual(['ждём', 'ждём']);
    first.events.restarted();
    second.events.breach({ type: 'worker-lost' });
    await settle();
    expect(seen.map(({ now }) => now)).toEqual(['ответил', 'отказ']);
  });

  it('слой кончен, потерян или не поднят — отказ, а не вечное ожидание', async () => {
    const lost = ready();
    lost.events.breach({ type: 'worker-lost' });
    const closing = ready();
    const seen = [lost.media, closing.media, bench().media].map((media) => outcome(media.ready()));
    await closing.media.close(Promise.resolve());
    await settle();
    expect(seen.map(({ now }) => now)).toEqual(['отказ', 'отказ', 'отказ']);
  });
});

describe('ждём ли ключа участника', () => {
  it('пока ничего от него не открыли — и ещё две секунды после каждого «ключа нет»', () => {
    const { media, events } = ready();
    expect(media.awaiting('a')).toBe(true);
    events.firstOpen('a', 1, 0);
    expect(media.awaiting('a')).toBe(false);
    expect(media.awaiting('b')).toBe(true);
    events.noKey('a', 2);
    vi.advanceTimersByTime(1500);
    events.noKey('a', 2);
    vi.advanceTimersByTime(1999);
    expect(media.awaiting('a')).toBe(true);
    vi.advanceTimersByTime(1);
    expect(media.awaiting('a')).toBe(false);
  });

  it('устройство участника сменилось — ждём заново', () => {
    const { media, events } = ready();
    events.firstOpen('a', 1, 0);
    media.keys.forget('a');
    expect(media.awaiting('a')).toBe(true);
  });

  it('служебного не ждут никогда: ключа у него нет; ядро передумало — ответ по новой стороне', () => {
    const { media, events } = ready();
    const service = new Set(['bot']);
    const { reconsider } = media.attach(meeting().room, (identity) => service.has(identity));
    expect(media.awaiting('bot')).toBe(false);
    expect(media.awaiting('a')).toBe(true);
    service.delete('bot');
    reconsider('bot');
    expect(media.awaiting('bot')).toBe(true);
    events.firstOpen('bot', 1, 0);
    expect(media.awaiting('bot')).toBe(false);
    events.noKey('bot', 2);
    expect(media.awaiting('bot')).toBe(true);
    service.add('bot');
    reconsider('bot');
    expect(media.awaiting('bot')).toBe(false);
  });
});

describe('беды', () => {
  it('любое нарушение — конец доверия к слою, и сказано о нём один раз', () => {
    const breaches: Parameters<CipherEvents['breach']>[0][] = [
      { type: 'uncovered', end: sender, role: 'send', media: 'audio', error: 'OperationError' },
      { type: 'bypass', end: sender, role: 'send', media: 'video', missed: 3 },
      { type: 'worker-lost' },
      { type: 'control', about: 'send-key' },
    ];
    for (const breach of breaches) {
      const { events, troubles } = ready();
      events.breach(breach);
      expect(troubles, breach.type).toEqual([{ kind: 'lost' }]);
    }
    const { events, troubles } = ready();
    for (const breach of breaches) events.breach(breach);
    expect(troubles).toEqual([{ kind: 'lost' }]);
  });

  it('негодный кодек — раз на кодек, а молчание движка — каждый раз', () => {
    const { media, events, troubles } = ready();
    const h264 = { mimeType: 'video/H264', fmtp: 'packetization-mode=0' };
    events.unsupportedCodec(sender, h264);
    events.unsupportedCodec({} as RTCRtpSender, { ...h264, fmtp: '' });
    events.unwatched({} as RTCPeerConnection);
    events.unwatched({} as RTCPeerConnection);
    const seen = [{ kind: 'codec', mimeType: 'video/H264' }, { kind: 'unwatched' }, { kind: 'unwatched' }];
    expect(troubles).toEqual(seen);
    const off = media.onTrouble(() => {
      throw new Error('слушатель');
    });
    const later: MediaTrouble[] = [];
    media.onTrouble((trouble) => later.push(trouble));
    events.unwatched({} as RTCPeerConnection);
    expect(later).toEqual([{ kind: 'unwatched' }]);
    expect(reported).toHaveLength(1);
    off();
    events.unwatched({} as RTCPeerConnection);
    expect(reported).toHaveLength(1);
  });
});

/** Комната, какой её видит слой: события, участники и их дорожки. */
function meeting() {
  const localParticipant = Object.assign(new EventEmitter(), { trackPublications: new Map() });
  const remoteParticipants = new Map<string, { trackPublications: Map<string, unknown> }>();
  const one = Object.assign(new EventEmitter(), { localParticipant, remoteParticipants });
  const publish = (
    identity: string,
    source: Track.Source,
    receiver: unknown,
    stream = `stream-${identity}`,
  ) => {
    const track = receiver ? { receiver, mediaStream: { id: stream } } : undefined;
    const publication = { source, track };
    const participant = remoteParticipants.get(identity) ?? { trackPublications: new Map() };
    participant.trackPublications.set(String(participant.trackPublications.size), publication);
    remoteParticipants.set(identity, participant);
    if (track) one.emit(RoomEvent.TrackSubscribed, track, publication, { identity });
  };
  return { room: one as unknown as Room, one, localParticipant, publish };
}

describe('комната', () => {
  const SOURCES = [
    [Track.Source.Microphone, KIND.microphone],
    [Track.Source.Camera, KIND.camera],
    [Track.Source.ScreenShare, KIND.screen],
    [Track.Source.ScreenShareAudio, KIND.screenAudio],
  ] as const;

  it('служебному — открытый звук, остальным — только расшифрованное; решает ответ ядра', () => {
    const { media, calls } = ready();
    const { room, publish } = meeting();
    media.attach(room, (identity) => identity === 'bot');
    publish('a', Track.Source.Microphone, 'ra');
    publish('bot', Track.Source.Microphone, 'rb');
    expect(calls).toEqual([
      ['bindReceiver', 'ra', 'a', KIND.microphone, 'user', 'stream-a'],
      ['bindReceiver', 'rb', 'bot', KIND.microphone, 'service', 'stream-bot'],
    ]);
  });

  it('передумало ядро — дорожки этого участника привязаны заново тем же видом, чужие не тронуты', () => {
    const { media, calls } = ready();
    const { room, publish } = meeting();
    const service = new Set<string>();
    const { reconsider } = media.attach(room, (identity) => service.has(identity));
    publish('a', Track.Source.Microphone, 'ra');
    for (const [source] of SOURCES) publish('bot', source, `r-${source}`);
    // Не подписаны и источник без вида: привязывать нечего.
    publish('bot', Track.Source.Camera, undefined);
    publish('bot', Track.Source.Unknown, 'r-unknown');
    const first = calls.splice(0).slice(1);
    service.add('bot');
    reconsider('bot');
    expect(calls).toEqual(
      SOURCES.map(([source, kind]) => ['bindReceiver', `r-${source}`, 'bot', kind, 'service', 'stream-bot']),
    );
    // Вид — тот же, каким дорожку привязал слой.
    expect(first.map((call) => call[3])).toEqual(calls.map((call) => call[3]));
    calls.length = 0;
    service.delete('bot');
    reconsider('bot');
    expect(calls.map((call) => call[4])).toEqual(SOURCES.map(() => 'user'));
    calls.length = 0;
    reconsider('никого');
    expect(calls).toEqual([]);
  });

  it('снятая подписка о комнате больше не говорит', () => {
    const { media, calls } = ready();
    const { room, one, localParticipant, publish } = meeting();
    const { detach, reconsider } = media.attach(room, () => false);
    localParticipant.emit(ParticipantEvent.LocalSenderCreated, sender, { source: Track.Source.Camera });
    expect(calls).toEqual([['bindSender', sender, KIND.camera]]);
    calls.length = 0;
    detach();
    publish('a', Track.Source.Microphone, 'ra');
    reconsider('a');
    expect(calls).toEqual([]);
    expect(one.listenerCount(RoomEvent.TrackSubscribed)).toBe(0);
  });

  it('удержание — целым неотрицательным числом', () => {
    const { media, calls } = ready();
    const receiver = {} as RTCRtpReceiver;
    media.setHold(579.6);
    media.setHold(-20, receiver);
    media.releaseHold(receiver);
    expect(calls).toEqual([
      ['setHold', 580],
      ['setHold', 0, receiver],
      ['releaseHold', receiver],
    ]);
  });
});

describe('конец', () => {
  const ending = () => {
    const all = ready();
    all.media.onClosing(() => void all.calls.push(['stop']));
    let close!: () => void;
    let fail!: (error: unknown) => void;
    const room = new Promise<void>((resolve, reject) => {
      close = resolve;
      fail = reject;
    });
    return { ...all, room, closeRoom: close, failRoom: fail };
  };

  it('комната закрыта → слой ключей остановлен → шифратор разобран → заявка снята', async () => {
    const { media, names, room, closeRoom } = ending();
    let done = false;
    void media.close(room).then(() => (done = true));
    await vi.advanceTimersByTimeAsync(4000);
    expect(names()).toEqual([]);
    expect(done).toBe(false);
    closeRoom();
    await settle();
    expect(names()).toEqual(['stop', 'dispose', 'undo']);
    expect(done).toBe(true);
  });

  it('закрытие комнаты отклонено — это закрытая комната', async () => {
    const { media, names, room, failRoom } = ending();
    const end = media.close(room);
    failRoom(new Error('x'));
    await end;
    expect(names()).toEqual(['stop', 'dispose', 'undo']);
  });

  it('комната не закрылась за пять секунд — шифратор разобран, а заявка остаётся, и позже её никто не снимет', async () => {
    const { media, names, room, closeRoom } = ending();
    const end = media.close(room);
    await vi.advanceTimersByTimeAsync(4999);
    expect(names()).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    await end;
    expect(names()).toEqual(['stop', 'dispose']);
    closeRoom();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(names()).toEqual(['stop', 'dispose']);
  });

  it('второй конец — тот же итог, даже с другой комнатой', async () => {
    const { media, names, room, closeRoom } = ending();
    const first = media.close(room);
    const second = media.close(Promise.resolve());
    await settle();
    expect(names()).toEqual([]);
    closeRoom();
    await Promise.all([first, second]);
    expect(names()).toEqual(['stop', 'dispose', 'undo']);
  });

  it('до подъёма конец ничего не делает, но подняться уже не даёт', async () => {
    const all = bench();
    all.media.onClosing(() => void all.calls.push(['stop']));
    await all.media.close(new Promise(() => {}));
    expect(all.calls).toEqual([]);
    expect(() => all.media.prepare()).toThrow();
    expect(all.made).toBe(0);
  });

  it('бросившее на пути конца его не останавливает', async () => {
    const all = ready();
    all.media.onClosing(() => {
      throw new Error('стоп');
    });
    all.cipher.dispose.mockImplementationOnce(() => {
      throw new Error('разбор');
    });
    await all.media.close(Promise.resolve());
    expect(all.names()).toEqual(['undo']);
    expect(reported).toHaveLength(2);
  });

  it('слой ключей, поднявшийся позже конца, остановлен сразу — и один раз', async () => {
    const { media } = ready();
    await media.close(Promise.resolve());
    const stop = vi.fn();
    media.onClosing(stop);
    expect(stop).toHaveBeenCalledTimes(1);
    await media.close(Promise.resolve());
    expect(stop).toHaveBeenCalledTimes(1);
  });

  it('пока комната закрывается, ключи ещё работают: снятый должен замолчать сразу', async () => {
    const { media, calls, room, closeRoom } = ending();
    const end = media.close(room);
    media.keys.expireSendKeys(1, 5);
    expect(calls).toEqual([['expireSendKeys', 1, 5]]);
    closeRoom();
    await end;
  });
});

describe('счётчики', () => {
  const timing = (sum: number, max: number) => ({ sum, count: 1, max, slow: 0 });
  const pipe = (id: number, part: Record<string, unknown>) => ({
    id,
    role: 'send',
    media: 'audio',
    api: 'script',
    kind: KIND.screenAudio,
    mode: 'user',
    waiting: 1,
    writeErrors: 0,
    keyFrameUnavailable: 0,
    startStalls: 0,
    startRequests: 0,
    excess: id,
    send: null,
    receive: null,
    ...part,
  });

  it('суммы по концам и свои числа — без списка концов и без личностей', async () => {
    const all = ready();
    all.events.keyFrame(sender);
    all.events.keyFrame(sender);
    all.events.unwatched({} as RTCPeerConnection);
    all.cipher.stats.mockResolvedValueOnce({
      generation: 5,
      halted: true,
      failed: 1,
      dropped: 2,
      staleBindings: 4,
      pipes: [
        pipe(1, { send: { in: 10, sealed: 9, seal: timing(1.5, 1) } }),
        pipe(2, { send: { in: 5, sealed: 5, seal: timing(2, 2) } }),
        pipe(3, { role: 'receive', receive: { in: 7, auth: 1, open: timing(1, 1) } }),
      ],
    } as unknown as HostStats);
    const told = Object.entries(await all.media.stats()).filter(([name]) => !name.startsWith('audio.'));
    expect(Object.fromEntries(told)).toEqual({
      generation: 5,
      halted: 1,
      failed: 1,
      dropped: 2,
      staleBindings: 4,
      pipes: 3,
      waiting: 3,
      writeErrors: 0,
      keyFrameUnavailable: 0,
      startStalls: 0,
      startRequests: 0,
      excess: 3,
      'send.in': 15,
      'send.sealed': 14,
      'send.seal.sum': 3.5,
      'send.seal.count': 2,
      'send.seal.max': 2,
      'send.seal.slow': 0,
      'receive.in': 7,
      'receive.auth': 1,
      'receive.open.sum': 1,
      'receive.open.count': 1,
      'receive.open.max': 1,
      'receive.open.slow': 0,
      foreignTransforms: 3,
      keyFrameAsked: 2,
      unwatched: 1,
    });
  });

  it('кадры — ещё и порознь, звук и картинка: сумма прячет звук, прошедший мимо слоя', async () => {
    const all = ready();
    all.cipher.stats.mockResolvedValueOnce({
      ...{ generation: 5, halted: false, failed: 0, dropped: 0, staleBindings: 0 },
      pipes: [
        pipe(1, { send: { in: 10, sealed: 0 } }),
        pipe(2, { media: 'video', send: { in: 5, sealed: 5 } }),
        pipe(3, { role: 'receive', receive: { opened: 2 } }),
        pipe(4, { role: 'receive', receive: { opened: 1 } }),
        pipe(5, { role: 'receive', media: 'video', receive: { opened: 4 } }),
      ],
    } as unknown as HostStats);
    expect(await all.media.stats()).toMatchObject({
      ...{ 'send.sealed': 5, 'audio.send.sealed': 0, 'video.send.sealed': 5 },
      ...{ 'receive.opened': 7, 'audio.receive.opened': 3, 'video.receive.opened': 4 },
    });
  });

  it('воркера нет, слой не поднят или кончен — пусто', async () => {
    const all = bench();
    expect(await all.media.stats()).toEqual({});
    all.media.prepare();
    expect(await all.media.stats()).toEqual({});
    await all.media.close(Promise.resolve());
    expect(await all.media.stats()).toEqual({});
  });
});

describe('на настоящем шифраторе', () => {
  beforeEach(() => vi.stubGlobal('Worker', FakeWorker));
  afterEach(() => vi.unstubAllGlobals());

  const real = () => {
    const web = fakeRtc();
    const workers: FakeWorker[] = [];
    const media = createEncryptedMedia({
      cipher: (events) =>
        living(
          new MediaCipher({
            createWorker: () => {
              workers.push(new FakeWorker());
              return workers.at(-1) as unknown as Worker;
            },
            events,
          }),
        ),
    });
    const troubles: MediaTrouble[] = [];
    media.onTrouble((trouble) => troubles.push(trouble));
    media.prepare();
    workers[0]!.say({ t: 'ready' });
    return { web, workers, media, troubles };
  };

  it('ядро назвало бота служебным позже, чем пришла его дорожка: привязка того же приёмника становится служебной', () => {
    const { web, workers, media } = real();
    const { room, publish } = meeting();
    const service = new Set<string>();
    const { reconsider } = media.attach(room, (identity) => service.has(identity));
    const pc = web.connect(media.rtcConfig() as Record<string, unknown>);
    const section = pc.addTransceiver('audio');
    pc.give(section, 'stream-bot');
    publish('bot', Track.Source.Microphone, section.receiver);
    service.add('bot');
    reconsider('bot');
    const id = web.idOf(section.receiver);
    const bound = { t: 'bind-receiver', id, identity: 'bot', kind: KIND.microphone };
    expect(workers[0]!.of('bind-receiver')).toEqual([
      { ...bound, mode: 'user' },
      { ...bound, mode: 'service' },
    ]);
  });

  it('воркер так и не ответил — слой потерян, а после конца страница снова обычная', async () => {
    const { web, media, workers, troubles } = real();
    // Три замены за минуту, четвёртой нет: смерть без ответа — тоже потраченная попытка.
    workers[0]!.onerror!();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(troubles).toEqual([{ kind: 'lost' }]);
    expect(await media.close(Promise.resolve())).toBe(true);
    const open = web.connect({});
    const { receiver } = open.addTransceiver('audio');
    expect(web.transformOf(receiver)).toBeNull();
    await expect(open.setLocalDescription()).resolves.toBeUndefined();
  });

  it('комната не закрылась — страница не соединяется больше ни с кем', async () => {
    const { web, media } = real();
    const end = media.close(new Promise(() => {}));
    await vi.advanceTimersByTimeAsync(5000);
    expect(await end).toBe(false);
    const pc = web.connect({});
    expect(() => pc.addTransceiver('audio')).toThrow('not covered');
    await expect(pc.setLocalDescription()).rejects.toThrow('not covered');
  });
});
