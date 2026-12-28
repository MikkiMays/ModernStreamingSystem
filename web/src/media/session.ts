import {
  Room,
  RoomEvent,
  Track,
  TrackEvent,
  type RemoteTrack,
  type RemoteTrackPublication,
  type RemoteParticipant,
  LocalVideoTrack,
  LocalAudioTrack,
  ConnectionQuality,
  DisconnectReason,
  type Participant,
  type LocalTrack,
  createLocalAudioTrack,
  RemoteAudioTrack,
  ConnectionState,
  type VideoCaptureOptions,
  version,
} from 'livekit-client';
import { ApiError, type RoomApi } from '../api/client';
import { Store } from '../core/store';
import { notePermission } from '../core/insight';
import { RecoveryWindow } from '../core/recovery';
import {
  cameraHint,
  fitSource,
  screenFps,
  screenHint,
  screenOptions,
  type ScreenMode,
  cameraCapture,
  cameraRateSatisfied,
  touchFirst,
  cameraOptions,
  forcedCameraConstraints,
  policyLevel,
  policySourceOf,
  type ScreenProfile,
} from './profiles';
import { layerSwitches, probeQueries, sameShape, type CodecDecision, type Codec } from './codec-policy';
import {
  CodecPlanner,
  type CodecInfo,
  type PlanInput,
  type PlannerAction,
  type PublishSource,
} from './codec-planner';
import {
  gpuHint,
  legacySvcEncodings,
  policyPlatform,
  probeEncoders,
  sendableCodecs,
  watchCpuPressure,
} from './codec-probe';
import { layerClassOf } from './layer-class';
import { CameraLoad, cameraLoadLadder, cameraLoadSignal } from './camera-load';
import { rememberLayout, retune } from './retune';
import {
  cameraEvidence,
  CameraGuard,
  captureState,
  type CameraKind,
  type CameraLook,
  type HealRequest,
} from './camera-guard';
import { CameraLog } from './camera-log';
import { pageCodecMemory } from './codec-memory';
import { allowedScreen, qualityRules, settleMs, type LayerClass } from './capabilities';
import { readScreenSample, ScreenReadiness } from './screen-ready';
import { reconnectAction, type ReconnectTrigger } from './reconnect-plan';
import {
  readPreferences,
  savePreferences,
  type AudioPreferences,
  type Preferences,
} from '../core/preferences';
import { setMeetingDeafened, signal } from '../core/sounds';
import { MicSentinel } from './mic-sentinel';
import { micSlowDetail, PressTimer, type MicPress } from './mic-press';
import { allowed, backgroundSupport, NO_BACKGROUND, type BackgroundSupport } from './background-effect';
import { CameraBackground, ensureRawOnSenders } from './background/camera';
import type { BackgroundEffect } from './background/effect';
import { captureVideoTrack } from './background/processor';
import { recallVolume, rememberVolume } from '../core/volumes';
import { SpeechDownmix } from './downmix';
import { receivedLevel, waitForPause } from './speech-pause';
import { applyVolumeNow } from './volume';
import {
  audioCapture,
  audioProcessing,
  captureTrack,
  CordAudioProcessor,
  microphoneOptions,
  needsAudioProcessor,
  warmAudioProcessor,
} from './audio';
import { VoiceLevels } from './levels';
import {
  browserCapture,
  ownAudioLeaks,
  type CaptureAdapter,
  type ScreenAudioEvent,
  type ScreenAudioSource,
} from './capture';
import {
  encoderStarved,
  readUpstream,
  upstreamDelta,
  upstreamWatched,
  type UpstreamReading,
} from './encoder-health';
import { LiveHealth } from './live-health';
import { VideoPauses } from './video-pause';
import { PauseMeter, videoSourceOf } from './freeze-stats';
import { CameraFreezes, cameraStep, OrderedPath, PathHint } from './ordered-path';
import { VideoSilence } from './video-silence';
import { CameraWatch, type CameraAction } from './camera-watch';
import { videoPool } from './video-pool';
import { linkChanged, unknownLink, type LinkState } from './link-quality';
import { PathRetry, RetryLog, starvedUplink } from './path-retry';
import { LocalNetworks } from './local-networks';
import { SilenceWatch, transportKeepalives } from './silence-watch';
import { udpOpen, type IceServerLike } from './udp-probe';
import { offersTls, readRelayOnly, relayOnlyConfig } from './turn-tls';
import { profileFor, type PlayoutClass } from './playout';
import {
  holdFor,
  installReceiveHold,
  releaseReceiveHold,
  setReceiveHold,
  suspendReceiveHold,
} from './receive-hold';
import { installLayerLabels } from './layer-labels';
import { installStartHint } from './start-hint';
import {
  PlayoutController,
  type PlayoutReport,
  type PlayoutTrack,
  type TransportStats,
} from './playout-control';
import { CallQuality, codecOf, type CallReport } from './call-quality';
import { RxQuality, type RxSummary } from './rx-quality';
import { waitForPublishPermissions } from './publish-permissions';
import { PreviewImages, ScreenPreviewSource, encodePreview, decodePreview } from './screen-preview';
import { currentPlatform, localMusicAllowed, type Platform } from './platform';
import { MusicPlayer, type MusicReport } from './music-player';
import { musicGain } from './music-sync';
import { ServerClock } from '../core/server-clock';
import type { MusicState } from '../core/services';
import {
  AudioWaker,
  MicInterruptions,
  PageLifecycle,
  ScreenWake,
  wantsWakeLock,
  type MicGap,
  type ReturnInfo,
} from './background';
import { choosePipSource, PictureInPicture } from './pip';
import { readZoom, type Zoom } from './cameras';
import type { AttachedRoom, MediaEncryption, MediaTrouble } from './encryption';
import { t } from '../i18n';
import { classify, failureText, FriendlyError, noteFailure, type Place } from '../core/failure';

export interface MediaTile {
  id: string;
  participantId: string;
  name: string;
  source: Track.Source;
  track: Track;
  local: boolean;
  muted: boolean;
}
export interface MediaState {
  status: 'idle' | 'connecting' | 'connected' | 'recovering' | 'ended';
  remaining: number;
  microphone: boolean;
  camera: boolean;
  screen: boolean;
  error: string | null;
  quality: ConnectionQuality;
  /**
   * Сеть не пропускает звонок (R149): сигнал до SFU дошёл, а путь для звука и видео — нет, и медиа
   * в этом входе не вставало ни разу. `tls` — сервер предлагал TURN по TLS на 443, и не помог даже
   * он. Попытки идут дальше сами ({@link BLOCKED_RETRY_MS}); `null` — не тот случай.
   */
  blocked: { tls: boolean } | null;
  /**
   * Сигнал переподключается, а встреча держится на живом пути (`signalLost`): звук и видео идут, но команды
   * (микрофон, камера, подписки) до узла не доходят. Ничего не блокирует — повод для тихой подсказки.
   */
  signalHeld: boolean;
  /**
   * Показать ли человеку тихую строку удержания (`signalHeld`): удержание длится {@link HOLD_NOTICE_AFTER_MS}
   * или человек переключил микрофон, камеру или показ, пока оно идёт. Только для отрисовки — на переподключение
   * не влияет. Вне удержания всегда `false`.
   */
  holdNotice: boolean;
}
export interface DeviceChoice {
  microphone?: string;
  camera?: string;
  speaker?: string;
}
/**
 * Что уходит в сеть на самом деле.
 *
 * Профиль — это просьба, а не факт. Камера, которая не умеет 2560×1440, молча отдаёт
 * 1920×1080; кодировщик, которому тесно, молча роняет частоту. Пока эти числа нигде не
 * показывались, «заявлено 60, идёт 40» невозможно было ни увидеть, ни опровергнуть.
 */
export interface OutboundVideo {
  source: 'camera' | 'screen';
  width: number;
  height: number;
  fps: number;
  /** Мегабиты в секунду по разнице счётчиков за интервал. */
  mbps: number;
  /**
   * `qualityLimitationReason`: почему кодировщик отдаёт меньше, чем его просили. `unknown` — браузер
   * её не называет (Safari).
   */
  limitation: string;
  /**
   * Какую частоту у этой дорожки просили. Нужна, чтобы отличить «кодировщику тесно» от
   * «источник столько и не даёт»: кодировщик о втором не сообщает ничего — с его точки
   * зрения он успевает за всем, что ему приносят.
   */
  targetFps: number;
  /** Сколько кадров даёт сама камера или экран (`getSettings().frameRate`), если браузер говорит. */
  sourceFps?: number;
  /**
   * Есть ли слой, который опубликован, но сейчас не отправляется.
   *
   * Так выглядит dynacast: пока никто не смотрит крупно, верхний слой спит, и в сеть уходит
   * тот, что помельче. Это не понижение качества — стоит кому-нибудь развернуть плитку, и
   * слой проснётся, — но без этого признака плашка показывала бы 720p при выбранном 1080p
   * и читалась бы как «настройка не применилась».
   */
  dormant: boolean;
  /**
   * Идёт ли ещё окно разгона после публикации или смены уровня. Пока идёт, теснота канала —
   * расписание, а не поломка, и плашка называет её разгоном (`outbound-note.ts`).
   */
  settling: boolean;
}

/**
 * Сколько встреча держится на живом пути без сигнала (R151, `signalLost`), прежде чем честно уйти в
 * восстановление: дольше — это уже не опоздавший сигнал, а встреча, в которой ничего нельзя сделать.
 */
export const SIGNAL_HOLD_MAX_MS = 180_000;
/**
 * Через сколько удержания без сигнала (`signalLost`) человеку показывается тихая строка (`holdNotice`).
 *
 * ЗАЧЕМ (задача 7, 06.12.2026). Во время удержания статус — «на связи», а переключения микрофона, камеры и
 * показа ждут очереди сигнала: человек говорит, его не слышат, и экран этого не объясняет. Короткий миг сигнала
 * (меньше трёх секунд) строки не стоит — она бы мигала; переключение во время удержания показывает её сразу.
 */
export const HOLD_NOTICE_AFTER_MS = 3_000;
/**
 * Сколько опрос статистики (раз в 2 с, `tunePlayout`) ждёт ответа. Не дождался — чтения на этом шаге нет:
 * ни один счётчик не вырос, а следующий опрос идёт как обычно, и опоздавший ответ отбрасывается.
 *
 * ЗАЧЕМ (05.12.2026). Опросы не накладываются друг на друга, и один `getStats`, который не вернулся,
 * останавливал их навсегда — а с ними и всё, что на них стоит: проверку пути при удержании без сигнала
 * (`signalLost`), запас буфера, сторожей пути и молчания. Четыре секунды — два шага опроса: меньше окна, за
 * которое путь считается живым ({@link RTP_ALIVE_MS}), так что зависшая статистика при удержании старит
 * свидетеля сама, и плашка появляется через это окно и шаг опроса, а не через три минуты.
 */
export const STATS_TICK_TIMEOUT_MS = 4_000;
/**
 * Паузы между попытками SDK вернуть сигнал, пока встреча держится на живом пути (`retryDelay`): по лестнице,
 * дальше — {@link SIGNAL_RETRY_CAP_MS}, каждая — со случайным множителем от `1 - SIGNAL_RETRY_JITTER` до
 * `1 + SIGNAL_RETRY_JITTER`. Ядро зависает у всех сразу: ровный шаг водил бы всех участников всех встреч к
 * шлюзу узла в ногу, а так за три минуты удержания выходит около двадцати попыток, и вразнобой.
 */
export const SIGNAL_RETRY_MS = [1_000, 2_000, 4_000, 8_000] as const;
export const SIGNAL_RETRY_CAP_MS = 10_000;
export const SIGNAL_RETRY_JITTER = 0.2;
/**
 * Сколько путь считается живым после последнего роста счётчиков (`pathAlive`): байт RTP — пять секунд, STUN
 * выбранной пары — десять.
 *
 * ЧТО ИЗМЕНИЛОСЬ (05.12.2026). Окно было одно, 5 с. Но STUN идёт редко — Chrome пингует стабильную пару раз
 * в ≈ 2,5 с, а опрос статистики — раз в 2 с: между двумя увиденными ростами бывает и 4 с, и при смене пары
 * или запоздавшем опросе пяти секунд не хватало — удержание без сигнала кончалось ложной плашкой. Сторож
 * молчания (`silence-watch.ts`, `SILENCE_MS`) ждёт того же свидетеля 6 с; здесь было на шаг опроса больше — 7 с.
 *
 * Живой замер 06.12.2026 (стенд, одиночный участник, выбранная пара): в Chromium счётчик растёт не реже раза
 * в 2,0 с, в Firefox растёт только `responsesReceived`, с разрывами 4,1–5,3 с. Опрос раз в 2 с видит такой
 * разрыв как 6 с, а с одним пропущенным чтением — как 8 с: семи не хватало, теперь десять (задача 7).
 */
export const RTP_ALIVE_MS = 5_000;
export const KEEPALIVE_ALIVE_MS = 10_000;
/**
 * Сколько помнится подтверждённая смена сетей (`watchNetworks`): путь умер за это время — resume. Двенадцать
 * секунд (с 06.12.2026; было 8, потом 10) — это десять секунд, которые путь считается живым после последнего
 * роста STUN-счётчика ({@link KEEPALIVE_ALIVE_MS}, по замеру 06.12.2026), и две секунды шага опроса
 * статистики: в Firefox кроме этой памяти заметить умерший путь некому.
 */
export const NETWORK_CHANGE_WATCH_MS = 12_000;
/** Фон снят за застывания конвейера (R189, И5): через сколько пробовать снова и сколько раз за встречу. */
export const BACKGROUND_RETRY_MS = 60_000;
export const BACKGROUND_RETRIES = 3;
/**
 * Сколько ждать, пока система сама снимет заглушку с удержанного микрофона телефона, прежде чем
 * захватывать его заново при включении (R147, R160): по возвращении на экран она снимает её сама.
 */
export const MIC_UNMUTE_GRACE_MS = 600;
/** Сколько встреча ждёт, чтобы взять микрофон с предвхода, прежде чем отпустить его (R160). */
export const HANDED_MICROPHONE_MS = 15_000;
/**
 * Пауза между попытками, пока сеть не пропускает звонок (R149). Сама попытка — до 10 с ожидания ICE
 * (`peerConnectionTimeout`), и всё это время ядро видит участника в SFU; цикл короче окна
 * восстановления ядра (20 с), поэтому вход не истекает, пока человек ищет сеть получше.
 */
export const BLOCKED_RETRY_MS = 5_000;

/**
 * Тип сети (`navigator.connection.type`), который что-то говорит о сети. `none`, `unknown`, `other`, `mixed` и
 * прочее — не тип, а провал или незнание: `wifi → none → wifi` — тот же Wi-Fi, а не две смены (задача 7, ревью).
 */
const KNOWN_CONNECTION_TYPES = new Set(['wifi', 'cellular', 'ethernet', 'bluetooth', 'wimax']);
function knownConnectionType(type: string | undefined) {
  return type !== undefined && KNOWN_CONNECTION_TYPES.has(type) ? type : undefined;
}
/** Network Information API: есть в Chrome и браузерах на Chromium, нет в Safari и Firefox. */
function connection(): (EventTarget & { type?: string }) | undefined {
  return (navigator as Navigator & { connection?: EventTarget & { type?: string } }).connection;
}
/**
 * Свой `AudioContext` для звука собеседников, а не созданный SDK.
 *
 * ЗАЧЕМ (E12). SDK создаёт контекст сам при каждом подключении и закрывает его при обрыве: после
 * полного переподключения — а на телефоне оно случается после фона — новый контекст рождается без
 * жеста человека и на iOS молчит до первого касания. Свой контекст живёт всю встречу, переживает
 * переподключения, и разбудить его после фона или обычного звонка можем мы сами (`AudioWaker`).
 * `latencyHint` — как у SDK.
 */
/**
 * Не дать LiveKit снять камеру с отправителя из-за заминки захвата (R189, И1).
 *
 * `LocalTrack` слушает `mute` у захвата и через 5 с зовёт `pauseUpstream` (`LocalTrack.ts:448-455`):
 * `sender.replaceTrack(null)` у основного и запасного отправителей (`LocalVideoTrack.ts:138-143`) и
 * «заглушена» серверу — у всех зрителей плитка гаснет, а у самого кнопка горит. Chromium шлёт `mute`,
 * когда кадров нет 25 интервалов (0,8 с при 30 кадрах): USB, драйвер, перенастройка источника. Сторож
 * камеры лечит это перезахватом, а пока лечит — зритель держит последний кадр, не аватар.
 *
 * Перекрывается у экземпляра, а не у прототипа: это только камера, и перезапуск дорожки (`restart`,
 * `unmute`, смена устройства) экземпляр не меняет — перекрытие его переживает. `resumeUpstream`
 * после этого ничего не делает сам: отправка не останавливалась.
 */
const SHIELDED = Symbol('cord:upstream-shield');
function shieldCameraUpstream(track: LocalVideoTrack) {
  const marked = track as LocalVideoTrack & { [SHIELDED]?: true };
  if (marked[SHIELDED]) return;
  marked[SHIELDED] = true;
  Object.defineProperty(track, 'pauseUpstream', {
    configurable: true,
    writable: true,
    value: async () => {
      console.info('[cord] camera capture stalled; keeping the sender attached (R189)');
    },
  });
}
/**
 * Слои отправителя своей видеодорожки — какие из них включены (05.12.2026). Сторожу камеры нужно знать,
 * смотрит ли кто-то, а Firefox и Safari не пишут `active` в `outbound-rtp`: слой, выключенный dynacast,
 * в их отчёте не отличить от вставшего кодировщика. В параметрах отправителя это видно во всех
 * браузерах (`upstreamWatched`: выключен хотя бы один слой — «не смотрят», как в Chromium). Вместе с
 * `active` нужен и `maxBitrate`: в Firefox LiveKit гасит слой потолком в 10 бит/с, а не одним `active`.
 * Отправителя нет (дорожка ещё не опубликована, идёт переопубликация) или браузер бросил исключение —
 * `null`: судим по одному отчёту, как раньше.
 */
function encodingsOf(track: LocalVideoTrack): readonly { active?: boolean; maxBitrate?: number }[] | null {
  try {
    return track.sender?.getParameters().encodings ?? null;
  } catch {
    return null;
  }
}
/** Разрешение на камеру отозвано — лечить нечего (И4); браузер без `permissions.query` — считаем, что есть. */
async function cameraPermissionDenied(): Promise<boolean> {
  try {
    const status = await navigator.permissions?.query({ name: 'camera' as PermissionName });
    return status?.state === 'denied';
  } catch {
    return false;
  }
}
/**
 * Жив ли захват своей дорожки устройства. У микрофона с обработчиком `mediaStreamTrack` — выход
 * шумодава, он «жив», даже когда сам микрофон кончился (`captureTrack`).
 */
function liveCapture(track: LocalTrack) {
  const raw =
    track instanceof LocalAudioTrack
      ? captureTrack(track)
      : track instanceof LocalVideoTrack
        ? captureVideoTrack(track)
        : track.mediaStreamTrack;
  return raw.readyState === 'live';
}
function createAudioContext(): AudioContext | null {
  const Context =
    typeof window !== 'undefined'
      ? (window.AudioContext ?? (window as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext)
      : undefined;
  if (!Context) return null;
  // 48 кГц (R147): обработчик шумодава (`CordAudioProcessor`) работает на этом же контексте, а при
  // другой частоте (Android — 44,1, гарнитура Bluetooth — 16) заводил свой, второй, — и его в фоне не
  // будил никто: отправитель слал тишину при «живом» микрофоне. Один контекст — один будильник.
  try {
    return new Context({ latencyHint: 'interactive', sampleRate: 48000 });
  } catch {
    try {
      return new Context({ latencyHint: 'interactive' });
    } catch {
      return null;
    }
  }
}

/** Звук показа от оболочки (E01-B3) на время одного показа. */
interface ScreenAudioLink {
  unwatch: () => void;
  /** Дорожка от оболочки; пока видео не опубликовано — ждёт его. */
  track?: MediaStreamTrack;
  published?: LocalTrack;
  /** Видео показа опубликовано — звук можно публиковать рядом. */
  live: boolean;
  /** Показ кончился: опоздавшая дорожка останавливается. */
  closed: boolean;
  abort: AbortController;
  linger?: ReturnType<typeof setTimeout>;
}

/** This is the only owner of the Room and capture tracks. React only subscribes. */
/** Сколько ждать новой дорожки показа после снятия старой, прежде чем счесть показ оконченным. */
export const SCREEN_GONE_GRACE_MS = 400;

/** Сколько байт медиа пришло всего по отчётам опроса — растёт между опросами, значит, путь жив. */
export function inboundBytes(reports: readonly RTCStatsReport[], kind?: 'audio' | 'video') {
  let total = 0;
  for (const report of reports)
    report.forEach((stat) => {
      if (stat.type !== 'inbound-rtp' || typeof stat.bytesReceived !== 'number') return;
      if (kind && (stat.kind ?? stat.mediaType) !== kind) return;
      total += stat.bytesReceived;
    });
  return total;
}
/** Музыку переподписывать по раздутому буферу — не чаще раза в минуту (R118): каждая — провал звука. */
export const MEDIA_RESET_GAP_MS = 60000;
/** Сколько плитка держит снимок камеры на переподписке, если новая дорожка так и не пришла. */
export const HOLD_CAMERA_MS = 6000;
/** Пауза между «отписаться» и «подписаться» у дорожки, которая так и не пришла: SFU должен успеть первое. */
const SUBSCRIPTION_TOGGLE_MS = 250;
/** Сколько шифрованная встреча ждёт конца прежнего сеанса этой страницы; дольше — отказ: слой застал бы живое соединение. */
const PREVIOUS_END_MS = 10_000;
/** Сколько ждать часть страницы с шифрованием. */
const LAYER_LOAD_MS = 30_000;
/** Сколько поднятому слою молчать; дольше — отказ: иначе человек сидел бы во встрече без звука и картинки. */
const LAYER_ANSWER_MS = 5_000;
/**
 * Концы прежних сеансов этой страницы: встречи на ней сменяются без перезагрузки, а соединения у страницы общие. Не
 * отклоняется никогда.
 */
let pageEnd: Promise<unknown> = Promise.resolve();
/** Из них — ещё не конченные шифрованные; `null` — таких нет, и открытой встрече ждать нечего. */
let sealedEnd: Promise<unknown> | null = null;
/** Прежняя шифрованная встреча соединений странице не вернула: до перезагрузки здесь не соединится никто. */
let pageHeld = false;

function within<T>(ms: number, promise: Promise<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new DOMException('timed out', 'TimeoutError')), ms);
    promise.then(resolve, reject).finally(() => clearTimeout(timer));
  });
}
const heldPage = () =>
  new DOMException('the page still holds connections of an ended meeting', 'InvalidStateError');
/** Чья это группа показа (`playoutGroup`): участник — до последнего двоеточия. */
const ownerOf = (group: string) => group.slice(0, group.lastIndexOf(':'));
/**
 * Сколько дорожка бота музыки ещё принимается (заглушённой) после того, как музыка пошла с устройства.
 *
 * ЗАЧЕМ (07.12.2026, план музыки, задача 7). Плеер может откатиться на живую дорожку в первые же мгновения:
 * браузер отверг `play()` без жеста — а захват бота уже случился. Отписка и новая подписка — это провал
 * живого звука на время переподписки и набора запаса; пока дорожка принимается, откат — просто громкость
 * обратно. Дальше дорожка отпускается: трафик и место в SFU.
 */
export const MUSIC_UNSUBSCRIBE_MS = 2000;

/**
 * Тёплая камера на iPhone (R201, владелец: «при частом включении видео… включаются с задержкой, а также бывает часто
 * переспрашивает даже при включении видео камеры»). LiveKit на выключение останавливает камеру, а на включение
 * захватывает заново (`getUserMedia`); Safari на iOS при этом бывает, что спрашивает разрешение снова (WebKit 228317,
 * 210104), а новый захват видео перестраивает аудиосессию и на мгновение глушит микрофон (`mic-slow` с `wake`).
 * Поэтому на iOS выключение мягкое: дорожка остаётся захваченной, кадров не шлёт, SFU знает «камера выключена»;
 * включение в этот срок — мгновенное, без захвата и без вопроса. Через срок камера отдаётся системе по-настоящему —
 * индикатор гаснет, как и раньше.
 */
const CAMERA_WARM_MS = 15_000;

/**
 * Чем закончилось медиа — для встречи (Р-186), рядом со словами для человека: `duplicate` — место забрало другое окно
 * того же участника; `removed` — исключён ведущим; `revoked` — встречи для него больше нет; `failed` — ядро отказало;
 * `lost` — связь не вернулась за срок. Вида нет — обычный конец: место освобождается, как у всех, кроме `duplicate`.
 */
export type MediaEnd = 'duplicate' | 'removed' | 'revoked' | 'failed' | 'lost';

/** Выключенный звук встречи: `micAfter` — вернётся ли с ним микрофон. */
export interface DeafenedState {
  micAfter: boolean;
}

export class MediaSession {
  readonly preferences = new Store(readPreferences());
  readonly state = new Store<MediaState>({
    status: 'idle',
    remaining: 20,
    microphone: false,
    camera: false,
    screen: false,
    error: null,
    quality: ConnectionQuality.Unknown,
    blocked: null,
    signalHeld: false,
    holdNotice: false,
  });
  /**
   * Только TURN по TLS в этом браузере — рычаг поддержки (`turn-tls.ts`, `localStorage['cord:relay']`).
   * Читается один раз на вход: путь, сменившийся посреди встречи, путал бы и человека, и проверку.
   */
  readonly relayOnly = readRelayOnly();
  readonly tracks = new Store<MediaTile[]>([]);
  readonly volumes = new Store<Record<string, number>>({});
  /**
   * «Звук встречи» выключен (R156, Р-40) — как «Отключить звук» у Discord. Голоса, музыка и звук
   * показа глушит `AudioLayer`, плеер кинозала — по этому хранилищу, сигналы — `setMeetingDeafened`;
   * микрофон выключает {@link setDeafened}.
   *
   * Каждая встреча начинается со звуком (R161, Р-54), как с выключенными микрофоном и камерой:
   * выключенное в прошлой встрече сюда не переносится. Переживает только переподключения этой же
   * сессии — она и хранит состояние — и возврат в шифрованную встречу новой строкой: человек из неё
   * не уходил ({@link keepDeafened}). Перезагрузка страницы — новый вход, и звук снова включён.
   */
  readonly deafened = new Store(false);
  /** Был ли включён микрофон, когда выключили звук встречи: включая звук, его возвращают. */
  private micBeforeDeafen = false;
  /** Что мы отдаём прямо сейчас, по измерению, а не по настройке. */
  readonly outbound = new Store<OutboundVideo | null>(null);
  /**
   * Кто сейчас говорит — по данным SFU: сглажено и с задержкой сервера. Им выбирается крупный план
   * в раскладке «Говорящий» (там задержка — достоинство: плитка не прыгает на каждом «угу»), а
   * обводки плиток, списка и лиц в играх читают `levels`.
   */
  readonly speaking = new Store<string[]>([]);
  /** Громкость голоса каждого — меряет сам зритель, без сети (T23, `media/levels.ts`). */
  readonly levels = new VoiceLevels(this.tracks, this.speaking);
  /** Последний кадр чужой демонстрации: participantId → ссылка на картинку. */
  readonly screenPreviews = new Store<Record<string, string>>({});
  /**
   * Чей показ, который мы смотрели, только что кончился (R81): событие со счётчиком, а не
   * значение — два подряд конца показа одного и того же человека различимы. SFU сообщает об
   * этом через `TrackUnpublished` за ~50–100 мс — раньше, чем ядро пришлёт снимок без экрана.
   *
   * Снятие дорожки — ещё не конец показа: смена качества, режима или кодека, откат кодека и
   * переподключение стримящего переопубликовывают ту же демонстрацию. Поэтому ждём
   * {@link SCREEN_GONE_GRACE_MS}: появилась новая дорожка показа — это была переопубликация.
   */
  readonly screenGone = new Store<{ identity: string; seq: number } | null>(null);
  private screenGoneTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private noteScreenGone(identity: string) {
    clearTimeout(this.screenGoneTimers.get(identity));
    this.screenGoneTimers.set(
      identity,
      setTimeout(() => {
        this.screenGoneTimers.delete(identity);
        if (this.disposed) return;
        const participant = this.room.remoteParticipants.get(identity);
        const sharing =
          !!participant &&
          [...participant.trackPublications.values()].some((p) => p.source === Track.Source.ScreenShare);
        if (sharing) return;
        this.screenGone.update((previous) => ({ identity, seq: (previous?.seq ?? 0) + 1 }));
      }, SCREEN_GONE_GRACE_MS),
    );
  }
  private screenCameBack = (publication: RemoteTrackPublication, participant: RemoteParticipant) => {
    if (publication.source !== Track.Source.ScreenShare) return;
    clearTimeout(this.screenGoneTimers.get(participant.identity));
    this.screenGoneTimers.delete(participant.identity);
  };
  private pauses = new VideoPauses();
  /**
   * Чьё видео сейчас стоит и почему (R117, R189, `video-pause.ts`): trackSid → `sfu` (приостановил SFU из-за
   * нашего слабого канала) или `silent` (кадров нет, а SFU молчит), уже после задержки против мигания и без
   * надписей, пока сами переподключаемся. Читают плитки и показ.
   */
  readonly videoPaused = this.pauses.shown;
  /** Сколько пауз видео от SFU за встречу дошло до надписи — для «Диагностики». */
  readonly videoPauseCount = this.pauses.total;
  /** Сколько раз кадры вставали без слова SFU и дошло до надписи — для «Диагностики». */
  readonly videoStallCount = this.pauses.stalls;
  /**
   * Браузер не дал играть видео без жеста (режим энергосбережения на iPhone): кадры приходят, а на экране
   * нет ничего. Нужна кнопка: лечить это само нечем.
   */
  readonly videoBlocked = new Store(false);
  /** Каким путём идёт медиа и насколько ровно. Для показа и для выбора запаса буфера. */
  readonly link = new Store<LinkState>(unknownLink);
  /** На какой платформе идёт встреча — для правил фона (E12, `media/background.ts`). */
  readonly platform: Platform = currentPlatform();
  /**
   * Микрофон захвачен: включён или удержан выключенным ({@link holdMicrophone}). Именно захват держит
   * разговор в фоне на телефоне — Android поднимает на него свой foreground service, Safari оставляет
   * аудиосессию (`docs/mobile.md` §1).
   */
  readonly captured = new Store(false);
  /** Телефон глушил включённый микрофон, пока страница была не на экране (W4). Плашка гасит сама. */
  readonly micGap = new Store<MicGap | null>(null);
  /** «Свернуть в окно» (W2). */
  readonly pip = new PictureInPicture();
  private audioContext = createAudioContext();
  /** Звук собеседников стоит и ждёт касания — после фона, обычного звонка, перезагрузки. */
  readonly audio = new AudioWaker(this.audioContext);
  /** Голос — в оба уха, как бы его ни прислали (R113, `downmix.ts`). */
  private downmix = new SpeechDownmix(this.audioContext);
  /** Общие часы службы для музыки (`core/server-clock.ts`): сверка — с часами в состоянии, пока музыка включена. */
  private musicClock = new ServerClock();
  /**
   * Музыка встречи с устройства (`music-player.ts`): файл по HTTPS, место — по общим часам. Один плеер на
   * встречу; звук — через контекст встречи, тем же путём, что голоса (динамик, эхоподавление). Пока он играет,
   * живая дорожка бота заглушена ({@link setLocalMusic}).
   */
  readonly music = new MusicPlayer({
    context: this.audioContext,
    serverNow: () => this.musicClock.now(),
    resync: () => this.musicClock.resync(),
    refreshFeed: () => this.refreshMusicFeed?.() ?? null,
    onMode: (mode) => this.musicModeChanged(mode),
  });
  /**
   * «Спроси службу музыки сейчас» — встреча подключает свою ленту (`MusicFeed.kick`). Зовёт плеер, заметив сон
   * машины: запрос ленты, начатый до сна, мог повиснуть на мёртвом соединении. Промис исполняется со следующим
   * ответом ленты.
   */
  refreshMusicFeed: (() => Promise<boolean>) | null = null;
  /**
   * Как этот слушатель слышит музыку: `idle` — музыки во встрече нет; `local` — с устройства, бот заглушён;
   * `live` — живой дорожкой бота (платформа не та, рычаг `live`, откат плеера, служба постарше).
   */
  readonly musicMode = new Store<'idle' | 'local' | 'live'>('idle');
  /** Музыка с устройства разрешена (`localMusicAllowed`). Один раз на вход, как `relayOnly`. */
  private readonly localMusic = localMusicAllowed(this.platform);
  /** Последнее состояние музыки от встречи ({@link applyMusic}). */
  private musicState: MusicState | undefined;
  /** Лента отвечает ({@link applyMusic}): нет — через `FEED_LOST_MS` плеер уйдёт на бота. */
  private musicFeedAlive = true;
  /** В окне сводки качества музыка шла живой дорожкой (`musicMode` = `live`) — {@link musicReport}. */
  private musicLiveSeen = false;
  /** Плеер играет файл (`onMode('local')`): живая дорожка бота должна молчать. */
  private playerLocal = false;
  /** Чья дорожка звука заглушена ради музыки с устройства — бота; `null` — ничья. */
  private mutedBot: string | null = null;
  /** Боты музыки по данным ядра ({@link setServiceParticipants}). */
  private musicBots = new Set<string>();
  /** Дорожку заглушённого бота можно не принимать вовсе ({@link MUSIC_UNSUBSCRIBE_MS}). */
  private botDropped = false;
  private botDropTimer?: ReturnType<typeof setTimeout>;
  private wake = new ScreenWake();
  private micGaps = new MicInterruptions();
  private watchedMic: MediaStreamTrack | null = null;
  private micGapTimer?: ReturnType<typeof setTimeout>;
  private lifecycle: PageLifecycle;
  private previousVolumes = new Map<string, number>();
  /** Номер участника → устойчивый ключ в памяти громкостей. См. `core/volumes.ts`. */
  private volumeKeys = new Map<string, string>();
  /** Имена участников со слов ядра: в шифрованной встрече медиасервер их не знает. */
  private readonly names = new Map<string, string>();
  private volumeRoom = '';
  private watchedParticipant: string | null = null;
  watchScreen(participantId: string | null) {
    this.watchedParticipant = participantId;
    this.syncSubscriptions();
    this.syncBackground();
  }
  private shouldSubscribe(identity: string, source: Track.Source) {
    // Музыка давно и ровно играет с устройства — живая дорожка бота не нужна: ни сторож, ни переподписка,
    // ни возврат связи её не вернут.
    if (source === Track.Source.Microphone && identity === this.mutedBot && this.botDropped) return false;
    return (
      ![Track.Source.ScreenShare, Track.Source.ScreenShareAudio].includes(source) ||
      identity === this.watchedParticipant
    );
  }
  private syncSubscriptions = () => {
    for (const participant of this.room.remoteParticipants.values())
      for (const publication of participant.trackPublications.values()) {
        const wanted = this.shouldSubscribe(participant.identity, publication.source);
        if (publication.isDesired !== wanted) publication.setSubscribed(wanted);
      }
  };
  /**
   * Кадр превью чужого показа — от ядра (`preview` в сокете комнаты), не из канала данных SFU:
   * права на данные LiveKit участникам не выдаются (`CanPublishData(false)`), и `publishData`
   * молча терялся — это и был «только зелёный фон» (R07).
   */
  acceptPreview(participantId: string, image: string) {
    if (this.disposed || !image) return;
    const bytes = decodePreview(image);
    if (!bytes.byteLength) return;
    const url = this.previewImages.accept(participantId, bytes);
    this.screenPreviews.update((previews) => ({ ...previews, [participantId]: url }));
  }
  private dropPreview(participantId: string) {
    if (!this.screenPreviews.get()[participantId]) return;
    this.previewImages.forget(participantId);
    this.screenPreviews.update(({ [participantId]: _, ...rest }) => rest);
  }
  /**
   * Показывать ли комнате, что у нас на экране.
   *
   * Начинается вместе с показом и заканчивается вместе с ним. Настройка выключает именно
   * отправку: смотреть чужие превью можно и не отдавая своего — это разные решения, и
   * запрещать первое из-за второго не за что.
   */
  private syncPreview() {
    const track = this.screenTracks.find((item) => item instanceof LocalVideoTrack);
    // Превью выключено в окне выбора экрана (R80) или встреча зашифрована — кадры идут через ядро, и оно бы их
    // увидело: не снимаются и не уходят.
    if (!(track instanceof LocalVideoTrack) || this.profile.preview === false || this.sealed()) {
      this.previewSource.stop();
      return;
    }
    this.previewSource.start(track.mediaStreamTrack, (bytes) => {
      if (this.disposed || this.room.state !== 'connected') return;
      // Через ядро (`screen.preview`): оно проверяет, что кадр шлёт показывающий, и раздаёт
      // его сокетам комнаты мимо журнала событий. Ответ не нужен — следующий кадр через 5 с.
      void this.api
        .command({ type: 'screen.preview', commandId: crypto.randomUUID(), image: encodePreview(bytes) })
        .catch(() => {});
    });
  }
  toggleParticipantMute(id: string) {
    const volume = this.volumes.get()[id] ?? 1;
    if (volume > 0) {
      this.previousVolumes.set(id, volume);
      this.setVolume(id, 0);
    } else this.setVolume(id, this.previousVolumes.get(id) ?? 1);
  }
  private audioChange: Promise<void> = Promise.resolve();
  readonly recovery: RecoveryWindow;
  readonly room: Room;
  private disposed = false;
  private generation = 0;
  private deadlineTimer?: ReturnType<typeof setInterval>;
  private reconnectTimer?: ReturnType<typeof setTimeout>;
  private connecting = false;
  private screenTracks: LocalTrack[] = [];
  private deviceTracks = new Map<Track.Source, LocalTrack>();
  private captureSize = { width: 1920, height: 1080 };
  private profile = this.preferences.get().screen;
  /** Что человек выбрал для камеры. Меняется только им, и только это попадает в настройки. */
  private cameraProfile = this.preferences.get().camera;
  private cameraChange: Promise<void> = Promise.resolve();
  private cameraProfilePending = false;
  /** Окно разгона — с сервера (`capabilities.quality.settleMs`): готовность показа ждёт не дольше него. */
  private readonly settleMs = settleMs();
  /** Когда дорожку в последний раз опубликовали или сменили ей уровень — для окна разгона. */
  private videoChangedAt = { camera: 0, screen: 0 };
  /** Когда в последний раз просили SDK пройти resume по знаку сети (`reconnect-plan.ts`). */
  private lastNudge = -Infinity;
  /** Медиа застряло на TCP или в узком канале — когда пробовать путь лучше (`path-retry.ts`). */
  private pathRetry = new PathRetry();
  /** Чем кончались попытки сторожа пути — в сводку приёма и итог звонка (М2). */
  private retryLog = new RetryLog();
  /** Паузы чужого видео от SFU: сколько и сколько секунд — туда же (М2). */
  private pauseMeter = new PauseMeter();
  /** Упорядоченный путь, которому плохо (К2): своя камера ступенью ниже и тихая подсказка человеку. */
  private orderedPath = new OrderedPath();
  private cameraFreezes = new CameraFreezes();
  private pathHintPolicy = new PathHint();
  /**
   * Показать тихую строку «связь идёт через VPN или запасным путём» (`ui/MeetingView.tsx`, К2). Только пока путь
   * упорядоченный и на нём видна беда; закрытая человеком — до конца встречи не возвращается.
   */
  readonly pathHint = new Store(false);
  dismissPathHint() {
    this.pathHintPolicy.dismiss();
    if (this.pathHint.get()) this.pathHint.set(false);
  }
  private localNetworks = new LocalNetworks();
  /**
   * Камеру в этой встрече уже включали или выбирали руками (переворот, список, предвход). Пока нет —
   * включение на телефоне берёт фронтальную, а не запомненную с прошлых встреч (Р-35); дальше — какую
   * выбрали. Хранилище, а не поле: превью камеры в настройках показывает ту же камеру, что включится.
   */
  readonly cameraChosen = new Store(false);
  /**
   * Кодек и слои камеры и показа на всю встречу (R152, `codec-planner.ts`): решение политики, сторож у
   * каждого свой, окно 30 с между переопубликациями. Переподключение планировщик не пересоздаёт — иначе
   * обнулялась бы память отступов и кодек прыгал после каждого resume.
   */
  private readonly codecs = new CodecPlanner(undefined, pageCodecMemory());
  /** Решение для камеры перед первой публикацией — одно на сессию, пока уровень тот же. */
  private cameraPlanned?: Promise<CodecDecision>;
  /** Что о машине нужно политике (платформа, видеокарта, ядра, класс для флага слоёв) — спрашивается один раз. */
  private codecEnv?: Promise<
    Omit<PlanInput, 'source' | 'level' | 'probe' | 'svcSimulcast' | 'cameraLayers'> & {
      layerClass: LayerClass;
      legacySvc: boolean;
    }
  >;
  /** Последний отчёт отдачи по источнику: от него разности для сторожа и сводки. */
  private upstreamReadings = new Map<PublishSource, UpstreamReading>();
  private stopCpuWatch: () => void = () => {};
  private screenBusy = false;
  private screenPublishAbort?: AbortController;
  /** Звук показа от оболочки (E01-B3) — у идущего показа и у кончившегося, что ждёт опоздавшую дорожку. */
  private screenAudio?: ScreenAudioLink;
  private lingeringAudio?: ScreenAudioLink;
  /** «Нажми и говори»: каким микрофон должен стать — побеждает последнее нажатие или отпускание. */
  private micTarget = false;
  /**
   * Куда идёт переключение микрофона, пока оно идёт (захват, окно разрешения, публикация): `state`
   * его ещё не знает. Кнопка микрофона показывает это сразу по нажатию (R160) — первое включение с
   * захватом и публикацией длится сотни миллисекунд, и без этого нажатие выглядело несработавшим.
   */
  readonly micHeading = new Store<boolean | undefined>(undefined);
  /** То же для камеры (R163): включение камеры — захват и публикация, до секунды на слабой машине. */
  readonly cameraHeading = new Store<boolean | undefined>(undefined);
  /** Какие переключения сейчас идут через `toggle` — к ним копятся нажатия, а не теряются (R163). */
  private toggling = new Set<'microphone' | 'camera'>();
  /** Нажатие, пришедшее посреди переключения: куда свести устройство, когда оно кончится (R163). */
  private queuedToggle: Partial<Record<'microphone' | 'camera', boolean>> = {};
  private micSetting?: Promise<void>;
  /** Микрофон с предвхода, который ещё не опубликован (`adoptMicrophone`). */
  private handedMicrophone?: MediaStreamTrack;
  private handedTimer?: ReturnType<typeof setTimeout>;
  private deviceBusy = new Set<string>();
  private wanted = { microphone: false, camera: false };
  private connectionCycle = 0;
  private profileChange: Promise<void> = Promise.resolve();
  private mediaReport: Promise<void> = Promise.resolve();
  private refreshQueued = false;
  private fullRetry = 0;
  /** Медиа в этом входе уже вставало: дальше любой обрыв — восстановление, а не «сеть не пропускает». */
  private everConnected = false;
  /** «Сеть не пропускает звонок» уже сосчитано ядром (`ice-failed`): один раз на вход. */
  private blockReported = false;
  private qualityTimer?: ReturnType<typeof setInterval>;
  private upstreamSampling = false;
  private screenGeneration = 0;
  private liveTimer?: ReturnType<typeof setInterval>;
  /** Сторож микрофона после фона (R147): раз в секунду и сразу по возвращении на экран. */
  private micTimer?: ReturnType<typeof setInterval>;
  private readonly micSentinel = new MicSentinel({
    // Смотрим на захват, а не на выход шумодава: обработанная дорожка живёт и «не заглушена», даже
    // когда систему микрофон уже отобрала (R147 с «Усиленным» или усилением).
    track: () => {
      const track = this.room.localParticipant.getTrackPublication(Track.Source.Microphone)?.track;
      if (!(track instanceof LocalAudioTrack)) return undefined;
      return { mediaStreamTrack: captureTrack(track), restartTrack: () => track.restartTrack() };
    },
    wanted: () => !this.disposed && this.state.get().microphone,
    visible: () => typeof document === 'undefined' || !document.hidden,
    restarted: (reason) => console.info('[cord] microphone re-acquired', { reason }),
  });
  /**
   * Своя камера на время лечения и без фона (R189, И6): своя плитка показывает «Камера переподключается…»
   * и «Фон отключён»; кнопка остаётся «включена». Зрителям ничего не говорится.
   */
  readonly cameraNote = new Store<{ healing: boolean; backgroundOff: boolean; starving?: boolean }>({
    healing: false,
    backgroundOff: false,
  });
  /**
   * Почему своя камера сейчас не отдаёт кадры — зрителям (К4): `device` — сторож лечит захват, `link` — кодировщику
   * не дали полосы. `core/meeting.ts` передаёт это ядру, оно — остальным: у зрителя на плитке причина, а не
   * застывший кадр без слов. `null` — камера идёт.
   */
  readonly cameraHold = new Store<'link' | 'device' | null>(null);
  private syncCameraHold() {
    const note = this.cameraNote.get();
    // Нечем шифровать — кадры не уходят не из-за камеры и не из-за канала: такой причины зрителям не называем.
    const hold = this.unableToSend() ? null : note.healing ? 'device' : note.starving ? 'link' : null;
    if (this.cameraHold.get() !== hold) this.cameraHold.set(hold);
  }
  /** Журнал камеры (И7): в «Диагностику» и обращение. */
  readonly cameraLog = new CameraLog();
  /** Журнал микрофона (R191): что задержало включение. В «Диагностику» и обращение, человеку ничего. */
  readonly micLog = new CameraLog(undefined, 'mic');
  /** Когда нажали, если нажатие дожидается занятого устройства: задержка считается с него. */
  private pressedAt: Partial<Record<'microphone' | 'camera', number>> = {};
  /**
   * Последний замер отдачи камеры — сторожу: кодируются ли кадры при живом подписчике. «Живой подписчик»
   * с 05.12.2026 — по отчёту и по параметрам отправителя (`upstreamWatched`): одного отчёта Firefox и
   * Safari не хватало, выключенный dynacast слой сходил у них за вставший кодировщик. Выключен хотя бы
   * один слой — «не смотрят»: счётчик кадров здесь — верхнего слоя, а он засыпает первым.
   */
  private cameraStats: {
    frames: number | null;
    watched: boolean;
    at: number;
    /** Свидетели остановки (К4): идут ли кадры от источника и дали ли кодировщику полосу. */
    capture: CameraLook['capture'];
    starved: CameraLook['starved'];
    availableBps: number | null;
    limitation: string;
  } | null = null;
  private cameraTimer?: ReturnType<typeof setInterval>;
  /** Когда тёплая камера отдаётся системе (R201). */
  private cameraWarmTimer?: ReturnType<typeof setTimeout>;
  /** Сторож камеры (R189, И4) — то же, что `micSentinel` для микрофона, но лечит и публикацию. */
  private readonly cameraGuard = new CameraGuard({
    look: () => {
      const track = this.room.localParticipant.getTrackPublication(Track.Source.Camera)?.track;
      if (!(track instanceof LocalVideoTrack))
        return {
          raw: null,
          silenced: false,
          framesEncoded: null,
          watched: false,
          capture: 'unknown',
          starved: false,
        };
      const stats =
        this.cameraStats && performance.now() - this.cameraStats.at < 10_000 ? this.cameraStats : null;
      return {
        raw: captureVideoTrack(track),
        silenced: track.isMuted,
        framesEncoded: stats?.frames ?? null,
        watched: stats?.watched ?? false,
        capture: stats?.capture ?? 'unknown',
        starved: stats?.starved ?? false,
      };
    },
    wanted: () => !this.disposed && this.wanted.camera,
    busy: () => this.deviceBusy.has('camera') || this.toggling.has('camera') || this.cameraProfilePending,
    connected: () => this.room.state === ConnectionState.Connected && this.state.get().status === 'connected',
    visible: () => typeof document === 'undefined' || !document.hidden,
    heal: (request) => this.healCamera(request),
    denied: (error) => {
      this.wanted.camera = false;
      void this.room.localParticipant.setCameraEnabled(false).catch(() => {});
      this.report(error, 'camera');
      this.refreshTracks();
    },
    note: (kind, detail) => this.noteCamera(kind, detail),
    healing: (active) => {
      this.cameraNote.update((note) => ({ ...note, healing: active }));
      // Кнопка читает `state.camera` (И6): пересчитать сейчас, а не ждать события SDK.
      this.refreshTracks();
      this.syncCameraHold();
    },
    starving: (active) => {
      this.cameraNote.update((note) => ({ ...note, starving: active }));
      this.syncCameraHold();
    },
  });
  private liveSampling = false;
  private liveHealth = new Map<string, LiveHealth>();
  /** Камеры, у которых кадры из сети могли остановиться без слова SFU (R119, `video-silence.ts`). */
  private videoSilence = new Map<string, VideoSilence>();
  /** Сторож чужих камер (R189, `camera-watch.ts`): trackSid → его наблюдения. */
  private cameraWatch = new Map<string, CameraWatch>();
  /** Сколько раз сторож чинил камеры и чем — для «Диагностики». */
  private cameraHeals: Partial<Record<CameraAction, number>> = {};
  /** Кто по данным ядра переподключается: их камеры стоят не от наших дел, чинить нечего. */
  private recoveringPeople = new Set<string>();
  /**
   * Камеры на переподписке: дорожка на время уходит, а плитка держит снимок последнего кадра (И5). Запись
   * живёт, пока не придёт новая дорожка, но не дольше {@link HOLD_CAMERA_MS}.
   */
  private heldCameras = new Map<string, { track: Track; timer: ReturnType<typeof setTimeout> }>();
  private lastLiveReset = new Map<string, number>();
  /** Сумма принятых байт по всем дорожкам на прошлом опросе: растёт — медиа идёт. */
  private lastInboundBytes = 0;
  /** Когда в последний раз шли байты медиа: свидетель живого пути при опоздавшем сигнале (R151). */
  private lastFlowAt = 0;
  /** STUN-счётчик выбранной пары на прошлом опросе (`transportKeepalives`): растёт — путь жив и без медиа. */
  private lastKeepalives = 0;
  /** Когда в последний раз рос STUN-счётчик: свидетель живого пути в тихой встрече, где байт RTP нет вовсе. */
  private lastKeepaliveAt = 0;
  /** STUN-счётчик выбранной пары каждого подключённого соединения с узлом на прошлом опросе (`transportStats`). */
  private lastTransportKeepalives = new Map<string, number>();
  /** Когда отпечаток сетей подтвердил смену (`watchNetworks`); `null` — помнить нечего. */
  private networkChangedAt: number | null = null;
  /** Последний известный тип сети (`navigator.connection.type`, Chrome на Android); `undefined` — не знаем. */
  private connectionType: string | undefined;
  /** Молчание пути при живом соединении (`silence-watch.ts`): по STUN-счётчикам пары, не по RTP. */
  private silence = new SilenceWatch();
  /** Куда подключено текущее соединение SFU — чтобы переезд на тот же адрес ничего не рвал. */
  private connectedUrl: string | null = null;
  /** `relocate` пришёл, пока шёл `start`: `finally` того `start` запускает новый. */
  private restartPending = false;
  /** С какого момента встреча держится на живом пути без сигнала (`signalLost`); `null` — не держится. */
  private signalHeldSince: number | null = null;
  /** Срок удержания ({@link SIGNAL_HOLD_MAX_MS}) — своим таймером: он не ждёт опроса статистики. */
  private signalHoldTimer?: ReturnType<typeof setTimeout>;
  /** Когда показать строку удержания ({@link HOLD_NOTICE_AFTER_MS}); заведён с удержанием и снят с ним. */
  private holdNoticeTimer?: ReturnType<typeof setTimeout>;
  /** Сколько раз SDK спросил о следующей попытке за это удержание — ступень лестницы пауз (`retryDelay`). */
  private signalRetries = 0;
  /** Голоса, чья переподписка ждёт паузы говорящего. */
  private pausing = new Set<string>();
  private resetting = new Set<string>();
  private liveAbort = new AbortController();
  private playout = new PlayoutController();
  /** Итог звонка для владельца сервера (`client-report`): копится из того же опроса, что и буфер. */
  private callQuality = new CallQuality();
  /** Сводка приёма раз в 10 с для метров ядра (`rooms/{id}/quality`) — из того же опроса. */
  private rxQuality = new RxQuality();
  /** Кому отдать готовую сводку приёма; задаёт `core/meeting.ts`. */
  onRxQuality?: (summary: RxSummary) => void;
  /**
   * Откуда взять шифрование медиа (`encryption.ts`); ставит тот, кто создаёт сеанс, до первого {@link start}. Нужно ли
   * оно, сеанс узнаёт сам — по допуску ({@link sealed}): в открытой встрече сюда не заглядывают, а в шифрованной без
   * него медиа не соединяется.
   */
  encryption: (() => Promise<MediaEncryption>) | null = null;
  /** Что слой шифрования заметил и пережил: негодные кодеки своей отдачи и сколько раз браузер замолкал о соединении. */
  readonly encryptionTrouble = new Store<{ codecs: readonly string[]; unwatched: number }>({
    codecs: [],
    unwatched: 0,
  });
  /** Слой шифрования этой встречи — с загрузки и до конца сеанса; в открытой его нет никогда. */
  private layer: MediaEncryption | null = null;
  private attached: AttachedRoom | null = null;
  private raising: Promise<void> | null = null;
  private wasSealed = false;
  /** Вернуть странице удержание стерео: пока встреча шифрована, его ведёт слой. */
  private resumeHold: (() => void) | null = null;
  /** Закрытие комнаты, начатое {@link dispose}. */
  private roomClosed: Promise<unknown> = Promise.resolve();
  /** Сколько байт было у дорожек, ждущих ключа, на прошлом опросе ({@link bytesArrive}). */
  private awaitedBytes = new Map<string, number>();
  /** Путь замолчал, пока нам самим нечем отправлять: ядру об этом ещё не сказано. */
  private stallHeld = false;
  private previewSource = new ScreenPreviewSource();
  private previewImages = new PreviewImages();
  private playoutTimer?: ReturnType<typeof setInterval>;
  private playoutSampling = false;
  /** Предел ожидания идущего опроса статистики ({@link STATS_TICK_TIMEOUT_MS}). */
  private statsTimer?: ReturnType<typeof setTimeout>;
  /** Прошлый опрос статистики не ответил: в журнал об этом — один раз, а не на каждом шаге. */
  private statsStalled = false;
  /**
   * Кто в этой комнате не человек. Музыкальный бот публикует дорожку как обычный микрофон —
   * иначе комната не услышала бы стерео, — поэтому отличить его по источнику нельзя, и
   * состав служебных участников приходит снаружи, из снимка комнаты.
   */
  private serviceParticipants = new Set<string>();
  private subscriptions: (() => void)[] = [];
  constructor(
    private api: RoomApi,
    private onEnd: (reason: string, kind?: MediaEnd) => void,
    private capture: CaptureAdapter = browserCapture,
    /** Разброс пауз между попытками вернуть сигнал (`retryDelay`); в тестах — свой. */
    private random: () => number = Math.random,
  ) {
    this.recovery = new RecoveryWindow((api.admission.recoverySeconds || 20) * 1000);
    // Начало музыки — сразу с полным запасом (R182, `receive-hold.ts`): перехват ставится до того, как
    // LiveKit создаст соединение и добавит в него секции приёма звука.
    installReceiveHold();
    this.syncReceiveHold();
    // Вход человека не останавливает чужих картинок (Р-206, `start-hint.ts`): тоже до первого соединения.
    installStartHint(version);
    this.room = new Room({
      // ПРИЁМ — РЕШЕНИЕ СМОТРЯЩЕГО. Адаптация выключалась, когда человек выбирал уровень
      // **отдачи** руками: «выбранный уровень относится к обеим сторонам». Это связывало два
      // разных решения. То, каким я отдаю свою картинку, ничего не говорит о том, каким мне
      // нужен чужой экран в плитке размером с визитку. Теперь решений два, и это — второе.
      //
      // `pixelDensity: 'screen'` — потому что плитка в 740 CSS-пикселей на мониторе с
      // масштабом 150 % занимает 1110 настоящих, и без этого выбор всегда на слой ниже.
      adaptiveStream: { pixelDensity: 'screen' },
      dynacast: true,
      webAudioMix: this.audioContext ? { audioContext: this.audioContext } : true,
      stopLocalTrackOnUnpublish: false,
      videoCaptureDefaults: {
        ...cameraCapture(this.cameraProfile),
        deviceId: this.preferences.get().devices.camera || undefined,
      },
      audioCaptureDefaults: {
        ...audioCapture(this.preferences.get().audio),
        deviceId: this.preferences.get().devices.microphone || undefined,
      },
      audioOutput: { deviceId: this.preferences.get().devices.speaker || undefined },
      publishDefaults: cameraOptions(this.cameraProfile),
      reconnectPolicy: { nextRetryDelayInMs: ({ retryCount }) => this.retryDelay(retryCount) },
    });
    // Камера двумя слоями — и зрителю без основного кодека (Р-174, `layer-labels.ts`).
    if (!installLayerLabels(this.room))
      console.warn('[cord] two-layer labels are off: the SDK has no sendAddTrack on its signal client');
    this.room
      .on(RoomEvent.Reconnecting, this.lost)
      .on(RoomEvent.SignalReconnecting, this.signalLost)
      .on(RoomEvent.Reconnected, this.connected)
      .on(RoomEvent.Connected, this.connected)
      .on(RoomEvent.Disconnected, (reason) => {
        if (this.disposed) return;
        if (
          reason === DisconnectReason.PARTICIPANT_REMOVED ||
          reason === DisconnectReason.ROOM_DELETED ||
          reason === DisconnectReason.DUPLICATE_IDENTITY
        ) {
          this.dispose();
          this.onEnd(
            reason === DisconnectReason.DUPLICATE_IDENTITY
              ? t(($) => $.media.end.duplicate)
              : // Исключение — это конец встречи, а не запрет: войти снова можно тем же путём,
                // что и в первый раз. Прежний вход при этом мёртв, и это разные вещи. У встречи беседы
                // Telegram путь один — кнопка в беседе: ссылки, кода и избранного у неё нет (L4).
                reason === DisconnectReason.PARTICIPANT_REMOVED
                ? this.platform.telegram
                  ? t(($) => $.media.end.removedTelegram)
                  : t(($) => $.media.end.removed)
                : t(($) => $.media.end.revoked),
            reason === DisconnectReason.DUPLICATE_IDENTITY
              ? 'duplicate'
              : reason === DisconnectReason.PARTICIPANT_REMOVED
                ? 'removed'
                : 'revoked',
          );
          return;
        }
        // Первый вход ещё идёт: SDK шлёт `Disconnected` до того, как `connect` отвергнет обещание, а
        // разобрать провал — сеть не пропускает звонок или обычный обрыв — может только `start` (R149).
        if (this.connecting && !this.everConnected) return;
        this.lost();
        this.scheduleConnect();
      })
      .on(RoomEvent.ConnectionQualityChanged, (quality, participant) => {
        if (participant.isLocal) this.patch({ quality });
      });
    this.room
      .on(RoomEvent.TrackPublished, this.syncSubscriptions)
      .on(RoomEvent.TrackPublished, this.screenCameBack)
      .on(RoomEvent.ParticipantConnected, this.syncSubscriptions)
      // Первым: дорожка бота при музыке с устройства глушится до того, как кто-нибудь её подключит.
      .on(RoomEvent.TrackSubscribed, this.botTrackArrived)
      .on(RoomEvent.TrackSubscribed, this.configurePlayout)
      .on(RoomEvent.TrackSubscribed, this.refreshTracks)
      .on(RoomEvent.TrackUnsubscribed, (_track, publication?: RemoteTrackPublication) => {
        if (publication) {
          this.playout.forget(publication.trackSid);
          this.downmix.forget(publication.trackSid);
        }
      })
      .on(RoomEvent.TrackUnsubscribed, this.refreshTracks)
      .on(RoomEvent.TrackUnpublished, this.refreshTracks)
      .on(RoomEvent.LocalTrackPublished, (publication) => {
        // Любая публикация показа — и после полного переподключения (`republishAllTracks`) — проходит
        // через `publish` LiveKit, который сбивает подсказку на `motion`; возвращаем её каждый раз.
        if (publication.source === Track.Source.ScreenShare && publication.track?.mediaStreamTrack)
          this.applyScreenHint(publication.track.mediaStreamTrack);
        this.refreshTracks();
      })
      .on(RoomEvent.LocalTrackUnpublished, this.refreshTracks)
      .on(RoomEvent.ParticipantConnected, this.refreshTracks)
      .on(RoomEvent.ParticipantDisconnected, this.refreshTracks)
      // Кто говорит, решает SFU: он слышит всех и сравнивает уровни между собой, а страница
      // видит только тех, на кого подписана, и не слышит саму себя иначе как через эхо.
      .on(RoomEvent.ActiveSpeakersChanged, (speakers) =>
        this.speaking.set(speakers.map((participant) => participant.identity)),
      )
      .on(RoomEvent.ParticipantDisconnected, (participant) => this.dropPreview(participant.identity))
      .on(RoomEvent.TrackUnpublished, (publication, participant) => {
        if (publication.source === Track.Source.ScreenShare) {
          this.dropPreview(participant.identity);
          if (this.watchedParticipant === participant.identity) this.noteScreenGone(participant.identity);
        }
      })
      .on(RoomEvent.TrackMuted, (publication, participant) => {
        // Своё выключение (кнопка, сочетание, звук встречи) тоже приходит сюда — синхронно, посреди
        // `toggle`, пока `wanted` ещё «включён». Тогда сигнал даёт сам `toggle`, а здесь он звучал
        // второй раз поверх первого: двойной «бум» на каждое выключение (R160).
        if (
          participant.isLocal &&
          publication.source === Track.Source.Microphone &&
          this.micHeading.get() !== false
        ) {
          // Микрофон выключили не отсюда: это сделал ведущий. Тем более нужен звук — иначе
          // человек узнаёт об этом, договорив фразу в тишину.
          if (this.wanted.microphone) signal('mic-off');
          this.wanted.microphone = false;
        }
        // Чужое выключение — не про канал (R191, R214): буфер слушателя не должен расти от затухания звука.
        if (!participant.isLocal) this.playout.muteChanged(publication.trackSid);
        this.refreshTracks();
      })
      .on(RoomEvent.TrackUnmuted, (publication, participant) => {
        if (!participant.isLocal) this.playout.muteChanged(publication.trackSid);
        this.refreshTracks();
      })
      .on(RoomEvent.TrackStreamStateChanged, (publication, state) => {
        if (this.disposed || publication.kind !== Track.Kind.Video) return;
        console.debug('[cord] stream state', publication.source, publication.trackSid, state);
        if (state === Track.StreamState.Paused) {
          this.pauses.pause(publication.trackSid, this.playout.targetFor(publication.trackSid));
          this.pauseMeter.begin(publication.trackSid, Date.now());
        } else {
          this.pauses.resume(publication.trackSid);
          this.pauseMeter.end(publication.trackSid, Date.now());
        }
      })
      .on(RoomEvent.TrackSubscriptionFailed, (trackSid, _participant, reason) => {
        if (this.disposed) return;
        console.warn('[cord] track subscription failed', trackSid, reason);
        const found = this.findPublication(trackSid);
        if (found?.publication.source === Track.Source.Camera)
          this.watchOfCamera(trackSid).subscriptionFailed();
      })
      .on(RoomEvent.VideoPlaybackStatusChanged, () => {
        if (!this.disposed) this.videoBlocked.set(!this.room.canPlaybackVideo);
      });
    window.addEventListener('online', this.network);
    // Сменилась сеть (Wi-Fi ↔ сотовая) — Chrome говорит об этом сам, а `online` при этом не приходит: браузер
    // и до, и после «в сети». Но то же событие он шлёт и на новую оценку скорости, поэтому это повод
    // посмотреть, а не знак (`connectionChanged`). Safari такого события не знает — там путь возвращает
    // `pathRetry`.
    this.connectionType = knownConnectionType(connection()?.type);
    connection()?.addEventListener?.('change', this.connectionChanged);
    // Экран погас, браузер свёрнут или заморожен — и вернулся: см. «звонок в кармане» ниже.
    this.lifecycle = new PageLifecycle({ hidden: this.wentAway, returned: this.cameBack });
    this.subscriptions.push(
      this.tracks.subscribe(this.syncBackground),
      this.state.subscribe(this.syncBackground),
      this.speaking.subscribe(this.syncBackground),
      this.captured.subscribe(this.syncBackground),
      // Громкость музыки с устройства — та же, что у живой дорожки бота: его ползунок, общая громкость
      // собеседников и «звук встречи».
      this.volumes.subscribe(this.syncMusicGain),
      this.deafened.subscribe(this.syncMusicGain),
      this.preferences.subscribe(this.syncMusicGain),
      // «Подгружается» — плеер может откатиться: дорожка бота нужна под рукой.
      this.music.state.subscribe(this.syncBotSubscription),
    );
    this.syncMusicGain();
    window.addEventListener('cord:preferences', this.settingsChanged);
    this.liveTimer = setInterval(() => void this.checkLive(), 2000);
    this.micTimer = setInterval(() => void this.micSentinel.check(), 1000);
    this.cameraTimer = setInterval(() => void this.cameraGuard.check(), 1000);
    // Камера вернулась в список устройств (USB, сон) — пробовать сразу, не дожидаясь отступа (И4).
    navigator.mediaDevices?.addEventListener?.('devicechange', this.devicesChanged);
    // Шумодав «Усиленное» — загрузить сейчас, а не по первому нажатию на микрофон (R160).
    warmAudioProcessor(this.preferences.get().audio);
    // Буфер подстраивается и когда вкладка скрыта: звук там продолжает играть, и именно
    // свёрнутое окно с музыкой чаще всего и слушают.
    this.playoutTimer = setInterval(() => void this.tunePlayout(), 2000);
  }
  /**
   * Что за дорожка с точки зрения допустимой задержки.
   *
   * Разговор обязан оставаться быстрым. Музыка и звук демонстрации могут отстать на
   * секунду — их никто не перебивает, а непрерывность для них важнее отзывчивости.
   */
  private playoutKind(identity: string, source: Track.Source, kind: Track.Kind): PlayoutClass {
    if (kind === Track.Kind.Video) return 'video';
    if (source === Track.Source.ScreenShareAudio) return 'media';
    return this.serviceParticipants.has(identity) ? 'media' : 'conversation';
  }
  /**
   * Что показывается вместе и обязано совпадать по губам: камера с микрофоном, экран со
   * звуком экрана. Пара — это участник и источник, а не один участник: он может показывать
   * фильм и говорить одновременно, и у этих двух пар разные права на задержку.
   */
  private playoutGroup(identity: string, source: Track.Source) {
    const screen = source === Track.Source.ScreenShare || source === Track.Source.ScreenShareAudio;
    return `${identity}:${screen ? 'screen' : 'camera'}`;
  }
  /**
   * Служебные участники комнаты по данным ядра: их звук считается музыкой, а не речью. `music` — из них боты
   * музыки: пока она играет с устройства, молчит любой из них, а не только названный лентой (вошедший под
   * новым номером бот иначе звучал бы поверх файла, пока лента не догонит).
   */
  setServiceParticipants(ids: Iterable<string>, music: Iterable<string> = []) {
    this.setMusicBots(music);
    const next = new Set(ids);
    if (
      next.size === this.serviceParticipants.size &&
      [...next].every((id) => this.serviceParticipants.has(id))
    )
      return;
    this.serviceParticipants = next;
    this.syncDownmix();
    void this.tunePlayout();
  }
  private setMusicBots(ids: Iterable<string>) {
    const next = new Set(ids);
    if (next.size === this.musicBots.size && [...next].every((id) => this.musicBots.has(id))) return;
    const before = this.musicBots;
    this.musicBots = next;
    // Боту музыки — открытый звук, остальным — только расшифрованное: кто сменил сторону, того привязать заново.
    if (this.attached)
      for (const id of new Set([...before, ...next]))
        if (before.has(id) !== next.has(id)) this.attached.reconsider(id);
    if (!this.playerLocal || this.disposed) return;
    for (const id of next) this.silenceBot(id);
    this.collectTracks();
  }
  /** Кто по данным ядра сейчас переподключается: сторож камер таких не трогает. */
  setRecoveringPeople(ids: Iterable<string>) {
    this.recoveringPeople = new Set(ids);
  }
  /**
   * Речь — моно на приёме, музыка и звук показа — как есть (R113). Зовётся при подписке и когда
   * ядро сообщило, кто в комнате служебный: бот музыки публикует «микрофон», и пока о нём не
   * знали, его звук мог получить сведение — тогда оно снимается.
   */
  private syncDownmix(only?: string) {
    for (const participant of this.room.remoteParticipants.values())
      for (const publication of participant.trackPublications.values()) {
        const track = publication.track;
        if (!(track instanceof RemoteAudioTrack) || (only && publication.trackSid !== only)) continue;
        const speech =
          this.playoutKind(participant.identity, publication.source, track.kind) === 'conversation';
        // Речь не держится (R182): стерео-речь старого клиента отдаётся декодеру сразу, как только известно, кто это.
        if (speech) this.releaseStereo(track.receiver);
        // Цепочка пересобрана — LiveKit завёл новый узел громкости на 1: выставить громкость участника
        // сразу, иначе заглушённый собеседник прозвучал бы (T49, `volume.ts`). Бот при музыке с
        // устройства — в ноль: иначе пересборка вернула бы ему голос поверх файла.
        if (this.downmix.sync(publication.trackSid, track, speech) && track.attachedElements.length)
          applyVolumeNow(
            track as unknown as Parameters<typeof applyVolumeNow>[0],
            this.silenced(participant.identity) ? 0 : (this.volumes.get()[participant.identity] ?? 1),
          );
      }
  }
  private playoutTracks(): PlayoutTrack[] {
    const tracks: PlayoutTrack[] = [];
    for (const participant of this.room.remoteParticipants.values())
      for (const publication of participant.trackPublications.values()) {
        const track = publication.track;
        // Заглушённая дорожка из списка не выбрасывается: иначе каждое выключение микрофона
        // стирало бы накопленное о ней знание, и после включения человек снова начинал бы
        // с минимального запаса — на том же самом канале.
        if (!publication.isSubscribed || !track) continue;
        tracks.push({
          id: publication.trackSid,
          kind: this.playoutKind(participant.identity, publication.source, track.kind),
          // Чьё видео — для разреза замираний (М2): камера, показ или служебный участник (кинозал).
          source:
            track.kind === Track.Kind.Video
              ? videoSourceOf({
                  service: this.serviceParticipants.has(participant.identity),
                  screen: publication.source === Track.Source.ScreenShare,
                })
              : undefined,
          group: this.playoutGroup(participant.identity, publication.source),
          receiver: track.receiver,
          muted: () => publication.isMuted,
          stats: () => track.getRTCStatsReport(),
        });
      }
    return tracks;
  }
  /**
   * Отчёт первой своей дорожки — по нему путь виден, даже когда принимать нечего. Своих дорожек тоже нет
   * (один во встрече, камера и микрофон выключены) — отчёт самого соединения с узлом: путь и оборот те же,
   * а без них PING во встрече стоял бы на «—» (замер на продукте 09.11), и сторож пути был бы слеп.
   */
  private sendingStats = async () => {
    for (const publication of this.room.localParticipant.trackPublications.values())
      if (publication.track) return publication.track.getRTCStatsReport();
    const transports = this.room.engine?.pcManager;
    return (await transports?.subscriber?.getStats()) ?? (await transports?.publisher.getStats());
  };
  /**
   * Отчёты подключённых соединений с узлом — свидетель пути, которому не нужны подписки (`pathAlive`).
   *
   * ЗАЧЕМ (05.12.2026). STUN выбранной пары читался только из отчётов принятых дорожек. У ведущего, который
   * ждёт один, и в комнате, где никто ничего не публиковал, таких отчётов нет: путь считался мёртвым, и
   * любой миг сигнала или подтверждённая смена отпечатка сетей давали плашку с отсчётом и `media.lost`, а
   * при зависшем ядре — конец встречи через 20 с.
   *
   * Какие соединения бывают (livekit-client 2.26.3, `PCTransportManager.ts`, `RTCEngine.ts`). По умолчанию
   * (`singlePeerConnection: true`) оно одно — `publisher` в режиме `publisher-only`: поднято с самого входа
   * и несёт и приём, и отдачу, а `subscriber` нет вовсе. Если сервер не знает пути `/rtc/v1`, SDK уходит на
   * два соединения (`subscriber-primary`): `subscriber` поднят с входа, а `publisher` остаётся `new`, пока
   * человек ничего не публикует. Поэтому спрашиваются оба, и только те, что `connected`: счётчик
   * неподнятого или оборванного соединения — не свидетель. Счёт у каждого соединения свой (`id`): в одном
   * числе рост меньшего счётчика прятался бы за большим.
   */
  private transportStats = async (): Promise<TransportStats[]> => {
    const manager = this.room.engine?.pcManager;
    const read = await Promise.all(
      (['subscriber', 'publisher'] as const).map(async (id): Promise<TransportStats | null> => {
        const transport = manager?.[id];
        if (transport?.getConnectionState() !== 'connected') return null;
        const report = await Promise.resolve(transport.getStats()).catch(() => undefined);
        return report ? { id, report } : null;
      }),
    );
    return read.filter((value) => value !== null);
  };
  /**
   * Рос ли с прошлого опроса STUN-счётчик выбранной пары хотя бы у одного подключённого соединения с узлом
   * (`transportStats`). Зовётся на каждом опросе: заодно запоминает счётчики. Соединение, которого ещё не было
   * видно, считается с нуля — как и общий счётчик по отчётам дорожек.
   *
   * ЧТО ИЗМЕНИЛОСЬ (задача 7, 06.12.2026). Соединение, не ответившее на этом опросе, раньше забывалось, и на
   * следующем его неподвижный счётчик сравнивался с нулём — «рост»: мёртвый путь, статистика которого отвечает
   * через раз, считался живым, и удержание без сигнала тянулось до срока. Теперь пропущенное чтение хранит
   * прошлое значение, а забываются счётчики только с новым соединением (`connected`). Новая выбранная пара с
   * меньшим счётчиком по-прежнему стоит один опрос без роста и дальше становится базой.
   */
  private transportKeepalivesGrew() {
    let grew = false;
    for (const { id, report } of this.playout.transports) {
      const count = transportKeepalives([report]);
      if (count > (this.lastTransportKeepalives.get(id) ?? 0)) grew = true;
      this.lastTransportKeepalives.set(id, count);
    }
    return grew;
  }
  /**
   * Один опрос статистики, но не дольше {@link STATS_TICK_TIMEOUT_MS}: `null` — не дождались. Тогда контроллеру
   * сказано бросить этот опрос (`abandon`): ответ, пришедший позже, не тронет ни путь, ни запас дорожек.
   */
  private readStats(): Promise<PlayoutReport[] | null> {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.playout.abandon();
        resolve(null);
      }, STATS_TICK_TIMEOUT_MS);
      this.statsTimer = timer;
      // Обёртка — чтобы и ошибка до первого `await` кончалась отказом, а таймер снимался всегда: сработав
      // после своего опроса, он бросил бы уже следующий.
      (async () =>
        this.playout.tick(this.playoutTracks(), Date.now(), this.sendingStats, this.transportStats))()
        .then(resolve, reject)
        .finally(() => clearTimeout(timer));
    });
  }
  private async tunePlayout() {
    if (this.disposed || this.state.get().status !== 'connected') return;
    if (this.playoutSampling) {
      // Прошлый опрос ещё не ответил, нового чтения на этом шаге не будет — а удержание без сигнала
      // (`signalLost`) ждать его не должно: свидетель стареет и без чтения.
      this.signalHoldEnded();
      return;
    }
    this.playoutSampling = true;
    const cycle = this.connectionCycle;
    try {
      const reports = await this.readStats();
      if (this.disposed || cycle !== this.connectionCycle) return;
      if (reports === null) {
        // Не дождались: чтения нет, ни один счётчик не вырос. Опросы идут дальше — защиту снимет `finally`.
        if (!this.statsStalled) console.warn('[cord] stats did not answer in time - the reading is skipped');
        this.statsStalled = true;
        this.signalHoldEnded();
        return;
      }
      this.statsStalled = false;
      // Буфер звука раздуло пачкой далеко за потолок: NetEq выбрасывал бы звук секунды подряд.
      // Переподписка той же пары дорожек ставит всё на место за доли секунды (не чаще раза в 30 с).
      for (const report of reports)
        if (report.resync && report.kind !== 'video') {
          const found = this.findPublication(report.id);
          if (!found) continue;
          if (report.kind === 'conversation')
            void this.resyncSpeechInPause(found.identity, found.publication, report.measuredMs ?? 0);
          else void this.resetLivePair(found.identity, found.publication.source, true, MEDIA_RESET_GAP_MS);
        }
      this.callQuality.observe(this.playout.link, this.playout.reports, Date.now());
      this.callQuality.observeVideo(this.playout.samples);
      this.rxQuality.observe(this.playout.samples, Date.now());
      // Паузы видео от SFU и исходы сторожа пути — и в сводку раз в 10 с, и в итог звонка (М2).
      const paused = this.pauseMeter.take(Date.now());
      this.rxQuality.notePauses(paused);
      this.callQuality.notePauses(paused);
      const outcomes = this.retryLog.take();
      this.rxQuality.noteRetries(outcomes);
      this.callQuality.noteRetries(outcomes);
      // Путь до узла и микрофон — в ту же сводку: из них аналитика считает качество по узлам (R239).
      const link = this.playout.link;
      this.rxQuality.observeLink(
        {
          rttMs: link.rttMs,
          relay: link.path === 'unknown' ? null : link.path.startsWith('relay'),
          microphone: this.room.localParticipant.isMicrophoneEnabled,
        },
        Date.now(),
      );
      const summary = this.rxQuality.flush(Date.now(), () => this.musicReport());
      if (summary) this.onRxQuality?.(summary);
      // Каждый опрос возвращает новый объект, поэтому сравнивать надо по значению: иначе
      // открытые настройки и диагностика перерисовывались бы каждые две секунды впустую.
      if (linkChanged(this.link.get(), this.playout.link)) this.link.set(this.playout.link);
      this.syncReceiveHold();
      // ICE в `disconnected` — путь умер (чаще всего сменился адрес), а SDK ждёт `failed`. Но пока
      // пакеты приходят, это не смерть пути, а очередь узкого канала (R119, `reconnect-plan.ts`).
      // Пустой такт отчётов дорожек — пропущенное чтение, а не счётчики с нуля: и байты RTP, и STUN по отчётам
      // дорожек держат прошлое настоящее чтение, иначе следующий же отчёт неподвижного счётчика выглядел бы
      // ростом — путь «жив», сторож молчания видит жизнь, толчок `ice-disconnected` придержан (задача 7).
      const read = this.playout.reports.length > 0;
      const inbound = read ? inboundBytes(this.playout.reports) : this.lastInboundBytes;
      const flowing = inbound > this.lastInboundBytes;
      this.lastInboundBytes = inbound;
      if (flowing) this.lastFlowAt = Date.now();
      // В тихой встрече RTP стоит законно, а STUN выбранной пары идёт, пока путь жив (`silence-watch.ts`).
      // Без подписок отчётов дорожек нет вовсе — тогда свидетель один: само соединение (`transportStats`).
      const keepalives = read ? transportKeepalives(this.playout.reports) : this.lastKeepalives;
      const connectionsAlive = this.transportKeepalivesGrew();
      if (keepalives > this.lastKeepalives || connectionsAlive) this.lastKeepaliveAt = Date.now();
      this.lastKeepalives = keepalives;
      // Сигнал переподключается, встреча держится на живом пути (`signalLost`): жив ли он ещё.
      if (this.signalHoldEnded()) return;
      if (this.playout.link.ice === 'disconnected') this.nudge('ice-disconnected', flowing);
      // Здесь, а не в `watchNetworks`: тот не зовётся на опросе, где сторож пути перезапускает ICE.
      this.followNetworkChange();
      const sending = this.outbound.get();
      const starved = starvedUplink(sending);
      // Упорядоченный путь, которому плохо (К2): камера ступенью ниже (`observeCameraLoad`) и тихая подсказка.
      // Замер без отчёта дорожек пропускается: путь в нём прежний, а замираний «ноль» — не свидетельство.
      if (read && this.playout.link.ice === 'connected') {
        // Скрытая страница кадров не рисует, и счётчик замираний у неё растёт сам: такие замирания — не беда
        // пути. Счётчик при этом читается, чтобы накопленное скрытой страницей не засчиталось после возврата.
        // Камера, чей ключ ещё в дороге, пуста, а не замерла (`encryption.ts`): о пути она ничего не говорит.
        const cameras = this.cameraFreezes.take(
          this.layer
            ? this.playout.samples.filter(({ group }) => !group || !this.awaitingKey(ownerOf(group)))
            : this.playout.samples,
        );
        const hidden = typeof document !== 'undefined' && document.hidden;
        this.orderedPath.observe(
          {
            path: this.playout.link.path,
            rttMs: this.playout.link.rttMs,
            // Джиттер этого опроса, а не пик: пик растягивает один всплеск на три «плохих» замера.
            jitterMs: this.playout.link.jitterNowMs,
            frozenPeople: hidden ? 0 : cameras.people,
            playingPeople: cameras.playing,
            starved,
          },
          Date.now(),
        );
        this.retryLog.observe(this.playout.link.ordered || starved, Date.now());
      } else if (!read) {
        // Принимать нечего. Один во встрече (рядом разве что службы) — ступень ниже и подсказка о пути никому не
        // нужны (К2). Люди есть, но ничего не шлют, а смотрят нас — о пути говорят оборот и своя отдача.
        const alone = [...this.room.remoteParticipants.keys()].every((id) =>
          this.serviceParticipants.has(id),
        );
        if (alone) this.orderedPath.idle(Date.now());
        else if (this.playout.link.ice === 'connected')
          this.orderedPath.observe(
            {
              path: this.playout.link.path,
              rttMs: this.playout.link.rttMs,
              jitterMs: null,
              frozenPeople: 0,
              playingPeople: 0,
              starved,
            },
            Date.now(),
          );
      }
      const hinted = this.pathHintPolicy.observe(this.orderedPath.troubled, Date.now());
      if (hinted !== this.pathHint.get()) this.pathHint.set(hinted);
      // Пока встреча держится без сигнала (`signalLost`), сторожа пути не спрашиваем (05.12.2026): новый раунд
      // ICE без сигнала не согласовать, и `restartIce` выданную попытку отбрасывал — она сгорала впустую, одна
      // из четырёх на эпизод, а с ней и пробуждение по смене сети. Вернётся сигнал — сторож продолжит с того же
      // места; своё время плохого пути он считает сам. Слежка за сетями при этом идёт (R195).
      const retry =
        this.signalHeldSince === null &&
        this.pathRetry.observe(
          {
            connected: this.playout.link.ice === 'connected',
            ordered: this.playout.link.ordered,
            starved,
          },
          Date.now(),
        );
      if (retry) void this.restartIce();
      else void this.watchNetworks();
      if (
        this.silence.observe({
          now: Date.now(),
          rtpBytes: inbound,
          keepalives,
          hidden: typeof document !== 'undefined' && document.hidden,
          connected: this.room.state === ConnectionState.Connected,
          iceConnected: this.playout.link.ice === 'connected',
          subscribed: [...this.room.remoteParticipants.values()].some((participant) =>
            [...participant.trackPublications.values()].some((publication) => publication.isSubscribed),
          ),
        })
      ) {
        console.info('[cord] path is silent on a live connection (no RTP, no STUN) - asking for resume');
        this.nudge('silence');
      }
      // Подсказка ядру о молчании (R200 §5.3, Р-105) — без действий здесь: решает ядро, сложив её с
      // промахами своего опроса узла. Жизнь вернулась сама — говорим и об этом, чтобы отметка не висела.
      // Пока нам самим нечем шифровать, молчание — не свидетельство об узле: ядро услышит о нём, если оно
      // переживёт ожидание ключа, а о конце несказанного не услышит вовсе.
      const unable = this.unableToSend();
      switch (this.silence.stall()) {
        case 'begin':
          if (unable) this.stallHeld = true;
          else this.reportConnection('media.stall', () => this.room.state === ConnectionState.Connected);
          break;
        case 'end':
          if (this.stallHeld) this.stallHeld = false;
          else this.reportConnection('media.restored', () => this.room.state === ConnectionState.Connected);
          break;
        default:
          if (!this.stallHeld || unable) break;
          this.stallHeld = false;
          this.reportConnection('media.stall', () => this.room.state === ConnectionState.Connected);
      }
      if (this.layer) this.syncCameraHold();
    } catch {
      // Статистика — не право на воспроизведение: её отсутствие ничего не должно остановить.
      // Но удержание без сигнала (`signalLost`) стоит только на ней: не читается — свидетеля скоро не станет.
      this.signalHoldEnded();
    } finally {
      this.playoutSampling = false;
    }
  }
  private configurePlayout = (
    track?: RemoteTrack,
    publication?: RemoteTrackPublication,
    participant?: Participant,
  ) => {
    if (!track || !publication || !participant) return;
    // До того как Stage подключит дорожку к элементу: сведение встаёт без пересборки цепочки.
    if (track.kind === Track.Kind.Audio) this.syncDownmix(publication.trackSid);
    // Запас выдаётся сразу при подписке. Ждать первой статистики нельзя: эти две секунды
    // дорожка прожила бы с нулевым буфером, а первые секунды слышны лучше всех прочих.
    const kind = this.playoutKind(participant.identity, publication.source, track.kind);
    const target = this.playout.prime({
      id: publication.trackSid,
      kind,
      group: this.playoutGroup(participant.identity, publication.source),
      receiver: track.receiver,
      stats: () => track.getRTCStatsReport(),
    });
    // Начало стерео-дорожки придерживается до полного запаса (R182): музыке — до её цели, которая после
    // переподписки могла уже вырасти; речь (стерео бывает от старых клиентов) держать незачем.
    if (track.kind === Track.Kind.Audio) {
      if (kind === 'media') this.holdStereo(holdFor(target), track.receiver);
      else this.releaseStereo(track.receiver);
    }
  };
  /** Сколько держать начало новых стерео-дорожек: цель запаса музыки на нынешнем пути медиа. */
  private receiveHoldMs = -1;
  private syncReceiveHold() {
    const ms = holdFor(profileFor('media', this.playout.link).startMs);
    if (ms === this.receiveHoldMs) return;
    this.receiveHoldMs = ms;
    if (this.layer) this.layer.setHold(ms);
    else setReceiveHold(ms);
  }
  /** Преобразование у приёмника одно: в шифрованной встрече оно у слоя, и начало стерео держит он же. */
  private holdStereo(ms: number, receiver: RTCRtpReceiver | undefined) {
    if (this.layer) this.layer.setHold(ms, receiver);
    else setReceiveHold(ms, receiver);
  }
  private releaseStereo(receiver: RTCRtpReceiver | undefined) {
    if (!this.layer) releaseReceiveHold(receiver);
    else if (receiver) this.layer.releaseHold(receiver);
  }
  private async checkLive() {
    if (this.disposed || this.liveSampling) return;
    if (this.state.get().status !== 'connected' || document.hidden) {
      // Не смотрели — и счётчики за это время не значат ничего: и сторож, и тишина начнут сначала.
      for (const watch of this.cameraWatch.values()) watch.skip();
      this.videoSilence.clear();
      return;
    }
    this.liveSampling = true;
    const cycle = this.connectionCycle;
    const active = new Set<string>();
    const cameras = new Set<string>();
    try {
      const jobs: Promise<void>[] = [];
      for (const participant of this.room.remoteParticipants.values())
        for (const publication of participant.videoTrackPublications.values()) {
          const watch =
            publication.source === Track.Source.Camera ? this.watchOfCamera(publication.trackSid) : null;
          if (watch) {
            cameras.add(publication.trackSid);
            // Смотреть не на что: заглушена, плитки не видно, участник сам переподключается.
            if (
              publication.isMuted ||
              !publication.isEnabled ||
              this.recoveringPeople.has(participant.identity)
            ) {
              watch.skip();
              continue;
            }
            if (!publication.track) {
              if (publication.isDesired)
                jobs.push(
                  this.healRemoteCamera(
                    watch.observe({
                      now: Date.now(),
                      subscription: undefined,
                      hasTrack: false,
                      sfuPaused: false,
                    }),
                    participant.identity,
                    publication,
                    watch,
                  ),
                );
              continue;
            }
          }
          if (
            !publication.isSubscribed ||
            !publication.isEnabled ||
            publication.isMuted ||
            !publication.track
          )
            continue;
          active.add(publication.trackSid);
          jobs.push(
            (async () => {
              const track = publication.track!;
              const report = await track.getRTCStatsReport();
              if (this.disposed || cycle !== this.connectionCycle) return;
              const now = Date.now();
              if (this.awaitingKey(participant.identity) && this.bytesArrive(publication.trackSid, report)) {
                this.liveHealth.delete(publication.trackSid);
                this.videoSilence.delete(publication.trackSid);
                watch?.skip();
                return;
              }
              // Видео приостановил SFU (R117): кадров нет по его решению, а не от зависания. Переподписка
              // ничего не починит — пауза снимется сама, — поэтому сторож зависаний молчит, а после паузы
              // начинает с чистого листа. Счётчик принятых кадров — запасной знак, что картинка пошла.
              let received = 0;
              let decoded = 0;
              report?.forEach((stat) => {
                if (stat.type === 'inbound-rtp' && (stat.kind ?? stat.mediaType) === 'video') {
                  received += Number(stat.framesReceived ?? 0);
                  decoded += Number(stat.framesDecoded ?? 0);
                }
              });
              if (this.pauses.holds(publication.trackSid)) {
                this.liveHealth.delete(publication.trackSid);
                this.videoSilence.delete(publication.trackSid);
                this.pauses.frames(publication.trackSid, received);
                watch?.observe({ now, subscription: track, hasTrack: true, sfuPaused: true });
                return;
              }
              // Кадры пошли — тишина без слова SFU кончилась.
              this.pauses.frames(publication.trackSid, received);
              // SFU перестал слать камеру, не сказав «пауза» (R119). Причину такая тишина не называет
              // (R189), и чинить её можно: сторож зависаний дальше смотрит за дорожкой, как и за любой.
              if (watch) {
                const silence = this.videoSilence.get(publication.trackSid) ?? new VideoSilence();
                this.videoSilence.set(publication.trackSid, silence);
                if (silence.observe(received, now))
                  this.pauses.stall(publication.trackSid, this.playout.targetFor(publication.trackSid));
              }
              const health = this.liveHealth.get(publication.trackSid) ?? new LiveHealth();
              this.liveHealth.set(publication.trackSid, health);
              let reset = false;
              const requested = this.playout.targetFor(publication.trackSid);
              report?.forEach((stat) => {
                if (stat.type === 'inbound-rtp' && (stat.kind ?? stat.mediaType) === 'video')
                  reset ||= health.observe(stat, requested);
              });
              if (watch) {
                const element = videoPool.sample(publication.trackSid);
                await this.healRemoteCamera(
                  watch.observe({
                    now,
                    subscription: track,
                    hasTrack: true,
                    sfuPaused: false,
                    ...(report ? { framesReceived: received, framesDecoded: decoded } : {}),
                    // Браузер не даёт играть без жеста: лестница тут бессильна, нужна кнопка (`videoBlocked`).
                    ...(element && !this.videoBlocked.get()
                      ? { rendered: element.rendered, elementPaused: element.paused }
                      : {}),
                    ...(element ? { movedAt: element.movedAt } : {}),
                    stalled: reset,
                  }),
                  participant.identity,
                  publication,
                  watch,
                  // Раздутый буфер и стоящий декодер лечатся не чаще прежнего: кадры при этом идут.
                  reset ? undefined : 0,
                );
              } else if (reset) await this.resetLivePair(participant.identity, publication.source, true);
            })().catch(() => {}),
          );
        }
      await Promise.all(jobs);
      for (const key of this.liveHealth.keys()) if (!active.has(key)) this.liveHealth.delete(key);
      for (const key of this.videoSilence.keys()) if (!active.has(key)) this.videoSilence.delete(key);
      for (const key of this.awaitedBytes.keys()) if (!active.has(key)) this.awaitedBytes.delete(key);
      for (const key of this.cameraWatch.keys()) if (!cameras.has(key)) this.cameraWatch.delete(key);
      for (const key of this.lastLiveReset.keys())
        if (!this.room.remoteParticipants.has(key.split(':')[0]!)) this.lastLiveReset.delete(key);
    } finally {
      this.liveSampling = false;
    }
  }
  /**
   * Идут ли байты дорожки, ключа к которой ещё нет. Идут — картинка пуста не от поломки, и чинить её нечего; не идут —
   * ключ ни при чём, и сторож смотрит за дорожкой, как за любой: иначе камера, от которой не дошло ни кадра, ждала бы
   * своего ключа вечно.
   */
  private bytesArrive(trackSid: string, report?: RTCStatsReport): boolean {
    let bytes = 0;
    report?.forEach((stat) => {
      if (stat.type === 'inbound-rtp') bytes += Number(stat.bytesReceived ?? 0);
    });
    const before = this.awaitedBytes.get(trackSid) ?? 0;
    this.awaitedBytes.set(trackSid, bytes);
    return bytes > before;
  }
  private watchOfCamera(trackSid: string) {
    let watch = this.cameraWatch.get(trackSid);
    if (!watch) {
      watch = new CameraWatch(Date.now());
      this.cameraWatch.set(trackSid, watch);
    }
    return watch;
  }
  /** Исполнить решение сторожа камеры: подписка — здесь, элемент — у пула страницы. */
  private async healRemoteCamera(
    action: CameraAction,
    identity: string,
    publication: RemoteTrackPublication,
    watch: CameraWatch,
    resubscribeGapMs?: number,
  ) {
    if (action === 'none') return;
    this.cameraHeals[action] = (this.cameraHeals[action] ?? 0) + 1;
    console.info('[cord] camera self-heal', action, identity);
    try {
      if (action === 'subscribe') await this.toggleSubscription(identity, publication);
      else if (action === 'play') {
        if (!(await videoPool.play(publication.trackSid))) this.videoBlocked.set(true);
      } else if (action === 'reattach') videoPool.reattach(publication.trackSid);
      else if (action === 'replace') videoPool.replace(publication.trackSid);
      // Отступ уже у сторожа: 30 с общего срока здесь отняли бы у него первые попытки (`resubscribeGapMs` = 0).
      else await this.resetLivePair(identity, Track.Source.Camera, true, resubscribeGapMs);
    } finally {
      watch.settled();
    }
  }
  /** Подписка «желанная», а дорожки нет: снять желание и поставить заново — SFU начнёт подписку с начала. */
  private async toggleSubscription(identity: string, publication: RemoteTrackPublication) {
    publication.setSubscribed(false);
    await new Promise((resolve) => setTimeout(resolve, SUBSCRIPTION_TOGGLE_MS));
    if (this.disposed) return;
    if (
      this.room.remoteParticipants.get(identity)?.trackPublications.get(publication.trackSid) === publication
    )
      publication.setSubscribed(true);
  }
  /** Сколько раз за встречу сторож чинил чужие камеры — для «Диагностики». */
  cameraHealReport(): Readonly<Partial<Record<CameraAction, number>>> {
    return this.cameraHeals;
  }
  /** Нажатие «Включить видео»: звать из обработчика нажатия — браузер разрешает только жестом. */
  async unlockVideo() {
    await this.room.startVideo().catch(() => {});
    this.videoBlocked.set(!this.room.canPlaybackVideo);
  }
  /** Итог звонка: числа и слова из перечислений, без имён и адресов; `null` — звонка не было. */
  callReport(): CallReport | null {
    const summary = this.callQuality.summary();
    const { codecs, unwatched } = this.encryptionTrouble.get();
    if (!summary || !(codecs.length || unwatched)) return summary;
    return { ...summary, cipherCodecs: codecs.length, cipherUnwatched: unwatched };
  }
  /** Какой запас буфера мы сейчас просим по каждой дорожке. Для диагностики. */
  playoutTargets() {
    return this.playout.targets();
  }
  /**
   * На сколько миллисекунд музыка у нас отстаёт от издателя по нашей же просьбе (R03).
   *
   * Позиция, которую сообщает издатель, — время отправки; слышим мы её на столько позже.
   * Игла плеера вычитает это число, чтобы совпадать со звуком. Ноль — музыки не слышно.
   */
  musicPlayoutMs(): number {
    for (const participant of this.room.remoteParticipants.values()) {
      if (!this.serviceParticipants.has(participant.identity)) continue;
      for (const publication of participant.audioTrackPublications.values())
        if (publication.isSubscribed && publication.track)
          return this.playout.targetFor(publication.trackSid);
    }
    return 0;
  }
  /** Время службы по общим часам музыки, мс; `null` — не сверены (или служба их не знает). */
  musicClockNow(): number | null {
    return this.musicClock.now();
  }
  /** Последняя сверка общих часов музыки — смещение до службы и оборот, мс (диагностика); `null` — сверки нет. */
  musicClockEstimate(): { offset: number; rtt: number; at: number } | null {
    return this.musicClock.unsupported.get() ? null : this.musicClock.state.get();
  }
  /**
   * Состояние музыки от встречи (`core/music-feed.ts`) — на каждый ответ ленты: так до плеера доходит и новый
   * адрес файла с пропуском. `undefined` — музыки для этого слушателя нет (бота нет во встрече, я не на
   * связи, встреча кончилась): плеер гасится сразу. `feedAlive: false` — лента не отвечает: через
   * `FEED_LOST_MS` плеер уйдёт на живую дорожку бота (о паузе и выключении он узнал бы только из ленты, а бот
   * узнает), а до того дорожка бота принимается про запас.
   *
   * Часы идут плееру, только если музыка с устройства разрешена (`localMusicAllowed`) и включена; иначе
   * музыка — живой дорожкой, как раньше. Сверка со службой — у всех слушателей с первыми часами в состоянии:
   * по ним идёт игла трека и у живой дорожки (`ui/music-playback.ts`, `needlePosition`), а с долгим опросом
   * без часов она поправлялась бы раз в 20 с. Цена — семь маленьких запросов `/services/time` раз в пять минут,
   * пока музыка включена; у слушателя без плеера и при отказах службы не чаще (`ServerClock.start('needle')`).
   */
  applyMusic(state: MusicState | undefined, feedAlive: boolean) {
    if (this.disposed) return;
    this.musicState = state;
    this.musicFeedAlive = feedAlive;
    // Бот вошёл заново под новым номером, а музыка идёт с устройства: молчать должен новый.
    const bot = state?.participantId ?? null;
    if (this.playerLocal && bot !== this.mutedBot) this.setLocalMusic(bot);
    this.syncMusicGain();
    // Плееру с устройства — точные часы (повтор через полминуты, сверка по возврату вкладки), игле — по сроку.
    // Музыку выключили (или её у меня нет) — сверки останавливаются; смещение помнится, следующие часы в
    // состоянии запустят сверку снова.
    if (state?.clock) this.musicClock.start(this.localMusic ? 'player' : 'needle');
    else if (!state?.enabled) this.musicClock.dispose();
    if (!state?.enabled || !this.localMusic) this.music.apply(null);
    else {
      this.music.apply(state.clock ?? null, state.enabled);
      this.music.setFeedAlive(feedAlive);
    }
    this.syncBotSubscription();
    this.syncMusicMode();
  }
  /**
   * Музыка с устройства: живая дорожка бота `participantId` молчит. `null` — снова живая дорожка. Зовёт
   * плеер (`onMode`), повторный вызов с тем же — только переприменяет усиление.
   *
   * Порядок обязателен — двойного звука нет ни на миг. `setSubscribed(false)` у LiveKit только шлёт сигнал, и
   * звук идёт, пока SFU не ответит, — поэтому: (1) усиление дорожек бота — в ноль сразу (`applyVolumeNow`);
   * (2) флаг; (3) `collectTracks` — плитки звука бота нет, `AudioLayer` её не подключит; (4) подписка — через
   * {@link MUSIC_UNSUBSCRIBE_MS}, если плеер к тому времени не рискует откатиться (`syncBotSubscription`).
   * Обратно — сначала звук (громкость, плитка), потом подписка.
   */
  setLocalMusic(participantId: string | null) {
    const previous = this.mutedBot;
    if (participantId !== null) this.silenceBot(participantId);
    if (participantId === previous) return;
    this.mutedBot = participantId;
    this.botDropped = false;
    clearTimeout(this.botDropTimer);
    this.botDropTimer = undefined;
    // Встреча кончается: возвращать бота незачем, комната уже отключается.
    if (this.disposed) return;
    if (previous !== null) this.restoreBot(previous);
    this.collectTracks();
    this.syncSubscriptions();
    this.syncBotSubscription();
  }
  /** Что сказал плеер: `local` — файл звучит (бот должен молчать), `live` — файл остановлен и освобождён. */
  private musicModeChanged(mode: 'local' | 'live') {
    const changed = this.playerLocal !== (mode === 'local');
    this.playerLocal = mode === 'local';
    // Боты музыки по составу встречи — в ноль до первого звука файла, как и названный лентой.
    if (this.playerLocal) for (const id of this.musicBots) this.silenceBot(id);
    this.setLocalMusic(this.playerLocal ? (this.musicState?.participantId ?? null) : null);
    // Их плитки — по новому режиму; вернувшейся громкость поставит `AudioLayer` при подключении.
    if (changed && this.musicBots.size && !this.disposed) this.collectTracks();
    this.syncMusicMode();
  }
  /** Звук участника молчит ради музыки с устройства: бот, названный лентой, или любой бот музыки по ядру. */
  private silenced(identity: string) {
    return identity === this.mutedBot || (this.playerLocal && this.musicBots.has(identity));
  }
  private syncMusicMode() {
    const enabled = !this.disposed && !!this.musicState?.enabled;
    this.musicMode.set(!enabled ? 'idle' : this.playerLocal ? 'local' : 'live');
    if (this.musicMode.get() === 'live') this.musicLiveSeen = true;
  }
  /**
   * Как этот слушатель слышал музыку за окно сводки качества (`rx-quality.ts`): отчёт плеера с устройства —
   * прирост за окно, не сумма с начала встречи. Плеер молчал (с устройства нельзя), а музыка во встрече была —
   * живой дорожкой: ядро считает долю слушателей по способу, и такие слушатели в ней нужны. Музыки не было — `null`.
   */
  private musicReport(): MusicReport | null {
    const played = this.music.report();
    const live = this.musicLiveSeen;
    this.musicLiveSeen = this.musicMode.get() === 'live';
    return played ?? (live ? { mode: 'live', stalls: 0 } : null);
  }
  /**
   * Громкость музыки с устройства — как у живой дорожки бота (`musicGain`). Только когда она другая: ответы
   * ленты и любые настройки зовут это часто, а каждый вызов на ходу — ещё одно событие в расписании усиления.
   */
  private syncMusicGain = () => {
    if (this.disposed) return;
    const gain = musicGain(
      this.volumes.get(),
      this.musicState?.participantId ?? null,
      this.deafened.get(),
      this.preferences.get().outputVolume,
    );
    if (gain === this.musicGainValue) return;
    this.musicGainValue = gain;
    this.music.setGain(gain);
  };
  private musicGainValue: number | null = null;
  /** Дорожки звука участника, которые сейчас принимаются. */
  private audioTracksOf(identity: string) {
    const participant = this.room.remoteParticipants.get(identity);
    if (!participant) return [];
    return [...participant.trackPublications.values()]
      .filter((publication) => publication.track && publication.kind === Track.Kind.Audio)
      .map((publication) => publication.track as unknown as Parameters<typeof applyVolumeNow>[0]);
  }
  /** Усиление дорожек бота — в ноль сразу, а не плавным ходом LiveKit (`volume.ts`). */
  private silenceBot(identity: string) {
    for (const track of this.audioTracksOf(identity)) applyVolumeNow(track, 0);
  }
  /** Громкость бота обратно — та же, что поставил бы `AudioLayer`: его ползунок, общая, «звук встречи». */
  private restoreBot(identity: string) {
    const volume = musicGain(
      this.volumes.get(),
      identity,
      this.deafened.get(),
      this.preferences.get().outputVolume,
    );
    for (const track of this.audioTracksOf(identity)) applyVolumeNow(track, volume);
  }
  /**
   * Дорожка бота пришла (переподключение, подписка про запас), а музыка идёт с устройства: в ноль до
   * первого отсчёта, и если она не нужна — отписка сразу.
   */
  private botTrackArrived = (
    track?: RemoteTrack,
    _publication?: RemoteTrackPublication,
    participant?: Participant,
  ) => {
    if (!track || track.kind !== Track.Kind.Audio || !participant || !this.silenced(participant.identity))
      return;
    applyVolumeNow(track as unknown as Parameters<typeof applyVolumeNow>[0], 0);
    this.syncSubscriptions();
  };
  /**
   * Принимать ли дорожку заглушённого бота. Не нужна, когда музыка с устройства идёт дольше
   * {@link MUSIC_UNSUBSCRIBE_MS} и откатываться не с чего. Нужна — заглушённой, про запас, — пока плеер
   * подгружается (может откатиться через 10 с), пока у трека нет файла или часов (плеер вернёт бота, как
   * только доиграет хвост или кончится удержание) и пока лента не отвечает (через `FEED_LOST_MS` — бот):
   * тогда откат — только громкость обратно.
   */
  private syncBotSubscription = () => {
    const state = this.musicState;
    const standby =
      this.music.state.get().buffering || (!!state?.enabled && (!state.clock?.url || !this.musicFeedAlive));
    if (this.mutedBot === null || standby || this.disposed) {
      clearTimeout(this.botDropTimer);
      this.botDropTimer = undefined;
      if (!this.botDropped) return;
      this.botDropped = false;
      if (!this.disposed) this.syncSubscriptions();
      return;
    }
    if (this.botDropped || this.botDropTimer !== undefined) return;
    this.botDropTimer = setTimeout(() => {
      this.botDropTimer = undefined;
      if (this.disposed || this.mutedBot === null) return;
      this.botDropped = true;
      this.syncSubscriptions();
    }, MUSIC_UNSUBSCRIBE_MS);
  };
  private findPublication(trackSid: string) {
    for (const participant of this.room.remoteParticipants.values()) {
      const publication = participant.trackPublications.get(trackSid);
      if (publication) return { identity: participant.identity, publication };
    }
    return null;
  }
  /**
   * Какой кодек и какие слои камере по силам на этой машине (`codec-policy.ts`).
   *
   * Решается один раз перед первой публикацией и переиспользуется: ответ кодировщика от кадра к
   * кадру не меняется. Дальше кодек меняют только сторож, состав зрителей и смена уровня — через
   * планировщик. Отказ опроса — VP8, как было до политики.
   */
  private ensureCameraCodec() {
    this.cameraPlanned ??= this.planCodec('camera', this.cameraProfile, true).catch(
      () => this.codecs.current('camera') ?? this.codecs.plan('camera', this.blindInput('camera'), true),
    );
    return this.cameraPlanned;
  }
  /** Платформа, видеокарта, ядра, что браузер умеет отдавать — один раз за сессию. */
  private codecEnvironment() {
    this.codecEnv ??= (async () => {
      const gpu = await gpuHint().catch(() => null);
      return {
        platform: policyPlatform(),
        gpu,
        cores: typeof navigator !== 'undefined' ? navigator.hardwareConcurrency : undefined,
        sendable: sendableCodecs(),
        // Слои камеры (медиа-волна 2): класс этого клиента во флаге сервера; WebKit VP9/AV1 по rid не раскладывает.
        layerClass: layerClassOf(),
        legacySvc: legacySvcEncodings(),
      };
    })();
    return this.codecEnv;
  }
  /** Вход политики без ответов кодировщика — когда спросить не удалось: H.264 или VP8, как раньше. */
  private blindInput(kind: PublishSource): PlanInput {
    const profile = kind === 'camera' ? this.cameraProfile : this.profile;
    return {
      source: policySourceOf(kind, profile),
      platform: 'desktop',
      level: policyLevel(kind, profile),
      probe: {},
      sendable: sendableCodecs(),
    };
  }
  /**
   * Спросить кодировщик под этот уровень и решить (`codec-planner.ts`). Вопросы — ровно те режимы,
   * что могут уйти в сеть (`probeQueries`), с тем же кадром, частотой и битрейтом.
   */
  private async planCodec(kind: PublishSource, profile: ScreenProfile, initial: boolean) {
    const { layerClass, legacySvc, ...env } = await this.codecEnvironment();
    const source = policySourceOf(kind, profile);
    const level = policyLevel(kind, profile);
    // Флаг сервера — при каждом решении: правила запоминаются с ответа `capabilities` и могут прийти позже входа.
    const { cameraLayers, svcSimulcast } = layerSwitches({
      layerClass,
      flag: qualityRules().cameraLayers,
      serverVersion: this.room.serverInfo?.version,
      legacySvc,
    });
    const probe = await probeEncoders(
      probeQueries({ source, platform: env.platform, cameraLayers }),
      level,
      (env.gpu as { identity?: string } | null)?.identity ?? '',
    );
    const decision = this.codecs.plan(
      kind,
      {
        ...env,
        source,
        level,
        probe,
        cameraLayers,
        svcSimulcast,
        // Путь уже TCP/TLS — камера одним слоем (ревью волны 2, M1); путь ещё не известен — как на UDP.
        orderedPath: this.link.get().ordered,
      },
      initial,
    );
    console.info('[cord] codec', kind, {
      codec: decision.codec,
      hw: decision.hw,
      mode: decision.scalabilityMode ?? null,
      simulcast: decision.simulcast,
      backup: decision.backup,
      reason: decision.reason,
      skipped: decision.skipped.map((skip) => `${skip.codec}:${skip.hw ? 'hw' : 'sw'}:${skip.why}`),
      gpu: env.gpu?.vendors ?? null,
    });
    return decision;
  }
  /** Что «Диагностика» показывает о выборе кодека своей камеры или показа. */
  codecInfo(source: PublishSource): CodecInfo | null {
    return this.codecs.info(source);
  }
  /**
   * Что декодируют зрители (поле `decodes` участников снимка, R152). Издатель держит основной кодек,
   * только если его декодируют все, иначе — H.264 рядом или ступень ниже; не чаще раза в 30 с.
   */
  setViewerDecodes(viewers: readonly (readonly Codec[] | null)[]) {
    for (const action of this.codecs.setViewers(viewers)) this.applyCodecAction(action);
  }
  /** Сменить кодек источника, как решил планировщик: та же дорожка, тот же уровень, другая публикация. */
  private applyCodecAction(action: PlannerAction) {
    if (action.kind === 'hint') {
      // О нагрузке человеку не говорим (R189, И6): ниже некуда, и сделать он может только то, что и
      // так знает. След — в журнале браузера и в журнале камеры.
      console.info('[cord] encoder overloaded on the lowest rung', {
        source: action.source,
        reason: action.reason,
      });
      if (action.source === 'camera') this.cameraLog.note('encoder-hint', action.reason);
      return;
    }
    if (action.kind !== 'switch') return;
    console.info('[cord] codec switch', {
      source: action.source,
      from: action.from,
      to: action.decision.codec,
      hw: action.decision.hw,
      reason: action.reason,
    });
    // Камера посреди потока кодек не меняет (И2): планировщик такого не решает; если решил — это ошибка
    // планировщика, и лучше остаться на том же кодеке, чем погасить плитку у зрителей.
    if (action.source === 'camera') {
      console.warn('[cord] camera codec switch requested mid-stream, ignored', action);
      return;
    }
    void this.setProfile(this.profile);
  }
  /** Что камера умеет на самом деле — чтобы не просить у неё невозможного молча. */
  private cameraCapabilities() {
    const track = this.room.localParticipant.getTrackPublication(Track.Source.Camera)?.track;
    // С фоном `mediaStreamTrack` — обработанная дорожка (генератор), а не камера: её возможности пусты.
    const held = this.deviceTracks.get(Track.Source.Camera);
    return track instanceof LocalVideoTrack
      ? captureVideoTrack(track).getCapabilities?.()
      : held instanceof LocalVideoTrack
        ? captureVideoTrack(held).getCapabilities?.()
        : held?.mediaStreamTrack.getCapabilities?.();
  }
  /** Чем захватывать камеру и как её публиковать при нынешнем составе отдачи. */
  private cameraCaptureNow() {
    return cameraCapture(this.cameraProfile, this.cameraCapabilities());
  }
  /**
   * Чем перезапускать работающую камеру (`restartTrack`) — тем же, но без зума.
   *
   * LiveKit при перезапуске отдаёт захвату только устройство и сторону, а кадр докладывает через
   * `applyConstraints` — и Chromium не терпит там зум (R36) рядом с кадром: «Mixing ImageCapture and
   * non-ImageCapture constraints is not currently supported». На Android переворот, смена камеры и
   * качества падали, а старую дорожку LiveKit к тому времени уже остановил — камера гасла.
   */
  private cameraRestartNow() {
    const capture: { zoom?: boolean } & ReturnType<typeof cameraCapture> = this.cameraCaptureNow();
    delete capture.zoom;
    return capture;
  }
  /**
   * Забыть зум в памяти LiveKit о захвате: включение после выключения и смена камеры перезапускают
   * дорожку по ней (`cameraRestartNow`), и на Android камера второй раз не включалась. Зум нужен
   * только в первом захвате — без него Chromium на Android не отдаёт `getCapabilities().zoom`.
   */
  private forgetZoom() {
    const track = this.room.localParticipant.getTrackPublication(Track.Source.Camera)?.track;
    const remembered = track instanceof LocalVideoTrack ? (track.constraints as { zoom?: unknown }) : null;
    if (remembered) delete remembered.zoom;
  }
  private cameraOptionsNow() {
    // Короткая сторона того, что камера умеет (`getCapabilities`): подпорки — от неё, если она меньше уровня (L6).
    const { width, height } = this.cameraCaptureNow().resolution;
    return cameraOptions(this.cameraProfile, this.codecs.current('camera'), Math.min(width, height));
  }
  private screenOptionsNow(profile = this.profile) {
    return screenOptions(profile, this.codecs.current('screen'));
  }
  /** Подсказать кодировщику, что в этом кадре важнее — движение или резкость. */
  private applyCameraHint() {
    const track = this.room.localParticipant.getTrackPublication(Track.Source.Camera)?.track;
    // Присвоение `contentHint` перенастраивает кодировщик синхронно, даже тем же значением: в профиле
    // нажатия на камеру это была самая дорогая строка (R163). Ставим, только если подсказка другая.
    if (track instanceof LocalVideoTrack && track.mediaStreamTrack.contentHint !== cameraHint)
      track.mediaStreamTrack.contentHint = cameraHint;
    if (track instanceof LocalVideoTrack) this.shieldCamera(track);
    void this.enforceCameraRate();
    // Фон в видео (R153) — после каждой публикации камеры: включение, смена камеры, смена кодека.
    void this.applyBackground();
  }
  private readonly background = new CameraBackground();
  /** Движок фона страницы: поднят — остановить при выходе из встречи вместе с дорожками. */
  private backgroundEngineUsed = false;
  /** Подписка на происшествия конвейера фона (R189, И5) — у того движка, что держит обработчик. */
  private backgroundWatch: (() => void) | null = null;
  private watchedEngine: BackgroundEffect | null = null;
  /** Конвейер снят за застывания: камера идёт без фона до повторной попытки или нового выбора. */
  private backgroundDropped = false;
  private backgroundRetries = 0;
  private backgroundRetryTimer?: ReturnType<typeof setTimeout>;
  /** Что умеет устройство — спрашивается, только когда фон выбран: обработка грузится лениво. */
  private backgroundSupported: Promise<BackgroundSupport> | null = null;
  /** Поставить выбранный фон на камеру; где нельзя (iPhone, слабый телефон) — камера как есть. */
  private async applyBackground() {
    const track = this.room.localParticipant.getTrackPublication(Track.Source.Camera)?.track;
    if (!(track instanceof LocalVideoTrack) || this.disposed) return;
    const choice = this.preferences.get().background;
    if (choice.kind === 'none' && !this.background.active) return;
    this.backgroundSupported ??= backgroundSupport();
    const support = await this.backgroundSupported;
    if (this.disposed) return;
    // Конвейер сняли за застывания (И5) — камера без фона, пока не придёт повторная попытка или выбор.
    const wanted = allowed(choice, support) && !this.backgroundDropped ? choice : NO_BACKGROUND;
    if (wanted.kind !== 'none') this.backgroundEngineUsed = true;
    const removing = wanted.kind === 'none' && this.background.active;
    // LiveKit после `stopProcessor` заново ставит захвату свои первоначальные ограничения — без нижней
    // границы частоты (`enforceCameraRate`) и без зума (R36). Зум читаем до снятия, возвращаем после.
    const zoom = removing ? this.cameraZoom()?.value : undefined;
    await this.background
      .apply(track, wanted, support)
      .catch((error) => console.warn('[cord] background effect failed', error));
    if (this.disposed) return;
    this.watchBackground();
    if (removing) {
      // `stopProcessor` мог оставить отправителей на остановленном генераторе (И5): проверить и починить.
      const senders = await ensureRawOnSenders(track).catch(() => 'dead' as const);
      if (senders !== 'ok') this.cameraLog.note('background-removed', senders);
      await this.enforceCameraRate();
      if (zoom !== undefined) await this.applyCameraZoom(zoom);
    }
    // Обработанная дорожка у LiveKit сменилась (`mediaStreamTrack`): превью «Видео» и плитка читают её
    // из списка дорожек — пересобрать его, иначе превью показывало бы сырую камеру до другого события.
    this.refreshTracks();
  }
  /** Смотреть за конвейером того движка, что держит обработчик сейчас (R189, И5). */
  private watchBackground() {
    const engine = this.background.engine;
    if (engine === this.watchedEngine) return;
    this.backgroundWatch?.();
    this.backgroundWatch = null;
    this.watchedEngine = engine;
    if (!engine) return;
    this.backgroundWatch = engine.events.subscribe(() => {
      const event = engine.events.get();
      if (!event || event.owner !== 'processor' || this.disposed) return;
      if (event.kind === 'stalled') this.noteCamera('background-stalled', event.transport);
      else void this.dropBackground();
    });
  }
  /**
   * Конвейер застыл трижды — снять фон: живая камера важнее (И5). Своя плитка говорит «Фон отключён»;
   * через {@link BACKGROUND_RETRY_MS} — попытка снова, не больше {@link BACKGROUND_RETRIES} за встречу.
   * Новый выбор фона человеком снимает запрет сразу (`settingsChanged`).
   */
  private async dropBackground() {
    if (this.backgroundDropped) return;
    this.backgroundDropped = true;
    this.noteCamera('background-dropped');
    this.cameraNote.update((note) => ({ ...note, backgroundOff: true }));
    await this.applyBackground();
    clearTimeout(this.backgroundRetryTimer);
    if (this.backgroundRetries >= BACKGROUND_RETRIES || this.disposed) return;
    this.backgroundRetryTimer = setTimeout(() => {
      if (this.disposed) return;
      this.backgroundRetries++;
      this.backgroundDropped = false;
      this.cameraNote.update((note) => ({ ...note, backgroundOff: false }));
      void this.applyBackground();
    }, BACKGROUND_RETRY_MS);
  }
  /**
   * Потребовать у камеры выбранную частоту, а не попросить.
   *
   * Отказ здесь ничего не ломает: дорожка остаётся той же, какой была, а насколько камера
   * не дотянула — видно в плашке. Поэтому `min` ставится после захвата, а не в нём.
   */
  private async enforceCameraRate() {
    const track = this.room.localParticipant.getTrackPublication(Track.Source.Camera)?.track;
    if (!(track instanceof LocalVideoTrack)) return;
    // Ограничения — камере, а не обработанной дорожке: генератор кадров их молча принимает и ничего не меняет.
    const media = captureVideoTrack(track);
    const capabilities = this.cameraCapabilities();
    // Камера уже отдаёт выбранное — не трогаем (R189): каждый `applyConstraints` с `min` — перенастройка
    // источника и полсекунды без кадров, а звалось это после каждой публикации и перезахвата.
    if (cameraRateSatisfied(media.getSettings?.(), this.cameraProfile, capabilities)) return;
    // `applyConstraints` заменяет набор целиком: зум (`applyCameraZoom`) едет вместе с кадром,
    // иначе смена частоты сбросила бы его.
    const zoom = (media.getConstraints?.().advanced ?? []).filter((set) => 'zoom' in set);
    // Просьбы идут от самой строгой к самой мягкой; первая исполненная и остаётся. Отказ
    // ничего не ломает: дорожка такая же, какой была, а недобор виден в плашке.
    for (const wanted of forcedCameraConstraints(this.cameraProfile, capabilities)) {
      try {
        await media.applyConstraints(zoom.length ? { ...wanted, advanced: zoom } : wanted);
        return;
      } catch {
        /* Камера не умеет столько при этом кадре — пробуем следующую просьбу. */
      }
    }
  }
  /** Подстроить слои работающей камеры под выбранный уровень, не трогая захват. */
  private async retuneCamera(track: LocalVideoTrack, level: ScreenProfile): Promise<boolean> {
    if (!rememberLayout(track)) return false;
    if (!(await retune(track, level, this.codecs.current('camera')?.codec))) return false;
    track.mediaStreamTrack.contentHint = cameraHint;
    this.videoChangedAt.camera = performance.now();
    return true;
  }
  /**
   * Вернуть камере текущую ступень после смены устройства. LiveKit после `restartTrack`
   * пересчитывает слои от параметров публикации — то есть от уровня, с которым камеру
   * включили, а не от того, на котором лестница стоит сейчас.
   */
  private async reapplyCameraLevel() {
    const track = this.room.localParticipant.getTrackPublication(Track.Source.Camera)?.track;
    if (!(track instanceof LocalVideoTrack)) return;
    // Новый захват — новая история нагрузки: снова выбранное, а не ступень прежней камеры.
    this.resetCameraLoad();
    await this.retuneCamera(track, this.cameraProfile).catch(() => false);
  }
  /** Ступень нагрузки камеры (R192): процессор не успевает — кадр ниже на месте, успокоился — обратно. */
  private readonly cameraLoad = new CameraLoad();
  /** Какая ступень реально стоит у отправителя; `-1` — не удалось, повторить на следующем такте. */
  private cameraLoadApplied = 0;
  private cameraLoadSender: RTCRtpSender | undefined;
  private resetCameraLoad() {
    this.cameraLoad.reset();
    this.cameraLoadApplied = 0;
  }
  /**
   * Ступень камеры сейчас: ступень нагрузки процессора (R192) и ещё одна ниже, пока путь упорядоченный и ему
   * плохо (К2, `ordered-path.ts` — отступление от X10 только для TCP/TLS). Глубже лестницы не бывает.
   */
  private cameraStepNow(ladder = cameraLoadLadder(this.cameraProfile)) {
    return cameraStep(this.cameraLoad.step, this.orderedPath.troubled, ladder.length - 1);
  }
  /** Частота, которую кодировщик должен держать сейчас: ступень её могла снизить. */
  private cameraFpsNow() {
    const ladder = cameraLoadLadder(this.cameraProfile);
    return ladder[this.cameraStepNow(ladder)]!.fps;
  }
  private observeCameraLoad(
    track: LocalVideoTrack,
    limitation: string,
    encodeMs: number | null,
    software: boolean | null,
  ) {
    // Новый отправитель (переподключение, новая публикация) идёт на выбранном уровне: прежняя ступень к нему не относится.
    if (track.sender !== this.cameraLoadSender) {
      this.cameraLoadSender = track.sender;
      this.resetCameraLoad();
    }
    const ladder = cameraLoadLadder(this.cameraProfile);
    const signal = cameraLoadSignal({ limitation, encodeMs, fps: this.cameraFpsNow(), software });
    this.cameraLoad.observe(signal, ladder.length - 1);
    const step = this.cameraStepNow(ladder);
    // Камера занята или выключена — ступень применится на следующем такте, а не потеряется.
    if (step === this.cameraLoadApplied || this.deviceBusy.has('camera') || track.isMuted) return;
    this.cameraLoadApplied = step;
    // В журнале — чья это ступень: пути (К2) или процессора (R192).
    this.cameraLog.note(
      this.orderedPath.troubled ? 'camera-path' : 'camera-load',
      `${ladder[step]!.resolution}p${ladder[step]!.fps}`,
    );
    void this.retuneCamera(track, { ...this.cameraProfile, ...ladder[step]! })
      .catch(() => false)
      .then((done) => {
        if (!done && this.cameraLoadApplied === step) this.cameraLoadApplied = -1;
      });
  }
  async returnToLive() {
    if (this.disposed || this.state.get().status !== 'connected') return;
    await Promise.all(
      [...this.room.remoteParticipants.values()].flatMap((p) => [
        this.resetLivePair(p.identity, Track.Source.Camera, false),
        this.resetLivePair(p.identity, Track.Source.ScreenShare, false),
      ]),
    );
  }
  /**
   * Переподписать раздутый голос, когда в буфере одна тишина (R107, `speech-pause.ts`).
   *
   * Переподписка выбрасывает всё, что лежит в буфере, а лежат там последние `bufferedMs` пришедшего
   * звука — значит, пауза нужна не «сейчас», а длиной во весь буфер: громкость пришедших пакетов
   * тише 0,01 и SFU не считает человека говорящим `bufferedMs + 300` мс подряд. Так бывает, когда
   * говорит кто-то другой. Не дождались за 20 с — не переподписываем: NetEq догонит сам, а
   * выброшенная фраза — это и есть «звук обрезается».
   */
  private async resyncSpeechInPause(
    identity: string,
    publication: RemoteTrackPublication,
    bufferedMs: number,
  ) {
    if (this.pausing.has(publication.trackSid)) return;
    this.pausing.add(publication.trackSid);
    try {
      const paused = await waitForPause(
        () =>
          this.room.remoteParticipants.get(identity)?.isSpeaking
            ? 1
            : receivedLevel(publication.track?.receiver),
        { signal: this.liveAbort.signal, quietMs: Math.min(5000, bufferedMs + 300), withinMs: 20000 },
      );
      if (paused && !this.disposed) await this.resetLivePair(identity, publication.source, true);
    } finally {
      this.pausing.delete(publication.trackSid);
    }
  }
  /**
   * @param gapMs не чаще какого срока переподписывать автоматически: `automatic` сброс по умолчанию —
   *   раз в 30 с, музыка (R118) — раз в минуту: каждая переподписка — слышимый провал, и чаще раза
   *   в минуту это уже не починка.
   */
  private async resetLivePair(identity: string, source: Track.Source, automatic: boolean, gapMs = 30000) {
    // Пара экрана — и картинка, и её звук: сброс по любой из них не должен трогать камеру и микрофон.
    // Камера сбрасывается одна (R107): раньше вместе с ней переподписывался и микрофон, и зависшая
    // на плохом канале картинка оборачивалась провалом голоса — тем самым «звук обрезается».
    const screen = source === Track.Source.ScreenShare || source === Track.Source.ScreenShareAudio;
    const key = `${identity}:${screen ? 'screen' : source}`;
    if (this.resetting.has(key) || (automatic && Date.now() - (this.lastLiveReset.get(key) ?? 0) < gapMs))
      return;
    const participant = this.room.remoteParticipants.get(identity);
    if (!participant) return;
    const sources = screen ? [Track.Source.ScreenShare, Track.Source.ScreenShareAudio] : [source];
    const publications = [...participant.trackPublications.values()].filter(
      (p) => sources.includes(p.source) && p.isSubscribed && p.isEnabled && !p.isMuted,
    );
    if (!publications.length) return;
    this.resetting.add(key);
    this.lastLiveReset.set(key, Date.now());
    if (source === Track.Source.Camera) for (const publication of publications) this.holdCamera(publication);
    // Служебная переподписка — в журнал, не на сцену (R27): плашка «Обновляем прямой эфир…»
    // мигала поверх разговора и ничего не просила сделать.
    console.debug('[cord] live resubscribe', identity, screen ? 'screen' : source);
    try {
      await Promise.all(publications.map((p) => this.unsubscribeForRefresh(p)));
    } finally {
      // Restore the same publication even if an ICE restart began while waiting. Never touch a replacement session.
      if (!this.disposed)
        for (const publication of publications) {
          if (
            this.room.remoteParticipants.get(identity)?.trackPublications.get(publication.trackSid) ===
              publication &&
            this.shouldSubscribe(identity, publication.source)
          )
            publication.setSubscribed(true);
        }
      this.resetting.delete(key);
    }
  }
  /** Снять последний кадр и держать плитку, пока переподписка не вернёт дорожку (И5). */
  private holdCamera(publication: RemoteTrackPublication) {
    const { trackSid, track } = publication;
    if (!track) return;
    videoPool.freeze(trackSid);
    clearTimeout(this.heldCameras.get(trackSid)?.timer);
    const timer = setTimeout(() => {
      this.heldCameras.delete(trackSid);
      this.refreshTracks();
    }, HOLD_CAMERA_MS);
    this.heldCameras.set(trackSid, { track, timer });
  }
  private unsubscribeForRefresh(publication: RemoteTrackPublication) {
    return new Promise<void>((resolve) => {
      const done = () => {
        clearTimeout(timer);
        this.liveAbort.signal.removeEventListener('abort', done);
        publication.off(TrackEvent.Unsubscribed, done);
        resolve();
      };
      const timer = setTimeout(done, 2000);
      this.liveAbort.signal.addEventListener('abort', done, { once: true });
      publication.once(TrackEvent.Unsubscribed, done);
      publication.setSubscribed(false);
    });
  }
  private patch(value: Partial<MediaState>) {
    this.state.update((s) => ({ ...s, ...value }));
  }
  /**
   * Ошибка звонка, камеры, микрофона или показа — фразой для человека под сценой; английский текст
   * браузера и LiveKit — в журнал и счётчик (`core/failure.ts`, R180).
   */
  report(error: unknown, place: Place = 'call') {
    this.patch({ error: failureText(error, place) });
  }
  clearError() {
    this.patch({ error: null });
  }
  async start() {
    if (this.connecting || this.disposed || this.state.get().status === 'connected') return;
    this.connecting = true;
    const generation = this.generation;
    if (!this.recovery.active) this.patch({ status: 'connecting' });
    // Ответ SFU на вход: пришёл — сигнал дошёл, и провал `connect` после него — это путь медиа (R149).
    // Серверы из ответа говорят, предлагал ли сервер TURN по TLS.
    const signal: { servers: readonly IceServerLike[] | null } = { servers: null };
    const signalled = () => (signal.servers = this.room.engine?.latestJoinResponse?.iceServers ?? []);
    this.room.on(RoomEvent.SignalConnected, signalled);
    try {
      if (this.sealed()) {
        await this.raise();
        if (this.disposed || generation !== this.generation) return;
      } else {
        if (sealedEnd) {
          // Прежняя встреча этой страницы была шифрованной и ещё не отпустила соединения: рождённое сейчас осталось бы
          // за ней и молчало. После открытой ждать нечего.
          await sealedEnd;
          if (this.disposed || generation !== this.generation) return;
        }
        if (pageHeld) return this.refuse(heldPage());
      }
      if (this.recovery.active) await this.api.resume();
      const { url, token } = await this.api.token();
      if (this.disposed || generation !== this.generation) return;
      await this.room.connect(url, token, {
        autoSubscribe: false,
        peerConnectionTimeout: 10000,
        websocketTimeout: 5000,
        // R119. SFU 1.13.6 берёт это поле из запроса на вход **поверх** своего
        // `rtc.congestion_control.allow_pause`, а SDK до 2.22.4 поля не знал и слал нулевое —
        // значит, «нет»: пауза видео на слабом канале (R117) не наступала никогда, SFU давил в
        // узкий канал нижние слои картинки, и вместе с ними не проходили сигнал и речь.
        subscriberAllowPause: true,
        ...(this.layer
          ? { rtcConfig: this.layer.rtcConfig(this.relayOnly ? this.relayConfig() : undefined) }
          : this.relayOnly
            ? { rtcConfig: this.relayConfig() }
            : {}),
      });
      if (this.disposed || generation !== this.generation) await this.room.disconnect();
      else this.connectedUrl = url;
    } catch (error) {
      if (!this.disposed) {
        if (error instanceof ApiError && [403, 404, 410].includes(error.status)) {
          this.dispose();
          this.onEnd(error.message, 'failed');
          return;
        }
        if (!this.everConnected && (signal.servers || this.state.get().blocked)) {
          this.mediaBlocked(signal.servers);
          return;
        }
        this.report(error);
        this.lost();
        this.scheduleConnect();
      }
    } finally {
      this.room.off(RoomEvent.SignalConnected, signalled);
      this.connecting = false;
      // Переезд пришёл посреди этого входа (`relocate`): тот вышел по смене поколения, входим заново.
      if (this.restartPending && !this.disposed) {
        this.restartPending = false;
        void this.start();
      }
    }
  }
  private relayConfig() {
    return relayOnlyConfig(() => this.room.engine?.latestJoinResponse?.iceServers);
  }

  // --- Шифрованная встреча (`encryption.ts`) ---

  /**
   * Шифрована ли встреча — по слову ядра в допуске, а не по тому, дали ли сеансу шифрование: забытая связка обязана
   * кончиться отказом, а не открытым звуком. Сказанное однажды назад не берётся.
   */
  private sealed(): boolean {
    this.wasSealed ||= typeof this.api.admission.snapshot?.e2ee === 'number';
    return this.wasSealed;
  }
  /** Отправлять нечем: ключа отправки нет или публикация запрещена. В открытой встрече — никогда. */
  private unableToSend(): boolean {
    return !!this.layer && !this.layer.sending();
  }
  private awaitingKey(identity: string): boolean {
    return !!this.layer && this.layer.awaiting(identity);
  }

  /**
   * Поднять шифрование, не соединяясь: ключи приёма слой хранит сам, и отдать их можно только поднятому. Подъём у сеанса
   * один — {@link start} ждёт его же. В открытой встрече готово сразу. Не вышло — встреча кончена с объяснением
   * человеку, а обещание отклонено: перехода к открытой встрече нет.
   */
  raise(): Promise<void> {
    if (!this.sealed()) return Promise.resolve();
    this.raising ??= this.raiseLayer().catch((error: unknown) => {
      if (!this.disposed) this.refuse(error);
      throw error;
    });
    return this.raising;
  }
  private async raiseLayer() {
    this.stillHere();
    const { encryption } = this;
    if (!encryption)
      throw new DOMException('no media encryption for an encrypted meeting', 'NotSupportedError');
    // Соединение прежнего сеанса старше слоя, и ручаться за него слой не может: сначала оно закрыто.
    if (!pageHeld) await within(PREVIOUS_END_MS, pageEnd);
    this.stillHere();
    if (pageHeld) throw heldPage();
    this.resumeHold = suspendReceiveHold();
    const loading = encryption();
    // Человек ушёл или срок вышел раньше, чем слой пришёл: он кончается, не поднявшись.
    loading.then(
      (late) => {
        if (this.disposed) void late.close(this.roomClosed);
      },
      () => {},
    );
    const layer = await within(LAYER_LOAD_MS, loading);
    this.stillHere();
    // С этой строки слой кончает `dispose()`, на чём бы подъём ни остановился.
    this.layer = layer;
    layer.prepare();
    // Открытый звук в шифрованной встрече законен у одного — бота музыки: его видно («Музыка — звук сервера»). Любое другое
    // служебное слово ядра — участник без карточки: на экране его нет, и слышно быть не должно (Р-194).
    this.attached = layer.attach(this.room, (identity) => this.musicBots.has(identity));
    layer.setHold(this.receiveHoldMs);
    await within(LAYER_ANSWER_MS, layer.ready());
    this.stillHere();
    // Беды — с этого мига: что случилось раньше, — несостоявшийся подъём, и человеку говорят о нём.
    layer.onTrouble(this.encryptionTroubled);
  }
  private stillHere() {
    if (this.disposed) throw new DOMException('the session has ended', 'AbortError');
  }
  /**
   * Встреча кончена, не соединившись. В счётчик — только вид отказа: текст исключения о шифровании в журналы не идёт.
   * Странице, которой не вернули соединений, повторный вход не поможет — о ней сказано отдельно.
   */
  private refuse(error: unknown) {
    noteFailure('call', classify(error, 'call').code);
    this.dispose();
    this.onEnd(pageHeld ? t(($) => $.media.end.encryptionHeld) : t(($) => $.media.end.encryption));
  }
  private encryptionTroubled = (trouble: MediaTrouble) => {
    if (this.disposed) return;
    if (trouble.kind === 'lost') {
      noteFailure('call', 'aborted');
      this.dispose();
      this.onEnd(t(($) => $.media.end.encryptionLost));
      return;
    }
    this.encryptionTrouble.update(({ codecs, unwatched }) =>
      trouble.kind === 'codec'
        ? { codecs: [...new Set([...codecs, trouble.mimeType])], unwatched }
        : { codecs, unwatched: unwatched + 1 },
    );
  };
  /**
   * Конец сеанса глазами страницы: комната закрыта, а у шифрованного — ещё и слой кончен и удержание возвращено. Ждут его
   * следующие сеансы; сам `dispose()` не ждёт ничего. Комната шифрованного, которая не закрылась, их не держит: слой
   * ждёт её недолго и отвечает, вернул ли он странице соединения.
   */
  private leavePage() {
    const closed = this.roomClosed.then(
      () => {},
      () => {},
    );
    if (!this.wasSealed) {
      pageEnd = Promise.all([pageEnd, closed]);
      return;
    }
    const { layer, attached, resumeHold } = this;
    const end = (layer ? layer.close(this.roomClosed) : closed.then(() => true))
      // Чем кончил слой, неизвестно — хорошего не обещаем.
      .catch(() => false)
      .then((released) => {
        if (!released) pageHeld = true;
        resumeHold?.();
        attached?.detach();
      })
      .catch(() => {});
    pageEnd = Promise.all([pageEnd, end]);
    const all = Promise.all([sealedEnd, end]);
    sealedEnd = all;
    void all.then(() => {
      if (sealedEnd === all) sealedEnd = null;
    });
  }

  /**
   * Сигнал до SFU дошёл, а медиа не встало — и в этом входе не вставало ни разу (R149): ни UDP, ни
   * TCP 7881, ни ретранслятор не дали пути. SDK при этом ждёт ICE свои 10 с и бросает «could not
   * establish pc connection»; раньше это становилось текстом SDK по-английски, отсчётом «Возвращаемся
   * в разговор» и через двадцать секунд — концом встречи, а человек заходил снова и видел то же.
   *
   * Это не обрыв, и окну восстановления здесь не место: человеку нужно время выключить VPN или
   * сменить сеть. Вместо отсчёта — одна надпись, что не так и что помогает (`blocked`); попытки — раз
   * в {@link BLOCKED_RETRY_MS} и сразу по смене сети или возвращению на страницу (`nudge`). Обрывы
   * после первого подключения идут прежним путём — `lost`. Ядро узнаёт о таком входе один раз:
   * `media.lost` с `option: 'ice-failed'` → `cord_joins_total{door="media",result="ice_failed"}`.
   */
  private mediaBlocked(servers: readonly IceServerLike[] | null) {
    const before = this.state.get().blocked;
    const tls = servers ? offersTls(servers) : (before?.tls ?? false);
    if (!before)
      console.warn('[cord] media path blocked: signal reached the SFU, ICE did not', {
        tls,
        relayOnly: this.relayOnly,
      });
    // Отсчёт от прежней попытки, где не дошёл и сигнал, здесь ни к чему: сеть та же, и встреча не кончается.
    if (this.recovery.active) {
      this.recovery.recovered();
      clearInterval(this.deadlineTimer);
      this.deadlineTimer = undefined;
    }
    this.patch({ status: 'connecting', blocked: { tls }, error: null });
    if (!this.blockReported) {
      this.blockReported = true;
      this.reportConnection('media.lost', () => !this.everConnected, 'ice-failed');
    }
    clearTimeout(this.reconnectTimer);
    this.reconnectTimer = setTimeout(() => void this.start(), BLOCKED_RETRY_MS);
  }
  private scheduleConnect() {
    clearTimeout(this.reconnectTimer);
    if (this.recovery.remaining() <= 0 || this.disposed) return;
    const delay = this.recovery.delay(this.fullRetry++);
    if (delay === null) return;
    this.reconnectTimer = setTimeout(() => {
      if (!this.connecting) void this.start();
      else this.scheduleConnect();
    }, delay);
  }
  private network = () => {
    this.pathRetry.wake('network', Date.now());
    this.nudge('online');
  };
  /**
   * `navigator.connection` сообщил об изменении — повод посмотреть, а не знак сети.
   *
   * ЧТО ИЗМЕНИЛОСЬ (05.12.2026). Событие шло туда же, куда `online`: сторож пути просыпался, SDK просили
   * пройти resume. Но Chromium шлёт `change` на каждую новую оценку задержки и скорости (`rtt`, `downlink`),
   * а не только при смене сети, — и каждое такое событие закрывало живой сигнальный сокет: удержание без
   * сигнала, когда в комнате кто-то есть, плашка с отсчётом, когда человек один или путь без свидетеля
   * (тихая комната в Firefox). Толчок на живом пути хуже бездействия (R119).
   *
   * Теперь событие только приближает проверку отпечатка сетей (`LocalNetworks.expedite`): настоящая смена
   * адреса подтвердится за секунды, а не за десять, и дальше всё идёт обычным путём подтверждённой смены —
   * `watchNetworks`, `followNetworkChange`: сторож пути, а resume — только если путь не жив. Сторожа пути само
   * событие не будит: новая серия перезапусков ICE на каждую оценку скорости — те же попытки без конца.
   * `online` остаётся знаком (T50): там браузер говорит, что сеть появилась.
   *
   * Одно исключение — SDK уже сдался (`disconnected`): идёт окно восстановления или сеть не пропускает
   * звонок (R149). Живого сигнала нет, рвать нечего, и попытка сразу, как и раньше, — лишь наша же
   * очередная попытка раньше срока; resume в этом состоянии не бывает (`reconnect-plan.ts`).
   *
   * ЧТО ИЗМЕНИЛОСЬ (задача 7, 06.12.2026). Сменился тип сети (`type`, есть в Chrome на Android: `wifi` →
   * `cellular`) — это уже признак, а не повод: оценка скорости тип не меняет. Такое событие идёт тем же путём,
   * что подтверждённая смена отпечатка (`networksChanged`): сторож пути разбужен, смена помнится
   * {@link NETWORK_CHANGE_WATCH_MS}, resume — только если путь не жив. Считается только смена между двумя
   * известными и разными типами (`KNOWN_CONNECTION_TYPES`); тип не определён или не тип (`none`, `unknown`…) —
   * как раньше, повод перечитать адреса, и последний известный тип он не заменяет.
   */
  private connectionChanged = () => {
    if (this.disposed) return;
    const type = knownConnectionType(connection()?.type);
    const typeChanged =
      type !== undefined && this.connectionType !== undefined && type !== this.connectionType;
    if (type !== undefined) this.connectionType = type;
    if (this.room.state === ConnectionState.Disconnected) {
      this.nudge('online');
      return;
    }
    if (typeChanged && this.state.get().status === 'connected') this.networksChanged();
    this.localNetworks.expedite();
    // Опрос статистики и так зовёт слежку раз в 2 с — но только при статусе `connected`; здесь то же условие.
    if (this.state.get().status === 'connected') void this.watchNetworks();
  };
  /**
   * Новый раунд ICE на живом соединении: по тому же сигнальному сокету, дорожки не трогаются, медиа
   * идёт по старой паре, пока не выбрана новая. Зачем и когда — `path-retry.ts`.
   */
  /**
   * Появилась или пропала сеть у устройства (`local-networks.ts`, раз в 10 с всю встречу, R195 §6.3): VPN
   * включили или выключили, Wi-Fi на iPhone. Путь мог стать другим — и лучше, и мёртвым: сторож ищет путь
   * заново, а SDK просим пройти resume сейчас, не дожидаясь таймаута пинга (`reconnect-plan.ts`).
   *
   * ЧТО ИЗМЕНИЛОСЬ (05.12.2026). Resume просим, только если путь не жив (`pathAlive`). Раньше — всегда, а
   * resume закрывает живой сигнальный сокет: в тихой встрече сменившийся отпечаток показывал человеку
   * «Восстанавливаем связь» с отсчётом, хотя путь был цел, — толчок на живом пути хуже бездействия (R119).
   * Сторожа пути будим как раньше: перезапуск ICE идёт по живому сигналу и медиа не рвёт (`path-retry.ts`).
   *
   * Смена при этом не забывается сразу, а помнится {@link NETWORK_CHANGE_WATCH_MS}. Отпечаток меняется, когда
   * новая сеть уже поднята, — старый путь к этому мигу мёртв секунду-другую, а счётчики ещё выглядят свежими:
   * «жив» означает «рос за последние 5 с (RTP) или 10 с (STUN)». Умер путь за это время — resume
   * (`followNetworkChange`, каждый опрос статистики); прожил всё окно — новая сеть ему не помешала, и помнить
   * больше нечего. На другие знаки тут полагаться нельзя: в Firefox состояние ICE неизвестно, поэтому нет ни
   * толчка `ice-disconnected`, ни сторожа молчания (`silence-watch.ts` требует ICE `connected`) — без этой
   * памяти оставался бы только таймаут пинга SDK, от которого T50 и уводил.
   *
   * В тот же день, после ревью. Зовёт слежку не только опрос статистики, но и событие `navigator.connection`
   * (`connectionChanged`) — раньше срока; а по `connected` отпечаток берётся заново (`LocalNetworks.reset`).
   */
  private async watchNetworks() {
    if (!(await this.localNetworks.changed(Date.now())) || this.disposed) return;
    this.networksChanged();
  }
  /**
   * Сеть устройства сменилась — по подтверждённому отпечатку (`watchNetworks`) или по типу сети
   * (`connectionChanged`): сторож пути разбужен, смена помнится, resume — только если путь не жив.
   */
  private networksChanged() {
    this.pathRetry.wake('network', Date.now());
    this.networkChangedAt = Date.now();
    if (this.pathAlive()) console.info('[cord] у устройства сменились сети, путь жив — сигнал не трогаем');
    this.followNetworkChange();
  }
  /**
   * Что с путём после подтверждённой смены сетей: умер — один resume, и смена забыта; окно
   * {@link NETWORK_CHANGE_WATCH_MS} прошло при живом пути — забыта без resume.
   */
  private followNetworkChange() {
    if (this.networkChangedAt === null) return;
    if (Date.now() - this.networkChangedAt >= NETWORK_CHANGE_WATCH_MS) {
      this.networkChangedAt = null;
      return;
    }
    if (this.pathAlive()) return;
    this.networkChangedAt = null;
    console.info('[cord] у устройства сменились сети, путь не жив — ищем путь заново');
    this.nudge('online');
  }
  /**
   * Встреча переехала на другой узел медиа (R195): узел умер, ядро переназначило комнату и сказало об этом
   * снимком (`mediaMoves` вырос). Старое соединение мёртво, ждать его таймаутов незачем: закрываем — **не
   * останавливая дорожки** (`disconnect(false)`: показ экрана переживает переезд) — и входим заново, `start`
   * берёт токен с адресом нового узла. Окно восстановления начинается заново: сервер дал свежие 20 с.
   * Если `start` уже идёт (например, ждёт токен старого узла), он сам перезапустится по `restartPending`.
   * Адрес не изменился (ярлык сменился, узел тот же) — ничего не делаем.
   */
  async relocate() {
    if (this.disposed) return;
    let url: string;
    try {
      ({ url } = await this.api.token());
    } catch {
      return; // Обычный путь восстановления разберётся сам.
    }
    if (this.disposed) return;
    if (url === this.connectedUrl && this.room.state === ConnectionState.Connected) return;
    console.info('[cord] the meeting moved to another media node - reconnecting there');
    this.recovery.recovered();
    this.generation++;
    this.restartPending = true;
    clearTimeout(this.reconnectTimer);
    await this.room.disconnect(false).catch(() => {});
    if (this.disposed) return;
    if (!this.connecting) {
      this.restartPending = false;
      void this.start();
    }
  }
  private async restartIce() {
    // Только TURN по TLS выбран руками (`turn-tls.ts`): искать путь лучше — значит ломать проверку.
    if (this.disposed || this.relayOnly || this.room.state !== 'connected') return;
    const { path, ordered } = this.link.get();
    // На TCP перезапуск только при открытом UDP: на закрытом он роняет видео на минуты (`udp-probe.ts`).
    if (ordered && !(await udpOpen(this.room.engine?.latestJoinResponse?.iceServers ?? []))) {
      console.info('[cord] UDP до сервера закрыт — путь не трогаем', { path });
      this.retryLog.skipped();
      return;
    }
    if (this.disposed || this.room.state !== 'connected') return;
    console.info('[cord] ищем путь лучше — перезапуск ICE', { path });
    this.retryLog.started(Date.now());
    void this.room.engine?.pcManager?.triggerIceRestart().catch(() => {});
  }
  /**
   * Сеть подала знак — не ждать, пока SDK заметит сам.
   *
   * ЗАЧЕМ (T50). После смены адреса (VPN включили или выключили) SDK сидит «подключённым» до
   * таймаута пинга, а ICE он слушает только до `failed`; окно восстановления в двадцать секунд
   * за это время почти кончается. Что делать, решает `reconnect-plan.ts`: пока SDK «подключён» —
   * попросить его пройти свой бесшовный путь (новый сигнальный WS и ICE restart на тех же
   * дорожках) прямо сейчас; когда он сдался — наш полный `connect`, как и раньше. Пока он
   * переподключается сам, не мешать: по `online` у него есть своя немедленная попытка.
   *
   * `simulateScenario('signal-reconnect')` — единственная публичная ручка SDK, ведущая на
   * resume: она закрывает сигнальный сокет и пускает ту же цепочку, что срабатывает по таймауту
   * пинга, только сразу. Помечена «для тестов», но путь под ней — боевой.
   */
  private nudge(trigger: ReconnectTrigger, mediaFlowing?: boolean) {
    if (this.disposed) return;
    const action = reconnectAction({
      trigger,
      sdk: this.room.state,
      // Сеть не пропускала звонок (R149): сменилась сеть или вернулись на страницу — пробовать сразу,
      // как и в окне восстановления, не дожидаясь очередной попытки.
      recovering: this.recovery.active || this.state.get().blocked !== null,
      connecting: this.connecting,
      sinceNudgeMs: performance.now() - this.lastNudge,
      mediaFlowing,
    });
    if (action === 'connect') {
      clearTimeout(this.reconnectTimer);
      void this.start();
    } else if (action === 'resume') {
      this.lastNudge = performance.now();
      // Resume попрошен — запомненной смене сетей просить его второй раз незачем (`followNetworkChange`): толчок
      // сторожа молчания через 6 с и смерть пути по окну STUN через 10 с — один эпизод, а не два (задача 7).
      this.networkChangedAt = null;
      console.info('[cord] сеть сменилась — просим SDK пройти resume', { trigger });
      void this.room.simulateScenario('signal-reconnect').catch(() => {});
    }
  }
  /*
    ЗВОНОК В КАРМАНЕ.

    Пока на экран не смотрят, окно восстановления стоит: браузер в это время душит таймеры, а
    то и замораживает страницу целиком, и «не восстановилось за двадцать секунд» означало бы
    «человек убрал телефон в карман». Само переподключение при этом продолжается — его ведёт
    SDK, и мешать ему незачем.

    Вернулись к экрану — окно идёт дальше с того же остатка, а если связь так и не вернулась,
    человек увидит честный отсчёт и сможет что-то сделать. Заодно возвращение — хороший повод
    попробовать подключиться прямо сейчас, не дожидаясь очередной попытки по расписанию.

    Дорожки при уходе не трогаются вовсе (E12): микрофон остаётся захваченным — это и держит
    разговор в фоне, — подписки остаются, камеру на телефоне гасит и поднимает сам SDK. Если
    страницу замораживали (`ReturnInfo.frozen`), сигнальный сокет SDK, скорее всего, уже мёртв, и
    вместо ожидания таймаута пинга сразу просим бесшовный resume (`reconnect-plan.ts`, `woke`).
    Звук собеседников после фона и обычного звонка спит — будим его тут же.
  */
  private wentAway = () => {
    this.recovery.hold(true);
  };
  private cameBack = (info: ReturnInfo) => {
    if (this.disposed) return;
    this.recovery.hold(false);
    // На iPhone Wi-Fi включают в «Пункте управления» или «Настройках»: возврат на страницу — повод
    // снова поискать путь лучше, если нынешний плохой (`path-retry.ts`).
    this.pathRetry.wake('visible', Date.now());
    this.nudge(info.frozen ? 'woke' : 'visible');
    if (info.frozen)
      console.info('[cord] page returned from a freeze', {
        awayMs: Math.round(info.awayMs),
        restored: info.restored,
      });
    if (this.state.get().status === 'connected') void this.audio.wake();
    // Микрофон, который система заглушила или отобрала, пока Cord был в фоне (R147).
    void this.micSentinel.check();
    // Камера после сна или фона — тоже сразу (R189, И4).
    void this.cameraGuard.poke();
    this.wake.refresh();
    // SDK по возвращении перезапускает заглушённый телефоном микрофон; рассказ о перерыве — когда
    // новая дорожка уже живая.
    clearTimeout(this.micGapTimer);
    this.micGapTimer = setTimeout(this.tellMicGap, 1500);
  };
  /**
   * Правила фона на каждое изменение: держать ли экран (`wantsWakeLock`) и что лежит в окне PiP.
   * Зовётся часто — оба получателя сами ничего не делают, если ответ не изменился.
   */
  private syncBackground = () => {
    if (this.disposed) return;
    const status = this.state.get().status;
    const tiles = this.tracks.get();
    this.wake.want(
      wantsWakeLock({
        inCall: status === 'connected' || status === 'recovering',
        visible: typeof document === 'undefined' || !document.hidden,
        video: tiles.some((tile) => tile.track.kind === Track.Kind.Video && !tile.muted),
        captured: this.captured.get(),
        platform: this.platform,
      }),
    );
    this.pip.update(
      choosePipSource(tiles, { watching: this.watchedParticipant, speaking: this.speaking.get() }),
    );
  };
  /** Следить за событиями ОС у дорожки микрофона: `mute` — телефон забрал звук (W4). */
  private watchMic(track: MediaStreamTrack | null) {
    if (track === this.watchedMic) return;
    this.watchedMic?.removeEventListener('mute', this.micMuted);
    this.watchedMic?.removeEventListener('unmute', this.micUnmuted);
    this.watchedMic = track;
    if (!track) return;
    track.addEventListener('mute', this.micMuted);
    track.addEventListener('unmute', this.micUnmuted);
    if (track.readyState === 'live' && !track.muted) this.micGaps.unmuted(Date.now());
  }
  private micMuted = () => this.micGaps.muted(Date.now(), this.wanted.microphone);
  private micUnmuted = () => this.micGaps.unmuted(Date.now());
  private tellMicGap = () => {
    if (this.disposed) return;
    this.collectTracks();
    const gap = this.micGaps.take(Date.now());
    if (gap) {
      console.info('[cord] the phone muted the microphone while away', gap);
      this.micGap.set(gap);
    }
  };
  /**
   * Нажатие «Включить звук»: разбудить свой контекст и элементы SDK. Звать из обработчика нажатия —
   * Safari будит звук только жестом.
   */
  async unlockAudio() {
    // Отказ автозапуска музыки с устройства снимается здесь же и синхронно: Safari разрешает звук
    // элементу, только если `play()` позвали внутри жеста. Без отказа `retry()` ничего не делает.
    this.music.retry();
    await Promise.all([this.audio.wake(), this.room.startAudio().catch(() => {})]);
    return this.audio.running;
  }
  /**
   * Телефон: захватить микрофон сразу, но выключенным (W5, решение архитектора 16).
   *
   * Вошедший с выключенным микрофоном раньше не захватывал его вовсе — и его вкладку в фоне не
   * держало ничто: ни foreground service Chrome, ни аудиосессия Safari (`docs/mobile.md` §3). Теперь
   * дорожка публикуется сразу заглушённой: в комнату не уходит ни звука, а «включить микрофон» —
   * это `unmute` той же дорожки, без нового запроса доступа. Так ведут себя нативные звонилки; цена —
   * индикатор микрофона ОС горит и при выключенном звуке.
   *
   * На ПК ничего не делает. Отказ в доступе — не ошибка встречи: разговор идёт как раньше, только
   * в фоне его не держит ничто.
   */
  async holdMicrophone(deviceId?: string) {
    if (!this.platform.mobile || this.disposed || this.deviceBusy.has('microphone')) return;
    if (this.room.localParticipant.getTrackPublication(Track.Source.Microphone)?.track) return;
    this.deviceBusy.add('microphone');
    try {
      // Заглушить до публикации: в запросе на публикацию уходит `muted`, и сервер ни мгновения не
      // считает микрофон включённым.
      await this.publishMicrophone(deviceId, true);
    } catch (error) {
      console.warn('[cord] microphone was not held for the background', error);
    } finally {
      this.deviceFree('microphone');
      this.refreshTracks();
    }
  }
  /**
   * Микрофон, включённый на предвходе (R160): первое включение во встрече берёт его, а не захватывает
   * второй раз — без второго окна разрешения и без щелчка гарнитуры Bluetooth, которая переключает
   * режим на каждом новом захвате. Ждёт {@link HANDED_MICROPHONE_MS}: дольше (ведущий ещё не впустил)
   * держать занятый микрофон незачем, включение тогда захватит его обычным путём.
   */
  adoptMicrophone(track: MediaStreamTrack) {
    this.dropHandedMicrophone();
    if (this.disposed) {
      track.stop();
      return;
    }
    this.handedMicrophone = track;
    this.handedTimer = setTimeout(() => this.dropHandedMicrophone(), HANDED_MICROPHONE_MS);
  }
  private dropHandedMicrophone() {
    clearTimeout(this.handedTimer);
    this.handedMicrophone?.stop();
    this.handedMicrophone = undefined;
  }
  /** Микрофон с предвхода, если он ещё жив и того устройства, о котором просят. */
  private takeHandedMicrophone(deviceId: string | undefined) {
    const track = this.handedMicrophone;
    clearTimeout(this.handedTimer);
    this.handedMicrophone = undefined;
    if (!track) return undefined;
    const settings = track.getSettings?.() ?? {};
    if (track.readyState === 'live' && (!deviceId || !settings.deviceId || settings.deviceId === deviceId))
      return track;
    track.stop();
    return undefined;
  }
  /**
   * Захватить микрофон и опубликовать — один раз на встречу (R160): дальше «выключить» и «включить»
   * — это `mute`/`unmute` той же дорожки, без нового `getUserMedia` (а значит, и без нового окна
   * разрешения там, где браузер спрашивает на каждый захват).
   *
   * Шумодав и усиление ставятся **до** публикации: раньше LiveKit публиковал сырой захват, и
   * обработчик подменял его уже в эфире — первые сотни миллисекунд комната слышала микрофон без
   * шумодава, а потом обрыв на подмене. Не собрался обработчик (WASM не загрузился) — микрофон всё
   * равно включается, без него, а строка внизу говорит почему.
   */
  private async publishMicrophone(deviceId: string | undefined, muted: boolean) {
    const audio = this.preferences.get().audio;
    const device = deviceId || this.preferences.get().devices.microphone;
    const handed = this.takeHandedMicrophone(device);
    // Дорожка с предвхода — не «чужая»: LiveKit может перезахватить её сам (кончилась, сменили
    // устройство) — с этими ограничениями. Устройство в них — то, что захвачено на самом деле: без
    // него перезахват LiveKit шёл бы в `{ audio: true }` (микрофон по умолчанию, без обработки).
    const capturedOn = handed?.getSettings?.().deviceId || device;
    const track = handed
      ? new LocalAudioTrack(
          handed,
          {
            ...audioCapture(audio),
            deviceId: capturedOn || { ideal: 'default' },
          } as MediaTrackConstraints,
          false,
          this.audioContext ?? undefined,
        )
      : await createLocalAudioTrack(audioCapture(audio, device));
    if (this.disposed) {
      track.stop();
      return;
    }
    let failed: unknown;
    try {
      // Обработку звука могли поменять на предвходе уже после захвата.
      if (handed) await track.applyConstraints(audioProcessing(audio));
      // Обработчику нужен контекст звука, а LiveKit даёт его дорожке только при публикации. С 2.26 это обещание
      // (контекст ставится под замком дорожки): ждём — иначе шумодав собирался бы раньше контекста, а отказ уходил
      // бы мимо `try` необработанным.
      if (this.audioContext) await track.setAudioContext(this.audioContext);
      if (needsAudioProcessor(audio)) await track.setProcessor(new CordAudioProcessor(audio));
    } catch (error) {
      failed = error;
    }
    if (muted) await track.mute();
    // Ушли, пока собирался обработчик: публиковать некуда, а захват горел бы ещё 15 с, пока LiveKit
    // не сдастся (ревью 01.11.2026).
    if (this.disposed) {
      track.stop();
      return;
    }
    // Пока собирался обработчик, микрофон уже опубликовали (переподключение, R151): второй
    // публикации не бывать — выключение глушило бы одну, а вторая звучала бы при кнопке «выключен».
    const already = this.room.localParticipant.getTrackPublication(Track.Source.Microphone)?.track;
    if (already instanceof LocalAudioTrack) {
      track.stop();
      if (!muted && already.isMuted) await already.unmute();
      return;
    }
    try {
      await this.room.localParticipant.publishTrack(track, {
        ...microphoneOptions(),
        source: Track.Source.Microphone,
      });
    } catch (error) {
      track.stop();
      throw error;
    }
    if (this.disposed) track.stop();
    // Микрофон уже звучит, только без обработки: сказать об этом, но включение не проваливать.
    else if (failed) this.report(failed, 'microphone');
  }
  /**
   * Путь жив — свидетель для опоздавшего сигнала (R151, `signalLost`) и для смены сетей (`watchNetworks`):
   *
   * - байты RTP росли за последние пять секунд ({@link RTP_ALIVE_MS}) — жив, пока ICE не `failed` (в него
   *   `readIce` сводит и `closed`). ICE `disconnected` тут не возражение (R119): в узком канале Chrome роняет
   *   его на 2–3 с от одних задержек проверок связности и сам возвращает, а пакеты всё это время приходят;
   * - иначе STUN-счётчик выбранной пары рос за последние десять секунд ({@link KEEPALIVE_ALIVE_MS}) — жив, пока
   *   ICE не `disconnected` и не `failed`: без медиа оборванному ICE возразить нечем;
   * - иначе — не жив.
   *
   * ЧТО ИЗМЕНИЛОСЬ (05.12.2026). Раньше свидетелем были только байты RTP при ICE `connected`. Но в тихой
   * встрече RTP не идёт вовсе (`silence-watch.ts`), а Firefox состояние ICE не отдаёт (`unknown`) — и там, и
   * там живой путь считался мёртвым: опоздавший сигнал сразу становился «потерей». Теперь жизнь — ещё и
   * STUN выбранной пары, а ICE мешает, только когда прямо говорит об обрыве. Браузер, который не отдаёт и
   * STUN-счётчики, в тихой встрече остаётся без свидетеля — там всё как раньше.
   *
   * И свидетель не зависит от подписок: STUN читается не только из отчётов принятых дорожек, но и у каждого
   * подключённого соединения с узлом (`transportStats`) — рост у любого из них и есть жизнь. Иначе у
   * человека, который один во встрече, свидетеля не было вовсе.
   */
  private pathAlive() {
    const ice = this.playout.link.ice;
    if (ice === 'failed') return false;
    const now = Date.now();
    if (now - this.lastFlowAt < RTP_ALIVE_MS) return true;
    return ice !== 'disconnected' && now - this.lastKeepaliveAt < KEEPALIVE_ALIVE_MS;
  }
  /**
   * Переподключается только сигнал (R151). На Wi-Fi под тяжёлым кинозалом сокет сигнала опаздывает, а
   * медиа идёт как шло — и раньше это сразу становилось «потерей»: плитка «Восстанавливаем связь» у всех,
   * пауза видео, ICE restart. Пока путь жив (`pathAlive`), это не потеря: встреча продолжается, статус
   * остаётся `connected`, ядру ничего не говорим — встреча «держится» (`signalHeld`).
   *
   * ЧТО ИЗМЕНИЛОСЬ (05.12.2026). Раньше удержание было одним таймером на 8 с (`SIGNAL_GRACE_MS`, его больше
   * нет): не вернулся сигнал — потеря, окно на 20 с и конец встречи, хотя звук и видео шли. Так выглядит
   * зависшее ядро или шлюз узла: сигнал не открыть минутами, а медиа до узла ходит. И наоборот, путь, умерший
   * через секунду после начала, ждал все 8 с: таймер его не перепроверял. Теперь удержание решает каждый опрос
   * статистики (`signalHoldEnded`):
   *
   * - путь жив — встреча продолжается, сколько бы ни не было сигнала, но не дольше {@link SIGNAL_HOLD_MAX_MS}:
   *   встреча, где три минуты нельзя ни включить микрофон, ни увидеть вошедшего, хуже честного восстановления;
   * - путь перестал быть живым — потеря на этом же опросе (`lost`), а не в конце таймера;
   * - SDK пошёл на полное переподключение (`Reconnecting`) или сдался (`Disconnected`) — потеря сразу, как и было;
   * - сигнал вернулся — удержание кончается молча.
   *
   * Срок и опрос разведены (ревью того же дня). Срок {@link SIGNAL_HOLD_MAX_MS} — свой таймер, заведённый
   * с удержанием и снятый с ним (`endSignalHold`): он не зависит от того, идут ли опросы. А опрос, который
   * не ответил за {@link STATS_TICK_TIMEOUT_MS}, считается пустым и следующих не останавливает — раньше один
   * зависший `getStats` останавливал их навсегда, политика тем временем отвечала SDK «пробуй дальше», и
   * встреча «держалась» без конца. Зависла статистика при удержании — свидетель стареет, и потеря приходит
   * через окно живого пути и шаг опроса.
   *
   * Удержание — не восстановление, и окно в 20 с при нём не идёт. А начинает окно уже первый вопрос SDK
   * «когда пробовать снова» (`retryDelay`), и приходит он раньше события — поэтому здесь окно возвращается в
   * исходное: кончится удержание потерей — `lost` начнёт его целиком. Свой толчок (`nudge`) отдельного пути не
   * получил: SDK отвечает на него тем же событием, и решает тот же свидетель — в тихой встрече путь жив по
   * STUN, а если толкали как раз из-за молчания пути, то потеря и есть правда.
   *
   * Повторное событие того же эпизода срок не начинает заново. Встреча, которая уже восстанавливается,
   * удержания не начинает: его ведёт опрос статистики, а он идёт только при статусе `connected`.
   */
  private signalLost = () => {
    if (this.disposed || this.signalHeldSince !== null) return;
    if (this.state.get().status !== 'connected' || !this.pathAlive()) {
      this.lost();
      return;
    }
    console.info('[cord] signal is reconnecting, the media path is alive - the meeting goes on');
    this.signalHeldSince = Date.now();
    this.signalRetries = 0;
    clearTimeout(this.signalHoldTimer);
    this.signalHoldTimer = setTimeout(() => this.signalHoldEnded(true), SIGNAL_HOLD_MAX_MS);
    clearTimeout(this.holdNoticeTimer);
    this.holdNoticeTimer = setTimeout(() => this.showHoldNotice(), HOLD_NOTICE_AFTER_MS);
    this.recovery.recovered();
    this.patch({ signalHeld: true });
  };
  /**
   * Проверка удержания без сигнала (`signalLost`): `true` — оно кончилось потерей, и опросу статистики
   * дальше делать нечего. Комната снова подключена, а события ещё не было — удержание снимается молча.
   * Зовут её опрос статистики — с чтением, без чтения (не дождались) и пока прошлое чтение ещё идёт — и
   * таймер срока (`expired`): тот кончает удержание, каким бы живым ни был путь.
   */
  private signalHoldEnded(expired = false) {
    if (this.disposed || this.signalHeldSince === null) return false;
    if (this.room.state === ConnectionState.Connected) {
      this.endSignalHold();
      this.patch({ signalHeld: false, holdNotice: false });
      return false;
    }
    const heldMs = Date.now() - this.signalHeldSince;
    const alive = this.pathAlive();
    if (alive && !expired && heldMs < SIGNAL_HOLD_MAX_MS) return false;
    console.info('[cord] signal did not come back - recovering', { heldMs, pathAlive: alive });
    this.lost();
    return true;
  }
  /** Удержание кончилось — чем бы ни кончилось: срок больше не идёт, и его таймер снят. */
  private endSignalHold() {
    this.signalHeldSince = null;
    clearTimeout(this.signalHoldTimer);
    this.signalHoldTimer = undefined;
    clearTimeout(this.holdNoticeTimer);
    this.holdNoticeTimer = undefined;
  }
  /**
   * Строка удержания (`holdNotice`) — по сроку или по переключению во время удержания: команда уйдёт к узлу
   * только с вернувшимся сигналом, и человек должен это видеть. Вне удержания — ничего. Только отрисовка.
   */
  private showHoldNotice() {
    if (this.disposed || this.signalHeldSince === null || this.state.get().holdNotice) return;
    this.patch({ holdNotice: true });
  }
  /**
   * Через сколько SDK пробовать снова (`reconnectPolicy`); `null` велит ему сдаться — он закрывает соединение
   * сам. Обычно это решает окно восстановления: оно начинается с первого вопроса и по истечении отвечает
   * `null`. Пока встреча держится на живом пути без сигнала (`signalLost`), окно не идёт, а сдаться значило бы
   * закрыть живой путь через 20 с: SDK пробует вернуть сигнал с нарастающей паузой и разбросом
   * ({@link SIGNAL_RETRY_MS}), пока удержание не кончится — тогда снова решает окно.
   *
   * Ступень лестницы — свой счёт вопросов от начала удержания, а не `retryCount` SDK: тот считает неудачные
   * попытки всего эпизода, и первый вопрос внутри удержания приходит уже с единицей (нулевой задан до события
   * `SignalReconnecting`, и на него отвечает окно).
   */
  private retryDelay(retry: number) {
    if (this.signalHeldSince === null) return this.recovery.delay(retry);
    const base = SIGNAL_RETRY_MS[this.signalRetries++] ?? SIGNAL_RETRY_CAP_MS;
    return Math.round(base * (1 - SIGNAL_RETRY_JITTER + this.random() * 2 * SIGNAL_RETRY_JITTER));
  }
  private lost = () => {
    if (this.disposed) return;
    this.rxQuality.noteReconnect();
    this.endSignalHold();
    this.liveHealth.clear();
    this.videoSilence.clear();
    // Застывшее у всех объясняет плашка восстановления, а не «слабая связь» на каждой плитке.
    this.pauses.suspend();
    // Связь пересобирается: дорожки будут новые, о паузе SFU скажет заново — счёт пауз на этом закрыт.
    this.pauseMeter.endAll(Date.now());
    // Счётчики приёма новой сессии начнутся с нуля: разности со старыми — не сводка.
    this.rxQuality.reset();
    const fresh = this.deadlineTimer === undefined;
    const epoch = this.recovery.begin();
    this.patch({
      status: 'recovering',
      remaining: Math.ceil(this.recovery.remaining() / 1000),
      signalHeld: false,
      holdNotice: false,
    });
    if (!fresh) return;
    this.connectionCycle++;
    this.reportConnection('media.lost', () => this.recovery.current(epoch));
    clearInterval(this.deadlineTimer);
    this.deadlineTimer = setInterval(() => {
      if (!this.recovery.current(epoch)) return;
      // Придержанное окно не заканчивается: см. `screenAwake`.
      if (this.recovery.holding) return;
      const remaining = this.recovery.remaining();
      this.patch({ remaining: Math.ceil(remaining / 1000) });
      if (remaining <= 0) {
        this.dispose();
        this.onEnd(
          t(($) => $.media.end.notRecovered, { count: this.recovery.durationMs / 1000 }),
          'lost',
        );
      }
    }, 100);
  };
  private connected = () => {
    if (this.disposed) return;
    this.endSignalHold();
    // Вскоре после своего перезапуска ICE сторож это переподключение отбросит (`path-retry.ts`). Более позднее
    // лишь приближает очередную попытку, а серию заново не начинает никогда: это делают только внешние
    // пробуждения — смена сети и возвращение к экрану.
    this.pathRetry.wake('reconnect', Date.now());
    if (this.recovery.active && this.recovery.remaining() <= 0) {
      this.dispose();
      this.onEnd(
        t(($) => $.media.end.recoveryExpired),
        'lost',
      );
      return;
    }
    this.syncSubscriptions();
    // Связь вернулась, а музыка с устройства: что бы SDK ни переподключил, бот молчит.
    if (this.mutedBot !== null) this.silenceBot(this.mutedBot);
    if (this.playerLocal) for (const id of this.musicBots) this.silenceBot(id);
    this.recovery.recovered();
    clearInterval(this.deadlineTimer);
    this.deadlineTimer = undefined;
    clearTimeout(this.reconnectTimer);
    this.fullRetry = 0;
    this.everConnected = true;
    // Молчание меряется от этого соединения (эпизод толчка снимает только увиденная жизнь пути).
    this.lastFlowAt = Date.now();
    // Соединение новое — и счётчики STUN его пар начинаются заново: прежние значения к нему не относятся. После
    // resume соединения те же, и первый опрос сочтёт их счётчики ростом — это безопасно: `Reconnected` приходит
    // только с поднятым ICE, а `lastFlowAt` и так отмечен строкой выше — путь здесь считается живым в любом случае.
    this.lastKeepalives = 0;
    this.lastTransportKeepalives.clear();
    // Путь построен заново, уже в новой сети: запомненная смена сетей к нему не относится.
    this.networkChangedAt = null;
    // И отпечаток сетей берётся заново (05.12.2026): прежний — из сети до обрыва, и через 2–14 с он
    // «подтверждал» смену уже на новом пути — второй resume сразу после восстановления. Кандидат, ждавший
    // подтверждения, отброшен тоже; исходным станет ближайший замер.
    this.localNetworks.reset();
    this.silence.reset(Date.now());
    this.stallHeld = false;
    const cycle = ++this.connectionCycle;
    this.reportConnection(
      'media.restored',
      () => cycle === this.connectionCycle && this.room.state === 'connected',
    );
    void this.restoreTracks(cycle);
    // Звук собеседников: свой контекст переживает переподключение, но мог уснуть, пока его не было.
    if (typeof document === 'undefined' || !document.hidden) void this.audio.wake();
    this.patch({
      status: 'connected',
      remaining: this.recovery.durationMs / 1000,
      error: null,
      blocked: null,
      signalHeld: false,
      holdNotice: false,
    });
    this.restorePauses();
    this.startUpstreamMonitor();
    this.refreshTracks();
  };
  /**
   * Паузы видео после возврата связи — по тому, что знает SDK: после resume дорожки те же, и пауза,
   * которую SFU не снимал, остаётся; после полного переподключения дорожки новые, и о паузе SFU
   * скажет заново. События, пришедшие во время переподключения, SDK отдаёт уже после `Reconnected`.
   */
  private restorePauses() {
    const paused = new Set<string>();
    for (const participant of this.room.remoteParticipants.values())
      for (const publication of participant.trackPublications.values())
        if (
          publication.kind === Track.Kind.Video &&
          publication.track?.streamState === Track.StreamState.Paused
        )
          paused.add(publication.trackSid);
    this.pauses.restore(paused);
  }
  private refreshTracks = () => {
    if (this.disposed || this.refreshQueued) return;
    this.refreshQueued = true;
    // LiveKit emits TrackUnsubscribed before clearing the publication's track.
    // Read after that synchronous mutation, and coalesce related SDK events.
    queueMicrotask(() => {
      this.refreshQueued = false;
      this.collectTracks();
    });
  };
  /** `option: 'ice-failed'` — потеря особая: сеть не пропускает звонок, ядро считает такой вход (R149). */
  private reportConnection(
    type: 'media.lost' | 'media.restored' | 'media.stall',
    current: () => boolean,
    option?: 'ice-failed',
  ) {
    this.mediaReport = this.mediaReport
      .then(async () => {
        if (this.disposed || !current()) return;
        const snapshot = await this.api.snapshot();
        const member = snapshot.participants.find((p) => p.id === this.api.admission.participantId);
        if (member && !this.disposed && current())
          await this.api.command({
            type,
            commandId: crypto.randomUUID(),
            generation: member.generation,
            ...(option ? { option } : {}),
          });
      })
      .catch(() => {});
  }
  private collectTracks() {
    if (this.disposed) return;
    const tiles: MediaTile[] = [];
    const before = this.tracks.get();
    const collect = (participant: Participant) => {
      for (const publication of participant.trackPublications.values()) {
        // Музыка с устройства: плитки звука бота нет — `AudioLayer` не подключит его дорожку и не вернёт
        // ей громкость (`AudioTrack` ставит её при подключении и на каждое изменение ползунка).
        if (this.silenced(participant.identity) && publication.kind === Track.Kind.Audio) continue;
        const held = this.heldCameras.get(publication.trackSid);
        if (held && publication.track && publication.track !== held.track) {
          clearTimeout(held.timer);
          this.heldCameras.delete(publication.trackSid);
        }
        if (publication.track)
          tiles.push({
            id: publication.trackSid,
            participantId: participant.identity,
            // В зашифрованной встрече слово медиасервера — слово сервера: имя даёт страница, из карточки (Р-199).
            name:
              (!this.sealed() && participant.name) ||
              this.names.get(participant.identity) ||
              t(($) => $.media.participant),
            source: publication.source,
            track: publication.track,
            local: participant.isLocal,
            muted: publication.isMuted,
          });
        else if (held) {
          // Переподписка: дорожки пока нет, а плитка держит снимок последнего кадра и ту же `<video>`.
          const previous = before.find((tile) => tile.id === publication.trackSid);
          if (previous) tiles.push({ ...previous, muted: publication.isMuted });
        }
      }
    };
    collect(this.room.localParticipant);
    for (const publication of this.room.localParticipant.trackPublications.values()) {
      if (publication.track && [Track.Source.Camera, Track.Source.Microphone].includes(publication.source))
        this.deviceTracks.set(publication.source, publication.track);
      if (publication.source === Track.Source.Camera && publication.track instanceof LocalVideoTrack)
        this.shieldCamera(publication.track);
    }
    for (const [source, track] of this.deviceTracks)
      if (!liveCapture(track)) this.deviceTracks.delete(source);
    this.room.remoteParticipants.forEach(collect);
    this.tracks.set(tiles);
    // Отписка, снятие дорожки, уход участника — конец паузы этой дорожки: надпись не переживает видео.
    const remoteVideo = new Set(
      tiles.filter((tile) => !tile.local && tile.track.kind === Track.Kind.Video).map((tile) => tile.id),
    );
    this.pauses.retain(remoteVideo);
    this.pauseMeter.retain(remoteVideo, Date.now());
    const local = this.room.localParticipant;
    const published = local.getTrackPublication(Track.Source.Microphone)?.track;
    const mic = !published
      ? null
      : published instanceof LocalAudioTrack
        ? captureTrack(published)
        : published.mediaStreamTrack;
    this.watchMic(mic);
    this.captured.set(mic?.readyState === 'live');
    this.patch({
      microphone: local.isMicrophoneEnabled,
      // Пока сторож лечит камеру, кнопка остаётся «включена» (И6): человек её не выключал.
      camera: local.isCameraEnabled || (this.wanted.camera && this.cameraNote.get().healing),
      screen: local.isScreenShareEnabled,
    });
  }
  private async restoreTracks(cycle: number) {
    try {
      for (const [source, wanted] of [
        [Track.Source.Camera, this.wanted.camera],
        [Track.Source.Microphone, this.wanted.microphone],
      ] as const) {
        if (this.disposed || cycle !== this.connectionCycle) return;
        if (!wanted || this.room.localParticipant.getTrackPublication(source)?.track) continue;
        const kind = source === Track.Source.Camera ? 'camera' : 'microphone';
        // Нажатие уже переключает это устройство — оно и опубликует; второй захват не нужен.
        if (this.deviceBusy.has(kind)) continue;
        // Пока публикуем, кнопка занята и показывает «включён» (ревью 01.11.2026): статус уже
        // `connected`, и нажатие в это окно публиковало второй микрофон рядом с этим.
        this.deviceBusy.add(kind);
        const heading = kind === 'camera' ? this.cameraHeading : this.micHeading;
        heading.set(true);
        try {
          const track = this.deviceTracks.get(source);
          if (source === Track.Source.Camera) await this.ensureCameraCodec();
          if (track && liveCapture(track)) {
            await this.room.localParticipant.publishTrack(track, {
              ...(source === Track.Source.Camera ? this.cameraOptionsNow() : microphoneOptions()),
              source,
            });
            if (source === Track.Source.Camera) this.applyCameraHint();
          } else if (source === Track.Source.Camera) {
            await this.room.localParticipant.setCameraEnabled(
              true,
              this.cameraCaptureNow(),
              this.cameraOptionsNow(),
            );
            this.forgetZoom();
            // Новый захват после обрыва — без подсказки, частоты и фона он шёл бы сырым (R186).
            this.applyCameraHint();
          } else {
            // Захват кончился — дорожку с её обработчиком (граф RNNoise на общем контексте) не
            // бросать, а остановить: иначе ворклет крутился бы до конца встречи.
            track?.stop();
            await this.publishMicrophone(undefined, false);
          }
        } finally {
          heading.set(undefined);
          this.deviceFree(kind);
        }
      }
      // Выключенный, но захваченный микрофон (W5 или выключенный кнопкой) после полного
      // переподключения публикуется снова — заглушённым. Иначе захват жил бы вне комнаты, а
      // «включить» захватило бы микрофон второй раз и первый остался бы гореть до конца встречи.
      const heldMic = this.deviceTracks.get(Track.Source.Microphone);
      if (
        !this.wanted.microphone &&
        heldMic instanceof LocalAudioTrack &&
        liveCapture(heldMic) &&
        !this.room.localParticipant.getTrackPublication(Track.Source.Microphone)?.track
      ) {
        if (this.disposed || cycle !== this.connectionCycle) return;
        if (!heldMic.isMuted) await heldMic.mute();
        await this.room.localParticipant.publishTrack(heldMic, {
          ...microphoneOptions(),
          source: Track.Source.Microphone,
        });
      }
      for (const track of this.screenTracks) {
        if (this.disposed || cycle !== this.connectionCycle) return;
        if (
          track.mediaStreamTrack.readyState !== 'live' ||
          this.room.localParticipant.getTrackPublication(track.source)?.track
        )
          continue;
        await this.room.localParticipant.publishTrack(track, {
          ...this.screenOptionsNow(),
          source: track.source,
          ...(track.kind === Track.Kind.Audio
            ? { audioPreset: { maxBitrate: 128000 }, forceStereo: true, dtx: false }
            : {}),
        });
      }
      this.refreshTracks();
    } catch (error) {
      if (!this.disposed) this.report(error);
    }
  }
  /**
   * «Нажми и говори» (E01-B3): привести микрофон к нужному состоянию.
   *
   * ЗАЧЕМ НЕ `toggle`. Нажатие и отпускание приходят быстрее, чем публикуется дорожка, а `toggle`
   * во время работы молча отказывает — короткое нажатие оставило бы микрофон включённым. Здесь
   * побеждает последнее желание: пока идёт одно переключение, следующее ждёт и сверяется заново.
   * Без сигналов: щелчок на каждое нажатие клавиши рации мешал бы, а удержание человек и так чувствует.
   */
  /**
   * Выключить или включить «звук встречи» (R156) — как у Discord: выключая, выключаем и микрофон,
   * запомнив, был ли он включён; включая — возвращаем его каким был. Сигнал звучит до того, как
   * сигналы замолчат, и после того, как заговорят.
   */
  async setDeafened(value: boolean) {
    if (this.disposed || value === this.deafened.get()) return;
    // Намерение, а не мгновенное состояние: идущее переключение микрофона (захват, окно разрешения)
    // ещё не дошло до `state`, и без этого звук встречи выключался при микрофоне, который через миг
    // включался (ревью 01.11.2026). `setMicrophone` сам дождётся переключения и сведёт к цели.
    const intended = this.micHeading.get() ?? this.state.get().microphone;
    if (value) {
      this.micBeforeDeafen = intended;
      signal('mic-off');
      this.deafen(true);
      await this.setMicrophone(false);
    } else {
      this.deafen(false);
      signal('mic-on');
      const restore = this.micBeforeDeafen;
      this.micBeforeDeafen = false;
      if (restore) await this.setMicrophone(true);
    }
  }
  /** Звук встречи выключен — и включать ли с ним микрофон; `null` — включён. */
  deafness(): DeafenedState | null {
    return this.deafened.get() ? { micAfter: this.micBeforeDeafen } : null;
  }
  /** Та же встреча новым сеансом (Р-194): звук как был выключен, так и есть. До соединения и без сигналов. */
  keepDeafened({ micAfter }: DeafenedState) {
    this.micBeforeDeafen = micAfter;
    this.deafen(true);
  }
  /** Звук встречи — только в этой сессии (R161): хранилище и сигналы приложения, без настроек. */
  private deafen(value: boolean) {
    this.deafened.set(value);
    setMeetingDeafened(value);
  }
  setMicrophone(on: boolean): Promise<void> {
    // «Нажми и говори» при выключенном звуке встречи молчит, как у Discord: включает звук только
    // явное нажатие на микрофон (`toggle`).
    if (on && this.deafened.get()) return Promise.resolve();
    this.showHoldNotice();
    this.micTarget = on;
    this.micSetting ??= this.reconcileMicrophone().finally(() => {
      this.micSetting = undefined;
    });
    return this.micSetting;
  }
  private async reconcileMicrophone() {
    // Переключение руками (кнопка в пульте) ещё идёт — подождать его, но не бесконечно.
    for (let waited = 0; !this.disposed && waited < 100;) {
      // Сначала дождаться идущего переключения, потом сравнивать: пока оно идёт, `state` прежний, и
      // «уже как надо» по нему — ошибка (звук встречи выключили, пока микрофон включался).
      if (this.deviceBusy.has('microphone')) {
        waited++;
        await new Promise((resolve) => setTimeout(resolve, 50));
        continue;
      }
      if (this.micTarget === this.state.get().microphone) return;
      const before = this.state.get().microphone;
      await this.toggle('microphone', undefined, false);
      // Не переключился (нет доступа, нет устройства) — ошибку уже показали, не долбим.
      if (this.state.get().microphone === before) return;
    }
  }
  /**
   * Включает или выключает устройство.
   *
   * `announce` — звучать ли сигналом. По умолчанию да: нажатие на микрофон слышно своим ухом
   * раньше, чем глаз найдёт значок, и это единственное подтверждение, которое успевает прийти
   * до первого произнесённого слова. Первичная выдача устройств при входе просит тишины: там
   * человек ничего не переключал, а уже слышал, что вошёл.
   */
  async toggle(kind: 'microphone' | 'camera', deviceId?: string, announce = true) {
    if (this.disposed) return;
    this.showHoldNotice();
    const heading = kind === 'microphone' ? this.micHeading : this.cameraHeading;
    if (this.toggling.has(kind) || this.deviceBusy.has(kind)) {
      // Нажатие посреди переключения (R163, владелец: «кнопки будто с задержкой нажимаются»): раньше
      // оно молча терялось, и кнопка не отзывалась. Теперь оно меняет, куда придём: кнопка показывает
      // это сразу, а устройство сводится к последнему нажатию, когда идущее переключение кончится.
      // То же, пока устройство занято не нажатием (R191): телефон держит микрофон при входе,
      // переподключение его публикует, камеру меняют, — `deviceFree` применит нажатие после.
      const target = !(heading.get() ?? this.state.get()[kind]);
      heading.set(target);
      this.queuedToggle[kind] = target;
      this.pressedAt[kind] ??= performance.now();
      return;
    }
    const pressedAt = this.pressedAt[kind];
    delete this.pressedAt[kind];
    this.deviceBusy.add(kind);
    this.toggling.add(kind);
    heading.set(!this.state.get()[kind]);
    let failed = false;
    try {
      const reusedCamera =
        kind === 'camera' && !!this.room.localParticipant.getTrackPublication(Track.Source.Camera)?.track;
      // Устройство передают явно только с включённого предвхода: там Р-35 уже применён.
      const brought = !!deviceId;
      deviceId ||= this.preferences.get().devices[kind] || undefined;
      if (kind === 'microphone') {
        const on = !this.state.get().microphone;
        // Включить микрофон при выключенном звуке встречи — значит включить и звук (как у Discord).
        if (on && this.deafened.get()) {
          this.micBeforeDeafen = false;
          this.deafen(false);
        }
        const held = this.room.localParticipant.getTrackPublication(Track.Source.Microphone)?.track;
        if (!on) {
          await this.room.localParticipant.setMicrophoneEnabled(false);
        } else if (held instanceof LocalAudioTrack) {
          // Дорожка уже есть (включали раньше или телефон держит её выключенной, W5): включить —
          // это `unmute` той же дорожки, без захвата заново (R160). LiveKit сам перезахватит только
          // кончившуюся дорожку или сменённое устройство.
          const timer = new PressTimer(undefined, pressedAt);
          const signal = this.room.state as string;
          const waitMs = timer.lap();
          const raw = captureTrack(held);
          await this.wakeHeldMicrophone(held);
          const wakeMs = timer.lap();
          await this.room.localParticipant.setMicrophoneEnabled(true);
          const unmuteMs = timer.lap();
          const recaptured = captureTrack(held) !== raw;
          // Обработчик уже стоит и не пересобирается (`applyAudioProcessor`); здесь — только если
          // настройки звука поменяли, пока микрофон был выключен.
          await this.applyAudioProcessor();
          const processorMs = timer.lap();
          this.notePress({
            totalMs: timer.total(),
            waitMs,
            wakeMs,
            unmuteMs,
            processorMs,
            recaptured,
            signal,
            rtt: this.room.engine?.client?.rtt ?? 0,
          });
        } else {
          const timer = new PressTimer(undefined, pressedAt);
          const signal = this.room.state as string;
          await this.publishMicrophone(deviceId, false);
          this.notePress({
            totalMs: timer.total(),
            waitMs: 0,
            wakeMs: 0,
            unmuteMs: 0,
            processorMs: 0,
            recaptured: false,
            firstCapture: true,
            signal,
            rtt: 0,
          });
        }
      } else {
        // Нажатие — слово человека: эпизод лечения закрыт, запрет после отказа в разрешении снят.
        this.cameraGuard.reset();
        // Мягко (R201): ни кодека, ни захвата — только флаг дорожки и слово SFU.
        const warm = this.warmCamera();
        const soft = warm !== null && this.softCameraToggle(warm, !this.state.get().camera);
        if (!soft) {
          // Кодек выбирается до публикации: поменять его потом — это переговоры и перерыв в
          // картинке, а ответ платформы от момента вопроса не зависит. Выключение забывает решение
          // (И2): следующее включение — естественный старт, где действует память машины.
          if (!this.state.get().camera) {
            await this.ensureCameraCodec();
          } else {
            this.cameraPlanned = undefined;
            this.codecs.stop('camera');
          }
          // Первое включение на телефоне — фронтальная камера, а не та, что запомнилась (владелец,
          // 27.10.2026): после «перевернуть» в прошлой встрече следующая начиналась с задней. Дальше
          // во встрече — какую выбрали (`cameraChosen`).
          const front = !this.cameraChosen.get() && !brought && touchFirst();
          // LiveKit дописывает к захвату `deviceId` из умолчаний комнаты и делает его точным
          // требованием (`{ exact }`): запомненная задняя перебивала `facingMode`, и встреча
          // начиналась с неё — даже после фронтальной на предвходе. У фронтальной запомненного нет.
          if (front)
            this.room.options.videoCaptureDefaults = {
              ...this.room.options.videoCaptureDefaults,
              deviceId: undefined,
            };
          await this.room.localParticipant.setCameraEnabled(
            !this.state.get().camera,
            front
              ? { facingMode: 'user', ...this.cameraCaptureNow() }
              : { deviceId, ...this.cameraCaptureNow() },
            this.cameraOptionsNow(),
          );
          this.videoChangedAt.camera = performance.now();
          if (this.room.localParticipant.isCameraEnabled) {
            // Подсказка, частота и фон — только включённой камере: после выключения это была работа
            // впустую, и главный поток после нажатия был занят ещё секунду (R163, профиль на стенде).
            this.applyCameraHint();
            this.cameraChosen.set(true);
            this.forgetZoom();
            if (front) this.rememberCamera();
          }
        }
      }
      this.wanted[kind] =
        kind === 'microphone'
          ? this.room.localParticipant.isMicrophoneEnabled
          : this.room.localParticipant.isCameraEnabled;
      if (kind === 'microphone' && !this.wanted.microphone) this.micGaps.forget();
      if (kind === 'microphone' && announce)
        signal(this.room.localParticipant.isMicrophoneEnabled ? 'mic-on' : 'mic-off');
      if (kind === 'camera' && !reusedCamera) this.cameraProfilePending = false;
      if (kind === 'camera' && this.wanted.camera && this.cameraProfilePending)
        await this.setCameraProfile(this.cameraProfile);
      this.refreshTracks();
    } catch (error) {
      failed = true;
      this.report(error, kind);
    } finally {
      this.toggling.delete(kind);
      this.deviceBusy.delete(kind);
      this.applyQueuedToggle(kind, announce, failed);
    }
  }
  /** Дорожка камеры, которую можно выключать мягко (R201): только iOS. */
  private warmCamera(): LocalVideoTrack | null {
    if (currentPlatform().os !== 'ios') return null;
    const track = this.room.localParticipant.getTrackPublication(Track.Source.Camera)?.track;
    return track instanceof LocalVideoTrack ? track : null;
  }
  /**
   * Мягко выключить или включить камеру (R201). `setTrackMuted` — то, чем LiveKit сам глушит дорожку после остановки
   * камеры: флаг, `enabled` и событие, по которому участник шлёт SFU «выключена». Включить мягко можно, только пока
   * захват жив; иначе — обычный путь с новым захватом. @returns сделано ли мягко.
   */
  private softCameraToggle(track: LocalVideoTrack, on: boolean): boolean {
    const mute = (track as unknown as { setTrackMuted?: (muted: boolean) => void }).setTrackMuted;
    if (typeof mute !== 'function') return false;
    if (on) {
      if (!track.isMuted || track.mediaStreamTrack.readyState !== 'live') return false;
      clearTimeout(this.cameraWarmTimer);
      mute.call(track, false);
      return true;
    }
    if (track.isMuted) return false;
    mute.call(track, true);
    clearTimeout(this.cameraWarmTimer);
    this.cameraWarmTimer = setTimeout(() => this.releaseWarmCamera(track), CAMERA_WARM_MS);
    return true;
  }
  /** Срок вышел: камера отдаётся системе — индикатор гаснет, следующее включение — новый захват. */
  private releaseWarmCamera(track: LocalVideoTrack) {
    if (this.disposed || !track.isMuted) return;
    if (this.room.localParticipant.getTrackPublication(Track.Source.Camera)?.track !== track) return;
    track.mediaStreamTrack.stop();
    this.cameraPlanned = undefined;
    this.codecs.stop('camera');
  }
  /** Устройство больше не занято: применить нажатие, которое его дожидалось (R191). */
  private deviceFree(kind: 'microphone' | 'camera') {
    this.deviceBusy.delete(kind);
    if (this.queuedToggle[kind] !== undefined) this.applyQueuedToggle(kind);
  }
  private applyQueuedToggle(kind: 'microphone' | 'camera', announce = true, failed = false) {
    const heading = kind === 'microphone' ? this.micHeading : this.cameraHeading;
    const queued = this.queuedToggle[kind];
    delete this.queuedToggle[kind];
    const now =
      kind === 'microphone'
        ? this.room.localParticipant.isMicrophoneEnabled
        : this.room.localParticipant.isCameraEnabled;
    // Сорвалось (нет доступа, нет устройства) — ошибку уже показали, отложенное нажатие не повторяет
    // её. Иначе — следующим шагом и по свежему `state`: `toggle` читает из него, откуда идти, а занятое
    // только что устройство могло его ещё не обновить.
    if (queued === undefined || queued === now || failed || this.disposed) {
      delete this.pressedAt[kind];
      heading.set(undefined);
      return;
    }
    queueMicrotask(() => {
      if (this.disposed) {
        heading.set(undefined);
      } else if (this.toggling.has(kind) || this.deviceBusy.has(kind)) {
        // Устройство снова заняли: нажатие дождётся следующего освобождения.
        this.queuedToggle[kind] = queued;
      } else {
        this.collectTracks();
        void this.toggle(kind, undefined, announce);
      }
    });
  }
  /** Медленное нажатие — в журнал микрофона и счётчик (R191); человеку ничего. */
  private notePress(press: MicPress) {
    const detail = micSlowDetail(press);
    if (!detail) return;
    this.micLog.note('mic-slow', detail);
    noteFailure('microphone', 'mic-slow', detail);
  }
  /**
   * Удержанный микрофон телефона (W5) система могла заглушить, пока страница была в фоне (R147):
   * LiveKit при включении перезахватывает только кончившуюся дорожку, а заглушённая «живая» осталась
   * бы немой. Только это — повод для нового захвата при включении; и то сначала даём системе
   * {@link MIC_UNMUTE_GRACE_MS} снять заглушку самой — по возвращении на экран она это делает, и
   * лишний `getUserMedia` (а с ним окно разрешения) не нужен.
   */
  private async wakeHeldMicrophone(held: LocalAudioTrack) {
    const raw = captureTrack(held);
    if (raw.readyState !== 'live' || !raw.muted) return;
    await new Promise<void>((resolve) => {
      const done = () => {
        clearTimeout(timer);
        raw.removeEventListener('unmute', done);
        resolve();
      };
      const timer = setTimeout(done, MIC_UNMUTE_GRACE_MS);
      raw.addEventListener('unmute', done);
    });
    if (raw.readyState === 'live' && raw.muted && captureTrack(held) === raw)
      await held.restartTrack().catch(() => {});
  }
  /**
   * Настройки поменяли где-то ещё в приложении.
   *
   * ЗАЧЕМ. Это хранилище — то, на что подписан весь интерфейс встречи, но записывает в
   * `localStorage` кто угодно (`savePreferences`), и о чужой записи хранилище не узнавало
   * никак. Выглядело это не как «значение не обновилось», а как сломанная ручка: ползунок
   * громкости кинозала стоял на месте, потому что показывал заморожённое значение из
   * хранилища, а не то, что человек только что передвинул.
   */
  private settingsChanged = () => {
    if (this.disposed) return;
    const before = this.preferences.get().background;
    this.preferences.set(readPreferences());
    // Фон поменяли (меню камеры, настройки) — на лету, без переопубликации (R153). Выбор человека
    // снимает запрет после застываний (И5): он сам решил попробовать.
    if (JSON.stringify(before) !== JSON.stringify(this.preferences.get().background)) {
      clearTimeout(this.backgroundRetryTimer);
      this.backgroundDropped = false;
      this.cameraNote.update((note) => (note.backgroundOff ? { ...note, backgroundOff: false } : note));
      void this.applyBackground();
    }
  };
  saveSettings(patch: Partial<Preferences>) {
    const next = savePreferences(patch);
    this.preferences.set(next);
  }
  setVolume(participantId: string, volume: number) {
    if (!Number.isFinite(volume)) return;
    const value = Math.max(0, Math.min(2, volume));
    this.volumes.update((values) => ({ ...values, [participantId]: value }));
    const person = this.volumeKeys.get(participantId);
    if (this.volumeRoom && person) rememberVolume(this.volumeRoom, person, value);
  }
  /**
   * Кого в этой встрече как зовут — и насколько громко его уже просили звучать.
   *
   * Зовётся на каждый снимок комнаты: пришедшему или вернувшемуся сразу ставится громкость,
   * которую для него выбрали раньше. Номер участника меняется от входа к входу, поэтому
   * память ведётся по устойчивому ключу, а связывает одно с другим этот список.
   *
   * Уже выставленную в этой сессии громкость память не трогает: последнее слово всегда за
   * ползунком, а не за тем, что записано на диске.
   */
  rememberPeople(roomId: string, people: { id: string; key: string | null; name: string }[]) {
    this.volumeRoom = roomId;
    const restored: Record<string, number> = {};
    let renamed = false;
    for (const person of people) {
      renamed ||= this.names.get(person.id) !== person.name;
      this.names.set(person.id, person.name);
      if (!person.key) continue;
      this.volumeKeys.set(person.id, person.key);
      if (this.volumes.get()[person.id] !== undefined) continue;
      const remembered = recallVolume(roomId, person.key);
      if (remembered !== undefined) restored[person.id] = remembered;
    }
    if (Object.keys(restored).length) this.volumes.update((values) => ({ ...values, ...restored }));
    if (renamed) this.refreshTracks();
  }
  async setAudioSettings(audio: AudioPreferences) {
    this.audioChange = this.audioChange.then(async () => {
      if (this.disposed) return;
      const track = this.room.localParticipant.getTrackPublication(Track.Source.Microphone)?.track;
      try {
        if (track instanceof LocalAudioTrack) {
          await track.applyConstraints(audioProcessing(audio));
          await this.applyAudioProcessor(audio);
        }
        this.preferences.set(savePreferences({ audio }));
      } catch (error) {
        this.report(error, 'microphone');
      }
    });
    return this.audioChange;
  }
  /**
   * Обработка микрофона под настройки — только если она не такая. Раньше обработчик собирался
   * заново на каждое включение микрофона (R160): сырой микрофон в эфире, пока грузится RNNoise,
   * потом тишина, пока ворклет компилирует WASM (на замере — до 2 с), заново `addModule` в контексте
   * встречи, и сигнал «включён» ждал всего этого. Теперь тот же шумодав остаётся, громкость
   * меняется на месте, а пересборка — только при смене самого шумодава.
   */
  private async applyAudioProcessor(audio = this.preferences.get().audio) {
    const track = this.room.localParticipant.getTrackPublication(Track.Source.Microphone)?.track;
    if (!(track instanceof LocalAudioTrack)) return;
    const current = track.getProcessor();
    if (!needsAudioProcessor(audio)) {
      if (current) await track.stopProcessor();
      return;
    }
    if (current instanceof CordAudioProcessor && current.serves(audio)) {
      current.setGain(audio.gain);
      return;
    }
    await track.setProcessor(new CordAudioProcessor(audio));
  }
  async switchDevice(kind: MediaDeviceKind, id: string) {
    const activeCamera = this.room.localParticipant.getTrackPublication(Track.Source.Camera)?.track;
    const previous =
      this.preferences.get().devices[
        kind === 'audioinput' ? 'microphone' : kind === 'videoinput' ? 'camera' : 'speaker'
      ] ||
      (kind === 'videoinput' && activeCamera instanceof LocalVideoTrack
        ? captureVideoTrack(activeCamera).getSettings().deviceId
        : undefined);
    // Пока камера перезахватывается с другим устройством, сторож не вмешивается (И4).
    if (kind === 'videoinput') this.deviceBusy.add('camera');
    try {
      await this.room.switchActiveDevice(kind, id);
      if (kind === 'videoinput') {
        // Выбрали руками — включение возьмёт её, а не фронтальную (Р-35 — про запомненную).
        this.cameraChosen.set(true);
        await this.reapplyCameraLevel();
      }
      const devices = {
        ...this.preferences.get().devices,
        [kind === 'audioinput' ? 'microphone' : kind === 'videoinput' ? 'camera' : 'speaker']: id,
      };
      this.preferences.set(savePreferences({ devices }));
    } catch (error) {
      if (kind === 'videoinput' && previous)
        await this.room.switchActiveDevice(kind, previous).catch(() => {});
      this.report(error, kind === 'audioinput' ? 'microphone' : kind === 'videoinput' ? 'camera' : 'speaker');
    } finally {
      if (kind === 'videoinput') this.deviceFree('camera');
    }
  }
  private devicesChanged = () => {
    if (!this.disposed) void this.cameraGuard.poke();
  };
  /**
   * Камера под присмотром сторожа, а не LiveKit (R189, И1): `pauseUpstream` снят (`shieldCameraUpstream`),
   * а обработчик `ended` участника — отцеплен. LiveKit на `ended` один раз перезахватывает точно тем же
   * устройством (`{exact}`), а при отказе глушит публикацию: у зрителей гаснет плитка, у самого — кнопка.
   * Сторож лечит то же `ended` сам, устройством-пожеланием и с отступом, не трогая публикацию.
   * `publishTrack` цепляет обработчик заново при каждой публикации — поэтому зовётся после каждой.
   */
  private shieldCamera(track: LocalVideoTrack) {
    shieldCameraUpstream(track);
    const participant = this.room.localParticipant as unknown as {
      handleTrackEnded?: (t: LocalTrack) => void;
    };
    if (participant.handleTrackEnded) track.off(TrackEvent.Ended, participant.handleTrackEnded);
  }
  /** Событие камеры — в журнал камеры, журнал браузера и счётчик ядра (И7); человеку — ничего. */
  private noteCamera(kind: CameraKind | 'background-stalled' | 'background-dropped', detail?: string) {
    // Остановке кадров — свидетели (М2): полоса отправителя, причина тесноты, видимость страницы, источник кадров.
    // По ним и видно, встала камера или кодировщику не дали полосы.
    if (!detail && (kind === 'camera-stalled' || kind === 'camera-starved' || kind === 'camera-muted'))
      detail = this.cameraEvidence();
    this.cameraLog.note(kind, detail);
    noteFailure('camera', kind, detail);
  }
  private cameraEvidence() {
    const stats =
      this.cameraStats && performance.now() - this.cameraStats.at < 10_000 ? this.cameraStats : null;
    return cameraEvidence({
      availableBps: stats?.availableBps ?? null,
      limitation: stats?.limitation ?? 'unknown',
      visible: typeof document === 'undefined' || !document.hidden,
      capture: stats?.capture ?? 'unknown',
    });
  }
  /**
   * Вылечить камеру в той же публикации (R189, И4). `missing` — публикации нет: публикуем заново, как
   * `restoreTracks`. Иначе — перезахват `restartTrack` (у зрителя — `replaceTrack`, короткая пауза);
   * заглушённую LiveKit после своей неудачи публикацию возвращает `unmute`, который сам
   * перезахватывает по `track.constraints`, — подставляем туда устройство пожеланием, не требованием.
   * С третьей неудачи — любая камера той же стороны. Разрешения нет — сторож останавливается.
   */
  private async healCamera(request: HealRequest) {
    const participant = this.room.localParticipant;
    const track = participant.getTrackPublication(Track.Source.Camera)?.track;
    if (await cameraPermissionDenied()) throw new DOMException('camera permission denied', 'NotAllowedError');
    if (!(track instanceof LocalVideoTrack)) {
      await this.ensureCameraCodec();
      await participant.setCameraEnabled(true, this.cameraCaptureNow(), this.cameraOptionsNow());
      this.forgetZoom();
    } else {
      const settings = captureVideoTrack(track).getSettings();
      const own = this.preferences.get().devices.camera || settings.deviceId || undefined;
      const capture = this.cameraRestartNow();
      const facing = settings.facingMode as VideoCaptureOptions['facingMode'];
      const device: Pick<VideoCaptureOptions, 'deviceId' | 'facingMode'> = request.anyDevice
        ? { deviceId: undefined, facingMode: facing }
        : { deviceId: own, facingMode: undefined };
      if (track.isMuted) {
        const remembered = track.constraints as Record<string, unknown>;
        for (const key of Object.keys(remembered)) delete remembered[key];
        Object.assign(remembered, { ...capture.resolution, ...device });
        await track.unmute();
      } else {
        await track.restartTrack({ ...capture, ...device });
      }
      await this.reapplyCameraLevel();
    }
    if (this.disposed) return;
    this.videoChangedAt.camera = performance.now();
    this.applyCameraHint();
    this.refreshTracks();
  }
  /**
   * Запомнить камеру, которая снимает сейчас: её покажет выбор камеры в настройках, её возьмут смена
   * качества (`setCameraProfile`) и восстановление после обрыва (умолчания комнаты, `restoreTracks`).
   * Фронтальная и переворот просят сторону, а не устройство, — какое это устройство, известно только
   * после захвата.
   */
  private rememberCamera() {
    const track = this.room.localParticipant.getTrackPublication(Track.Source.Camera)?.track;
    const id = track instanceof LocalVideoTrack ? captureVideoTrack(track).getSettings().deviceId : undefined;
    if (!id) return;
    this.room.options.videoCaptureDefaults = { ...this.room.options.videoCaptureDefaults, deviceId: id };
    this.saveSettings({ devices: { ...this.preferences.get().devices, camera: id } });
  }
  async flipCamera() {
    if (this.deviceBusy.has('camera') || this.disposed) return;
    this.deviceBusy.add('camera');
    const track = this.room.localParticipant.getTrackPublication(Track.Source.Camera)?.track;
    const previous =
      this.preferences.get().devices.camera ||
      (track instanceof LocalVideoTrack ? captureVideoTrack(track).getSettings().deviceId : undefined);
    try {
      const devices = (await navigator.mediaDevices.enumerateDevices()).filter(
        (d) => d.kind === 'videoinput',
      );
      if (!this.state.get().camera) {
        const index = devices.findIndex((d) => d.deviceId === previous);
        const next = devices[(index + 1) % devices.length];
        if (next) await this.switchDevice('videoinput', next.deviceId);
        return;
      }
      if (!(track instanceof LocalVideoTrack)) return;
      // Сторону знает камера, не обработанная дорожка (R186).
      const currentFacing = captureVideoTrack(track).getSettings().facingMode;
      const next = devices[(devices.findIndex((d) => d.deviceId === previous) + 1) % devices.length];
      await track.restartTrack({
        ...this.cameraRestartNow(),
        deviceId: currentFacing ? undefined : next?.deviceId,
        facingMode: currentFacing ? (currentFacing === 'environment' ? 'user' : 'environment') : undefined,
      });
      await this.reapplyCameraLevel();
      this.rememberCamera();
      this.refreshTracks();
    } catch (error) {
      if (track instanceof LocalVideoTrack)
        await track.restartTrack({ ...this.cameraRestartNow(), deviceId: previous }).catch(() => {});
      this.report(error, 'camera');
    } finally {
      this.deviceFree('camera');
    }
  }
  /**
   * Зум своей камеры, если платформа его отдаёт (R36): Chrome на Android и камеры с PTZ на
   * компьютере — захват просит `zoom: true` (`cameraCapture`); Safari, Firefox и поддельная камера
   * Chromium — нет, тогда `null`, и ступеней «0.5× · 1× · 2×» нет (`zoomSteps`).
   */
  cameraZoom(): Zoom | null {
    const track = this.room.localParticipant.getTrackPublication(Track.Source.Camera)?.track;
    return track instanceof LocalVideoTrack ? readZoom(captureVideoTrack(track)) : null;
  }

  async applyCameraZoom(value: number) {
    const range = this.cameraZoom();
    if (!range) return;
    const track = this.room.localParticipant.getTrackPublication(Track.Source.Camera)?.track;
    if (!(track instanceof LocalVideoTrack)) return;
    const clamped = Math.min(range.max, Math.max(range.min, value));
    const media = captureVideoTrack(track);
    // `applyConstraints` заменяет все ограничения разом: кадр и нижняя граница частоты
    // (`enforceCameraRate`) идут вместе с зумом, иначе зум сбросил бы их. Зум — «advanced»: браузер,
    // который его не знает, молча пропускает его, а не проваливает весь вызов.
    const current = media.getConstraints?.() ?? {};
    const advanced = (current.advanced ?? []).filter((set) => !('zoom' in set));
    try {
      await media.applyConstraints({
        ...current,
        advanced: [...advanced, { zoom: clamped } as MediaTrackConstraintSet],
      });
    } catch {
      /* Камера может отказать в зуме, который сама же объявила; звонок от этого не страдает. */
    }
  }

  /**
   * Must be called directly from the click handler, before any await.
   *
   * `audio` — звук показа, который оболочка пришлёт отдельно (E01-B3: звук приложения, «система
   * кроме Cord»). Подписка — до `getDisplayMedia`: отказ оболочка шлёт сразу, как отдаст экран, и
   * подписка после захвата могла бы его пропустить.
   *
   * `source` — свой захват вместо `getDisplayMedia`: устройство захвата из окна показа (R60,
   * `deviceCapture`). Дальше — тот же путь показа: уровень, режим, превью, остановка.
   */
  share(profile: ScreenProfile, audio?: ScreenAudioSource, source?: () => Promise<MediaStream>): void {
    if (this.disposed) return;
    this.showHoldNotice();
    // Остановить можно всегда — и пока показ ещё разгоняется до кадра целевого размера (T48): на
    // пульте уже «Остановить показ», и нажатие не должно пропадать до конца разгона (R81). Отмена
    // обрывает публикацию — `screen.started` не уйдёт.
    if (this.state.get().screen || this.screenTracks.length) {
      void this.stopScreen();
      return;
    }
    if (this.screenBusy) return;
    if (!source && !this.capture.supported()) {
      this.report(
        new FriendlyError(
          t(($) => $.media.screen.unsupported),
          'unsupported',
        ),
        'screen',
      );
      return;
    }
    this.screenBusy = true;
    profile = allowedScreen(profile);
    const link = audio ? this.linkScreenAudio(audio) : undefined;
    const capture = source ? source() : this.capture.capture(profile);
    void this.publishScreen(capture, profile, link).finally(() => {
      this.screenBusy = false;
    });
  }

  /**
   * Звук показа от оболочки на время одного показа. Дорожка может прийти раньше видео (ждёт его),
   * после (публикуется сразу) или уже после конца показа — тогда она останавливается: захват в
   * оболочке гаснет по остановке дорожки.
   */
  private linkScreenAudio(source: ScreenAudioSource): ScreenAudioLink {
    // Прежний показ ещё ждал опоздавшую дорожку — дорожка нового показа ему не принадлежит.
    if (this.lingeringAudio) this.endScreenAudioWatch(this.lingeringAudio);
    const link: ScreenAudioLink = {
      unwatch: () => {},
      live: false,
      closed: false,
      abort: new AbortController(),
    };
    this.screenAudio = link;
    link.unwatch = source.watch((event) => this.onScreenAudio(link, event));
    return link;
  }
  private onScreenAudio(link: ScreenAudioLink, event: ScreenAudioEvent) {
    if (link.closed) {
      if (event.state === 'ready') {
        event.track.stop();
        this.endScreenAudioWatch(link);
      }
      return;
    }
    if (event.state === 'ready') {
      if (link.track === event.track) return;
      void this.dropScreenAudio(link);
      link.track = event.track;
      if (link.live) void this.publishScreenAudio(link);
      return;
    }
    // Своя дорожка оболочки, а не звук системы: заметки «зрители услышат разговор» здесь нет.
    if (event.state === 'failed') this.report(new FriendlyError(event.message), 'screen');
    void this.dropScreenAudio(link);
  }
  private async publishScreenAudio(link: ScreenAudioLink) {
    const track = link.track;
    if (!track || track.readyState !== 'live' || link.published) return;
    const stale = () => this.disposed || link.closed || link.track !== track;
    try {
      await waitForPublishPermissions(this.room, [Track.Source.ScreenShareAudio], link.abort.signal);
      if (stale()) return;
      const publication = await this.room.localParticipant.publishTrack(track, {
        ...this.screenOptionsNow(),
        source: Track.Source.ScreenShareAudio,
        audioPreset: { maxBitrate: 128000 },
        forceStereo: true,
        dtx: false,
      });
      const published = publication.track;
      if (!published) return;
      if (stale()) {
        await this.room.localParticipant.unpublishTrack(published, true).catch(() => published.stop());
        return;
      }
      link.published = published;
      this.screenTracks.push(published);
      this.refreshTracks();
    } catch (error) {
      if (!(error instanceof DOMException && error.name === 'AbortError')) this.report(error, 'screen');
    }
  }
  /** Дорожки оболочки больше нет (отказ, конец, замена): снять с публикации и остановить. */
  private async dropScreenAudio(link: ScreenAudioLink) {
    const { track, published } = link;
    link.track = undefined;
    link.published = undefined;
    if (!published) {
      track?.stop();
      return;
    }
    this.screenTracks = this.screenTracks.filter((item) => item !== published);
    try {
      await this.room.localParticipant.unpublishTrack(published, true);
    } catch {
      published.stop();
    }
    this.refreshTracks();
  }
  /** Показ кончился: дорожка — `stop()`; не пришла ещё — подождать её 15 с, чтобы остановить. */
  private closeScreenAudio(link = this.screenAudio) {
    if (!link || link.closed) return;
    link.closed = true;
    link.abort.abort();
    if (this.screenAudio === link) this.screenAudio = undefined;
    const track = link.track;
    link.track = undefined;
    link.published = undefined;
    if (track) {
      track.stop();
      link.unwatch();
      return;
    }
    this.lingeringAudio = link;
    link.linger = setTimeout(() => this.endScreenAudioWatch(link), 15000);
  }
  private endScreenAudioWatch(link: ScreenAudioLink) {
    clearTimeout(link.linger);
    link.unwatch();
    if (this.lingeringAudio === link) this.lingeringAudio = undefined;
  }
  private async publishScreen(capture: Promise<MediaStream>, profile: ScreenProfile, link?: ScreenAudioLink) {
    let stream: MediaStream | undefined;
    let reserved = false;
    const operation = new AbortController();
    this.screenPublishAbort = operation;
    const captureEnded = () => operation.abort();
    try {
      stream = await capture;
      if (this.disposed || operation.signal.aborted) return;
      const video = stream.getVideoTracks()[0];
      if (!video) throw new FriendlyError(t(($) => $.media.screen.noTrack));
      video.addEventListener('ended', captureEnded, { once: true });
      const settings = video.getSettings();
      // Звук всего экрана — это и звук самого Cord. Если браузер не умеет его вычесть, лучше
      // сказать об этом сразу, чем оставить зрителя гадать, почему он слышит сам себя.
      // Звук приложения и «кроме Cord» идут своей дорожкой оболочки — Cord в них нет по построению.
      if (!link && ownAudioLeaks(video, stream.getAudioTracks()[0]))
        this.report(new FriendlyError(t(($) => $.media.screen.ownAudioLeaks)), 'screen');
      this.captureSize = { width: settings.width ?? 1920, height: settings.height ?? 1080 };
      const size = fitSource(this.captureSize.width, this.captureSize.height, profile.resolution);
      await video.applyConstraints({
        width: { max: size.width },
        height: { max: size.height },
        frameRate: { max: screenFps(profile) },
      });
      // Screencast-режим Chromium (R91): кодировщик не понижает разрешение и не включает
      // quality scaler — при нехватке полосы сбрасывает кадры, а не чёткость.
      video.contentHint = screenHint;
      await this.planCodec('screen', profile, true).catch(() =>
        this.codecs.plan(
          'screen',
          { ...this.blindInput('screen'), source: policySourceOf('screen', profile) },
          true,
        ),
      );
      this.profile = profile;
      if (this.disposed || operation.signal.aborted || video.readyState !== 'live') return;
      const reservation = await this.api.screen(true);
      reserved = true;
      await waitForPublishPermissions(
        this.room,
        stream
          .getTracks()
          .map((track) =>
            track.kind === 'video' ? Track.Source.ScreenShare : Track.Source.ScreenShareAudio,
          ),
        operation.signal,
      );
      if (this.disposed || operation.signal.aborted || video.readyState !== 'live') return;
      for (const track of stream.getTracks()) {
        const publication = await this.room.localParticipant.publishTrack(track, {
          ...this.screenOptionsNow(profile),
          source: track.kind === 'video' ? Track.Source.ScreenShare : Track.Source.ScreenShareAudio,
          ...(track.kind === 'audio'
            ? { audioPreset: { maxBitrate: 128000 }, forceStereo: true, dtx: false }
            : {}),
        });
        if (publication.track) this.screenTracks.push(publication.track);
        if (track === video) this.applyScreenHint(video);
        if (this.disposed || operation.signal.aborted) {
          await this.stopScreen();
          return;
        }
      }
      video.removeEventListener('ended', captureEnded);
      video.addEventListener(
        'ended',
        () => {
          if (this.screenTracks.some((track) => track.mediaStreamTrack === video)) void this.stopScreen();
        },
        { once: true },
      );
      // Звук оболочки, пришедший раньше видео, ждал его; пришедший позже опубликуется сразу.
      if (link && !link.closed) {
        link.live = true;
        void this.publishScreenAudio(link);
      }
      this.videoChangedAt.screen = performance.now();
      this.refreshTracks();
      this.syncPreview();
      this.upstreamReadings.delete('screen');
      stream = undefined;
      // Зрителям показ открывается после кадра целевого качества (T48): сначала верхний слой
      // должен закодировать кадр того размера, который просили, или кончиться окно разгона, —
      // и только потом комната узнаёт, что показ начался. До этого у всех «Готовится показ…».
      await this.awaitScreenReady(
        this.screenTracks.find((t) => t.kind === Track.Kind.Video),
        size,
        operation.signal,
      );
      if (this.disposed || operation.signal.aborted) return;
      if (reservation.value)
        await this.api.command({
          type: 'screen.started',
          commandId: crypto.randomUUID(),
          targetId: reservation.value,
        });
    } catch (error) {
      // Запрет и закрытое окно выбора — не ошибка для человека, но аналитике это ответ на запрос показа (R239).
      if (error instanceof DOMException && ['NotAllowedError', 'AbortError'].includes(error.name))
        notePermission('screen', error.name === 'NotAllowedError' ? 'denied' : 'dismissed', error.name);
      else this.report(error, 'screen');
      await this.stopScreen();
    } finally {
      if (this.screenPublishAbort === operation) this.screenPublishAbort = undefined;
      if (stream) {
        stream.getVideoTracks()[0]?.removeEventListener('ended', captureEnded);
        stream.getTracks().forEach((t) => t.stop());
        this.closeScreenAudio(link);
        if (reserved) await this.api.screen(false).catch(() => {});
      }
    }
  }
  /**
   * Дождаться кадра целевого размера от кодировщика экрана — или конца окна разгона.
   *
   * Решение — в `screen-ready.ts`; здесь только опрос статистики той же дорожки раз в 300 мс.
   * Отмена показа или выход из встречи обрывают ожидание вместе с публикацией.
   */
  private async awaitScreenReady(
    track: LocalTrack | undefined,
    target: { width: number; height: number },
    signal: AbortSignal,
  ) {
    if (!track || typeof track.getRTCStatsReport !== 'function') return;
    const startedAt = performance.now();
    const readiness = new ScreenReadiness(target, this.settleMs, startedAt);
    for (;;) {
      if (this.disposed || signal.aborted) return;
      const sample = await track
        .getRTCStatsReport()
        .then((report) => (report ? readScreenSample(report) : null))
        .catch(() => null);
      const verdict = readiness.observe(sample, performance.now());
      if (verdict !== 'waiting') {
        console.info('[cord] показ открыт зрителям', {
          verdict,
          waitedMs: Math.round(performance.now() - startedAt),
          target,
          sample,
        });
        return;
      }
      await new Promise((resolve) => setTimeout(resolve, 300));
    }
  }
  /**
   * Вернуть показу screencast-режим после публикации (R184, Р-84).
   *
   * livekit-client 2.22 при показе VP9/AV1 одним потоком SVC ставит дорожке `contentHint = 'motion'`
   * (`LocalParticipant.publish`: «Chrome does not allow more than 5 fps with L1T3»). Для libwebrtc
   * `motion` — это `is_screencast = false` (`pc/rtp_sender.cc`): без инструментов экранного
   * содержимого (VP9 `VP9E_SET_TUNE_CONTENT`, AV1 `AOM_CONTENT_SCREEN` + палитра), с шумодавом и
   * настройками под лица — то есть «Чёткость» на AV1/VP9 теряла ровно то, ради чего выбрана.
   * Предел в 5 кадров, которого боится LiveKit, живёт только в старом пути без `scalabilityMode`
   * (`vp9/svc_config.cc`: `ConfigureSvcScreenSharing`, `kMaxScreenSharingLayerFramerateFps`); при
   * `L1T3` через `scalabilityMode` слои собирает `GetVp9SvcConfig` с полной частотой, а у застывшего
   * экрана кодировщик сам уходит на 5 кадров (`variable_framerate_screenshare`) — как Meet. Смена
   * подсказки у живой дорожки перенастраивает кодировщик (`VideoRtpSender::OnChanged`), поэтому
   * возвращаем её сразу после `publishTrack`, а не до него.
   */
  private applyScreenHint(video: MediaStreamTrack) {
    if (video.readyState === 'live' && video.contentHint !== screenHint) video.contentHint = screenHint;
  }
  async stopScreen() {
    this.showHoldNotice();
    this.screenPublishAbort?.abort();
    this.closeScreenAudio();
    this.screenGeneration++;
    // Решение кодека принадлежало этому показу; память отступов сторожа — встрече, она остаётся.
    this.codecs.stop('screen');
    this.upstreamReadings.delete('screen');
    this.previewSource.stop();
    const tracks = this.screenTracks;
    this.screenTracks = [];
    for (const track of tracks) {
      try {
        await this.room.localParticipant.unpublishTrack(track, true);
      } catch {
        track.stop();
      }
    }
    await this.api.screen(false).catch(() => {});
    this.refreshTracks();
  }
  /** Сменить режим показа (R95): тот же уровень, другой кодек и полоса — переопубликация. */
  setScreenMode(mode: ScreenMode) {
    return this.setProfile({ ...this.profile, mode });
  }
  setProfile(profile: ScreenProfile) {
    // В браузере показ — только 720p/1080p в «Чёткости» (R185), что бы ни пришло от вызывающего.
    this.profile = allowedScreen({ ...this.preferences.get().screen, ...profile });
    this.preferences.set(savePreferences({ screen: profile }));
    this.profileChange = this.profileChange.then(() => this.applyProfile(this.profile));
    return this.profileChange;
  }
  setCameraProfile(profile: ScreenProfile) {
    this.cameraProfile = profile;
    this.resetCameraLoad();
    this.cameraProfilePending = true;
    this.videoChangedAt.camera = performance.now();
    this.preferences.set(savePreferences({ camera: profile }));
    this.cameraChange = this.cameraChange.then(async () => {
      const publication = this.room.localParticipant.getTrackPublication(Track.Source.Camera);
      const track = publication?.track;
      if (this.disposed || !this.wanted.camera || !(track instanceof LocalVideoTrack)) {
        // Камера не идёт — решение кодека принято под прежний уровень: включение решит заново.
        this.cameraPlanned = undefined;
        return;
      }
      this.deviceBusy.add('camera');
      try {
        // Новый уровень — решение кодека заново: программный VP9 годится до 720p30, и 1080p60 на нём
        // было бы скрытой деградацией. Новая форма — переопубликация той же дорожки (ниже), прежняя —
        // подстройка на месте.
        const before = this.codecs.current('camera');
        this.cameraPlanned = this.planCodec('camera', profile, false).catch(
          () => this.codecs.current('camera') ?? this.codecs.plan('camera', this.blindInput('camera'), true),
        );
        const after = await this.cameraPlanned;
        if (this.disposed) return;
        const reshaped = !!before && !sameShape(before, after);
        // На месте — та же дорожка и тот же отправитель: захват меняет кадр и частоту сам
        // (`applyConstraints`), кодировщик получает новую полосу (`setParameters`). У зрителя кадр
        // меняется внутри потока — плитка не гаснет, у себя камера не выключается. Переопубликация
        // (ниже) — только если на месте нельзя.
        await this.enforceCameraRate();
        if (this.disposed) return;
        if (!reshaped && (await this.retuneCamera(track, profile))) {
          // Полное переподключение публикует дорожку заново по этим параметрам — пусть по новым.
          if (publication) publication.options = { ...publication.options, ...this.cameraOptionsNow() };
          this.cameraProfilePending = false;
          this.refreshTracks();
          return;
        }
        // Другой кодек — захват уже под новый уровень (`enforceCameraRate`), нужна только новая
        // публикация. Тот же кодек, но на месте не вышло — перезахват.
        if (!reshaped) {
          await track.restartTrack({
            ...this.cameraRestartNow(),
            deviceId: this.preferences.get().devices.camera || undefined,
          });
          if (this.disposed) return;
        }
        await this.room.localParticipant.unpublishTrack(track, false);
        if (this.disposed) return;
        await this.room.localParticipant.publishTrack(track, {
          ...this.cameraOptionsNow(),
          source: Track.Source.Camera,
        });
        this.applyCameraHint();
        this.cameraProfilePending = false;
        if (this.disposed) track.stop();
        this.refreshTracks();
      } catch (error) {
        this.report(error, 'camera');
      } finally {
        this.deviceFree('camera');
      }
    });
    return this.cameraChange;
  }
  /**
   * Ступень удержания для показа — тем же способом, что у камеры: на месте.
   *
   * Отличие от `setProfile` одно, и оно главное. `setProfile` зовут, когда человек выбрал
   * уровень или когда сменился кодек: там новая публикация честная — другой кодек иначе не
   * отдать. Ступень удержания не выбор и не кодек: в настройки она не пишется, а
   * переопубликация на каждом шаге означала, что зрители теряли показ на время подписки
   * заново — ровно тогда, когда канал и так тесный.
   */
  private async applyProfile(profile: ScreenProfile) {
    const track = this.screenTracks.find((t) => t instanceof LocalVideoTrack);
    if (!(track instanceof LocalVideoTrack)) return;
    const generation = this.screenGeneration;
    try {
      const size = fitSource(this.captureSize.width, this.captureSize.height, profile.resolution);
      await track.mediaStreamTrack.applyConstraints({
        width: { max: size.width },
        height: { max: size.height },
        frameRate: { max: screenFps(profile) },
      });
      track.mediaStreamTrack.contentHint = screenHint;
      if (this.disposed || generation !== this.screenGeneration) return;
      // Новый уровень или режим — решение заново: «Чёткость» берёт другую лестницу, а программная
      // ступень не годится выше своего потолка. Смену кодека по сторожу планировщик уже решил — тут
      // то же решение и выйдет.
      await this.planCodec('screen', profile, false).catch(() => undefined);
      if (this.disposed || generation !== this.screenGeneration) return;
      this.videoChangedAt.screen = performance.now();
      await this.room.localParticipant.unpublishTrack(track, false);
      if (this.disposed || generation !== this.screenGeneration) return;
      await this.room.localParticipant.publishTrack(track, {
        ...this.screenOptionsNow(profile),
        source: Track.Source.ScreenShare,
      });
      this.applyScreenHint(track.mediaStreamTrack);
      if (this.disposed || generation !== this.screenGeneration) {
        await this.room.localParticipant.unpublishTrack(track, true);
        return;
      }
      this.refreshTracks();
    } catch (error) {
      this.report(error, 'screen');
    }
  }
  get requestedProfile() {
    return this.profile;
  }
  /**
   * Наблюдение за отдачей — всё время, пока идёт разговор.
   *
   * Раньше этот опрос заводился внутри публикации экрана и вместе с ней умирал. Значит,
   * обычный звонок с одной камерой не спрашивал кодировщик ни разу: «Авто» для камеры не
   * поднималось и не опускалось, оно просто равнялось одному числу из настроек по умолчанию.
   * Отсюда и жалоба, что вручную выставленное качество лучше автоматического.
   */
  private startUpstreamMonitor() {
    clearInterval(this.qualityTimer);
    // Сторож и память отступов — встрече, а не соединению: после resume счётчики байтов те же, после
    // полного переподключения — новые, и разности начнутся со следующего замера.
    this.codecs.reconnected();
    this.upstreamReadings.clear();
    this.stopCpuWatch();
    this.stopCpuWatch = watchCpuPressure((tight) => this.codecs.setCpuTight(tight));
    this.qualityTimer = setInterval(() => void this.sampleUpstream(), 3000);
  }
  /** Свои опубликованные видео: экран (если идёт) первым — по нему плашка, — затем камера. */
  private publishedVideo(): { track: LocalVideoTrack; source: PublishSource }[] {
    const result: { track: LocalVideoTrack; source: PublishSource }[] = [];
    const screen = this.screenTracks.find((t) => t instanceof LocalVideoTrack);
    if (screen instanceof LocalVideoTrack) result.push({ track: screen, source: 'screen' });
    const camera = this.room.localParticipant.getTrackPublication(Track.Source.Camera)?.track;
    if (camera instanceof LocalVideoTrack) result.push({ track: camera, source: 'camera' });
    return result;
  }
  /**
   * Замер отдачи раз в 3 с: плашка «что уходит в сеть» — по ведущей дорожке, сторож кодека — у
   * камеры и у показа свой (R152), сводка отдачи для метров — по обоим.
   */
  private async sampleUpstream() {
    if (this.disposed || this.upstreamSampling || this.state.get().status !== 'connected') return;
    const published = this.publishedVideo();
    if (!published.length) {
      this.upstreamReadings.clear();
      if (this.outbound.get()) this.outbound.set(null);
      return;
    }
    this.upstreamSampling = true;
    const cycle = this.connectionCycle;
    try {
      for (const [index, { track, source }] of published.entries()) {
        const report = await track.getRTCStatsReport().catch(() => undefined);
        if (this.disposed || cycle !== this.connectionCycle) return;
        if (!report) continue;
        const reading = readUpstream(report, encodingsOf(track));
        const before = this.upstreamReadings.get(source);
        const delta = upstreamDelta(before, reading);
        this.upstreamReadings.set(source, reading);
        // Сторожу камеры: кодируются ли кадры и смотрит ли кто-то (спящий слой dynacast — не смотрит).
        // С 05.12.2026 «спит ли слой» спрашиваем и у параметров отправителя: Firefox и Safari в отчёте
        // об этом молчат, и сторож перезахватывал камеру, на которую просто никто не смотрел.
        if (source === 'camera')
          this.cameraStats = {
            frames: reading.top?.frames ?? null,
            watched: upstreamWatched(reading, encodingsOf(track), track.isUpstreamPaused),
            at: performance.now(),
            capture: captureState(before?.sourceFrames ?? null, reading.sourceFrames),
            starved: encoderStarved(reading),
            availableBps: reading.availableBps,
            limitation: reading.limitation,
          };
        const targetFps = source === 'screen' ? screenFps(this.profile) : this.cameraFpsNow();
        if (index === 0 && reading.width)
          this.outbound.set({
            source,
            width: reading.width,
            height: reading.height,
            fps: Math.round(reading.fps),
            mbps: delta.seconds > 0 ? (delta.bytes * 8) / delta.seconds / 1000000 : 0,
            limitation: reading.limitation,
            targetFps,
            // Частота камеры, а не выхода конвейера фона (ревью R186, A8).
            sourceFps: captureVideoTrack(track).getSettings?.().frameRate,
            dormant: reading.dormant,
            settling: performance.now() - this.videoChangedAt[source] < this.settleMs,
          });
        if (!(delta.seconds > 0) || !reading.top) continue;
        const codec = codecOf(reading.top.mime);
        if (codec) {
          this.callQuality.notePublished(codec, delta.bytes);
          this.rxQuality.observeTx({
            source,
            codec,
            hw: reading.top.software === null ? 'unknown' : reading.top.software ? 'sw' : 'hw',
            seconds: delta.seconds,
            // Отданные байты — в сводку качества: из них аналитика считает трафик встреч (R239).
            bytes: delta.bytes,
            cpuSeconds: delta.limited.cpu,
            bandwidthSeconds: delta.limited.bandwidth,
            otherSeconds: delta.limited.other,
          });
        }
        // Ступень нагрузки — по верхнему бодрствующему слою (ревью волны 2, M2): со слоями dynacast почти всегда
        // усыпляет какой-то из них, и пропускать такие такты значило бы не замечать перегрузку вовсе.
        if (source === 'camera' && reading.top.active)
          this.observeCameraLoad(
            track as LocalVideoTrack,
            reading.limitation,
            delta.encodeMs,
            reading.top.software,
          );
        // Сторож (`codec-planner.ts`): `cpu` или время кадра три раза подряд, или «аппаратный» стал
        // программным — ступень ниже по лестнице; на программном H.264 — подсказка. Хороший канал
        // не повод менять кодек (R91/X10), жалобы `bandwidth` ничего не понижают.
        this.applyCodecAction(
          this.codecs.observe(source, {
            limitation: reading.limitation,
            encodeMs: delta.encodeMs,
            targetFps,
            software: reading.top.software,
          }),
        );
      }
      this.rxQuality.noteSwitches(this.codecs.takeSwitches());
    } catch {
      // Статистика — не право говорить: её отсутствие ничего не должно остановить.
    } finally {
      this.upstreamSampling = false;
    }
  }
  dispose() {
    if (this.disposed) return;
    this.disposed = true;
    // Музыка с устройства живёт вне LiveKit и вне React: остановить её может только явный вызов (Review Focus 4
    // плана музыки). До закрытия контекста встречи — элементы остановлены, узлы отключены, таймеров нет.
    this.music.dispose();
    this.musicClock.dispose();
    clearTimeout(this.botDropTimer);
    this.musicState = undefined;
    this.playerLocal = false;
    this.mutedBot = null;
    this.musicMode.set('idle');
    this.networkChangedAt = null;
    this.lastTransportKeepalives.clear();
    clearTimeout(this.cameraWarmTimer);
    // Встреча кончилась — и её «звук встречи» с ней (R161): сигналы на главной и в следующей звучат.
    setMeetingDeafened(false);
    this.dropHandedMicrophone();
    this.screenPublishAbort?.abort();
    this.liveAbort.abort();
    this.generation++;
    this.screenGeneration++;
    this.recovery.stop();
    this.liveHealth.clear();
    this.videoSilence.clear();
    this.cameraWatch.clear();
    for (const { timer } of this.heldCameras.values()) clearTimeout(timer);
    this.heldCameras.clear();
    this.lastLiveReset.clear();
    clearInterval(this.liveTimer);
    clearInterval(this.micTimer);
    clearInterval(this.cameraTimer);
    clearTimeout(this.backgroundRetryTimer);
    this.backgroundWatch?.();
    navigator.mediaDevices?.removeEventListener?.('devicechange', this.devicesChanged);
    this.endSignalHold();
    clearInterval(this.playoutTimer);
    clearTimeout(this.statsTimer);
    clearInterval(this.deadlineTimer);
    clearTimeout(this.reconnectTimer);
    clearInterval(this.qualityTimer);
    this.stopCpuWatch();
    window.removeEventListener('online', this.network);
    connection()?.removeEventListener?.('change', this.connectionChanged);
    this.lifecycle.dispose();
    this.subscriptions.forEach((off) => off());
    clearTimeout(this.micGapTimer);
    this.watchMic(null);
    this.wake.dispose();
    this.pip.dispose();
    this.audio.dispose();
    window.removeEventListener('cord:preferences', this.settingsChanged);
    this.previewSource.stop();
    this.previewImages.clear();
    for (const timer of this.screenGoneTimers.values()) clearTimeout(timer);
    this.screenGoneTimers.clear();
    this.screenPreviews.set({});
    this.pauses.clear();
    this.speaking.set([]);
    this.levels.dispose();
    this.closeScreenAudio();
    this.screenTracks.forEach((t) => t.stop());
    this.deviceTracks.forEach((t) => t.stop());
    this.deviceTracks.clear();
    // Движок фона с моделью живёт у страницы; после встречи он не нужен — вернуть память и воркер.
    if (this.backgroundEngineUsed)
      void import('./background/effect').then(({ BackgroundEffect }) => BackgroundEffect.shared().dispose());
    this.screenTracks = [];
    this.roomClosed = this.room.disconnect(true);
    this.leavePage();
    // Контекст свой, а не SDK: SDK закрывает только те, что создал сам.
    void this.audioContext?.close().catch(() => {});
    this.tracks.set([]);
    this.captured.set(false);
    this.patch({
      status: 'ended',
      screen: false,
      camera: false,
      microphone: false,
      signalHeld: false,
      holdNotice: false,
    });
  }
}
