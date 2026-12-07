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
const IPAD_AS_MAC =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.4 Safari/605.1.15';
const ANDROID =
  'Mozilla/5.0 (Linux; Android 15; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Mobile Safari/537.36';
const ANDROID_APP = `${ANDROID} CordApp/0.1`;
const WINDOWS =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Safari/537.36';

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
});

/*
  Музыка с устройства (локальный плеер по общим часам) или живой дорожкой бота. Первая выкатка — с
  `LOCAL_MUSIC_BY_DEFAULT = false`: поведение у всех прежнее, локально — только по рычагу; включается одной
  строкой после живого замера. Правило платформ проверяется на обоих значениях.
*/
describe('музыка с устройства', () => {
  const PC: Platform = { os: 'other', mobile: false, standalone: false, app: false, telegram: false };
  const ANDROID_PHONE: Platform = { ...PC, os: 'android', mobile: true };
  const IOS_PHONE: Platform = { ...PC, os: 'ios', mobile: true };
  const MINI_APP: Platform = { ...PC, telegram: true };
  const storage = (value: string | null) => ({
    getItem: (key: string) => (key === MUSIC_MODE_KEY ? value : null),
  });
  const empty = storage(null);

  it('первая выкатка — локально только по рычагу', () => {
    expect(LOCAL_MUSIC_BY_DEFAULT).toBe(false);
    expect(localMusicAllowed(PC, empty)).toBe(false);
    expect(localMusicAllowed(PC, storage('local'))).toBe(true);
  });

  it('по умолчанию включено: ПК (браузер и оболочка Windows) — да, iOS, Android и Mini App — нет', () => {
    expect(localMusicAllowed(PC, empty, true)).toBe(true);
    expect(localMusicAllowed(ANDROID_PHONE, empty, true)).toBe(false);
    expect(localMusicAllowed({ ...ANDROID_PHONE, app: true }, empty, true)).toBe(false);
    expect(localMusicAllowed(IOS_PHONE, empty, true)).toBe(false);
    expect(localMusicAllowed({ ...IOS_PHONE, standalone: true }, empty, true)).toBe(false);
    expect(localMusicAllowed(MINI_APP, empty, true)).toBe(false);
  });

  it('по умолчанию выключено: любая платформа — живая дорожка', () => {
    for (const platform of [PC, ANDROID_PHONE, IOS_PHONE, MINI_APP])
      expect(localMusicAllowed(platform, empty, false)).toBe(false);
  });

  it('рычаг поддержки перекрывает платформу при любом умолчании', () => {
    for (const byDefault of [true, false])
      for (const platform of [PC, ANDROID_PHONE, IOS_PHONE, MINI_APP]) {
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
