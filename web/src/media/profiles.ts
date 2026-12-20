import type { BackupCodecPolicy, TrackPublishOptions, VideoPreset } from 'livekit-client';

/**
 * `BackupCodecPolicy.SIMULCAST` числом. Значение из SDK притянуло бы `livekit-client` (≈140 КБ) в загрузку
 * главной: этот модуль читают настройки, а их — все экраны. Совпадение с SDK сверяет `profiles.test.ts`.
 */
export const SIMULCAST_BACKUP = 1 as BackupCodecPolicy;
import { BASELINE, type Codec, type PolicyLevel, type PolicySource, type PublishShape } from './codec-policy';

/** 480 — только у камеры (`CAMERA_RESOLUTIONS`); показ начинается с 720. */
export type Resolution = 480 | 720 | 1080 | 1440;
export type FrameRate = 15 | 30 | 60;
/**
 * Уровень отдачи, выбранный человеком: кадр и частота.
 *
 * «Авто» здесь больше нет (T44, П2). Оно было лестницей, которая начиналась с середины,
 * спускалась до 720p15 и пробовала вверх сама, — и это и был «начал показ, а там 15 fps».
 * Уровень по умолчанию и потолок задаёт сервер (`media/capabilities.ts`), выбранное публикуется
 * сразу и ничем не понижается (R91, X10): выбранное — нижняя граница.
 */
export interface ScreenProfile {
  resolution: Resolution;
  fps: FrameRate;
  /**
   * Режим показа (R95). Нет — человек режим не выбирал, и действует умолчание `defaultScreenMode`
   * («чёткость», Р-84); `smooth` в записи — только явный выбор. У камеры поля нет.
   */
  mode?: ScreenMode;
  /**
   * Режим выбран с 1.1.4 (R184). Код до 1.1.4 дописывал `mode: 'smooth'` в запись каждому, кто сохранял
   * хоть одну настройку, — такой режим не выбор, и `core/preferences.ts` его не читает. Отметку ставит
   * запись настроек, когда в правке есть режим; у камеры поля нет.
   */
  modeChosen?: true;
  /** Слать ли зрителям превью показа (R80). Нет — да. */
  preview?: boolean;
  /**
   * Звук показа, выбранный в окне показа клиента Windows в прошлый раз (R60): окно открывается с
   * ним. Нет — без звука. Сам звук берёт оболочка (`core/desktop-capture.ts`), здесь — только память.
   */
  audio?: ScreenAudio;
}
/** Звук показа в клиенте Windows: без звука, весь звук системы, звук приложения, система кроме Cord. */
export type ScreenAudio = 'none' | 'system' | 'app' | 'system-except-cord';
export const screenAudios: readonly ScreenAudio[] = ['none', 'system', 'app', 'system-except-cord'];
/**
 * Два режима показа, как у Discord («Игры» / «Пользовательские», R95).
 *
 * `smooth` — игры и видео: выбранная частота, полоса под движение. `sharp` — текст, рабочий стол,
 * презентации: чёткость всегда, кадров не больше `SHARP_MAX_FPS`, при нехватке полосы кодировщик
 * сбрасывает кадры дальше (5 fps у застывшего экрана — как у Meet), разрешение не трогается ни в
 * одном режиме (X10).
 *
 * УМОЛЧАНИЕ — «ЧЁТКОСТЬ» (R184, Р-84). Владелец: «в Мите прям отличное качество, сделай как в Мите,
 * возможно с принципиальным уменьшением фпс». «Плавность» по умолчанию давала H.264 из железа на
 * 720p30: аппаратный H.264 без инструментов экранного содержимого мылит текст и «плывёт» при
 * прокрутке. Кто ничего не выбирал — показывает текст и рабочий стол, а не игру; игра и видео —
 * явный выбор «Плавности», и он помнится.
 */
export type ScreenMode = 'smooth' | 'sharp';
export const screenModes: ScreenMode[] = ['smooth', 'sharp'];
export const defaultScreenMode: ScreenMode = 'sharp';
export const modeOf = (profile: Pick<ScreenProfile, 'mode'>): ScreenMode =>
  profile.mode === 'smooth' ? 'smooth' : 'sharp';
/**
 * Потолок частоты «Чёткости». У каждого кадра — вдвое-вчетверо больше бит при той же полосе, чем
 * на 30–60 кадрах: 1080p на 4 Мбит/с — это 266 Кбит на кадр вместо 133, и текст читается и при
 * прокрутке, а не только когда экран замер. Заодно программные AV1/VP9 с инструментами экранного
 * содержимого (`codec-policy.ts`) посильны машине с меньшим числом ядер: кадр за 66 мс, а не за 33.
 * Это и есть «принципиальное уменьшение fps» из слов владельца; в «Плавности» выбранная частота —
 * как была.
 */
export const SHARP_MAX_FPS = 15 as const satisfies FrameRate;
/** Частота, которая пойдёт в захват и кодировщик: в «чёткости» — не выше `SHARP_MAX_FPS`. */
export const screenFps = (profile: Pick<ScreenProfile, 'fps' | 'mode'>): FrameRate =>
  modeOf(profile) === 'sharp' ? (Math.min(profile.fps, SHARP_MAX_FPS) as FrameRate) : profile.fps;
const bitrates = {
  480: { 15: 0.75, 30: 1.2, 60: 2 },
  720: { 15: 1.5, 30: 3, 60: 5 },
  1080: { 15: 3, 30: 6, 60: 10 },
  1440: { 15: 5, 30: 10, 60: 16 },
};
/**
 * Полоса режима «чёткость» не зависит от частоты: кадров там столько, сколько влезает, а
 * каждый — почти ключевой. Два мегабита на 720p, четыре на 1080p, шесть на 1440p (§9.2).
 */
const sharpBitrates: Record<Resolution, number> = { 480: 1, 720: 2, 1080: 4, 1440: 6 };
/** Полоса показа под уровень и режим, бит/с: без режима — «чёткость» (`modeOf`). */
export function targetBitrate(level: Pick<ScreenProfile, 'resolution' | 'fps' | 'mode'>) {
  if (modeOf(level) === 'sharp') return sharpBitrates[level.resolution] * 1000000;
  return bitrates[level.resolution][level.fps] * 1000000;
}
/**
 * Полоса камеры, Мбит/с, для H.264 (R193). Это предел, и кодировщик его выбирает: на обычной картинке 720p30 при 3 Мбит/с шло
 * 2,7. Камера — лицо в кадре, а не игра, и своя таблица, а не «плавность» показа: у LiveKit 720p30 — 1,7 Мбит/с, у нас с
 * запасом на качество. Выше 30 кадров камера не идёт (`FPS_LIMIT`).
 */
const cameraBitrates: Record<Resolution, Record<15 | 30, number>> = {
  480: { 15: 0.75, 30: 1.2 },
  720: { 15: 1.5, 30: 2.5 },
  1080: { 15: 3, 30: 4.5 },
  1440: { 15: 5, 30: 8 },
};
/**
 * Та же картинка у кодеков новее требует меньше. Доли осторожные — реальное время, а не студийное кодирование: качество
 * важнее экономии (владелец, 07.11.2026). VP8 и H.264 — без скидки.
 */
const codecShare: Partial<Record<Codec, number>> = { vp9: 0.8, h265: 0.8, av1: 0.7 };
/** Полоса камеры под уровень и кодек, бит/с. */
export const cameraBitrate = (level: Pick<ScreenProfile, 'resolution' | 'fps'>, codec?: Codec) =>
  Math.round(
    cameraBitrates[level.resolution][level.fps === 15 ? 15 : 30] *
      (codec ? (codecShare[codec] ?? 1) : 1) *
      1000000,
  );
/**
 * Что просить у `getDisplayMedia` (или у оболочки) под выбранный уровень.
 *
 * `ideal`, а не `exact`: экран меньше запрошенного не растянуть, и требовать этого нельзя —
 * `exact` означал бы отказ захватывать вовсе. Частота — и `ideal`, и `max`: больше выбранного
 * браузер не отдаёт, меньше — отдаёт только если не может (в `sharp` это ожидаемо). Частота —
 * та, что пойдёт в кодировщик (`screenFps`): захватывать 30 кадров ради 15 — греть процессор.
 */
export function captureConstraints(
  profile: Pick<ScreenProfile, 'resolution' | 'fps' | 'mode'>,
): MediaTrackConstraints {
  const fps = screenFps(profile);
  return {
    width: { ideal: Math.round((profile.resolution * 16) / 9) },
    height: { ideal: profile.resolution },
    frameRate: { ideal: fps, max: fps },
  };
}
export function fitSource(width: number, height: number, resolution: Resolution) {
  const short = Math.min(width, height);
  const long = Math.max(width, height);
  const scale = Math.min(1, resolution / short, (resolution * 16) / 9 / long);
  return {
    width: Math.max(2, Math.floor((width * scale) / 2) * 2),
    height: Math.max(2, Math.floor((height * scale) / 2) * 2),
  };
}
/**
 * Показ экрана: выбранное — нижняя граница, а не цель (R91, X10).
 *
 * ЗАЧЕМ ЭТО ПЕРЕПИСАНО. Экран публиковался как камера: `contentHint = 'motion'`,
 * `degradationPreference: 'maintain-framerate'` и simulcast из трёх слоёв. Для Chromium это
 * значило: quality scaler включён, адаптация разрешения разрешена, три кодировщика на машине
 * стримящего. Статичный экран выглядел чётко, а стоило подвигать окно — QP рос, scaler резал
 * разрешение, и «пиксели в движении» были не сбоем, а штатной работой этих трёх настроек.
 *
 * ЧТО ВМЕСТО. `screenHint = 'detail'` переводит кодировщик в screencast-режим: инструменты
 * для текста (screen content tools VP9/AV1), без шумодава, **без quality scaler и без
 * понижения разрешения** — при нехватке полосы libwebrtc сбрасывает кадры, а не чёткость.
 * `maintain-resolution` говорит то же самое про перегрузку процессора. Один слой вместо трёх:
 * один кодировщик, а зрителю со слабым каналом SFU отдаёт меньше кадров того же размера
 * (временные слои `L1T3` у VP9/AV1), не трогая поток у остальных. `priority: 'high'` — при
 * дележе полосы с камерой экран первый.
 */
export const screenHint = 'detail' as const;
/**
 * Запасной кодек — рядом, а не вместо (Р-47): `SIMULCAST` вместо умолчания LiveKit `PREFER_REGRESSION`,
 * при котором один зритель без декодера VP9/AV1/H.265 переводил на H.264 всю комнату. Копию SFU
 * просит у издателя только когда её действительно подписывает несовместимый зритель.
 */
function backupOptions(shape: PublishShape): Pick<TrackPublishOptions, 'backupCodec' | 'backupCodecPolicy'> {
  return shape.backup
    ? { backupCodec: { codec: shape.backup }, backupCodecPolicy: SIMULCAST_BACKUP }
    : { backupCodec: false };
}
/**
 * Опции публикации показа из решения политики (`codec-policy.ts`): кодек, слои и запасной — оттуда,
 * полоса и частота — из уровня. Без решения — VP8 одним слоем.
 *
 * `maintain-resolution` держит разрешение У ИЗДАТЕЛЯ (X10): он роняет кадры, не чёткость. Слоями
 * (simulcast) публикует только клиент Windows (Р-36, Р-47): слабому зрителю «Go Live» SFU отдаёт версию
 * поменьше вместо фриза — сознательно ослабляем X10 для приёмника, не для издателя.
 */
export function screenOptions(profile: ScreenProfile, shape: PublishShape = BASELINE): TrackPublishOptions {
  return {
    videoCodec: shape.codec,
    ...backupOptions(shape),
    screenShareEncoding: {
      maxBitrate: targetBitrate(profile),
      maxFramerate: screenFps(profile),
      priority: 'high',
    },
    degradationPreference: 'maintain-resolution',
    simulcast: shape.simulcast,
    ...(shape.scalabilityMode ? { scalabilityMode: shape.scalabilityMode } : {}),
  };
}
/** Источник политики: камера или показ в своём режиме. */
export const policySourceOf = (
  kind: 'camera' | 'screen',
  profile: Pick<ScreenProfile, 'mode'>,
): PolicySource =>
  kind === 'camera' ? 'camera' : modeOf(profile) === 'sharp' ? 'screen-sharp' : 'screen-smooth';
/**
 * Под что спрашивать кодировщик (`encodingInfo`): тот кадр, частота и битрейт, что пойдут в сеть. Кадр
 * камеры — как его просит `cameraCapture`, экрана — 16:9 выбранной высоты.
 */
export function policyLevel(kind: 'camera' | 'screen', profile: ScreenProfile): PolicyLevel {
  const width =
    kind === 'camera'
      ? cameraCapture(profile).resolution.width
      : Math.round((profile.resolution * 8) / 9) * 2;
  return {
    width,
    height: profile.resolution,
    fps: kind === 'camera' ? profile.fps : screenFps(profile),
    bitrate: kind === 'camera' ? cameraBitrate(profile) : targetBitrate(profile),
  };
}
/**
 * Что просить у камеры.
 *
 * Голое число в `getUserMedia` — это `ideal`, то есть пожелание: камера, которая не умеет
 * 2560×1440, молча отдаёт 1920×1080, и никто об этом не узнаёт. `capabilities` (когда
 * устройство их сообщает) заранее зажимают запрос в то, что оно действительно умеет, а
 * фактический результат читается из `getSettings()` после захвата — см. `reportCapture`.
 */
export function cameraCapture(profile: ScreenProfile, capabilities?: MediaTrackCapabilities) {
  // Чётная ширина: 480 × 16/9 = 853,3, а кодировщику нужен чётный кадр — 854.
  const width = Math.round((profile.resolution * 8) / 9) * 2;
  const height = profile.resolution;
  const cap = (value: number, range?: { max?: number }) =>
    range?.max !== undefined ? Math.min(value, range.max) : value;
  return {
    resolution: {
      width: cap(width, capabilities?.width),
      height: cap(height, capabilities?.height),
      frameRate: cap(profile.fps, capabilities?.frameRate),
    },
    // Зум (R36) — только у телефона: без этой просьбы Chromium на Android не отдаёт
    // `getCapabilities().zoom`. На компьютере не просим: у веб-камеры с PTZ `zoom: true` поднимает
    // отдельный вопрос «использовать и перемещать камеру» — и у тех, кто камеру уже разрешил, — а в
    // клиенте Windows такого разрешения нет вовсе. Камера без зума просьбу молча пропускает.
    ...(touchFirst() ? { zoom: true } : {}),
  };
}

/** Основной указатель — палец (телефон, планшет): у ноутбука с сенсорным экраном основной — мышь. */
export function touchFirst(): boolean {
  return typeof matchMedia === 'function' && matchMedia('(pointer: coarse)').matches;
}
/**
 * Что просить у камеры для превью (настройки, предпросмотр): тот же кадр и частота, что пойдут во
 * встречу, но пожеланием — превью не повод для отказа камеры.
 */
export function previewConstraints(profile: ScreenProfile): MediaTrackConstraints {
  const { width, height, frameRate } = cameraCapture(profile).resolution;
  return { width: { ideal: width }, height: { ideal: height }, frameRate: { ideal: frameRate } };
}
/**
 * Частота как требование, а не как пожелание.
 *
 * ЗАЧЕМ. «Выбрал 30 — плашка показывает 22» почти всегда не про кодировщик и не про канал:
 * это сама камера удлиняет выдержку в полумраке и отдаёт кадров меньше, чем умеет. Для
 * `ideal` это законное поведение, и ни битрейт, ни `maxFramerate` на него не влияют — оба
 * только ограничивают сверху. Нижнюю границу задаёт `min`, и только он.
 *
 * Применяется отдельным `applyConstraints`, а не в запросе захвата, намеренно: `min` —
 * жёсткое условие, и в самом `getUserMedia` его отказ означал бы «камера не включилась
 * вовсе». Здесь же отказ стоит ровно того, что было до него, и виден в плашке.
 *
 * Кадр приходится повторять, хотя меняется только частота: `applyConstraints` **заменяет**
 * весь набор ограничений, а не дополняет его, и запрос из одной частоты отпустил бы
 * разрешение на волю устройства.
 *
 * ПОЧЕМУ ЭТО ЛЕСТНИЦА, А НЕ ОДНА ПРОСЬБА. `min` — жёсткое условие, а размер кадра просился
 * как `ideal`, то есть как пожелание. Для камеры, которая умеет 60 кадров только в 720p —
 * а таких большинство, 1080p60 живёт в MJPEG и далеко не везде, — это означало вот что:
 * человек выбирал 1080p60 и молча получал 720p, растянутый до 1080. «Принудительное
 * качество хуже автоматического» — это оно и есть.
 *
 * Выбранное разрешение важнее выбранной частоты: в списке оно и называется «Качество», а
 * частота — «Плавность». Поэтому сначала просим и то и другое жёстко, потом отпускаем
 * частоту, оставив кадр, и лишь напоследок отпускаем всё. Первое, что камера согласится
 * выполнить, тем разговор и пойдёт, а недобор честно виден в плашке отдачи.
 */
export function forcedCameraConstraints(
  profile: ScreenProfile,
  capabilities?: MediaTrackCapabilities,
): MediaTrackConstraints[] {
  const { resolution } = cameraCapture(profile, capabilities);
  const frame = {
    width: { min: resolution.width, ideal: resolution.width },
    height: { min: resolution.height, ideal: resolution.height },
  };
  return [
    { ...frame, frameRate: { min: resolution.frameRate, ideal: resolution.frameRate } },
    { ...frame, frameRate: { ideal: resolution.frameRate } },
    {
      width: { ideal: resolution.width },
      height: { ideal: resolution.height },
      frameRate: { ideal: resolution.frameRate },
    },
  ];
}
/**
 * Отдаёт ли камера уже то, что у неё просят (R189): тогда `forcedCameraConstraints` не нужны. Каждый
 * `applyConstraints` с `min` — это перенастройка, а то и перезапуск источника в Chromium: кадры на
 * полсекунды встают, и при 30 кадрах этого хватает, чтобы захват назвался `muted`. Раньше лестница
 * шла на каждую подсказку кодировщику — после каждой публикации и перезахвата.
 */
export function cameraRateSatisfied(
  settings: Pick<MediaTrackSettings, 'width' | 'height' | 'frameRate'> | undefined,
  profile: ScreenProfile,
  capabilities?: MediaTrackCapabilities,
): boolean {
  if (!settings?.width || !settings.height) return false;
  const { resolution } = cameraCapture(profile, capabilities);
  const short = Math.min(settings.width, settings.height);
  const rate = settings.frameRate ?? 0;
  return short >= resolution.height && rate >= resolution.frameRate - 1;
}
/**
 * Что камера отдаёт в сеть: ровно выбранный уровень, как показ экрана (`screenOptions`).
 *
 * ЗАЧЕМ БЕЗ СЛОЁВ. Камера публиковалась simulcast: выбранный уровень и под ним подпорка 360p на
 * 15 кадров. Какой слой отдать зрителю, решал сервер — по высоте плитки, — и у телефона, который
 * держат вертикально, подпорка 360×640 по высоте «годилась» в основную плитку компьютера. Верхний
 * слой засыпал, телефон показывал «640p · 15 fps» при выставленных 720p30, зритель видел мыло.
 * Выставленное должно идти таким, как выставили, а не «стремиться» к нему, — значит, слой один.
 *
 * `maintain-resolution` — как у экрана: выбранный кадр идёт с первого кадра, при нехватке канала кодировщик сбрасывает кадры,
 * а не размер. `balanced` (R189) на старте, пока полоса разгоняется, уводил в 480×270@10 на полминуты (R192). Настоящую
 * перегрузку процессора снимает `camera-load.ts` — на месте, ступенью ниже. Зрителям со слабым каналом VP9/AV1 отдают меньше
 * кадров того же размера (временные слои `L1T3`).
 *
 * СЛОИ (Р-36 → Р-47). Р-32 убрал подпорки, потому что сервер выбирал слой по высоте плитки и
 * ронял портрет телефона в 360p. Тот баг — про ИЗДАТЕЛЯ-телефон: десктоп держат горизонтально, у него
 * мощная машина и хороший канал (как у Discord). Поэтому слоями публикует только клиент Windows, и с
 * 31.10.2026 это simulcast из слоёв `L1T3`/`L1T1`, каждый — отдельная аппаратная сессия, а не K-SVC
 * `L3T3_KEY`: пространственных слоёв Media Foundation не кодирует вовсе («MediaFoundation does not
 * support spatial layer encoding»), и `L3T3_KEY` молча уходил в libvpx → `cpu` → H.264. K-SVC остался
 * только там, где кодирует и так процессор и ядер хватает. Телефон и веб — с медиа-волны 2 (20.12.2026) слоями
 * по флагу сервера (`capabilities.quality.cameraLayers`), а подпорки — свои, по короткой стороне и с выбранной
 * частотой (`cameraHelpers`): портрет телефона больше не уходит в «360p15», а плитка Cord принимает пропорции
 * кадра, и SFU, сравнивающий высоты, выбирает слой по её размеру. Какую форму брать, решает `codec-policy.ts`;
 * здесь — только опции LiveKit из неё.
 */
export function cameraOptions(
  profile: ScreenProfile,
  shape: PublishShape = BASELINE,
  captureShort?: number,
): TrackPublishOptions {
  return {
    // Подпорки — свои, по короткой стороне и с выбранной частотой (`cameraHelpers`): умолчания LiveKit — h180/h360
    // на 20 кадров, тот самый «360p15/20» из Р-32. Их же берёт запасной кодек (LiveKit копирует опции).
    ...(shape.simulcast
      ? { videoSimulcastLayers: helpersFor(profile, shape, captureShort) as unknown as VideoPreset[] }
      : {}),
    videoCodec: shape.codec,
    // Запасной кодек — по той же таблице: без `encoding` LiveKit взял бы свой пресет, не связанный с выбранным уровнем (R193).
    ...(shape.backup
      ? {
          backupCodec: {
            codec: shape.backup,
            encoding: { maxBitrate: cameraBitrate(profile, shape.backup), maxFramerate: profile.fps },
          },
          backupCodecPolicy: SIMULCAST_BACKUP,
        }
      : { backupCodec: false as const }),
    videoEncoding: { maxBitrate: cameraBitrate(profile, shape.codec), maxFramerate: profile.fps },
    degradationPreference: 'maintain-resolution',
    simulcast: shape.simulcast,
    ...(shape.scalabilityMode ? { scalabilityMode: shape.scalabilityMode } : {}),
  };
}
/** Подпорка simulcast так, как её читает LiveKit (`VideoPreset`): кадр, потолок битрейта и частоты. */
export interface HelperPreset {
  width: number;
  height: number;
  encoding: { maxBitrate: number; maxFramerate: number };
}
/**
 * Битрейт подпорки, Мбит/с на 30 кадров, по короткой стороне — таблица libwebrtc (`media/engine/simulcast.cc`,
 * `kSimulcastFormats`: 180 → 0,2, 270 → 0,45, 360 → 0,7, 540 → 1,2; 240 — между 180 и 270 по площади). На 15 кадров
 * — ×0,6, как у верхнего слоя (`cameraBitrates`: 720p15 — 1,5 против 2,5). Скидки за кодек нет: копию H.264
 * LiveKit публикует с теми же подпорками, а маленький слой новым кодекам почти не дешевле.
 */
const HELPER_BITRATES: readonly [number, number][] = [
  [180, 0.2],
  [240, 0.35],
  [270, 0.45],
  [360, 0.7],
  [540, 1.2],
  [720, 2.5],
];
/** Битрейт подпорки по её короткой стороне, Мбит/с на 30 кадров: точка таблицы или прямая между соседними. */
function helperBitrate(side: number): number {
  const upper = HELPER_BITRATES.findIndex(([at]) => at >= side);
  if (upper <= 0) return HELPER_BITRATES[Math.max(0, upper)]?.[1] ?? HELPER_BITRATES.at(-1)![1];
  const [low, lowRate] = HELPER_BITRATES[upper - 1]!;
  const [high, highRate] = HELPER_BITRATES[upper]!;
  return lowRate + ((side - low) / (high - low)) * (highRate - lowRate);
}
/**
 * Подпорки камеры под уровень — снизу вверх (медиа-волна 2, пересмотр Р-32).
 *
 * ПО КОРОТКОЙ СТОРОНЕ. Половина и четверть выбранного уровня (четверть — если не мельче 180): 720p — 180 и 360, 480p —
 * 240, 1080p — 270 и 540. LiveKit делит кадр на них по короткой стороне (`encodingsFromPresets`: отношение меньших
 * сторон), поэтому телефон стоя получает 240×427 и 480×854, а не «360p» по высоте. Сколько слоёв уйдёт, решает
 * LiveKit по длинной стороне кадра: от 960 — три, от 480 — два, меньше — один.
 *
 * ЧАСТОТА — ВЫБРАННАЯ. Р-32 убрал подпорки, потому что зритель получал «640p · 15 fps» при выставленных 720p30.
 * Подпорка — меньше кадр, но не меньше кадров: слабому зрителю SFU отдаёт её вместо паузы, и движение остаётся.
 */
export function cameraHelpers(
  level: Pick<ScreenProfile, 'resolution' | 'fps'>,
  captureShort?: number,
): HelperPreset[] {
  const share = level.fps <= 15 ? 0.6 : 1;
  // Камера отдаёт меньше выбранного (веб-камера 640×480 при 720p) — подпорки от её кадра (ревью волны 2, L6): иначе
  // LiveKit взял бы четверть уровня, 180, вместо половины кадра.
  const base = Math.min(level.resolution, captureShort && captureShort > 0 ? captureShort : level.resolution);
  return [base / 4, base / 2]
    .map((side) => Math.floor(side / 2) * 2)
    .filter((side) => side >= 180 && side <= HELPER_BITRATES.at(-1)![0])
    .map((side) => ({
      width: Math.floor((side * 16) / 9),
      height: side,
      encoding: {
        maxBitrate: Math.round(helperBitrate(side) * share * 1_000_000),
        maxFramerate: level.fps,
      },
    }));
}
/**
 * Подпорки под форму публикации: у VP9/AV1 по rid — только половина кадра (ревью волны 2, H1). Каждый слой по rid —
 * своя сессия аппаратного кодировщика, и копия H.264 рядом берёт те же подпорки: два слоя вместо трёх — четыре
 * сессии вместо шести у камеры с копией.
 */
function helpersFor(
  level: Pick<ScreenProfile, 'resolution' | 'fps'>,
  shape: PublishShape,
  captureShort?: number,
): HelperPreset[] {
  const helpers = cameraHelpers(level, captureShort);
  return shape.codec === 'vp9' || shape.codec === 'av1' ? helpers.slice(-1) : helpers;
}
/** Слой simulcast так, как он был опубликован: короткая сторона кадра, битрейт и частота. */
export interface LayerShape {
  height: number;
  bitrate: number;
  fps: number;
}
/** Что сказать кодировщику про один слой — ровно три поля `RTCRtpEncodingParameters`. */
export interface LayerTune {
  scaleResolutionDownBy: number;
  maxBitrate: number;
  maxFramerate: number;
}
/**
 * Слои под новый уровень отдачи — на лету, без переопубликации.
 *
 * ЗАЧЕМ. Раньше каждый шаг лестницы снимал камеру с публикации и публиковал заново. У зрителя
 * это новая дорожка: плитка гаснет, подписка начинается с нижнего слоя, битрейт разгоняется
 * заново с одного мегабита — то самое «камера моргнула, полсекунды мыло, потом нормально».
 * Так же подстраиваются слои после смены устройства (`reapplyCameraLevel`).
 *
 * Уровень — это три числа у существующих слоёв: во сколько раз ужать кадр, сколько битрейта и
 * кадров разрешить. Их браузер меняет в работающем кодировщике (`setParameters`), и зритель
 * продолжает ту же дорожку: кадр просто становится другим внутри потока.
 *
 * Верхний слой становится уровнем. Подпорки остаются собой, пока они мельче слоя над ними;
 * если уровень опустился до размера подпорки, та ужимается вдвое от слоя выше, а битрейт —
 * пропорционально площади: две одинаковые копии одного кадра — это вдвое больше работы и
 * мегабит ровно тогда, когда удержание спустилось, чтобы их сэкономить.
 *
 * @param sourceShort короткая сторона того, что сейчас снимается
 * @param helpers подпорки снизу вверх — так, как их опубликовали
 * @param publishedTop битрейт верхнего слоя при публикации: во сколько раз уровень ниже опубликованного, во столько
 *   ужимается и битрейт подпорок (не ниже 100 кбит/с)
 * @returns параметры слоёв снизу вверх, на один больше, чем подпорок
 */
export function layerTunes(
  sourceShort: number,
  level: Pick<ScreenProfile, 'resolution' | 'fps'>,
  helpers: LayerShape[],
  codec?: Codec,
  publishedTop?: number,
): LayerTune[] {
  const scale = (height: number) => Math.max(1, sourceShort / Math.max(2, height));
  const top = Math.min(sourceShort, level.resolution);
  const topBitrate = cameraBitrate(level, codec);
  // Подпорки ужимают битрейт в той же доле, что верх (ревью волны 2, M1): ступень К2 и ступень нагрузки опускают
  // уровень, чтобы отдать меньше, а подпорки с опубликованным битрейтом съедали половину выигрыша.
  const share = publishedTop && publishedTop > 0 ? Math.min(1, topBitrate / publishedTop) : 1;
  const tunes: LayerTune[] = [
    { scaleResolutionDownBy: scale(top), maxBitrate: topBitrate, maxFramerate: level.fps },
  ];
  let above = top;
  for (let index = helpers.length - 1; index >= 0; index--) {
    const helper = helpers[index]!;
    const height = helper.height < above * 0.85 ? helper.height : Math.round(above / 2);
    const area = Math.min(1, (height / Math.max(1, helper.height)) ** 2);
    tunes.unshift({
      scaleResolutionDownBy: scale(height),
      maxBitrate: Math.max(100000, Math.round(helper.bitrate * area * share)),
      maxFramerate: Math.min(helper.fps, level.fps),
    });
    above = height;
  }
  return tunes;
}
/**
 * Чем подсказать кодировщику, что это за кадр.
 *
 * `motion` — живое видео: шумодав и настройки под лица, а не screencast-режим экрана (`detail`).
 * Что уступать при нехватке, задаёт не подсказка, а `degradationPreference` в `cameraOptions`.
 */
export const cameraHint = 'motion' as const;
