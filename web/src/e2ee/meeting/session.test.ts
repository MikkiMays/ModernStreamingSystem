import { Track } from 'livekit-client';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { RoomApi } from '../../api/client';
import { MediaSession } from '../../media/session';
import { MediaCipher } from '../media/host';
import { fakeRtc, FakeWorker, type FakeRtc } from '../media/testing-rtc';
import { createEncryptedMedia, type EncryptedMedia } from './media';

/**
 * Настоящий сеанс медиа над настоящим слоем: подставные только движок и комната SDK. Проверяется стык — чьё
 * преобразование стоит у приёмника, когда встречи одной страницы сменяют друг друга.
 */

vi.mock('livekit-client', async (importOriginal) => {
  const sdk = await importOriginal<typeof import('livekit-client')>();
  const { EventEmitter } = await import('node:events');
  class FakeRoom extends EventEmitter {
    state = 'disconnected';
    engine = { client: { sendAddTrack() {} } };
    remoteParticipants = new Map();
    localParticipant = Object.assign(new EventEmitter(), {
      trackPublications: new Map(),
      isMicrophoneEnabled: false,
      isCameraEnabled: false,
      isScreenShareEnabled: false,
      getTrackPublication: () => undefined,
    });
    pc: RTCPeerConnection | null = null;
    receiver: RTCRtpReceiver | null = null;
    closing: Promise<void> = Promise.resolve();
    async disconnect() {
      await this.closing;
      this.pc?.close();
      this.state = 'disconnected';
      this.emit(sdk.RoomEvent.Disconnected);
    }
    /** Как SDK: соединение — с переданными настройками, секция звука, описание. */
    async connect(_url: string, _token: string, { rtcConfig }: { rtcConfig?: RTCConfiguration }) {
      this.pc = new RTCPeerConnection({ ...rtcConfig });
      this.receiver = this.pc.addTransceiver('audio', { direction: 'recvonly' }).receiver;
      await this.pc.setLocalDescription();
      this.state = 'connected';
      this.emit(sdk.RoomEvent.Connected);
    }
  }
  return { ...sdk, Room: FakeRoom, createLocalAudioTrack: vi.fn() };
});

/** Воркер удержания самой страницы. */
class PageWorker {
  postMessage() {}
}
/** Воркер слоя, который отвечает сразу. */
class LiveWorker extends FakeWorker {
  override postMessage(...args: Parameters<FakeWorker['postMessage']>) {
    super.postMessage(...args);
    const [message] = args;
    if (message.t === 'init') queueMicrotask(() => this.say({ t: 'ready' }));
    if (message.t === 'stats')
      queueMicrotask(() =>
        this.say({
          t: 'stats',
          request: message.request,
          stats: { generation: null, halted: false, failed: 0, dropped: 0, pipes: [] },
        }),
      );
  }
}
let web: FakeRtc;
beforeAll(() => {
  // Одна страница на весь файл: перехваты ставятся на неё однажды, как в браузере.
  web = fakeRtc();
  vi.stubGlobal('Worker', PageWorker);
});

const live: MediaSession[] = [];
afterEach(async () => {
  for (const one of live.splice(0)) one.dispose();
  vi.useRealTimers();
  await new Promise((resolve) => setTimeout(resolve));
});

/** `spoil` — чем испортить слой, прежде чем его получит сеанс; `make` — каким воркером его поднять. */
function meeting(
  sealed: boolean,
  spoil: (layer: EncryptedMedia) => void = () => {},
  make: () => FakeWorker = () => new LiveWorker(),
) {
  const ended = vi.fn();
  const api = {
    admission: { participantId: 'self', snapshot: sealed ? { e2ee: 1 } : {} },
    snapshot: async () => ({ participants: [{ id: 'self', generation: 1 }] }),
    command: async () => ({}),
    token: vi.fn(async () => ({ url: 'ws://localhost', token: 'test' })),
    resume: async () => {},
  };
  const media = new MediaSession(api as unknown as RoomApi, ended);
  live.push(media);
  const workers: FakeWorker[] = [];
  if (sealed)
    media.encryption = async () => {
      const layer = createEncryptedMedia({
        cipher: (events) =>
          new MediaCipher({
            createWorker: () => {
              workers.push(make());
              return workers.at(-1) as unknown as Worker;
            },
            events,
          }),
      });
      spoil(layer);
      return layer;
    };
  const room = media.room as unknown as {
    pc: RTCPeerConnection | null;
    receiver: RTCRtpReceiver | null;
    closing: Promise<void>;
    remoteParticipants: Map<string, unknown>;
  };
  /** Чей воркер обрабатывает принятый звук. */
  const heldBy = () => {
    const worker = web.transformOf(room.receiver)?.worker;
    if (worker instanceof PageWorker) return 'page';
    return worker instanceof FakeWorker && workers.includes(worker) ? 'layer' : 'nobody';
  };
  return { media, api, room, workers, ended, heldBy };
}

const fail = (): never => {
  throw new DOMException('x', 'InvalidStateError');
};

describe('сторож чужих камер', () => {
  /** Камера, байты которой идут, а кадры стоят: когда за двадцать секунд её чинили, мс от входа. */
  async function healed(sealed: boolean, identity: string) {
    vi.useFakeTimers();
    try {
      const { media, room } = meeting(sealed);
      media.setServiceParticipants(['bot'], ['bot']);
      await media.start();
      const started = Date.now();
      const times: number[] = [];
      const inbound = { type: 'inbound-rtp', kind: 'video', framesReceived: 1, framesDecoded: 1 };
      const camera = {
        trackSid: `TR_${identity}`,
        source: Track.Source.Camera,
        kind: Track.Kind.Video,
        track: {
          kind: Track.Kind.Video,
          getRTCStatsReport: async () =>
            new Map([['in', { ...inbound, bytesReceived: 25 * (Date.now() - started) }]]),
        },
        isSubscribed: true,
        isEnabled: true,
        isMuted: false,
        isDesired: true,
        once: (_: string, done: () => void) => done(),
        off: () => {},
        setSubscribed: () => times.push(Date.now() - started),
      };
      const publications = new Map([[camera.trackSid, camera]]);
      room.remoteParticipants.set(identity, {
        identity,
        trackPublications: publications,
        videoTrackPublications: publications,
        audioTrackPublications: new Map(),
      });
      await vi.advanceTimersByTimeAsync(20_000);
      media.dispose();
      return times;
    } finally {
      vi.useRealTimers();
    }
  }

  it('застывшая картинка служебного участника чинится так же, как в открытой встрече', async () => {
    const open = await healed(false, 'bot');
    expect(open.length).toBeGreaterThan(0);
    expect(await healed(true, 'bot')).toEqual(open);
    // А у человека, чей ключ ещё в дороге, чинить нечего.
    expect(await healed(true, 'ann')).toEqual([]);
  });
});

describe('встречи одной страницы сменяют друг друга', () => {
  it('у приёмника открытой — удержание страницы, у шифрованной — слой, и так сколько угодно раз', async () => {
    for (const sealed of [false, true, false, true, true, false]) {
      const { media, room, heldBy, ended } = meeting(sealed);
      await media.start();
      expect(heldBy()).toBe(sealed ? 'layer' : 'page');
      expect(
        (room.pc!.getConfiguration() as { encodedInsertableStreams?: boolean }).encodedInsertableStreams,
      ).toBe(sealed);
      expect(ended).not.toHaveBeenCalled();
      media.dispose();
    }
  });

  it.each<[string, (layer: EncryptedMedia) => void]>([
    [
      'воркер не создан',
      () =>
        vi.spyOn(FakeWorker.prototype, 'postMessage').mockImplementationOnce(() => {
          throw new DOMException('x', 'SecurityError');
        }),
    ],
    ['заявка не взята', () => vi.spyOn(MediaCipher.prototype, 'install').mockImplementationOnce(fail)],
    ['подписка не удалась', (layer) => vi.spyOn(layer, 'attach').mockImplementationOnce(fail)],
    ['удержание не удалось', (layer) => vi.spyOn(layer, 'setHold').mockImplementationOnce(fail)],
  ])(
    'подъём сорвался (%s) — медиа не соединено, а следующей открытой страница снова служит',
    async (_, spoil) => {
      const refused = meeting(true, spoil);
      await refused.media.start();
      expect(refused.room.pc).toBeNull();
      expect(refused.ended).toHaveBeenCalledTimes(1);
      const next = meeting(false);
      await next.media.start();
      expect(next.heldBy()).toBe('page');
      expect(next.ended).not.toHaveBeenCalled();
    },
  );

  it.each<[string, () => FakeWorker, (one: FakeWorker) => void]>([
    ['молчит', () => new FakeWorker(), () => {}],
    ['умирает раз за разом', () => new FakeWorker(), (one) => one.onerror?.()],
  ])('воркер %s — отказ не позже пяти секунд, и страница снова обычная', async (_, make, treat) => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
    const refused = meeting(true, () => {}, make);
    const started = refused.media.start();
    for (let ms = 0; ms < 5000; ms += 100) {
      const one = refused.workers.at(-1);
      if (one) treat(one);
      await vi.advanceTimersByTimeAsync(100);
    }
    await started;
    expect(refused.ended.mock.calls).toEqual([
      ['Не удалось включить шифрование. Обновите страницу и войдите снова'],
    ]);
    expect(refused.room.pc).toBeNull();
    const count = refused.workers.length;
    // Опоздавший ответ никого уже не поднимет.
    for (const one of refused.workers) one.say({ t: 'ready' });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(refused.workers).toHaveLength(count);
    expect(refused.ended).toHaveBeenCalledTimes(1);
    const next = meeting(false);
    await next.media.start();
    expect(next.heldBy()).toBe('page');
  });

  it('первый воркер умер, второй ответил — встреча идёт', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
    let made = 0;
    const { media, workers, ended, heldBy } = meeting(
      true,
      () => {},
      () => (made++ ? new LiveWorker() : new FakeWorker()),
    );
    const started = media.start();
    await vi.advanceTimersByTimeAsync(100);
    workers[0]!.onerror!();
    await started;
    expect(heldBy()).toBe('layer');
    expect(ended).not.toHaveBeenCalled();
  });

  // Последним: дальше этой странице помогает только перезагрузка.
  it('комната шифрованной не закрылась вовремя — соединения страницы закрыты, и всякая встреча на ней об этом говорит', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
    const before = meeting(true);
    await before.media.start();
    let release!: () => void;
    before.room.closing = new Promise((resolve) => (release = resolve));
    before.media.dispose();
    const HELD =
      'Чтобы снова звонить, перезагрузите страницу: прежняя зашифрованная встреча на ней не закрылась';
    const refused = ({ api, room, ended }: ReturnType<typeof meeting>) => {
      expect(ended.mock.calls).toEqual([[HELD]]);
      expect(api.token).not.toHaveBeenCalled();
      expect(room.pc).toBeNull();
    };
    // Вошли, пока прежняя ещё кончалась: ответ известен вместе с ней, а не позже.
    const waiting = [meeting(false), meeting(true)];
    const started = waiting.map(({ media }) => media.start());
    await vi.advanceTimersByTimeAsync(4999);
    for (const { ended } of waiting) expect(ended).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    await Promise.all(started);
    waiting.forEach(refused);
    expect(before.workers.at(-1)!.terminated).toBe(true);
    expect(() => new RTCPeerConnection().addTransceiver('audio')).toThrow();
    // Комната закрылась потом — соединений это уже не возвращает.
    release();
    await vi.advanceTimersByTimeAsync(0);
    for (const sealed of [false, true]) {
      const later = meeting(sealed);
      await later.media.start();
      refused(later);
    }
  });
});
