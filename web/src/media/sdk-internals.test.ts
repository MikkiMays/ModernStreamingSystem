import { beforeAll, describe, expect, it, vi } from 'vitest';
import { BackupCodecPolicy, LocalVideoTrack, RemoteVideoTrack, Room, version } from 'livekit-client';
import { SIMULCAST_BACKUP } from './profiles';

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

  it('запасной кодек рядом: `BackupCodecPolicy.SIMULCAST` = числу в profiles.ts', () => {
    expect(BackupCodecPolicy.SIMULCAST).toBe(SIMULCAST_BACKUP);
  });
});
