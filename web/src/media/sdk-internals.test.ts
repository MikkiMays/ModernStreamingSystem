import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { VideoQuality, type AddTrackRequest } from '@livekit/protocol';
import { BackupCodecPolicy, LocalVideoTrack, RemoteVideoTrack, Room, Track, version } from 'livekit-client';
import type { PublishShape } from './codec-policy';
import { SIMULCAST_BACKUP, cameraOptions } from './profiles';

/**
 * Внутренности `livekit-client`, на которые опирается Cord, — проверка на версию библиотеки (шаг 2а
 * `docs/architecture/migration-2026-12.md`: «каждое такое место проверяется тестом на версию»).
 *
 * Библиотека их не объявляет, и подъём версии мог бы молча их переименовать: `retune.ts` перестал бы
 * менять слои на месте, `fake-track.ts` подделывал бы то, чего больше нет, а тесты шли бы зелёными.
 * Здесь — настоящие объекты SDK, без подделок. Падение — повод перечитать исходник новой версии
 * (`node_modules/livekit-client/src`) и поправить потребителей, а не этот тест.
 */
function mediaTrack() {
  const listeners = new Map<string, unknown>();
  return {
    id: 'camera-1',
    kind: 'video',
    readyState: 'live',
    enabled: true,
    muted: false,
    contentHint: '',
    getSettings: () => ({ width: 1280, height: 720, frameRate: 30 }),
    getConstraints: () => ({}),
    getCapabilities: () => ({}),
    addEventListener: (name: string, fn: unknown) => listeners.set(name, fn),
    removeEventListener: (name: string) => listeners.delete(name),
    stop: () => {},
    clone() {
      return this;
    },
  } as unknown as MediaStreamTrack;
}

describe('внутренности livekit-client, на которые опирается Cord', () => {
  // jsdom без WebRTC: дорожке LiveKit при создании нужен только конструктор `MediaStream`.
  beforeAll(() => {
    if (typeof MediaStream === 'undefined')
      vi.stubGlobal(
        'MediaStream',
        class {
          getTracks = () => [];
          addTrack() {}
          removeTrack() {}
        },
      );
  });

  it('версия — та, под которую сверены потребители', () => {
    // Поднял версию — пройди по списку ниже и по комментариям с номером версии, потом поправь здесь.
    expect(version).toBe('2.26.3');
  });

  it('приём: настройки адаптации и отложенный пересчёт размера у дорожки (tile-density.ts)', () => {
    const settings = { pixelDensity: 'screen' as const };
    const track = new RemoteVideoTrack(mediaTrack(), 'TR_1', undefined as never, settings);
    const internals = track as unknown as {
      adaptiveStreamSettings?: unknown;
      debouncedHandleResize?: unknown;
    };
    expect(internals.adaptiveStreamSettings).toBe(settings);
    expect(typeof internals.debouncedHandleResize).toBe('function');
  });

  it('камера: замок отправителя и отправитель в `_sender` (retune.ts, fake-track.ts)', () => {
    const track = new LocalVideoTrack(mediaTrack(), undefined, true);
    const internals = track as unknown as {
      senderLock?: { lock?: unknown };
      _sender?: unknown;
      _mediaStreamTrack?: unknown;
    };
    expect(typeof internals.senderLock?.lock).toBe('function');
    const sender = { getParameters: () => ({ encodings: [] }), replaceTrack: async () => {} };
    internals._sender = sender;
    expect(track.sender).toBe(sender);
    expect(internals._mediaStreamTrack).toBeDefined();
  });

  it('камера: исходные слои кладутся в `encodings` при старте наблюдения (retune.ts)', () => {
    const track = new LocalVideoTrack(mediaTrack(), undefined, true);
    const encodings = [{ rid: 'q' }, { rid: 'f' }];
    (track as unknown as { _sender: unknown })._sender = {
      getParameters: () => ({ encodings }),
      replaceTrack: async () => {},
    };
    track.startMonitor({} as never);
    track.stopMonitor();
    expect((track as unknown as { encodings?: unknown }).encodings).toBe(encodings);
  });

  it('камера: обработчик `ended` участника и глушение дорожки (session.ts → shieldCamera, setTrackMuted)', () => {
    const room = new Room();
    expect(typeof (room.localParticipant as unknown as { handleTrackEnded?: unknown }).handleTrackEnded).toBe(
      'function',
    );
    expect(typeof (LocalVideoTrack.prototype as unknown as { setTrackMuted?: unknown }).setTrackMuted).toBe(
      'function',
    );
    expect(new LocalVideoTrack(mediaTrack(), undefined, true).simulcastCodecs).toBeInstanceOf(Map);
    void room.disconnect();
  });

  it('запрос дорожки: `sendAddTrack` — на прототипе клиента сигналинга (layer-labels.ts)', () => {
    const { client } = new Room().engine;
    const prototype = Object.getPrototypeOf(client) as { sendAddTrack?: unknown };
    expect(typeof prototype.sendAddTrack).toBe('function');
    expect(Object.hasOwn(client, 'sendAddTrack')).toBe(false);
  });

  it('запасной кодек рядом: `BackupCodecPolicy.SIMULCAST` = числу в profiles.ts', () => {
    expect(BackupCodecPolicy.SIMULCAST).toBe(SIMULCAST_BACKUP);
  });
});

/**
 * Публикация, начатая до связи, уходит внутри JOIN (`RTCEngine.ts:440–444`) — мимо `sendAddTrack` и разметки слоёв.
 * Камеру SDK туда тоже кладёт, но не с копией другого кодека (`room/video/publisher.ts`, `prepareInitial`), а дефект
 * Р-174 бывает только с ней. На этом условии правка и держится: начнёт SDK класть в JOIN и такую камеру — эту дорогу
 * надо размечать отдельно (layer-labels.ts).
 */
describe('камера, опубликованная до связи: что SDK кладёт в JOIN', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  /** Настоящие `publishTrack` и `RTCEngine.join`; заглушены соединение и сокет — в него ушёл бы JOIN. */
  async function join(shape: PublishShape) {
    vi.stubGlobal('CompressionStream', class {});
    // Браузер умеет всё: камеру не должно отсечь то, что кодека нет.
    const codecs = ['VP8', 'H264', 'VP9', 'AV1'].map((name) => ({ mimeType: `video/${name}` }));
    vi.stubGlobal('RTCRtpSender', { getCapabilities: () => ({ codecs }) });
    vi.stubGlobal('MediaStreamTrack', class {});
    vi.stubGlobal(
      'MediaStream',
      class {
        id = 'stream-1';
        getTracks = () => [];
      },
    );
    const room = new Room();
    const media = Object.assign(mediaTrack(), { getSettings: () => ({ width: 854, height: 480 }) });
    room.localParticipant
      .publishTrack(new LocalVideoTrack(media, undefined, true), {
        ...cameraOptions({ resolution: 480, fps: 30 }, shape),
        source: Track.Source.Camera,
      })
      .catch(() => {});
    const { engine } = room;
    const sent = vi.spyOn(engine.client, 'join').mockRejectedValue(new Error('no server'));
    Object.assign(engine, {
      pcManager: {
        addPublisherTransceiverOfKind: async () => ({ setCodecPreferences() {}, stop() {} }),
        close: async () => {},
        publisher: {
          createInitialOffer: async () => undefined,
          createProbeOffer: async () =>
            'v=0\r\nm=video 9 UDP/TLS/RTP/SAVPF 96\r\na=msid:stream-1 camera-1\r\n',
          reserveSender() {},
          releaseSender() {},
          setTrackCodecBitrate() {},
        },
      },
    });
    const prepared = [...engine.preparedPublications].length;
    await expect(engine.join('wss://sfu.test', 'token', {} as never)).rejects.toThrow('no server');
    const requests = (sent.mock.calls[0]![6] ?? []) as AddTrackRequest[];
    void room.disconnect();
    return { prepared, inJoin: requests.map((r) => [r.cid, r.layers.map((l) => l.quality)]) };
  }

  it('без копии другого кодека — в JOIN, и слои там LOW и MEDIUM', async () => {
    expect(await join({ codec: 'h264', simulcast: true, backup: false })).toEqual({
      prepared: 1,
      inJoin: [['camera-1', [VideoQuality.LOW, VideoQuality.MEDIUM]]],
    });
  });

  it.each<[string, PublishShape]>([
    ['H.264 с копией VP8', { codec: 'h264', simulcast: true, backup: 'vp8' }],
    ['AV1 с копией H.264', { codec: 'av1', scalabilityMode: 'L1T3', simulcast: true, backup: 'h264' }],
  ])('%s — не в JOIN', async (_, shape) => {
    expect(await join(shape)).toEqual({ prepared: 1, inJoin: [] });
  });
});
