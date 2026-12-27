import type { EventEmitter } from 'node:events';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { RoomEvent, Track } from 'livekit-client';
import type { RoomApi } from '../api/client';
import { noteFailure } from '../core/failure';
import type { AttachedRoom, MediaEncryption, MediaTrouble } from './encryption';
import { suspendReceiveHold, setReceiveHold, releaseReceiveHold } from './receive-hold';
import { unknownLink } from './link-quality';
import { MediaSession } from './session';

/**
 * Сеанс медиа в шифрованной встрече: слой поднят до первого соединения, отказ — конец встречи, а не открытый звук, конец
 * идёт по порядку. Комната и слой здесь подставные; настоящий слой под этим же сеансом — `e2ee/meeting/session.test.ts`.
 */

/** Всё, что случилось, — по порядку: комната, слой, удержание. */
const log = vi.hoisted(() => [] as string[]);

vi.mock('../core/failure', async (importOriginal) => {
  const failure = await importOriginal<typeof import('../core/failure')>();
  return { ...failure, noteFailure: vi.fn() };
});
vi.mock('./receive-hold', async (importOriginal) => {
  const hold = await importOriginal<typeof import('./receive-hold')>();
  return {
    ...hold,
    setReceiveHold: vi.fn(hold.setReceiveHold),
    releaseReceiveHold: vi.fn(hold.releaseReceiveHold),
    suspendReceiveHold: vi.fn(() => {
      log.push('suspend');
      const resume = hold.suspendReceiveHold();
      return () => {
        log.push('resume');
        resume();
      };
    }),
  };
});
vi.mock('livekit-client', async (importOriginal) => {
  const sdk = await importOriginal<typeof import('livekit-client')>();
  const { EventEmitter } = await import('node:events');
  class FakeRoom extends EventEmitter {
    state = 'disconnected';
    engine: unknown = { client: { sendAddTrack() {} } };
    remoteParticipants = new Map();
    localParticipant = {
      trackPublications: new Map(),
      isMicrophoneEnabled: false,
      isCameraEnabled: false,
      isScreenShareEnabled: false,
      getTrackPublication: () => undefined,
    };
    /** Чем кончается закрытие; тест ставит своё, чтобы комната закрывалась не сразу. */
    closing: Promise<void> = Promise.resolve();
    disconnect = vi.fn(async () => {
      log.push('disconnect');
      await this.closing;
      this.state = 'disconnected';
      this.emit(sdk.RoomEvent.Disconnected);
    });
    connect = vi.fn(async (..._args: unknown[]) => {
      log.push('connect');
      this.state = 'connected';
      this.emit(sdk.RoomEvent.Connected);
    });
    simulateScenario = vi.fn(async () => {});
  }
  return { ...sdk, Room: FakeRoom, createLocalAudioTrack: vi.fn() };
});

/** Преобразование удержания, которое ставит страница. */
class PageTransform {}
beforeAll(() => {
  // Один раз на файл: перехват удержания ставится на страницу один раз и навсегда.
  vi.stubGlobal(
    'Worker',
    class {
      postMessage() {}
    },
  );
  vi.stubGlobal('RTCRtpScriptTransform', PageTransform);
  vi.stubGlobal(
    'RTCPeerConnection',
    class {
      addTransceiver(_kind: string, _init: unknown) {
        return { receiver: { transform: null } };
      }
      close() {}
    },
  );
});
/** Ставит ли страница своё удержание на новую секцию приёма звука. */
const pageHolds = () =>
  new RTCPeerConnection().addTransceiver('audio', { direction: 'recvonly' }).receiver.transform !== null;

const REFUSED = 'Не удалось включить шифрование. Обновите страницу и войдите снова';
const HELD = 'Чтобы снова звонить, перезагрузите страницу: прежняя зашифрованная встреча на ней не закрылась';
const LOST = 'Шифрование на этой странице остановилось. Войдите снова';

interface Inner {
  receiveHoldMs: number;
  syncReceiveHold(): void;
  tunePlayout(): Promise<void>;
  checkLive(): Promise<void>;
  reportConnection(...args: unknown[]): void;
  connected(): void;
  playout: { tick(...args: unknown[]): Promise<unknown[]> };
  silence: { stall(): 'begin' | 'end' | null; observe(...args: unknown[]): boolean };
  orderedPath: { observe(...args: unknown[]): void };
  localNetworks: { changed(now: number): Promise<boolean> };
  callQuality: { summary(): object | null };
  cameraGuard: { deps: { healing(active: boolean): void; starving(active: boolean): void } };
  cameraWatch: Map<string, unknown>;
}

const sessions: MediaSession[] = [];
/** Комнаты, закрытие которых тест держит: отпускаются в конце, чтобы следующий тест не ждал чужого конца. */
const releases: (() => void)[] = [];

/** `null` — встреча открыта, как сегодня у каждого. */
function meeting(e2ee: number | null = 1, Session = MediaSession) {
  const api = {
    admission: { participantId: 'self', snapshot: e2ee === null ? {} : { e2ee } },
    snapshot: vi.fn(async () => ({ participants: [{ id: 'self', generation: 1 }] })),
    command: vi.fn(async () => ({})),
    token: vi.fn(async () => {
      log.push('token');
      return { url: 'ws://localhost', token: 'test' };
    }),
    resume: vi.fn(async () => {}),
  };
  const ended = vi.fn();
  const media = new Session(api as unknown as RoomApi, ended);
  sessions.push(media);
  const room = media.room as unknown as EventEmitter & {
    state: string;
    closing: Promise<void>;
    remoteParticipants: Map<string, unknown>;
    connect: ReturnType<typeof vi.fn>;
    disconnect: ReturnType<typeof vi.fn>;
  };
  /** Держать закрытие комнаты; возвращённое — закрылась. */
  const hold = () => {
    let release!: () => void;
    room.closing = new Promise((resolve) => (release = resolve));
    releases.push(release);
    return release;
  };
  return { api, ended, media, room, hold, inner: media as unknown as Inner };
}

/** Слой, который только записывает, что ему говорят. */
function layer() {
  let tell: (trouble: MediaTrouble) => void = () => {};
  const attached = { detach: vi.fn(() => void log.push('detach')), reconsider: vi.fn() };
  let service!: (identity: string) => boolean;
  const one = {
    prepare: vi.fn(() => void log.push('prepare')),
    rtcConfig: vi.fn((base?: RTCConfiguration) => ({ ...base, bundlePolicy: 'max-bundle' as const })),
    attach: vi.fn((_room: unknown, answer: (identity: string) => boolean): AttachedRoom => {
      log.push('attach');
      service = answer;
      return attached;
    }),
    setHold: vi.fn(
      (ms: number, receiver?: RTCRtpReceiver) => void log.push(`hold ${ms}${receiver ? ' one' : ''}`),
    ),
    releaseHold: vi.fn(),
    sending: vi.fn(() => true),
    awaiting: vi.fn((_identity: string) => false),
    ready: vi.fn(async (): Promise<void> => void log.push('ready')),
    onTrouble: vi.fn((listener: typeof tell) => {
      log.push('listen');
      tell = listener;
      return () => (tell = () => {});
    }),
    close: vi.fn(async (roomClosed: Promise<unknown>) => {
      log.push('close');
      await roomClosed.catch(() => {});
      log.push('closed');
      return true;
    }),
  } satisfies MediaEncryption;
  return {
    one,
    attached,
    load: vi.fn(async (): Promise<MediaEncryption> => {
      log.push('load');
      return one;
    }),
    trouble: (trouble: MediaTrouble) => tell(trouble),
    isService: (identity: string) => service(identity),
  };
}

/** Шифрованная встреча с готовым слоем, уже соединённая. */
async function sealed() {
  const all = { ...meeting(), ...layer() };
  all.media.encryption = all.load;
  await all.media.start();
  return all;
}
const flush = async () => {
  for (let i = 0; i < 100; i++) await Promise.resolve();
};

beforeEach(() => {
  log.length = 0;
  vi.clearAllMocks();
});
afterEach(async () => {
  for (const session of sessions.splice(0)) session.dispose();
  for (const release of releases.splice(0)) release();
  await flush();
  vi.useRealTimers();
  localStorage.clear();
  vi.restoreAllMocks();
});

describe('подъём до соединения', () => {
  it('прежний сеанс кончен → удержание уступлено → слой загружен, поднят, подписан → только потом пропуск и соединение', async () => {
    const { media, room, inner, load, one } = await sealed();
    expect(log).toEqual([
      'suspend',
      'load',
      'prepare',
      'attach',
      `hold ${inner.receiveHoldMs}`,
      'ready',
      'listen',
      'token',
      'connect',
    ]);
    expect(inner.receiveHoldMs).toBeGreaterThan(0);
    expect(load).toHaveBeenCalledTimes(1);
    expect(one.attach.mock.calls[0]![0]).toBe(media.room);
    expect(room.connect).toHaveBeenCalledTimes(1);
  });

  it('подъём без соединения — и соединение берёт его же, сколько ни зови', async () => {
    const all = { ...meeting(), ...layer() };
    all.media.encryption = all.load;
    await Promise.all([all.media.raise(), all.media.raise()]);
    expect(all.one.prepare).toHaveBeenCalledTimes(1);
    expect(all.room.connect).not.toHaveBeenCalled();
    expect(all.api.token).not.toHaveBeenCalled();
    await all.media.start();
    expect(all.room.connect).toHaveBeenCalledTimes(1);
    expect(all.load).toHaveBeenCalledTimes(1);
  });

  it('профиль встречи — любое число: ноль — тоже шифрованная', async () => {
    const { media, room, load } = { ...meeting(0), ...layer() };
    media.encryption = load;
    await media.start();
    expect(load).toHaveBeenCalledTimes(1);
    expect(room.connect).toHaveBeenCalledTimes(1);
  });

  it('настройки соединения проходят через слой — и обычные, и «только TURN по TLS»', async () => {
    const plain = await sealed();
    expect(plain.one.rtcConfig).toHaveBeenCalledWith(undefined);
    expect(plain.room.connect.mock.calls[0]![2]).toMatchObject({ rtcConfig: { bundlePolicy: 'max-bundle' } });
    localStorage.setItem('cord:relay', 'tls');
    const relay = await sealed();
    expect(relay.one.rtcConfig.mock.calls[0]![0]).toMatchObject({ iceTransportPolicy: 'relay' });
    expect(relay.room.connect.mock.calls[0]![2]).toMatchObject({
      rtcConfig: { iceTransportPolicy: 'relay', bundlePolicy: 'max-bundle' },
    });
  });

  it('прежний сеанс этой страницы ещё закрывает комнату — слой ждёт, даже если тот был открытым', async () => {
    const before = meeting(null);
    const release = before.hold();
    before.media.dispose();
    const { media, load, room } = { ...meeting(), ...layer() };
    media.encryption = load;
    const started = media.start();
    await flush();
    expect(load).not.toHaveBeenCalled();
    release();
    await started;
    expect(load).toHaveBeenCalledTimes(1);
    expect(room.connect).toHaveBeenCalledTimes(1);
  });

  it('возврат связи и переезд внутри сеанса: слой тот же, подписка одна', async () => {
    const { media, api, room, one, load } = await sealed();
    api.token.mockResolvedValue({ url: 'ws://other', token: 'test' });
    await media.relocate();
    await vi.waitFor(() => expect(room.connect).toHaveBeenCalledTimes(2));
    expect(room.disconnect).toHaveBeenCalledWith(false);
    expect(load).toHaveBeenCalledTimes(1);
    for (const once of [one.prepare, one.attach, one.onTrouble]) expect(once).toHaveBeenCalledTimes(1);
    expect(one.close).not.toHaveBeenCalled();
    expect(suspendReceiveHold).toHaveBeenCalledTimes(1);
    expect(room.connect.mock.calls[1]![2]).toMatchObject({ rtcConfig: { bundlePolicy: 'max-bundle' } });
  });

  it('встреча переехала, пока слой поднимался, — слой не поднимается второй раз, вход один', async () => {
    const all = { ...meeting(), ...layer() };
    let give!: (one: MediaEncryption) => void;
    all.media.encryption = vi.fn(() => new Promise<MediaEncryption>((resolve) => (give = resolve)));
    const started = all.media.start();
    await flush();
    await all.media.relocate();
    all.api.token.mockClear();
    give(all.one);
    await started;
    await vi.waitFor(() => expect(all.room.connect).toHaveBeenCalledTimes(1));
    expect(all.media.encryption).toHaveBeenCalledTimes(1);
    expect(all.one.prepare).toHaveBeenCalledTimes(1);
    // Уступивший вход пропуска не просит.
    expect(all.api.token).toHaveBeenCalledTimes(1);
  });
});

describe('слой не поднялся — встреча кончается словами, медиа не соединяется', () => {
  const failures: [string, (all: ReturnType<typeof layer>) => void, string, boolean][] = [
    [
      'часть страницы не загрузилась',
      ({ load }) =>
        load.mockRejectedValueOnce(new TypeError('Failed to fetch dynamically imported module: /x')),
      'offline',
      false,
    ],
    [
      'движок не умеет',
      ({ one }) =>
        one.prepare.mockImplementationOnce(() => {
          throw new DOMException('подробность', 'NotSupportedError');
        }),
      'unsupported',
      true,
    ],
    [
      'заявку не взяли',
      ({ one }) =>
        one.attach.mockImplementationOnce(() => {
          throw new Error('подробность');
        }),
      'other',
      true,
    ],
  ];
  it.each(failures)('%s', async (_, fail, kind, loaded) => {
    const all = { ...meeting(), ...layer() };
    fail(all);
    all.media.encryption = all.load;
    await all.media.start();
    await flush();
    expect(all.room.connect).not.toHaveBeenCalled();
    expect(all.api.token).not.toHaveBeenCalled();
    expect(all.ended.mock.calls).toEqual([[REFUSED]]);
    expect(all.media.state.get().status).toBe('ended');
    expect(all.one.close).toHaveBeenCalledTimes(loaded ? 1 : 0);
    expect(log.at(-1)).toBe('resume');
    expect(pageHolds()).toBe(true);
    // Наружу — только вид отказа: текст исключения мог бы рассказать лишнее.
    expect(vi.mocked(noteFailure).mock.calls).toEqual([['call', kind]]);
  });

  it('связка слой не дала — отказ, а не открытая встреча', async () => {
    const { media, room, api, ended } = meeting();
    await media.start();
    expect(room.connect).not.toHaveBeenCalled();
    expect(api.token).not.toHaveBeenCalled();
    expect(ended.mock.calls).toEqual([[REFUSED]]);
    expect(vi.mocked(noteFailure).mock.calls).toEqual([['call', 'unsupported']]);
  });

  it('подъём без соединения отклонён, и встреча кончена так же', async () => {
    const { media, ended } = meeting();
    await expect(media.raise()).rejects.toThrow();
    expect(ended.mock.calls).toEqual([[REFUSED]]);
    await expect(media.raise()).rejects.toThrow();
    expect(ended).toHaveBeenCalledTimes(1);
  });

  it('прежний сеанс так и не кончился — отказ по сроку, удержание не тронуто', async () => {
    vi.useFakeTimers();
    const before = meeting(null);
    before.hold();
    before.media.dispose();
    const { media, room, ended, load } = { ...meeting(), ...layer() };
    media.encryption = load;
    void media.start();
    await vi.advanceTimersByTimeAsync(9_999);
    expect(ended).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(ended.mock.calls).toEqual([[REFUSED]]);
    expect(load).not.toHaveBeenCalled();
    expect(room.connect).not.toHaveBeenCalled();
    expect(suspendReceiveHold).not.toHaveBeenCalled();
    expect(vi.mocked(noteFailure).mock.calls).toEqual([['call', 'timeout']]);
  });

  it('часть страницы так и не пришла — отказ по сроку; опоздавший слой кончается, не поднявшись', async () => {
    vi.useFakeTimers();
    const all = { ...meeting(), ...layer() };
    let give!: (one: MediaEncryption) => void;
    all.media.encryption = () => new Promise((resolve) => (give = resolve));
    void all.media.start();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(all.ended.mock.calls).toEqual([[REFUSED]]);
    expect(pageHolds()).toBe(true);
    give(all.one);
    await flush();
    expect(all.one.prepare).not.toHaveBeenCalled();
    expect(all.one.close).toHaveBeenCalledTimes(1);
    expect(all.room.connect).not.toHaveBeenCalled();
  });
});

describe('слой обязан ответить раньше, чем встреча соединится', () => {
  /** Слой, ответа которого ждут: ответит или откажет, когда велит тест. */
  function silent() {
    const all = { ...meeting(), ...layer() };
    all.media.encryption = all.load;
    let answer!: () => void;
    let refuse!: (error: Error) => void;
    all.one.ready.mockImplementation(
      () =>
        new Promise<void>((resolve, reject) => {
          answer = resolve;
          refuse = reject;
        }),
    );
    return { ...all, answer: () => answer(), refuse: () => refuse(new Error('подробность')) };
  }

  it('ответил — подъём готов, и только тогда просят пропуск', async () => {
    const { media, api, room, answer } = silent();
    const raised = vi.fn();
    void media.raise().then(raised);
    const started = media.start();
    await flush();
    expect(raised).not.toHaveBeenCalled();
    expect(api.token).not.toHaveBeenCalled();
    answer();
    await started;
    expect(raised).toHaveBeenCalledTimes(1);
    expect(room.connect).toHaveBeenCalledTimes(1);
  });

  it('молчит пять секунд — обычный отказ: ничего не соединено, поднятое кончено; поздний ответ не меняет ничего', async () => {
    vi.useFakeTimers();
    const { media, api, room, one, ended, answer } = silent();
    void media.start();
    await vi.advanceTimersByTimeAsync(4_999);
    expect(ended).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(ended.mock.calls).toEqual([[REFUSED]]);
    expect(one.close).toHaveBeenCalledTimes(1);
    expect(pageHolds()).toBe(true);
    expect(vi.mocked(noteFailure).mock.calls).toEqual([['call', 'timeout']]);
    answer();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(ended).toHaveBeenCalledTimes(1);
    expect(one.onTrouble).not.toHaveBeenCalled();
    expect(api.token).not.toHaveBeenCalled();
    expect(room.connect).not.toHaveBeenCalled();
  });

  it('человек ушёл, пока ждали ответа, — подъём отклонён молча, поднятое кончено', async () => {
    const { media, room, one, ended, answer } = silent();
    const raised = media.raise();
    await flush();
    media.dispose();
    answer();
    await expect(raised).rejects.toThrow();
    expect(one.onTrouble).not.toHaveBeenCalled();
    expect(one.close).toHaveBeenCalledTimes(1);
    expect(room.connect).not.toHaveBeenCalled();
    expect(ended).not.toHaveBeenCalled();
    expect(noteFailure).not.toHaveBeenCalled();
  });

  it('слой сам сказал, что не поднимется, — тот же отказ, не дожидаясь срока', async () => {
    const { media, room, ended, refuse } = silent();
    const started = media.start();
    await flush();
    refuse();
    await started;
    expect(ended.mock.calls).toEqual([[REFUSED]]);
    expect(room.connect).not.toHaveBeenCalled();
  });
});

describe('открытая встреча — та же, что была', () => {
  it('ни одна ветка шифрования не исполняется, даже если слой дали', async () => {
    const all = { ...meeting(null), ...layer() };
    const { media, api, room, inner, one, load } = all;
    media.encryption = load;
    await media.raise();
    // Ни одного нового ожидания: пропуск спрошен в том же отрезке, что и вход.
    const started = media.start();
    expect(api.token).toHaveBeenCalledTimes(1);
    await started;
    expect(room.connect.mock.calls).toEqual([
      [
        'ws://localhost',
        'test',
        {
          autoSubscribe: false,
          peerConnectionTimeout: 10000,
          websocketTimeout: 5000,
          subscriberAllowPause: true,
        },
      ],
    ]);
    media.setServiceParticipants(['bot']);
    inner.receiveHoldMs = -1;
    inner.syncReceiveHold();
    expect(vi.mocked(setReceiveHold).mock.lastCall).toEqual([inner.receiveHoldMs]);
    room.emit(RoomEvent.TrackSubscribed, ...track('peer', Track.Source.Microphone));
    room.emit(RoomEvent.TrackSubscribed, ...track('bot', Track.Source.Microphone));
    expect(releaseReceiveHold).toHaveBeenCalled();
    await inner.tunePlayout();
    await inner.checkLive();
    media.dispose();
    await flush();
    expect(load).not.toHaveBeenCalled();
    for (const called of Object.values(one)) expect(called).not.toHaveBeenCalled();
    expect(suspendReceiveHold).not.toHaveBeenCalled();
    expect(all.ended).not.toHaveBeenCalled();
    expect(pageHolds()).toBe(true);
  });

  it('после шифрованной: удержание снова у страницы, а вход ждёт, пока прежняя отпустит соединения', async () => {
    const before = await sealed();
    expect(pageHolds()).toBe(false);
    const release = before.hold();
    before.media.dispose();
    const { media, room, api } = meeting(null);
    const started = media.start();
    await flush();
    // Соединение, рождённое под ещё живой заявкой прежнего сеанса, осталось бы немым.
    expect(api.token).not.toHaveBeenCalled();
    release();
    await started;
    expect(room.connect).toHaveBeenCalledTimes(1);
    expect(pageHolds()).toBe(true);
    // А следующей ждать уже нечего.
    media.dispose();
    const next = meeting(null);
    void next.media.start();
    expect(next.api.token).toHaveBeenCalledTimes(1);
  });

  it('открытая, шифрованная, открытая, шифрованная — на одной странице удержание всегда у кого-то одного', async () => {
    for (const e2ee of [null, 1, null, 1, 1, null]) {
      const all = { ...meeting(e2ee), ...layer() };
      if (e2ee) all.media.encryption = all.load;
      await all.media.start();
      expect(all.room.connect).toHaveBeenCalledTimes(1);
      expect(pageHolds()).toBe(!e2ee);
      expect(all.one.setHold.mock.calls.length).toBe(e2ee ? 1 : 0);
      all.media.dispose();
    }
    await flush();
    expect(pageHolds()).toBe(true);
  });
});

/** Дорожка собеседника — как её отдаёт событие подписки. */
function track(identity: string, source: Track.Source, receiver = {} as RTCRtpReceiver) {
  const kind =
    source === Track.Source.Camera || source === Track.Source.ScreenShare
      ? Track.Kind.Video
      : Track.Kind.Audio;
  const remote = { kind, receiver, getRTCStatsReport: async () => undefined };
  return [remote, { trackSid: `TR_${identity}`, source, kind, track: remote }, { identity }] as const;
}

describe('во время встречи', () => {
  it('удержание ведёт слой: общее, музыке — своё, речи — отпущено', async () => {
    const { media, room, inner, one } = await sealed();
    vi.mocked(setReceiveHold).mockClear();
    one.setHold.mockClear();
    media.setServiceParticipants(['bot'], ['bot']);
    inner.receiveHoldMs = -1;
    inner.syncReceiveHold();
    expect(one.setHold.mock.calls).toEqual([[inner.receiveHoldMs]]);
    const [voice, music] = [{} as RTCRtpReceiver, {} as RTCRtpReceiver];
    room.emit(RoomEvent.TrackSubscribed, ...track('peer', Track.Source.Microphone, voice));
    expect(one.releaseHold.mock.calls).toEqual([[voice]]);
    room.emit(RoomEvent.TrackSubscribed, ...track('bot', Track.Source.Microphone, music));
    expect(one.setHold.mock.lastCall).toEqual([expect.any(Number), music]);
    expect(setReceiveHold).not.toHaveBeenCalled();
    expect(releaseReceiveHold).not.toHaveBeenCalled();
  });

  it('открытый звук — только боту музыки: другое служебное слово ядра его не открывает', async () => {
    const { media, attached, isService } = await sealed();
    // Борис вошёл человеком, и вдруг ядро зовёт его служебным; второго такого во встрече не было вовсе.
    media.setServiceParticipants(['bot', 'boris', 'ghost'], ['bot']);
    expect(['bot', 'boris', 'ghost'].map(isService)).toEqual([true, false, false]);
    expect(attached.reconsider.mock.calls).toEqual([['bot']]);
  });

  it('ядро передумало, кто бот музыки, — привязать заново только их', async () => {
    const { media, attached, isService } = await sealed();
    const setMusic = (ids: string[]) => media.setServiceParticipants(ids, ids);
    setMusic(['bot', 'radio']);
    expect(attached.reconsider.mock.calls).toEqual([['bot'], ['radio']]);
    expect(isService('bot')).toBe(true);
    expect(isService('peer')).toBe(false);
    attached.reconsider.mockClear();
    attached.reconsider.mockImplementation((identity: string) =>
      // К этому мигу слой уже должен спрашивать новый ответ.
      expect(isService(identity)).toBe(identity === 'peer'),
    );
    setMusic(['radio', 'peer']);
    expect(attached.reconsider.mock.calls.map(([identity]) => identity).sort()).toEqual(['bot', 'peer']);
    setMusic(['peer', 'radio']);
    expect(attached.reconsider).toHaveBeenCalledTimes(2);
  });

  it('слой потерян — встреча кончена один раз, что бы он ни говорил потом', async () => {
    const { media, ended, trouble, one } = await sealed();
    trouble({ kind: 'lost' });
    trouble({ kind: 'lost' });
    trouble({ kind: 'codec', mimeType: 'video/H264' });
    expect(ended.mock.calls).toEqual([[LOST]]);
    expect(media.state.get().status).toBe('ended');
    expect(one.close).toHaveBeenCalledTimes(1);
    expect(media.encryptionTrouble.get()).toEqual({ codecs: [], unwatched: 0 });
  });

  it('слой потерян раньше, чем пришёл пропуск, — медиа не соединяется', async () => {
    const all = { ...meeting(), ...layer() };
    all.media.encryption = all.load;
    all.api.token.mockImplementationOnce(async () => {
      all.trouble({ kind: 'lost' });
      return { url: 'ws://localhost', token: 'test' };
    });
    await all.media.start();
    expect(all.room.connect).not.toHaveBeenCalled();
    expect(all.ended.mock.calls).toEqual([[LOST]]);
  });

  it('негодный кодек и молчащий браузер — в состояние и числом в отчёт, встреча идёт', async () => {
    const { media, inner, ended, trouble } = await sealed();
    vi.spyOn(inner.callQuality, 'summary').mockReturnValue({ seconds: 60 });
    expect(media.callReport()).toEqual({ seconds: 60 });
    trouble({ kind: 'codec', mimeType: 'video/H264' });
    trouble({ kind: 'unwatched' });
    trouble({ kind: 'unwatched' });
    expect(media.encryptionTrouble.get()).toEqual({ codecs: ['video/H264'], unwatched: 2 });
    expect(media.callReport()).toEqual({ seconds: 60, cipherCodecs: 1, cipherUnwatched: 2 });
    expect(ended).not.toHaveBeenCalled();
    expect(media.state.get().status).toBe('connected');
    vi.mocked(inner.callQuality.summary).mockReturnValue(null);
    expect(media.callReport()).toBeNull();
  });
});

describe('сторожа не путают ожидание ключа с поломкой', () => {
  /** Опрос статистики с подменёнными отчётами: чужие камеры стоят, как скажет тест. */
  function polling(inner: Inner, people: string[]) {
    const counts = { freezes: 0 };
    vi.spyOn(inner.playout, 'tick').mockResolvedValue([]);
    vi.spyOn(inner.localNetworks, 'changed').mockResolvedValue(false);
    const define = (name: string, get: () => unknown) => Object.defineProperty(inner.playout, name, { get });
    define('reports', () => [new Map()]);
    define('link', () => ({ ...unknownLink, ice: 'connected' }));
    define('samples', () =>
      people.map((person) => ({
        id: `TR_${person}`,
        kind: 'video',
        source: 'camera',
        group: `${person}:camera`,
        sample: { timestamp: 0, freezeCount: counts.freezes, framesDecoded: 1 },
        targetMs: 0,
      })),
    );
    const observed = vi.spyOn(inner.orderedPath, 'observe');
    return {
      poll: async () => {
        counts.freezes++;
        await inner.tunePlayout();
        return observed.mock.lastCall![0] as { frozenPeople: number; playingPeople: number };
      },
    };
  }

  it('камера, чей ключ ещё в дороге, замершей не считается; ключ пришёл — считается', async () => {
    const { inner, one } = await sealed();
    const { poll } = polling(inner, ['ann', 'bob']);
    one.awaiting.mockImplementation((identity) => identity === 'ann');
    await poll();
    expect(await poll()).toMatchObject({ frozenPeople: 1, playingPeople: 1 });
    one.awaiting.mockReturnValue(false);
    // Накопленное за ожидание не в счёт: первый замер после него — точка отсчёта.
    expect(await poll()).toMatchObject({ frozenPeople: 1 });
    expect(await poll()).toMatchObject({ frozenPeople: 2 });
  });

  /** Камера и экран одного человека: кадры не собираются никогда, байт в миллисекунду — сколько велит тест. */
  function watching({ room, inner }: Awaited<ReturnType<typeof sealed>>, rate: number) {
    polling(inner, []);
    const started = Date.now();
    const setSubscribed = vi.fn();
    const inbound = { type: 'inbound-rtp', kind: 'video', framesReceived: 1, framesDecoded: 0 };
    const publication = (sid: string, source: Track.Source) => ({
      trackSid: sid,
      source,
      kind: Track.Kind.Video,
      track: {
        kind: Track.Kind.Video,
        getRTCStatsReport: async () =>
          new Map([['in', { ...inbound, bytesReceived: rate * (Date.now() - started) }]]),
      } as object | undefined,
      isSubscribed: true,
      isEnabled: true,
      isMuted: false,
      isDesired: true,
      once: (_: string, done: () => void) => done(),
      off: vi.fn(),
      setSubscribed,
    });
    const camera = publication('TR_cam', Track.Source.Camera);
    const all = new Map([
      ['TR_cam', camera],
      ['TR_screen', publication('TR_screen', Track.Source.ScreenShare)],
    ]);
    room.remoteParticipants.set('ann', {
      identity: 'ann',
      trackPublications: all,
      videoTrackPublications: all,
      audioTrackPublications: new Map(),
    });
    return {
      camera,
      setSubscribed,
      /** Сторож живёт по своему таймеру: раз в две секунды. */
      polls: (count: number) => vi.advanceTimersByTimeAsync(2000 * count),
    };
  }

  it('камера пуста, потому что ключ ещё в дороге, — сторож её не чинит; ключ есть, а кадров нет — чинит', async () => {
    vi.useFakeTimers();
    const all = await sealed();
    const { polls, setSubscribed } = watching(all, 25);
    await polls(1);
    all.one.awaiting.mockReturnValue(true);
    await polls(10);
    expect(setSubscribed).not.toHaveBeenCalled();
    all.one.awaiting.mockReturnValue(false);
    // Ожидание не копится в поломку: отсчёт — с первого замера после него.
    await polls(2);
    expect(setSubscribed).not.toHaveBeenCalled();
    await polls(4);
    expect(setSubscribed).toHaveBeenCalledWith(false);
  });

  it('от участника не идёт ни байта — ключ ни при чём, камеру чинят и до него', async () => {
    vi.useFakeTimers();
    const all = await sealed();
    const { polls, setSubscribed } = watching(all, 0);
    all.one.awaiting.mockReturnValue(true);
    await polls(6);
    expect(setSubscribed).toHaveBeenCalledWith(false);
  });

  it('камера так и не пришла после подписки — просят снова, не дожидаясь ключа', async () => {
    vi.useFakeTimers();
    const all = await sealed();
    const { polls, setSubscribed, camera } = watching(all, 0);
    camera.track = undefined;
    all.one.awaiting.mockReturnValue(true);
    await polls(6);
    expect(setSubscribed).toHaveBeenCalledWith(true);
  });

  it('нечем отправлять — ядру о молчании пути не говорим; стало чем, а путь всё молчит — говорим', async () => {
    const { inner, one } = await sealed();
    const { poll } = polling(inner, []);
    const told = vi.spyOn(inner, 'reportConnection').mockImplementation(() => {});
    const stall = vi.spyOn(inner.silence, 'stall').mockReturnValue(null);
    const kinds = () => told.mock.calls.map(([kind]) => kind);
    one.sending.mockReturnValue(false);
    stall.mockReturnValueOnce('begin');
    await poll();
    stall.mockReturnValueOnce('end');
    await poll();
    // О начале не сказали — и о конце говорить нечего.
    expect(kinds()).toEqual([]);
    stall.mockReturnValueOnce('begin');
    await poll();
    await poll();
    expect(kinds()).toEqual([]);
    one.sending.mockReturnValue(true);
    await poll();
    await poll();
    expect(kinds()).toEqual(['media.stall']);
    stall.mockReturnValueOnce('end');
    await poll();
    expect(kinds()).toEqual(['media.stall', 'media.restored']);
  });

  it('молчание, о котором не сказали, новым соединением забыто', async () => {
    const { inner, one } = await sealed();
    const { poll } = polling(inner, []);
    const told = vi.spyOn(inner, 'reportConnection').mockImplementation(() => {});
    const stall = vi.spyOn(inner.silence, 'stall').mockReturnValue(null);
    one.sending.mockReturnValue(false);
    stall.mockReturnValueOnce('begin');
    await poll();
    inner.connected();
    told.mockClear();
    one.sending.mockReturnValue(true);
    await poll();
    expect(told).not.toHaveBeenCalled();
  });

  it('своя камера стоит, потому что нечем шифровать, — причины зрителям не называем', async () => {
    const { media, inner, one } = await sealed();
    const { poll } = polling(inner, []);
    one.sending.mockReturnValue(false);
    inner.cameraGuard.deps.starving(true);
    expect(media.cameraHold.get()).toBeNull();
    one.sending.mockReturnValue(true);
    await poll();
    expect(media.cameraHold.get()).toBe('link');
    one.sending.mockReturnValue(false);
    await poll();
    expect(media.cameraHold.get()).toBeNull();
  });
});

describe('конец', () => {
  it('комната закрывается → слой кончен → подписка снята, удержание вернулось странице', async () => {
    const { media, room, one, hold } = await sealed();
    const release = hold();
    log.length = 0;
    media.dispose();
    media.dispose();
    // Для вызывающего конец по-прежнему в том же отрезке.
    expect(media.state.get().status).toBe('ended');
    expect(room.disconnect.mock.calls).toEqual([[true]]);
    await flush();
    expect(log).toEqual(['disconnect', 'close']);
    expect(pageHolds()).toBe(false);
    release();
    await flush();
    expect(log).toEqual(['disconnect', 'close', 'closed', 'resume', 'detach']);
    expect(pageHolds()).toBe(true);
    expect(one.close).toHaveBeenCalledTimes(1);
  });

  it('комната закрылась с ошибкой — конец тот же', async () => {
    const { media, room } = await sealed();
    room.disconnect.mockRejectedValueOnce(new Error('x'));
    media.dispose();
    await flush();
    expect(log.slice(-2)).toEqual(['resume', 'detach']);
    const next = { ...meeting(), ...layer() };
    next.media.encryption = next.load;
    await next.media.start();
    expect(next.room.connect).toHaveBeenCalledTimes(1);
  });

  it('следующий шифрованный сеанс поднимается только после полного конца прежнего', async () => {
    const before = await sealed();
    const release = before.hold();
    before.media.dispose();
    log.length = 0;
    const next = { ...meeting(), ...layer() };
    next.media.encryption = next.load;
    const started = next.media.start();
    await flush();
    expect(log).toEqual([]);
    release();
    await started;
    expect(log.slice(0, 5)).toEqual(['closed', 'resume', 'detach', 'suspend', 'load']);
  });

  it('человек ушёл, пока слой загружался: ничего не поднято и не соединено, удержание вернулось сразу', async () => {
    const all = { ...meeting(), ...layer() };
    let give!: (one: MediaEncryption) => void;
    all.media.encryption = () => new Promise((resolve) => (give = resolve));
    const started = all.media.start();
    await flush();
    expect(pageHolds()).toBe(false);
    all.media.dispose();
    all.media.dispose();
    await flush();
    expect(pageHolds()).toBe(true);
    give(all.one);
    await started;
    await flush();
    expect(all.one.prepare).not.toHaveBeenCalled();
    expect(all.one.close).toHaveBeenCalledTimes(1);
    expect(all.room.connect).not.toHaveBeenCalled();
    // Ушёл сам — говорить об отказе некому и не о чем.
    expect(all.ended).not.toHaveBeenCalled();
    expect(noteFailure).not.toHaveBeenCalled();
    expect(log.filter((one) => one === 'resume')).toHaveLength(1);
  });

  it('человек ушёл, пока ждали прежнего сеанса, — слой не загружается вовсе', async () => {
    const before = await sealed();
    const release = before.hold();
    before.media.dispose();
    const all = { ...meeting(), ...layer() };
    all.media.encryption = all.load;
    const started = all.media.start();
    await flush();
    all.media.dispose();
    release();
    await started;
    await flush();
    expect(all.load).not.toHaveBeenCalled();
    expect(all.ended).not.toHaveBeenCalled();
    expect(pageHolds()).toBe(true);
    await expect(all.media.raise()).rejects.toThrow();
  });
});

describe('страница, которой слой не вернул соединений', () => {
  /** Шифрованная встреча на новой странице кончилась тем, что ответил слой. */
  async function after(close: () => Promise<boolean>) {
    vi.resetModules();
    const { MediaSession: Session } = await import('./session');
    const before = { ...meeting(1, Session), ...layer() };
    before.media.encryption = before.load;
    before.one.close.mockImplementation(close);
    await before.media.start();
    before.media.dispose();
    const later = async (e2ee: number | null) => {
      const all = { ...meeting(e2ee, Session), ...layer() };
      all.media.encryption = all.load;
      await all.media.start();
      return all;
    };
    return { later };
  }

  it.each<[string, () => Promise<boolean>]>([
    ['комната не закрылась', async () => false],
    // Чем кончил слой, неизвестно — значит, хорошего не обещаем.
    ['конец слоя сорвался', () => Promise.reject(new Error('x'))],
  ])(
    '%s — следующая встреча, открытая и шифрованная, кончается своими словами и пропуска не просит',
    async (_, close) => {
      const { later } = await after(close);
      for (const e2ee of [null, 1, null]) {
        const { media, ended, api, room, load } = await later(e2ee);
        expect(ended.mock.calls).toEqual([[HELD]]);
        expect(media.state.get().status).toBe('ended');
        expect(api.token).not.toHaveBeenCalled();
        expect(room.connect).not.toHaveBeenCalled();
        expect(load).not.toHaveBeenCalled();
      }
    },
  );

  it('соединения возвращены — следующие встречи идут, как всегда', async () => {
    const { later } = await after(async () => true);
    for (const e2ee of [null, 1, null]) {
      const { media, ended, room } = await later(e2ee);
      expect(ended).not.toHaveBeenCalled();
      expect(room.connect).toHaveBeenCalledTimes(1);
      media.dispose();
    }
  });
});
