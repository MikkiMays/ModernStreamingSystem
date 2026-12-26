import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  AddTrackRequest,
  ParticipantPermission,
  SimulcastCodec,
  TrackInfo,
  TrackType,
  VideoLayer,
  VideoQuality,
} from '@livekit/protocol';
import { LocalVideoTrack, Room, Track, type LocalTrackPublication } from 'livekit-client';
import { installLayerLabels, labelTwoLayers } from './layer-labels';
import { cameraOptions } from './profiles';

const { LOW, MEDIUM, HIGH } = VideoQuality;

/** Слой камеры 720p, как его объявляет SDK: качество — по rid, размер и битрейт — от кодировщика. */
const SIZES: Record<number, [number, number, number]> = {
  [LOW]: [640, 360, 700_000],
  [MEDIUM]: [1280, 720, 1_500_000],
  [HIGH]: [1920, 1080, 3_000_000],
};
const layer = (quality: VideoQuality) => {
  const [width, height, bitrate] = SIZES[quality]!;
  return new VideoLayer({ quality, width, height, bitrate });
};
const video = (...qualities: VideoQuality[]) =>
  new AddTrackRequest({ cid: 'camera-1', type: TrackType.VIDEO, layers: qualities.map(layer) });
const qualities = (of: { layers: VideoLayer[] }) => of.layers.map((l) => l.quality);

describe('верхний из двух слоёв объявляется HIGH', () => {
  // Правило читает запрос по форме и по числам: протокол — не прямая зависимость веба.
  it('числа перечислений — те, что в протоколе LiveKit', () => {
    expect([LOW, MEDIUM, HIGH, VideoQuality.OFF]).toEqual([0, 1, 2, 3]);
    expect([TrackType.AUDIO, TrackType.VIDEO, TrackType.DATA]).toEqual([0, 1, 2]);
  });

  it('LOW и MEDIUM — LOW и HIGH', () => {
    const request = video(LOW, MEDIUM);
    expect(labelTwoLayers(request)).toBe(true);
    expect(qualities(request)).toEqual([LOW, HIGH]);
  });

  it('K-SVC `L2T3_KEY` объявляет слои сверху вниз — меняется тот же слой, а не то же место', () => {
    const request = video(MEDIUM, LOW);
    expect(labelTwoLayers(request)).toBe(true);
    expect(qualities(request)).toEqual([HIGH, LOW]);
  });

  it('размеры и битрейт слоёв остаются', () => {
    const request = video(LOW, MEDIUM);
    labelTwoLayers(request);
    expect(request.layers.map((l) => [l.width, l.height, l.bitrate])).toEqual([
      [640, 360, 700_000],
      [1280, 720, 1_500_000],
    ]);
  });

  it.each([
    ['три слоя', [LOW, MEDIUM, HIGH]],
    ['один слой HIGH', [HIGH]],
    ['один слой LOW', [LOW]],
    ['один слой MEDIUM', [MEDIUM]],
    ['LOW и HIGH', [LOW, HIGH]],
    ['MEDIUM и HIGH', [MEDIUM, HIGH]],
    ['два слоя MEDIUM', [MEDIUM, MEDIUM]],
    ['без слоёв', []],
  ])('%s — запрос тот же до байта', (_, set) => {
    const request = video(...set);
    const before = request.toBinary();
    expect(labelTwoLayers(request)).toBe(false);
    expect(request.toBinary()).toEqual(before);
  });

  it('второй раз менять нечего', () => {
    const request = video(LOW, MEDIUM);
    labelTwoLayers(request);
    const once = request.toBinary();
    expect(labelTwoLayers(request)).toBe(false);
    expect(request.toBinary()).toEqual(once);
  });

  it('обычная публикация: размечены и слои записи основного кодека, а запасной без слоёв остаётся пустым', () => {
    const request = video(LOW, MEDIUM);
    request.simulcastCodecs = [
      new SimulcastCodec({ codec: 'av1', cid: 'camera-1', layers: [layer(LOW), layer(MEDIUM)] }),
      new SimulcastCodec({ codec: 'h264', cid: '' }),
    ];
    expect(labelTwoLayers(request)).toBe(true);
    expect(request.simulcastCodecs.map(qualities)).toEqual([[LOW, HIGH], []]);
  });

  it('запрос копии запасного кодека: слои — в записи кодека', () => {
    const request = new AddTrackRequest({
      cid: 'copy-1',
      sid: 'TR_1',
      type: TrackType.VIDEO,
      simulcastCodecs: [{ codec: 'h264', cid: 'copy-1', layers: [layer(LOW), layer(MEDIUM)] }],
    });
    expect(labelTwoLayers(request)).toBe(true);
    expect(qualities(request.simulcastCodecs[0]!)).toEqual([LOW, HIGH]);
  });

  // Так копию отправляет SDK (`room/video/publisher.ts`): один набор слоёв и в запросе, и в записи кодека.
  it('общий набор слоёв у запроса и записи кодека размечается один раз', () => {
    const layers = [layer(LOW), layer(MEDIUM)];
    const request = new AddTrackRequest({ type: TrackType.VIDEO, sid: 'TR_1', layers });
    request.simulcastCodecs = [new SimulcastCodec({ codec: 'h264', cid: 'copy-1', layers })];
    expect(labelTwoLayers(request)).toBe(true);
    expect(qualities(request)).toEqual([LOW, HIGH]);
    expect(qualities(request.simulcastCodecs[0]!)).toEqual([LOW, HIGH]);
  });

  it('звук не трогается', () => {
    const request = new AddTrackRequest({ type: TrackType.AUDIO, layers: [layer(LOW), layer(MEDIUM)] });
    expect(labelTwoLayers(request)).toBe(false);
    expect(qualities(request)).toEqual([LOW, MEDIUM]);
  });
});

describe('разметка на отправке запроса дорожки', () => {
  /** Прототип клиента сигналинга: класс SDK наружу не отдаёт. */
  const signalPrototype = () =>
    Object.getPrototypeOf(new Room().engine.client) as {
      sendAddTrack: (request: AddTrackRequest) => unknown;
    };
  /** Что ушло бы в сокет: исходный метод подменён до установки перехвата. */
  const sent = vi.fn(async (_request: AddTrackRequest) => {});
  let undo = () => {};

  beforeEach(() => {
    // jsdom без WebRTC: дорожкам SDK нужны сами конструкторы.
    vi.stubGlobal('MediaStream', class {});
    vi.stubGlobal('MediaStreamTrack', class {});
    const prototype = signalPrototype();
    const before = Object.getOwnPropertyDescriptors(prototype);
    undo = () => {
      for (const key of Reflect.ownKeys(prototype))
        if (!(key in before)) Reflect.deleteProperty(prototype, key);
      Object.defineProperties(prototype, before);
    };
    prototype.sendAddTrack = sent;
  });
  afterEach(() => {
    undo();
    sent.mockClear();
    vi.unstubAllGlobals();
  });

  it('в исходный метод приходит LOW и HIGH — с тем же `this`', () => {
    const room = new Room();
    expect(installLayerLabels(room)).toBe(true);
    void room.engine.client.sendAddTrack(video(LOW, MEDIUM));
    expect(qualities(sent.mock.calls[0]![0])).toEqual([LOW, HIGH]);
    expect(sent.mock.contexts[0]).toBe(room.engine.client);
  });

  it('вторая установка ничего не оборачивает: один запрос — одна отправка', () => {
    const room = new Room();
    installLayerLabels(room);
    const once = room.engine.client.sendAddTrack;
    expect(installLayerLabels(room)).toBe(true);
    expect(room.engine.client.sendAddTrack).toBe(once);
    void room.engine.client.sendAddTrack(video(LOW, MEDIUM));
    expect(sent).toHaveBeenCalledOnce();
  });

  // Движок пересоздаётся после отключения и полного переподключения — клиент у него новый.
  it('клиент нового движка и новой комнаты размечает тоже', () => {
    installLayerLabels(new Room());
    void new Room().engine.client.sendAddTrack(video(LOW, MEDIUM));
    expect(qualities(sent.mock.calls[0]![0])).toEqual([LOW, HIGH]);
  });

  it('ответ исходного метода возвращается тем же объектом', () => {
    const answer = Promise.resolve();
    sent.mockReturnValueOnce(answer);
    const { client } = new Room().engine;
    installLayerLabels(new Room());
    expect(client.sendAddTrack(video(LOW, MEDIUM))).toBe(answer);
  });

  it('исходный метод получает все аргументы, а не один запрос', () => {
    const { client } = new Room().engine;
    installLayerLabels(new Room());
    const request = video(LOW, MEDIUM);
    (client.sendAddTrack as (...args: unknown[]) => unknown)(request, 'второй', 3);
    expect(sent.mock.calls).toEqual([[request, 'второй', 3]]);
  });

  // Без разметки не увидит камеру один зритель, а исключение отсюда не дало бы её опубликовать никому.
  it('разметка упала — запрос уходит как есть, в журнале одна строка на страницу', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      installLayerLabels(new Room());
      const { client } = new Room().engine;
      const broken = () =>
        ({ type: TrackType.VIDEO, layers: [layer(LOW), layer(MEDIUM)] }) as AddTrackRequest;
      const first = broken();
      expect(() => void client.sendAddTrack(first)).not.toThrow();
      expect(sent).toHaveBeenCalledOnce();
      expect(sent.mock.calls[0]![0]).toBe(first);
      expect(sent.mock.contexts[0]).toBe(client);
      expect(warn).toHaveBeenCalledOnce();
      expect(warn).toHaveBeenCalledWith(expect.stringMatching(/^\[cord\] /), expect.any(TypeError));

      void new Room().engine.client.sendAddTrack(broken());
      expect(sent).toHaveBeenCalledTimes(2);
      expect(warn).toHaveBeenCalledOnce();
    } finally {
      warn.mockRestore();
    }
  });

  it('само правило исключений не глотает: защита — в перехвате', () => {
    expect(() => labelTwoLayers({ type: TrackType.VIDEO, layers: [] } as never)).toThrow(TypeError);
  });

  it.each([
    ['метода нет', { engine: { client: {} } }],
    ['клиента нет', { engine: {} }],
    ['движка нет', {}],
  ])('%s — `false`, без исключения', (_, room) => {
    expect(installLayerLabels(room as unknown as Room)).toBe(false);
  });

  /**
   * Дороги, которыми SDK отправляет запрос дорожки видео: каждая — настоящим кодом SDK 2.26.3, заглушены только
   * соединение и сокет. Четвёртая — запрос внутри JOIN — идёт мимо `sendAddTrack`, но камеру с копией другого кодека
   * SDK туда не кладёт, а без копии нет и дефекта (`sdk-internals.test.ts`).
   */
  describe('каждой дорогой SDK', () => {
    /** Движок «на связи»: сервер принимает дорожку сразу. */
    function connected() {
      const room = new Room({ dynacast: true });
      installLayerLabels(room);
      const engine = room.engine as unknown as {
        _isClosed: boolean;
        pendingTrackResolvers: Record<string, { resolve(info: unknown): void }>;
        [key: string]: unknown;
      };
      engine._isClosed = false;
      sent.mockImplementation(async (request) =>
        queueMicrotask(() =>
          engine.pendingTrackResolvers[request.cid]?.resolve(new TrackInfo({ sid: 'TR_1' })),
        ),
      );
      return { room, engine };
    }
    const media = (id: string): MediaStreamTrack =>
      ({
        id,
        kind: 'video',
        readyState: 'live',
        getSettings: () => ({ width: 854, height: 480 }),
        getConstraints: () => ({}),
        addEventListener() {},
        removeEventListener() {},
        stop() {},
        clone: () => media('copy-1'),
      }) as unknown as MediaStreamTrack;

    it('обычная публикация на связи (`LocalParticipant.publishTrack`)', async () => {
      const { room, engine } = connected();
      // `SignalConnectionState.CONNECTED`: перечисление SDK наружу не отдаёт. Иначе публикация ушла бы готовить JOIN.
      vi.spyOn(room.engine.client, 'currentState', 'get').mockReturnValue(1);
      room.localParticipant.setPermissions(new ParticipantPermission({ canPublish: true }));
      Object.assign(engine, {
        createSender: async () => ({ getParameters: () => ({ encodings: [] }) }),
        negotiate: async () => {},
        pcManager: { publisher: { setTrackCodecBitrate() {} } },
      });
      const track = new LocalVideoTrack(media('camera-1'), undefined, true);
      const published = room.localParticipant.publishTrack(track, {
        ...cameraOptions({ resolution: 480, fps: 30 }, { codec: 'h264', simulcast: true, backup: 'vp8' }),
        source: Track.Source.Camera,
      });
      await vi.waitFor(() => expect(sent).toHaveBeenCalledOnce());
      await published;
      track.stopMonitor();
      const request = sent.mock.calls[0]![0];
      expect(request.cid).toBe('camera-1');
      expect(request.layers.map((l) => [l.quality, l.height])).toEqual([
        [LOW, 240],
        [HIGH, 480],
      ]);
      expect(request.simulcastCodecs.map((c) => c.codec)).toEqual(['h264', 'vp8']);
    });

    it('подготовленная публикация на связи (`reserveSenders`)', async () => {
      const { room, engine } = connected();
      vi.stubGlobal('RTCRtpSender', { getCapabilities: () => ({ codecs: [{ mimeType: 'video/H264' }] }) });
      vi.stubGlobal(
        'MediaStream',
        class {
          id = 'stream-1';
        },
      );
      const plan = room.localParticipant.preparePublication(
        {
          source: Track.Source.Camera,
          format: { width: 848, height: 480 },
          publishOptions: { videoCodec: 'h264', simulcast: true, backupCodec: false },
        },
        () => {},
      );
      expect(qualities(plan.request)).toEqual([LOW, MEDIUM]);
      Object.assign(engine, {
        preparedPublications: [plan],
        canReserve: true,
        initialOfferId: 1,
        negotiate: async () => {},
        pcManager: {
          addPublisherTransceiverOfKind: async () => ({ setCodecPreferences() {}, stop() {} }),
          publisher: {
            latestAcknowledgedOfferId: 1,
            reserveSender() {},
            releaseSender() {},
            setTrackCodecBitrate() {},
            createProbeOffer: async () =>
              'v=0\r\nm=video 9 UDP/TLS/RTP/SAVPF 96\r\na=msid:stream-1 camera-1\r\n',
          },
        },
      });
      await room.engine.reservePublications();
      expect(sent).toHaveBeenCalledOnce();
      expect(sent.mock.calls[0]![0].cid).toBe('camera-1');
      expect(qualities(sent.mock.calls[0]![0])).toEqual([LOW, HIGH]);
      expect(qualities(sent.mock.calls[0]![0].simulcastCodecs[0]!)).toEqual([LOW, HIGH]);
    });

    it('копия запасного кодека (`publishAdditionalCodecForTrack`, запрос с `sid`)', async () => {
      const { room, engine } = connected();
      const track = new LocalVideoTrack(media('camera-1'), undefined, true);
      track.source = Track.Source.Camera;
      track.sid = 'TR_1';
      room.localParticipant.trackPublications.set('TR_1', { track } as unknown as LocalTrackPublication);
      Object.assign(engine, { createSimulcastSender: async () => {}, negotiate: async () => {} });
      await room.localParticipant.publishAdditionalCodecForTrack(track, 'h264', {
        videoCodec: 'av1',
        simulcast: true,
        backupCodec: { codec: 'h264', encoding: { maxBitrate: 1_200_000, maxFramerate: 30 } },
      });
      const request = sent.mock.calls[0]![0];
      expect([request.sid, request.cid]).toEqual(['TR_1', 'copy-1']);
      expect(qualities(request)).toEqual([LOW, HIGH]);
      expect(request.simulcastCodecs.map((c) => [c.codec, qualities(c)])).toEqual([['h264', [LOW, HIGH]]]);
    });
  });
});
