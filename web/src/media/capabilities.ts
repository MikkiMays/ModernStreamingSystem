import { isDesktop } from '../core/desktop';
import { Store } from '../core/store';
import type { FrameRate, Resolution, ScreenProfile } from './profiles';

/**
 * Правила качества видео, которые задаёт сервер.
 *
 * ЗАЧЕМ. Списки «720/1080/1440 × 15/30/60», уровень по умолчанию и потолок жили в четырёх файлах
 * веба и ещё раз в ядре, и ни одно из этих мест не знало о других. По П2 умолчание и потолок задаёт
 * тот, кто ставит сервер (`application.yml` → `stream.media.quality` → `capabilities.quality`), а
 * клиент исполняет. Это единственный модуль, который читает `capabilities.quality`; остальные
 * спрашивают у него.
 *
 * Ответ сервера запоминается в `localStorage`: настройки читаются синхронно и до всякой сети
 * (`readPreferences`), а правила нужны уже там — чтобы сохранённое «Авто» или 1440p превратить в
 * допустимый уровень. Сервер без поля `quality` (старее этой правки) даёт встроенные умолчания —
 * те же, что стоят в `application.yml`.
 */
export interface Level {
  resolution: Resolution;
  fps: FrameRate;
}
/**
 * Классы клиентов для флага слоёв камеры (медиа-волна 2): браузер на Chromium (Chrome, Edge, Opera, Яндекс) и
 * Safari на ПК, Firefox, телефон или планшет (и приложение для Android), Mini App Telegram — их камера идёт слоями.
 * `windows` — клиент Windows: его H.264 слоями всегда (Р-36), а класс включает ему VP9/AV1 по rid (ревью волны 2,
 * H1). Тот же список — в ядре (`StreamProperties.Media.Quality.CAMERA_LAYER_CLASSES`).
 */
export type LayerClass = 'chromium' | 'safari' | 'firefox' | 'mobile' | 'telegram' | 'windows';
export const LAYER_CLASSES: readonly LayerClass[] = [
  'chromium',
  'safari',
  'firefox',
  'mobile',
  'telegram',
  'windows',
];

export interface QualityRules {
  /** С чего начинает каждый, пока не выбрал иначе. */
  default: Level;
  /** Выше этого выбрать нельзя — ни по кадру, ни по частоте. */
  ceiling: Level;
  /** Окно разгона полосы после публикации, миллисекунды. */
  settleMs: number;
  /**
   * Чья камера публикуется слоями (флаг сервера `stream.media.quality.camera-layers`). Ядро без флага — пусто:
   * слоями, как до волны, только клиент Windows.
   */
  cameraLayers: LayerClass[];
}

/** Шкала показа и правил сервера. Камера — своя (`CAMERA_RESOLUTIONS`). */
export const RESOLUTIONS: Resolution[] = [720, 1080, 1440];
export const FRAME_RATES: FrameRate[] = [15, 30, 60];
/**
 * Шкала частоты, которую видит человек (R78): 30 / 60 — одинаково для камеры и показа. 15 кадров
 * остаются в правилах сервера (режим «чёткость» показа сбрасывает кадры сам), но не выбираются.
 */
export const CHOICE_FRAME_RATES: FrameRate[] = [30, 60];
/**
 * Выше 30 кадров не идёт ничего и нигде (R192, владелец: «убрать 60 фпс из доступного выбора, сделать неактивным везде»).
 * Пункт виден, но недоступен; сохранённое 60 читается как 30 — запись не трогается. 60 кадров держали цену полосы (720p60 —
 * 5 Мбит/с) и тогда, когда камера всё равно отдавала 30: «720p30 на 5 Мбит/с» из R193.
 */
export const FPS_LIMIT: FrameRate = 30;
/**
 * Шкала камеры (27.10.2026, владелец): 480 / 720 / 1080 и 15 / 30 / 60. С мобильного интернета 720p
 * на 30 кадров не пролезают, и 480p или 15 кадров — честный выбор, а не «стремление». 1080p виден,
 * но недоступен: выше `CAMERA_MAX` камера не отдаёт; 1440 у камеры нет.
 */
export const CAMERA_RESOLUTIONS: Resolution[] = [480, 720, 1080];
export const CAMERA_FRAME_RATES: FrameRate[] = [15, 30, 60];
export const CAMERA_MAX: Resolution = 720;
/**
 * Умолчание камеры (R13 → R78 → 27.10.2026, владелец): 480p · 30, своё, независимо от уровня по
 * умолчанию сервера, который задаёт старт показа экрана. 480p30 — 1,2 Мбит/с против 3 у 720p30:
 * проходит и по мобильной сети; кому нужно чётче — выбирает 720p сам.
 */
export const CAMERA_DEFAULT: Level = { resolution: 480, fps: 30 };

/**
 * Старт показа — 1080p (R184, Р-84): экран 1080p, ужатый до 720, мылил текст самим масштабом, ещё до
 * кодировщика — Meet никогда так не делает. 30 кадров — потолок «Плавности»; «Чёткость» по
 * умолчанию идёт до 15 (`profiles.ts` → `SHARP_MAX_FPS`). То же стоит в `application.yml`.
 */
export const builtinRules: QualityRules = {
  default: { resolution: 1080, fps: 30 },
  ceiling: { resolution: 1080, fps: 30 },
  settleMs: 4000,
  cameraLayers: [],
};

/**
 * Что выбирается у показа здесь (R185, Р-88). Клиент для Windows — всё: режим («Чёткость» / «Плавность»), кадр
 * 720 / 1080 / 1440 (1440 — пока недоступен потолком сервера) и частота. Браузер и приложение для телефона — только
 * кадр 720 / 1080: режим — всегда «Чёткость», частота — её 15 кадров (`SHARP_MAX_FPS`), без выбора. Владелец:
 * «для веба оставить только 720 и 1080 и режим четкости… выбирать фпс веб не может». В браузере «Плавность» и
 * 60 кадров — это программный кодировщик вкладки на пределе и окно показа без звука; клиент для Windows
 * кодирует железом и выбирает окно, звук и режим своим окном показа.
 */
export interface ScreenChoices {
  resolutions: Resolution[];
  /** Выбирается ли режим показа. Нет — «Чёткость». */
  modes: boolean;
  /** Выбирается ли частота. Нет — частота режима (у «Чёткости» — `SHARP_MAX_FPS`). */
  frameRates: boolean;
}
export const WEB_RESOLUTIONS: Resolution[] = [720, 1080];
export function screenChoices(app: boolean = isDesktop()): ScreenChoices {
  return app
    ? { resolutions: RESOLUTIONS, modes: true, frameRates: true }
    : { resolutions: WEB_RESOLUTIONS, modes: false, frameRates: false };
}
/**
 * Показ, допустимый здесь (R185): в браузере — кадр не выше 1080 и без режима, то есть «Чёткость». Режим,
 * выбранный раньше в браузере (1.1.4), здесь не действует; у клиента для Windows своё хранилище, и его выбор
 * это не трогает.
 */
export function allowedScreen(input: ScreenProfile, app: boolean = isDesktop()): ScreenProfile {
  const profile = { ...input, fps: Math.min(input.fps, FPS_LIMIT) as FrameRate };
  if (app) return profile;
  const { mode: _mode, modeChosen: _chosen, ...rest } = profile;
  return { ...rest, resolution: Math.min(rest.resolution, Math.max(...WEB_RESOLUTIONS)) as Resolution };
}

const KEY = 'cord:quality:v1';

const isResolution = (value: unknown): value is Resolution => RESOLUTIONS.includes(value as Resolution);
const isFrameRate = (value: unknown): value is FrameRate => FRAME_RATES.includes(value as FrameRate);

function readLevel(value: unknown): Level | null {
  const level = value as Partial<Level> | null | undefined;
  return level && isResolution(level.resolution) && isFrameRate(level.fps)
    ? { resolution: level.resolution, fps: level.fps }
    : null;
}

/** Правила из ответа сервера; `null`, если поля нет или оно не похоже на правила. */
export function readRules(raw: unknown): QualityRules | null {
  const value = raw as Partial<QualityRules> | null | undefined;
  if (!value || typeof value !== 'object') return null;
  const initial = readLevel(value.default);
  const ceiling = readLevel(value.ceiling);
  if (!initial || !ceiling || !within(initial, ceiling)) return null;
  return {
    default: initial,
    ceiling,
    settleMs:
      typeof value.settleMs === 'number' && Number.isFinite(value.settleMs)
        ? Math.max(0, Math.min(60000, value.settleMs))
        : builtinRules.settleMs,
    cameraLayers: Array.isArray(value.cameraLayers)
      ? LAYER_CLASSES.filter((layer) => (value.cameraLayers as unknown[]).includes(layer))
      : [],
  };
}

/** Не выше потолка ни по кадру, ни по частоте: 1440p30 стоит как 1080p60, но крупнее его. */
export function within(level: Level, ceiling: Level) {
  return level.resolution <= ceiling.resolution && level.fps <= ceiling.fps;
}

/**
 * Запомнить правила из ответа `capabilities`. Зовётся там, где ответ получают (`serverInfo`);
 * возвращает то, что запомнилось, — встроенные умолчания, если сервер правил не прислал.
 */
export function rememberQuality(capabilities: unknown): QualityRules {
  const rules = readRules((capabilities as { quality?: unknown } | null | undefined)?.quality);
  try {
    if (rules) localStorage.setItem(KEY, JSON.stringify(rules));
    else localStorage.removeItem(KEY);
  } catch {
    /* Без хранилища правила живут до перезагрузки страницы — у вызывающего они уже есть. */
  }
  return rules ?? builtinRules;
}

export function qualityRules(): QualityRules {
  try {
    return readRules(JSON.parse(localStorage.getItem(KEY) ?? 'null')) ?? builtinRules;
  } catch {
    return builtinRules;
  }
}

/** Что можно выбрать: допустимые разрешения и частоты не выше потолка. */
export function qualityLevels(rules = qualityRules()) {
  return {
    resolutions: RESOLUTIONS.filter((value) => value <= rules.ceiling.resolution),
    frameRates: FRAME_RATES.filter((value) => value <= rules.ceiling.fps),
  };
}

/**
 * Ближайший допустимый уровень к сохранённому.
 *
 * Сохранённое «Авто» (`automatic: true` из прежних записей) — это уровень по умолчанию: лестницы
 * больше нет. Сохранённые 1440p при потолке 1080p — потолок; частота выше потолка — потолок;
 * незнакомое число — умолчание. Запись при этом не трогается: следующий сервер может разрешать
 * больше, и выбор человека тогда вернётся сам.
 */
export function nearestLevel(
  saved: (Partial<ScreenProfile> & { automatic?: unknown }) | null | undefined,
  rules = qualityRules(),
): ScreenProfile {
  if (!saved || saved.automatic === true)
    return { ...rules.default, fps: Math.min(rules.default.fps, FPS_LIMIT) as FrameRate };
  const resolution = isResolution(saved.resolution)
    ? Math.min(saved.resolution, rules.ceiling.resolution)
    : rules.default.resolution;
  const fps = isFrameRate(saved.fps) ? Math.min(saved.fps, rules.ceiling.fps) : rules.default.fps;
  return { resolution: resolution as Resolution, fps: Math.min(fps, FPS_LIMIT) as FrameRate };
}

/**
 * Уровень камеры из сохранённого: «Авто» и незнакомое — `CAMERA_DEFAULT`; кадр выше `CAMERA_MAX`
 * (прежние 1080p и 1440p) — `CAMERA_MAX`; выше потолка сервера — потолок. Запись не трогается, как и
 * у показа.
 */
export function cameraLevel(
  saved: (Partial<ScreenProfile> & { automatic?: unknown }) | null | undefined,
  rules = qualityRules(),
): ScreenProfile {
  const fallback = within(CAMERA_DEFAULT, rules.ceiling) ? CAMERA_DEFAULT : rules.default;
  const known = !!saved && saved.automatic !== true;
  const resolution =
    known && CAMERA_RESOLUTIONS.includes(saved.resolution as Resolution)
      ? (saved.resolution as Resolution)
      : fallback.resolution;
  const fps = known && isFrameRate(saved.fps) ? saved.fps : fallback.fps;
  return {
    resolution: Math.min(resolution, CAMERA_MAX, rules.ceiling.resolution) as Resolution,
    fps: Math.min(fps, rules.ceiling.fps, FPS_LIMIT) as FrameRate,
  };
}

export function settleMs(rules = qualityRules()) {
  return rules.settleMs;
}

/**
 * Сколько экранов встреча показывает одновременно (`capabilities.maxScreens`, R202): у продукта — один. Пока
 * предел занят чужими показами, кнопка показа недоступна и говорит, кто показывает, а не ошибается после нажатия.
 */
export const screenLimit = new Store<number>(1);
export function rememberScreens(capabilities: unknown) {
  const value = (capabilities as { maxScreens?: unknown } | null | undefined)?.maxScreens;
  screenLimit.set(typeof value === 'number' && value >= 1 ? Math.floor(value) : 1);
}
