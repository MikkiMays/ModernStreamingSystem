import { notifyDesktop } from './desktop';
import {
  screenAudios,
  screenModes,
  touchFirst,
  type ScreenAudio,
  type ScreenMode,
  type ScreenProfile,
} from '../media/profiles';
import { allowedScreen, cameraLevel, nearestLevel } from '../media/capabilities';
import { backgroundChoice, type BackgroundChoice } from '../media/background-effect';
import type { DeviceChoice } from '../media/session';
import {
  defaultDeafenHotkey,
  defaultMicHotkey,
  legacyDeafenHotkey,
  legacyMicHotkey,
  defaultOverlayLockHotkey,
  validHotkey,
  type Hotkey,
  type MicHotkeyMode,
} from './hotkeys';
import { isLanguage, type Language } from '../i18n/languages';

/**
 * Как расставить участников.
 *
 * `grid` — все равные; `speaker` — крупно тот, кто говорит (или закреплённый), остальные
 * лентой сбоку. Выбор принадлежит смотрящему, а не комнате: на телефоне в портрете и на
 * мониторе хочется разного, и договариваться об этом с собеседником незачем.
 *
 * Была ещё «Лента» — все один под другим во всю ширину. Она не пережила встречи с сеткой,
 * которая теперь сама считает колонки по размеру сцены: в портрете сетка и так складывается
 * в одну колонку, а на мониторе лента растягивала лица в полосы. Сохранённый выбор «strip»
 * читается как «сетка» — проверка ниже не знает такого значения и берёт значение по умолчанию.
 */
export type StageLayout = 'grid' | 'speaker';
export const stageLayouts: StageLayout[] = ['grid', 'speaker'];

export interface AudioPreferences {
  suppression: 'off' | 'browser' | 'rnnoise' | 'voice';
  /**
   * Выбрал ли человек шумоподавление сам (R145). Пока нет — действует умолчание устройства
   * ({@link defaultSuppression}), и оно может меняться от версии к версии; выбранное не трогается.
   */
  suppressionChosen?: boolean;
  echoCancellation: boolean;
  autoGainControl: boolean;
  gain: number;
}
export const defaultAudio: AudioPreferences = {
  suppression: 'browser',
  echoCancellation: true,
  autoGainControl: true,
  gain: 1,
};

/**
 * Шумоподавление, пока человек не выбрал его сам (R145, владелец 31.10.2026: «автоматически должно
 * быть включено усиленное шумоподавление у всех… если зритель сам менял свои настройки, то они так и
 * сохраняются»).
 *
 * «Усиленное» (RNNoise) — там, где оно работает: нужен AudioWorklet и WebAssembly. На телефоне пока
 * «Стандартное»: у Android в фоне второй контекст звука RNNoise засыпает, и микрофон молчит (R147) —
 * включать его телефонам вместе с починкой фона, не раньше.
 */
export function defaultSuppression(): AudioPreferences['suppression'] {
  if (typeof window === 'undefined' || !('AudioWorkletNode' in window) || typeof WebAssembly !== 'object')
    return 'browser';
  return touchFirst() ? 'browser' : 'rnnoise';
}
/**
 * Запись звука от версий без {@link AudioPreferences.suppressionChosen}: выбирал ли человек сам.
 * Отличить «выбрал „Стандартное“» от «ничего не трогал» по ней нельзя — `savePreferences` всегда
 * писал весь объект. Поэтому запись, целиком равная прежнему умолчанию, считается невыбранной;
 * любое отличие (шумодав, эхо, усиление, громкость) — выбором человека.
 */
function chosenBefore(audio: Partial<AudioPreferences>): boolean {
  return !(
    audio.suppression === 'browser' &&
    audio.echoCancellation !== false &&
    audio.autoGainControl !== false &&
    (audio.gain ?? 1) === 1
  );
}

function suppressionOf(
  audio: Partial<AudioPreferences> | undefined,
): Pick<AudioPreferences, 'suppression' | 'suppressionChosen'> {
  const stored = ['off', 'browser', 'rnnoise', 'voice'].includes(audio?.suppression ?? '')
    ? audio!.suppression!
    : null;
  const chosen =
    stored !== null &&
    (audio!.suppressionChosen === true || (audio!.suppressionChosen === undefined && chosenBefore(audio!)));
  return chosen
    ? { suppression: stored, suppressionChosen: true }
    : { suppression: defaultSuppression(), suppressionChosen: false };
}

/** Игры, у которых есть свои звуки стола (T45). */
export type GameKind = 'poker' | 'durak' | 'chess' | 'gartic';
export const gameKinds: GameKind[] = ['poker', 'durak', 'chess', 'gartic'];

/** Где человек выбирает площадку при входе (T59). */
export type PlatformArea = 'music' | 'cinema';
const platformAreas: PlatformArea[] = ['music', 'cinema'];

export interface Preferences {
  showPing: boolean;
  notificationSounds: boolean;
  /**
   * Громкость сигналов, 0–100: уведомления встречи и звуки игр — одной ручкой (П10). Сто — та
   * громкость, с которой сигналы звучали до появления ручки.
   */
  soundVolume: number;
  /** Звуки столов, у каждой игры свой выключатель. Звучат, только пока включены сигналы. */
  gameSounds: Record<GameKind, boolean>;
  /**
   * Правая колонка у стола видна (владелец, 22.12.2026: «сделать возможным в играх скрывать правую панель»):
   * зрители и лента у покера и дурака, ходы у шахмат, счёт и догадки у Gartic. Своя у каждой игры, как звуки:
   * зрители у покера мешают, а запись ходов в шахматах нужна. Своё у устройства (`LOCAL_KEYS`).
   */
  gameSidePanel: Record<GameKind, boolean>;
  /**
   * Громкость собеседников, 0–100: голоса и боты встречи одной ручкой поверх громкости каждого
   * (её человек ставит в меню участника). Сто — как было до ручки: ничего не убавлено.
   */
  outputVolume: number;
  showIntegrationPanel: boolean;
  yandexMusicToken: string;
  screen: ScreenProfile;
  camera: ScreenProfile;
  devices: DeviceChoice;
  audio: AudioPreferences;
  /** Как расставить участников на сцене. Принадлежит смотрящему, а не комнате. */
  layout: StageLayout;
  /** Фон в видео (R153): без фона, размытие или картинка — своё у устройства. */
  background: BackgroundChoice;
  /**
   * Громкость совместного просмотра, 0–100. Тоже своя у каждого: ролик звучит у всех из своего
   * плеера, и договариваться о громкости не с кем — как и о громкости собеседника.
   */
  watchVolume: number;
  /**
   * Каким языком озвучки и какими субтитрами открывать следующий ролик.
   *
   * Тоже своё: комната смотрит одно кино, но слышать и читать его каждый может по-своему —
   * как и громкость. Пустая озвучка означает «как снял автор»: у ролика с двумя десятками
   * переозвучек это единственный ответ, который не зависит от порядка строк в плейлисте.
   * Пустые субтитры — выключены.
   */
  watchAudio: string;
  watchSubtitles: string;
  /**
   * Недавние ссылки кинозала — последние десять, новая первой.
   *
   * Свои у каждого профиля, как громкость: кто что открывал по ссылке, комнате знать незачем, а
   * вставить ту же ссылку ещё раз — частое дело (серия за серией, эфир после перерыва).
   */
  cinemaLinks: string[];
  /**
   * Какую площадку выбирали в прошлый раз — у музыки и у кинозала (T59): экран выбора при входе
   * отмечает её и ставит на неё фокус. Своё у устройства, как недавние ссылки. Здесь — только имя:
   * что это за площадка и включена ли она на этом сервере, решает экран выбора, а незнакомое имя
   * (площадку убрали) он просто не отметит.
   */
  lastPlatform: Partial<Record<PlatformArea, string>>;
  name: string;
  /** A small square data URI shown to the room, or an empty string. */
  avatar: string;
  micHotkey: Hotkey | null;
  /**
   * «Нажми и говори» (`hold`) или «включать и выключать» (`toggle`, по умолчанию) — у сочетания
   * микрофона (E01-B3). Удержание действует только в клиенте с Raw Input (флаг `ptt`); в браузере и
   * без модуля сочетание переключает, как раньше, а выбор хранится до следующего раза.
   */
  micHotkeyMode: MicHotkeyMode;
  /**
   * Сочетание оверлея в играх (`overlay.toggle`, клиент на Electron, E01-B2). По умолчанию не
   * назначено: глобальное сочетание отбирается у всех программ, включая игру, — пусть человек
   * выберет его сам.
   */
  overlayHotkey: Hotkey | null;
  /**
   * Разблокировать оверлей в игре (`overlay.lock`, R63): мышь у виджета — перетащить его, нажать
   * «Показать игру». По умолчанию `Shift + \``, как у Discord: клавиша не отбирается у игры (Raw Input).
   */
  overlayLockHotkey: Hotkey | null;
  /*
    «Звук встречи» (R156) здесь больше не хранится: это кнопка встречи, а не настройка (R161,
    Р-54) — каждая встреча начинается со звуком, как с выключенными микрофоном и камерой. Живёт в
    `MediaSession.deafened`; поле `deafened` в старых записях просто не читается.
  */
  /** Сочетание «звука встречи» — по умолчанию `Ctrl + F8` (R199; до 1.2.2 — `Ctrl + Shift + D`). */
  deafenHotkey: Hotkey | null;
  /**
   * Что показывать за карточным столом помимо самой игры.
   *
   * Своё у каждого, как громкость: одному нужна подсказка «что у меня собралось», другому она
   * мешает думать; одному лента событий, другому чистый стол. Комната об этом не знает.
   */
  pokerHints: boolean;
  /**
   * Лента игры у покерного стола — только по выбору (владелец, 20.12.2026: «в покере по дефолту выключать
   * ленту»). Прежние версии дописывали в запись `pokerFeed: true` всем, поэтому само поле выбором не
   * считается: лента включена, только если человек включил её в «Настройках игры» (`pokerFeedChosen`).
   */
  pokerFeed: boolean;
  /** Переключатель ленты нажимали (см. {@link pokerFeed}): без отметки лента выключена. Своё у сервера (`LOCAL_KEYS`). */
  pokerFeedChosen: boolean;
  /**
   * Язык интерфейса (E14), или `null` — как в браузере. Своё у каждого устройства, как тема: один
   * и тот же человек на рабочем компьютере и дома может хотеть разного.
   */
  language: Language | null;
}
const key = 'cord:preferences:v1';
/**
 * Уровень отдачи — всегда выбранный; потолок задаёт сервер (`media/capabilities.ts`), умолчание
 * показа — тоже сервер, у камеры своё — 720p · 30 (`cameraLevel`, R78).
 *
 * Старые записи несут `automatic: true` («Авто» — лестницы больше нет), 1440p (выше нынешнего
 * потолка) и забытые `automaticFps`/режим содержимого. Всё это сводится к ближайшему допустимому
 * уровню при чтении; сама запись не переписывается — другой сервер может разрешать больше.
 *
 * Показ — уровень плюс режим, превью и звук (R95/R80/R60); записи без них — превью есть, без звука.
 * Режим — только если его выбирали (Р-84): «не выбирал» ≠ «выбрал Плавность», поэтому в записи он не
 * дописывается, а умолчание («чёткость») подставляет `modeOf` там, где режим нужен. Режим из записи до
 * 1.1.4 (без `modeChosen`) — тоже не выбор: тогдашний код дописывал «Плавность» всем.
 *
 * В браузере и на телефоне показ — только 720p или 1080p в «Чёткости» (R185, `allowedScreen`): режим и 1440p
 * из записи там не действуют.
 */
function screenPrefs(value: (Partial<ScreenProfile> & { automatic?: unknown }) | undefined): ScreenProfile {
  return allowedScreen({
    ...nearestLevel(value),
    // Режим без отметки выбора — из записи до 1.1.4, где «Плавность» стояла у всех (R184): не выбор.
    ...(screenModes.includes(value?.mode as ScreenMode) && value?.modeChosen === true
      ? { mode: value.mode, modeChosen: true as const }
      : {}),
    preview: value?.preview !== false,
    // Звук прошлого показа (окно показа клиента Windows, R60); незнакомое — без звука.
    audio: screenAudios.includes(value?.audio as ScreenAudio) ? value!.audio : 'none',
  });
}
export function readPreferences(): Preferences {
  let data: Partial<Preferences> = {};
  try {
    data = JSON.parse(localStorage.getItem(key) ?? '{}') ?? {};
  } catch {
    /* Use defaults. */
  }
  return parsePreferences(data, localStorage.getItem('cord:name'));
}
/**
 * Запись настроек → настройки: всё по схеме, незнакомое и испорченное — умолчанием. Имя — из
 * `storedName` (`cord:name`), а без него — из самой записи. Тем же разбором общие настройки
 * (`shared-preferences.ts`) сводят пришедшее с другого сервера к допустимому здесь.
 */
export function parsePreferences(source: unknown, storedName: string | null = null): Preferences {
  const data: Partial<Preferences> =
    source && typeof source === 'object' && !Array.isArray(source) ? (source as Partial<Preferences>) : {};
  const devices: DeviceChoice = {};
  for (const kind of ['camera', 'microphone', 'speaker'] as const)
    if (typeof data.devices?.[kind] === 'string') devices[kind] = data.devices[kind];
  return {
    showPing: data.showPing === true,
    notificationSounds: data.notificationSounds !== false,
    soundVolume:
      typeof data.soundVolume === 'number' && Number.isFinite(data.soundVolume)
        ? Math.max(0, Math.min(100, Math.round(data.soundVolume)))
        : 100,
    gameSounds: Object.fromEntries(
      gameKinds.map((game) => [game, data.gameSounds?.[game] !== false]),
    ) as Record<GameKind, boolean>,
    gameSidePanel: Object.fromEntries(
      gameKinds.map((game) => [game, data.gameSidePanel?.[game] !== false]),
    ) as Record<GameKind, boolean>,
    outputVolume:
      typeof data.outputVolume === 'number' && Number.isFinite(data.outputVolume)
        ? Math.max(0, Math.min(100, Math.round(data.outputVolume)))
        : 100,
    pokerHints: data.pokerHints !== false,
    pokerFeed: data.pokerFeedChosen === true && data.pokerFeed === true,
    pokerFeedChosen: data.pokerFeedChosen === true,
    language: isLanguage(data.language) ? data.language : null,
    // Переключателя «Боты справа от встречи» больше нет (R21, R30): интеграции видны всегда, и
    // выключенное раньше не прячет их навсегда. Поле уберёт сцена встречи (W3).
    showIntegrationPanel: true,
    yandexMusicToken: typeof data.yandexMusicToken === 'string' ? data.yandexMusicToken : '',
    screen: screenPrefs(data.screen),
    camera: cameraLevel(data.camera),
    devices,
    audio: {
      ...suppressionOf(data.audio),
      echoCancellation:
        typeof data.audio?.echoCancellation === 'boolean' ? data.audio.echoCancellation : true,
      autoGainControl: typeof data.audio?.autoGainControl === 'boolean' ? data.audio.autoGainControl : true,
      gain:
        typeof data.audio?.gain === 'number' && Number.isFinite(data.audio.gain)
          ? Math.max(0, Math.min(2, data.audio.gain))
          : 1,
    },
    layout: stageLayouts.includes(data.layout as StageLayout) ? data.layout! : 'grid',
    background: backgroundChoice(data.background),
    watchVolume:
      typeof data.watchVolume === 'number' && Number.isFinite(data.watchVolume)
        ? Math.max(0, Math.min(100, Math.round(data.watchVolume)))
        : 70,
    watchAudio: typeof data.watchAudio === 'string' ? data.watchAudio.slice(0, 24) : '',
    watchSubtitles: typeof data.watchSubtitles === 'string' ? data.watchSubtitles.slice(0, 32) : '',
    cinemaLinks: Array.isArray(data.cinemaLinks)
      ? data.cinemaLinks
          .filter(
            (url): url is string =>
              typeof url === 'string' && url.length <= 2000 && /^https?:\/\//i.test(url),
          )
          .slice(0, 10)
      : [],
    lastPlatform: Object.fromEntries(
      platformAreas.flatMap((area) => {
        const id: unknown = data.lastPlatform?.[area];
        return typeof id === 'string' && /^[a-z][a-z-]{0,31}$/.test(id) ? [[area, id]] : [];
      }),
    ),
    name: (storedName ?? (typeof data.name === 'string' ? data.name : '')).slice(0, 40),
    // The server checks this again before showing it to anyone; this only keeps a corrupt
    // entry from being sent in the first place.
    avatar:
      typeof data.avatar === 'string' && data.avatar.startsWith('data:image/') && data.avatar.length <= 3500
        ? data.avatar
        : '',
    micHotkey:
      data.micHotkey === null
        ? null
        : validHotkey(data.micHotkey) && !sameHotkey(data.micHotkey, legacyMicHotkey)
          ? data.micHotkey
          : { ...defaultMicHotkey },
    micHotkeyMode: data.micHotkeyMode === 'hold' ? 'hold' : 'toggle',
    overlayHotkey: validHotkey(data.overlayHotkey) ? data.overlayHotkey : null,
    overlayLockHotkey:
      data.overlayLockHotkey === null
        ? null
        : validHotkey(data.overlayLockHotkey)
          ? data.overlayLockHotkey
          : { ...defaultOverlayLockHotkey },
    deafenHotkey:
      data.deafenHotkey === null
        ? null
        : validHotkey(data.deafenHotkey) && !sameHotkey(data.deafenHotkey, legacyDeafenHotkey)
          ? data.deafenHotkey
          : { ...defaultDeafenHotkey },
  };
}
/** То же сочетание: прежнее умолчание, которое человек не менял, уступает новому (R199). */
function sameHotkey(a: Hotkey, b: Hotkey) {
  return (
    a.code === b.code && a.ctrl === b.ctrl && a.alt === b.alt && a.shift === b.shift && a.meta === b.meta
  );
}
/**
 * Кто ещё узнаёт о сохранённом: общие для всех серверов настройки клиента Windows (R146,
 * `shared-preferences.ts`), когда у оболочки есть флаг `prefs.shared`. Пока его нет — оболочке уходят
 * только PING и сигналы, как раньше.
 */
type PreferencesSync = (before: Preferences, after: Preferences, patch: Partial<Preferences>) => void;
let sync: PreferencesSync | null = null;
export function setPreferencesSync(next: PreferencesSync | null) {
  sync = next;
}
/**
 * Записать в хранилище этого сервера, не сообщая оболочке: так ложится то, что пришло от неё самой
 * (общие настройки с другого сервера) или найдено по названию устройства.
 */
export function writeLocalPreferences(patch: Record<string, unknown>) {
  let data: Record<string, unknown> = {};
  try {
    const saved: unknown = JSON.parse(localStorage.getItem(key) ?? '{}');
    if (saved && typeof saved === 'object' && !Array.isArray(saved)) data = saved as Record<string, unknown>;
  } catch {
    /* Испорченная запись — собирается заново. */
  }
  try {
    localStorage.setItem(key, JSON.stringify({ ...data, ...patch }));
    if (typeof patch.name === 'string') localStorage.setItem('cord:name', patch.name.trim().slice(0, 40));
  } catch {
    /* Хранилище недоступно — останется прежнее. */
  }
  window.dispatchEvent(new Event('cord:preferences'));
}
export function savePreferences(patch: Partial<Preferences>): Preferences {
  const current = readPreferences();
  // Уровень показа приходит и без режима/превью (ряды качества знают только кадр и частоту):
  // то, чего в правке нет, остаётся прежним.
  const next = {
    ...current,
    ...patch,
    ...(patch.screen
      ? {
          screen: {
            ...current.screen,
            ...patch.screen,
            // Режим в правке — выбор человека (окно показа, настройки) или уже помнившийся выбор (R184).
            ...(patch.screen.mode ? { modeChosen: true as const } : {}),
          },
        }
      : {}),
  };
  try {
    localStorage.setItem(key, JSON.stringify(next));
    if (patch.name !== undefined) localStorage.setItem('cord:name', patch.name.trim().slice(0, 40));
  } catch {
    /* Still apply for this call. */
  }
  window.dispatchEvent(new Event('cord:preferences'));
  // Общие настройки (R146): оболочке — изменившиеся общие ключи, пачкой и не на каждый шаг ползунка.
  if (sync) {
    sync(current, readPreferences(), patch);
    return next;
  }
  // Оболочке нужны только PING и сигналы — и только когда они поменялись: ползунок громкости
  // иначе слал бы IPC на каждый шаг перетаскивания (R14).
  if (next.showPing !== current.showPing || next.notificationSounds !== current.notificationSounds)
    notifyDesktop('preferences.changed', {
      showPing: next.showPing,
      notificationSounds: next.notificationSounds,
    });
  return next;
}
