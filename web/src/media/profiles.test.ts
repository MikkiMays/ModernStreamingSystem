import { afterEach, describe, expect, it, vi } from 'vitest';
import { BackupCodecPolicy } from 'livekit-client';
import type { PublishShape } from './codec-policy';
import {
  cameraCapture,
  cameraHelpers,
  cameraOptions,
  captureConstraints,
  defaultScreenMode,
  fitSource,
  forcedCameraConstraints,
  cameraRateSatisfied,
  type ScreenProfile,
  modeOf,
  policyLevel,
  policySourceOf,
  screenFps,
  screenHint,
  screenOptions,
  SHARP_MAX_FPS,
  SIMULCAST_BACKUP,
  targetBitrate,
} from './profiles';

/** Формы публикации так, как их отдаёт `codec-policy.ts`. */
const av1: PublishShape = { codec: 'av1', scalabilityMode: 'L1T3', simulcast: false, backup: 'h264' };
const vp9: PublishShape = { codec: 'vp9', scalabilityMode: 'L1T3', simulcast: false, backup: 'h264' };
const h264: PublishShape = { codec: 'h264', simulcast: false, backup: 'vp8' };
const vp8: PublishShape = { codec: 'vp8', simulcast: false, backup: false };

describe('screen profiles', () => {
  it('preserves portrait, ultrawide and conventional source geometry', () => {
    expect(fitSource(1080, 1920, 720)).toEqual({ width: 720, height: 1280 });
    expect(fitSource(5120, 1440, 1440)).toEqual({ width: 2560, height: 720 });
    expect(fitSource(3840, 2160, 1440)).toEqual({ width: 2560, height: 1440 });
    expect(fitSource(640, 480, 1080)).toEqual({ width: 640, height: 480 });
  });
  /**
   * Выбранное — нижняя граница (R91, X10): один слой, screencast-режим, разрешение никогда не
   * понижается ни нашим кодом, ни браузером. Зритель со слабым каналом получает меньше кадров того
   * же размера — временные слои у VP9/AV1.
   */
  it('отдаёт выбранный уровень одним слоем без понижения разрешения', () => {
    const options = screenOptions({ resolution: 1440, fps: 60, mode: 'smooth' }, av1);
    expect(options.screenShareEncoding?.maxBitrate).toBe(16000000);
    expect(options.screenShareEncoding?.maxFramerate).toBe(60);
    expect(options.screenShareEncoding?.priority).toBe('high');
    expect(options.backupCodec).toEqual({ codec: 'h264' });
    // Запасной — рядом, а не вместо: один зритель без AV1 не переводит комнату на H.264 (Р-47).
    expect(options.backupCodecPolicy).toBe(BackupCodecPolicy.SIMULCAST);
    expect(options.simulcast).toBe(false);
    expect(options.screenShareSimulcastLayers).toBeUndefined();
    expect(options.degradationPreference).toBe('maintain-resolution');
    expect(options.scalabilityMode).toBe('L1T3');
    expect(screenHint).toBe('detail');
  });

  it('режим «чёткость» платит полосой за кадр, а не за частоту; «плавность» — за частоту (R95)', () => {
    expect(targetBitrate({ resolution: 1080, fps: 60, mode: 'sharp' })).toBe(4000000);
    expect(targetBitrate({ resolution: 1080, fps: 15, mode: 'sharp' })).toBe(4000000);
    expect(targetBitrate({ resolution: 1440, fps: 30, mode: 'sharp' })).toBe(6000000);
    expect(targetBitrate({ resolution: 1080, fps: 60, mode: 'smooth' })).toBe(10000000);
    // Без режима — «чёткость» (Р-84): полоса кадра, а не частоты.
    expect(targetBitrate({ resolution: 1080, fps: 60 })).toBe(4000000);
    expect(modeOf({ mode: undefined })).toBe('sharp');
    expect(modeOf({ mode: 'sharp' })).toBe('sharp');
    // Оба режима — screencast и без понижения разрешения: разница только в полосе и кодеке.
    for (const mode of ['sharp', 'smooth'] as const) {
      const options = screenOptions({ resolution: 1080, fps: 30, mode }, vp9);
      expect(options.degradationPreference).toBe('maintain-resolution');
      expect(options.simulcast).toBe(false);
    }
    expect(
      screenOptions({ resolution: 1080, fps: 30, mode: 'sharp' }, vp9).screenShareEncoding?.maxBitrate,
    ).toBe(4000000);
  });

  it('захват просит выбранный кадр как ideal и частоту как потолок', () => {
    expect(captureConstraints({ resolution: 1440, fps: 60, mode: 'smooth' })).toEqual({
      width: { ideal: 2560 },
      height: { ideal: 1440 },
      frameRate: { ideal: 60, max: 60 },
    });
  });

  /**
   * «Как в Meet» (R184, Р-84): кто режим не выбирал — показывает в «Чёткости». «Плавность» — только
   * явный выбор; запись без режима — не выбор, и старое умолчание «плавность» к ней не применяется.
   */
  it('режим по умолчанию — «Чёткость»; «Плавность» — только явно', () => {
    expect(defaultScreenMode).toBe('sharp');
    expect(modeOf({})).toBe('sharp');
    expect(modeOf({ mode: undefined })).toBe('sharp');
    expect(modeOf({ mode: 'smooth' })).toBe('smooth');
    expect(policySourceOf('screen', {})).toBe('screen-sharp');
    expect(policySourceOf('screen', { mode: 'smooth' })).toBe('screen-smooth');
  });

  /**
   * «Чёткость» платит частотой за чёткость: не больше 15 кадров — у каждого кадра вдвое-вчетверо
   * больше бит при той же полосе, текст читается и при прокрутке; программные AV1/VP9 посильны
   * машине с меньшим числом ядер. Выбранная частота остаётся потолком «Плавности».
   */
  it('«Чёткость» — не больше 15 кадров: захват, кодировщик и вопрос кодировщику — об одном', () => {
    expect(SHARP_MAX_FPS).toBe(15);
    expect(screenFps({ fps: 30 })).toBe(15);
    expect(screenFps({ fps: 60, mode: 'sharp' })).toBe(15);
    expect(screenFps({ fps: 15, mode: 'sharp' })).toBe(15);
    expect(screenFps({ fps: 60, mode: 'smooth' })).toBe(60);
    expect(captureConstraints({ resolution: 1080, fps: 30 }).frameRate).toEqual({ ideal: 15, max: 15 });
    expect(captureConstraints({ resolution: 1080, fps: 60, mode: 'smooth' }).frameRate).toEqual({
      ideal: 60,
      max: 60,
    });
    expect(screenOptions({ resolution: 1080, fps: 30 }, av1).screenShareEncoding).toMatchObject({
      maxBitrate: 4000000,
      maxFramerate: 15,
    });
    expect(
      screenOptions({ resolution: 1080, fps: 30, mode: 'smooth' }, av1).screenShareEncoding,
    ).toMatchObject({ maxBitrate: 6000000, maxFramerate: 30 });
    expect(policyLevel('screen', { resolution: 1080, fps: 60 })).toEqual({
      width: 1920,
      height: 1080,
      fps: 15,
      bitrate: 4000000,
    });
    // Камере потолок «Чёткости» не писан: у неё режима показа нет.
    expect(policyLevel('camera', { resolution: 720, fps: 30 }).fps).toBe(30);
  });

  it('у H.264 и VP8 временных слоёв не просит, но и разрешение не трогает', () => {
    for (const shape of [h264, vp8]) {
      const options = screenOptions({ resolution: 1080, fps: 30 }, shape);
      expect(options.scalabilityMode).toBeUndefined();
      expect(options.simulcast).toBe(false);
      expect(options.degradationPreference).toBe('maintain-resolution');
    }
    // У H.264 запасной — VP8 для зрителя без H.264; у VP8 запасного нет.
    expect(screenOptions({ resolution: 1080, fps: 30 }, h264).backupCodec).toEqual({ codec: 'vp8' });
    expect(screenOptions({ resolution: 1080, fps: 30 }, vp8).backupCodec).toBe(false);
    expect(screenOptions({ resolution: 1080, fps: 30 }, vp8).backupCodecPolicy).toBeUndefined();
  });

  /**
   * Подпорок у камеры нет: с ними слой выбирал сервер, и портрет телефона уходил компьютеру
   * подпоркой 360p на 15 кадров при выставленных 720p30.
   */
  it('камера отдаёт один слой — выбранный, временные слои только у VP9/AV1', () => {
    const camera = cameraOptions({ resolution: 1080, fps: 30 }, h264);
    expect(camera.simulcast).toBe(false);
    expect(camera.videoSimulcastLayers).toBeUndefined();
    expect(camera.scalabilityMode).toBeUndefined();
    expect(camera.videoEncoding).toEqual({ maxBitrate: 4500000, maxFramerate: 30 });
    const svc = cameraOptions({ resolution: 720, fps: 30 }, vp9);
    // Полоса — под кодек (R193): то же качество новому кодеку обходится дешевле.
    expect(svc.videoEncoding?.maxBitrate).toBe(2000000);
    expect(cameraOptions({ resolution: 720, fps: 30 }, h264).videoEncoding?.maxBitrate).toBe(2500000);
    expect(svc.scalabilityMode).toBe('L1T3');
    // Запасной кодек — по той же таблице, а не по пресету LiveKit (R193).
    expect(svc.backupCodec).toEqual({ codec: 'h264', encoding: { maxBitrate: 2500000, maxFramerate: 30 } });
    expect(svc.backupCodecPolicy).toBe(BackupCodecPolicy.SIMULCAST);
  });

  it('слои — ровно те, что решила политика: simulcast клиента Windows, K-SVC только программному (Р-47)', () => {
    const layered = cameraOptions({ resolution: 720, fps: 30 }, { ...h264, simulcast: true });
    expect(layered.simulcast).toBe(true);
    expect(layered.scalabilityMode).toBeUndefined();
    const ksvc = cameraOptions({ resolution: 720, fps: 30 }, { ...vp9, scalabilityMode: 'L3T3_KEY' });
    expect(ksvc).toMatchObject({ scalabilityMode: 'L3T3_KEY', simulcast: false });
    const rid = screenOptions({ resolution: 1080, fps: 60 }, { ...av1, simulcast: true });
    expect(rid).toMatchObject({ scalabilityMode: 'L1T3', simulcast: true });
    expect(
      cameraOptions({ resolution: 720, fps: 30 }, { codec: 'h265', simulcast: false, backup: 'h264' }),
    ).toMatchObject({ videoCodec: 'h265', simulcast: false, backupCodec: { codec: 'h264' } });
  });

  it('уровень для вопроса кодировщику — тот, что пойдёт в сеть', () => {
    expect(policyLevel('camera', { resolution: 480, fps: 30 })).toEqual({
      width: 854,
      height: 480,
      fps: 30,
      bitrate: 1200000,
    });
    expect(policyLevel('screen', { resolution: 1080, fps: 60, mode: 'smooth' })).toEqual({
      width: 1920,
      height: 1080,
      fps: 60,
      bitrate: 10000000,
    });
    // У камеры режима показа нет: «чёткость», оставшаяся в записи, полосу камеры не меняет.
    expect(policyLevel('camera', { resolution: 720, fps: 30, mode: 'sharp' }).bitrate).toBe(2500000);
    expect(policySourceOf('screen', { mode: 'sharp' })).toBe('screen-sharp');
    expect(policySourceOf('screen', {})).toBe('screen-sharp');
    expect(policySourceOf('camera', { mode: 'sharp' })).toBe('camera');
  });

  /** «Авто» нет: любой уровень — выбранный, и держит размер кадра, а не торгуется им. */
  it('публикует выбранное сразу и держит кадр у экрана и у камеры', () => {
    const screen = screenOptions({ resolution: 720, fps: 30, mode: 'smooth' }, vp8);
    expect(screen.screenShareEncoding).toMatchObject({ maxBitrate: 3000000, maxFramerate: 30 });
    expect(screen.degradationPreference).toBe('maintain-resolution');
    const camera = cameraOptions({ resolution: 720, fps: 30 });
    expect(camera.videoEncoding).toEqual({ maxBitrate: 2500000, maxFramerate: 30 });
    // Выбранный кадр с первого кадра (R192); перегрузку снимает `camera-load.ts`, канал кадр не трогает.
    expect(camera.degradationPreference).toBe('maintain-resolution');
    expect(camera.simulcast).toBe(false);
  });

  /**
   * Частоту нельзя задать сверху: и `maxFramerate`, и битрейт только ограничивают. Камера,
   * которая в полумраке удлиняет выдержку, укладывается в любой такой предел — и отдаёт
   * двадцать кадров там, где просили тридцать. Нижнюю границу задаёт только `min`.
   */
  it('выбранную частоту требует', () => {
    const asked = forcedCameraConstraints({ resolution: 1080, fps: 60 });
    expect(asked[0]).toEqual({
      width: { min: 1920, ideal: 1920 },
      height: { min: 1080, ideal: 1080 },
      frameRate: { min: 60, ideal: 60 },
    });
  });

  /**
   * Камера, умеющая 60 кадров только в 720p, обязана отдать выбранные 1080p, а не подменить
   * их частотой: «Качество» в списке стоит выше «Плавности», и жёстким остаётся именно кадр.
   */
  it('уступает частотой, а не размером кадра', () => {
    const asked = forcedCameraConstraints({ resolution: 1080, fps: 60 });
    expect(asked.map((step) => step.frameRate)).toEqual([
      { min: 60, ideal: 60 },
      { ideal: 60 },
      { ideal: 60 },
    ]);
    // Кадр держится жёстко ровно до последней просьбы — той, где отпущено всё.
    expect(asked.slice(0, 2).every((step) => 'min' in (step.width as { min?: number }))).toBe(true);
    expect(asked.at(-1)!.width).toEqual({ ideal: 1920 });
  });

  /** Просить больше, чем устройство умеет, — это отказ вместо картинки. */
  it('не требует у камеры того, чего она о себе не заявляла', () => {
    const modest = forcedCameraConstraints({ resolution: 1440, fps: 60 }, {
      width: { max: 1280 },
      height: { max: 720 },
      frameRate: { max: 30 },
    } as MediaTrackCapabilities);
    expect(modest[0]).toEqual({
      width: { min: 1280, ideal: 1280 },
      height: { min: 720, ideal: 720 },
      frameRate: { min: 30, ideal: 30 },
    });
  });
});

describe('cameraRateSatisfied (R189)', () => {
  it('камера уже отдаёт выбранный кадр и частоту — лестницу `min` не трогаем; недобор — трогаем', () => {
    const profile: ScreenProfile = { resolution: 720, fps: 30 };
    expect(cameraRateSatisfied({ width: 1280, height: 720, frameRate: 30 }, profile)).toBe(true);
    expect(cameraRateSatisfied({ width: 720, height: 1280, frameRate: 29.97 }, profile)).toBe(true);
    expect(cameraRateSatisfied({ width: 1280, height: 720, frameRate: 24 }, profile)).toBe(false);
    expect(cameraRateSatisfied({ width: 640, height: 480, frameRate: 30 }, profile)).toBe(false);
    expect(cameraRateSatisfied(undefined, profile)).toBe(false);
    // Камера умеет меньше, чем просят: её потолок и есть «выбранное».
    expect(
      cameraRateSatisfied({ width: 1280, height: 720, frameRate: 30 }, { resolution: 1080, fps: 60 }, {
        height: { max: 720 },
        frameRate: { max: 30 },
      } as MediaTrackCapabilities),
    ).toBe(true);
  });
});

describe('cameraCapture — зум (R36)', () => {
  const pointer = (coarse: boolean) =>
    vi.stubGlobal('matchMedia', (query: string) => ({ matches: coarse && query === '(pointer: coarse)' }));
  afterEach(() => vi.unstubAllGlobals());
  const profile = { resolution: 720, fps: 30 } as Parameters<typeof cameraCapture>[0];

  it('у телефона просит зум: без просьбы Chromium на Android его не отдаёт', () => {
    pointer(true);
    expect(cameraCapture(profile)).toMatchObject({ zoom: true });
  });

  it('у компьютера не просит: у PTZ-камеры это отдельный вопрос о разрешении', () => {
    pointer(false);
    expect(cameraCapture(profile)).not.toHaveProperty('zoom');
  });
});

it('политика запасного кодека — то же число, что BackupCodecPolicy.SIMULCAST в SDK', () => {
  // Своё число вместо значения из SDK держит livekit-client вне загрузки главной (profiles читают настройки).
  expect(SIMULCAST_BACKUP).toBe(BackupCodecPolicy.SIMULCAST);
});

/**
 * Как LiveKit превращает опции камеры в слои отправителя — его же функцией из исходника пакета (в точки входа
 * она не вынесена). Так тест сверяет не наши ожидания о LiveKit, а сам LiveKit той версии, что стоит.
 */
async function sdkEncodings(width: number, height: number, options: unknown) {
  const path = '../../node_modules/livekit-client/src/room/participant/publishUtils.ts';
  const sdk = (await import(/* @vite-ignore */ path)) as {
    computeVideoEncodings: (screen: boolean, w: number, h: number, o: unknown) => RTCRtpEncodingParameters[];
  };
  return sdk.computeVideoEncodings(false, width, height, options);
}

describe('подпорки камеры по короткой стороне (Р-32 → медиа-волна 2)', () => {
  it('720p30: подпорки 180 и 360 с той же частотой, битрейт — как у libwebrtc', () => {
    expect(cameraHelpers({ resolution: 720, fps: 30 })).toEqual([
      { width: 320, height: 180, encoding: { maxBitrate: 200_000, maxFramerate: 30 } },
      { width: 640, height: 360, encoding: { maxBitrate: 700_000, maxFramerate: 30 } },
    ]);
  });

  it('480p30 — одна подпорка 240: две LiveKit берёт только при длинной стороне от 960', () => {
    expect(cameraHelpers({ resolution: 480, fps: 30 })).toEqual([
      { width: 426, height: 240, encoding: { maxBitrate: 350_000, maxFramerate: 30 } },
    ]);
  });

  it('15 кадров — подпорки тоже 15, битрейт ×0,6', () => {
    expect(cameraHelpers({ resolution: 720, fps: 15 }).map((p) => p.encoding)).toEqual([
      { maxBitrate: 120_000, maxFramerate: 15 },
      { maxBitrate: 420_000, maxFramerate: 15 },
    ]);
  });

  it('подпорки — только когда политика решила слои', () => {
    expect(cameraOptions({ resolution: 720, fps: 30 }, h264).videoSimulcastLayers).toBeUndefined();
    expect(
      cameraOptions({ resolution: 720, fps: 30 }, { ...h264, simulcast: true }).videoSimulcastLayers,
    ).toEqual(cameraHelpers({ resolution: 720, fps: 30 }));
  });

  it('LiveKit делит кадр по короткой стороне: ноутбук 720p — 180/360/720, все по 30 кадров', async () => {
    const layers = await sdkEncodings(
      1280,
      720,
      cameraOptions({ resolution: 720, fps: 30 }, { ...h264, simulcast: true }),
    );
    expect(layers.map((e) => [e.rid, e.scaleResolutionDownBy, e.maxBitrate, e.maxFramerate])).toEqual([
      ['q', 4, 200_000, 30],
      ['h', 2, 700_000, 30],
      ['f', 1, 2_500_000, 30],
    ]);
  });

  it('телефон стоя 480×854 — подпорка 240×427 и полный кадр, а не «360p15» по высоте', async () => {
    const layers = await sdkEncodings(
      480,
      854,
      cameraOptions({ resolution: 480, fps: 30 }, { ...h264, simulcast: true }),
    );
    expect(layers.map((e) => [e.rid, e.scaleResolutionDownBy, e.maxFramerate])).toEqual([
      ['q', 2, 30],
      ['h', 1, 30],
    ]);
  });

  it('VP9/AV1 по rid: у каждого слоя свой L1T3; запасной H.264 — те же подпорки', async () => {
    const options = cameraOptions({ resolution: 720, fps: 30 }, { ...av1, simulcast: true });
    const layers = await sdkEncodings(1280, 720, options);
    expect(layers.map((e) => (e as { scalabilityMode?: string }).scalabilityMode)).toEqual(['L1T3', 'L1T3']);
    const backup = await sdkEncodings(1280, 720, {
      ...options,
      videoCodec: 'h264',
      scalabilityMode: undefined,
      videoEncoding: (options.backupCodec as { encoding: unknown }).encoding,
    });
    expect(backup.map((e) => [e.scaleResolutionDownBy, e.maxBitrate])).toEqual([
      [2, 700_000],
      [1, 2_500_000],
    ]);
  });
});

describe('VP9/AV1 по rid — два слоя, не три (ревью волны 2, H1)', () => {
  it('камера VP9/AV1 слоями — одна подпорка (половина кадра): у каждого слоя по rid своя сессия кодировщика', () => {
    expect(
      cameraOptions({ resolution: 720, fps: 30 }, { ...av1, simulcast: true }).videoSimulcastLayers,
    ).toEqual([{ width: 640, height: 360, encoding: { maxBitrate: 700_000, maxFramerate: 30 } }]);
    // H.264 — как было: две подпорки.
    expect(
      cameraOptions({ resolution: 720, fps: 30 }, { ...h264, simulcast: true }).videoSimulcastLayers,
    ).toHaveLength(2);
  });

  it('LiveKit публикует VP9/AV1 по rid двумя слоями: q — 360p, h — 720p; копия H.264 — тоже двумя', async () => {
    const options = cameraOptions({ resolution: 720, fps: 30 }, { ...av1, simulcast: true });
    const layers = await sdkEncodings(1280, 720, options);
    expect(layers.map((e) => [e.rid, e.scaleResolutionDownBy])).toEqual([
      ['q', 2],
      ['h', 1],
    ]);
    const backup = await sdkEncodings(1280, 720, {
      ...options,
      videoCodec: 'h264',
      scalabilityMode: undefined,
      videoEncoding: (options.backupCodec as { encoding: unknown }).encoding,
    });
    expect(backup).toHaveLength(2);
  });
});

describe('подпорки — от короткой стороны захвата, если она меньше уровня (ревью волны 2, L6)', () => {
  it('веб-камера 640×480 при выбранных 720p — подпорка 240 (половина кадра), а не 180 и 360 от 720', () => {
    expect(cameraHelpers({ resolution: 720, fps: 30 }, 480)).toEqual(
      cameraHelpers({ resolution: 480, fps: 30 }),
    );
    expect(
      cameraOptions({ resolution: 720, fps: 30 }, { ...h264, simulcast: true }, 480).videoSimulcastLayers,
    ).toEqual([{ width: 426, height: 240, encoding: { maxBitrate: 350_000, maxFramerate: 30 } }]);
  });

  it('нестандартный захват 800×600 — подпорка 300, битрейт между 270 и 360 по таблице', () => {
    expect(cameraHelpers({ resolution: 720, fps: 30 }, 600)).toEqual([
      { width: 533, height: 300, encoding: { maxBitrate: 533_333, maxFramerate: 30 } },
    ]);
  });

  it('захват крупнее уровня или неизвестен — от уровня', () => {
    expect(cameraHelpers({ resolution: 720, fps: 30 }, 1080)).toEqual(
      cameraHelpers({ resolution: 720, fps: 30 }),
    );
    expect(cameraHelpers({ resolution: 720, fps: 30 }, undefined)).toHaveLength(2);
  });
});
