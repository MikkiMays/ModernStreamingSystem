import {
  backButton,
  closingBehavior,
  hapticFeedback,
  init,
  miniApp,
  openLink,
  retrieveLaunchParams,
  retrieveRawInitData,
  swipeBehavior,
  themeParams,
  viewport,
} from '@tma.js/sdk';
import { applyInsets, insetVariables } from './insets';
import { applyTheme, cordTheme, type TelegramTheme } from './theme';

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
  /** Кнопка «Назад» Telegram: обработчик — показать, `null` — спрятать. */
  back(handler: (() => void) | null): void;
  haptic(kind: Haptic): void;
  /** Во встрече «✕» сначала спрашивает — случайный свайп не обрывает разговор. */
  confirmClosing(on: boolean): void;
  /** Ссылка во внешний браузер; только в ответ на действие человека. */
  openExternal(url: string): void;
  close(): void;
}

/** Телефоны — сразу на весь экран; Desktop и Web отвечают `UNSUPPORTED` и остаются в окне. */
const FULLSCREEN = new Set(['ios', 'android', 'android_x']);

function attempt(job: () => unknown) {
  try {
    const result = job();
    if (result && typeof (result as Promise<unknown>).catch === 'function')
      (result as Promise<unknown>).catch(() => {});
  } catch {
    /* Клиент не умеет — работаем без этого. */
  }
}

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
  try {
    init();
    const params = retrieveLaunchParams();
    platform = params.tgWebAppPlatform;
    language = params.tgWebAppData?.user?.language_code || null;
  } catch {
    return null;
  }
  attempt(() => miniApp.mount.ifAvailable());
  attempt(() => themeParams.mount.ifAvailable());
  attempt(() => swipeBehavior.mount.ifAvailable());
  attempt(() => closingBehavior.mount.ifAvailable());
  attempt(() => backButton.mount.ifAvailable());

  /*
    Цвета — до `ready()`: заставка Telegram уходит на кадр того же цвета, что шапка и низ. Тема
    меняется и на ходу (переключили ночной режим) — тогда тоже, и встреча узнаёт новую схему.
  */
  let scheme: 'dark' | 'light' = 'dark';
  const listeners = new Set<(scheme: 'dark' | 'light') => void>();
  const paint = () => {
    const theme = cordTheme((themeParams.state() ?? {}) as TelegramTheme);
    applyTheme(theme);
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
    if (FULLSCREEN.has(platform) && !viewport.isFullscreen())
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
    close() {
      attempt(() => miniApp.close.ifAvailable());
    },
  };
}
