/**
 * На каком телефоне идёт встреча — с точки зрения того, что ОС делает со звонком в фоне.
 *
 * ЗАЧЕМ ОТДЕЛЬНО ОТ ВЁРСТКИ. Вёрстка спрашивает ширину и `pointer: coarse`, а фон решает ОС: iPhone
 * в Safari держит разговор, пока жив захват микрофона, а тот же iPhone с экрана «Домой» глушит
 * микрофон, как только с экрана уходят; Android держит вкладку, пока страница захватывает
 * микрофон (`docs/mobile.md` §1). Планшет с клавиатурой — тот же телефон для ОС, а узкое окно на
 * ПК — нет. Поэтому признак — система, а не размер.
 *
 * iPadOS 13+ называет себя «Macintosh»: отличить его от Mac можно только по касанию.
 */
export type MobileOs = 'ios' | 'android' | 'other';

export interface Platform {
  os: MobileOs;
  /** Телефон или планшет: в фоне действуют правила мобильной ОС. */
  mobile: boolean;
  /**
   * Открыто как установленное веб-приложение: с экрана «Домой» на iOS (`navigator.standalone`) или
   * PWA (`display-mode: standalone`).
   */
  standalone: boolean;
  /** Внутри приложения Cord для телефона (оболочка Capacitor, `mobile/`). */
  app: boolean;
  /**
   * Внутри Telegram — Mini App (`tg.html`, E09). WebView Telegram не держит разговор в фоне ни
   * уведомлением Chrome, ни аудиосессией Safari: фоном там распоряжается Telegram.
   */
  telegram: boolean;
  /**
   * Настольный Safari (macOS) — по User-Agent: есть `Safari/` и `Version/`, нет меток Chromium, Edge, Opera и
   * Firefox. Chrome, Edge и оболочка Windows (Electron — это Chromium) тоже пишут `Safari/`, WebView Android — ещё
   * и `Version/`: их отсекает метка `Chrome/`. iPad, назвавшийся Mac, — телефон (`mobile`), а не этот признак.
   */
  desktopSafari: boolean;
}

export interface PlatformSignals {
  userAgent: string;
  maxTouchPoints: number;
  /** `navigator.standalone` — только iOS. */
  iosStandalone?: boolean;
  /** `matchMedia('(display-mode: standalone)')`. */
  displayStandalone: boolean;
  /** Мост оболочки Capacitor ответил, что это родная платформа. */
  nativeBridge: boolean;
  /** Страница открыта как Mini App внутри Telegram. */
  telegram?: boolean;
}

/** Метка приложения Cord в User-Agent (`appendUserAgent` в `mobile/capacitor.config.json`). */
export const APP_USER_AGENT = /\bCordApp\/\d/;

/** Метки браузеров на чужом движке, которые тоже пишут в User-Agent `Safari/`. */
const NOT_SAFARI = /\b(Chrome|Chromium|CriOS|Edg|EdgA|EdgiOS|OPR|Firefox|FxiOS|Electron)\//;

/** Движок Firefox — на ПК и на Android. Firefox на iPhone (`FxiOS/`) — это WebKit, как все браузеры там. */
export function isFirefox(
  userAgent: string = typeof navigator === 'undefined' ? '' : navigator.userAgent,
): boolean {
  return /\bFirefox\//.test(userAgent);
}

export function detectPlatform(signals: PlatformSignals): Platform {
  const ua = signals.userAgent;
  const ios = /\b(iPhone|iPad|iPod)\b/.test(ua) || (/\bMacintosh\b/.test(ua) && signals.maxTouchPoints > 1);
  const android = !ios && /\bAndroid\b/.test(ua);
  const os: MobileOs = ios ? 'ios' : android ? 'android' : 'other';
  const app = signals.nativeBridge || APP_USER_AGENT.test(ua);
  const mobile = os !== 'other';
  return {
    os,
    mobile,
    // В оболочке страница всегда «во весь экран», но это не веб-приложение «Домой»: фоном там
    // управляет сама оболочка, а не правила WebKit для веб-приложений.
    standalone: !app && (signals.iosStandalone === true || signals.displayStandalone),
    app,
    telegram: !app && signals.telegram === true,
    desktopSafari: !mobile && /\bSafari\//.test(ua) && /\bVersion\//.test(ua) && !NOT_SAFARI.test(ua),
  };
}

/**
 * Рычаг поддержки: `localStorage['cord:music']` — `'local'` (файл с устройства по общим часам,
 * `music-player.ts`) или `'live'` (живая дорожка бота). Перекрывает правило платформы в обе стороны.
 */
export const MUSIC_MODE_KEY = 'cord:music';
/**
 * Играть ли музыку с устройства там, где платформа это позволяет, без рычага.
 *
 * `true` с 07.12.2026 — после живого зонда на продукте (`docs/load/2026-12-music-sync.md`: все критерии на обоих
 * узлах). До него было `false`: локальный плеер включался только рычагом (`'local'`). Вернуть всех на живую
 * дорожку — эта одна строка.
 */
export const LOCAL_MUSIC_BY_DEFAULT = true;

/**
 * Можно ли играть музыку встречи с устройства (локальный плеер), а не живой дорожкой бота.
 *
 * Правило платформ (когда `byDefault`): ПК — браузер и оболочка Windows — да; телефон (iOS, Android и
 * приложение Cord для него) и Mini App Telegram — нет: `<audio>` в фоне, при погашенном экране и при
 * уснувшем контексте там не проверены, а живая дорожка держится в фоне вместе с разговором. Настольный
 * Safari — нет: ветка разблокировки элемента в жесте (`play()` и сразу `pause()`) живьём не проверена. Рычаг
 * {@link MUSIC_MODE_KEY} перекрывает правило; недоступное хранилище — как без рычага.
 */
export function localMusicAllowed(
  platform: Platform,
  storage?: Pick<Storage, 'getItem'>,
  byDefault: boolean = LOCAL_MUSIC_BY_DEFAULT,
): boolean {
  let lever: string | null = null;
  try {
    lever = (storage ?? globalThis.localStorage)?.getItem(MUSIC_MODE_KEY) ?? null;
  } catch {
    /* Хранилище закрыто (приватный режим, песочница) — рычага нет. */
  }
  if (lever === 'local') return true;
  if (lever === 'live') return false;
  return byDefault && !platform.mobile && !platform.telegram && !platform.desktopSafari;
}

interface CapacitorProbe {
  Capacitor?: { isNativePlatform?: () => boolean };
}

/** Платформа этой страницы. Без `window` (тесты, сборка) — обычный ПК. */
export function currentPlatform(): Platform {
  if (typeof window === 'undefined' || typeof navigator === 'undefined')
    return {
      os: 'other',
      mobile: false,
      standalone: false,
      app: false,
      telegram: false,
      desktopSafari: false,
    };
  let displayStandalone = false;
  try {
    displayStandalone = window.matchMedia?.('(display-mode: standalone)').matches ?? false;
  } catch {
    /* Старый движок без matchMedia: значит, и не установлено. */
  }
  let nativeBridge = false;
  try {
    nativeBridge = (window as unknown as CapacitorProbe).Capacitor?.isNativePlatform?.() === true;
  } catch {
    /* Мост есть, но сломан — считаем, что его нет: страница работает как в браузере. */
  }
  return detectPlatform({
    userAgent: navigator.userAgent,
    maxTouchPoints: navigator.maxTouchPoints ?? 0,
    iosStandalone: (navigator as { standalone?: boolean }).standalone,
    displayStandalone,
    nativeBridge,
    // Вход Mini App ставит платформу Telegram, а вне Telegram — `outside` (`telegram/main.tsx`).
    telegram:
      !!document.documentElement.dataset.telegram && document.documentElement.dataset.telegram !== 'outside',
  });
}
