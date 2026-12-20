import type { FailReason } from './codec-policy';
import { readCandidatePair } from './link-quality';

/**
 * Сторож одного кодировщика (камеры или показа — у каждого свой, R152): когда отступить на ступень
 * ниже по лестнице (`codec-policy.ts`), когда вернуться и когда только подсказать человеку.
 *
 * ПРИЗНАКИ ОТСТУПА — три, каждый подряд, а не однажды:
 * - `qualityLimitationReason === 'cpu'` `FALL_SAMPLES` раз (при такте 3 с — около 9 с): одиночный
 *   всплеск на статике за перегрузку не считаем;
 * - время кодирования кадра больше `ENCODE_SHARE` его бюджета (`1000 / fps`) `FALL_SAMPLES` раз:
 *   кодировщик ещё успевает, но вот-вот перестанет — Chromium назовёт это `cpu` позже, чем надо;
 * - ждали аппаратный кодировщик, а работает программный (`powerEfficientEncoder === false` или имя
 *   libvpx/libaom/OpenH264) `SOFTWARE_SAMPLES` раз: так выглядит аппаратный AV1, который драйвер не
 *   поднял, или K-SVC, который Media Foundation не умеет.
 *
 * НИЖЕ НЕКУДА — ПОДСКАЗКА, А НЕ ПОНИЖЕНИЕ. На программном H.264 (последняя ступень) при `cpu` сторож
 * ничего не меняет: выбранные кадр и частота — нижняя граница (X10, Р-19). Он только говорит, что
 * процессор не успевает, — человеку решать, закрыть ли тяжёлое или выбрать меньшее качество.
 *
 * ВОЗВРАТ. Отступ из-за нагрузки часто временный (открыли тяжёлое приложение), поэтому первый возврат
 * — через `RESTORE_BASE` спокойных замеров (≈12 с), каждый следующий вдвое терпеливее, а после
 * `MAX_FALLS` отступов за сессию возвратов нет: каждый прыжок — переопубликация и моргание плитки.
 * «Аппаратный оказался программным» не возвращается вовсе — он и через минуту будет программным.
 *
 * Сторож живёт всю встречу: переподключение его не пересоздаёт (раньше `new EncoderHealth()` на
 * каждом `connected` обнулял число отступов, и после resume кодек прыгал через два замера).
 *
 * 05.12.2026 — «СМОТРЯТ ЛИ» СЧИТАЕТСЯ ЗДЕСЬ ({@link upstreamWatched}), и не только по отчёту. Раньше
 * сессия сама выводила это из `dormant`, а его ставит лишь поле `active` в `outbound-rtp` — Firefox и
 * Safari его не пишут. Слой, который dynacast выключил, потому что никто не смотрит, у них выглядел
 * живым, и сторож камеры (`camera-guard.ts`) через 6 с принимал это за вставший кодировщик: перезахват,
 * картинка моргает у всех зрителей (236 событий `camera-stalled`, почти все не из Chrome). Параметры
 * отправителя (`getParameters().encodings[].active`) говорят то же во всех браузерах — спрашиваем и их.
 * Правило одно для всех: выключен ХОТЯ БЫ ОДИН слой — «не смотрят», как Chromium и считал через
 * `dormant`. Цена та же, что у него: настоящий отказ кодировщика при спящем слое сам не лечится.
 * «Выключен» — это `active: false` ИЛИ потолок битрейта ниже {@link SLEEPING_LAYER_BPS}: в Firefox
 * LiveKit гасит слой потолком в 10 бит/с, и `active` в параметрах там может так и остаться `true`.
 */
export interface EncoderSample {
  /** `qualityLimitationReason`: `cpu` / `bandwidth` / `other` / `none`; `unknown` — браузер молчит (Safari). */
  limitation: string;
  /** Среднее время кодирования кадра за интервал, мс (Δ`totalEncodeTime` / Δ`framesEncoded`); `null` — нет данных. */
  encodeMs: number | null;
  /** Выбранная частота — от неё бюджет кадра. */
  targetFps: number;
  /** Кодирует процессор; `null` — браузер не говорит. */
  software: boolean | null;
}

export interface HealthContext {
  /** Решение ждёт аппаратный кодировщик. */
  expectHw: boolean;
  /** Ниже по лестнице ничего нет (программный H.264, VP8): вместо отступа — подсказка. */
  lowest: boolean;
  /** Есть отступ из-за нагрузки, к которому можно вернуться. */
  restorable: boolean;
}

export type HealthResult =
  | { verdict: 'none' }
  | { verdict: 'fallback'; reason: FailReason }
  | { verdict: 'hint'; reason: 'cpu' | 'encode-time' }
  | { verdict: 'restore' };

export class EncoderHealth {
  static readonly FALL_SAMPLES = 3;
  static readonly SOFTWARE_SAMPLES = 2;
  static readonly RESTORE_BASE = 4;
  static readonly MAX_FALLS = 3;
  /** Доля бюджета кадра, после которой кодировщик считается не успевающим. */
  static readonly ENCODE_SHARE = 0.8;
  private cpu = 0;
  private slow = 0;
  private soft = 0;
  private calm = 0;
  private falls = 0;

  /** Сколько раз за сессию отступали из-за нагрузки. */
  get loadFalls() {
    return this.falls;
  }

  observe(sample: EncoderSample, context: HealthContext): HealthResult {
    if (context.expectHw && sample.software === true) this.soft++;
    else if (sample.software === false || !context.expectHw) this.soft = 0;
    if (this.soft >= EncoderHealth.SOFTWARE_SAMPLES) {
      this.restart();
      return { verdict: 'fallback', reason: 'software' };
    }
    // `unknown` — Safari молчит: ни жалобой, ни спокойствием это не считаем.
    if (sample.limitation === 'cpu') this.cpu++;
    else if (sample.limitation !== 'unknown') this.cpu = 0;
    const budget = sample.targetFps > 0 ? 1000 / sample.targetFps : Infinity;
    const slow = sample.encodeMs !== null && sample.encodeMs > EncoderHealth.ENCODE_SHARE * budget;
    if (slow) this.slow++;
    else if (sample.encodeMs !== null) this.slow = 0;
    const overload: 'cpu' | 'encode-time' | null =
      this.cpu >= EncoderHealth.FALL_SAMPLES
        ? 'cpu'
        : this.slow >= EncoderHealth.FALL_SAMPLES
          ? 'encode-time'
          : null;
    if (overload) {
      this.cpu = 0;
      this.slow = 0;
      this.calm = 0;
      if (context.lowest) return { verdict: 'hint', reason: overload };
      this.falls++;
      return { verdict: 'fallback', reason: overload };
    }
    if (!context.restorable || this.falls >= EncoderHealth.MAX_FALLS) {
      this.calm = 0;
      return { verdict: 'none' };
    }
    // «Спокойно» — не `cpu` и кадр в бюджете: нехватка канала к процессору отношения не имеет, а
    // молчание браузера осторожно считаем за не-спокойно, чтобы не вернуться на тяжёлое вслепую.
    this.calm = sample.limitation === 'cpu' || sample.limitation === 'unknown' || slow ? 0 : this.calm + 1;
    const needed = EncoderHealth.RESTORE_BASE * 2 ** Math.max(0, this.falls - 1);
    if (this.calm >= needed) {
      this.calm = 0;
      return { verdict: 'restore' };
    }
    return { verdict: 'none' };
  }

  /** Новый кодировщик (переопубликация): подряд считается заново, память об отступах остаётся. */
  restart() {
    this.cpu = 0;
    this.slow = 0;
    this.soft = 0;
    this.calm = 0;
  }
}

/** Имена программных кодировщиков в `encoderImplementation` Chromium и Safari. */
const SOFTWARE = /libvpx|libaom|openh264|svt|dav1d|ffmpeg|software/i;

/**
 * Программный ли кодировщик — по статистике `outbound-rtp`. `powerEfficientEncoder` прямее имени: его
 * Chromium ставит по `is_hardware_accelerated`; имя — запасной признак (`SimulcastEncoderAdapter
 * (libvpx, libvpx)`, `MediaFoundationVideoEncodeAccelerator (NVIDIA …)`).
 */
export function softwareEncoder(stat: { powerEfficientEncoder?: unknown; encoderImplementation?: unknown }) {
  if (typeof stat.powerEfficientEncoder === 'boolean') return !stat.powerEfficientEncoder;
  if (typeof stat.encoderImplementation !== 'string' || !stat.encoderImplementation) return null;
  return SOFTWARE.test(stat.encoderImplementation);
}

/** Самый крупный слой отдачи — по нему судим о кодировщике. */
export interface TopLayer {
  id: string;
  /** Слой не спит (dynacast): по отчёту и по параметрам отправителя. */
  active: boolean;
  /** `video/AV1`; `null` — браузер не связал слой с кодеком. */
  mime: string | null;
  /** `sdpFmtpLine` кодека: профиль H.264/H.265/VP9. */
  fmtp: string | null;
  scalabilityMode: string | null;
  software: boolean | null;
  implementation: string | null;
  encodeTime: number | null;
  frames: number;
  /** `qualityLimitationDurations`, с. */
  limits: { cpu: number; bandwidth: number; other: number } | null;
}

/** Что видно в одном отчёте `getStats` своей видеодорожки. */
export interface UpstreamReading {
  width: number;
  height: number;
  fps: number;
  bytes: number;
  at: number;
  /** Причина ограничения любого слоя; `unknown` — браузер не называет (Safari). */
  limitation: string;
  /** Есть опубликованный, но спящий слой (dynacast). */
  dormant: boolean;
  /** Слоёв в отчёте — simulcast виден их числом. */
  layers: number;
  /**
   * Сколько слоёв не спит — по отчёту (`active`) и по параметрам отправителя (`readUpstream(report, encodings)`):
   * Safari и Firefox `active` в отчёт не пишут. Ноль — никто ничего не смотрит.
   */
  awake: number;
  top: TopLayer | null;
  /** Кадров отдал сам источник (`media-source.frames`): стоит — встал захват, а не кодировщик. `null` — не знаем. */
  sourceFrames: number | null;
  /** Оценка полосы отправителя, бит/с (`availableOutgoingBitrate` выбранной пары); `null` — браузер не отдаёт. */
  availableBps: number | null;
  /** Что распределитель полосы дал кодировщику, бит/с (сумма `targetBitrate` слоёв); `null` — не знаем. */
  targetBps: number | null;
}

const finite = (value: unknown): number | null =>
  typeof value === 'number' && Number.isFinite(value) ? value : null;

/** Параметры одного слоя отправителя: `rid` связывает его со строкой отчёта. */
type SenderLayer = { rid?: string; active?: boolean; maxBitrate?: number };

/**
 * Отчёт отдачи одного источника. «Что мы отдаём» (`top`, размер, частота) — самый крупный слой, **который не спит**
 * (ревью волны 2, L12, M2): dynacast усыпляет верхний слой первым, когда крупно никто не смотрит, и его стоящие
 * счётчики раньше выдавали «камера встала» или прятали перегрузку. Спят все — самый крупный, как раньше, с `active: false`.
 * `encodings` — параметры отправителя: по ним спящий слой виден и в Safari и Firefox (`rid`; один слой — без него).
 */
export function readUpstream(
  report: RTCStatsReport | undefined,
  encodings?: readonly SenderLayer[] | null,
): UpstreamReading {
  const reading: UpstreamReading = {
    width: 0,
    height: 0,
    fps: 0,
    bytes: 0,
    at: 0,
    limitation: 'none',
    dormant: false,
    layers: 0,
    awake: 0,
    top: null,
    sourceFrames: null,
    availableBps: null,
    targetBps: null,
  };
  let named = false;
  if (report) reading.availableBps = finite(readCandidatePair(report)?.availableOutgoingBitrate);
  report?.forEach((stat) => {
    if (stat.type === 'media-source' && stat.kind === 'video') reading.sourceFrames = finite(stat.frames);
    if (stat.type !== 'outbound-rtp' || (stat.kind ?? stat.mediaType) !== 'video') return;
    const target = finite(stat.targetBitrate);
    if (target !== null) reading.targetBps = (reading.targetBps ?? 0) + target;
    reading.layers++;
    if (typeof stat.qualityLimitationReason === 'string') named = true;
    if (typeof stat.qualityLimitationReason === 'string' && stat.qualityLimitationReason !== 'none')
      reading.limitation = stat.qualityLimitationReason;
    reading.bytes += Number(stat.bytesSent ?? 0);
    reading.at = Math.max(reading.at, Number(stat.timestamp ?? 0));
    const params =
      typeof stat.rid === 'string' && stat.rid
        ? encodings?.find((encoding) => encoding.rid === stat.rid)
        : encodings?.length === 1
          ? encodings[0]
          : undefined;
    const active = stat.active !== false && !(params && layerOff(params));
    if (!active) reading.dormant = true;
    else reading.awake++;
    // Слоёв может быть несколько; «что мы отдаём» — самый крупный из бодрствующих, а спят все — самый крупный.
    const frame = Number(stat.frameWidth ?? 0);
    const topActive = reading.top?.active ?? false;
    if (topActive && !active) return;
    if (active === topActive && (frame < reading.width || (frame === 0 && reading.top))) return;
    reading.width = frame;
    reading.height = Number(stat.frameHeight ?? 0);
    reading.fps = Number(stat.framesPerSecond ?? 0);
    const codec = report.get(stat.codecId);
    const durations = stat.qualityLimitationDurations as Record<string, unknown> | undefined;
    reading.top = {
      id: String(stat.id),
      active,
      mime: typeof codec?.mimeType === 'string' ? codec.mimeType : null,
      fmtp: typeof codec?.sdpFmtpLine === 'string' && codec.sdpFmtpLine ? codec.sdpFmtpLine : null,
      scalabilityMode: typeof stat.scalabilityMode === 'string' ? stat.scalabilityMode : null,
      software: softwareEncoder(stat),
      implementation: typeof stat.encoderImplementation === 'string' ? stat.encoderImplementation : null,
      encodeTime: finite(stat.totalEncodeTime),
      frames: Number(stat.framesEncoded ?? 0),
      limits: durations
        ? {
            cpu: finite(durations.cpu) ?? 0,
            bandwidth: finite(durations.bandwidth) ?? 0,
            other: finite(durations.other) ?? 0,
          }
        : null,
    };
  });
  if (!named && reading.layers) reading.limitation = 'unknown';
  return reading;
}

/**
 * Полоса отправителя, бит/с, ниже которой кодировать нечем: самый скромный наш слой — 100 кбит/с (`profiles.ts`).
 */
export const STARVED_BPS = 100_000;

/**
 * Насколько уверенно кодировщику не дали полосы: `measured` — по замеру (распределитель дал ноль, оценка полосы ниже
 * самого скромного слоя), `named` — только по слову браузера (`qualityLimitationReason === 'bandwidth'`), `false` —
 * свидетельства нет.
 */
export type Starved = false | 'named' | 'measured';

/**
 * Кодировщику не дали полосы (К4, 20.12.2026): распределитель дал кодировщику ноль, оценка полосы ниже самого
 * скромного слоя или браузер сам назвал причину. На пути TCP так и бывает: очередь отправки стоит за потерянным
 * сегментом, оценка проваливается, кодировщик перестаёт выдавать кадры — а захват при этом исправен. Сторож камеры
 * (`camera-guard.ts`) по этому признаку придерживает перезахват: перезахват тут ничего не лечит, а зрителям даёт ещё
 * одну паузу. Ничего не известно — не голод: придержать лечение можно только по свидетельству.
 *
 * Сила свидетельства (ревью волны 20.12.2026): слово браузера `bandwidth` бывает и при полосе на полслоя, когда
 * кадры всё же идут, — по нему одному придержка короткая; долгая — только по замеру.
 */
export function encoderStarved(sample: {
  limitation: string;
  availableBps: number | null;
  targetBps: number | null;
}): Starved {
  if (sample.targetBps !== null && sample.targetBps <= 0) return 'measured';
  if (sample.availableBps !== null && sample.availableBps < STARVED_BPS) return 'measured';
  return sample.limitation === 'bandwidth' ? 'named' : false;
}

/**
 * Потолок битрейта слоя, бит/с, ниже которого слой считается выключенным (05.12.2026).
 *
 * ОТКУДА 10. Для слоя, на который никто не подписан, LiveKit в Firefox не полагается на один
 * `active = false` («FireFox does not support setting encoding.active to false»): там же он ставит
 * `maxBitrate = 10`, `scaleResolutionDownBy = 4` и `maxFrameRate = 2`
 * (`livekit-client/src/room/track/LocalVideoTrack.ts:773-783`, версия 2.26.3). На 10 бит/с кадров
 * практически нет: `framesEncoded` стоит, а отчёт и — если браузер `active` не принял — параметры
 * говорят «слой включён». Сторож камеры видел «смотрят, а кадры стоят» и перезахватывал камеру.
 * Тот же признак уже читает `retune.ts`, чтобы не разбудить погашенный слой настоящим битрейтом.
 *
 * ПОЧЕМУ 1 КБИТ/С, А НЕ РОВНО 10. Видео с таким потолком не бывает: самый скромный наш слой —
 * 100 кбит/с (`profiles.ts`), так что настоящий слой под порог не попадёт. А равенство сломалось бы
 * молча, поменяй библиотека 10 на 1 или 100, — и ложные перезахваты вернулись бы.
 */
export const SLEEPING_LAYER_BPS = 1_000;

/** Выключен ли слой отправителя: прямо (`active: false`) или потолком битрейта, как LiveKit в Firefox. */
function layerOff(encoding: { active?: boolean; maxBitrate?: number }) {
  if (encoding.active === false) return true;
  const cap = encoding.maxBitrate;
  return typeof cap === 'number' && Number.isFinite(cap) && cap < SLEEPING_LAYER_BPS;
}

/**
 * Смотрит ли кто-то это видео прямо сейчас — то есть должны ли кадры кодироваться (05.12.2026).
 *
 * «Не смотрят» — любое из: отдача приостановлена SDK (`paused`); в отчёте нет ни одного слоя; отчёт
 * называет спящий слой (`dormant` — так было и раньше, но это видно только в Chromium); в параметрах
 * отправителя выключен хотя бы один слой. Последнее — для Firefox и Safari: `active` в `outbound-rtp`
 * они не пишут, а dynacast выключает слои именно через параметры отправителя, и там это видно всем.
 * Выключенный слой — `active: false` или потолок битрейта ниже {@link SLEEPING_LAYER_BPS}: так LiveKit
 * гасит слой в Firefox, где `active` в параметрах может остаться `true`.
 *
 * СМОТРЯТ, ПОКА НЕ СПИТ ХОТЬ ОДИН СЛОЙ (ревью волны 2, L12). Раньше «не смотрят» ставил любой выключенный слой:
 * сторож брал счётчик кадров у самого крупного, а его dynacast усыпляет первым. Но со слоями камеры в браузерах
 * верхний слой спит почти всегда, когда крупно никто не смотрит, — и сторож был слеп к настоящему отказу. Теперь
 * счётчик — у верхнего из бодрствующих (`readUpstream`), и правило «хоть один не спит» безопасно: спящий слой его
 * не даёт.
 *
 * `encodings` — `sender.getParameters().encodings`; `null` или пустой список — параметров нет (нет
 * отправителя, браузер бросил исключение): судим по одному отчёту, как раньше. Слой без поля `active`
 * активен — таково умолчание WebRTC; `maxBitrate` не числом (`undefined`, `NaN`) — потолка нет.
 */
export function upstreamWatched(
  reading: UpstreamReading,
  encodings: readonly { active?: boolean; maxBitrate?: number }[] | null,
  paused: boolean,
): boolean {
  if (paused || reading.layers === 0 || reading.awake === 0) return false;
  return !encodings?.length || encodings.some((encoding) => !layerOff(encoding));
}

/** Разница двух отчётов одного источника: замер для сторожа и секунды для сводки отдачи. */
export interface UpstreamDelta {
  seconds: number;
  bytes: number;
  encodeMs: number | null;
  limited: { cpu: number; bandwidth: number; other: number };
}

export function upstreamDelta(previous: UpstreamReading | undefined, next: UpstreamReading): UpstreamDelta {
  const none = { seconds: 0, bytes: 0, encodeMs: null, limited: { cpu: 0, bandwidth: 0, other: 0 } };
  if (!previous || next.at <= previous.at) return none;
  const seconds = (next.at - previous.at) / 1000;
  const bytes = Math.max(0, next.bytes - previous.bytes);
  const before = previous.top;
  const after = next.top;
  // Другой верхний слой (переопубликация, simulcast перестроился) — его счётчики начались заново.
  const same = !!before && !!after && before.id === after.id;
  const frames = same ? after!.frames - before!.frames : 0;
  const encodeMs =
    same && frames > 0 && after!.encodeTime !== null && before!.encodeTime !== null
      ? Math.max(0, ((after!.encodeTime - before!.encodeTime) * 1000) / frames)
      : null;
  const limit = (key: 'cpu' | 'bandwidth' | 'other') =>
    same && after!.limits && before!.limits ? Math.max(0, after!.limits[key] - before!.limits[key]) : 0;
  return {
    seconds,
    bytes,
    encodeMs,
    limited: { cpu: limit('cpu'), bandwidth: limit('bandwidth'), other: limit('other') },
  };
}
