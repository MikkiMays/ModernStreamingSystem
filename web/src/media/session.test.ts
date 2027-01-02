import { EventEmitter } from 'node:events';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  RoomEvent,
  DisconnectReason,
  Track,
  LocalAudioTrack,
  LocalVideoTrack,
  RemoteAudioTrack,
  createLocalAudioTrack,
  type RoomOptions,
} from 'livekit-client';
import {
  HANDED_MICROPHONE_MS,
  HOLD_CAMERA_MS,
  HOLD_NOTICE_AFTER_MS,
  KEEPALIVE_ALIVE_MS,
  MediaSession,
  MIC_UNMUTE_GRACE_MS,
  MUSIC_UNSUBSCRIBE_MS,
  NETWORK_CHANGE_WATCH_MS,
  RTP_ALIVE_MS,
  SCREEN_GONE_GRACE_MS,
  SIGNAL_HOLD_MAX_MS,
  SIGNAL_RETRY_CAP_MS,
  SIGNAL_RETRY_JITTER,
  SIGNAL_RETRY_MS,
  STATS_TICK_TIMEOUT_MS,
} from './session';
import { ApiError, type RoomApi } from '../api/client';
import type { CaptureAdapter, ScreenAudioEvent, ScreenAudioSource } from './capture';
import { fakeCameraTrack } from './fake-track';
import { STALL_MS } from './camera-guard';
import { unknownLink, type LinkState } from './link-quality';
import { CordAudioProcessor } from './audio';
import { forgetRatesForTests } from './audio-context';
import { signal, soundVolume } from '../core/sounds';
import { savePreferences } from '../core/preferences';
import type { MusicState } from '../core/services';
import type { MusicPlayerDeps } from './music-player';
import type { RxSummary } from './rx-quality';
import { LOCAL_MUSIC_BY_DEFAULT, MUSIC_MODE_KEY } from './platform';
import { CLOCK_REFRESH_MS, CLOCK_RETRY_MS } from '../core/server-clock';

vi.mock('../core/sounds', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../core/sounds')>()),
  signal: vi.fn(),
}));

/** Умолчание музыки с устройства для сессии; `undefined` — настоящее `LOCAL_MUSIC_BY_DEFAULT`. */
const musicDefault = vi.hoisted(() => ({ value: undefined as boolean | undefined }));

// В ESM константу не подменить, а сессия спрашивает правило без умолчания (`localMusicAllowed(platform)`): тест
// подставляет его сам — так сессия проверяется при обоих значениях `LOCAL_MUSIC_BY_DEFAULT`.
vi.mock('./platform', async (importOriginal) => {
  const platform = await importOriginal<typeof import('./platform')>();
  return {
    ...platform,
    localMusicAllowed: (...[target, storage, byDefault]: Parameters<typeof platform.localMusicAllowed>) =>
      platform.localMusicAllowed(
        target,
        storage,
        byDefault ?? musicDefault.value ?? platform.LOCAL_MUSIC_BY_DEFAULT,
      ),
  };
});

vi.mock('livekit-client', async (importOriginal) => {
  const sdk = await importOriginal<typeof import('livekit-client')>();
  const { EventEmitter } = await import('node:events');
  class FakeSignalClient {
    sendAddTrack(_request: unknown) {}
  }
  class FakeRoom extends EventEmitter {
    state = 'connected';
    engine: unknown = { client: new FakeSignalClient() };
    remoteParticipants = new Map();
    localParticipant = {
      trackPublications: new Map<Track.Source, { track?: unknown }>(),
      isMicrophoneEnabled: false,
      isCameraEnabled: false,
      isScreenShareEnabled: false,
      getTrackPublication(source: Track.Source) {
        return this.trackPublications.get(source);
      },
      publishTrack: vi.fn(async () => ({})),
    };
    constructor(readonly options: RoomOptions) {
      super();
    }
    disconnect = vi.fn(async () => {
      this.state = 'disconnected';
      this.emit(sdk.RoomEvent.Disconnected);
    });
    connect = vi.fn(async () => {});
    simulateScenario = vi.fn(async () => {});
    /**
     * Сигнал оборвался — дальше как у SDK 2.22.4 (`RTCEngine.handleDisconnect`, `attemptReconnect`): спросить
     * политику, которую поставила сессия, сколько ждать (`retryCount` — число неудачных попыток, время — от
     * первого вопроса); `null` — сдаться (`Disconnected`), иначе через паузу попытка resume. Первая попытка
     * шлёт `SignalReconnecting`, неудачная снова спрашивает политику, удачная шлёт `Reconnected`. Исход попытки
     * решает `signalBack`; сама попытка здесь мгновенна. @returns все ответы политики по порядку.
     */
    dropSignal(signalBack: () => boolean = () => false) {
      const startedAt = Date.now();
      const answers: (number | null)[] = [];
      let failed = 0;
      const ask = () => {
        if (this.state === 'disconnected') return;
        const delay = this.options.reconnectPolicy!.nextRetryDelayInMs({
          retryCount: failed,
          elapsedMs: Date.now() - startedAt,
        });
        answers.push(delay);
        if (delay === null) {
          this.state = 'disconnected';
          this.emit(sdk.RoomEvent.Disconnected);
          return;
        }
        setTimeout(() => {
          if (this.state === 'disconnected') return;
          if (this.state === 'connected') {
            this.state = 'signalReconnecting';
            this.emit(sdk.RoomEvent.SignalReconnecting);
          }
          if (signalBack()) {
            this.state = 'connected';
            this.emit(sdk.RoomEvent.Reconnected);
            return;
          }
          failed++;
          ask();
        }, delay);
      };
      ask();
      return answers;
    }
  }
  return { ...sdk, Room: FakeRoom, createLocalAudioTrack: vi.fn() };
});

function fixture(capture?: CaptureAdapter, random?: () => number) {
  const api = {
    admission: { participantId: 'self' },
    snapshot: vi.fn(async () => ({ participants: [{ id: 'self', generation: 1 }] })),
    command: vi.fn(async () => ({})),
    token: vi.fn(async () => ({ url: 'ws://localhost', token: 'test' })),
    screen: vi.fn(async () => ({})),
  } as unknown as RoomApi;
  const ended = vi.fn();
  const media = new MediaSession(api, ended, capture, random);
  return {
    api,
    media,
    ended,
    room: media.room as unknown as EventEmitter & {
      options: RoomOptions;
      remoteParticipants: Map<string, unknown>;
      /** Сигнал оборвался, и политику переподключения дальше зовёт сама комната — как SDK. */
      dropSignal(signalBack?: () => boolean): (number | null)[];
    },
  };
}
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

function screenFixture() {
  vi.stubGlobal('RTCRtpSender', { getCapabilities: () => ({ codecs: [] }) });
  const video = Object.assign(new EventTarget(), {
    kind: 'video',
    readyState: 'live',
    getSettings: () => ({ width: 1920, height: 1080 }),
    applyConstraints: vi.fn(async () => {}),
    stop: vi.fn(),
  });
  const stream = {
    getVideoTracks: () => [video],
    getAudioTracks: () => [],
    getTracks: () => [video],
  } as unknown as MediaStream;
  const result = fixture({ supported: () => true, capture: async () => stream });
  const permissions = {
    canPublish: true,
    canPublishSources: [Track.sourceToProto(Track.Source.Camera)],
  };
  const publishTrack = vi.fn(async () => ({
    track: {
      source: Track.Source.ScreenShare,
      kind: Track.Kind.Video,
      mediaStreamTrack: video,
      stop: video.stop,
    },
  }));
  Object.assign(result.media.room.localParticipant, { permissions, publishTrack });
  return { ...result, video, permissions, publishTrack };
}

describe('разметка двух слоёв камеры (Р-174)', () => {
  type Labelled = { engine: { client: { sendAddTrack(request: unknown): void } } };

  it('стоит с созданием комнаты: пара LOW и MEDIUM уходит как LOW и HIGH', () => {
    const { media, room } = fixture();
    const request = { type: 1, layers: [{ quality: 0 }, { quality: 1 }], simulcastCodecs: [] };
    (room as unknown as Labelled).engine.client.sendAddTrack(request);
    expect(request.layers).toEqual([{ quality: 0 }, { quality: 2 }]);
    media.dispose();
  });

  it('у SDK нет нужного метода — одна строка в журнал, сессия работает', () => {
    const probe = fixture();
    const signal = Object.getPrototypeOf((probe.room as unknown as Labelled).engine.client);
    probe.media.dispose();
    const { sendAddTrack } = signal;
    delete signal.sendAddTrack;
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const { media } = fixture();
      expect(warn.mock.calls.filter(([text]) => String(text).includes('two-layer'))).toHaveLength(1);
      media.dispose();
    } finally {
      warn.mockRestore();
      signal.sendAddTrack = sendAddTrack;
    }
  });
});

describe('подсказка начальной скорости — только в секции отправки (Р-206, start-hint.ts)', () => {
  it('стоит с созданием комнаты: соединение, открытое после, получает правленое описание', async () => {
    const given: unknown[] = [];
    class Connection {
      async setLocalDescription(description: unknown) {
        given.push(description);
      }
      async setRemoteDescription() {}
    }
    vi.stubGlobal('RTCPeerConnection', Connection);
    vi.stubGlobal('navigator', { ...navigator, userAgent: 'Mozilla/5.0 Chrome/153.0.0.0 Safari/537.36' });
    try {
      const { media } = fixture();
      const offer = (hint: string) => `m=video 9 X 98\r\na=recvonly\r\na=fmtp:98 profile-id=0${hint}\r\n`;
      await new RTCPeerConnection().setLocalDescription({
        type: 'offer',
        sdp: offer(';x-google-start-bitrate=864'),
      });
      expect(given).toEqual([{ type: 'offer', sdp: offer('') }]);
      media.dispose();
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe('screen publication handoff', () => {
  it('does not publish before the SDK receives the granted permission', async () => {
    const { media, api, room, permissions, publishTrack } = screenFixture();
    try {
      media.share(media.requestedProfile);
      await vi.waitFor(() => expect(api.screen).toHaveBeenCalledWith(true));
      expect(publishTrack).not.toHaveBeenCalled();
      permissions.canPublishSources.push(Track.sourceToProto(Track.Source.ScreenShare));
      room.emit(RoomEvent.ParticipantPermissionsChanged);
      await vi.waitFor(() => expect(publishTrack).toHaveBeenCalledOnce());
      expect(api.screen).not.toHaveBeenCalledWith(false);
    } finally {
      media.dispose();
    }
  });

  /**
   * livekit-client ставит показу VP9/AV1 `contentHint = 'motion'` внутри `publishTrack` — и
   * кодировщик теряет screencast-режим (Р-84). Подсказка возвращается после публикации, а захват и
   * кодировщик в «чёткости» по умолчанию просят не больше 15 кадров.
   */
  it('возвращает screencast-подсказку после публикации и просит у захвата частоту «чёткости»', async () => {
    const { media, room, video, permissions, publishTrack } = screenFixture();
    publishTrack.mockImplementation(async () => {
      // Как LiveKit: подсказка сбита посреди публикации.
      (video as unknown as { contentHint: string }).contentHint = 'motion';
      return {
        track: {
          source: Track.Source.ScreenShare,
          kind: Track.Kind.Video,
          mediaStreamTrack: video,
          stop: video.stop,
        },
      };
    });
    permissions.canPublishSources.push(Track.sourceToProto(Track.Source.ScreenShare));
    room.emit(RoomEvent.ParticipantPermissionsChanged);
    try {
      media.share({ resolution: 1080, fps: 30 });
      await vi.waitFor(() => expect(publishTrack).toHaveBeenCalledOnce());
      expect((video as unknown as { contentHint: string }).contentHint).toBe('detail');
      expect(video.applyConstraints).toHaveBeenCalledWith(
        expect.objectContaining({ frameRate: { max: 15 }, height: { max: 1080 } }),
      );
      expect((publishTrack.mock.calls[0] as unknown[])[1]).toMatchObject({
        screenShareEncoding: { maxFramerate: 15, maxBitrate: 4000000 },
      });
    } finally {
      media.dispose();
    }
  });

  it('releases the reservation and capture if the participant leaves while waiting', async () => {
    const { media, api, video, publishTrack } = screenFixture();
    media.share(media.requestedProfile);
    await vi.waitFor(() => expect(api.screen).toHaveBeenCalledWith(true));
    media.dispose();
    await vi.waitFor(() => expect(api.screen).toHaveBeenCalledWith(false));
    expect(video.stop).toHaveBeenCalled();
    expect(publishTrack).not.toHaveBeenCalled();
  });
});

/*
  Звук приложения и «система кроме Cord» в клиенте на Electron (E01-B3): дорожка приходит не из
  getDisplayMedia, а событием оболочки — и публикуется рядом с экраном как ScreenShareAudio.
*/
describe('звук показа от оболочки', () => {
  function audioFixture() {
    const f = screenFixture();
    f.permissions.canPublishSources.push(
      Track.sourceToProto(Track.Source.ScreenShare),
      Track.sourceToProto(Track.Source.ScreenShareAudio),
    );
    const audio = { kind: 'audio', readyState: 'live', stop: vi.fn() } as unknown as MediaStreamTrack;
    const publishTrack = vi.fn(async (track: MediaStreamTrack, _options?: { source?: Track.Source }) => ({
      track: {
        source: track.kind === 'audio' ? Track.Source.ScreenShareAudio : Track.Source.ScreenShare,
        kind: track.kind === 'audio' ? Track.Kind.Audio : Track.Kind.Video,
        mediaStreamTrack: track,
        stop: () => track.stop(),
      },
    }));
    Object.assign(f.media.room.localParticipant, { publishTrack });
    let listener: ((event: ScreenAudioEvent) => void) | undefined;
    const unwatch = vi.fn();
    const source: ScreenAudioSource = {
      watch: vi.fn((next: (event: ScreenAudioEvent) => void) => {
        listener = next;
        return unwatch;
      }),
    };
    const audioPublished = () => publishTrack.mock.calls.filter(([track]) => track === audio);
    return {
      ...f,
      publishTrack,
      audio,
      source,
      unwatch,
      audioPublished,
      emit: (e: ScreenAudioEvent) => listener!(e),
    };
  }

  it('подписка — до getDisplayMedia; ready раньше видео — публикуется после него как ScreenShareAudio', async () => {
    const f = audioFixture();
    try {
      f.media.share(f.media.requestedProfile, f.source);
      expect(f.source.watch).toHaveBeenCalledOnce();
      f.emit({ state: 'ready', track: f.audio });
      await vi.waitFor(() => expect(f.audioPublished()).toHaveLength(1));
      expect(f.publishTrack.mock.calls[0]![0]).toBe(f.video);
      expect(f.audioPublished()[0]![1]).toMatchObject({ source: Track.Source.ScreenShareAudio, dtx: false });
      // Своя дорожка оболочки — не звук системы: заметки «зрители услышат разговор» нет.
      expect(f.media.state.get().error).toBeNull();
    } finally {
      f.media.dispose();
    }
  });

  it('ready после видео — сразу; конец показа — track.stop() и отписка', async () => {
    const f = audioFixture();
    try {
      f.media.share(f.media.requestedProfile, f.source);
      await vi.waitFor(() => expect(f.publishTrack).toHaveBeenCalledOnce());
      f.emit({ state: 'ready', track: f.audio });
      await vi.waitFor(() => expect(f.audioPublished()).toHaveLength(1));
      await f.media.stopScreen();
      expect(f.audio.stop).toHaveBeenCalled();
      expect(f.unwatch).toHaveBeenCalled();
    } finally {
      f.media.dispose();
    }
  });

  it('failed — подсказка, показ идёт дальше без звука', async () => {
    const f = audioFixture();
    try {
      f.media.share(f.media.requestedProfile, f.source);
      await vi.waitFor(() => expect(f.publishTrack).toHaveBeenCalledOnce());
      f.emit({ state: 'failed', message: 'Звук показа не включился. Показ идёт без звука.' });
      expect(f.media.state.get().error).toBe('Звук показа не включился. Показ идёт без звука.');
      expect(f.audioPublished()).toHaveLength(0);
      expect(f.video.stop).not.toHaveBeenCalled();
    } finally {
      f.media.dispose();
    }
  });

  it('показ отменили раньше, чем пришёл звук, — опоздавшая дорожка останавливается, а не публикуется', async () => {
    const f = audioFixture();
    try {
      f.media.share(f.media.requestedProfile, f.source);
      await vi.waitFor(() => expect(f.publishTrack).toHaveBeenCalledOnce());
      await f.media.stopScreen();
      f.emit({ state: 'ready', track: f.audio });
      expect(f.audio.stop).toHaveBeenCalled();
      expect(f.audioPublished()).toHaveLength(0);
    } finally {
      f.media.dispose();
    }
  });
});

describe('нажми и говори: setMicrophone', () => {
  function micFixture(delay = 20) {
    const f = fixture();
    const toggle = vi.spyOn(f.media, 'toggle').mockImplementation(async () => {
      await new Promise((resolve) => setTimeout(resolve, delay));
      f.media.state.set({ ...f.media.state.get(), microphone: !f.media.state.get().microphone });
    });
    return { ...f, toggle };
  }

  it('короткое нажатие: отпускание во время включения всё равно выключает', async () => {
    const { media, toggle } = micFixture();
    try {
      const down = media.setMicrophone(true);
      const up = media.setMicrophone(false);
      await Promise.all([down, up]);
      expect(toggle).toHaveBeenCalledTimes(2);
      expect(media.state.get().microphone).toBe(false);
      // Без звуковых сигналов на каждое нажатие.
      expect(toggle.mock.calls.every((call) => call[2] === false)).toBe(true);
    } finally {
      media.dispose();
    }
  });

  it('звук встречи выключили, пока микрофон включался, — микрофон выключается, а со звуком возвращается', async () => {
    const { media } = micFixture();
    const inner = media as unknown as { deviceBusy: Set<string> };
    try {
      // Включение в пути (захват, окно разрешения): `state` ещё «выключен».
      inner.deviceBusy.add('microphone');
      media.micHeading.set(true);
      const deafen = media.setDeafened(true);
      await new Promise((resolve) => setTimeout(resolve, 30));
      media.state.set({ ...media.state.get(), microphone: true });
      media.micHeading.set(undefined);
      inner.deviceBusy.delete('microphone');
      await deafen;
      expect(media.deafened.get()).toBe(true);
      expect(media.state.get().microphone).toBe(false);
      await media.setDeafened(false);
      expect(media.state.get().microphone).toBe(true);
    } finally {
      await media.setDeafened(false);
      media.dispose();
    }
  });

  it('возврат новой строкой: звук встречи выключен и у нового сеанса, без сигналов; включат — микрофон каким был', async () => {
    const [before, after] = [micFixture().media, micFixture().media];
    try {
      expect(before.deafness()).toBeNull();
      await before.setMicrophone(true);
      await before.setDeafened(true);
      const kept = before.deafness();
      before.dispose();
      expect(soundVolume()).toBeGreaterThan(0);
      vi.mocked(signal).mockClear();
      after.keepDeafened(kept!);
      expect([after.deafened.get(), soundVolume(), after.state.get().microphone]).toEqual([true, 0, false]);
      expect(signal).not.toHaveBeenCalled();
      // И ещё один возврат, пока звук не включали, помнит то же.
      expect(after.deafness()).toEqual(kept);
      await after.setDeafened(false);
      expect([after.deafness(), after.state.get().microphone]).toEqual([null, true]);
    } finally {
      before.dispose();
      after.dispose();
    }
  });

  it('уже в нужном состоянии — ничего не делает', async () => {
    const { media, toggle } = micFixture();
    try {
      await media.setMicrophone(false);
      expect(toggle).not.toHaveBeenCalled();
      await media.setMicrophone(true);
      await media.setMicrophone(true);
      expect(toggle).toHaveBeenCalledOnce();
    } finally {
      media.dispose();
    }
  });
});

/*
  Микрофон (R160): «включается очень долго, странные звуки, на каждое включение просит разрешение».
  Захват — один раз на встречу; дальше выключить/включить — mute/unmute той же дорожки, шумодав не
  пересобирается, сигнал звучит один раз. Звук встречи (R161) — только у этой сессии.
*/
describe('микрофон: один захват на встречу (R160)', () => {
  type Raw = EventTarget & { readyState: string; muted: boolean; enabled: boolean; stop: () => void };
  function rawTrack(): Raw {
    return Object.assign(new EventTarget(), {
      readyState: 'live',
      muted: false,
      enabled: true,
      stop: vi.fn(),
    });
  }
  /** Дорожка LiveKit без браузера: настоящие геттеры `LocalAudioTrack`, свои захват и обработчик. */
  function audioTrack(raw = rawTrack()) {
    const track = Object.create(LocalAudioTrack.prototype) as LocalAudioTrack & {
      _mediaStreamTrack: Raw;
      processor?: CordAudioProcessor;
      isMuted: boolean;
    };
    const setProcessor = vi.fn(async (processor: CordAudioProcessor) => {
      Object.assign(processor, { processedTrack: { readyState: 'live' }, input: track._mediaStreamTrack });
      track.processor = processor;
    });
    Object.assign(track, {
      _mediaStreamTrack: raw,
      processor: undefined,
      kind: Track.Kind.Audio,
      source: Track.Source.Microphone,
      isMuted: false,
      setAudioContext: vi.fn(),
      setProcessor,
      stopProcessor: vi.fn(async () => {
        track.processor = undefined;
      }),
      restartTrack: vi.fn(async () => {}),
      mute: vi.fn(async () => {
        track.isMuted = true;
      }),
      stop: vi.fn(),
    });
    return { track, raw, setProcessor };
  }
  function micSession(
    audio: { suppression: 'rnnoise' | 'browser'; gain?: number } = { suppression: 'rnnoise' },
  ) {
    savePreferences({
      audio: {
        suppression: audio.suppression,
        suppressionChosen: true,
        echoCancellation: true,
        autoGainControl: true,
        gain: audio.gain ?? 1,
      },
    });
    const f = fixture();
    const { track, raw, setProcessor } = audioTrack();
    vi.mocked(createLocalAudioTrack)
      .mockReset()
      .mockResolvedValue(track as never);
    const local = (f.room as unknown as { localParticipant: Record<string, unknown> }).localParticipant;
    const publications = local.trackPublications as Map<Track.Source, unknown>;
    const publication = {
      trackSid: 'TR_mic',
      source: Track.Source.Microphone,
      track,
      get isMuted() {
        return track.isMuted;
      },
    };
    const order: string[] = [];
    setProcessor.mockImplementation(async (processor: CordAudioProcessor) => {
      order.push('processor');
      Object.assign(processor, { processedTrack: { readyState: 'live' }, input: track._mediaStreamTrack });
      track.processor = processor;
    });
    local.isLocal = true;
    local.publishTrack = vi.fn(async () => {
      order.push(track.isMuted ? 'publish-muted' : 'publish');
      publications.set(Track.Source.Microphone, publication);
      local.isMicrophoneEnabled = !track.isMuted;
      return publication;
    });
    // Как LiveKit: `mute()` синхронно шлёт `TrackMuted` своего участника — посреди `toggle`.
    local.setMicrophoneEnabled = vi.fn(async (on: boolean) => {
      track.isMuted = !on;
      local.isMicrophoneEnabled = on;
      f.room.emit(on ? RoomEvent.TrackUnmuted : RoomEvent.TrackMuted, publication, local);
    });
    vi.mocked(signal).mockClear();
    return { ...f, local, track, raw, setProcessor, order, publication };
  }
  afterEach(() => localStorage.clear());

  it('включить, выключить, включить ×5 — один захват, шумодав собран один раз и до публикации', async () => {
    const { media, local, setProcessor, order } = micSession();
    try {
      for (let i = 0; i < 5; i++) {
        await media.toggle('microphone');
        expect(media.state.get().microphone).toBe(true);
        await media.toggle('microphone');
        expect(media.state.get().microphone).toBe(false);
      }
      expect(createLocalAudioTrack).toHaveBeenCalledOnce();
      expect(local.publishTrack).toHaveBeenCalledOnce();
      expect(setProcessor).toHaveBeenCalledOnce();
      // Комната не слышит сырой микрофон: обработчик стоит раньше публикации.
      expect(order).toEqual(['processor', 'publish']);
      expect(local.setMicrophoneEnabled).toHaveBeenCalledTimes(9);
    } finally {
      media.dispose();
    }
  });

  /*
    livekit-client 2.26: `setAudioContext` асинхронный (берёт замок дорожки и только потом ставит контекст). Обработчик
    шумодава собирается на этом контексте — значит, после него; отказ — как отказ обработчика: микрофон без него.
  */
  it('контекст звука дорожке — до шумодава и с ожиданием; отказ — микрофон всё равно включается (ревью, L9)', async () => {
    for (const refuse of [false, true]) {
      const { media, local, track, order } = micSession();
      try {
        (media as unknown as { audioContext: unknown }).audioContext = {
          state: 'running',
          close: async () => {},
        };
        Object.assign(track, {
          setAudioContext: vi.fn(async () => {
            await Promise.resolve();
            await Promise.resolve();
            order.push('context');
            if (refuse) throw new Error('context lock');
          }),
        });
        await media.toggle('microphone');
        expect(local.publishTrack).toHaveBeenCalledOnce();
        expect(order).toEqual(refuse ? ['context', 'publish'] : ['context', 'processor', 'publish']);
      } finally {
        media.dispose();
        localStorage.clear();
      }
    }
  });

  /*
    Firefox до 148 с картой на 44,1 (Р-213): контекст встречи — на частоте карты, шумодаву на 48 кГц микрофона не дадут.
    Раньше обработчик собирали и там: он падал, человеку говорили «браузер не умеет работать с микрофоном», а второе
    включение спотыкалось снова. Теперь микрофон идёт с обработкой самого браузера.
  */
  it('движок частоты не сводит — встреча на частоте карты, микрофон без нашего шумодава и без ошибки', async () => {
    const contexts: { close: ReturnType<typeof vi.fn> }[] = [];
    const Context = fakeAudioContext(contexts);
    vi.stubGlobal('navigator', {
      userAgent: 'Mozilla/5.0 (X11; Linux x86_64; rv:142.0) Gecko/20100101 Firefox/142.0',
    });
    vi.stubGlobal(
      'AudioContext',
      class extends Context {
        sampleRate: number;
        constructor(options?: AudioContextOptions) {
          super();
          this.sampleRate = options?.sampleRate ?? 44100;
        }
        createMediaStreamDestination = () => ({ stream: { rate: this.sampleRate } });
        createMediaStreamSource = (stream: { rate: number }) => {
          if (stream.rate !== this.sampleRate) throw new DOMException('частоты', 'NotSupportedError');
          return {};
        };
      },
    );
    const { media, room, local, setProcessor } = micSession();
    try {
      const mix = room.options.webAudioMix as { audioContext: AudioContext };
      expect(mix.audioContext.sampleRate).toBe(44100);
      // Живым остался один: пробные закрыты.
      expect(contexts.filter((context) => !context.close.mock.calls.length)).toEqual([mix.audioContext]);
      expect(room.options.audioCaptureDefaults).toMatchObject({ noiseSuppression: true });
      for (const on of [true, false, true]) {
        await media.toggle('microphone');
        expect(media.state.get()).toMatchObject({ microphone: on, error: null });
      }
      expect(vi.mocked(createLocalAudioTrack).mock.calls[0]![0]).toMatchObject({ noiseSuppression: true });
      expect(local.publishTrack).toHaveBeenCalledOnce();
      expect(setProcessor).not.toHaveBeenCalled();
      // Выбор человека цел: вернётся карта на 48 кГц — вернётся и «Усиленное».
      expect(media.preferences.get().audio.suppression).toBe('rnnoise');
    } finally {
      media.dispose();
      forgetRatesForTests();
    }
  });

  it('каждое переключение — один сигнал: свой TrackMuted не звучит вторым «выключен»', async () => {
    const { media } = micSession({ suppression: 'browser' });
    try {
      await media.toggle('microphone');
      await media.toggle('microphone');
      await media.toggle('microphone');
      expect(vi.mocked(signal).mock.calls.map(([cue]) => cue)).toEqual(['mic-on', 'mic-off', 'mic-on']);
    } finally {
      media.dispose();
    }
  });

  it('микрофон выключил ведущий — сигнал звучит, как и раньше', async () => {
    const { media, room, publication, local, track } = micSession({ suppression: 'browser' });
    try {
      await media.toggle('microphone');
      vi.mocked(signal).mockClear();
      track.isMuted = true;
      local.isMicrophoneEnabled = false;
      room.emit(RoomEvent.TrackMuted, publication, local);
      expect(vi.mocked(signal).mock.calls.map(([cue]) => cue)).toEqual(['mic-off']);
    } finally {
      media.dispose();
    }
  });

  it('кнопка знает, куда идёт включение, пока идут захват и публикация', async () => {
    const { media } = micSession({ suppression: 'browser' });
    let release!: () => void;
    vi.mocked(createLocalAudioTrack).mockImplementationOnce(async () => {
      await new Promise<void>((resolve) => (release = resolve));
      return audioTrack().track as never;
    });
    try {
      const going = media.toggle('microphone');
      expect(media.micHeading.get()).toBe(true);
      expect(media.state.get().microphone).toBe(false);
      await vi.waitFor(() => expect(release).toBeTypeOf('function'));
      release();
      await going;
      expect(media.micHeading.get()).toBeUndefined();
    } finally {
      media.dispose();
    }
  });

  it('громкость меняется на месте, шумодав пересобирается только при смене самого шумодава', async () => {
    const { media, track, setProcessor } = micSession({ suppression: 'rnnoise' });
    Object.assign(track, { applyConstraints: vi.fn(async () => {}) });
    try {
      await media.toggle('microphone');
      const first = track.processor!;
      const setGain = vi.spyOn(first, 'setGain');
      const audio = media.preferences.get().audio;
      await media.setAudioSettings({ ...audio, gain: 1.5 });
      expect(setGain).toHaveBeenCalledWith(1.5);
      expect(setProcessor).toHaveBeenCalledOnce();
      await media.setAudioSettings({ ...audio, suppression: 'browser', gain: 1.5 });
      expect(setProcessor).toHaveBeenCalledTimes(2);
      await media.setAudioSettings({ ...audio, suppression: 'browser', gain: 1 });
      expect(track.stopProcessor).toHaveBeenCalledOnce();
    } finally {
      media.dispose();
    }
  });

  it('телефон (R147): заглушённый системой захват ждёт, пока система снимет заглушку сама', async () => {
    vi.useFakeTimers();
    const { media, track, raw } = micSession({ suppression: 'browser' });
    try {
      await media.toggle('microphone');
      await media.toggle('microphone');
      raw.muted = true;
      const on = media.toggle('microphone');
      await vi.advanceTimersByTimeAsync(100);
      raw.muted = false;
      raw.dispatchEvent(new Event('unmute'));
      await on;
      expect(track.restartTrack).not.toHaveBeenCalled();
      expect(media.state.get().microphone).toBe(true);

      await media.toggle('microphone');
      raw.muted = true;
      const again = media.toggle('microphone');
      await vi.advanceTimersByTimeAsync(MIC_UNMUTE_GRACE_MS);
      await again;
      // Не сняла — тогда перезахват, один.
      expect(track.restartTrack).toHaveBeenCalledOnce();
    } finally {
      media.dispose();
    }
  });

  /*
    Нажатие не теряется (R191). `toggle` молча выходил, пока устройство занято не им самим: телефон держит
    микрофон при входе (`holdMicrophone`), переподключение его публикует (`restoreTracks`).
  */
  function busyMic(media: MediaSession) {
    return media as unknown as {
      deviceBusy: Set<string>;
      deviceFree(kind: 'microphone' | 'camera'): void;
    };
  }

  it('нажатие, пока устройство занято не самим нажатием, применяется, когда оно освободится', async () => {
    const { media, local } = micSession({ suppression: 'browser' });
    const inner = busyMic(media);
    try {
      await media.toggle('microphone');
      await media.toggle('microphone');
      expect(media.state.get().microphone).toBe(false);
      inner.deviceBusy.add('microphone');
      await media.toggle('microphone');
      // Кнопка отзывается сразу, само устройство ждёт.
      expect(media.micHeading.get()).toBe(true);
      expect(local.setMicrophoneEnabled).toHaveBeenLastCalledWith(false);
      inner.deviceFree('microphone');
      await vi.waitFor(() => expect(media.state.get().microphone).toBe(true));
      expect(local.setMicrophoneEnabled).toHaveBeenLastCalledWith(true);
      expect(media.micHeading.get()).toBeUndefined();
    } finally {
      media.dispose();
    }
  });

  it('два нажатия, пока устройство занято, — последнее решает: состояние не меняется', async () => {
    const { media, local } = micSession({ suppression: 'browser' });
    const inner = busyMic(media);
    try {
      await media.toggle('microphone');
      await media.toggle('microphone');
      vi.mocked(local.setMicrophoneEnabled as () => Promise<void>).mockClear();
      inner.deviceBusy.add('microphone');
      await media.toggle('microphone');
      expect(media.micHeading.get()).toBe(true);
      await media.toggle('microphone');
      expect(media.micHeading.get()).toBe(false);
      inner.deviceFree('microphone');
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(local.setMicrophoneEnabled).not.toHaveBeenCalled();
      expect(media.state.get().microphone).toBe(false);
      expect(media.micHeading.get()).toBeUndefined();
    } finally {
      media.dispose();
    }
  });

  it('устройство снова заняли до применения — нажатие ждёт следующего освобождения, а не теряется', async () => {
    const { media } = micSession({ suppression: 'browser' });
    const inner = busyMic(media);
    try {
      await media.toggle('microphone');
      await media.toggle('microphone');
      inner.deviceBusy.add('microphone');
      await media.toggle('microphone');
      inner.deviceFree('microphone');
      inner.deviceBusy.add('microphone');
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(media.state.get().microphone).toBe(false);
      expect(media.micHeading.get()).toBe(true);
      inner.deviceFree('microphone');
      await vi.waitFor(() => expect(media.state.get().microphone).toBe(true));
    } finally {
      media.dispose();
    }
  });

  it('устройство освободилось без нажатий — кнопку никто не трогает', async () => {
    const { media } = micSession({ suppression: 'browser' });
    const inner = busyMic(media);
    try {
      inner.deviceBusy.add('microphone');
      media.micHeading.set(true);
      inner.deviceFree('microphone');
      expect(media.micHeading.get()).toBe(true);
    } finally {
      media.dispose();
    }
  });

  it('медленное включение (R191) пишет в журнал микрофона, из чего сложилось; быстрое — ничего', async () => {
    vi.useFakeTimers();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { media, raw } = micSession({ suppression: 'browser' });
    try {
      await media.toggle('microphone');
      await media.toggle('microphone');
      await media.toggle('microphone');
      expect(media.micLog.events.get()).toEqual([]);
      await media.toggle('microphone');
      raw.muted = true;
      const slow = media.toggle('microphone');
      await vi.advanceTimersByTimeAsync(MIC_UNMUTE_GRACE_MS);
      await slow;
      const events = media.micLog.events.get();
      expect(events).toHaveLength(1);
      expect(events[0]?.kind).toBe('mic-slow');
      expect(events[0]?.detail).toContain(`wake=${MIC_UNMUTE_GRACE_MS}`);
      expect(events[0]?.detail).toContain('signal=connected');
      expect(warn).toHaveBeenCalledWith('[cord] microphone failed: mic-slow', expect.any(String));
    } finally {
      warn.mockRestore();
      media.dispose();
    }
  });

  it('сторож (R147) смотрит на захват, а не на выход шумодава: микрофон кончился — перезахват', async () => {
    const { media, track, raw } = micSession({ suppression: 'rnnoise' });
    try {
      await media.toggle('microphone');
      // Выход шумодава «жив», а сам микрофон отобрала система (звонок GSM).
      raw.readyState = 'ended';
      expect(track.mediaStreamTrack).toMatchObject({ readyState: 'live' });
      await (media as unknown as { micSentinel: { check(): Promise<void> } }).micSentinel.check();
      expect(track.restartTrack).toHaveBeenCalledOnce();
    } finally {
      media.dispose();
    }
  });

  it('смена обработки звука не стирает устройство захвата: перезахват LiveKit шёл бы в { audio: true }', async () => {
    const { media, track } = micSession({ suppression: 'browser' });
    const applyConstraints = vi.fn(async () => {});
    Object.assign(track, { applyConstraints });
    try {
      await media.toggle('microphone');
      const audio = media.preferences.get().audio;
      await media.setAudioSettings({ ...audio, echoCancellation: false });
      expect(applyConstraints).toHaveBeenCalled();
      const last = applyConstraints.mock.calls.at(-1) as unknown as [Record<string, unknown>];
      expect(last[0]).not.toHaveProperty('deviceId');
      expect(last[0]).toMatchObject({ echoCancellation: false });
    } finally {
      media.dispose();
    }
  });

  it('пока собирался шумодав, микрофон уже опубликовало переподключение — второй публикации нет', async () => {
    const { media, local, track, publication } = micSession({ suppression: 'rnnoise' });
    const publications = local.trackPublications as Map<Track.Source, unknown>;
    const second = audioTrack();
    vi.mocked(createLocalAudioTrack).mockResolvedValueOnce(second.track as never);
    let release!: () => void;
    second.setProcessor.mockImplementationOnce(async (processor: CordAudioProcessor) => {
      await new Promise<void>((resolve) => (release = resolve));
      second.track.processor = processor;
    });
    const unmute = vi.fn(async () => {
      track.isMuted = false;
    });
    Object.assign(track, { unmute });
    try {
      const going = media.toggle('microphone');
      await vi.waitFor(() => expect(release).toBeTypeOf('function'));
      track.isMuted = true;
      publications.set(Track.Source.Microphone, publication);
      release();
      await going;
      expect(local.publishTrack).not.toHaveBeenCalled();
      expect(second.track.stop).toHaveBeenCalled();
      expect(unmute).toHaveBeenCalled();
    } finally {
      media.dispose();
    }
  });
});

describe('микрофон с предвхода (R160)', () => {
  function handed(deviceId = 'mic-a') {
    return Object.assign(new EventTarget(), {
      kind: 'audio',
      id: 'prejoin',
      readyState: 'live',
      muted: false,
      enabled: true,
      stop: vi.fn(),
      getSettings: () => ({ deviceId }),
      getConstraints: () => ({ deviceId }),
      applyConstraints: vi.fn(async () => {}),
    }) as unknown as MediaStreamTrack & { stop: ReturnType<typeof vi.fn> };
  }
  function session() {
    vi.stubGlobal('MediaStream', class {});
    savePreferences({ devices: { microphone: 'mic-a' } });
    const f = fixture();
    const local = (f.room as unknown as { localParticipant: Record<string, unknown> }).localParticipant;
    local.publishTrack = vi.fn(async () => ({}));
    vi.mocked(createLocalAudioTrack).mockReset();
    return { ...f, local };
  }
  afterEach(() => localStorage.clear());

  it('первое включение во встрече публикует микрофон предвхода, второго захвата нет', async () => {
    const { media, local } = session();
    const track = handed();
    try {
      media.adoptMicrophone(track);
      await media.toggle('microphone', 'mic-a', false);
      expect(createLocalAudioTrack).not.toHaveBeenCalled();
      const [published] = vi.mocked(local.publishTrack as (t: unknown) => Promise<unknown>).mock.calls[0]!;
      expect(published).toBeInstanceOf(LocalAudioTrack);
      expect((published as LocalAudioTrack).mediaStreamTrack).toBe(track);
      expect(track.stop).not.toHaveBeenCalled();
    } finally {
      media.dispose();
    }
  });

  it('другое устройство, вышло время или встреча кончилась — микрофон предвхода отпускается', async () => {
    vi.useFakeTimers();
    const { media } = session();
    vi.mocked(createLocalAudioTrack).mockRejectedValue(new DOMException('нет', 'NotAllowedError'));
    try {
      const other = handed('mic-b');
      media.adoptMicrophone(other);
      await media.toggle('microphone', 'mic-a', false);
      expect(other.stop).toHaveBeenCalled();
      expect(createLocalAudioTrack).toHaveBeenCalledOnce();

      const late = handed();
      media.adoptMicrophone(late);
      await vi.advanceTimersByTimeAsync(HANDED_MICROPHONE_MS);
      expect(late.stop).toHaveBeenCalled();

      const left = handed();
      media.adoptMicrophone(left);
      media.dispose();
      expect(left.stop).toHaveBeenCalled();
    } finally {
      media.dispose();
    }
  });
});

describe('звук встречи — у встречи, а не в настройках (R161)', () => {
  afterEach(() => localStorage.clear());

  it('новая встреча начинается со звуком, даже если в прошлой его выключили', async () => {
    // Запись прошлых версий: тогда звук встречи помнился в настройках.
    localStorage.setItem('cord:preferences:v1', JSON.stringify({ deafened: true }));
    const first = fixture().media;
    expect(first.deafened.get()).toBe(false);
    localStorage.clear();
    await first.setDeafened(true);
    expect(first.deafened.get()).toBe(true);
    expect(soundVolume()).toBe(0);
    // В настройки (и оттуда — на другие серверы, R146) не попадает.
    expect(localStorage.getItem('cord:preferences:v1') ?? '').not.toContain('deafened');
    // Вышли из встречи — сигналы приложения снова звучат.
    first.dispose();
    expect(soundVolume()).toBeGreaterThan(0);
    const second = fixture().media;
    try {
      expect(second.deafened.get()).toBe(false);
    } finally {
      second.dispose();
    }
  });
});

describe('media lifecycle', () => {
  it('вход в комнату разрешает SFU ставить чужое видео на паузу (R119): иначе SFU 1.13.6 читает «нет» поверх своего allow_pause', async () => {
    const { media, room } = fixture();
    try {
      await media.start();
      expect((room as unknown as { connect: ReturnType<typeof vi.fn> }).connect).toHaveBeenCalledWith(
        'ws://localhost',
        'test',
        expect.objectContaining({ subscriberAllowPause: true, autoSubscribe: false }),
      );
    } finally {
      media.dispose();
    }
  });
  it('enforces the original deadline even when the SDK asks for a retry before emitting Reconnecting', async () => {
    vi.useFakeTimers();
    const { media, room, ended, api } = fixture();
    room.options.reconnectPolicy!.nextRetryDelayInMs({ retryCount: 0, elapsedMs: 0 });
    room.emit(RoomEvent.Reconnecting);
    await vi.advanceTimersByTimeAsync(10000);
    room.emit(RoomEvent.Reconnecting);
    await vi.advanceTimersByTimeAsync(10000);
    expect(ended).toHaveBeenCalledTimes(1);
    expect(media.state.get().status).toBe('ended');
    room.emit(RoomEvent.Reconnected);
    window.dispatchEvent(new Event('online'));
    await vi.advanceTimersByTimeAsync(30000);
    expect(media.state.get().status).toBe('ended');
    expect(api.token).not.toHaveBeenCalled();
  });
  it('ends immediately on removal, without trying to obtain a new token', async () => {
    const { media, room, ended, api } = fixture();
    room.emit(RoomEvent.Disconnected, DisconnectReason.PARTICIPANT_REMOVED);
    await Promise.resolve();
    expect(ended).toHaveBeenCalledOnce();
    expect(api.token).not.toHaveBeenCalled();
    expect(media.state.get().status).toBe('ended');
  });
  it('исключение из обычной встречи — «…по ссылке, коду или из избранного»', async () => {
    const { room, ended } = fixture();
    room.emit(RoomEvent.Disconnected, DisconnectReason.PARTICIPANT_REMOVED);
    await Promise.resolve();
    expect(ended).toHaveBeenCalledWith(
      'Ведущий завершил встречу для вас. Войти снова можно по ссылке, коду или из избранного',
      'removed',
    );
  });
  /*
    Встреча беседы Telegram (L4): ссылки, кода и избранного у неё нет — войти снова можно только кнопкой в беседе.
    Платформу Telegram ставит вход Mini App (`telegram/main.tsx`: `data-telegram` у корня).
  */
  it('исключение во встрече беседы — «…можно из беседы»', async () => {
    document.documentElement.dataset.telegram = 'ios';
    try {
      const { room, ended } = fixture();
      room.emit(RoomEvent.Disconnected, DisconnectReason.PARTICIPANT_REMOVED);
      await Promise.resolve();
      expect(ended).toHaveBeenCalledWith(
        'Ведущий завершил встречу для вас. Войти снова можно из беседы',
        'removed',
      );
    } finally {
      delete document.documentElement.dataset.telegram;
    }
  });
  /*
    Вид конца (Р-186): по нему встреча решает, выходить ли из комнаты. Слова — для человека, вид — для неё; вкладка,
    уступившая место своей копии, не выходит, все прочие — выходят.
  */
  describe('конец медиа называет свой вид', () => {
    it.each([
      [DisconnectReason.DUPLICATE_IDENTITY, 'Встреча открыта в другом окне', 'duplicate'],
      [DisconnectReason.ROOM_DELETED, 'Доступ к встрече завершён', 'revoked'],
    ])('причина SFU %s', (reason, text, kind) => {
      const { room, ended } = fixture();
      room.emit(RoomEvent.Disconnected, reason);
      expect(ended).toHaveBeenCalledExactlyOnceWith(text, kind);
    });
    it('ядро отказало в пропуске к медиа', async () => {
      const { media, api, ended } = fixture();
      vi.mocked(api.token).mockRejectedValue(new ApiError(403, 'FORBIDDEN', 'Нет доступа'));
      await media.start();
      expect(ended).toHaveBeenCalledExactlyOnceWith('Нет доступа', 'failed');
    });
    it('срок возвращения вышел', async () => {
      vi.useFakeTimers();
      const { room, ended } = fixture();
      room.emit(RoomEvent.Reconnecting);
      await vi.advanceTimersByTimeAsync(20_100);
      expect(ended).toHaveBeenCalledExactlyOnceWith(expect.any(String), 'lost');
    });
    it('связь вернулась после срока возвращения', () => {
      vi.useFakeTimers();
      const { media, room, ended } = fixture();
      room.emit(RoomEvent.Reconnecting);
      vi.spyOn(media.recovery, 'remaining').mockReturnValue(0);
      room.emit(RoomEvent.Reconnected);
      expect(ended).toHaveBeenCalledExactlyOnceWith(expect.any(String), 'lost');
    });
  });
  it('reads publications after the SDK finishes unsubscribing a track', async () => {
    const { media, room } = fixture();
    const publications = new Map([['screen', { trackSid: 'screen', source: 'screen_share', track: {} }]]);
    room.remoteParticipants.set('peer', {
      identity: 'peer',
      trackPublications: publications,
      videoTrackPublications: publications,
    });
    room.emit(RoomEvent.TrackSubscribed);
    await Promise.resolve();
    expect(media.tracks.get()).toHaveLength(1);
    room.emit(RoomEvent.TrackUnsubscribed);
    publications.clear();
    await Promise.resolve();
    expect(media.tracks.get()).toHaveLength(0);
    media.dispose();
  });
});

describe('selective screen subscriptions', () => {
  it('keeps microphones and cameras connected while selecting only one screen and its audio', () => {
    const { media, room } = fixture();
    const publication = (source: Track.Source) => ({
      source,
      isDesired: false,
      setSubscribed: vi.fn(function (this: { isDesired: boolean }, value: boolean) {
        this.isDesired = value;
      }),
    });
    const a = [
      publication(Track.Source.Microphone),
      publication(Track.Source.Camera),
      publication(Track.Source.ScreenShare),
      publication(Track.Source.ScreenShareAudio),
    ];
    const b = [publication(Track.Source.ScreenShare), publication(Track.Source.ScreenShareAudio)];
    room.remoteParticipants.set('a', { identity: 'a', trackPublications: new Map(a.map((p, i) => [i, p])) });
    room.remoteParticipants.set('b', { identity: 'b', trackPublications: new Map(b.map((p, i) => [i, p])) });
    media.watchScreen(null);
    expect(a.map((p) => p.isDesired)).toEqual([true, true, false, false]);
    media.watchScreen('a');
    expect(a.map((p) => p.isDesired)).toEqual([true, true, true, true]);
    expect(b.map((p) => p.isDesired)).toEqual([false, false]);
    media.watchScreen('b');
    expect(a.map((p) => p.isDesired)).toEqual([true, true, false, false]);
    expect(b.map((p) => p.isDesired)).toEqual([true, true]);
    media.watchScreen(null);
    expect(b.map((p) => p.isDesired)).toEqual([false, false]);
    media.dispose();
  });
});

/**
 * R107: «звук говорящего будто обрезается». Сброс зависшей картинки переподписывал и микрофон того
 * же человека — у слушателя пропадал голос на время переподписки, хотя со звуком всё было в порядке.
 */
describe('сброс живой картинки не трогает голос', () => {
  it('«Вернуться в эфир» переподписывает камеру, а микрофон остаётся подписанным', async () => {
    const { media, room } = fixture();
    (media as unknown as { patch(v: object): void }).patch({ status: 'connected' });
    const publication = (source: Track.Source, sid: string) => {
      const p = Object.assign(new EventEmitter(), {
        source,
        trackSid: sid,
        isSubscribed: true,
        isEnabled: true,
        isMuted: false,
        setSubscribed: vi.fn(function (this: { emit(e: string): void }, value: boolean) {
          if (!value) queueMicrotask(() => this.emit('unsubscribed'));
        }),
      });
      return p;
    };
    const camera = publication(Track.Source.Camera, 'TR_cam');
    const microphone = publication(Track.Source.Microphone, 'TR_mic');
    room.remoteParticipants.set('a', {
      identity: 'a',
      trackPublications: new Map([
        ['TR_cam', camera],
        ['TR_mic', microphone],
      ]),
    });
    await media.returnToLive();
    expect(camera.setSubscribed).toHaveBeenCalledWith(false);
    expect(microphone.setSubscribed).not.toHaveBeenCalled();
    media.dispose();
  });
});

/**
 * Показ открывается зрителям после кадра целевого качества (T48): `screen.started` уходит, когда
 * верхний слой закодировал кадр того размера, что просили, — или когда кончилось окно разгона.
 */
describe('показ открывается зрителям после кадра целевого качества', () => {
  function readyFixture(settleMs: number) {
    localStorage.setItem(
      'cord:quality:v1',
      JSON.stringify({
        default: { resolution: 720, fps: 30 },
        ceiling: { resolution: 1080, fps: 60 },
        settleMs,
        cameraYieldsToScreen: false,
      }),
    );
    const f = screenFixture();
    let frame = { width: 640, height: 360 };
    const report = () =>
      new Map([
        [
          'f',
          {
            type: 'outbound-rtp',
            kind: 'video',
            frameWidth: frame.width,
            frameHeight: frame.height,
            framesEncoded: 3,
          },
        ],
      ]) as unknown as RTCStatsReport;
    f.publishTrack.mockImplementation(async () => ({
      track: {
        source: Track.Source.ScreenShare,
        kind: Track.Kind.Video,
        mediaStreamTrack: f.video,
        stop: f.video.stop,
        getRTCStatsReport: async () => report(),
      },
    }));
    Object.assign(f.api, { screen: vi.fn(async () => ({ value: 'slot' })) });
    f.permissions.canPublishSources.push(Track.sourceToProto(Track.Source.ScreenShare));
    const started = () =>
      (f.api.command as ReturnType<typeof vi.fn>).mock.calls.some(
        ([command]) => (command as { type: string }).type === 'screen.started',
      );
    return { ...f, started, encode: (width: number, height: number) => (frame = { width, height }) };
  }
  afterEach(() => localStorage.clear());

  it('не шлёт screen.started, пока верхний слой мельче целевого, и шлёт по кадру целевого размера', async () => {
    const f = readyFixture(10000);
    try {
      f.media.share(f.media.requestedProfile);
      await vi.waitFor(() => expect(f.publishTrack).toHaveBeenCalled());
      await new Promise((resolve) => setTimeout(resolve, 700));
      expect(f.started()).toBe(false);
      // Захват 1920×1080 под уровень 720p — цель 1280×720.
      f.encode(1280, 720);
      await vi.waitFor(() => expect(f.started()).toBe(true), { timeout: 3000 });
    } finally {
      f.media.dispose();
    }
  });

  it('«Остановить показ» во время разгона останавливает сразу — screen.started не уходит (R81, R60)', async () => {
    const f = readyFixture(10000);
    try {
      f.media.share(f.media.requestedProfile);
      await vi.waitFor(() => expect(f.publishTrack).toHaveBeenCalled());
      // Кнопка на пульте уже «Остановить показ», а кадра целевого размера ещё нет.
      f.media.share(f.media.requestedProfile);
      await vi.waitFor(() => expect(f.api.screen).toHaveBeenCalledWith(false));
      f.encode(1280, 720);
      await new Promise((resolve) => setTimeout(resolve, 700));
      expect(f.started()).toBe(false);
    } finally {
      f.media.dispose();
    }
  });

  it('по истечении окна разгона открывает то, что есть', async () => {
    const f = readyFixture(600);
    try {
      f.media.share(f.media.requestedProfile);
      await vi.waitFor(() => expect(f.publishTrack).toHaveBeenCalled());
      expect(f.started()).toBe(false);
      await vi.waitFor(() => expect(f.started()).toBe(true), { timeout: 3000 });
    } finally {
      f.media.dispose();
    }
  });
});

/*
  Сеть не пропускает звонок (R149): сигнал до SFU дошёл, а ICE — нет. SDK в этом случае сначала шлёт
  `Disconnected`, потом отвергает `connect` («could not establish pc connection»).
*/
describe('сеть не пропускает звонок', () => {
  const TLS = [{ urls: ['turn:192.0.2.1:3478?transport=udp', 'turns:turn.example:443?transport=tcp'] }];
  type Fake = EventEmitter & {
    state: string;
    engine?: { latestJoinResponse?: { iceServers: typeof TLS } };
    connect: ReturnType<typeof vi.fn>;
  };
  function blockedFixture() {
    const f = fixture();
    Object.assign(f.api, { resume: vi.fn(async () => ({ reset: false, snapshot: null })) });
    const room = f.room as unknown as Fake;
    room.state = 'disconnected';
    /** Попытка, где сигнал доходит (`servers`) или нет (`null`), а медиа не встаёт. */
    const fail = (servers: typeof TLS | null) =>
      room.connect.mockImplementationOnce(async () => {
        if (servers) {
          room.engine = { latestJoinResponse: { iceServers: servers } };
          room.emit(RoomEvent.SignalConnected);
        }
        room.emit(RoomEvent.Disconnected, DisconnectReason.UNKNOWN_REASON);
        throw new Error(
          servers ? 'could not establish pc connection' : 'could not establish signal connection',
        );
      });
    const reports = () =>
      (f.api.command as ReturnType<typeof vi.fn>).mock.calls.filter(
        ([command]) => (command as { option?: string }).option === 'ice-failed',
      );
    return { ...f, room, fail, reports };
  }

  it('вместо отсчёта и чужого английского — надпись; ядро узнаёт один раз; попытки идут без конца встречи', async () => {
    vi.useFakeTimers();
    const { media, room, fail, reports, ended } = blockedFixture();
    try {
      for (let i = 0; i < 20; i++) fail(TLS);
      await media.start();
      await vi.advanceTimersByTimeAsync(0);
      expect(media.state.get()).toMatchObject({ status: 'connecting', blocked: { tls: true }, error: null });
      expect(media.recovery.active).toBe(false);
      expect(reports()).toHaveLength(1);
      expect(reports()[0]![0]).toMatchObject({ type: 'media.lost', generation: 1 });
      // Минута — втрое дольше окна восстановления: встреча идёт, попытки — раз в несколько секунд.
      await vi.advanceTimersByTimeAsync(60_000);
      expect(ended).not.toHaveBeenCalled();
      expect(room.connect.mock.calls.length).toBeGreaterThanOrEqual(10);
      expect(reports()).toHaveLength(1);
      expect(media.state.get().status).toBe('connecting');
      // Сеть нашлась: медиа встало — надписи нет.
      room.connect.mockReset();
      room.connect.mockImplementation(async () => {
        room.state = 'connected';
        room.emit(RoomEvent.Connected);
      });
      await vi.advanceTimersByTimeAsync(6_000);
      expect(media.state.get()).toMatchObject({ status: 'connected', blocked: null });
    } finally {
      media.dispose();
    }
  });

  it('сервер без TURN/TLS — надпись просит владельца; сменилась сеть — попытка сразу', async () => {
    vi.useFakeTimers();
    const { media, room, fail } = blockedFixture();
    try {
      fail([{ urls: ['turn:192.0.2.1:3478?transport=udp'] }]);
      await media.start();
      expect(media.state.get().blocked).toEqual({ tls: false });
      fail(null);
      window.dispatchEvent(new Event('online'));
      await vi.advanceTimersByTimeAsync(0);
      expect(room.connect).toHaveBeenCalledTimes(2);
      // Сигнал на этот раз не дошёл — это всё та же сеть, что не пропускает: без отсчёта, слово о TLS прежнее.
      expect(media.state.get()).toMatchObject({ status: 'connecting', blocked: { tls: false } });
    } finally {
      media.dispose();
    }
  });

  it('сеть не пропускает звонок, navigator.connection сообщил об изменении — попытка сразу: рвать тут нечего', async () => {
    vi.useFakeTimers();
    const connection = stubConnection();
    const { media, room, fail } = blockedFixture();
    const resume = (room as unknown as { simulateScenario: ReturnType<typeof vi.fn> }).simulateScenario;
    try {
      fail(TLS);
      await media.start();
      expect(media.state.get().blocked).toEqual({ tls: true });
      fail(TLS);
      connection.dispatchEvent(new Event('change'));
      await vi.advanceTimersByTimeAsync(0);
      expect(room.connect).toHaveBeenCalledTimes(2);
      expect(resume).not.toHaveBeenCalled();
    } finally {
      media.dispose();
    }
  });

  it('сигнал не дошёл при первом входе — как раньше: отсчёт восстановления и фраза для человека, а не текст SDK', async () => {
    vi.useFakeTimers();
    const { media, fail, reports } = blockedFixture();
    try {
      fail(null);
      await media.start();
      expect(media.state.get()).toMatchObject({ status: 'recovering', blocked: null });
      expect(media.state.get().error).toBe('Звук и видео пока не подключились — пробуем ещё раз');
      await vi.advanceTimersByTimeAsync(0);
      expect(reports()).toHaveLength(0);
    } finally {
      media.dispose();
    }
  });

  it('сначала не дошёл сигнал, потом — медиа: отсчёт снят, встреча не кончается через двадцать секунд', async () => {
    vi.useFakeTimers();
    const { media, fail, ended } = blockedFixture();
    try {
      fail(null);
      for (let i = 0; i < 20; i++) fail(TLS);
      await media.start();
      expect(media.state.get().status).toBe('recovering');
      await vi.advanceTimersByTimeAsync(0);
      expect(media.state.get()).toMatchObject({ status: 'connecting', blocked: { tls: true }, error: null });
      expect(media.recovery.active).toBe(false);
      await vi.advanceTimersByTimeAsync(30_000);
      expect(ended).not.toHaveBeenCalled();
      expect(media.state.get().status).toBe('connecting');
    } finally {
      media.dispose();
    }
  });

  it('после первого подключения провал с живым сигналом — обычное восстановление, а не «сеть не пропускает»', async () => {
    vi.useFakeTimers();
    const { media, room, fail } = blockedFixture();
    try {
      room.connect.mockImplementationOnce(async () => {
        room.state = 'connected';
        room.emit(RoomEvent.Connected);
      });
      await media.start();
      expect(media.state.get().status).toBe('connected');
      fail(TLS);
      room.state = 'disconnected';
      room.emit(RoomEvent.Disconnected, DisconnectReason.UNKNOWN_REASON);
      await vi.advanceTimersByTimeAsync(0);
      expect(media.state.get()).toMatchObject({ status: 'recovering', blocked: null });
    } finally {
      media.dispose();
    }
  });
});

/** Рычаг поддержки (`turn-tls.ts`): только ретранслятор и только `turns:` из ответа на вход. */
describe('только TURN по TLS', () => {
  afterEach(() => localStorage.removeItem('cord:relay'));

  it('connect получает rtcConfig: relay и серверы turns: — в момент сборки, после ответа на вход', async () => {
    localStorage.setItem('cord:relay', 'tls');
    const { media, room } = fixture();
    try {
      expect(media.relayOnly).toBe(true);
      await media.start();
      const options = (room as unknown as { connect: ReturnType<typeof vi.fn> }).connect.mock
        .calls[0]![2] as {
        rtcConfig: RTCConfiguration;
      };
      expect({ ...options.rtcConfig }).toEqual({ iceTransportPolicy: 'relay', iceServers: [] });
      Object.assign(room, {
        engine: {
          latestJoinResponse: {
            iceServers: [
              {
                urls: ['turn:192.0.2.1:3478?transport=udp', 'turns:turn.example:443?transport=tcp'],
                username: 'u',
                credential: 'c',
              },
            ],
          },
        },
      });
      expect({ ...options.rtcConfig }.iceServers).toEqual([
        { urls: ['turns:turn.example:443?transport=tcp'], username: 'u', credential: 'c' },
      ]);
    } finally {
      media.dispose();
    }
  });

  it('без флага — серверы ICE остаются за SDK', async () => {
    const { media, room } = fixture();
    try {
      await media.start();
      const options = (room as unknown as { connect: ReturnType<typeof vi.fn> }).connect.mock.calls[0]![2];
      expect(options).not.toHaveProperty('rtcConfig');
    } finally {
      media.dispose();
    }
  });
});

/** Знак сети при живом SDK — немедленный resume, а не ожидание таймаута пинга (T50). */
describe('знак сети', () => {
  it('по online при «подключённом» SDK просит resume сразу, но не чаще раза в несколько секунд', () => {
    const { media, room } = fixture();
    const resume = (room as unknown as { simulateScenario: ReturnType<typeof vi.fn> }).simulateScenario;
    try {
      window.dispatchEvent(new Event('online'));
      expect(resume).toHaveBeenCalledWith('signal-reconnect');
      window.dispatchEvent(new Event('online'));
      expect(resume).toHaveBeenCalledTimes(1);
    } finally {
      media.dispose();
    }
  });

  it('пока SDK переподключается сам, не мешает ему', () => {
    const { media, room } = fixture();
    const resume = (room as unknown as { simulateScenario: ReturnType<typeof vi.fn> }).simulateScenario;
    try {
      (room as unknown as { state: string }).state = 'reconnecting';
      window.dispatchEvent(new Event('online'));
      expect(resume).not.toHaveBeenCalled();
    } finally {
      media.dispose();
    }
  });
});

/** SDK переподключает только сигнал: состояние комнаты и событие — как у него. */
const signalReconnecting = (room: EventEmitter) => {
  (room as unknown as { state: string }).state = 'signalReconnecting';
  room.emit(RoomEvent.SignalReconnecting);
};
const reconnected = (room: EventEmitter) => {
  (room as unknown as { state: string }).state = 'connected';
  room.emit(RoomEvent.Reconnected);
};
/** Сколько раз ядру сказано `media.lost`; отчёт уходит цепочкой обещаний — даём ей дойти. */
const lostSent = async (api: RoomApi) => {
  await vi.advanceTimersByTimeAsync(0);
  const calls = (api.command as unknown as ReturnType<typeof vi.fn>).mock.calls;
  return calls.filter(([command]) => (command as { type: string }).type === 'media.lost').length;
};

/** `navigator.connection` (Network Information API): в jsdom его нет — ставим до создания сессии. */
function stubConnection() {
  const connection = new EventTarget();
  Object.defineProperty(navigator, 'connection', { value: connection, configurable: true });
  return connection;
}
afterEach(() => {
  delete (navigator as { connection?: unknown }).connection;
});

/**
 * Свои сети устройства для настоящей слежки (`LocalNetworks`): пустое соединение отдаёт `addresses` кандидатами
 * host через 5 мс. `gathered` — сколько раз собирали.
 */
function stubNetworks(...addresses: string[]) {
  const net = { addresses, gathered: 0 };
  vi.stubGlobal(
    'RTCPeerConnection',
    class {
      onicecandidate: ((event: { candidate: unknown }) => void) | null = null;
      constructor() {
        net.gathered++;
      }
      createDataChannel() {
        return {};
      }
      async createOffer() {
        return { type: 'offer', sdp: '' };
      }
      async setLocalDescription() {
        setTimeout(() => {
          for (const address of net.addresses)
            this.onicecandidate?.({ candidate: { type: 'host', address } });
          this.onicecandidate?.({ candidate: null });
        }, 5);
      }
      close() {}
    },
  );
  return net;
}

/**
 * Сколько опросов (шаг 2 с) без роста STUN, после которых путь не жив ({@link KEEPALIVE_ALIVE_MS}): последний
 * опрос из них — первый, на котором с последнего роста прошло всё окно.
 */
const STUN_DEAD_POLLS = Math.ceil(KEEPALIVE_ALIVE_MS / 2_000);

/**
 * Жив ли путь (`pathAlive`): за последние 5 с росли байты RTP ({@link RTP_ALIVE_MS}) или за последние 10 с —
 * STUN-счётчик выбранной пары ({@link KEEPALIVE_ALIVE_MS}), и ICE не `disconnected`/`failed`. Стенд ведёт
 * настоящий опрос статистики (раз в 2 с) с подменёнными отчётами.
 */
function pathFixture(random?: () => number) {
  vi.useFakeTimers();
  const f = fixture(undefined, random);
  const inner = f.media as unknown as {
    patch(value: object): void;
    localNetworks: { changed(now: number): Promise<boolean> };
    pathRetry: { wake(...args: unknown[]): void; observe(...args: unknown[]): boolean };
    playout: { tick(...args: unknown[]): Promise<unknown[]> };
    callQuality: { observe(...args: unknown[]): void };
    tunePlayout(): Promise<void>;
    watchNetworks(): Promise<void>;
    pathAlive(): boolean;
  };
  /**
   * Что отдаёт статистика: принятые байты RTP, STUN-счётчик выбранной пары, состояние ICE, путь по TCP;
   * `silent` — отчётов дорожек на этом опросе нет вовсе (пропущенное чтение).
   */
  const stats = {
    rtp: 0,
    keepalives: 0,
    ice: 'connected',
    ordered: false,
    silent: false,
    /** Что ещё известно о пути: сам путь, оборот, джиттер (К2). */
    link: {} as Partial<LinkState>,
  };
  const report = () =>
    new Map<string, object>([
      ['T', { type: 'transport', selectedCandidatePairId: 'P' }],
      ['P', { type: 'candidate-pair', id: 'P', requestsReceived: stats.keepalives, responsesReceived: 0 }],
      ['A', { type: 'inbound-rtp', kind: 'audio', bytesReceived: stats.rtp }],
    ]);
  vi.spyOn(inner.playout, 'tick').mockResolvedValue([]);
  Object.defineProperty(inner.playout, 'reports', { get: () => (stats.silent ? [] : [report()]) });
  Object.defineProperty(inner.playout, 'link', {
    get: () => ({ ...unknownLink, ice: stats.ice, ordered: stats.ordered, ...stats.link }),
  });
  const changed = vi.spyOn(inner.localNetworks, 'changed').mockResolvedValue(false);
  const wake = vi.spyOn(inner.pathRetry, 'wake');
  const resume = (f.room as unknown as { simulateScenario: ReturnType<typeof vi.fn> }).simulateScenario;
  inner.patch({ status: 'connected' });
  /** Столько опросов статистики подряд; перед каждым счётчики растут на заданный шаг. */
  const polls = async (count: number, step: { rtp?: number; keepalives?: number } = {}) => {
    for (let i = 0; i < count; i++) {
      stats.rtp += step.rtp ?? 0;
      stats.keepalives += step.keepalives ?? 0;
      await vi.advanceTimersByTimeAsync(2_000);
    }
  };
  /** Отпечаток сетей подтвердил смену — прямо сейчас, между опросами. */
  const networksChanged = async () => {
    changed.mockResolvedValueOnce(true);
    await inner.watchNetworks();
  };
  /** Есть подписка на чужую дорожку: без неё сторож молчания (`silence-watch.ts`) не работает вовсе. */
  const subscribe = () =>
    f.room.remoteParticipants.set('peer', {
      identity: 'peer',
      trackPublications: new Map([['TR_peer', { trackSid: 'TR_peer', isSubscribed: true }]]),
      audioTrackPublications: new Map(),
      videoTrackPublications: new Map(),
    });
  return { ...f, inner, stats, polls, networksChanged, subscribe, changed, wake, resume };
}

/**
 * Тот же опрос, но контроллер запаса настоящий (`PlayoutController`), а подменены соединения SDK с узлом
 * (`room.engine.pcManager`). `pathFixture` подменяет сам опрос и его отчёты и потому не видит, из чего
 * свидетель пути собирается на деле: у человека без единой подписки отчётов дорожек нет вовсе.
 *
 * Какие соединения есть у livekit-client 2.22.4 (`PCTransportManager.ts`, `RTCEngine.ts`):
 * - `single` — режим по умолчанию (`singlePeerConnection: true`, `publisher-only`): соединение одно,
 *   `publisher`, оно поднято с самого входа и несёт и приём, и отдачу; `subscriber` нет;
 * - `dual` — сервер без пути `/rtc/v1` (`subscriber-primary`): `subscriber` поднят с входа, а `publisher`
 *   остаётся `new`, пока человек ничего не публикует, и поднимается с первой публикацией.
 */
function transportFixture(mode: 'single' | 'dual') {
  vi.useFakeTimers();
  const f = fixture();
  const inner = f.media as unknown as {
    patch(value: object): void;
    localNetworks: { changed(now: number): Promise<boolean> };
    watchNetworks(): Promise<void>;
  };
  /** Состояние каждого соединения (`connectionState`), его ICE по отчёту и STUN-счётчик выбранной пары. */
  const pcs = {
    publisher: { state: mode === 'single' ? 'connected' : 'new', ice: 'connected', keepalives: 0 },
    subscriber: { state: 'connected', ice: 'connected', keepalives: 0 },
  };
  const report = (pc: { state: string; ice: string; keepalives: number }) =>
    new Map<string, object>(
      pc.state === 'new'
        ? [['PC', { type: 'peer-connection' }]]
        : [
            ['T', { type: 'transport', selectedCandidatePairId: 'P', iceState: pc.ice }],
            [
              'P',
              {
                type: 'candidate-pair',
                id: 'P',
                state: 'succeeded',
                localCandidateId: 'L',
                remoteCandidateId: 'R',
                currentRoundTripTime: 0.03,
                requestsReceived: 0,
                responsesReceived: pc.keepalives,
              },
            ],
            ['L', { type: 'local-candidate', candidateType: 'host', protocol: 'udp' }],
            ['R', { type: 'remote-candidate', candidateType: 'host', protocol: 'udp' }],
          ],
    );
  const transport = (pc: { state: string; ice: string; keepalives: number }) => ({
    getConnectionState: () => pc.state,
    getStats: vi.fn(async () => report(pc)),
  });
  const manager = {
    publisher: transport(pcs.publisher),
    ...(mode === 'dual' ? { subscriber: transport(pcs.subscriber) } : {}),
    triggerIceRestart: vi.fn(async () => {}),
  };
  Object.assign(f.room, { engine: { pcManager: manager } });
  const changed = vi.spyOn(inner.localNetworks, 'changed').mockResolvedValue(false);
  const resume = (f.room as unknown as { simulateScenario: ReturnType<typeof vi.fn> }).simulateScenario;
  inner.patch({ status: 'connected' });
  /** Соединение, поднятое с самого входа. */
  const primary = mode === 'single' ? pcs.publisher : pcs.subscriber;
  /** Столько опросов статистики подряд; перед каждым STUN-счётчики названных соединений растут на шаг. */
  const polls = async (count: number, ...growing: { keepalives: number }[]) => {
    for (let i = 0; i < count; i++) {
      for (const pc of growing) pc.keepalives += 1;
      await vi.advanceTimersByTimeAsync(2_000);
    }
  };
  /** Отпечаток сетей подтвердил смену — прямо сейчас, между опросами. */
  const networksChanged = async () => {
    changed.mockResolvedValueOnce(true);
    await inner.watchNetworks();
  };
  /** Человек публикует микрофон: отдающее соединение поднято, у дорожки свой отчёт отправителя. */
  const publish = () => {
    pcs.publisher.state = 'connected';
    f.media.room.localParticipant.trackPublications.set(Track.Source.Microphone, {
      source: Track.Source.Microphone,
      kind: Track.Kind.Audio,
      trackSid: 'TR_mic',
      isMuted: false,
      track: {
        source: Track.Source.Microphone,
        kind: Track.Kind.Audio,
        getRTCStatsReport: async () => report(pcs.publisher),
      },
    } as never);
  };
  return { ...f, pcs, primary, manager, polls, networksChanged, publish, resume };
}

/**
 * F1 (ревью 05.12.2026). Свидетель пути по STUN читался только из отчётов принятых дорожек: у ведущего,
 * который ждёт один, и в комнате, где никто ничего не публиковал, отчётов нет — путь считался мёртвым, и
 * любой миг сигнала или сменившийся отпечаток сетей давал плашку с отсчётом, а при зависшем ядре — конец
 * встречи через 20 с. Свидетель не должен зависеть от подписок: STUN выбранной пары читается у каждого
 * подключённого соединения с узлом.
 */
describe.each([
  ['одно соединение — режим SDK по умолчанию', 'single'],
  ['два соединения, отдающее ещё не поднято', 'dual'],
] as const)('свидетель пути без подписок: %s', (_name, mode) => {
  it('один во встрече, никто не публикует: сигнал мигнул — встреча продолжается, ни плашки, ни media.lost', async () => {
    const { media, room, api, ended, primary, polls, resume } = transportFixture(mode);
    try {
      await polls(5, primary);
      signalReconnecting(room);
      expect(media.state.get()).toMatchObject({ status: 'connected', signalHeld: true });
      await polls(30, primary);
      expect(media.state.get()).toMatchObject({ status: 'connected', signalHeld: true });
      reconnected(room);
      await polls(5, primary);
      expect(media.state.get()).toMatchObject({ status: 'connected', signalHeld: false });
      expect(await lostSent(api)).toBe(0);
      expect(resume).not.toHaveBeenCalled();
      expect(ended).not.toHaveBeenCalled();
    } finally {
      media.dispose();
    }
  });

  it('один во встрече: отпечаток сетей подтвердил смену, путь жив — resume не просим ни сразу, ни потом', async () => {
    const { media, primary, polls, networksChanged, resume } = transportFixture(mode);
    try {
      await polls(5, primary);
      await networksChanged();
      await polls(NETWORK_CHANGE_WATCH_MS / 2_000 + 2, primary);
      expect(resume).not.toHaveBeenCalled();
      expect(media.state.get().status).toBe('connected');
    } finally {
      media.dispose();
    }
  });

  it('свидетель настоящий: STUN встал — сигнал мигнул — потеря; встал посреди удержания — потеря на том же опросе', async () => {
    const dead = transportFixture(mode);
    try {
      await dead.polls(5, dead.primary);
      await dead.polls(STUN_DEAD_POLLS);
      signalReconnecting(dead.room);
      expect(dead.media.state.get()).toMatchObject({ status: 'recovering', signalHeld: false });
      expect(await lostSent(dead.api)).toBe(1);
    } finally {
      dead.media.dispose();
    }
    const dying = transportFixture(mode);
    try {
      await dying.polls(5, dying.primary);
      signalReconnecting(dying.room);
      await dying.polls(STUN_DEAD_POLLS - 1);
      expect(dying.media.state.get().status).toBe('connected');
      await dying.polls(1);
      expect(dying.media.state.get().status).toBe('recovering');
    } finally {
      dying.media.dispose();
    }
  });

  it('публикует, а принимать нечего: сигнал мигнул — встреча продолжается', async () => {
    const { media, room, api, pcs, primary, polls, publish } = transportFixture(mode);
    try {
      publish();
      await polls(5, primary, pcs.publisher);
      signalReconnecting(room);
      await polls(10, primary, pcs.publisher);
      expect(media.state.get()).toMatchObject({ status: 'connected', signalHeld: true });
      expect(await lostSent(api)).toBe(0);
    } finally {
      media.dispose();
    }
  });
});

describe('свидетель пути без подписок: два соединения', () => {
  it('растёт STUN хотя бы одного подключённого соединения — путь жив, даже если счётчик другого больше и стоит', async () => {
    const { media, room, pcs, polls, publish } = transportFixture('dual');
    try {
      publish();
      pcs.publisher.keepalives = 1_000;
      await polls(5, pcs.subscriber);
      signalReconnecting(room);
      await polls(10, pcs.subscriber);
      expect(media.state.get()).toMatchObject({ status: 'connected', signalHeld: true });
    } finally {
      media.dispose();
    }
  });

  it('соединение, которое не поднято, не опрашивается: свидетель — только подключённые', async () => {
    const { media, manager, pcs, polls } = transportFixture('dual');
    try {
      await polls(5, pcs.subscriber);
      expect(manager.subscriber!.getStats).toHaveBeenCalled();
      expect(manager.publisher.getStats).not.toHaveBeenCalled();
    } finally {
      media.dispose();
    }
  });

  it('счётчик соединения, которое не `connected`, — не свидетель: растёт только он — сигнал мигнул — потеря', async () => {
    const { media, room, pcs, polls } = transportFixture('dual');
    try {
      await polls(5, pcs.subscriber);
      // Соединение пересобирается (`connecting`), а счётчик прежней пары ещё растёт: считаться он не должен.
      pcs.subscriber.state = 'connecting';
      await polls(STUN_DEAD_POLLS, pcs.subscriber);
      signalReconnecting(room);
      expect(media.state.get().status).toBe('recovering');
    } finally {
      media.dispose();
    }
  });
});

/*
  Окна по живому замеру 06.12.2026 (стенд, одиночный участник, выбранная пара): Chromium растит STUN-счётчик не
  реже раза в 2,0 с, Firefox — только `responsesReceived`, с разрывами 4,1–5,3 с. Опрос раз в 2 с видит разрыв в
  5,3 с как 6 с, а с одним пропущенным чтением — как 8 с без роста: окно в 7 с кончало удержание ложной плашкой.
*/
describe('окна живого пути по замеру 06.12.2026', () => {
  it('Firefox: разрыв STUN и пропущенное чтение — 8 с без увиденного роста, путь жив, удержание держится', async () => {
    const { media, room, api, stats, polls } = pathFixture();
    try {
      stats.ice = 'unknown';
      await polls(5, { keepalives: 1 });
      signalReconnecting(room);
      for (let i = 0; i < 6; i++) {
        await polls(3);
        // Счётчик вырос, но на этом опросе чтения нет: от последнего увиденного роста — 8 с.
        stats.silent = true;
        await polls(1, { keepalives: 1 });
        stats.silent = false;
        await polls(1);
      }
      expect(media.state.get()).toMatchObject({ status: 'connected', signalHeld: true });
      expect(await lostSent(api)).toBe(0);
    } finally {
      media.dispose();
    }
  });

  it('путь жив 10 с после последнего роста STUN, смена сетей помнится 12 с', () => {
    expect(KEEPALIVE_ALIVE_MS).toBe(10_000);
    expect(NETWORK_CHANGE_WATCH_MS).toBe(12_000);
  });
});

/*
  Пропущенное чтение — не рост (задача 7, повторная проверка). Счётчик соединения, не ответившего на опросе,
  забывался, и на следующем опросе тот же неподвижный счётчик сравнивался с нулём — «рост», путь «жив». Так же
  пустой такт отчётов дорожек обнулял их общий счётчик. Мёртвый путь, статистика которого отвечает через раз,
  держал удержание без сигнала до срока в три минуты.
*/
describe('пропущенное чтение — не рост', () => {
  it('соединение отвечает через раз, путь мёртв — потеря в срок окна живого пути', async () => {
    const { media, room, manager, primary, polls } = transportFixture('single');
    try {
      await polls(5, primary);
      signalReconnecting(room);
      // Через раз — по опросам, а не по вызовам: `getStats` того же соединения зовут на опросе и для отдачи.
      let silent = false;
      const answer = manager.publisher.getStats.getMockImplementation()!;
      manager.publisher.getStats.mockImplementation(async () => {
        if (silent) throw new Error('no reading');
        return answer();
      });
      const steps = Math.ceil(KEEPALIVE_ALIVE_MS / 2_000);
      for (let i = 0; i < steps - 1; i++) {
        silent = !silent;
        await polls(1);
      }
      expect(media.state.get()).toMatchObject({ status: 'connected', signalHeld: true });
      silent = !silent;
      await polls(1);
      expect(media.state.get()).toMatchObject({ status: 'recovering', signalHeld: false });
    } finally {
      media.dispose();
    }
  });

  it('отчёты дорожек приходят через раз, путь мёртв — потеря в срок окна живого пути', async () => {
    const { media, room, stats, polls } = pathFixture();
    try {
      await polls(5, { keepalives: 1 });
      signalReconnecting(room);
      const steps = Math.ceil(KEEPALIVE_ALIVE_MS / 2_000);
      for (let i = 0; i < steps - 1; i++) {
        stats.silent = !stats.silent;
        await polls(1);
      }
      expect(media.state.get()).toMatchObject({ status: 'connected', signalHeld: true });
      stats.silent = !stats.silent;
      await polls(1);
      expect(media.state.get()).toMatchObject({ status: 'recovering', signalHeld: false });
    } finally {
      media.dispose();
    }
  });

  /*
    То же для байт RTP (ревью задачи 7): пустой такт давал `inboundBytes([])` = 0, и следующий же отчёт
    неподвижного счётчика выглядел «потоком» — путь жив по RTP, сторож молчания видит жизнь, толчок
    `ice-disconnected` придержан. Человек видит «на связи», застывшее видео, тишину и ни одной плашки.
  */
  /** Мёртвый путь, на котором RTP шёл раньше: счётчик застыл на ненулевом значении, отчёты — через раз. */
  const frozenEveryOther = async (
    stats: { silent: boolean },
    polls: (count: number) => Promise<void>,
    count: number,
  ) => {
    for (let i = 0; i < count; i++) {
      stats.silent = !stats.silent;
      await polls(1);
    }
  };

  it('удержание: RTP застыл не на нуле, отчёты через раз — путь не жив в срок, плашка', async () => {
    const { media, room, api, stats, polls } = pathFixture();
    try {
      await polls(5, { rtp: 5_000_000, keepalives: 1 });
      signalReconnecting(room);
      await frozenEveryOther(stats, polls, STUN_DEAD_POLLS - 1);
      expect(media.state.get()).toMatchObject({ status: 'connected', signalHeld: true });
      await frozenEveryOther(stats, polls, 1);
      expect(media.state.get()).toMatchObject({ status: 'recovering', signalHeld: false });
      expect(await lostSent(api)).toBe(1);
    } finally {
      media.dispose();
    }
  });

  it('без удержания: RTP застыл не на нуле, отчёты через раз — сторож молчания видит молчание: resume', async () => {
    const { media, stats, polls, subscribe, resume } = pathFixture();
    try {
      subscribe();
      await polls(5, { rtp: 5_000_000, keepalives: 1 });
      await frozenEveryOther(stats, polls, 10);
      expect(resume).toHaveBeenCalledWith('signal-reconnect');
    } finally {
      media.dispose();
    }
  });

  it('без удержания: ICE disconnected, RTP застыл не на нуле, отчёты через раз — толчку сказано «не идёт»', async () => {
    const { media, inner, stats, polls } = pathFixture();
    const nudge = vi.spyOn(inner as unknown as { nudge(...args: unknown[]): void }, 'nudge');
    try {
      await polls(5, { rtp: 5_000_000, keepalives: 1 });
      stats.ice = 'disconnected';
      await frozenEveryOther(stats, polls, 6);
      const iceNudges = nudge.mock.calls.filter(([trigger]) => trigger === 'ice-disconnected');
      expect(iceNudges.length).toBeGreaterThan(0);
      for (const [, flowing] of iceNudges) expect(flowing).toBe(false);
    } finally {
      media.dispose();
    }
  });

  it('настоящий рост RTP через пустой такт — поток: удержание держится', async () => {
    const { media, room, stats, polls } = pathFixture();
    try {
      await polls(5, { rtp: 1_000, keepalives: 1 });
      signalReconnecting(room);
      // STUN стоит, свидетель — только RTP: он растёт каждый опрос, а видно его через раз.
      for (let i = 0; i < 15; i++) {
        stats.silent = !stats.silent;
        await polls(1, { rtp: 1_000 });
      }
      expect(media.state.get()).toMatchObject({ status: 'connected', signalHeld: true });
    } finally {
      media.dispose();
    }
  });

  it('новая пара с меньшим счётчиком — один опрос без роста, дальше она база: путь жив', async () => {
    const { media, room, primary, polls } = transportFixture('single');
    try {
      await polls(5, primary);
      signalReconnecting(room);
      primary.keepalives = 1;
      await polls(10, primary);
      expect(media.state.get()).toMatchObject({ status: 'connected', signalHeld: true });
    } finally {
      media.dispose();
    }
  });
});

/**
 * У устройства сменились сети (`local-networks.ts`, R195). Сторож пути просыпается всегда, а resume —
 * закрытие сигнального сокета — только если путь не жив: на живом пути толчок хуже бездействия (R119).
 */
describe('смена сетей устройства', () => {
  it('медиа идёт (байты RTP растут, ICE connected) — живой сигнал не трогаем, сторож пути разбужен', async () => {
    const { media, polls, networksChanged, wake, resume } = pathFixture();
    try {
      await polls(3, { rtp: 1_000 });
      await networksChanged();
      expect(wake).toHaveBeenCalledTimes(1);
      expect(resume).not.toHaveBeenCalled();
    } finally {
      media.dispose();
    }
  });

  it('тихая встреча: RTP стоит 10 с, а STUN выбранной пары идёт — путь жив, resume не нужен', async () => {
    const { media, polls, networksChanged, wake, resume } = pathFixture();
    try {
      await polls(1, { rtp: 1_000, keepalives: 1 });
      await polls(5, { keepalives: 1 });
      await networksChanged();
      expect(wake).toHaveBeenCalledTimes(1);
      expect(resume).not.toHaveBeenCalled();
    } finally {
      media.dispose();
    }
  });

  it('Firefox: состояние ICE неизвестно, STUN идёт — решают счётчики: resume не нужен', async () => {
    const { media, stats, polls, networksChanged, wake, resume } = pathFixture();
    try {
      stats.ice = 'unknown';
      await polls(5, { keepalives: 1 });
      await networksChanged();
      expect(wake).toHaveBeenCalledTimes(1);
      expect(resume).not.toHaveBeenCalled();
    } finally {
      media.dispose();
    }
  });

  it('RTP стоит 5 с, STUN — 10 с: путь мёртв — resume сразу, не дожидаясь таймаута пинга (R195, T50)', async () => {
    const { media, polls, networksChanged, wake, resume } = pathFixture();
    try {
      await polls(3, { rtp: 1_000, keepalives: 1 });
      // Последний рост увиден только что; дальше счётчики стоят. Байты RTP уже не свидетель, STUN — ещё да.
      await vi.advanceTimersByTimeAsync(KEEPALIVE_ALIVE_MS - 1);
      expect(KEEPALIVE_ALIVE_MS).toBeGreaterThan(RTP_ALIVE_MS);
      await networksChanged();
      expect(resume).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      await networksChanged();
      expect(wake).toHaveBeenCalledTimes(2);
      expect(resume).toHaveBeenCalledTimes(1);
      expect(resume).toHaveBeenCalledWith('signal-reconnect');
    } finally {
      media.dispose();
    }
  });

  it('ICE disconnected, а растёт только STUN — путь не жив: resume', async () => {
    const { media, stats, polls, networksChanged, wake, resume } = pathFixture();
    try {
      await polls(1, { rtp: 1_000, keepalives: 1 });
      await polls(3, { keepalives: 1 });
      // Состояние сменилось между опросами: толчка `ice-disconnected` из самого опроса ещё не было.
      stats.ice = 'disconnected';
      await networksChanged();
      expect(wake).toHaveBeenCalledTimes(1);
      expect(resume).toHaveBeenCalledTimes(1);
      expect(resume).toHaveBeenCalledWith('signal-reconnect');
    } finally {
      media.dispose();
    }
  });

  it('ICE failed — путь не жив, даже если байты RTP только что росли: resume', async () => {
    const { media, stats, polls, networksChanged, wake, resume } = pathFixture();
    try {
      await polls(3, { rtp: 1_000, keepalives: 1 });
      stats.ice = 'failed';
      await networksChanged();
      expect(wake).toHaveBeenCalledTimes(1);
      expect(resume).toHaveBeenCalledTimes(1);
      expect(resume).toHaveBeenCalledWith('signal-reconnect');
    } finally {
      media.dispose();
    }
  });

  it('ICE мигнул в disconnected, а байты RTP идут — узкий канал, не смерть пути: resume нет (R119)', async () => {
    const { media, stats, polls, networksChanged, resume } = pathFixture();
    try {
      await polls(3, { rtp: 1_000, keepalives: 1 });
      stats.ice = 'disconnected';
      // И в миг подтверждения смены, и на опросах внутри окна, пока сеть её помнит.
      await networksChanged();
      await polls(3, { rtp: 1_000 });
      expect(resume).not.toHaveBeenCalled();
    } finally {
      media.dispose();
    }
  });

  it('в окне после смены: ICE failed при идущих байтах RTP — resume', async () => {
    const { media, stats, polls, networksChanged, resume } = pathFixture();
    try {
      await polls(3, { rtp: 1_000, keepalives: 1 });
      await networksChanged();
      expect(resume).not.toHaveBeenCalled();
      stats.ice = 'failed';
      await polls(1, { rtp: 1_000 });
      expect(resume).toHaveBeenCalledTimes(1);
    } finally {
      media.dispose();
    }
  });

  it('в окне после смены: ICE disconnected, байты RTP встали, STUN давно стоит — resume', async () => {
    const { media, stats, polls, networksChanged, resume } = pathFixture();
    try {
      await polls(3, { rtp: 1_000, keepalives: 1 });
      await networksChanged();
      expect(resume).not.toHaveBeenCalled();
      // Счётчики встали; ICE уходит в disconnected, когда и STUN уже несвежий (6 с).
      await polls(2);
      expect(resume).not.toHaveBeenCalled();
      stats.ice = 'disconnected';
      await polls(1);
      expect(resume).toHaveBeenCalledTimes(1);
    } finally {
      media.dispose();
    }
  });

  it('ICE disconnected и STUN давно стоит — resume', async () => {
    const { media, stats, polls, networksChanged, resume } = pathFixture();
    try {
      await polls(1, { keepalives: 1 });
      await polls(3);
      stats.ice = 'disconnected';
      await networksChanged();
      expect(resume).toHaveBeenCalledTimes(1);
      expect(resume).toHaveBeenCalledWith('signal-reconnect');
    } finally {
      media.dispose();
    }
  });

  /*
    Подтверждённая смена помнится NETWORK_CHANGE_WATCH_MS: отпечаток меняется, когда новая сеть уже поднята, а
    счётчики ещё выглядят свежими. В Firefox (ICE неизвестен) больше некому заметить, что путь умер.
  */
  it('смена при живом пути, счётчики растут и дальше — resume нет ни сразу, ни потом', async () => {
    const { media, polls, networksChanged, resume } = pathFixture();
    try {
      await polls(3, { keepalives: 1 });
      await networksChanged();
      await polls(5, { keepalives: 1 });
      expect(resume).not.toHaveBeenCalled();
    } finally {
      media.dispose();
    }
  });

  it('Firefox: смена при живом пути, сразу после неё счётчики встали — один resume, не позже окна', async () => {
    const { media, stats, polls, networksChanged, resume } = pathFixture();
    try {
      stats.ice = 'unknown';
      await polls(3, { keepalives: 1 });
      await networksChanged();
      expect(resume).not.toHaveBeenCalled();
      // Последний рост — на опросе перед сменой: 8 с путь ещё считается живым, на опросе в 10 с — уже нет.
      await polls(STUN_DEAD_POLLS - 1);
      expect(resume).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(NETWORK_CHANGE_WATCH_MS - 2_000 * (STUN_DEAD_POLLS - 1));
      expect(resume).toHaveBeenCalledTimes(1);
      expect(resume).toHaveBeenCalledWith('signal-reconnect');
      await polls(10);
      expect(resume).toHaveBeenCalledTimes(1);
    } finally {
      media.dispose();
    }
  });

  it('то же при ICE connected и живом стороже молчания — resume один: знаки не складываются', async () => {
    const { media, polls, networksChanged, subscribe, resume } = pathFixture();
    try {
      subscribe();
      await polls(3, { keepalives: 1 });
      await networksChanged();
      await polls(2);
      expect(resume).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(NETWORK_CHANGE_WATCH_MS - 4_000);
      expect(resume).toHaveBeenCalledTimes(1);
      await polls(10);
      expect(resume).toHaveBeenCalledTimes(1);
    } finally {
      media.dispose();
    }
  });

  it('после смены ICE ушёл в disconnected — на этом опросе resume один, а не два', async () => {
    const { media, stats, polls, networksChanged, resume } = pathFixture();
    try {
      await polls(3, { keepalives: 1 });
      await networksChanged();
      stats.ice = 'disconnected';
      await polls(1);
      expect(resume).toHaveBeenCalledTimes(1);
    } finally {
      media.dispose();
    }
  });

  it('окно прошло при живом пути, счётчики встали уже после — помнить нечего: resume не от смены сетей', async () => {
    const { media, stats, polls, networksChanged, resume } = pathFixture();
    try {
      // ICE неизвестен и подписок нет: кроме запомненной смены, просить resume здесь некому.
      stats.ice = 'unknown';
      await polls(3, { keepalives: 1 });
      await networksChanged();
      await polls(NETWORK_CHANGE_WATCH_MS / 2_000, { keepalives: 1 });
      await polls(10);
      expect(resume).not.toHaveBeenCalled();
    } finally {
      media.dispose();
    }
  });

  it('новая подтверждённая смена внутри окна начинает его заново', async () => {
    const { media, stats, polls, networksChanged, resume } = pathFixture();
    try {
      stats.ice = 'unknown';
      await polls(3, { keepalives: 1 });
      await networksChanged();
      await polls(3, { keepalives: 1 });
      // 6 с от первой смены: вторая. Счётчики встают; путь мёртв на опросе в 16 с от первой смены — её окно
      // (12 с) уже кончилось.
      await networksChanged();
      await polls(STUN_DEAD_POLLS - 1);
      expect(resume).not.toHaveBeenCalled();
      await polls(1);
      expect(resume).toHaveBeenCalledTimes(1);
    } finally {
      media.dispose();
    }
  });

  it('опрос, на котором сторож пути перезапускает ICE, запомненную смену тоже проверяет', async () => {
    const { media, inner, stats, polls, networksChanged, resume } = pathFixture();
    try {
      stats.ice = 'unknown';
      await polls(3, { keepalives: 1 });
      await networksChanged();
      // С этого опроса сторож пути каждый раз просит перезапуск ICE: ветка `watchNetworks` не выполняется.
      vi.spyOn(inner.pathRetry, 'observe').mockReturnValue(true);
      await polls(STUN_DEAD_POLLS - 1);
      expect(resume).not.toHaveBeenCalled();
      await polls(1);
      expect(resume).toHaveBeenCalledTimes(1);
    } finally {
      media.dispose();
    }
  });

  it('связь переподключилась — запомненная смена забыта: новый путь построен уже в новой сети', async () => {
    const { media, room, stats, polls, networksChanged, resume } = pathFixture();
    try {
      stats.ice = 'unknown';
      await polls(3, { keepalives: 1 });
      await networksChanged();
      room.emit(RoomEvent.Reconnected);
      // Счётчики стоят: через 5 с после переподключения путь выглядит мёртвым — ещё внутри окна (12 с).
      await polls(6);
      expect(resume).not.toHaveBeenCalled();
    } finally {
      media.dispose();
    }
  });

  /*
    F5 (ревью 05.12.2026). После настоящей смены сети и восстановления слежка сравнивала с отпечатком прежней
    сети: через 2–14 с он «подтверждал» смену уже на новом пути — второй resume. Теперь по `connected`
    отпечаток берётся заново, и кандидат, ждавший подтверждения, отброшен.
  */
  it('смена сети, resume, связь вернулась — тот же новый адрес уже не «смена»: кандидат отброшен, второго resume нет', async () => {
    const net = stubNetworks('192.168.1.5');
    const { media, room, stats, polls, changed, wake, resume } = pathFixture();
    changed.mockRestore();
    try {
      // Тихая комната в Firefox: после переподключения свидетеля пути нет, и любая «смена» кончилась бы resume.
      stats.ice = 'unknown';
      await polls(6, { keepalives: 1 });
      // Сверка 12-й секунды уже закончилась (сбор — 5 мс); адрес меняется после неё.
      await vi.advanceTimersByTimeAsync(100);
      net.addresses = ['10.8.0.2'];
      // 22-я секунда: слежка увидела новый адрес — пока только кандидат.
      await polls(5);
      expect(resume).not.toHaveBeenCalled();
      // Раньше подтверждения о сети сказал браузер: resume, сигнал переподключается, путь мёртв — потеря.
      window.dispatchEvent(new Event('online'));
      expect(resume).toHaveBeenCalledTimes(1);
      signalReconnecting(room);
      expect(media.state.get().status).toBe('recovering');
      await vi.advanceTimersByTimeAsync(3_000);
      reconnected(room);
      await polls(15);
      expect(resume).toHaveBeenCalledTimes(1);
      expect(wake.mock.calls.filter(([source]) => source === 'network')).toHaveLength(1);
      expect(media.state.get().status).toBe('connected');
    } finally {
      media.dispose();
    }
  });

  it('смена сети, которую слежка ещё не видела, resume, связь вернулась — новый адрес становится исходным', async () => {
    const net = stubNetworks('192.168.1.5');
    const { media, room, stats, polls, changed, wake, resume } = pathFixture();
    changed.mockRestore();
    try {
      stats.ice = 'unknown';
      await polls(6, { keepalives: 1 });
      // Сверено на 12-й секунде, следующая проверка — на 22-й; адрес сменился между ними.
      await vi.advanceTimersByTimeAsync(100);
      net.addresses = ['10.8.0.2'];
      await polls(4);
      window.dispatchEvent(new Event('online'));
      expect(resume).toHaveBeenCalledTimes(1);
      signalReconnecting(room);
      await vi.advanceTimersByTimeAsync(1_000);
      reconnected(room);
      await polls(15);
      expect(resume).toHaveBeenCalledTimes(1);
      expect(wake.mock.calls.filter(([source]) => source === 'network')).toHaveLength(1);
    } finally {
      media.dispose();
    }
  });

  it('после восстановления слежка не слепнет: следующая смена сети замечена, как обычно', async () => {
    const net = stubNetworks('192.168.1.5');
    const { media, room, stats, polls, changed, resume } = pathFixture();
    changed.mockRestore();
    try {
      stats.ice = 'unknown';
      await polls(6, { keepalives: 1 });
      signalReconnecting(room);
      reconnected(room);
      await polls(3, { keepalives: 1 });
      await vi.advanceTimersByTimeAsync(100);
      net.addresses = ['10.8.0.2'];
      // Счётчики встали вместе со сменой: проверка, подтверждение, и путь к тому времени мёртв.
      await polls(8);
      expect(resume).toHaveBeenCalledTimes(1);
      expect(resume).toHaveBeenCalledWith('signal-reconnect');
    } finally {
      media.dispose();
    }
  });

  it('сети те же — ни сторожа, ни resume', async () => {
    const { media, polls, changed, wake, resume } = pathFixture();
    try {
      await polls(4);
      expect(changed).toHaveBeenCalled();
      expect(wake).not.toHaveBeenCalled();
      expect(resume).not.toHaveBeenCalled();
    } finally {
      media.dispose();
    }
  });
});

/**
 * F4 (ревью 05.12.2026). `navigator.connection` шлёт `change` не только при смене сети: Chromium — на каждую
 * новую оценку задержки и скорости. Сессия отвечала на любое так же, как на `online`: будила сторожа пути и
 * просила resume — то есть сама закрывала живой сигнальный сокет. Теперь это повод посмотреть на отпечаток
 * сетей раньше срока, а не свидетельство: дальше всё идёт обычным путём подтверждённой смены.
 */
describe('navigator.connection: повод посмотреть, а не свидетельство', () => {
  it('события пачкой, отпечаток сетей тот же, путь выглядит мёртвым — ни одного resume, сторож пути не разбужен', async () => {
    const connection = stubConnection();
    const net = stubNetworks('192.168.1.5');
    const { media, stats, polls, changed, wake, resume } = pathFixture();
    changed.mockRestore();
    try {
      // Тихая комната в Firefox: ни байт RTP, ни счётчиков STUN, ни состояния ICE — свидетеля пути нет.
      stats.ice = 'unknown';
      await polls(5);
      const before = net.gathered;
      for (let i = 0; i < 50; i++) {
        connection.dispatchEvent(new Event('change'));
        await vi.advanceTimersByTimeAsync(100);
      }
      await polls(5);
      expect(resume).not.toHaveBeenCalled();
      expect(wake).not.toHaveBeenCalled();
      expect(media.state.get().status).toBe('connected');
      // Смотрели чаще обычного шага в 10 с, но не на каждое событие.
      expect(net.gathered - before).toBeGreaterThan(2);
      expect(net.gathered - before).toBeLessThanOrEqual(8);
    } finally {
      media.dispose();
    }
  });

  it('событие, за ним подтверждённый новый адрес, путь мёртв — resume, и раньше, чем дошёл бы обычный шаг слежки', async () => {
    const connection = stubConnection();
    const net = stubNetworks('192.168.1.5');
    const { media, polls, changed, wake, resume } = pathFixture();
    changed.mockRestore();
    try {
      // Отпечаток снят на 2-й секунде и сверен на 12-й; счётчики стоят с 6-й — путь мёртв.
      await polls(3, { keepalives: 1 });
      await polls(4);
      await vi.advanceTimersByTimeAsync(500);
      net.addresses = ['10.8.0.2'];
      connection.dispatchEvent(new Event('change'));
      // Само событие ничего не рвёт, и один отличившийся замер — ещё не смена.
      await vi.advanceTimersByTimeAsync(1_000);
      expect(resume).not.toHaveBeenCalled();
      expect(wake).not.toHaveBeenCalled();
      // Подтверждение — на ближайшем опросе после NETWORK_CONFIRM_MS: 18-я секунда, а не 24-я.
      await vi.advanceTimersByTimeAsync(3_000);
      expect(wake).toHaveBeenCalledTimes(1);
      expect(wake).toHaveBeenCalledWith('network', expect.any(Number));
      expect(resume).toHaveBeenCalledTimes(1);
      expect(resume).toHaveBeenCalledWith('signal-reconnect');
    } finally {
      media.dispose();
    }
  });

  it('событие при живом пути и том же адресе — живой сигнал не трогаем', async () => {
    const connection = stubConnection();
    stubNetworks('192.168.1.5');
    const { media, polls, changed, wake, resume } = pathFixture();
    changed.mockRestore();
    try {
      await polls(3, { rtp: 1_000, keepalives: 1 });
      connection.dispatchEvent(new Event('change'));
      await polls(5, { rtp: 1_000, keepalives: 1 });
      expect(resume).not.toHaveBeenCalled();
      expect(wake).not.toHaveBeenCalled();
    } finally {
      media.dispose();
    }
  });

  it('online — по-прежнему знак: resume сразу и сторож пути разбужен (T50)', async () => {
    stubConnection();
    stubNetworks('192.168.1.5');
    const { media, polls, wake, resume } = pathFixture();
    try {
      await polls(3, { rtp: 1_000, keepalives: 1 });
      window.dispatchEvent(new Event('online'));
      expect(resume).toHaveBeenCalledTimes(1);
      expect(wake).toHaveBeenCalledWith('network', expect.any(Number));
    } finally {
      media.dispose();
    }
  });

  it('после конца встречи события никого не будят', async () => {
    const connection = stubConnection();
    const net = stubNetworks('192.168.1.5');
    const { media, polls, changed, resume } = pathFixture();
    changed.mockRestore();
    await polls(3, { keepalives: 1 });
    media.dispose();
    const before = net.gathered;
    connection.dispatchEvent(new Event('change'));
    await vi.advanceTimersByTimeAsync(5_000);
    expect(net.gathered).toBe(before);
    expect(resume).not.toHaveBeenCalled();
  });
});

/*
  Смена типа сети — признак, а не повод (задача 7). `navigator.connection.type` есть в Chrome на Android: если
  `change` пришёл с другим типом, чем прошлый известный (оба определены), — это смена сети, как подтверждённый
  отпечаток: сторож пути разбужен, смена помнится NETWORK_CHANGE_WATCH_MS, resume — только если путь не жив.
  `change` без смены типа — по-прежнему лишь повод перечитать адреса.
*/
describe('navigator.connection.type: смена типа сети — признак', () => {
  const typed = (type: string | undefined) => {
    const connection = stubConnection() as EventTarget & { type?: string };
    connection.type = type;
    return connection;
  };

  it('wifi → cellular при мёртвом пути — resume сразу, сторож пути разбужен', async () => {
    const connection = typed('wifi');
    const { media, polls, wake, resume } = pathFixture();
    try {
      await polls(3, { keepalives: 1 });
      await polls(STUN_DEAD_POLLS);
      expect(resume).not.toHaveBeenCalled();
      connection.type = 'cellular';
      connection.dispatchEvent(new Event('change'));
      expect(wake).toHaveBeenCalledWith('network', expect.any(Number));
      expect(resume).toHaveBeenCalledTimes(1);
      expect(resume).toHaveBeenCalledWith('signal-reconnect');
    } finally {
      media.dispose();
    }
  });

  it('wifi → cellular при живом пути — ни одного resume; умер путь в окне — один', async () => {
    const connection = typed('wifi');
    const { media, polls, wake, resume } = pathFixture();
    try {
      await polls(3, { rtp: 1_000, keepalives: 1 });
      connection.type = 'cellular';
      connection.dispatchEvent(new Event('change'));
      expect(wake).toHaveBeenCalledWith('network', expect.any(Number));
      await polls(10, { rtp: 1_000, keepalives: 1 });
      expect(resume).not.toHaveBeenCalled();
      // Новая смена, и путь умер внутри окна: resume один — той же памятью, что у отпечатка сетей.
      connection.type = 'wifi';
      connection.dispatchEvent(new Event('change'));
      await polls(STUN_DEAD_POLLS - 1);
      expect(resume).not.toHaveBeenCalled();
      await polls(1);
      expect(resume).toHaveBeenCalledTimes(1);
      await polls(10);
      expect(resume).toHaveBeenCalledTimes(1);
    } finally {
      media.dispose();
    }
  });

  it('wifi → none → wifi — не смена: провал связи не будит сторожа и не начинает память заново', async () => {
    const connection = typed('wifi');
    const { media, polls, wake, resume } = pathFixture();
    try {
      await polls(3, { keepalives: 1 });
      await polls(STUN_DEAD_POLLS);
      for (const type of ['none', 'unknown', 'other', 'mixed', 'wifi']) {
        connection.type = type;
        connection.dispatchEvent(new Event('change'));
      }
      await polls(2);
      expect(wake).not.toHaveBeenCalled();
      expect(resume).not.toHaveBeenCalled();
    } finally {
      media.dispose();
    }
  });

  it('wifi → none → cellular — одна смена: сторож разбужен один раз, resume один', async () => {
    const connection = typed('wifi');
    const { media, polls, wake, resume } = pathFixture();
    try {
      await polls(3, { keepalives: 1 });
      await polls(STUN_DEAD_POLLS);
      connection.type = 'none';
      connection.dispatchEvent(new Event('change'));
      connection.type = 'cellular';
      connection.dispatchEvent(new Event('change'));
      await polls(2);
      expect(wake.mock.calls.filter(([source]) => source === 'network')).toHaveLength(1);
      expect(resume).toHaveBeenCalledTimes(1);
    } finally {
      media.dispose();
    }
  });

  it('тип тот же или не определён — поведение прежнее: ни сторожа, ни resume при мёртвом пути', async () => {
    const connection = typed('wifi');
    const { media, polls, wake, resume } = pathFixture();
    try {
      await polls(3, { keepalives: 1 });
      await polls(STUN_DEAD_POLLS);
      connection.dispatchEvent(new Event('change'));
      // Тип пропал, потом вернулся тем же: сравнивается с последним известным.
      connection.type = undefined;
      connection.dispatchEvent(new Event('change'));
      connection.type = 'wifi';
      connection.dispatchEvent(new Event('change'));
      await polls(2);
      expect(wake).not.toHaveBeenCalled();
      expect(resume).not.toHaveBeenCalled();
    } finally {
      media.dispose();
    }
    const unknown = typed(undefined);
    const f = pathFixture();
    try {
      await f.polls(3, { keepalives: 1 });
      await f.polls(STUN_DEAD_POLLS);
      unknown.dispatchEvent(new Event('change'));
      unknown.type = 'cellular';
      unknown.dispatchEvent(new Event('change'));
      await f.polls(2);
      expect(f.wake).not.toHaveBeenCalled();
      expect(f.resume).not.toHaveBeenCalled();
    } finally {
      f.media.dispose();
    }
  });
});

/**
 * Переподключается только сигнал (R151): пока путь жив (`pathAlive`), это не потеря — встреча продолжается, и
 * каждый опрос статистики перепроверяет путь. Тихая встреча — тоже живой путь: байт RTP нет, а STUN выбранной
 * пары идёт. Потеря — путь перестал быть живым, SDK пошёл на полное переподключение или сдался, либо сигнала
 * нет {@link SIGNAL_HOLD_MAX_MS}.
 */
describe('опоздавший сигнал при живом пути (R151)', () => {
  it('тихая встреча, STUN идёт — «восстанавливаем» не сразу; сигнала нет и дальше, а путь жив — встреча продолжается', async () => {
    const { media, room, api, ended, polls } = pathFixture();
    try {
      await polls(5, { keepalives: 1 });
      expect(media.state.get().signalHeld).toBe(false);
      signalReconnecting(room);
      expect(media.state.get()).toMatchObject({ status: 'connected', signalHeld: true });
      // Прежде через 8 с это становилось потерей, а ещё через 12 с встреча кончалась.
      await polls(20, { keepalives: 1 });
      expect(media.state.get()).toMatchObject({ status: 'connected', signalHeld: true });
      expect(await lostSent(api)).toBe(0);
      expect(ended).not.toHaveBeenCalled();
    } finally {
      media.dispose();
    }
  });

  it('путь умер сразу после начала удержания — потеря на первом же опросе, где путь не жив, а не по таймеру', async () => {
    const { media, room, api, polls } = pathFixture();
    try {
      await polls(5, { keepalives: 1 });
      signalReconnecting(room);
      // Счётчики стоят: 2, 4, 6 и 8 с после последнего роста путь ещё считается живым, в 10 с — уже нет.
      await polls(STUN_DEAD_POLLS - 1);
      expect(media.state.get().status).toBe('connected');
      expect(await lostSent(api)).toBe(0);
      await polls(1);
      expect(media.state.get()).toMatchObject({ status: 'recovering', signalHeld: false });
      expect(await lostSent(api)).toBe(1);
    } finally {
      media.dispose();
    }
  });

  it('путь умер посреди долгого удержания — потеря на первом же опросе, где путь не жив', async () => {
    const { media, room, polls } = pathFixture();
    try {
      await polls(5, { rtp: 1_000 });
      signalReconnecting(room);
      await polls(30, { rtp: 1_000 });
      expect(media.state.get().status).toBe('connected');
      await polls(2);
      expect(media.state.get().status).toBe('connected');
      await polls(1);
      expect(media.state.get().status).toBe('recovering');
    } finally {
      media.dispose();
    }
  });

  it('удержание: ICE failed при идущих байтах RTP — потеря на этом же опросе', async () => {
    const { media, room, stats, polls } = pathFixture();
    try {
      await polls(3, { rtp: 1_000 });
      signalReconnecting(room);
      await polls(2, { rtp: 1_000 });
      expect(media.state.get().status).toBe('connected');
      stats.ice = 'failed';
      await polls(1, { rtp: 1_000 });
      expect(media.state.get().status).toBe('recovering');
    } finally {
      media.dispose();
    }
  });

  it('удержание: ICE мигнул в disconnected, а байты RTP идут — путь жив, встреча продолжается (R119)', async () => {
    const { media, room, stats, polls, resume } = pathFixture();
    try {
      await polls(3, { rtp: 1_000 });
      signalReconnecting(room);
      stats.ice = 'disconnected';
      await polls(5, { rtp: 1_000 });
      expect(media.state.get()).toMatchObject({ status: 'connected', signalHeld: true });
      // SDK и так переподключает сигнал: толкать его ещё раз незачем.
      expect(resume).not.toHaveBeenCalled();
    } finally {
      media.dispose();
    }
  });

  it('статистика перестала читаться посреди удержания — свидетеля нет: потеря, как только путь не жив', async () => {
    const { media, room, inner, polls } = pathFixture();
    try {
      await polls(5, { keepalives: 1 });
      signalReconnecting(room);
      vi.spyOn(inner.playout, 'tick').mockRejectedValue(new Error('stats are gone'));
      await polls(STUN_DEAD_POLLS - 1, { keepalives: 1 });
      expect(media.state.get().status).toBe('connected');
      await polls(1, { keepalives: 1 });
      expect(media.state.get().status).toBe('recovering');
    } finally {
      media.dispose();
    }
  });

  /*
    F2 (ревью 05.12.2026). И проверку пути, и срок удержания вёл один опрос статистики. Один `getStats`, который
    не вернулся, останавливал опросы навсегда (их не пускает защита от наложения), а политика тем временем
    отвечала SDK «пробуй дальше»: через десять минут встреча всё ещё «держалась». Теперь у опроса свой предел
    ожидания, а у срока удержания — свой таймер.
  */
  it('статистика зависла посреди удержания (getStats не возвращается) — потеря за десять секунд, а не никогда', async () => {
    const { media, room, api, inner, polls } = pathFixture();
    try {
      await polls(5, { keepalives: 1 });
      signalReconnecting(room);
      const tick = vi.spyOn(inner.playout, 'tick').mockReturnValue(new Promise(() => {}));
      // Свидетель стареет сам: пока с последнего роста нет 10 с, он ещё жив (`KEEPALIVE_ALIVE_MS`)…
      await vi.advanceTimersByTimeAsync(6_000);
      expect(media.state.get()).toMatchObject({ status: 'connected', signalHeld: true });
      expect(await lostSent(api)).toBe(0);
      // …а дальше — потеря на ближайшем шаге опроса: окно живого пути и шаг, но не три минуты.
      await vi.advanceTimersByTimeAsync(4_000);
      expect(media.state.get()).toMatchObject({ status: 'recovering', signalHeld: false });
      expect(await lostSent(api)).toBe(1);
      // Опросы при этом не встали: первый не дождались — пошёл второй.
      expect(tick.mock.calls.length).toBeGreaterThanOrEqual(2);
    } finally {
      media.dispose();
    }
  });

  it('зависший опрос не останавливает следующие и считается пустым: его опоздавший ответ отброшен', async () => {
    const { media, room, inner, polls } = pathFixture();
    try {
      await polls(5, { keepalives: 1 });
      const tick = inner.playout.tick as unknown as ReturnType<typeof vi.fn>;
      const observed = vi.spyOn(inner.callQuality, 'observe');
      let late!: (reports: unknown[]) => void;
      tick.mockReturnValueOnce(new Promise<unknown[]>((resolve) => (late = resolve)));
      const asked = tick.mock.calls.length;
      // Опрос начат и не возвращается; пока его ждут, новые не начинаются — их не пускает защита.
      await vi.advanceTimersByTimeAsync(2_000 + STATS_TICK_TIMEOUT_MS - 1);
      expect(tick).toHaveBeenCalledTimes(asked + 1);
      expect(observed).not.toHaveBeenCalled();
      // Срок ожидания вышел — защита снята: опросы идут дальше, и путь по ним снова жив.
      await polls(2, { keepalives: 1 });
      expect(tick).toHaveBeenCalledTimes(asked + 3);
      expect(observed).toHaveBeenCalledTimes(2);
      late([{ id: 'TR_late', kind: 'conversation', resync: true }]);
      await vi.advanceTimersByTimeAsync(0);
      expect(observed).toHaveBeenCalledTimes(2);
      signalReconnecting(room);
      expect(media.state.get()).toMatchObject({ status: 'connected', signalHeld: true });
    } finally {
      media.dispose();
    }
  });

  it('один зависший опрос посреди удержания, следующий снова читается — встреча продолжается', async () => {
    const { media, room, api, inner, polls } = pathFixture();
    try {
      await polls(5, { keepalives: 1 });
      signalReconnecting(room);
      const tick = inner.playout.tick as unknown as ReturnType<typeof vi.fn>;
      const asked = tick.mock.calls.length;
      tick.mockReturnValueOnce(new Promise(() => {}));
      await polls(10, { keepalives: 1 });
      expect(media.state.get()).toMatchObject({ status: 'connected', signalHeld: true });
      expect(await lostSent(api)).toBe(0);
      // Держится не потому, что опросы встали: за 20 с — зависший и не меньше восьми обычных.
      expect(tick.mock.calls.length).toBeGreaterThanOrEqual(asked + 9);
    } finally {
      media.dispose();
    }
  });

  it('опросов нет вовсе — срок удержания всё равно выходит через SIGNAL_HOLD_MAX_MS: у него свой таймер', async () => {
    const { media, room, api, inner, polls } = pathFixture();
    try {
      await polls(5, { keepalives: 1 });
      signalReconnecting(room);
      vi.spyOn(inner, 'tunePlayout').mockResolvedValue(undefined);
      await vi.advanceTimersByTimeAsync(SIGNAL_HOLD_MAX_MS - 1);
      expect(media.state.get()).toMatchObject({ status: 'connected', signalHeld: true });
      expect(await lostSent(api)).toBe(0);
      await vi.advanceTimersByTimeAsync(1);
      expect(media.state.get()).toMatchObject({ status: 'recovering', signalHeld: false });
      expect(await lostSent(api)).toBe(1);
    } finally {
      media.dispose();
    }
  });

  it('таймер срока снимается вместе с удержанием: срок прежнего эпизода новому не засчитывается', async () => {
    const { media, room, inner, polls } = pathFixture();
    try {
      await polls(5, { keepalives: 1 });
      const idle = vi.getTimerCount();
      vi.spyOn(inner, 'tunePlayout').mockResolvedValue(undefined);
      signalReconnecting(room);
      // Срок удержания и строка удержания (`HOLD_NOTICE_AFTER_MS`) — по своему таймеру.
      expect(vi.getTimerCount()).toBe(idle + 2);
      await vi.advanceTimersByTimeAsync(100_000);
      reconnected(room);
      // Новый эпизод сразу следом: путь ещё считается живым по только что вставшему соединению.
      await vi.advanceTimersByTimeAsync(1_000);
      signalReconnecting(room);
      expect(media.state.get()).toMatchObject({ status: 'connected', signalHeld: true });
      // 180 с от первого эпизода: его таймера уже нет.
      await vi.advanceTimersByTimeAsync(SIGNAL_HOLD_MAX_MS - 101_000);
      expect(media.state.get()).toMatchObject({ status: 'connected', signalHeld: true });
      await vi.advanceTimersByTimeAsync(101_000 - 1);
      expect(media.state.get().status).toBe('connected');
      await vi.advanceTimersByTimeAsync(1);
      expect(media.state.get().status).toBe('recovering');
    } finally {
      media.dispose();
    }
  });

  it('таймер срока не переживает удержание, чем бы оно ни кончилось: опросом, потерей, концом встречи', async () => {
    const silent = pathFixture();
    try {
      await silent.polls(5, { keepalives: 1 });
      const idle = vi.getTimerCount();
      signalReconnecting(silent.room);
      // Срок удержания и строка удержания (`HOLD_NOTICE_AFTER_MS`) — по своему таймеру.
      expect(vi.getTimerCount()).toBe(idle + 2);
      // Комната снова подключена, а события не было: удержание снимает опрос.
      (silent.room as unknown as { state: string }).state = 'connected';
      await silent.polls(1, { keepalives: 1 });
      expect(silent.media.state.get().signalHeld).toBe(false);
      expect(vi.getTimerCount()).toBe(idle);
    } finally {
      silent.media.dispose();
    }
    const lost = pathFixture();
    await lost.polls(5, { keepalives: 1 });
    const beforeHold = vi.getTimerCount();
    signalReconnecting(lost.room);
    expect(vi.getTimerCount()).toBe(beforeHold + 2);
    (lost.room as unknown as { state: string }).state = 'reconnecting';
    lost.room.emit(RoomEvent.Reconnecting);
    // Сразу после потери, до конца встречи: срока удержания и строки удержания нет, есть только отсчёт окна
    // восстановления (`deadlineTimer`). Считать после `dispose` — значит не увидеть, что потеря их оставила.
    expect(lost.media.state.get().status).toBe('recovering');
    expect(vi.getTimerCount()).toBe(beforeHold + 1);
    lost.inner.tunePlayout = async () => {};
    await vi.advanceTimersByTimeAsync(10_000);
    const recovering = vi.getTimerCount();
    lost.media.dispose();
    expect(vi.getTimerCount()).toBe(0);
    expect(recovering).toBeGreaterThan(0);
    const ended = pathFixture();
    await ended.polls(5, { keepalives: 1 });
    signalReconnecting(ended.room);
    ended.media.dispose();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('сигнал не вернулся за SIGNAL_HOLD_MAX_MS при живом пути — честное восстановление', async () => {
    const { media, room, api, polls } = pathFixture();
    try {
      await polls(5, { keepalives: 1 });
      signalReconnecting(room);
      await polls(SIGNAL_HOLD_MAX_MS / 2_000 - 1, { keepalives: 1 });
      expect(media.state.get()).toMatchObject({ status: 'connected', signalHeld: true });
      expect(await lostSent(api)).toBe(0);
      await polls(1, { keepalives: 1 });
      expect(media.state.get()).toMatchObject({ status: 'recovering', signalHeld: false });
      expect(await lostSent(api)).toBe(1);
    } finally {
      media.dispose();
    }
  });

  it('второй SignalReconnecting посреди удержания срок не начинает заново', async () => {
    const { media, room, polls } = pathFixture();
    try {
      await polls(5, { keepalives: 1 });
      signalReconnecting(room);
      await polls(60, { keepalives: 1 });
      signalReconnecting(room);
      expect(media.state.get()).toMatchObject({ status: 'connected', signalHeld: true });
      await polls(SIGNAL_HOLD_MAX_MS / 2_000 - 61, { keepalives: 1 });
      expect(media.state.get().status).toBe('connected');
      await polls(1, { keepalives: 1 });
      expect(media.state.get().status).toBe('recovering');
    } finally {
      media.dispose();
    }
  });

  it('SDK пошёл на полное переподключение посреди удержания — потеря сразу', async () => {
    const { media, room, api, polls } = pathFixture();
    try {
      await polls(5, { keepalives: 1 });
      signalReconnecting(room);
      await polls(3, { keepalives: 1 });
      (room as unknown as { state: string }).state = 'reconnecting';
      room.emit(RoomEvent.Reconnecting);
      expect(media.state.get()).toMatchObject({ status: 'recovering', signalHeld: false, remaining: 20 });
      expect(await lostSent(api)).toBe(1);
    } finally {
      media.dispose();
    }
  });

  it('SDK сдался посреди удержания (Disconnected) — потеря сразу', async () => {
    const { media, room, polls } = pathFixture();
    try {
      await polls(5, { keepalives: 1 });
      signalReconnecting(room);
      await polls(3, { keepalives: 1 });
      (room as unknown as { state: string }).state = 'disconnected';
      room.emit(RoomEvent.Disconnected);
      expect(media.state.get()).toMatchObject({ status: 'recovering', signalHeld: false });
    } finally {
      media.dispose();
    }
  });

  it('сигнал вернулся (Reconnected) — удержание кончилось молча: ни плашки, ни media.lost, и срок больше не идёт', async () => {
    const { media, room, api, ended, polls } = pathFixture();
    try {
      await polls(5, { keepalives: 1 });
      signalReconnecting(room);
      await polls(30, { keepalives: 1 });
      reconnected(room);
      expect(media.state.get()).toMatchObject({ status: 'connected', signalHeld: false });
      // Срок прежнего удержания к встрече больше не относится.
      await polls(SIGNAL_HOLD_MAX_MS / 2_000, { keepalives: 1 });
      expect(media.state.get()).toMatchObject({ status: 'connected', signalHeld: false });
      expect(await lostSent(api)).toBe(0);
      expect(ended).not.toHaveBeenCalled();
    } finally {
      media.dispose();
    }
  });

  it('новый эпизод после вернувшегося сигнала держится свой полный срок', async () => {
    const { media, room, polls } = pathFixture();
    try {
      await polls(5, { keepalives: 1 });
      signalReconnecting(room);
      await polls(60, { keepalives: 1 });
      reconnected(room);
      await polls(5, { keepalives: 1 });
      signalReconnecting(room);
      await polls(SIGNAL_HOLD_MAX_MS / 2_000 - 1, { keepalives: 1 });
      expect(media.state.get()).toMatchObject({ status: 'connected', signalHeld: true });
      await polls(1, { keepalives: 1 });
      expect(media.state.get().status).toBe('recovering');
    } finally {
      media.dispose();
    }
  });

  it('тихая встреча, STUN идёт, сигнал вернулся, пока путь жив — ничего не было', async () => {
    const { media, room, polls } = pathFixture();
    try {
      await polls(5, { keepalives: 1 });
      signalReconnecting(room);
      await vi.advanceTimersByTimeAsync(4_000);
      // Комната снова подключена, а события ещё не было: удержание снимает ближайший опрос.
      (room as unknown as { state: string }).state = 'connected';
      await vi.advanceTimersByTimeAsync(8_000);
      expect(media.state.get()).toMatchObject({ status: 'connected', signalHeld: false });
    } finally {
      media.dispose();
    }
  });

  it('RTP нет 5 с, STUN — 10 с: путь мёртв — потеря сразу', async () => {
    const { media, room, api, polls } = pathFixture();
    try {
      await polls(1, { rtp: 1_000, keepalives: 1 });
      await polls(STUN_DEAD_POLLS);
      signalReconnecting(room);
      expect(media.state.get()).toMatchObject({ status: 'recovering', signalHeld: false });
      expect(await lostSent(api)).toBe(1);
    } finally {
      media.dispose();
    }
  });

  it('ICE мигнул в disconnected, а байты RTP идут — путь жив: удержание, а не потеря сразу (R119)', async () => {
    const { media, room, stats, polls } = pathFixture();
    try {
      await polls(3, { rtp: 1_000 });
      stats.ice = 'disconnected';
      signalReconnecting(room);
      expect(media.state.get().status).toBe('connected');
    } finally {
      media.dispose();
    }
  });

  it('STUN идёт, но ICE disconnected — потеря сразу', async () => {
    const { media, room, stats, polls } = pathFixture();
    try {
      await polls(3, { keepalives: 1 });
      stats.ice = 'disconnected';
      signalReconnecting(room);
      expect(media.state.get().status).toBe('recovering');
    } finally {
      media.dispose();
    }
  });

  it('встреча уже восстанавливается — сигнал при живом пути удержания не начинает', async () => {
    const { media, room, polls } = pathFixture();
    try {
      await polls(3, { rtp: 1_000 });
      (room as unknown as { state: string }).state = 'reconnecting';
      room.emit(RoomEvent.Reconnecting);
      signalReconnecting(room);
      expect(media.state.get()).toMatchObject({ status: 'recovering', signalHeld: false });
    } finally {
      media.dispose();
    }
  });

  /*
    Свой толчок (`nudge`, T50): resume просим мы сами, и SDK отвечает на него тем же SignalReconnecting. Потерей
    это делает не толчок, а путь: жив — встреча продолжается, не жив (по молчанию и толкали) — потеря сразу.
  */
  it('свой толчок в тихой встрече: байты RTP стоят, STUN идёт, ICE connected — ни плашки, ни media.lost', async () => {
    const { media, room, api, polls, resume } = pathFixture();
    try {
      await polls(1, { rtp: 1_000, keepalives: 1 });
      await polls(5, { keepalives: 1 });
      window.dispatchEvent(new Event('online'));
      expect(resume).toHaveBeenCalledTimes(1);
      signalReconnecting(room);
      await polls(3, { keepalives: 1 });
      expect(media.state.get()).toMatchObject({ status: 'connected', signalHeld: true });
      expect(await lostSent(api)).toBe(0);
    } finally {
      media.dispose();
    }
  });

  it('тот же случай, SDK затем сообщает Reconnecting — потеря сразу', async () => {
    const { media, room, api, polls, resume } = pathFixture();
    try {
      await polls(1, { rtp: 1_000, keepalives: 1 });
      await polls(5, { keepalives: 1 });
      window.dispatchEvent(new Event('online'));
      expect(resume).toHaveBeenCalledTimes(1);
      signalReconnecting(room);
      await polls(1, { keepalives: 1 });
      (room as unknown as { state: string }).state = 'reconnecting';
      room.emit(RoomEvent.Reconnecting);
      expect(media.state.get()).toMatchObject({ status: 'recovering', signalHeld: false });
      expect(await lostSent(api)).toBe(1);
    } finally {
      media.dispose();
    }
  });

  it('свой толчок по молчанию пути: путь не жив — потеря сразу, как и раньше', async () => {
    const { media, room, api, polls, subscribe, resume } = pathFixture();
    try {
      subscribe();
      await polls(3, { rtp: 1_000, keepalives: 1 });
      // Счётчики встали: сторож молчания (`silence-watch.ts`) просит resume сам.
      await polls(6);
      expect(resume).toHaveBeenCalledTimes(1);
      signalReconnecting(room);
      expect(media.state.get()).toMatchObject({ status: 'recovering', signalHeld: false });
      expect(await lostSent(api)).toBe(1);
    } finally {
      media.dispose();
    }
  });

  /*
    F6 (ревью 05.12.2026). Сторож пути (`path-retry.ts`) при удержании продолжал считать: выдавал попытку,
    `restartIce` её отбрасывал (перезапуск ICE без сигнала не согласовать) — и попытка из четырёх на эпизод
    сгорала впустую, а с ней и пробуждение по смене сети. При удержании сторожа не спрашиваем вовсе.
  */
  it('пока встреча держится без сигнала, сторож пути стоит: попытки не сгорают, а после — он продолжает с того же места', async () => {
    const { media, room, inner, stats, polls } = pathFixture();
    const restart = vi.fn(async () => {});
    Object.assign(room, { engine: { pcManager: { triggerIceRestart: restart } } });
    const observe = vi.spyOn(inner.pathRetry, 'observe');
    try {
      // Путь по TCP с первого опроса (2 с): первая попытка — через 20 с, на 22-й секунде; вторая — не раньше 62-й.
      stats.ordered = true;
      await polls(11, { rtp: 1_000 });
      expect(restart).toHaveBeenCalledTimes(1);
      await polls(4, { rtp: 1_000 });
      signalReconnecting(room);
      const measured = observe.mock.calls.length;
      // С 30-й по 100-ю секунду встреча держится без сигнала — и 62-я секунда проходит мимо сторожа.
      await polls(35, { rtp: 1_000 });
      expect(media.state.get()).toMatchObject({ status: 'connected', signalHeld: true });
      expect(observe).toHaveBeenCalledTimes(measured);
      expect(restart).toHaveBeenCalledTimes(1);
      reconnected(room);
      // Сигнал вернулся: переподключение приближает очередную попытку — вторую, а не третью.
      await polls(1, { rtp: 1_000 });
      expect(restart).toHaveBeenCalledTimes(2);
      // После второй следующая по расписанию — через 80 с (182-я секунда); после третьей была бы через 160.
      await polls(39, { rtp: 1_000 });
      expect(restart).toHaveBeenCalledTimes(2);
      await polls(1, { rtp: 1_000 });
      expect(restart).toHaveBeenCalledTimes(3);
    } finally {
      media.dispose();
    }
  });

  /*
    Окно восстановления начинает уже первый вопрос SDK «когда пробовать снова» — он приходит раньше события
    SignalReconnecting, — а по истечении окна политика велит SDK сдаться, и тот закрывает соединение сам. Пока
    встреча держится на живом пути, окно идти не должно: иначе через 20 с её закончил бы сам SDK.
  */
  it('пока встреча держится без сигнала, SDK не велят сдаться и окно восстановления не тратится', async () => {
    const { media, room, ended, polls } = pathFixture();
    const policy = room.options.reconnectPolicy!;
    try {
      await polls(5, { keepalives: 1 });
      expect(policy.nextRetryDelayInMs({ retryCount: 0, elapsedMs: 0 })).toBe(0);
      signalReconnecting(room);
      // 40 с — два прежних окна; SDK всё это время спрашивает после каждой неудачной попытки.
      for (let retry = 1; retry <= 10; retry++) {
        await polls(2, { keepalives: 1 });
        const delay = policy.nextRetryDelayInMs({ retryCount: retry, elapsedMs: retry * 4_000 });
        expect(delay).toBeGreaterThanOrEqual(SIGNAL_RETRY_MS[0] * (1 - SIGNAL_RETRY_JITTER));
        expect(delay).toBeLessThanOrEqual(SIGNAL_RETRY_CAP_MS * (1 + SIGNAL_RETRY_JITTER));
      }
      reconnected(room);
      expect(ended).not.toHaveBeenCalled();
      expect(media.state.get()).toMatchObject({ status: 'connected', signalHeld: false });
    } finally {
      media.dispose();
    }
  });

  /*
    Паузы между попытками SDK вернуть сигнал при удержании. Ядро зависает у всех сразу — и ровный шаг водил бы
    всех участников к шлюзу узла в ногу: пауза растёт (1, 2, 4, 8 с, дальше 10 с) и разбросана на ±20 %.
    Номер попытки — свой, от начала удержания: первый вопрос SDK внутри удержания приходит уже с `retryCount` 1.
  */
  /** Столько вопросов SDK к политике подряд — как после стольких неудачных попыток resume. */
  const ask = (room: { options: RoomOptions }, count: number) =>
    Array.from({ length: count }, (_, index) =>
      room.options.reconnectPolicy!.nextRetryDelayInMs({ retryCount: index + 1, elapsedMs: 0 }),
    );

  it('паузы при удержании идут по лестнице: 1, 2, 4, 8 с и дальше по 10 с (разброс посередине)', async () => {
    const { media, room, polls } = pathFixture(() => 0.5);
    try {
      await polls(5, { keepalives: 1 });
      expect(room.options.reconnectPolicy!.nextRetryDelayInMs({ retryCount: 0, elapsedMs: 0 })).toBe(0);
      signalReconnecting(room);
      expect(ask(room, 8)).toEqual([1_000, 2_000, 4_000, 8_000, 10_000, 10_000, 10_000, 10_000]);
    } finally {
      media.dispose();
    }
  });

  it('разброс пауз — от 0,8 до 1,2 лестницы, и на потолке тоже', async () => {
    const low = pathFixture(() => 0);
    try {
      await low.polls(5, { keepalives: 1 });
      signalReconnecting(low.room);
      expect(ask(low.room, 6)).toEqual([800, 1_600, 3_200, 6_400, 8_000, 8_000]);
    } finally {
      low.media.dispose();
    }
    const high = pathFixture(() => 1);
    try {
      await high.polls(5, { keepalives: 1 });
      signalReconnecting(high.room);
      expect(ask(high.room, 6)).toEqual([1_200, 2_400, 4_800, 9_600, 12_000, 12_000]);
    } finally {
      high.media.dispose();
    }
  });

  it('новый эпизод удержания начинает лестницу пауз заново', async () => {
    const { media, room, polls } = pathFixture(() => 0.5);
    try {
      await polls(5, { keepalives: 1 });
      signalReconnecting(room);
      expect(ask(room, 6)).toEqual([1_000, 2_000, 4_000, 8_000, 10_000, 10_000]);
      reconnected(room);
      await polls(5, { keepalives: 1 });
      signalReconnecting(room);
      expect(ask(room, 3)).toEqual([1_000, 2_000, 4_000]);
    } finally {
      media.dispose();
    }
  });

  it('вне удержания политика — прежнее окно восстановления: его шаги, его разброс ±10 % и отказ по истечении', async () => {
    // Свой источник случайности на нуле дал бы 0,8 от лестницы удержания; окно берёт свой и свои шаги.
    const { media, room, polls } = pathFixture(() => 0);
    const policy = room.options.reconnectPolicy!;
    try {
      await polls(3, { rtp: 1_000 });
      const delays = [0, 1, 2, 3, 4].map((retryCount) =>
        policy.nextRetryDelayInMs({ retryCount, elapsedMs: 0 }),
      );
      expect(delays[0]).toBe(0);
      [500, 1_000, 2_000, 3_000].forEach((base, index) => {
        expect(delays[index + 1]).toBeGreaterThanOrEqual(base * 0.9);
        expect(delays[index + 1]).toBeLessThanOrEqual(base * 1.1);
      });
      (room as unknown as { state: string }).state = 'reconnecting';
      room.emit(RoomEvent.Reconnecting);
      await vi.advanceTimersByTimeAsync(18_000);
      // До конца окна меньше шага: пробовать уже некогда.
      expect(policy.nextRetryDelayInMs({ retryCount: 5, elapsedMs: 18_000 })).toBeNull();
    } finally {
      media.dispose();
    }
  });

  it('за три минуты удержания SDK спрашивает политику 21 раз, а не 60', async () => {
    const { media, room, stats, polls } = pathFixture(() => 0.5);
    const policy = room.options.reconnectPolicy!;
    try {
      await polls(5, { keepalives: 1 });
      signalReconnecting(room);
      // SDK: попытка не удалась (здесь — мгновенно) → вопрос политике → пауза → следующая попытка.
      let asked = 0;
      let nextAt = 0;
      for (let second = 0; second < SIGNAL_HOLD_MAX_MS / 1_000; second++) {
        if (second * 1_000 >= nextAt) {
          expect(media.state.get().signalHeld).toBe(true);
          nextAt += policy.nextRetryDelayInMs({ retryCount: ++asked, elapsedMs: second * 1_000 })!;
        }
        stats.keepalives += 1;
        await vi.advanceTimersByTimeAsync(1_000);
      }
      // 0, 1, 3, 7, 15 с и дальше каждые 10 с до 175-й секунды.
      expect(asked).toBe(21);
      expect(media.state.get()).toMatchObject({ status: 'recovering', signalHeld: false });
    } finally {
      media.dispose();
    }
  });

  /*
    То же глазами SDK (стенд, ревью 05.12.2026): политику зовёт сама комната-двойник — тем же входом и в том же
    порядке, что `RTCEngine` (`dropSignal`), а не тест руками. Первый вопрос приходит до `SignalReconnecting`.
  */
  it('SDK ведёт переподключение сам: путь жив — три минуты попыток по лестнице без единого «сдаться», потом окно и конец', async () => {
    const { media, room, api, ended, polls } = pathFixture(() => 0.5);
    try {
      await polls(5, { keepalives: 1 });
      const answers = room.dropSignal();
      await vi.advanceTimersByTimeAsync(0);
      expect(media.state.get()).toMatchObject({ status: 'connected', signalHeld: true });
      await polls(SIGNAL_HOLD_MAX_MS / 2_000 - 1, { keepalives: 1 });
      expect(media.state.get()).toMatchObject({ status: 'connected', signalHeld: true });
      // Нулевой вопрос задан до события, на него ответило окно; дальше — лестница удержания.
      expect(answers.slice(0, 7)).toEqual([0, 1_000, 2_000, 4_000, 8_000, 10_000, 10_000]);
      expect(answers).toHaveLength(22);
      expect(answers).not.toContain(null);
      expect(await lostSent(api)).toBe(0);
      // Срок удержания вышел: честное восстановление, и политика снова — окно в 20 с.
      await polls(1, { keepalives: 1 });
      expect(media.state.get()).toMatchObject({ status: 'recovering', signalHeld: false });
      await vi.advanceTimersByTimeAsync(19_000);
      expect(ended).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1_100);
      expect(ended).toHaveBeenCalledTimes(1);
      // Окно кончилось — SDK велено сдаться; шаги окна — свои, не лестница удержания.
      expect(answers.at(-1)).toBeNull();
      for (const delay of answers.slice(22, -1)) expect(delay).toBeLessThanOrEqual(3_300);
    } finally {
      media.dispose();
    }
  });

  it('SDK ведёт переподключение сам: сигнал вернулся на третьей попытке — удержание кончилось молча', async () => {
    const { media, room, api, ended, polls } = pathFixture(() => 0.5);
    try {
      await polls(5, { keepalives: 1 });
      let attempts = 0;
      const answers = room.dropSignal(() => ++attempts === 3);
      await polls(5, { keepalives: 1 });
      expect(answers).toEqual([0, 1_000, 2_000]);
      expect(media.state.get()).toMatchObject({ status: 'connected', signalHeld: false });
      expect(await lostSent(api)).toBe(0);
      // Срок прежнего удержания к встрече больше не относится.
      await polls(SIGNAL_HOLD_MAX_MS / 2_000, { keepalives: 1 });
      expect(media.state.get()).toMatchObject({ status: 'connected', signalHeld: false });
      expect(ended).not.toHaveBeenCalled();
    } finally {
      media.dispose();
    }
  });

  it('SDK ведёт переподключение сам: путь мёртв — удержания нет, окно в 20 с идёт от первого вопроса, и SDK сдаётся', async () => {
    // Стенд с затравкой: удержания тут нет, и паузы задаёт окно восстановления (`RecoveryWindow`) — своим
    // `Math.random`, взятым при создании сессии. Без затравки сумма пауз с разбросом то успевала, то нет
    // отодвинуть последний вопрос SDK за 19-ю секунду (2 раза из 11, задача 7): при 0 и 0,75 он падал всегда.
    const random = vi.spyOn(Math, 'random').mockReturnValue(0.5);
    const { media, room, api, ended, polls } = pathFixture(() => 0.5);
    try {
      await polls(1, { rtp: 1_000, keepalives: 1 });
      await polls(STUN_DEAD_POLLS);
      const answers = room.dropSignal();
      await vi.advanceTimersByTimeAsync(0);
      expect(media.state.get()).toMatchObject({ status: 'recovering', signalHeld: false });
      expect(await lostSent(api)).toBe(1);
      await vi.advanceTimersByTimeAsync(19_000);
      expect(ended).not.toHaveBeenCalled();
      expect(answers[0]).toBe(0);
      expect(answers.at(-1)).toBeNull();
      await vi.advanceTimersByTimeAsync(1_100);
      expect(ended).toHaveBeenCalledTimes(1);
    } finally {
      media.dispose();
      random.mockRestore();
    }
  });

  it('удержание кончилось потерей — окно восстановления целиком идёт отсюда, и SDK снова подчинён ему', async () => {
    const { media, room, ended, polls } = pathFixture();
    const policy = room.options.reconnectPolicy!;
    try {
      await polls(5, { keepalives: 1 });
      expect(policy.nextRetryDelayInMs({ retryCount: 0, elapsedMs: 0 })).toBe(0);
      signalReconnecting(room);
      await polls(20, { keepalives: 1 });
      await polls(STUN_DEAD_POLLS);
      expect(media.state.get()).toMatchObject({ status: 'recovering', remaining: 20 });
      expect(policy.nextRetryDelayInMs({ retryCount: 14, elapsedMs: 46_000 })).not.toBeNull();
      await vi.advanceTimersByTimeAsync(19_000);
      expect(ended).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1_100);
      expect(ended).toHaveBeenCalledTimes(1);
      expect(policy.nextRetryDelayInMs({ retryCount: 20, elapsedMs: 66_000 })).toBeNull();
    } finally {
      media.dispose();
    }
  });

  it('потеря без удержания — окно, как и прежде, идёт от первого вопроса SDK', async () => {
    const { media, room, ended, polls } = pathFixture();
    const policy = room.options.reconnectPolicy!;
    try {
      await polls(1, { rtp: 1_000, keepalives: 1 });
      await polls(STUN_DEAD_POLLS);
      expect(policy.nextRetryDelayInMs({ retryCount: 0, elapsedMs: 0 })).toBe(0);
      await vi.advanceTimersByTimeAsync(1_000);
      signalReconnecting(room);
      expect(media.state.get()).toMatchObject({ status: 'recovering', remaining: 19 });
      await vi.advanceTimersByTimeAsync(19_100);
      expect(ended).toHaveBeenCalledTimes(1);
    } finally {
      media.dispose();
    }
  });

  it('конец встречи посреди удержания ничего после себя не оставляет: ни флага, ни срока, ни опроса', async () => {
    const { media, room, api, ended, polls } = pathFixture();
    await polls(5, { keepalives: 1 });
    signalReconnecting(room);
    await polls(3, { keepalives: 1 });
    media.dispose();
    expect(media.state.get()).toMatchObject({ status: 'ended', signalHeld: false });
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(SIGNAL_HOLD_MAX_MS + 30_000);
    expect(media.state.get()).toMatchObject({ status: 'ended', signalHeld: false });
    expect(await lostSent(api)).toBe(0);
    expect(ended).not.toHaveBeenCalled();
  });
});

/*
  Подсказка удержания (задача 7, 06.12.2026). Пока сигнал переподключается, статус — «на связи», а переключения
  микрофона, камеры и показа ждут очереди сигнала: человек говорит, его не слышат, и экран этого не объясняет.
  `holdNotice` — только для отрисовки: появляется через HOLD_NOTICE_AFTER_MS удержания или сразу, если во время
  удержания человек что-то переключил; уходит вместе с удержанием.
*/
describe('подсказка удержания', () => {
  it('удержание короче трёх секунд — подсказки нет; через HOLD_NOTICE_AFTER_MS — есть', async () => {
    const { media, room, polls } = pathFixture();
    try {
      await polls(5, { keepalives: 1 });
      expect(media.state.get().holdNotice).toBe(false);
      signalReconnecting(room);
      expect(media.state.get()).toMatchObject({ signalHeld: true, holdNotice: false });
      await vi.advanceTimersByTimeAsync(HOLD_NOTICE_AFTER_MS - 1);
      expect(media.state.get()).toMatchObject({ status: 'connected', signalHeld: true, holdNotice: false });
      await vi.advanceTimersByTimeAsync(1);
      expect(media.state.get()).toMatchObject({ status: 'connected', signalHeld: true, holdNotice: true });
    } finally {
      media.dispose();
    }
  });

  it.each([
    ['микрофон', (media: MediaSession) => void media.toggle('microphone')],
    ['микрофон («нажми и говори»)', (media: MediaSession) => void media.setMicrophone(true)],
    ['камера', (media: MediaSession) => void media.toggle('camera')],
    ['показ экрана', (media: MediaSession) => media.share(media.requestedProfile)],
    ['«Остановить показ»', (media: MediaSession) => void media.stopScreen()],
  ])(
    'переключение во время удержания (%s) — подсказка сразу, а вне удержания — нет',
    async (_name, press) => {
      const { media, room, polls } = pathFixture();
      try {
        await polls(5, { keepalives: 1 });
        press(media);
        await vi.advanceTimersByTimeAsync(0);
        expect(media.state.get().holdNotice).toBe(false);
        signalReconnecting(room);
        press(media);
        expect(media.state.get()).toMatchObject({ signalHeld: true, holdNotice: true });
      } finally {
        media.dispose();
      }
    },
  );

  it('сигнал вернулся — подсказки нет, и её таймер снят: не появляется и потом', async () => {
    const { media, room, polls } = pathFixture();
    try {
      await polls(5, { keepalives: 1 });
      signalReconnecting(room);
      await vi.advanceTimersByTimeAsync(HOLD_NOTICE_AFTER_MS);
      expect(media.state.get().holdNotice).toBe(true);
      reconnected(room);
      expect(media.state.get()).toMatchObject({ signalHeld: false, holdNotice: false });
      // Короткое удержание следом: таймер прежнего эпизода не зажигает подсказку раньше срока.
      signalReconnecting(room);
      await vi.advanceTimersByTimeAsync(1_000);
      reconnected(room);
      await vi.advanceTimersByTimeAsync(HOLD_NOTICE_AFTER_MS * 2);
      expect(media.state.get()).toMatchObject({ status: 'connected', signalHeld: false, holdNotice: false });
    } finally {
      media.dispose();
    }
  });

  it('удержание кончилось опросом (комната подключена без события) — подсказки нет', async () => {
    const { media, room, polls } = pathFixture();
    try {
      await polls(5, { keepalives: 1 });
      signalReconnecting(room);
      media.toggle('camera');
      expect(media.state.get().holdNotice).toBe(true);
      (room as unknown as { state: string }).state = 'connected';
      await polls(1, { keepalives: 1 });
      expect(media.state.get()).toMatchObject({ signalHeld: false, holdNotice: false });
    } finally {
      media.dispose();
    }
  });

  it('удержание кончилось потерей — подсказки нет, жёлтую плашку ведёт статус', async () => {
    const { media, room, polls } = pathFixture();
    try {
      await polls(5, { keepalives: 1 });
      signalReconnecting(room);
      await vi.advanceTimersByTimeAsync(1_000);
      (room as unknown as { state: string }).state = 'reconnecting';
      room.emit(RoomEvent.Reconnecting);
      expect(media.state.get()).toMatchObject({ status: 'recovering', signalHeld: false, holdNotice: false });
      await vi.advanceTimersByTimeAsync(HOLD_NOTICE_AFTER_MS);
      expect(media.state.get().holdNotice).toBe(false);
    } finally {
      media.dispose();
    }
  });

  /** Таймер строки удержания снят — смотрим прямо на него: после потери `showHoldNotice` и так молчал бы. */
  const noticeTimer = (media: MediaSession) =>
    (media as unknown as { holdNoticeTimer?: unknown }).holdNoticeTimer;

  it('срок удержания вышел (SIGNAL_HOLD_MAX_MS) — подсказки нет, её таймер снят', async () => {
    const { media, room, polls } = pathFixture();
    try {
      await polls(5, { keepalives: 1 });
      signalReconnecting(room);
      await polls(SIGNAL_HOLD_MAX_MS / 2_000 - 1, { keepalives: 1 });
      expect(media.state.get()).toMatchObject({ status: 'connected', holdNotice: true });
      await polls(1, { keepalives: 1 });
      expect(media.state.get()).toMatchObject({ status: 'recovering', signalHeld: false, holdNotice: false });
      expect(noticeTimer(media)).toBeUndefined();
    } finally {
      media.dispose();
    }
  });

  it('SDK сдался (Disconnected) посреди удержания — подсказки нет, её таймер снят', async () => {
    const { media, room, polls } = pathFixture();
    try {
      await polls(5, { keepalives: 1 });
      signalReconnecting(room);
      await vi.advanceTimersByTimeAsync(1_000);
      expect(noticeTimer(media)).toBeDefined();
      (room as unknown as { state: string }).state = 'disconnected';
      room.emit(RoomEvent.Disconnected);
      expect(media.state.get()).toMatchObject({ status: 'recovering', signalHeld: false, holdNotice: false });
      expect(noticeTimer(media)).toBeUndefined();
    } finally {
      media.dispose();
    }
  });

  it('встреча переехала на другой узел (relocate) посреди удержания — подсказки нет, её таймер снят', async () => {
    const { media, room, polls } = pathFixture();
    try {
      await polls(5, { keepalives: 1 });
      signalReconnecting(room);
      media.toggle('camera');
      expect(media.state.get().holdNotice).toBe(true);
      await media.relocate();
      expect(media.state.get()).toMatchObject({ signalHeld: false, holdNotice: false });
      expect(noticeTimer(media)).toBeUndefined();
    } finally {
      media.dispose();
    }
  });

  it('конец встречи посреди удержания — подсказки нет, таймеров не осталось', async () => {
    const { media, room, polls } = pathFixture();
    await polls(5, { keepalives: 1 });
    signalReconnecting(room);
    media.toggle('microphone');
    expect(media.state.get().holdNotice).toBe(true);
    media.dispose();
    expect(media.state.get()).toMatchObject({ status: 'ended', signalHeld: false, holdNotice: false });
    expect(vi.getTimerCount()).toBe(0);
  });
});

/** Сессия с этим User-Agent: платформа читается при создании сессии (`currentPlatform`). */
function withUserAgent(userAgent: string, run: () => Promise<void>) {
  const original = Object.getOwnPropertyDescriptor(Navigator.prototype, 'userAgent');
  Object.defineProperty(navigator, 'userAgent', { value: userAgent, configurable: true });
  return run().finally(() => {
    delete (navigator as { userAgent?: string }).userAgent;
    if (original) Object.defineProperty(Navigator.prototype, 'userAgent', original);
  });
}

/** Телефон в кармане (E12): уход с экрана ничего не рвёт, возвращение из заморозки — сразу resume. */
describe('разговор в фоне', () => {
  const setHidden = (hidden: boolean) => {
    Object.defineProperty(document, 'hidden', { value: hidden, configurable: true });
    document.dispatchEvent(new Event('visibilitychange'));
  };
  afterEach(() => {
    delete (document as { hidden?: boolean }).hidden;
  });

  it('свернули и развернули — resume не нужен: JS работал, обрыв SDK заметил бы сам', () => {
    const { media, room } = fixture();
    const resume = (room as unknown as { simulateScenario: ReturnType<typeof vi.fn> }).simulateScenario;
    try {
      setHidden(true);
      setHidden(false);
      expect(resume).not.toHaveBeenCalled();
    } finally {
      media.dispose();
    }
  });

  it('вернулись из заморозки — сразу resume, не дожидаясь таймаута пинга', () => {
    const { media, room } = fixture();
    const resume = (room as unknown as { simulateScenario: ReturnType<typeof vi.fn> }).simulateScenario;
    try {
      setHidden(true);
      document.dispatchEvent(new Event('freeze'));
      setHidden(false);
      expect(resume).toHaveBeenCalledWith('signal-reconnect');
    } finally {
      media.dispose();
    }
  });

  it('пока страница скрыта, окно восстановления стоит', () => {
    vi.useFakeTimers();
    const { media, room } = fixture();
    try {
      room.emit(RoomEvent.Reconnecting);
      setHidden(true);
      vi.advanceTimersByTime(60_000);
      expect(media.state.get().status).toBe('recovering');
      expect(media.recovery.holding).toBe(true);
      setHidden(false);
      expect(media.recovery.holding).toBe(false);
    } finally {
      media.dispose();
    }
  });

  it('телефон: вошедший с выключенным микрофоном захватывает его заглушённым — до публикации', () =>
    withUserAgent('Mozilla/5.0 (Linux; Android 15; Pixel 8) Chrome/141.0 Mobile Safari/537.36', async () => {
      const order: string[] = [];
      const track = {
        mute: vi.fn(async () => {
          order.push('mute');
        }),
        stop: vi.fn(),
      };
      vi.mocked(createLocalAudioTrack).mockResolvedValueOnce(track as never);
      const { media } = fixture();
      const publish = (media.room.localParticipant as unknown as { publishTrack: ReturnType<typeof vi.fn> })
        .publishTrack;
      publish.mockImplementationOnce(async () => {
        order.push('publish');
        return {};
      });
      try {
        expect(media.platform.mobile).toBe(true);
        await media.holdMicrophone();
        expect(order).toEqual(['mute', 'publish']);
        expect(publish).toHaveBeenCalledWith(
          track,
          expect.objectContaining({ source: Track.Source.Microphone }),
        );
      } finally {
        media.dispose();
      }
    }));

  it('ПК: выключенный микрофон не захватывается, как и раньше', async () => {
    vi.mocked(createLocalAudioTrack).mockClear();
    const { media } = fixture();
    try {
      expect(media.platform.mobile).toBe(false);
      await media.holdMicrophone();
      expect(createLocalAudioTrack).not.toHaveBeenCalled();
    } finally {
      media.dispose();
    }
  });

  it('телефон без доступа к микрофону: встреча идёт, ошибки на сцене нет', () =>
    withUserAgent('Mozilla/5.0 (iPhone; CPU iPhone OS 18_4 like Mac OS X) Safari/604.1', async () => {
      vi.mocked(createLocalAudioTrack).mockRejectedValueOnce(new DOMException('denied', 'NotAllowedError'));
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const { media } = fixture();
      try {
        await media.holdMicrophone();
        expect(media.state.get().error).toBeNull();
        expect(media.captured.get()).toBe(false);
      } finally {
        warn.mockRestore();
        media.dispose();
      }
    }));
});

/** Конец чужого показа (R81): событие после паузы, а переопубликация — не конец. */
describe('конец чужого показа у зрителя', () => {
  function peerWithScreen() {
    const { media, room, api } = fixture();
    const screen = {
      trackSid: 'scr',
      source: Track.Source.ScreenShare,
      track: {},
      isDesired: true,
      setSubscribed: vi.fn(),
    };
    const publications = new Map<string, unknown>([['scr', screen]]);
    const peer = { identity: 'peer', trackPublications: publications, videoTrackPublications: publications };
    room.remoteParticipants.set('peer', peer);
    media.watchScreen('peer');
    return { media, room, api, peer, screen, publications };
  }
  afterEach(() => vi.useRealTimers());

  it('снятая дорожка без замены за 400 мс — показ кончился, событие со счётчиком', () => {
    vi.useFakeTimers();
    const f = peerWithScreen();
    try {
      f.publications.delete('scr');
      f.room.emit(RoomEvent.TrackUnpublished, f.screen, f.peer);
      expect(f.media.screenGone.get()).toBeNull();
      vi.advanceTimersByTime(SCREEN_GONE_GRACE_MS + 1);
      expect(f.media.screenGone.get()).toEqual({ identity: 'peer', seq: 1 });
      // Второй конец показа того же человека — новый номер, а не то же значение.
      f.room.emit(RoomEvent.TrackUnpublished, f.screen, f.peer);
      vi.advanceTimersByTime(SCREEN_GONE_GRACE_MS + 1);
      expect(f.media.screenGone.get()).toEqual({ identity: 'peer', seq: 2 });
    } finally {
      f.media.dispose();
    }
  });

  it('переопубликация (смена качества, кодека, переподключение) зрителя не выкидывает', () => {
    vi.useFakeTimers();
    const f = peerWithScreen();
    try {
      f.publications.delete('scr');
      f.room.emit(RoomEvent.TrackUnpublished, f.screen, f.peer);
      vi.advanceTimersByTime(SCREEN_GONE_GRACE_MS / 2);
      const again = {
        trackSid: 'scr2',
        source: Track.Source.ScreenShare,
        track: {},
        isDesired: true,
        setSubscribed: vi.fn(),
      };
      f.publications.set('scr2', again);
      f.room.emit(RoomEvent.TrackPublished, again, f.peer);
      vi.advanceTimersByTime(SCREEN_GONE_GRACE_MS * 2);
      expect(f.media.screenGone.get()).toBeNull();
    } finally {
      f.media.dispose();
    }
  });

  it('чужой показ, который мы не смотрим, события не рождает', () => {
    vi.useFakeTimers();
    const f = peerWithScreen();
    try {
      f.media.watchScreen(null);
      f.publications.delete('scr');
      f.room.emit(RoomEvent.TrackUnpublished, f.screen, f.peer);
      vi.advanceTimersByTime(SCREEN_GONE_GRACE_MS * 2);
      expect(f.media.screenGone.get()).toBeNull();
    } finally {
      f.media.dispose();
    }
  });
});

/** Сброс пары экрана по его звуку не трогает камеру и микрофон стримящего. */
describe('переподписка пары дорожек', () => {
  it('звук показа — та же пара, что и его картинка', async () => {
    const { media, room } = fixture();
    const make = (sid: string, source: Track.Source) => {
      const listeners = new Map<string, () => void>();
      return {
        trackSid: sid,
        source,
        isSubscribed: true,
        isDesired: true,
        isEnabled: true,
        isMuted: false,
        setSubscribed: vi.fn((on: boolean) => {
          if (!on) listeners.get('unsubscribed')?.();
        }),
        once: (event: string, fn: () => void) => listeners.set(event, fn),
        off: vi.fn(),
      };
    };
    const screen = make('scr', Track.Source.ScreenShare);
    const screenAudio = make('scra', Track.Source.ScreenShareAudio);
    const camera = make('cam', Track.Source.Camera);
    const mic = make('mic', Track.Source.Microphone);
    room.remoteParticipants.set('peer', {
      identity: 'peer',
      trackPublications: new Map([
        ['scr', screen],
        ['scra', screenAudio],
        ['cam', camera],
        ['mic', mic],
      ]),
    });
    media.watchScreen('peer');
    try {
      await (
        media as unknown as { resetLivePair(i: string, s: Track.Source, a: boolean): Promise<void> }
      ).resetLivePair('peer', Track.Source.ScreenShareAudio, false);
      expect(screen.setSubscribed).toHaveBeenCalledWith(false);
      expect(screenAudio.setSubscribed).toHaveBeenCalledWith(false);
      expect(camera.setSubscribed).not.toHaveBeenCalledWith(false);
      expect(mic.setSubscribed).not.toHaveBeenCalledWith(false);
    } finally {
      media.dispose();
    }
  });
});

/** Игла музыки вычитает наш же запас буфера (R03); без музыки — ноль. */
describe('запас музыки для иглы', () => {
  it('отдаёт запрошенный запас дорожки бота и ноль без неё', () => {
    const { media, room } = fixture();
    try {
      expect(media.musicPlayoutMs()).toBe(0);
      const publication = {
        trackSid: 'music',
        source: Track.Source.Microphone,
        isSubscribed: true,
        track: {},
      };
      room.remoteParticipants.set('bot', {
        identity: 'bot',
        trackPublications: new Map([['music', publication]]),
        audioTrackPublications: new Map([['music', publication]]),
      });
      media.setServiceParticipants(['bot']);
      const playout = (media as unknown as { playout: { prime(t: unknown): number } }).playout;
      playout.prime({ id: 'music', kind: 'media', stats: async () => undefined });
      expect(media.musicPlayoutMs()).toBe(600);
    } finally {
      media.dispose();
    }
  });
});

/*
  Музыка с устройства (`music-player.ts`) встречается с живым звонком здесь. Главные риски — двойной звук
  (файл и живая дорожка бота разом) и музыка после выхода (Review Focus 1 и 4 плана музыки). Проверено по
  livekit-client 2.22.4: `setSubscribed(false)` только шлёт сигнал, звук идёт до ответа SFU, — поэтому
  сначала усиление в ноль, а отписка — потом.
*/
describe('музыка локально', () => {
  const CLOCK = {
    trackId: 'a',
    position: 0,
    anchor: 1_000_000,
    paused: false,
    url: '/api/v1/services/rooms/room/music/tracks/a/audio?grant=g',
    next: null,
  };
  const MUSIC: MusicState = {
    roomId: 'room',
    enabled: true,
    paused: false,
    position: 0,
    revision: 3,
    status: 'playing',
    error: null,
    participantId: 'bot',
    repeat: false,
    queue: [],
    clock: CLOCK,
  };

  afterEach(() => {
    localStorage.removeItem(MUSIC_MODE_KEY);
    musicDefault.value = undefined;
  });

  /** Дорожка звука, как у LiveKit с `webAudioMix`: узел усиления, `setVolume`, подключённый элемент. */
  function audioTrack(name: string, log: string[]) {
    let value = 1;
    const gain = {
      get value() {
        return value;
      },
      set value(next: number) {
        value = next;
        log.push(`${name}:gain=${next}`);
      },
      cancelScheduledValues: vi.fn(),
      setTargetAtTime: vi.fn(),
    };
    return { kind: Track.Kind.Audio, gainNode: { gain }, setVolume: vi.fn(), attachedElements: [{}] };
  }

  function speaker(room: { remoteParticipants: Map<string, unknown> }, name: string, log: string[]) {
    const publication = {
      trackSid: `${name}-mic`,
      source: Track.Source.Microphone,
      kind: Track.Kind.Audio,
      isSubscribed: true,
      isDesired: true,
      isMuted: false,
      track: audioTrack(name, log) as ReturnType<typeof audioTrack> | undefined,
      setSubscribed: vi.fn(function (this: { isDesired: boolean }, wanted: boolean) {
        this.isDesired = wanted;
        log.push(`${name}:setSubscribed(${wanted})`);
      }),
    };
    const participant = {
      identity: name,
      name,
      isLocal: false,
      trackPublications: new Map([[publication.trackSid, publication]]),
      audioTrackPublications: new Map([[publication.trackSid, publication]]),
    };
    room.remoteParticipants.set(name, participant);
    return { publication, participant };
  }

  /** Встреча, где говорит Аня и играет бот музыки. */
  function musicRoom() {
    vi.useFakeTimers();
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(JSON.stringify({ now: Date.now() }), { status: 200 })),
    );
    const f = fixture();
    const log: string[] = [];
    const bot = speaker(f.room, 'bot', log);
    const ann = speaker(f.room, 'ann', log);
    const gainOf = (who: { publication: { track?: ReturnType<typeof audioTrack> } }) =>
      who.publication.track!.gainNode.gain.value;
    const tile = (id: string) => f.media.tracks.get().find((t) => t.participantId === id);
    const shouldSubscribe = (identity: string, source: Track.Source) =>
      (f.media as unknown as { shouldSubscribe(i: string, s: Track.Source): boolean }).shouldSubscribe(
        identity,
        source,
      );
    /** Что плеер говорит сессии — как настоящий `MusicPlayer` (`deps.onMode`). */
    const onMode = (mode: 'local' | 'live', reason?: string) =>
      (f.media.music as unknown as { deps: MusicPlayerDeps }).deps.onMode(
        mode,
        reason as Parameters<MusicPlayerDeps['onMode']>[1],
      );
    return { ...f, log, bot, ann, gainOf, tile, shouldSubscribe, onMode };
  }

  it('бот не звучит, пока музыка локальная: усиление в ноль сразу, плитки нет, отписка — потом', async () => {
    const { media, log, bot, ann, gainOf, tile } = musicRoom();
    try {
      media.setLocalMusic('bot');
      expect(gainOf(bot)).toBe(0);
      await Promise.resolve();
      expect(tile('bot')).toBeUndefined();
      expect(tile('ann')).toBeDefined();
      // Откат в первые секунды (отказ автозапуска) вернёт звук без переподписки: дорожка ещё принимается.
      expect(bot.publication.setSubscribed).not.toHaveBeenCalled();
      vi.advanceTimersByTime(MUSIC_UNSUBSCRIBE_MS - 1);
      expect(bot.publication.setSubscribed).not.toHaveBeenCalled();
      vi.advanceTimersByTime(1);
      expect(log.filter((entry) => entry.startsWith('bot:'))).toEqual([
        'bot:gain=0',
        'bot:setSubscribed(false)',
      ]);
      expect(ann.publication.setSubscribed).not.toHaveBeenCalled();
      expect(gainOf(ann)).toBe(1);
      expect(log.filter((entry) => entry.startsWith('ann:'))).toEqual([]);
    } finally {
      media.dispose();
    }
  });

  it('подписка, пришедшая заново, не возвращает звук', async () => {
    const { media, room, log, bot, gainOf, tile } = musicRoom();
    try {
      media.setLocalMusic('bot');
      vi.advanceTimersByTime(MUSIC_UNSUBSCRIBE_MS);
      expect(bot.publication.setSubscribed).toHaveBeenCalledTimes(1);
      // SDK подписался снова (полное переподключение): новая дорожка, узел усиления на единице.
      const fresh = audioTrack('bot', log);
      bot.publication.track = fresh;
      bot.publication.isDesired = true;
      room.emit(RoomEvent.TrackSubscribed, fresh, bot.publication, bot.participant);
      expect(gainOf(bot)).toBe(0);
      expect(bot.publication.setSubscribed).toHaveBeenCalledTimes(2);
      expect(bot.publication.setSubscribed).toHaveBeenLastCalledWith(false);
      await Promise.resolve();
      expect(tile('bot')).toBeUndefined();
      // Возврат связи (`Reconnected`) переприменяет то же самое.
      fresh.gainNode.gain.value = 1;
      bot.publication.isDesired = true;
      room.emit(RoomEvent.Reconnected);
      expect(gainOf(bot)).toBe(0);
      expect(bot.publication.isDesired).toBe(false);
    } finally {
      media.dispose();
    }
  });

  it('откат возвращает дорожку: сначала звук, потом подписка', async () => {
    const { media, log, bot, gainOf, tile } = musicRoom();
    try {
      media.setVolume('bot', 0.5);
      media.setLocalMusic('bot');
      vi.advanceTimersByTime(MUSIC_UNSUBSCRIBE_MS);
      log.length = 0;
      media.setLocalMusic(null);
      expect(log).toEqual(['bot:gain=0.5', 'bot:setSubscribed(true)']);
      expect(bot.publication.isDesired).toBe(true);
      await Promise.resolve();
      expect(tile('bot')).toBeDefined();
      expect(gainOf(bot)).toBe(0.5);
      // Повторный откат (плеер присылает `live` с причиной не раз) ничего не трогает.
      media.setLocalMusic(null);
      expect(bot.publication.setSubscribed).toHaveBeenCalledTimes(2);
    } finally {
      media.dispose();
    }
  });

  it('откат в первые секунды возвращает звук без переподписки', async () => {
    const { media, bot, gainOf, tile } = musicRoom();
    try {
      media.setLocalMusic('bot');
      vi.advanceTimersByTime(MUSIC_UNSUBSCRIBE_MS / 2);
      media.setLocalMusic(null);
      expect(gainOf(bot)).toBe(1);
      await Promise.resolve();
      expect(tile('bot')).toBeDefined();
      vi.advanceTimersByTime(MUSIC_UNSUBSCRIBE_MS * 5);
      expect(bot.publication.setSubscribed).not.toHaveBeenCalled();
    } finally {
      media.dispose();
    }
  });

  it('служебная переподписка не трогает бота', () => {
    const { media, shouldSubscribe } = musicRoom();
    try {
      media.setLocalMusic('bot');
      vi.advanceTimersByTime(MUSIC_UNSUBSCRIBE_MS);
      expect(shouldSubscribe('bot', Track.Source.Microphone)).toBe(false);
      expect(shouldSubscribe('ann', Track.Source.Microphone)).toBe(true);
      expect(shouldSubscribe('bot', Track.Source.ScreenShareAudio)).toBe(false);
      media.watchScreen('bot');
      expect(shouldSubscribe('bot', Track.Source.ScreenShareAudio)).toBe(true);
      expect(shouldSubscribe('bot', Track.Source.Microphone)).toBe(false);
    } finally {
      media.dispose();
    }
  });

  it('сведение в стерео, пересобравшее цепочку бота, не возвращает ему громкость', () => {
    const contexts: { close: ReturnType<typeof vi.fn> }[] = [];
    vi.stubGlobal('AudioContext', fakeAudioContext(contexts));
    const { media, room, bot, gainOf } = musicRoom();
    try {
      const track = Object.assign(
        Object.create(RemoteAudioTrack.prototype) as object,
        bot.publication.track,
        {
          setWebAudioPlugins: vi.fn(),
        },
      ) as ReturnType<typeof audioTrack> & { setWebAudioPlugins: ReturnType<typeof vi.fn> };
      bot.publication.track = track;
      // Пока ядро не сказало, кто служебный, бот — речь: сведение в моно, громкость выставлена заново.
      room.emit(RoomEvent.TrackSubscribed, track, bot.publication, bot.participant);
      expect(track.setWebAudioPlugins).toHaveBeenCalledTimes(1);
      expect(gainOf(bot)).toBe(1);
      media.setLocalMusic('bot');
      // Ядро только сейчас сказало, что бот — служебный: речь становится музыкой, цепочка пересобрана.
      media.setServiceParticipants(['bot']);
      expect(track.setWebAudioPlugins).toHaveBeenCalledTimes(2);
      expect(gainOf(bot)).toBe(0);
    } finally {
      media.dispose();
    }
  });

  it('плеер ведёт заглушение: local — бот молчит, live — бот звучит; повторный live ничего не трогает', async () => {
    localStorage.setItem(MUSIC_MODE_KEY, 'local');
    const { media, bot, gainOf, tile, onMode } = musicRoom();
    try {
      media.applyMusic(MUSIC, true);
      expect(media.musicMode.get()).toBe('live');
      onMode('local');
      expect(gainOf(bot)).toBe(0);
      expect(media.musicMode.get()).toBe('local');
      await Promise.resolve();
      expect(tile('bot')).toBeUndefined();
      onMode('live', 'blocked');
      expect(gainOf(bot)).toBe(1);
      expect(media.musicMode.get()).toBe('live');
      onMode('live', 'blocked');
      onMode('live');
      vi.advanceTimersByTime(MUSIC_UNSUBSCRIBE_MS * 2);
      expect(bot.publication.setSubscribed).not.toHaveBeenCalled();
      await Promise.resolve();
      expect(tile('bot')).toBeDefined();
    } finally {
      media.dispose();
    }
  });

  it('пока плеер рискует откатиться, дорожка бота принимается про запас — заглушённой', async () => {
    localStorage.setItem(MUSIC_MODE_KEY, 'local');
    const { media, log, bot, gainOf, tile, onMode } = musicRoom();
    try {
      media.applyMusic(MUSIC, true);
      onMode('local');
      vi.advanceTimersByTime(MUSIC_UNSUBSCRIBE_MS);
      expect(bot.publication.isDesired).toBe(false);
      // Следующий трек без файла: плеер вернёт бота, как только хвост доиграет, — подписка нужна заранее.
      log.length = 0;
      media.applyMusic({ ...MUSIC, revision: 4, clock: { ...CLOCK, trackId: 'b', url: null } }, true);
      expect(log).toEqual(['bot:setSubscribed(true)']);
      expect(gainOf(bot)).toBe(0);
      await Promise.resolve();
      expect(tile('bot')).toBeUndefined();
      // Файл есть снова — через тот же срок дорожка отпускается.
      media.applyMusic({ ...MUSIC, revision: 5 }, true);
      vi.advanceTimersByTime(MUSIC_UNSUBSCRIBE_MS);
      expect(bot.publication.isDesired).toBe(false);
      // «Подгружается» — тоже повод держать дорожку под рукой.
      media.music.state.set({ ...media.music.state.get(), buffering: true });
      expect(bot.publication.isDesired).toBe(true);
      expect(gainOf(bot)).toBe(0);
      media.music.state.set({ ...media.music.state.get(), buffering: false });
      vi.advanceTimersByTime(MUSIC_UNSUBSCRIBE_MS);
      expect(bot.publication.isDesired).toBe(false);
    } finally {
      media.dispose();
    }
  });

  it('лента не отвечает — дорожка бота принимается про запас: откат плеера на бота — без провала', async () => {
    localStorage.setItem(MUSIC_MODE_KEY, 'local');
    const { media, log, bot, gainOf, tile, onMode } = musicRoom();
    try {
      media.applyMusic(MUSIC, true);
      onMode('local');
      vi.advanceTimersByTime(MUSIC_UNSUBSCRIBE_MS);
      expect(bot.publication.isDesired).toBe(false);
      // Первая неудача ленты: через `FEED_LOST_MS` плеер уйдёт на бота — подписка нужна заранее, заглушённой.
      log.length = 0;
      media.applyMusic(MUSIC, false);
      expect(log).toEqual(['bot:setSubscribed(true)']);
      expect(gainOf(bot)).toBe(0);
      await Promise.resolve();
      expect(tile('bot')).toBeUndefined();
      // Лента ожила — через тот же срок дорожка отпускается.
      media.applyMusic(MUSIC, true);
      vi.advanceTimersByTime(MUSIC_UNSUBSCRIBE_MS);
      expect(bot.publication.isDesired).toBe(false);
    } finally {
      media.dispose();
    }
  });

  it('бот вошёл заново под новым номером — глушится новый, прежний отпущен', async () => {
    localStorage.setItem(MUSIC_MODE_KEY, 'local');
    const { media, room, log, gainOf, tile, onMode } = musicRoom();
    try {
      media.applyMusic(MUSIC, true);
      onMode('local');
      const again = speaker(room, 'bot2', log);
      media.applyMusic({ ...MUSIC, revision: 4, participantId: 'bot2' }, true);
      expect(gainOf(again)).toBe(0);
      await Promise.resolve();
      expect(tile('bot2')).toBeUndefined();
      expect(tile('bot')).toBeDefined();
    } finally {
      media.dispose();
    }
  });

  it('бот музыки под новым номером глушится по составу встречи, не дожидаясь ленты', async () => {
    localStorage.setItem(MUSIC_MODE_KEY, 'local');
    const { media, room, log, gainOf, tile, onMode } = musicRoom();
    try {
      media.applyMusic(MUSIC, true);
      onMode('local');
      // Ядро уже знает новый номер бота, лента — ещё нет; служебный участник кинозала — не музыка.
      media.setServiceParticipants(['bot', 'bot2', 'cine'], ['bot', 'bot2']);
      const again = speaker(room, 'bot2', log);
      const cinema = speaker(room, 'cine', log);
      room.emit(RoomEvent.TrackSubscribed, again.publication.track, again.publication, again.participant);
      room.emit(RoomEvent.TrackSubscribed, cinema.publication.track, cinema.publication, cinema.participant);
      expect(gainOf(again)).toBe(0);
      expect(gainOf(cinema)).toBe(1);
      await Promise.resolve();
      expect(tile('bot2')).toBeUndefined();
      expect(tile('cine')).toBeDefined();
      // Плеер откатился — звучит бот: плитка вернулась, громкость ей поставит `AudioLayer`.
      onMode('live', 'stalled');
      await Promise.resolve();
      expect(tile('bot2')).toBeDefined();
    } finally {
      media.dispose();
    }
  });

  it('ядро назвало ботом музыки уже звучащего участника — при музыке с устройства он смолкает сразу', async () => {
    localStorage.setItem(MUSIC_MODE_KEY, 'local');
    const { media, room, log, gainOf, tile, onMode } = musicRoom();
    try {
      media.applyMusic(MUSIC, true);
      onMode('local');
      const again = speaker(room, 'bot2', log);
      room.emit(RoomEvent.TrackSubscribed, again.publication.track, again.publication, again.participant);
      await Promise.resolve();
      expect(tile('bot2')).toBeDefined();
      media.setServiceParticipants(['bot', 'bot2'], ['bot', 'bot2']);
      expect(gainOf(again)).toBe(0);
      expect(tile('bot2')).toBeUndefined();
    } finally {
      media.dispose();
    }
  });

  it('бот музыки, которого лента не назвала, молчит при музыке с устройства и звучит после отката', async () => {
    localStorage.setItem(MUSIC_MODE_KEY, 'local');
    const { media, room, log, gainOf, tile, onMode } = musicRoom();
    try {
      // Лента ещё не знает номера бота; ядро знает.
      media.applyMusic({ ...MUSIC, participantId: null }, true);
      media.setServiceParticipants(['bot2'], ['bot2']);
      const again = speaker(room, 'bot2', log);
      room.emit(RoomEvent.TrackSubscribed, again.publication.track, again.publication, again.participant);
      await Promise.resolve();
      expect(tile('bot2')).toBeDefined();
      onMode('local');
      expect(gainOf(again)).toBe(0);
      expect(tile('bot2')).toBeUndefined();
      // Связь вернулась, SDK завёл узел заново — бот всё равно молчит.
      again.publication.track!.gainNode.gain.value = 1;
      room.emit(RoomEvent.Reconnected);
      expect(gainOf(again)).toBe(0);
      onMode('live', 'stalled');
      expect(tile('bot2')).toBeDefined();
    } finally {
      media.dispose();
    }
  });

  it('сведение, пересобравшее цепочку бота музыки по составу встречи, не возвращает ему громкость', () => {
    const contexts: { close: ReturnType<typeof vi.fn> }[] = [];
    vi.stubGlobal('AudioContext', fakeAudioContext(contexts));
    localStorage.setItem(MUSIC_MODE_KEY, 'local');
    const { media, room, log, gainOf, onMode } = musicRoom();
    try {
      media.applyMusic(MUSIC, true);
      onMode('local');
      const again = speaker(room, 'bot2', log);
      const track = Object.assign(
        Object.create(RemoteAudioTrack.prototype) as object,
        again.publication.track,
        { setWebAudioPlugins: vi.fn() },
      ) as ReturnType<typeof audioTrack> & { setWebAudioPlugins: ReturnType<typeof vi.fn> };
      again.publication.track = track;
      room.emit(RoomEvent.TrackSubscribed, track, again.publication, again.participant);
      expect(gainOf(again)).toBe(1);
      // Ядро назвало его ботом музыки: речь становится музыкой, цепочка пересобрана — громкость остаётся нулём.
      media.setServiceParticipants(['bot', 'bot2'], ['bot', 'bot2']);
      expect(track.setWebAudioPlugins).toHaveBeenCalledTimes(2);
      expect(gainOf(again)).toBe(0);
    } finally {
      media.dispose();
    }
  });

  it('громкость музыки идёт плееру: ползунок бота, общая громкость, «не слышу никого»', () => {
    const { media } = musicRoom();
    try {
      const setGain = vi.spyOn(media.music, 'setGain');
      media.preferences.set({ ...media.preferences.get(), outputVolume: 80 });
      expect(setGain).toHaveBeenLastCalledWith(0.8);
      media.applyMusic(MUSIC, true);
      media.setVolume('bot', 0.5);
      expect(setGain).toHaveBeenLastCalledWith(0.4);
      media.deafened.set(true);
      expect(setGain).toHaveBeenLastCalledWith(0);
      media.deafened.set(false);
      expect(setGain).toHaveBeenLastCalledWith(0.4);
      // Чужой ползунок и повторный ответ ленты музыку не трогают.
      setGain.mockClear();
      media.setVolume('ann', 0.1);
      media.applyMusic({ ...MUSIC, revision: 4 }, true);
      expect(setGain).not.toHaveBeenCalled();
    } finally {
      media.dispose();
    }
  });

  it('часы идут плееру, только если можно; первые часы запускают сверку со службой', () => {
    localStorage.setItem(MUSIC_MODE_KEY, 'local');
    const { media } = musicRoom();
    try {
      const apply = vi.spyOn(media.music, 'apply');
      const setFeedAlive = vi.spyOn(media.music, 'setFeedAlive');
      media.applyMusic({ ...MUSIC, clock: null }, true);
      expect(apply).toHaveBeenLastCalledWith(null, true);
      // Часов в состоянии нет — и сверки нет.
      expect(fetch).not.toHaveBeenCalled();
      media.applyMusic(MUSIC, false);
      expect(apply).toHaveBeenLastCalledWith(CLOCK, true);
      expect(setFeedAlive).toHaveBeenLastCalledWith(false);
      expect(fetch).toHaveBeenCalledWith('/api/v1/services/time', expect.anything());
      media.applyMusic({ ...MUSIC, enabled: false, clock: null }, true);
      expect(apply).toHaveBeenLastCalledWith(null);
      media.applyMusic(undefined, false);
      expect(apply).toHaveBeenLastCalledWith(null);
    } finally {
      media.dispose();
    }
  });

  /*
    Правило платформ на настоящих User-Agent проверяет `platform.test.ts`. Здесь — что сессия спрашивает разрешение
    со своей платформы и слушается его в обе стороны, при обоих значениях `LOCAL_MUSIC_BY_DEFAULT` (его подставляет
    мок `./platform` в шапке файла; `undefined` — настоящее значение). Платформа jsdom — ПК.

    Сверка часов со службой — у всех, у кого в состоянии есть часы: по ним идёт игла трека и у живой дорожки
    (`needlePosition`), иначе с долгим опросом она поправлялась бы раз в 20 с. Это семь маленьких запросов
    `/services/time` раз в пять минут на слушателя.
  */
  const SAFARI_MAC =
    'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.4 Safari/605.1.15';
  const ANDROID_PHONE =
    'Mozilla/5.0 (Linux; Android 15; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Mobile Safari/537.36';
  it.each([
    ['как выкачено (включено), ПК без рычага', undefined, null, null, true],
    ['включено, ПК без рычага', true, null, null, true],
    ['включено, Safari на Mac без рычага', true, SAFARI_MAC, null, false],
    ['включено, телефон без рычага', true, ANDROID_PHONE, null, false],
    ['включено, ПК с рычагом «live»', true, null, 'live', false],
    ['включено, Safari на Mac с рычагом «local»', true, SAFARI_MAC, 'local', true],
    ['выключено, ПК без рычага', false, null, null, false],
    ['выключено, ПК с рычагом «local»', false, null, 'local', true],
  ] as const)(
    'часы плееру — только с разрешения музыки с устройства, сверка — у всех: %s',
    async (_name, byDefault, userAgent, lever, allowed) => {
      expect(LOCAL_MUSIC_BY_DEFAULT).toBe(true);
      musicDefault.value = byDefault;
      if (lever) localStorage.setItem(MUSIC_MODE_KEY, lever);
      const check = async () => {
        const { media } = musicRoom();
        try {
          const apply = vi.spyOn(media.music, 'apply');
          media.applyMusic(MUSIC, true);
          expect(fetch).toHaveBeenCalledWith('/api/v1/services/time', expect.anything());
          await vi.advanceTimersByTimeAsync(0);
          expect(media.musicClockNow()).not.toBeNull();
          if (allowed) expect(apply).toHaveBeenLastCalledWith(CLOCK, true);
          else {
            expect(apply).toHaveBeenLastCalledWith(null);
            expect(apply).not.toHaveBeenCalledWith(CLOCK, expect.anything());
            expect(media.musicMode.get()).toBe('live');
          }
        } finally {
          media.dispose();
        }
      };
      await (userAgent ? withUserAgent(userAgent, check) : check());
    },
  );

  /*
    Сверяются все люди встречи, а точность до долей секунды нужна только плееру с устройства: у слушателя без него
    часы держат одну иглу — отказ службы не повторяется через полминуты, возврат вкладки серию не будит.
  */
  it.each([
    ['без разрешения — часы только игле: отказ — следующая серия через пять минут', 'live', 7],
    ['с разрешения — часы плееру: отказ — повтор через полминуты', 'local', 14],
  ] as const)('сверка часов: %s', async (_name, lever, afterRetry) => {
    if (lever) localStorage.setItem(MUSIC_MODE_KEY, lever);
    const { media } = musicRoom();
    const fetch = vi.fn(
      async (_url: RequestInfo | URL, _init?: RequestInit) => new Response('{}', { status: 500 }),
    );
    vi.stubGlobal('fetch', fetch);
    const asked = () => fetch.mock.calls.filter(([url]) => String(url) === '/api/v1/services/time').length;
    try {
      media.applyMusic(MUSIC, true);
      await vi.advanceTimersByTimeAsync(0);
      expect(asked()).toBe(7);
      await vi.advanceTimersByTimeAsync(CLOCK_RETRY_MS);
      expect(asked()).toBe(afterRetry);
    } finally {
      media.dispose();
    }
  });

  /*
    Музыку выключили (или её у меня больше нет: бот ушёл) — сверять часы незачем: семь запросов раз в пять минут у
    каждого человека встречи шли бы до её конца. Часы снова в состоянии — сверка сразу.
  */
  it.each([
    ['без разрешения — часы игле', 'live'],
    ['с разрешения — часы плееру', 'local'],
  ] as const)(
    'музыку выключили — сверки часов останавливаются, часы снова в состоянии — сверка сразу: %s',
    async (_name, lever) => {
      if (lever) localStorage.setItem(MUSIC_MODE_KEY, lever);
      const { media } = musicRoom();
      const asked = () =>
        vi.mocked(fetch).mock.calls.filter(([url]) => String(url) === '/api/v1/services/time').length;
      try {
        media.applyMusic(MUSIC, true);
        await vi.advanceTimersByTimeAsync(0);
        expect(asked()).toBe(7);
        // Трека нет, музыка включена — сверки идут: часы вот-вот понадобятся.
        media.applyMusic({ ...MUSIC, clock: null }, true);
        await vi.advanceTimersByTimeAsync(CLOCK_REFRESH_MS);
        expect(asked()).toBe(14);
        media.applyMusic({ ...MUSIC, enabled: false, clock: null }, true);
        await vi.advanceTimersByTimeAsync(CLOCK_REFRESH_MS * 3);
        expect(asked()).toBe(14);
        media.applyMusic(MUSIC, true);
        await vi.advanceTimersByTimeAsync(0);
        expect(asked()).toBe(21);
        expect(media.musicClockNow()).not.toBeNull();
        media.applyMusic(undefined, true);
        await vi.advanceTimersByTimeAsync(CLOCK_REFRESH_MS * 3);
        expect(asked()).toBe(21);
      } finally {
        media.dispose();
      }
    },
  );

  it('служба без часов: ни сверки, ни времени — игла идёт прежним расчётом', async () => {
    const { media } = musicRoom();
    try {
      media.applyMusic({ ...MUSIC, clock: undefined }, true);
      media.applyMusic({ ...MUSIC, clock: null }, true);
      await vi.advanceTimersByTimeAsync(0);
      expect(fetch).not.toHaveBeenCalled();
      expect(media.musicClockNow()).toBeNull();
    } finally {
      media.dispose();
    }
  });

  it('после сна плеер просит встречу спросить ленту сейчас; встреча не подключила ленту — просить некого', () => {
    const { media } = musicRoom();
    try {
      const deps = (media.music as unknown as { deps: MusicPlayerDeps }).deps;
      expect(deps.refreshFeed!()).toBeNull();
      const fresh = Promise.resolve(true);
      const refresh = vi.fn(() => fresh);
      media.refreshMusicFeed = refresh;
      expect(deps.refreshFeed!()).toBe(fresh);
      expect(refresh).toHaveBeenCalledOnce();
    } finally {
      media.dispose();
    }
  });

  it('жест «Включить звук» снимает отказ автозапуска плеера — в самом обработчике', () => {
    const { media } = musicRoom();
    Object.assign(media.room, { startAudio: vi.fn(async () => {}) });
    try {
      const retry = vi.spyOn(media.music, 'retry');
      void media.unlockAudio();
      expect(retry).toHaveBeenCalledOnce();
    } finally {
      media.dispose();
    }
  });

  it('конец встречи гасит плеер до закрытия контекста встречи и бота не трогает', async () => {
    const contexts: { close: ReturnType<typeof vi.fn> }[] = [];
    vi.stubGlobal('AudioContext', fakeAudioContext(contexts));
    localStorage.setItem(MUSIC_MODE_KEY, 'local');
    const { media, bot, onMode } = musicRoom();
    const order: string[] = [];
    const dispose = vi.spyOn(media.music, 'dispose').mockImplementation(function (this: unknown) {
      order.push('music.dispose');
      dispose.mockRestore();
      media.music.dispose();
    });
    contexts[0]!.close.mockImplementation(async () => {
      order.push('context.close');
    });
    media.applyMusic(MUSIC, true);
    onMode('local');
    // Сверка часов прошла и назначила следующую.
    await vi.advanceTimersByTimeAsync(MUSIC_UNSUBSCRIBE_MS);
    expect(vi.mocked(fetch).mock.calls.length).toBeGreaterThanOrEqual(3);
    bot.publication.setSubscribed.mockClear();
    media.dispose();
    expect(order).toEqual(['music.dispose', 'context.close']);
    expect(media.music.state.get().mode).toBe('idle');
    expect(media.musicMode.get()).toBe('idle');
    // Уходящий из встречи на бота не подписывается заново.
    expect(bot.publication.setSubscribed).not.toHaveBeenCalled();
    // Сверка часов остановлена вместе со встречей: ни по сроку, ни по возврату вкладки.
    vi.mocked(fetch).mockClear();
    await vi.advanceTimersByTimeAsync(600_000);
    document.dispatchEvent(new Event('visibilitychange'));
    await vi.advanceTimersByTimeAsync(0);
    expect(fetch).not.toHaveBeenCalled();
    // После конца встречи ничего не оживляет плеер.
    media.applyMusic(MUSIC, true);
    expect(media.music.state.get().mode).toBe('idle');
  });

  /*
    Сводка качества раз в 10 с (`rx-quality.ts`): как слушатель слышал музыку за окно. Отчёт плеера — прирост за
    окно, а не сумма с начала встречи; спрашивается один раз на сводку.
  */
  describe('музыка в сводке качества', () => {
    const summaries = (sent: ReturnType<typeof vi.fn>) =>
      sent.mock.calls.map(([summary]) => summary as RxSummary);

    it('отчёт плеера с устройства — в сводке за окно; музыки нет — поля нет', async () => {
      const { media, polls } = pathFixture();
      const sent = vi.fn();
      media.onRxQuality = sent;
      try {
        const report = vi
          .spyOn(media.music, 'report')
          .mockReturnValueOnce({ mode: 'local', driftMs: 10, stalls: 1 })
          .mockReturnValue(null);
        await polls(6);
        expect(report).toHaveBeenCalledOnce();
        expect(summaries(sent)).toHaveLength(1);
        expect(summaries(sent)[0]!.music).toEqual({ mode: 'local', driftMs: 10, stalls: 1 });
        await polls(5);
        expect(report).toHaveBeenCalledTimes(2);
        expect(
          summaries(sent)
            .slice(1)
            .every((summary) => !('music' in summary)),
        ).toBe(true);
      } finally {
        media.dispose();
      }
    });

    it('с устройства нельзя, а музыка во встрече есть — в сводке способ «живая дорожка»; выключили — со следующего окна поля нет', async () => {
      const { media, polls } = pathFixture();
      const sent = vi.fn();
      media.onRxQuality = sent;
      try {
        media.applyMusic({ ...MUSIC, clock: null }, true);
        expect(media.musicMode.get()).toBe('live');
        await polls(6);
        expect(summaries(sent).at(-1)?.music).toEqual({ mode: 'live', stalls: 0 });
        // Музыку выключили посреди окна: в нём она была — сводка о ней ещё говорит.
        media.applyMusic(undefined, true);
        sent.mockClear();
        await polls(5);
        expect(summaries(sent).at(-1)?.music).toEqual({ mode: 'live', stalls: 0 });
        sent.mockClear();
        await polls(5);
        expect(summaries(sent).every((summary) => !('music' in summary))).toBe(true);
      } finally {
        media.dispose();
      }
    });
  });
});

/** Контекст звука встречи — столько, сколько трогают сессия и плеер. */
function fakeAudioContext(made: { close: ReturnType<typeof vi.fn> }[]) {
  const node = () => ({
    gain: { value: 1, setTargetAtTime: vi.fn(), cancelScheduledValues: vi.fn() },
    connect: vi.fn(),
    disconnect: vi.fn(),
  });
  return class {
    state = 'running';
    currentTime = 0;
    baseLatency = 0;
    outputLatency = 0;
    destination = {};
    close = vi.fn(async () => {});
    resume = vi.fn(async () => {});
    addEventListener = vi.fn();
    removeEventListener = vi.fn();
    createGain = vi.fn(node);
    createMediaElementSource = vi.fn(node);
    constructor() {
      made.push(this);
    }
  };
}

/** Превью показа: выключено в настройках — кадры не снимаются; включено — уходят командой ядра. */
describe('превью своего показа', () => {
  it('preview:false — источник превью не запускается', () => {
    localStorage.setItem(
      'cord:preferences:v1',
      JSON.stringify({ screen: { resolution: 720, fps: 30, preview: false } }),
    );
    const { media } = fixture();
    try {
      const source = (media as unknown as { previewSource: { start: () => void; stop: () => void } })
        .previewSource;
      const start = vi.spyOn(source, 'start');
      const stop = vi.spyOn(source, 'stop');
      const track = Object.create(LocalVideoTrack.prototype) as LocalVideoTrack;
      Object.defineProperty(track, 'mediaStreamTrack', { value: {} });
      (media as unknown as { screenTracks: unknown[] }).screenTracks = [track];
      (media as unknown as { syncPreview(): void }).syncPreview();
      expect(start).not.toHaveBeenCalled();
      expect(stop).toHaveBeenCalled();
    } finally {
      (media as unknown as { screenTracks: unknown[] }).screenTracks = [];
      media.dispose();
      localStorage.clear();
    }
  });

  it('зашифрованная встреча — превью не снимается и не уходит: его увидел бы сервер', () => {
    const { media, api } = fixture();
    try {
      (api.admission as unknown as { snapshot: object }).snapshot = { e2ee: 1 };
      const { previewSource } = media as unknown as {
        previewSource: { start: () => void; stop: () => void };
      };
      const start = vi.spyOn(previewSource, 'start').mockImplementation(() => {});
      const stop = vi.spyOn(previewSource, 'stop');
      const track = Object.create(LocalVideoTrack.prototype) as LocalVideoTrack;
      Object.defineProperty(track, 'mediaStreamTrack', { value: {} });
      (media as unknown as { screenTracks: unknown[] }).screenTracks = [track];
      (media as unknown as { syncPreview(): void }).syncPreview();
      expect(start).not.toHaveBeenCalled();
      expect(stop).toHaveBeenCalled();
      expect(api.command).not.toHaveBeenCalled();
    } finally {
      (media as unknown as { screenTracks: unknown[] }).screenTracks = [];
      media.dispose();
    }
  });

  it('кадр уходит командой screen.preview, а чужой — принимается из сокета', () => {
    const { media, api } = fixture();
    try {
      const source = (
        media as unknown as { previewSource: { start: (t: unknown, send: (b: Uint8Array) => void) => void } }
      ).previewSource;
      let send: ((bytes: Uint8Array) => void) | undefined;
      vi.spyOn(source, 'start').mockImplementation((_track, callback) => {
        send = callback;
      });
      const track = Object.create(LocalVideoTrack.prototype) as LocalVideoTrack;
      Object.defineProperty(track, 'mediaStreamTrack', { value: {} });
      (media as unknown as { screenTracks: unknown[] }).screenTracks = [track];
      (media as unknown as { syncPreview(): void }).syncPreview();
      send!(new Uint8Array([255, 216, 255]));
      expect(api.command).toHaveBeenCalledWith(
        expect.objectContaining({ type: 'screen.preview', image: btoa('\xff\xd8\xff') }),
      );
      vi.stubGlobal('URL', { createObjectURL: () => 'blob:p', revokeObjectURL: () => {} });
      media.acceptPreview('peer', btoa('\xff\xd8\xff'));
      expect(media.screenPreviews.get()).toEqual({ peer: 'blob:p' });
      media.acceptPreview('peer', '***мусор***');
      expect(media.screenPreviews.get()).toEqual({ peer: 'blob:p' });
    } finally {
      (media as unknown as { screenTracks: unknown[] }).screenTracks = [];
      media.dispose();
    }
  });
});

/**
 * Пауза видео от SFU (R117): `TrackStreamStateChanged` → надпись у плитки и показа с задержкой против
 * мигания; пока своя связь потеряна — молчим; сторож зависаний дорожку на паузе не трогает.
 */
describe('пауза видео от SFU', () => {
  function peerWithCamera() {
    const { media, room, api } = fixture();
    (media as unknown as { patch(v: object): void }).patch({ status: 'connected' });
    let received = 100;
    const stats = vi.fn(
      async () =>
        new Map([
          [
            'in',
            {
              type: 'inbound-rtp',
              kind: 'video',
              timestamp: Date.now(),
              bytesReceived: 1000,
              framesDecoded: 90,
              framesReceived: received,
            },
          ],
        ]),
    );
    const track = { kind: Track.Kind.Video, streamState: Track.StreamState.Active, getRTCStatsReport: stats };
    // Отписка в SDK кончается событием: без него переподписка ждала бы свои 2 с настоящего таймера.
    let unsubscribed: (() => void) | undefined;
    const camera = {
      trackSid: 'TR_cam',
      source: Track.Source.Camera,
      kind: Track.Kind.Video,
      track,
      isSubscribed: true,
      isEnabled: true,
      isMuted: false,
      isDesired: true,
      once: vi.fn((_event: string, done: () => void) => (unsubscribed = done)),
      off: vi.fn(),
      setSubscribed: vi.fn((subscribed: boolean) => {
        if (!subscribed) unsubscribed?.();
      }),
    };
    const mic = { ...camera, trackSid: 'TR_mic', source: Track.Source.Microphone, kind: Track.Kind.Audio };
    const peer = {
      identity: 'peer',
      trackPublications: new Map<string, unknown>([
        ['TR_cam', camera],
        ['TR_mic', mic],
      ]),
      videoTrackPublications: new Map([['TR_cam', camera]]),
    };
    room.remoteParticipants.set('peer', peer);
    const setState = (publication: typeof camera, state: Track.StreamState) => {
      publication.track.streamState = state;
      room.emit(RoomEvent.TrackStreamStateChanged, publication, state, peer);
    };
    const checkLive = () => (media as unknown as { checkLive(): Promise<void> }).checkLive();
    const health = () => (media as unknown as { liveHealth: Map<string, unknown> }).liveHealth;
    return {
      media,
      room,
      api,
      camera,
      mic,
      setState,
      checkLive,
      health,
      peer,
      grow: () => (received += 5),
    };
  }

  it('Paused → надпись не раньше 700 мс → Active гасит сразу; звук паузы не рождает', async () => {
    vi.useFakeTimers();
    const f = peerWithCamera();
    try {
      f.setState(f.mic, Track.StreamState.Paused);
      f.setState(f.camera, Track.StreamState.Paused);
      vi.advanceTimersByTime(699);
      expect(f.media.videoPaused.get()).toEqual({});
      vi.advanceTimersByTime(1);
      expect(f.media.videoPaused.get()).toEqual({ TR_cam: 'sfu' });
      expect(f.media.videoPauseCount.get()).toBe(1);
      f.setState(f.camera, Track.StreamState.Active);
      expect(f.media.videoPaused.get()).toEqual({});
    } finally {
      f.media.dispose();
    }
  });

  it('своя связь потеряна — надпись гаснет; resume с той же паузой — снова через порог', async () => {
    vi.useFakeTimers();
    const f = peerWithCamera();
    try {
      f.setState(f.camera, Track.StreamState.Paused);
      vi.advanceTimersByTime(700);
      f.room.emit(RoomEvent.Reconnecting);
      expect(f.media.videoPaused.get()).toEqual({});
      vi.advanceTimersByTime(3000);
      expect(f.media.videoPaused.get()).toEqual({});
      f.room.emit(RoomEvent.Reconnected);
      vi.advanceTimersByTime(699);
      expect(f.media.videoPaused.get()).toEqual({});
      vi.advanceTimersByTime(1);
      expect(f.media.videoPaused.get()).toEqual({ TR_cam: 'sfu' });
      // Та же пауза, а не новая.
      expect(f.media.videoPauseCount.get()).toBe(1);
    } finally {
      f.media.dispose();
    }
  });

  it('после полного переподключения дорожка снова идёт — старая пауза не возвращается', async () => {
    vi.useFakeTimers();
    const f = peerWithCamera();
    try {
      f.setState(f.camera, Track.StreamState.Paused);
      vi.advanceTimersByTime(700);
      f.room.emit(RoomEvent.Reconnecting);
      f.camera.track.streamState = Track.StreamState.Active;
      f.room.emit(RoomEvent.Reconnected);
      vi.advanceTimersByTime(5000);
      expect(f.media.videoPaused.get()).toEqual({});
    } finally {
      f.media.dispose();
    }
  });

  it('сторож зависаний не трогает дорожку на паузе; новые кадры из сети гасят надпись без Active', async () => {
    vi.useFakeTimers();
    const f = peerWithCamera();
    try {
      await f.checkLive();
      expect(f.health().has('TR_cam')).toBe(true);
      f.setState(f.camera, Track.StreamState.Paused);
      vi.advanceTimersByTime(700);
      await f.checkLive();
      // На паузе — ни наблюдения, ни истории: после паузы сторож начнёт с чистого листа.
      expect(f.health().has('TR_cam')).toBe(false);
      await f.checkLive();
      expect(f.media.videoPaused.get()).toEqual({ TR_cam: 'sfu' });
      f.grow();
      await f.checkLive();
      expect(f.media.videoPaused.get()).toEqual({});
      expect(f.camera.setSubscribed).not.toHaveBeenCalled();
      // Картинка идёт — сторож снова смотрит за ней.
      await f.checkLive();
      expect(f.health().has('TR_cam')).toBe(true);
    } finally {
      f.media.dispose();
    }
  });

  it('SFU замолчал без слова «пауза»: своя надпись, не «слабая связь», и сторож чинит, со звуком или без (R189)', async () => {
    vi.useFakeTimers();
    const f = peerWithCamera();
    try {
      await f.checkLive();
      // Кадры стоят 4 с — сторож пробует переподписать раньше, чем что-то скажет.
      for (let i = 0; i < 2; i++) {
        await vi.advanceTimersByTimeAsync(2000);
        await f.checkLive();
      }
      expect(f.camera.setSubscribed).toHaveBeenCalledWith(false);
      expect(f.media.videoPaused.get()).toEqual({});
      await vi.advanceTimersByTimeAsync(3000);
      expect(f.media.videoPaused.get()).toEqual({ TR_cam: 'silent' });
      // Паузой от SFU это не считается: её счётчик и слова — про канал зрителя.
      expect(f.media.videoPauseCount.get()).toBe(0);
      expect(f.media.videoStallCount.get()).toBe(1);
      // Сторож зависаний дальше смотрит за дорожкой: тишина его больше не выключает.
      expect(f.health().has('TR_cam')).toBe(true);
      f.grow();
      await f.checkLive();
      f.grow();
      await f.checkLive();
      expect(f.media.videoPaused.get()).toEqual({});
    } finally {
      f.media.dispose();
    }
  });

  it('SFU сказал «пауза» — ни одной переподписки, сколько бы она ни длилась', async () => {
    vi.useFakeTimers();
    const f = peerWithCamera();
    try {
      await f.checkLive();
      f.setState(f.camera, Track.StreamState.Paused);
      for (let i = 0; i < 40; i++) {
        await vi.advanceTimersByTimeAsync(2000);
        await f.checkLive();
      }
      expect(f.camera.setSubscribed).not.toHaveBeenCalled();
      expect(f.media.videoPaused.get()).toEqual({ TR_cam: 'sfu' });
    } finally {
      f.media.dispose();
    }
  });

  it('медиасервер имени не знает (шифрованная встреча) — дорожку называет ядро; своё слово медиасервера старше', async () => {
    const f = peerWithCamera();
    const named = () => f.media.tracks.get().find((tile) => tile.id === 'TR_cam')?.name;
    const [person] = [...f.room.remoteParticipants.values()] as unknown as {
      identity: string;
      name: string;
    }[];
    const { identity } = person!;
    const settle = () => Promise.resolve();
    try {
      person!.name = '';
      f.room.emit(RoomEvent.TrackSubscribed);
      await settle();
      expect(named()).toBe('Участник');
      // Снимок ядра пришёл после дорожки: плитка узнаёт имя, не дожидаясь события медиасервера.
      f.media.rememberPeople('room', [{ id: identity, key: null, name: 'Борис' }]);
      await settle();
      expect(named()).toBe('Борис');
      person!.name = 'Боря';
      f.room.emit(RoomEvent.TrackSubscribed);
      await settle();
      expect(named()).toBe('Боря');
      // Снимки идут часто: без перемены имён плитки не пересобираются.
      const before = f.media.tracks.get();
      f.media.rememberPeople('room', [{ id: identity, key: null, name: 'Борис' }]);
      await settle();
      expect(f.media.tracks.get()).toBe(before);
    } finally {
      f.media.dispose();
    }
  });

  it('зашифрованная встреча: дорожку называет только страница — слово медиасервера не имя (Р-199)', async () => {
    const f = peerWithCamera();
    const named = () => f.media.tracks.get().find((tile) => tile.id === 'TR_cam')?.name;
    const [person] = [...f.room.remoteParticipants.values()] as unknown as {
      identity: string;
      name: string;
    }[];
    try {
      (f.api.admission as unknown as { snapshot: object }).snapshot = { e2ee: 1 };
      person!.name = 'Кто-то другой';
      f.room.emit(RoomEvent.TrackSubscribed);
      await Promise.resolve();
      expect(named()).toBe('Участник');
      f.media.rememberPeople('room', [{ id: person!.identity, key: null, name: 'Борис' }]);
      await Promise.resolve();
      expect(named()).toBe('Борис');
    } finally {
      f.media.dispose();
    }
  });

  it('переподписка держит плитку: пока новой дорожки нет — прежняя, новая — той же плиткой', async () => {
    vi.useFakeTimers();
    const f = peerWithCamera();
    try {
      f.room.emit(RoomEvent.TrackSubscribed);
      await Promise.resolve();
      const before = f.media.tracks.get().find((tile) => tile.id === 'TR_cam')!;
      (f.media as unknown as { holdCamera(p: unknown): void }).holdCamera(f.camera);
      const old = f.camera.track;
      (f.camera as { track?: unknown }).track = undefined;
      f.room.emit(RoomEvent.TrackUnsubscribed);
      await Promise.resolve();
      expect(f.media.tracks.get().find((tile) => tile.id === 'TR_cam')?.track).toBe(before.track);
      // Подписка так и не вернулась — через срок плитка отдаёт место аватару.
      await vi.advanceTimersByTimeAsync(HOLD_CAMERA_MS);
      expect(f.media.tracks.get().find((tile) => tile.id === 'TR_cam')).toBeUndefined();
      // Вернулась — обычная плитка с новой дорожкой, и держать больше нечего.
      (f.media as unknown as { holdCamera(p: unknown): void }).holdCamera({ ...f.camera, track: old });
      const fresh = { ...old };
      (f.camera as { track?: unknown }).track = fresh;
      f.room.emit(RoomEvent.TrackSubscribed);
      await Promise.resolve();
      expect(f.media.tracks.get().find((tile) => tile.id === 'TR_cam')?.track).toBe(fresh);
      (f.camera as { track?: unknown }).track = undefined;
      f.room.emit(RoomEvent.TrackUnsubscribed);
      await Promise.resolve();
      expect(f.media.tracks.get().find((tile) => tile.id === 'TR_cam')).toBeUndefined();
    } finally {
      f.media.dispose();
    }
  });

  it('желанная без дорожки — подписка переключается заново; SDK сказал «не удалась» — не ждём', async () => {
    vi.useFakeTimers();
    const f = peerWithCamera();
    try {
      (f.camera as { track?: unknown }).track = undefined;
      (f.camera as { isSubscribed: boolean }).isSubscribed = false;
      await f.checkLive();
      await vi.advanceTimersByTimeAsync(3000);
      await f.checkLive();
      expect(f.camera.setSubscribed).not.toHaveBeenCalled();
      f.room.emit(RoomEvent.TrackSubscriptionFailed, 'TR_cam', f.peer, 'nope');
      const check = f.checkLive();
      await vi.advanceTimersByTimeAsync(0);
      expect(f.camera.setSubscribed).toHaveBeenLastCalledWith(false);
      await vi.advanceTimersByTimeAsync(1000);
      await check;
      expect(f.camera.setSubscribed).toHaveBeenLastCalledWith(true);
    } finally {
      f.media.dispose();
    }
  });

  it('участник переподключается, камера заглушена, плитки не видно, вкладка скрыта — сторож молчит', async () => {
    vi.useFakeTimers();
    const f = peerWithCamera();
    const run = async (rounds = 20) => {
      for (let i = 0; i < rounds; i++) {
        await vi.advanceTimersByTimeAsync(2000);
        await f.checkLive();
      }
    };
    try {
      f.media.setRecoveringPeople(['peer']);
      await run();
      f.media.setRecoveringPeople([]);
      f.camera.isMuted = true;
      await run();
      f.camera.isMuted = false;
      f.camera.isEnabled = false;
      await run();
      f.camera.isEnabled = true;
      const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(true);
      await run();
      hidden.mockRestore();
      expect(f.camera.setSubscribed).not.toHaveBeenCalled();
    } finally {
      f.media.dispose();
    }
  });

  it('браузер не играет видео без жеста — кнопка; жест снимает её', async () => {
    const f = peerWithCamera();
    const room = f.room as unknown as { canPlaybackVideo: boolean; startVideo: () => Promise<void> };
    try {
      room.canPlaybackVideo = false;
      room.startVideo = vi.fn(async () => {
        room.canPlaybackVideo = true;
      });
      f.room.emit(RoomEvent.VideoPlaybackStatusChanged, false);
      expect(f.media.videoBlocked.get()).toBe(true);
      await f.media.unlockVideo();
      expect(room.startVideo).toHaveBeenCalledTimes(1);
      expect(f.media.videoBlocked.get()).toBe(false);
    } finally {
      f.media.dispose();
    }
  });

  it('отписка от дорожки снимает её паузу', async () => {
    vi.useFakeTimers();
    const f = peerWithCamera();
    try {
      f.room.emit(RoomEvent.TrackSubscribed);
      await Promise.resolve();
      f.setState(f.camera, Track.StreamState.Paused);
      vi.advanceTimersByTime(700);
      expect(f.media.videoPaused.get()).toEqual({ TR_cam: 'sfu' });
      (f.camera as { track?: unknown }).track = undefined;
      f.room.emit(RoomEvent.TrackUnsubscribed);
      await Promise.resolve();
      expect(f.media.videoPaused.get()).toEqual({});
    } finally {
      f.media.dispose();
    }
  });
});

/**
 * Смена качества камеры во встрече — на месте (27.10.2026). Раньше это был новый захват, снятие с
 * публикации и публикация заново: у зрителя плитка гасла, а на телефоне камера оставалась
 * выключенной до нового нажатия.
 */
describe('качество камеры во встрече', () => {
  it('меняет кадр и полосу у той же дорожки, не захватывая и не публикуя её заново', async () => {
    const { media, room } = fixture();
    try {
      const { track, media: capture, sender } = fakeCameraTrack();
      const restartTrack = vi.fn(async () => {});
      Object.assign(track, { restartTrack });
      const publication = { track, options: { videoEncoding: { maxBitrate: 3000000, maxFramerate: 30 } } };
      const local = (room as unknown as { localParticipant: Record<string, unknown> }).localParticipant;
      (local.trackPublications as Map<Track.Source, unknown>).set(Track.Source.Camera, publication);
      local.unpublishTrack = vi.fn(async () => {});
      (media as unknown as { wanted: { camera: boolean } }).wanted.camera = true;

      await media.setCameraProfile({ resolution: 1080, fps: 30 });

      // Камера и так отдаёт 1440p60 — лестницу `min` не трогаем (R189): каждый `applyConstraints`
      // с `min` перенастраивает источник и на полсекунды оставляет его без кадров.
      expect(capture.applyConstraints).not.toHaveBeenCalled();
      expect(sender.setParameters).toHaveBeenCalled();
      expect(restartTrack).not.toHaveBeenCalled();
      expect(local.unpublishTrack).not.toHaveBeenCalled();
      expect(local.publishTrack).not.toHaveBeenCalled();
      expect(publication.options.videoEncoding).toEqual({ maxBitrate: 4500000, maxFramerate: 30 });
    } finally {
      media.dispose();
      localStorage.clear();
    }
  });
});

describe('частота камеры требованием (R189)', () => {
  it('камера отдаёт меньше выбранного — просим `min`; отдаёт выбранное — не трогаем', async () => {
    const { media, room } = fixture();
    try {
      const { track, media: capture, settings } = fakeCameraTrack({ width: 1280, height: 720 });
      Object.assign(settings, { frameRate: 24 });
      const local = (room as unknown as { localParticipant: Record<string, unknown> }).localParticipant;
      (local.trackPublications as Map<Track.Source, unknown>).set(Track.Source.Camera, { track });
      (media as unknown as { wanted: { camera: boolean } }).wanted.camera = true;
      await (media as unknown as { enforceCameraRate: () => Promise<void> }).enforceCameraRate();
      expect(capture.applyConstraints).toHaveBeenCalledWith(
        expect.objectContaining({ frameRate: { min: 30, ideal: 30 } }),
      );
      Object.assign(settings, { frameRate: 30 });
      (capture.applyConstraints as ReturnType<typeof vi.fn>).mockClear();
      await (media as unknown as { enforceCameraRate: () => Promise<void> }).enforceCameraRate();
      expect(capture.applyConstraints).not.toHaveBeenCalled();
    } finally {
      media.dispose();
    }
  });
});

/** Первое включение камеры на телефоне — фронтальная, а не запомненная (27.10.2026, владелец). */
describe('нажатия посреди переключения (R163)', () => {
  /** Камера, включение которой ждёт, пока тест не отпустит: так видно, что творится посреди него. */
  function slowCamera() {
    vi.stubGlobal('matchMedia', () => ({ matches: false }));
    const { media, room } = fixture();
    const local = (room as unknown as { localParticipant: Record<string, unknown> }).localParticipant;
    const gates: (() => void)[] = [];
    const setCameraEnabled = vi.fn(async (enabled: boolean) => {
      await new Promise<void>((resolve) => gates.push(resolve));
      local.isCameraEnabled = enabled;
    });
    local.setCameraEnabled = setCameraEnabled;
    return { media, local, gates, setCameraEnabled };
  }

  it('второе нажатие, пока камера ещё включается, не теряется: кнопка сразу «выключена», камера сводится к нему', async () => {
    const { media, local, gates, setCameraEnabled } = slowCamera();
    try {
      const first = media.toggle('camera');
      expect(media.cameraHeading.get()).toBe(true);
      await media.toggle('camera');
      expect(media.cameraHeading.get()).toBe(false);
      await vi.waitFor(() => expect(gates).toHaveLength(1));
      expect(setCameraEnabled).toHaveBeenCalledTimes(1);
      gates[0]!();
      await first;
      await vi.waitFor(() => expect(setCameraEnabled).toHaveBeenCalledTimes(2));
      expect(setCameraEnabled.mock.calls[1]![0]).toBe(false);
      expect(media.cameraHeading.get()).toBe(false);
      gates[1]!();
      await vi.waitFor(() => expect(media.cameraHeading.get()).toBeUndefined());
      expect(local.isCameraEnabled).toBe(false);
      expect(media.state.get().camera).toBe(false);
    } finally {
      media.dispose();
    }
  });

  it('туда-обратно посреди включения: пришли, куда звали первым нажатием, — без лишнего переключения', async () => {
    const { media, local, gates, setCameraEnabled } = slowCamera();
    try {
      const first = media.toggle('camera');
      await media.toggle('camera');
      await media.toggle('camera');
      expect(media.cameraHeading.get()).toBe(true);
      await vi.waitFor(() => expect(gates).toHaveLength(1));
      gates[0]!();
      await first;
      await vi.waitFor(() => expect(media.cameraHeading.get()).toBeUndefined());
      expect(setCameraEnabled).toHaveBeenCalledTimes(1);
      expect(local.isCameraEnabled).toBe(true);
    } finally {
      media.dispose();
    }
  });

  it('не вышло (нет доступа) — отложенное нажатие ошибку не повторяет, кнопка возвращается', async () => {
    vi.stubGlobal('matchMedia', () => ({ matches: false }));
    const { media, room } = fixture();
    const local = (room as unknown as { localParticipant: Record<string, unknown> }).localParticipant;
    let refuse!: (error: Error) => void;
    const setCameraEnabled = vi.fn(() => new Promise<void>((_resolve, reject) => (refuse = reject)));
    local.setCameraEnabled = setCameraEnabled;
    try {
      const first = media.toggle('camera');
      await media.toggle('camera');
      await media.toggle('camera');
      await vi.waitFor(() => expect(refuse).toBeTypeOf('function'));
      refuse(Object.assign(new Error('Permission denied'), { name: 'NotAllowedError' }));
      await first;
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(setCameraEnabled).toHaveBeenCalledTimes(1);
      expect(media.cameraHeading.get()).toBeUndefined();
    } finally {
      media.dispose();
    }
  });
});

describe('первое включение камеры', () => {
  function phone(coarse: boolean) {
    vi.stubGlobal('matchMedia', (query: string) => ({ matches: coarse && query === '(pointer: coarse)' }));
  }
  function mount() {
    const { media, room } = fixture();
    const local = (room as unknown as { localParticipant: Record<string, unknown> }).localParticipant;
    const setCameraEnabled = vi.fn(async (enabled: boolean, _capture?: unknown) => {
      local.isCameraEnabled = enabled;
    });
    local.setCameraEnabled = setCameraEnabled;
    return { media, room, setCameraEnabled };
  }
  afterEach(() => vi.unstubAllGlobals());

  it('на телефоне — фронтальная, хотя запомнена задняя; повторное включение — уже выбранная камера', async () => {
    phone(true);
    localStorage.setItem('cord:preferences:v1', JSON.stringify({ devices: { camera: 'back-camera' } }));
    const { media, setCameraEnabled } = mount();
    try {
      expect(media.cameraChosen.get()).toBe(false);
      await media.toggle('camera');
      expect(setCameraEnabled.mock.calls[0]![1]).toMatchObject({ facingMode: 'user' });
      expect(setCameraEnabled.mock.calls[0]![1]).not.toHaveProperty('deviceId');
      expect(media.cameraChosen.get()).toBe(true);
      media.state.set({ ...media.state.get(), camera: true });
      await media.toggle('camera');
      media.state.set({ ...media.state.get(), camera: false });
      await media.toggle('camera');
      expect(setCameraEnabled.mock.calls[2]![1]).toMatchObject({ deviceId: 'back-camera' });
      expect(setCameraEnabled.mock.calls[2]![1]).not.toHaveProperty('facingMode');
    } finally {
      media.dispose();
      localStorage.clear();
    }
  });

  it('подсказку кодировщику ставит включение, и только если она другая; выключение её не трогает (R163)', async () => {
    phone(false);
    const { media, room, setCameraEnabled } = mount();
    const local = (room as unknown as { localParticipant: Record<string, unknown> }).localParticipant;
    const hints: string[] = [];
    const raw = {
      get contentHint() {
        return hints.at(-1) ?? '';
      },
      set contentHint(value: string) {
        hints.push(value);
      },
      getConstraints: () => ({}),
      getSettings: () => ({}),
      getCapabilities: () => ({}),
      applyConstraints: vi.fn(async () => {}),
    };
    const video = Object.create(LocalVideoTrack.prototype) as LocalVideoTrack;
    Object.defineProperty(video, 'mediaStreamTrack', { value: raw });
    Object.defineProperty(video, 'constraints', { value: {} });
    (local.trackPublications as Map<Track.Source, unknown>).set(Track.Source.Camera, {
      track: video,
      source: Track.Source.Camera,
    });
    try {
      await media.toggle('camera');
      expect(hints).toHaveLength(1);
      media.state.set({ ...media.state.get(), camera: true });
      await media.toggle('camera');
      expect(setCameraEnabled.mock.calls.at(-1)![0]).toBe(false);
      expect(hints).toHaveLength(1);
      media.state.set({ ...media.state.get(), camera: false });
      await media.toggle('camera');
      expect(hints).toHaveLength(1);
    } finally {
      media.dispose();
    }
  });

  it('на компьютере — выбранная в настройках камера, умолчания комнаты не трогаются', async () => {
    phone(false);
    localStorage.setItem('cord:preferences:v1', JSON.stringify({ devices: { camera: 'usb-camera' } }));
    const { media, room, setCameraEnabled } = mount();
    try {
      await media.toggle('camera');
      expect(setCameraEnabled.mock.calls[0]![1]).toMatchObject({ deviceId: 'usb-camera' });
      expect(setCameraEnabled.mock.calls[0]![1]).not.toHaveProperty('facingMode');
      expect(room.options.videoCaptureDefaults?.deviceId).toBe('usb-camera');
    } finally {
      media.dispose();
      localStorage.clear();
    }
  });

  /*
    Р-35 — про запомненную с прошлых встреч камеру, а не про выбор в этой. Камеру с включённого предвхода
    (там Р-35 уже применён) и камеру, выбранную во встрече до первого включения — переворотом при
    выключенной камере или списком в настройках, — включение берёт как есть.
  */
  it('камеру принесли с предвхода — включается она, а не фронтальная', async () => {
    phone(true);
    localStorage.setItem('cord:preferences:v1', JSON.stringify({ devices: { camera: 'back-camera' } }));
    const { media, setCameraEnabled } = mount();
    try {
      await media.toggle('camera', 'prejoin-camera');
      expect(setCameraEnabled.mock.calls[0]![1]).toMatchObject({ deviceId: 'prejoin-camera' });
      expect(setCameraEnabled.mock.calls[0]![1]).not.toHaveProperty('facingMode');
    } finally {
      media.dispose();
      localStorage.clear();
    }
  });

  it('камеру выбрали во встрече до первого включения — включается она', async () => {
    phone(true);
    const { media, room, setCameraEnabled } = mount();
    Object.assign(room, {
      switchActiveDevice: vi.fn(async (_kind: string, id: string) => {
        room.options.videoCaptureDefaults = { ...room.options.videoCaptureDefaults, deviceId: { exact: id } };
      }),
    });
    let remembered: unknown;
    setCameraEnabled.mockImplementationOnce(async () => {
      remembered = room.options.videoCaptureDefaults?.deviceId;
    });
    try {
      await media.switchDevice('videoinput', 'back-camera');
      expect(media.cameraChosen.get()).toBe(true);
      await media.toggle('camera');
      expect(setCameraEnabled.mock.calls[0]![1]).toMatchObject({ deviceId: 'back-camera' });
      expect(setCameraEnabled.mock.calls[0]![1]).not.toHaveProperty('facingMode');
      expect(remembered).toEqual({ exact: 'back-camera' });
    } finally {
      media.dispose();
      localStorage.clear();
    }
  });

  /*
    LiveKit дописывает к захвату `deviceId` из умолчаний комнаты (`videoCaptureDefaults`) и делает строку
    точным требованием (`{ exact }`): запомненная после «перевернуть» задняя перебивала `facingMode: 'user'`,
    и встреча начиналась с задней камеры — даже после фронтальной на предвходе.
  */
  it('на телефоне запомненная задняя не попадает в захват фронтальной', async () => {
    phone(true);
    localStorage.setItem('cord:preferences:v1', JSON.stringify({ devices: { camera: 'back-camera' } }));
    const { media, room, setCameraEnabled } = mount();
    let remembered: unknown = 'не звали';
    setCameraEnabled.mockImplementationOnce(async () => {
      remembered = room.options.videoCaptureDefaults?.deviceId;
    });
    try {
      await media.toggle('camera');
      expect(setCameraEnabled.mock.calls[0]![1]).toMatchObject({ facingMode: 'user' });
      expect(remembered).toBeUndefined();
    } finally {
      media.dispose();
      localStorage.clear();
    }
  });

  it('включилась фронтальная — она и запоминается: настройки, смена качества и восстановление берут её', async () => {
    phone(true);
    localStorage.setItem('cord:preferences:v1', JSON.stringify({ devices: { camera: 'back-camera' } }));
    const { media, room, setCameraEnabled } = mount();
    const camera = fakeCameraTrack();
    Object.assign(camera.settings, { deviceId: 'front-camera', facingMode: 'user' });
    const local = media.room.localParticipant as unknown as {
      trackPublications: Map<Track.Source, { track?: unknown }>;
      isCameraEnabled: boolean;
    };
    setCameraEnabled.mockImplementationOnce(async () => {
      local.isCameraEnabled = true;
      local.trackPublications.set(Track.Source.Camera, { track: camera.track });
    });
    try {
      await media.toggle('camera');
      expect(media.preferences.get().devices.camera).toBe('front-camera');
      expect(JSON.parse(localStorage.getItem('cord:preferences:v1')!).devices.camera).toBe('front-camera');
      expect(room.options.videoCaptureDefaults?.deviceId).toBe('front-camera');
    } finally {
      media.dispose();
      localStorage.clear();
    }
  });
});

/*
  Зум (R36) просится у телефона в самом захвате (`zoom: true`). Chromium не терпит его в
  `applyConstraints` рядом с кадром: «Mixing ImageCapture and non-ImageCapture constraints is not
  currently supported». А LiveKit применяет захват именно так — после перезапуска дорожки: при
  включении камеры после выключения, перевороте, смене камеры и качества. На Android камера после
  выключения больше не включалась, а переворот гасил её совсем.
*/
describe('зум и перезапуск камеры на телефоне', () => {
  function phone() {
    vi.stubGlobal('matchMedia', (query: string) => ({ matches: query === '(pointer: coarse)' }));
  }
  afterEach(() => vi.unstubAllGlobals());

  it('включили — дорожка не помнит зум: включение после выключения и смена камеры не падают', async () => {
    phone();
    const { media } = fixture();
    const local = media.room.localParticipant as unknown as {
      trackPublications: Map<Track.Source, { track?: unknown }>;
      isCameraEnabled: boolean;
      setCameraEnabled: unknown;
    };
    const camera = fakeCameraTrack();
    Object.assign(camera.track, { _constraints: { width: 854, height: 480, frameRate: 30, zoom: true } });
    local.setCameraEnabled = vi.fn(async () => {
      local.isCameraEnabled = true;
      local.trackPublications.set(Track.Source.Camera, { track: camera.track });
    });
    try {
      await media.toggle('camera');
      expect(camera.track.constraints).toEqual({ width: 854, height: 480, frameRate: 30 });
    } finally {
      media.dispose();
      localStorage.clear();
    }
  });

  it('перевернуть — перезапуск без зума', async () => {
    phone();
    const { media } = fixture();
    const local = media.room.localParticipant as unknown as {
      trackPublications: Map<Track.Source, { track?: unknown }>;
    };
    const camera = fakeCameraTrack();
    Object.assign(camera.settings, { deviceId: 'front-camera', facingMode: 'user' });
    const restartTrack = vi.fn(async (_options?: Record<string, unknown>) => {});
    Object.assign(camera.track, { restartTrack });
    local.trackPublications.set(Track.Source.Camera, { track: camera.track });
    media.state.set({ ...media.state.get(), camera: true });
    Object.defineProperty(navigator, 'mediaDevices', {
      configurable: true,
      value: { enumerateDevices: async () => [] },
    });
    try {
      await media.flipCamera();
      expect(restartTrack).toHaveBeenCalledTimes(1);
      expect(restartTrack.mock.calls[0]![0]).toMatchObject({ facingMode: 'environment' });
      expect(restartTrack.mock.calls[0]![0]).not.toHaveProperty('zoom');
    } finally {
      media.dispose();
      localStorage.clear();
      delete (navigator as { mediaDevices?: unknown }).mediaDevices;
    }
  });
});

describe('переезд встречи на другой узел (R195)', () => {
  it('relocate посреди start: вход на старый узел брошен, новый start идёт на новый адрес', async () => {
    const { api, media, room } = fixture();
    const fake = room as unknown as {
      state: string;
      connect: ReturnType<typeof vi.fn>;
      disconnect: ReturnType<typeof vi.fn>;
    };
    fake.state = 'disconnected';
    let release!: (value: { url: string; token: string }) => void;
    const tokens = [
      new Promise<{ url: string; token: string }>((resolve) => (release = resolve)),
      Promise.resolve({ url: 'ws://new-node', token: 't2' }),
      Promise.resolve({ url: 'ws://new-node', token: 't3' }),
    ];
    (api.token as ReturnType<typeof vi.fn>).mockImplementation(() => tokens.shift()!);
    const first = media.start();
    const moved = media.relocate();
    // Старый токен приходит уже после смены поколения: тот start выходит, но finally запускает новый.
    release({ url: 'ws://old-node', token: 't1' });
    await first;
    await moved;
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(fake.connect).toHaveBeenCalledTimes(1);
    expect(fake.connect.mock.calls[0]![0]).toBe('ws://new-node');
    // Дорожки не останавливаются: показ экрана переживает переезд.
    expect(fake.disconnect).toHaveBeenCalledWith(false);
    media.dispose();
  });

  it('тот же адрес у подключённой комнаты — переезда нет', async () => {
    const { api, media, room } = fixture();
    const fake = room as unknown as {
      state: string;
      connect: ReturnType<typeof vi.fn>;
      disconnect: ReturnType<typeof vi.fn>;
    };
    fake.state = 'disconnected';
    await media.start();
    fake.state = 'connected';
    (api.token as ReturnType<typeof vi.fn>).mockResolvedValue({ url: 'ws://localhost', token: 'same' });
    await media.relocate();
    expect(fake.disconnect).not.toHaveBeenCalled();
    expect(fake.connect).toHaveBeenCalledTimes(1);
    media.dispose();
  });
});

describe('тёплая камера на iPhone (R201)', () => {
  afterEach(() => vi.restoreAllMocks());
  const IPHONE =
    'Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1';

  function warmFixture(ios: boolean) {
    vi.stubGlobal('matchMedia', () => ({ matches: false }));
    if (ios) vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue(IPHONE);
    const { media, room } = fixture();
    const local = (room as unknown as { localParticipant: Record<string, unknown> }).localParticipant;
    const raw = {
      readyState: 'live',
      enabled: true,
      stop: vi.fn(function (this: { readyState: string }) {
        this.readyState = 'ended';
      }),
      getConstraints: () => ({}),
      getSettings: () => ({}),
      getCapabilities: () => ({}),
      applyConstraints: vi.fn(async () => {}),
    };
    const video = Object.create(LocalVideoTrack.prototype) as LocalVideoTrack & { isMuted: boolean };
    Object.defineProperty(video, 'mediaStreamTrack', { value: raw });
    Object.defineProperty(video, 'isMuted', { value: false, writable: true });
    Object.defineProperty(video, 'constraints', { value: {} });
    Object.defineProperty(video, 'stop', { value: vi.fn() });
    const setTrackMuted = vi.fn((muted: boolean) => {
      video.isMuted = muted;
      raw.enabled = !muted;
    });
    Object.defineProperty(video, 'setTrackMuted', { value: setTrackMuted });
    (local.trackPublications as Map<Track.Source, unknown>).set(Track.Source.Camera, {
      track: video,
      source: Track.Source.Camera,
    });
    Object.defineProperty(local, 'isCameraEnabled', { get: () => !video.isMuted, configurable: true });
    const setCameraEnabled = vi.fn(async (_enabled: boolean) => {});
    local.setCameraEnabled = setCameraEnabled;
    media.state.set({ ...media.state.get(), camera: true });
    return { media, raw, setTrackMuted, setCameraEnabled };
  }

  it('выключить и снова включить в срок — без нового захвата и без вопроса Safari: только флаг дорожки', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const { media, raw, setTrackMuted, setCameraEnabled } = warmFixture(true);
    try {
      await media.toggle('camera');
      expect(setTrackMuted).toHaveBeenLastCalledWith(true);
      expect(media.state.get().camera).toBe(false);
      vi.advanceTimersByTime(5_000);
      await media.toggle('camera');
      expect(setTrackMuted).toHaveBeenLastCalledWith(false);
      expect(media.state.get().camera).toBe(true);
      expect(setCameraEnabled).not.toHaveBeenCalled();
      expect(raw.stop).not.toHaveBeenCalled();
      // Включена — срок отдачи снят.
      vi.advanceTimersByTime(30_000);
      expect(raw.stop).not.toHaveBeenCalled();
    } finally {
      media.dispose();
    }
  });

  it('выключена дольше срока — камера отдаётся системе (индикатор гаснет), включение — обычным захватом', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const { media, raw, setCameraEnabled } = warmFixture(true);
    try {
      await media.toggle('camera');
      vi.advanceTimersByTime(15_000);
      expect(raw.stop).toHaveBeenCalledTimes(1);
      await media.toggle('camera');
      expect(setCameraEnabled).toHaveBeenCalledTimes(1);
      expect(setCameraEnabled.mock.calls[0]![0]).toBe(true);
    } finally {
      media.dispose();
    }
  });

  it('не iPhone — как раньше: LiveKit останавливает камеру сразу', async () => {
    const { media, setTrackMuted, setCameraEnabled } = warmFixture(false);
    try {
      await media.toggle('camera');
      expect(setTrackMuted).not.toHaveBeenCalled();
      expect(setCameraEnabled.mock.calls[0]![0]).toBe(false);
    } finally {
      media.dispose();
    }
  });
});

/**
 * Сторож камеры и «никто не смотрит» (05.12.2026) — проводка в сессии: замер отдачи спрашивает слои у
 * отправителя (`encodingsOf` → `upstreamWatched`). Отчёт здесь — как у Firefox и Safari: без поля
 * `active`, кадры стоят. Раньше этого хватало, чтобы через `STALL_MS` перезахватить камеру.
 */
describe('сторож камеры: выключенный dynacast слой — не поломка', () => {
  /** Опубликованная камера, которую человек включил: кадры стоят, слои отправителя — какие зададут. */
  function stalledCamera(layers: RTCRtpEncodingParameters[]) {
    vi.useFakeTimers();
    const { media } = fixture();
    const inner = media as unknown as {
      patch(v: object): void;
      wanted: { camera: boolean };
      sampleUpstream(): Promise<void>;
    };
    const camera = fakeCameraTrack();
    let encodings = layers;
    camera.sender.getParameters = () => ({ encodings }) as never;
    const restartTrack = vi.fn(async (_options?: Record<string, unknown>) => {});
    const report = new Map([
      ['f', { id: 'f', type: 'outbound-rtp', kind: 'video', frameWidth: 640, framesEncoded: 100 }],
    ]) as unknown as RTCStatsReport;
    Object.assign(camera.track, { restartTrack, getRTCStatsReport: async () => report });
    const local = media.room.localParticipant as unknown as {
      trackPublications: Map<Track.Source, { track?: unknown }>;
    };
    local.trackPublications.set(Track.Source.Camera, { track: camera.track });
    inner.patch({ status: 'connected' });
    inner.wanted.camera = true;
    /** Замер отдачи раз в 3 с, как во встрече; сторож тикает сам — раз в секунду. */
    const pass = async (ms: number) => {
      for (let passed = 0; passed < ms; passed += 3000) {
        await inner.sampleUpstream();
        await vi.advanceTimersByTimeAsync(3000);
      }
    };
    return { media, restartTrack, pass, setLayers: (next: RTCRtpEncodingParameters[]) => (encodings = next) };
  }

  it('слой выключен в параметрах отправителя, кадры стоят дольше срока — камеру не перезахватывают', async () => {
    const { media, restartTrack, pass, setLayers } = stalledCamera([{ active: false }]);
    try {
      await pass(STALL_MS * 3);
      expect(restartTrack).not.toHaveBeenCalled();
      expect(media.cameraLog.events.get()).toEqual([]);
      // Слой проснулся, а кадры так и стоят — вот это поломка, и её сторож лечит.
      setLayers([{ active: true }]);
      await pass(STALL_MS * 2);
      expect(restartTrack).toHaveBeenCalledOnce();
      expect(media.cameraLog.events.get()[0]?.kind).toBe('camera-stalled');
    } finally {
      media.dispose();
    }
  });

  /*
    Firefox: LiveKit гасит слой потолком в 10 бит/с, кадром вчетверо меньше и 2 кадрами в секунду
    (`LocalVideoTrack.ts:764-778`); `active` в параметрах при этом может остаться `true`.
  */
  it('Firefox: слой погашен потолком 10 бит/с при `active: true` — камеру не перезахватывают', async () => {
    const asleep = { active: true, maxBitrate: 10, maxFrameRate: 2, scaleResolutionDownBy: 4 };
    const { media, restartTrack, pass, setLayers } = stalledCamera([asleep as RTCRtpEncodingParameters]);
    try {
      await pass(STALL_MS * 3);
      expect(restartTrack).not.toHaveBeenCalled();
      expect(media.cameraLog.events.get()).toEqual([]);
      // Подписчик вернулся — LiveKit вернул слою настоящий потолок; кадры так и стоят — это поломка.
      setLayers([{ active: true, maxBitrate: 1_200_000, scaleResolutionDownBy: 1 }]);
      await pass(STALL_MS * 2);
      expect(restartTrack).toHaveBeenCalledOnce();
      expect(media.cameraLog.events.get()[0]?.kind).toBe('camera-stalled');
    } finally {
      media.dispose();
    }
  });
});

/*
  К2 и М2 (20.12.2026): проводка в опросе статистики. Сами решения — в `ordered-path.test.ts`, `path-retry.test.ts`
  и `freeze-stats.test.ts`; здесь — что сессия их спрашивает и куда кладёт ответ.
*/
describe('упорядоченный путь, которому плохо: подсказка и исходы сторожа пути в сводке', () => {
  const tcp = (rttMs: number): Partial<LinkState> => ({ path: 'direct-tcp', rttMs });

  it('TCP с большим оборотом — подсказка появляется; закрыл — больше не возвращается', async () => {
    const { media, stats, polls } = pathFixture();
    try {
      stats.ordered = true;
      stats.link = tcp(400);
      await polls(2, { rtp: 1_000 });
      expect(media.pathHint.get()).toBe(false);
      await polls(1, { rtp: 1_000 });
      expect(media.pathHint.get()).toBe(true);
      media.dismissPathHint();
      expect(media.pathHint.get()).toBe(false);
      await polls(400, { rtp: 1_000 });
      expect(media.pathHint.get()).toBe(false);
    } finally {
      media.dispose();
    }
  });

  it('здоровый TCP и плохой UDP подсказки не дают: когда всё хорошо, её нет, а на UDP канал кадр не трогает', async () => {
    const { media, stats, polls } = pathFixture();
    try {
      stats.ordered = true;
      stats.link = tcp(30);
      await polls(60, { rtp: 1_000 });
      expect(media.pathHint.get()).toBe(false);
      stats.ordered = false;
      stats.link = { path: 'direct-udp', rttMs: 900, jitterMs: 300 };
      await polls(60, { rtp: 1_000 });
      expect(media.pathHint.get()).toBe(false);
    } finally {
      media.dispose();
    }
  });

  /*
    Замирания чужих камер — признак беды пути, но только пока страница видна: скрытая вкладка кадров не рисует, и
    счётчик замираний у неё растёт сам по себе. Иначе свернувший окно получал бы ступень ниже и подсказку ни за что.
  */
  /** Камеры собеседников в замерах сессии: `who` — их люди; замирания и кадры растут, как скажет тест. */
  function cameras(inner: unknown, who: string[]) {
    const counts = { frozen: 0, frames: 0 };
    Object.defineProperty((inner as { playout: object }).playout, 'samples', {
      get: () =>
        who.map((person) => ({
          id: `TR_${person}`,
          kind: 'video',
          source: 'camera',
          group: `${person}:camera`,
          sample: { timestamp: 0, freezeCount: counts.frozen, framesDecoded: counts.frames },
          targetMs: 0,
        })),
    });
    return counts;
  }

  it('замирания камер всех собеседников разом на TCP дают подсказку, а у скрытой страницы — нет', async () => {
    const { media, inner, stats, polls } = pathFixture();
    const counts = cameras(inner, ['ann', 'bob']);
    const hidden = vi.spyOn(document, 'hidden', 'get');
    /** Столько опросов, и перед каждым у чужих камер ещё одно замирание. */
    const freezing = async (count: number) => {
      for (let i = 0; i < count; i++) {
        counts.frozen += 1;
        counts.frames += 30;
        await polls(1, { rtp: 1_000 });
      }
    };
    try {
      stats.ordered = true;
      stats.link = tcp(30);
      hidden.mockReturnValue(true);
      await freezing(5);
      expect(media.pathHint.get()).toBe(false);
      await freezing(25);
      expect(media.pathHint.get()).toBe(false);
      hidden.mockReturnValue(false);
      // Первый видимый опрос — замирания, накопленные скрытой страницей, не в счёт.
      await polls(2, { rtp: 1_000 });
      expect(media.pathHint.get()).toBe(false);
      await freezing(3);
      expect(media.pathHint.get()).toBe(true);
    } finally {
      hidden.mockRestore();
      media.dispose();
    }
  });

  /*
    Ревью волны (20.12.2026): замирания камеры одного собеседника — чаще беда его отдачи, а не нашего пути. Здоровый
    TCP и один такой собеседник держали свою камеру ступенью ниже почти весь час и советовали «выключить VPN».
  */
  it('здоровый TCP и один собеседник с замираниями — ни подсказки, ни ступени', async () => {
    const { media, inner, stats, polls } = pathFixture();
    const counts = cameras(inner, ['ann']);
    try {
      stats.ordered = true;
      stats.link = tcp(40);
      for (let i = 0; i < 60; i++) {
        counts.frozen += 1;
        counts.frames += 30;
        await polls(1, { rtp: 1_000 });
        expect(media.pathHint.get()).toBe(false);
        expect((inner as unknown as { orderedPath: { troubled: boolean } }).orderedPath.troubled).toBe(false);
      }
    } finally {
      media.dispose();
    }
  });

  it('пик джиттера держится после одного всплеска, а судит джиттер опроса — подсказки нет', async () => {
    const { media, stats, polls } = pathFixture();
    try {
      stats.ordered = true;
      // Всплеск 95 мс на одном опросе: пик затухает 95 → 76 → 61, джиттер опроса — снова 20.
      stats.link = { ...tcp(40), jitterMs: 95, jitterNowMs: 95 };
      await polls(1, { rtp: 1_000 });
      stats.link = { ...tcp(40), jitterMs: 76, jitterNowMs: 20 };
      await polls(1, { rtp: 1_000 });
      stats.link = { ...tcp(40), jitterMs: 61, jitterNowMs: 20 };
      await polls(1, { rtp: 1_000 });
      stats.link = { ...tcp(40), jitterMs: 49, jitterNowMs: 20 };
      await polls(30, { rtp: 1_000 });
      expect(media.pathHint.get()).toBe(false);
      // А три опроса подряд с джиттером 95 — беда, и подсказка есть.
      stats.link = { ...tcp(40), jitterMs: 95, jitterNowMs: 95 };
      await polls(3, { rtp: 1_000 });
      expect(media.pathHint.get()).toBe(true);
    } finally {
      media.dispose();
    }
  });

  it('один во встрече (принимать нечего) — беда пути снимается: ступень и подсказка никому не нужны', async () => {
    const { media, inner, stats, polls } = pathFixture();
    const troubled = () => (inner as unknown as { orderedPath: { troubled: boolean } }).orderedPath.troubled;
    try {
      stats.ordered = true;
      stats.link = tcp(400);
      await polls(3, { rtp: 1_000 });
      expect(troubled()).toBe(true);
      expect(media.pathHint.get()).toBe(true);
      stats.silent = true;
      await polls(5);
      expect(troubled()).toBe(false);
      expect(media.pathHint.get()).toBe(false);
    } finally {
      media.dispose();
    }
  });

  it('собеседник есть, но принимать от него нечего — о пути судят оборот и своя отдача', async () => {
    const { media, inner, room, stats, polls } = pathFixture();
    const troubled = () => (inner as unknown as { orderedPath: { troubled: boolean } }).orderedPath.troubled;
    (room.remoteParticipants as Map<string, unknown>).set('peer', {
      identity: 'peer',
      trackPublications: new Map(),
      audioTrackPublications: new Map(),
      videoTrackPublications: new Map(),
    });
    try {
      stats.ordered = true;
      stats.silent = true;
      stats.link = tcp(400);
      await polls(30);
      expect(troubled()).toBe(true);
      stats.link = tcp(40);
      await polls(31);
      expect(troubled()).toBe(false);
    } finally {
      media.dispose();
    }
  });

  it('сторож пути перезапустил ICE, а путь остался TCP — исход `unchanged` уходит в сводку и в итог звонка', async () => {
    const { media, room, stats, polls } = pathFixture();
    const restart = vi.fn(async () => {});
    Object.assign(room, { engine: { pcManager: { triggerIceRestart: restart } } });
    const sent = vi.fn();
    media.onRxQuality = sent;
    try {
      stats.ordered = true;
      stats.link = tcp(30);
      // Первая попытка — на 22-й секунде, вердикт — через 20 с после неё, сводка — раз в 10 с.
      await polls(11, { rtp: 1_000 });
      expect(restart).toHaveBeenCalledTimes(1);
      await polls(16, { rtp: 1_000 });
      const nets = sent.mock.calls.map(([summary]) => (summary as RxSummary).net);
      expect(nets.filter((net) => net?.detail?.retriesUnchanged === 1)).toHaveLength(1);
      expect(nets.some((net) => net?.detail?.retriesRecovered || net?.detail?.retriesSkipped)).toBe(false);
      expect(media.callReport()?.detail).toEqual({ retriesUnchanged: 1 });
    } finally {
      media.dispose();
    }
  });
});

/**
 * Слои камеры по флагу сервера (медиа-волна 2): Chromium на ПК, которому флаг разрешил слои, публикует камеру
 * simulcast; без флага — одним слоем, как до волны (Р-32).
 */
describe('слои камеры браузера по флагу сервера', () => {
  afterEach(() => localStorage.clear());

  /** Chromium на ПК: H.264 в железе, восемь ядер; правила сервера — с флагом или без. */
  function chromiumCamera(cameraLayers: string[] | undefined) {
    vi.stubGlobal('matchMedia', () => ({ matches: false }));
    vi.stubGlobal('RTCRtpSender', {
      getCapabilities: () => ({
        codecs: ['video/VP8', 'video/H264'].map((mimeType) => ({ mimeType, clockRate: 90000 })),
      }),
    });
    const encodingInfo = vi.fn(async (config: MediaEncodingConfiguration) => ({
      supported: true,
      smooth: true,
      powerEfficient: (config.video as VideoConfiguration).contentType.startsWith('video/H264'),
    }));
    vi.stubGlobal('navigator', {
      ...navigator,
      userAgent:
        'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/150.0.0.0 Safari/537.36',
      hardwareConcurrency: 8,
      maxTouchPoints: 0,
      mediaCapabilities: { encodingInfo },
    });
    localStorage.setItem(
      'cord:quality:v1',
      JSON.stringify({
        default: { resolution: 720, fps: 30 },
        ceiling: { resolution: 1080, fps: 30 },
        settleMs: 4000,
        ...(cameraLayers ? { cameraLayers } : {}),
      }),
    );
    const { media, room } = fixture();
    const local = (room as unknown as { localParticipant: Record<string, unknown> }).localParticipant;
    const setCameraEnabled = vi.fn(async (enabled: boolean, _capture?: unknown, _options?: unknown) => {
      local.isCameraEnabled = enabled;
    });
    local.setCameraEnabled = setCameraEnabled;
    return { media, setCameraEnabled };
  }
  const publishedWith = (call: unknown[] | undefined) =>
    call?.[2] as { videoCodec?: string; simulcast?: boolean; videoSimulcastLayers?: unknown[] } | undefined;

  it('флаг называет Chromium — камера H.264 слоями', async () => {
    const { media, setCameraEnabled } = chromiumCamera(['chromium']);
    try {
      await media.toggle('camera');
      await vi.waitFor(() => expect(setCameraEnabled).toHaveBeenCalled());
      expect(publishedWith(setCameraEnabled.mock.calls[0])).toMatchObject({
        videoCodec: 'h264',
        simulcast: true,
      });
      // Камера по умолчанию — 480p30: одна подпорка 240 на тех же 30 кадрах (`cameraHelpers`).
      expect(publishedWith(setCameraEnabled.mock.calls[0])?.videoSimulcastLayers).toEqual([
        { width: 426, height: 240, encoding: { maxBitrate: 350_000, maxFramerate: 30 } },
      ]);
    } finally {
      media.dispose();
    }
  });

  it('путь уже TCP/TLS — камера одним слоем и с флагом (ревью волны 2, M1)', async () => {
    const { media, setCameraEnabled } = chromiumCamera(['chromium']);
    try {
      media.link.set({ ...unknownLink, ordered: true, path: 'relay-tls' });
      await media.toggle('camera');
      await vi.waitFor(() => expect(setCameraEnabled).toHaveBeenCalled());
      expect(publishedWith(setCameraEnabled.mock.calls[0])).toMatchObject({
        videoCodec: 'h264',
        simulcast: false,
      });
    } finally {
      media.dispose();
    }
  });

  it('флага нет или в нём другой класс — одним слоем, как до волны', async () => {
    for (const flag of [undefined, ['safari', 'mobile']]) {
      const { media, setCameraEnabled } = chromiumCamera(flag);
      try {
        await media.toggle('camera');
        await vi.waitFor(() => expect(setCameraEnabled).toHaveBeenCalled());
        expect(publishedWith(setCameraEnabled.mock.calls[0])).toMatchObject({
          videoCodec: 'h264',
          simulcast: false,
        });
      } finally {
        media.dispose();
        localStorage.clear();
        vi.unstubAllGlobals();
      }
    }
  });
});
