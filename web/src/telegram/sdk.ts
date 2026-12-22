import {
  backButton,
  closingBehavior,
  cloudStorage,
  hapticFeedback,
  init,
  miniApp,
  off,
  on,
  openLink,
  openTelegramLink,
  postEvent,
  qrScanner,
  retrieveLaunchParams,
  retrieveRawInitData,
  swipeBehavior,
  themeParams,
  viewport,
} from '@tma.js/sdk';
import { applyInsets, insetVariables } from './insets';
import {
  applyLook,
  DEFAULT_LOOK,
  formatChoice,
  LOOK_CLOUD_KEY,
  parseChoice,
  readChoice,
  writeChoice,
  type Look,
  type LookChoice,
} from './look';
import type { TelegramTheme } from './theme';

/**
 * Тонкая обёртка над `@tma.js/sdk` (решение архитектора 17): всё, что Mini App Cord просит у Telegram,
 * — здесь, и SDK меняется в одном файле. Официальный `telegram-web-app.js` не берём: CSP шлюза
 * (`script-src 'self'`) не пускает скрипты с telegram.org, а в РФ этот запрос ещё и может не пройти.
 *
 * Каждое действие — «если клиент умеет» (`ifAvailable`): старый Telegram без полного экрана или без
 * безопасных зон просто остаётся в окне, ошибкой это не становится.
 */
/** `select` — смена вкладки хаба (шаг 5): щелчок выбора, как у переключателей самого Telegram. */
export type Haptic = 'tap' | 'select' | 'success' | 'error';

export interface TelegramShell {
  /** Сырая строка `initData` — уходит на сервер как есть, на неё одну и можно опираться. */
  initData: string;
  platform: string;
  /**
   * Язык человека в Telegram (`user.language_code` параметров запуска, например `en`, `pt-br`); не назван — `null`.
   * Только для языка интерфейса: службе он приходит в самом `initData`.
   */
  language: string | null;
  /**
   * Схема темы Telegram — по яркости его фона (`theme.ts`). Её и цвета Telegram у корня уже поставила оболочка; Mini
   * App своей темы не выбирает и `data-theme` поверх не пишет (L2). Обе функции — без `this`: их отдают
   * `useSyncExternalStore` как есть.
   */
  theme: () => 'dark' | 'light';
  /** Telegram сменил схему (ночной режим посреди встречи) — после того, как новые цвета легли на корень. */
  onTheme: (handler: (scheme: 'dark' | 'light') => void) => () => void;
  /**
   * Облик Mini App (`look.ts`): фирменный или «Как в Telegram». Выбор помнит устройство, а где клиент умеет — и облако
   * Telegram (`CloudStorage`): на другом устройстве человека облик тот же. Обе функции — без `this`.
   */
  look: () => Look;
  /** Облик сменился — выбором здесь или более свежей записью из облака; цвета уже на корне. */
  onLook: (handler: (look: Look) => void) => () => void;
  /** Выбрать облик: перекрасить страницу, шапку и низ Telegram и запомнить выбор. */
  setLook(look: Look): void;
  /** Кнопка «Назад» Telegram: обработчик — показать, `null` — спрятать. */
  back(handler: (() => void) | null): void;
  haptic(kind: Haptic): void;
  /** Во встрече «✕» сначала спрашивает — случайный свайп не обрывает разговор. */
  confirmClosing(on: boolean): void;
  /** Ссылка во внешний браузер; только в ответ на действие человека. */
  openExternal(url: string): void;
  /**
   * Ссылка `t.me` — внутри Telegram (`openTelegramLink`; Mini App при этом закрывается, шаг 4б, Ruling 16): так
   * открываются бот с `startgroup` и беседы. Без моста — новая вкладка.
   */
  openTelegram(url: string): void;
  /**
   * Сканер QR Telegram (шаг 4б) — только на телефоне ({@link isPhone}); на Desktop и в Web его нет — `null` сразу.
   * `text` — подпись в сканере (до 64 знаков); `accept` — чей QR забрать: чужой сканер пропускает и ждёт дальше.
   * Забрал — текст QR и сканер закрыт; закрыли без кода или клиент не умеет — `null`.
   */
  scanQr(text: string, accept?: (qr: string) => boolean): Promise<string | null>;
  /**
   * Выбор беседы Telegram (`request_chat`, Mini Apps 9.6) по кнопке, которую бот подготовил
   * (`savePreparedKeyboardButton`): `true` — беседу выбрали, и Telegram отдал её боту; закрыли выбор, моста нет или
   * клиент старше — `false`.
   */
  requestChat(buttonId: string): Promise<boolean>;
  close(): void;
}

/**
 * Телефоны: на весь экран сразу (Desktop и Web отвечают `UNSUPPORTED` и остаются в окне) и сканер QR — только у
 * них.
 */
const PHONES = new Set(['ios', 'android', 'android_x']);

/** Платформа Telegram — телефон: у него есть сканер QR и полный экран. */
export const isPhone = (platform: string) => PHONES.has(platform);

/** Выбор беседы (`web_app_request_chat`) — с Mini Apps 9.6 (`telegram-web-app.js`: `requestChat`). */
const REQUEST_CHAT_SINCE = [9, 6];
/**
 * Сколько ждать ответа клиента на выбор беседы. Клиент, который назвался 9.6, но выбора не показал, иначе оставил бы
 * человека на «Ждём беседу…» навсегда; две минуты — тот же срок, что веб ждёт беседу от бота.
 */
const REQUEST_CHAT_WAIT_MS = 120_000;

/** Версия Mini Apps клиента (`tgWebAppVersion`, «9.1») — не ниже `since`. */
function versionAtLeast(version: string, since: number[]): boolean {
  const have = version.split('.').map((part) => Number.parseInt(part, 10) || 0);
  for (let index = 0; index < since.length; index += 1) {
    const mine = have[index] ?? 0;
    if (mine !== since[index]) return mine > since[index]!;
  }
  return true;
}

/*
  Выбор беседы — сообщением моста напрямую: в `@tma.js/sdk` 3.3.0 метода `requestChat` нет (П-Ruling 17), а
  `postEvent` и `on` SDK шлют и слушают и незнакомые ему имена (`telegram-web-app.js`: `web_app_request_chat` с
  `{req_id}`, ответы `requested_chat_sent` и `requested_chat_failed`). Подписи SDK знают только свои имена — отсюда
  приведения.
*/
const postRaw = postEvent as unknown as (method: string, params: object) => void;
const onRaw = on as unknown as (event: string, handler: () => void) => () => void;
const offRaw = off as unknown as (event: string, handler: () => void) => void;

function attempt(job: () => unknown) {
  try {
    const result = job();
    if (result && typeof (result as Promise<unknown>).catch === 'function')
      (result as Promise<unknown>).catch(() => {});
  } catch {
    /* Клиент не умеет — работаем без этого. */
  }
}

/**
 * Класс устройства Android из User-Agent клиента (`Telegram-Android/… (… ; SDK 34; LOW)`, «Additional Data in
 * User-Agent» документации Mini Apps): `low` — слабое, ему движение и размытие облегчаются (`data-perf`, `motion.css`).
 * Не Android или класс не назван — `null`.
 */
export function performanceClass(userAgent: string): 'low' | 'average' | 'high' | null {
  const found = /Telegram-Android\/[^(]*\([^)]*;\s*(LOW|AVERAGE|HIGH)\)/.exec(userAgent);
  return found ? (found[1]!.toLowerCase() as 'low' | 'average' | 'high') : null;
}

/** Сколько ждать запись облика из облака Telegram: дольше — облик остаётся тем, что помнит устройство. */
const CLOUD_WAIT_MS = 4000;

/** Параметры запуска есть? Нет — это обычный браузер. Сами по себе они — только адрес: см. {@link telegramBridge}. */
function launchedInTelegram(): boolean {
  try {
    return !!retrieveRawInitData();
  } catch {
    return false;
  }
}

/**
 * Как страница говорит с клиентом Telegram — те же три пути, по которым его ищет официальный `telegram-web-app.js`:
 * `'webview'` — мост приложения `TelegramWebviewProxy.postEvent` (iOS, Android, macOS); `'external'` —
 * `external.notify` (старые Desktop); `'frame'` — страница в рамке (Telegram Web: в рамку `/tg` шлюз пускает только
 * `https://web.telegram.org`, CSP `frame-ancestors`). `null` — моста нет: это обычный браузер, даже если в адресе
 * лежит `#tgWebAppData=…` (SEC-009: такую ссылку можно собрать из чужого `initData`).
 *
 * Проверка синхронная и без запроса к клиенту: запуск не ждёт ответа моста. Цена — клиент, у которого мост появился
 * бы позже первого скрипта страницы, увидит «Откройте Cord из Telegram».
 */
export function telegramBridge(win: Window = window): 'webview' | 'external' | 'frame' | null {
  const host = win as Window & {
    TelegramWebviewProxy?: { postEvent?: unknown };
    external?: { notify?: unknown };
  };
  if (typeof host.TelegramWebviewProxy?.postEvent === 'function') return 'webview';
  if (typeof host.external?.notify === 'function') return 'external';
  if (win.parent !== win) return 'frame';
  return null;
}

/**
 * Оболочка Telegram — только у настоящего запуска: параметры запуска (`initData`) и мост клиента вместе. Без моста —
 * `null`, и Mini App показывает «Откройте Cord из Telegram», не трогая ни SDK, ни службу.
 */
export function startTelegram(): TelegramShell | null {
  if (!launchedInTelegram() || !telegramBridge()) return null;
  let platform = 'unknown';
  let language: string | null = null;
  let version = '0';
  try {
    init();
    const params = retrieveLaunchParams();
    platform = params.tgWebAppPlatform;
    language = params.tgWebAppData?.user?.language_code || null;
    version = String(params.tgWebAppVersion ?? '0');
  } catch {
    return null;
  }
  attempt(() => miniApp.mount.ifAvailable());
  attempt(() => themeParams.mount.ifAvailable());
  attempt(() => swipeBehavior.mount.ifAvailable());
  attempt(() => closingBehavior.mount.ifAvailable());
  attempt(() => backButton.mount.ifAvailable());

  const perf = performanceClass(navigator.userAgent);
  if (perf) document.documentElement.dataset.perf = perf;

  /*
    Цвета — до `ready()`: заставка Telegram уходит на кадр того же цвета, что шапка и низ. Тема
    меняется и на ходу (переключили ночной режим) — тогда тоже, и встреча узнаёт новую схему. Облик — тот, что помнит
    устройство: он известен сразу, и первый кадр уже в нём.
  */
  let scheme: 'dark' | 'light' = 'dark';
  let choice: LookChoice | null = readChoice();
  const look = () => choice?.look ?? DEFAULT_LOOK;
  const listeners = new Set<(scheme: 'dark' | 'light') => void>();
  const lookListeners = new Set<(look: Look) => void>();
  const paint = () => {
    const theme = applyLook(look(), (themeParams.state() ?? {}) as TelegramTheme);
    const color = theme.background as `#${string}`;
    attempt(() => miniApp.setHeaderColor.ifAvailable(color));
    attempt(() => miniApp.setBgColor.ifAvailable(color));
    attempt(() => miniApp.setBottomBarColor.ifAvailable(color));
    if (theme.scheme === scheme) return;
    scheme = theme.scheme;
    for (const listener of listeners) attempt(() => listener(theme.scheme));
  };
  attempt(paint);
  attempt(() => themeParams.state.sub(paint));
  const choose = (next: LookChoice) => {
    const changed = next.look !== look();
    choice = next;
    writeChoice(next);
    if (!changed) return;
    attempt(paint);
    for (const listener of lookListeners) attempt(() => listener(next.look));
  };
  // Запись облака новее записи устройства — человек выбрал облик на другом устройстве: берём её. Облака нет, оно
  // молчит или в нём чужое — остаётся выбор устройства.
  void (async () => {
    try {
      if (!cloudStorage.getItem.isAvailable()) return;
      const remote = parseChoice(await cloudStorage.getItem(LOOK_CLOUD_KEY, { timeout: CLOUD_WAIT_MS }));
      if (remote && remote.at > (choice?.at ?? 0)) choose(remote);
    } catch {
      /* Клиент не ответил — работаем с выбором устройства. */
    }
  })();
  // Свайп по видео вниз не сворачивает приложение; свернуть можно за шапку Telegram.
  attempt(() => swipeBehavior.disableVertical.ifAvailable());

  void (async () => {
    try {
      await viewport.mount();
    } catch {
      return;
    }
    attempt(() => viewport.expand.ifAvailable());
    // `--tg-viewport-stable-height`: высота без рывков во время разворачивания (`telegram.css`).
    attempt(() => viewport.bindCssVars.ifAvailable());
    const insets = () =>
      applyInsets(insetVariables(viewport.safeAreaInsets(), viewport.contentSafeAreaInsets()));
    attempt(insets);
    attempt(() => viewport.safeAreaInsets.sub(insets));
    attempt(() => viewport.contentSafeAreaInsets.sub(insets));
    document.documentElement.dataset.telegramFullscreen = String(viewport.isFullscreen());
    attempt(() =>
      viewport.isFullscreen.sub((full) => {
        document.documentElement.dataset.telegramFullscreen = String(full);
      }),
    );
    if (isPhone(platform) && !viewport.isFullscreen())
      attempt(() => viewport.requestFullscreen.ifAvailable());
  })();

  // Статичная загрузка `tg.html` уже на экране — заставку Telegram можно убирать.
  attempt(() => miniApp.ready.ifAvailable());

  let backHandler: (() => void) | null = null;
  return {
    initData: retrieveRawInitData() ?? '',
    platform,
    language,
    theme: () => scheme,
    onTheme: (handler) => {
      listeners.add(handler);
      return () => void listeners.delete(handler);
    },
    look,
    onLook: (handler) => {
      lookListeners.add(handler);
      return () => void lookListeners.delete(handler);
    },
    setLook(next) {
      const picked = { look: next, at: Date.now() };
      choose(picked);
      attempt(() => cloudStorage.setItem.ifAvailable(LOOK_CLOUD_KEY, formatChoice(picked)));
    },
    back(handler) {
      if (backHandler) attempt(() => backButton.offClick.ifAvailable(backHandler!));
      backHandler = handler;
      if (handler) {
        attempt(() => backButton.onClick.ifAvailable(handler));
        attempt(() => backButton.show.ifAvailable());
      } else attempt(() => backButton.hide.ifAvailable());
    },
    haptic(kind) {
      if (kind === 'tap') attempt(() => hapticFeedback.impactOccurred.ifAvailable('light'));
      else if (kind === 'select') attempt(() => hapticFeedback.selectionChanged.ifAvailable());
      else attempt(() => hapticFeedback.notificationOccurred.ifAvailable(kind));
    },
    confirmClosing(on) {
      if (on) attempt(() => closingBehavior.enableConfirmation.ifAvailable());
      else attempt(() => closingBehavior.disableConfirmation.ifAvailable());
    },
    openExternal(url) {
      try {
        openLink(url);
      } catch {
        window.open(url, '_blank', 'noopener,noreferrer');
      }
    },
    openTelegram(url) {
      try {
        openTelegramLink(url);
      } catch {
        window.open(url, '_blank', 'noopener,noreferrer');
      }
    },
    async scanQr(text, accept = () => true) {
      if (!isPhone(platform)) return null;
      try {
        if (!qrScanner.capture.isAvailable()) return null;
        return (await qrScanner.capture({ text, capture: accept })) ?? null;
      } catch {
        return null;
      }
    },
    requestChat(buttonId) {
      if (!telegramBridge() || !versionAtLeast(version, REQUEST_CHAT_SINCE)) return Promise.resolve(false);
      return new Promise<boolean>((resolve) => {
        const sent = () => finish(true);
        const failed = () => finish(false);
        const timer = setTimeout(failed, REQUEST_CHAT_WAIT_MS);
        function finish(shared: boolean) {
          clearTimeout(timer);
          offRaw('requested_chat_sent', sent);
          offRaw('requested_chat_failed', failed);
          resolve(shared);
        }
        onRaw('requested_chat_sent', sent);
        onRaw('requested_chat_failed', failed);
        try {
          postRaw('web_app_request_chat', { req_id: buttonId });
        } catch {
          finish(false);
        }
      });
    },
    close() {
      attempt(() => miniApp.close.ifAvailable());
    },
  };
}
