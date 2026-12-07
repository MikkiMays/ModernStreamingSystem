import { describe, expect, it } from 'vitest';
import {
  detectPlatform,
  LOCAL_MUSIC_BY_DEFAULT,
  localMusicAllowed,
  MUSIC_MODE_KEY,
  type Platform,
  type PlatformSignals,
} from './platform';

const IPHONE =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 18_4 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.4 Mobile/15E148 Safari/604.1';
const SAFARI_MAC =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.4 Safari/605.1.15';
/** iPadOS 13+ шлёт тот же User-Agent, что Safari на Mac. */
const IPAD_AS_MAC = SAFARI_MAC;
const ANDROID =
  'Mozilla/5.0 (Linux; Android 15; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Mobile Safari/537.36';
const ANDROID_APP = `${ANDROID} CordApp/0.1`;
const WINDOWS =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Safari/537.36';
const EDGE = `${WINDOWS} Edg/141.0.0.0`;
const FIREFOX = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:145.0) Gecko/20100101 Firefox/145.0';
const FIREFOX_MAC = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10.15; rv:145.0) Gecko/20100101 Firefox/145.0';
const CHROME_MAC =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Safari/537.36';
/**
 * Оболочка Windows: своего User-Agent не ставит, у Electron он по умолчанию — Chromium с именем и версией
 * приложения и меткой `Electron/` (`desktop/package.json`: Cord 1.4.0, Electron 44.9.1).
 */
const ELECTRON_WINDOWS =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Cord/1.4.0 Chrome/146.0.0.0 Electron/44.9.1 Safari/537.36';
/** Mini App в Telegram на Android — WebView: `Version/4.0` и `Safari/`, но это Chromium. */
const TELEGRAM_ANDROID =
  'Mozilla/5.0 (Linux; Android 15; Pixel 8 Build/AP4A.250105.002; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/141.0.0.0 Mobile Safari/537.36 Telegram-Android/12.1.1 (Google Pixel 8; Android 15; SDK 35; HIGH)';

const signals = (patch: Partial<PlatformSignals>): PlatformSignals => ({
  userAgent: WINDOWS,
  maxTouchPoints: 0,
  displayStandalone: false,
  nativeBridge: false,
  ...patch,
});

describe('платформа для правил фона', () => {
  it('iPhone в Safari — iOS, не веб-приложение', () => {
    expect(detectPlatform(signals({ userAgent: IPHONE, maxTouchPoints: 5 }))).toEqual({
      os: 'ios',
      mobile: true,
      standalone: false,
      app: false,
      telegram: false,
      desktopSafari: false,
    });
  });

  it('iPhone с экрана «Домой» узнаётся по navigator.standalone', () => {
    expect(detectPlatform(signals({ userAgent: IPHONE, iosStandalone: true })).standalone).toBe(true);
  });

  it('iPad называет себя Mac — отличаем по касанию; настоящий Mac остаётся ПК', () => {
    expect(detectPlatform(signals({ userAgent: IPAD_AS_MAC, maxTouchPoints: 5 })).os).toBe('ios');
    expect(detectPlatform(signals({ userAgent: IPAD_AS_MAC, maxTouchPoints: 0 })).mobile).toBe(false);
  });

  it('Android — по User-Agent, установленное PWA — по display-mode', () => {
    const pwa = detectPlatform(signals({ userAgent: ANDROID, displayStandalone: true }));
    expect(pwa).toMatchObject({ os: 'android', mobile: true, standalone: true, app: false });
  });

  it('приложение Cord узнаётся и по мосту, и по метке в User-Agent — и это не веб-приложение «Домой»', () => {
    expect(detectPlatform(signals({ userAgent: ANDROID_APP })).app).toBe(true);
    const bridged = detectPlatform(
      signals({ userAgent: ANDROID, nativeBridge: true, displayStandalone: true }),
    );
    expect(bridged).toMatchObject({ app: true, standalone: false, os: 'android' });
  });

  it('Mini App Telegram узнаётся по входу tg.html; в приложении Cord Telegram не считается', () => {
    expect(detectPlatform(signals({ userAgent: ANDROID, telegram: true })).telegram).toBe(true);
    expect(detectPlatform(signals({ userAgent: ANDROID_APP, telegram: true })).telegram).toBe(false);
  });

  it('ПК — не телефон, даже в узком окне', () => {
    expect(detectPlatform(signals({}))).toMatchObject({ os: 'other', mobile: false });
  });

  it('настольный Safari — только Safari на Mac: Chromium, Edge, Firefox, оболочка Windows и телефоны — нет', () => {
    const desktopSafari = (patch: Partial<PlatformSignals>) => detectPlatform(signals(patch)).desktopSafari;
    expect(desktopSafari({ userAgent: SAFARI_MAC })).toBe(true);
    for (const userAgent of [WINDOWS, EDGE, FIREFOX, CHROME_MAC, FIREFOX_MAC, ELECTRON_WINDOWS])
      expect(desktopSafari({ userAgent }), userAgent).toBe(false);
    expect(desktopSafari({ userAgent: IPAD_AS_MAC, maxTouchPoints: 5 })).toBe(false);
    expect(desktopSafari({ userAgent: IPHONE, maxTouchPoints: 5 })).toBe(false);
    expect(desktopSafari({ userAgent: ANDROID })).toBe(false);
    expect(desktopSafari({ userAgent: TELEGRAM_ANDROID, telegram: true })).toBe(false);
  });
});

/*
  Музыка с устройства (локальный плеер по общим часам) или живой дорожкой бота. Первая выкатка была с
  `LOCAL_MUSIC_BY_DEFAULT = false` (локально — только по рычагу); после живого зонда 07.12.2026 — `true`: ПК
  играет файл, кроме Safari на Mac. Правило платформ проверяется на обоих значениях.
*/
describe('музыка с устройства', () => {
  const PC: Platform = {
    os: 'other',
    mobile: false,
    standalone: false,
    app: false,
    telegram: false,
    desktopSafari: false,
  };
  const ANDROID_PHONE: Platform = { ...PC, os: 'android', mobile: true };
  const IOS_PHONE: Platform = { ...PC, os: 'ios', mobile: true };
  const MINI_APP: Platform = { ...PC, telegram: true };
  const SAFARI: Platform = { ...PC, desktopSafari: true };
  const storage = (value: string | null) => ({
    getItem: (key: string) => (key === MUSIC_MODE_KEY ? value : null),
  });
  const empty = storage(null);

  it('включено по умолчанию: ПК без рычага — файл, Safari на Mac — живая дорожка', () => {
    expect(LOCAL_MUSIC_BY_DEFAULT).toBe(true);
    expect(localMusicAllowed(PC, empty)).toBe(true);
    expect(localMusicAllowed(SAFARI, empty)).toBe(false);
    expect(localMusicAllowed(PC, storage('live'))).toBe(false);
  });

  it('по умолчанию включено: ПК (браузер и оболочка Windows) — да, Safari на Mac, iOS, Android и Mini App — нет', () => {
    expect(localMusicAllowed(PC, empty, true)).toBe(true);
    expect(localMusicAllowed(SAFARI, empty, true)).toBe(false);
    expect(localMusicAllowed(ANDROID_PHONE, empty, true)).toBe(false);
    expect(localMusicAllowed({ ...ANDROID_PHONE, app: true }, empty, true)).toBe(false);
    expect(localMusicAllowed(IOS_PHONE, empty, true)).toBe(false);
    expect(localMusicAllowed({ ...IOS_PHONE, standalone: true }, empty, true)).toBe(false);
    expect(localMusicAllowed(MINI_APP, empty, true)).toBe(false);
  });

  it.each([
    ['Chrome на Windows', WINDOWS, {}, true],
    ['Edge', EDGE, {}, true],
    ['Firefox', FIREFOX, {}, true],
    ['Chrome на Mac', CHROME_MAC, {}, true],
    ['Firefox на Mac', FIREFOX_MAC, {}, true],
    ['оболочка Windows (Electron)', ELECTRON_WINDOWS, {}, true],
    ['Safari на Mac', SAFARI_MAC, {}, false],
    ['iPad, назвавшийся Mac', IPAD_AS_MAC, { maxTouchPoints: 5 }, false],
    ['iPhone, Safari', IPHONE, { maxTouchPoints: 5 }, false],
    ['Android, Chrome', ANDROID, {}, false],
    ['приложение Cord на Android', ANDROID_APP, {}, false],
    ['Mini App Telegram', TELEGRAM_ANDROID, { telegram: true }, false],
  ] as const)('по умолчанию включено, без рычага, User-Agent: %s', (_name, userAgent, patch, allowed) => {
    const platform = detectPlatform(signals({ userAgent, ...patch }));
    expect(localMusicAllowed(platform, empty, true)).toBe(allowed);
    expect(localMusicAllowed(platform, empty, false)).toBe(false);
  });

  it('по умолчанию выключено: любая платформа — живая дорожка', () => {
    for (const platform of [PC, SAFARI, ANDROID_PHONE, IOS_PHONE, MINI_APP])
      expect(localMusicAllowed(platform, empty, false)).toBe(false);
  });

  it('рычаг поддержки перекрывает платформу при любом умолчании', () => {
    for (const byDefault of [true, false])
      for (const platform of [PC, SAFARI, ANDROID_PHONE, IOS_PHONE, MINI_APP]) {
        expect(localMusicAllowed(platform, storage('local'), byDefault)).toBe(true);
        expect(localMusicAllowed(platform, storage('live'), byDefault)).toBe(false);
      }
  });

  it('непонятное значение рычага и хранилище, которое бросает, — как без рычага', () => {
    const broken = {
      getItem: () => {
        throw new DOMException('denied', 'SecurityError');
      },
    };
    for (const byDefault of [true, false]) {
      expect(localMusicAllowed(PC, storage('LOCAL'), byDefault)).toBe(byDefault);
      expect(localMusicAllowed(PC, broken, byDefault)).toBe(byDefault);
      expect(localMusicAllowed(IOS_PHONE, broken, byDefault)).toBe(false);
      expect(localMusicAllowed(SAFARI, broken, byDefault)).toBe(false);
    }
  });

  it('без хранилища в параметрах читается localStorage страницы', () => {
    localStorage.setItem(MUSIC_MODE_KEY, 'local');
    try {
      expect(localMusicAllowed(IOS_PHONE)).toBe(true);
      localStorage.setItem(MUSIC_MODE_KEY, 'live');
      expect(localMusicAllowed(PC, undefined, true)).toBe(false);
    } finally {
      localStorage.removeItem(MUSIC_MODE_KEY);
    }
    expect(localMusicAllowed(PC)).toBe(LOCAL_MUSIC_BY_DEFAULT);
  });
});
