import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { VideoQuality, type AddTrackRequest } from '@livekit/protocol';
import { BackupCodecPolicy, LocalVideoTrack, RemoteVideoTrack, Room, Track, version } from 'livekit-client';
import type { PublishShape } from './codec-policy';
import { SIMULCAST_BACKUP, cameraOptions } from './profiles';
import { CHECKED_SDK } from './start-hint';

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

/**
 * Р-206, `start-hint.ts`. Настоящий `PCTransport` SDK поверх соединения-пустышки, которое ведёт себя, как Chromium: новой
 * секции номер даётся только с описанием, а параметры кодека секция помнит с прошлого раза.
 */
describe('подсказка начальной скорости в описаниях SDK', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  interface Section {
    mid: string | null;
    direction: 'sendonly' | 'recvonly';
    sender: { track: object | null };
    params: string;
  }
  const PARAMS = 'profile-id=0';
  const textOf = (sections: Section[]) =>
    'v=0\r\no=- 1 2 IN IP4 127.0.0.1\r\ns=-\r\nt=0 0\r\n' +
    sections
      .map(
        ({ mid, direction, params }, i) =>
          `m=video 9 UDP/TLS/RTP/SAVPF 98\r\nc=IN IP4 0.0.0.0\r\na=mid:${mid ?? i}\r\na=${direction}\r\n` +
          `${direction === 'sendonly' ? 'a=msid:stream-1 camera-1\r\n' : ''}a=rtpmap:98 VP9/90000\r\na=fmtp:98 ${params}\r\n`,
      )
      .join('');
  /** По секциям: приём или отправка, есть ли подсказка. */
  const seen = (sdp: string) =>
    sdp
      .split(/^(?=m=)/m)
      .slice(1)
      .map(
        (m) => (m.includes('a=recvonly') ? 'приём' : 'отправка') + (/start-bitrate=\d/.test(m) ? ' +' : ' −'),
      );

  /** Камера опубликована, рядом свободная секция приёма; потом добавлена ещё одна — вошёл человек с камерой. */
  async function entry(fixed: boolean) {
    // Своя страница на каждый раз: отказ браузера правка помнит до перезагрузки.
    vi.resetModules();
    const { installStartHint } = await import('./start-hint');
    const applied: string[] = [];
    const answers: string[] = [];
    class Connection extends EventTarget {
      signalingState = 'stable';
      sections: Section[] = [
        { mid: '0', direction: 'recvonly', sender: { track: null }, params: PARAMS },
        { mid: '1', direction: 'sendonly', sender: { track: {} }, params: PARAMS },
      ];
      getTransceivers = () => this.sections;
      createOffer = async () => ({ type: 'offer', sdp: textOf(this.sections) });
      createDataChannel = () => Object.assign(new EventTarget(), { close() {} });
      close() {}
      async setLocalDescription({ sdp }: { sdp: string }) {
        applied.push(sdp);
        for (const [i, text] of [...sdp.matchAll(/a=fmtp:98 (.*)\r/g)].entries()) {
          this.sections[i]!.params = text[1]!;
          this.sections[i]!.mid = String(i);
        }
      }
      async setRemoteDescription({ sdp }: { sdp: string }) {
        answers.push(sdp);
        if (new Set(sdp.match(/a=fmtp:98 .*/g)).size > 1)
          throw new DOMException('codec collision', 'InvalidAccessError');
        this.signalingState = 'stable';
      }
    }
    vi.stubGlobal('RTCPeerConnection', Connection);
    vi.stubGlobal('navigator', { userAgent: fixed ? 'Chrome/153.0.0.0' : 'без правки', onLine: true });
    installStartHint(version);
    const { engine } = new Room();
    const sent: string[] = [];
    let offerId = 0;
    vi.spyOn(engine.client, 'sendOffer').mockImplementation(async (offer, id) => {
      sent.push(offer.sdp!);
      offerId = id;
    });
    await (engine as unknown as { configure(): Promise<void> }).configure();
    const { publisher } = engine.pcManager!;
    publisher.setTrackCodecBitrate({ cid: 'camera-1', codec: 'vp9', maxbr: 960 });
    await publisher.createAndSendOffer();
    const pc = (publisher as unknown as { _pc: Connection })._pc;
    pc.sections.push({ mid: null, direction: 'recvonly', sender: { track: null }, params: PARAMS });
    await publisher.createAndSendOffer();
    await publisher.createAndSendOffer();
    return { applied: applied.map(seen), sent: sent.map(seen), publisher, offerId, answers };
  }

  it('правка сверена с этой версией SDK', () => {
    // Другая версия — правка выключена сама (`installStartHint`), и на входе человека картинки снова замирают. Поднял SDK —
    // сначала тесты ниже: они скажут, нужна ли она ещё и там ли стоит. Нужна — поправь `CHECKED_SDK` и проверь вход
    // вживую (`backlog/journal/2026-12-28-entry-freeze.md`); не нужна — убери `start-hint.ts` и его место в `guard.ts`.
    expect(CHECKED_SDK, 'start-hint.ts: SDK другой версии, правка выключена').toBe(version);
  });

  it('новая секция: SDK снимает подсказку с секций приёма и возвращает со следующим описанием', async () => {
    // Упал — SDK, видимо, исправлен. Смотреть `PCTransport.ts`: `placeholderMidsFromTransceivers`, `conformBundledCodecFmtp`.
    // Правку можно убрать, если в секциях приёма (не в «отправка») вовсе нет подсказки или она не меняется ни разу.
    // Второго мало самому вошедшему: в его первом описании с камерой она появляется, и его картинки замрут раз.
    expect((await entry(false)).applied, 'секции приёма: подсказка пропадает и возвращается').toEqual([
      ['приём +', 'отправка +'],
      ['приём −', 'отправка +', 'приём −'],
      ['приём +', 'отправка +', 'приём +'],
    ]);
  });

  it('с правкой в секциях приёма её нет никогда, а в SFU описание уходит таким же', async () => {
    const [plain, fixed] = [await entry(false), await entry(true)];
    expect(fixed.applied, 'описания идут мимо setLocalDescription соединения?').toEqual([
      ['приём −', 'отправка +'],
      ['приём −', 'отправка +', 'приём −'],
      ['приём −', 'отправка +', 'приём −'],
    ]);
    expect(fixed.sent).toEqual(plain.sent);
  });

  it('браузер отказал правленому ответу SFU — SDK получает ответ, а не ошибку', async () => {
    // Сырой ответ несёт подсказку только у нашей отправки, SDK её разносит по секциям, правка возвращает как было — а две
    // записи у одного номера кодека браузер вправе не взять. Второй заход SDK — тот же сырой ответ: без отступления в
    // `start-hint.ts` вместо встречи вышла бы `NegotiationError`.
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { publisher, offerId, answers } = await entry(true);
    const sdp = textOf([
      { mid: '0', direction: 'sendonly', sender: { track: null }, params: PARAMS },
      {
        mid: '1',
        direction: 'recvonly',
        sender: { track: null },
        params: `${PARAMS};x-google-start-bitrate=864`,
      },
    ]);
    await expect(publisher.setRemoteDescription({ type: 'answer', sdp }, offerId)).resolves.toBe(true);
    expect(answers.map((one) => one.match(/start-bitrate/g)?.length)).toEqual([1, 2]);
    expect(warn).toHaveBeenCalledOnce();
  });
});
