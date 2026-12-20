import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readPreferences, savePreferences } from './preferences';
import { modeOf } from '../media/profiles';
beforeEach(() => localStorage.clear());
/** Клиент для Windows (мост v2): режим показа выбирается только там (R185). */
function asDesktop() {
  (window as { cordDesktop?: unknown }).cordDesktop = { protocol: { major: 2 } };
}
afterEach(() => {
  delete (window as { cordDesktop?: unknown }).cordDesktop;
});
it('persists independent camera and screen profiles and discards invalid cached values', () => {
  // У камеры своё умолчание — 480p30 (`CAMERA_DEFAULT`): «Авто» больше нет.
  expect(readPreferences().camera).toEqual({ resolution: 480, fps: 30 });
  savePreferences({ screen: { resolution: 1080, fps: 60 } });
  expect(readPreferences().screen.fps).toBe(30);
  expect(readPreferences().camera.resolution).toBe(480);
  localStorage.setItem(
    'cord:preferences:v1',
    JSON.stringify({ camera: { resolution: 9999, fps: -1 }, devices: { microphone: 42 } }),
  );
  expect(readPreferences().camera.fps).toBe(30);
  expect(readPreferences().devices).toEqual({});
});

/**
 * Старые записи: «Авто» и 1440p. Первое — уровень по умолчанию с сервера, второе — потолок.
 * Сама запись не переписывается: другой сервер может разрешать больше.
 */
it('мигрирует сохранённые «Авто» и 1440p к ближайшему допустимому уровню, не трогая запись', () => {
  const saved = {
    camera: { resolution: 1080, fps: 30, automatic: true },
    screen: { resolution: 1440, fps: 60, automatic: false },
  };
  localStorage.setItem('cord:preferences:v1', JSON.stringify(saved));
  expect(readPreferences().camera).toEqual({ resolution: 480, fps: 30 });
  expect(readPreferences().screen).toMatchObject({ resolution: 1080, fps: 30 });
  expect(JSON.parse(localStorage.getItem('cord:preferences:v1')!)).toEqual(saved);
  // Сервер, который разрешает 1440p, возвращает выбор человека сам — в клиенте для Windows (в браузере
  // показ не выше 1080p, R185).
  asDesktop();
  localStorage.setItem(
    'cord:quality:v1',
    JSON.stringify({
      default: { resolution: 720, fps: 30 },
      ceiling: { resolution: 1440, fps: 60 },
      settleMs: 4000,
    }),
  );
  expect(readPreferences().screen).toMatchObject({ resolution: 1440, fps: 30 });
});

/**
 * R78: у камеры своё умолчание — с 27.10.2026 480p · 30 (`CAMERA_DEFAULT`), независимо от уровня по умолчанию
 * сервера для показа; шкала частоты — 30 / 60, старые 15 кадров камеры читаются как 30.
 */
it('камера: умолчание 480p30 независимо от сервера, «Авто» — тоже 480p30, выше 720p — 720p, 15 fps — на шкале', () => {
  localStorage.setItem(
    'cord:quality:v1',
    JSON.stringify({
      default: { resolution: 1080, fps: 60 },
      ceiling: { resolution: 1440, fps: 60 },
      settleMs: 4000,
    }),
  );
  expect(readPreferences().camera).toEqual({ resolution: 480, fps: 30 });
  expect(readPreferences().screen).toMatchObject({ resolution: 1080, fps: 30 });
  localStorage.setItem(
    'cord:preferences:v1',
    JSON.stringify({ camera: { resolution: 1440, fps: 60, automatic: true } }),
  );
  expect(readPreferences().camera).toEqual({ resolution: 480, fps: 30 });
  // Шкала камеры — 480 / 720 / 1080 (1080 недоступно) и 15 / 30 / 60 (27.10.2026).
  localStorage.setItem('cord:preferences:v1', JSON.stringify({ camera: { resolution: 1080, fps: 15 } }));
  expect(readPreferences().camera).toEqual({ resolution: 720, fps: 15 });
  localStorage.setItem('cord:preferences:v1', JSON.stringify({ camera: { resolution: 480, fps: 60 } }));
  expect(readPreferences().camera).toEqual({ resolution: 480, fps: 30 });
  localStorage.setItem('cord:preferences:v1', JSON.stringify({ camera: { resolution: 777, fps: 7 } }));
  expect(readPreferences().camera).toEqual({ resolution: 480, fps: 30 });
});

it('migrates the display name and validates stored audio and hotkeys', () => {
  localStorage.setItem('cord:name', 'Saved name');
  expect(readPreferences().name).toBe('Saved name');
  localStorage.setItem(
    'cord:preferences:v1',
    JSON.stringify({
      audio: { gain: -5, suppression: 'invalid' },
      micHotkey: { code: 'Escape' },
      showIntegrationPanel: 'no',
      yandexMusicToken: 123,
    }),
  );
  expect(readPreferences().audio).toMatchObject({ gain: 0, suppression: 'browser', echoCancellation: true });
  expect(readPreferences().micHotkey).toMatchObject({ code: 'F7', ctrl: true, shift: false });
  expect(readPreferences().showIntegrationPanel).toBe(true);
  expect(readPreferences().yandexMusicToken).toBe('');
  savePreferences({ name: 'New name', micHotkey: null });
  expect(readPreferences().name).toBe('New name');
  expect(localStorage.getItem('cord:name')).toBe('New name');
  expect(readPreferences().micHotkey).toBeNull();
});

it('overlay hotkey (E01-B2): unassigned by default, a valid one is kept, a broken one is dropped', () => {
  expect(readPreferences().overlayHotkey).toBeNull();
  const key = { code: 'KeyO', ctrl: true, alt: false, shift: true, meta: false };
  savePreferences({ overlayHotkey: key });
  expect(readPreferences().overlayHotkey).toEqual(key);
  localStorage.setItem('cord:preferences:v1', JSON.stringify({ overlayHotkey: { code: 'Escape' } }));
  expect(readPreferences().overlayHotkey).toBeNull();
});

it('defaults to silent PING display and enabled notifications, then saves both independently', () => {
  expect(readPreferences()).toMatchObject({
    showPing: false,
    notificationSounds: true,
    showIntegrationPanel: true,
    yandexMusicToken: '',
  });
  savePreferences({ showPing: true, notificationSounds: false });
  expect(readPreferences()).toMatchObject({ showPing: true, notificationSounds: false });
  expect(readPreferences()).toMatchObject({
    showIntegrationPanel: true,
    yandexMusicToken: '',
  });
});

/**
 * R14: перетаскивание ползунка громкости не должно на каждом шаге будить оболочку Windows (IPC
 * `preferences.changed`) — ей нужны только PING и сигналы, и только когда они правда поменялись.
 */
it('оболочке — только смена PING и сигналов, громкости её не будят (R14)', () => {
  const postMessage = vi.fn();
  (window as { chrome?: unknown }).chrome = {
    webview: { postMessage, addEventListener: vi.fn(), removeEventListener: vi.fn() },
  };
  try {
    savePreferences({ outputVolume: 40 });
    savePreferences({ soundVolume: 30, audio: { ...readPreferences().audio, gain: 1.2 } });
    expect(postMessage).not.toHaveBeenCalled();
    savePreferences({ notificationSounds: false });
    expect(postMessage).toHaveBeenCalledTimes(1);
    expect(postMessage).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'preferences.changed', showPing: false, notificationSounds: false }),
    );
    savePreferences({ notificationSounds: false, outputVolume: 41 });
    expect(postMessage).toHaveBeenCalledTimes(1);
  } finally {
    delete (window as { chrome?: unknown }).chrome;
  }
});

/**
 * E03: громкость собеседников и «камера уступает показу» — новые ключи той же записи. Запись,
 * сохранённая до них, читается целиком как была: новые поля берут умолчания, старые не теряются.
 */
it('читает запись до E03 без потерь и даёт новым полям безопасные умолчания', () => {
  const before = {
    showPing: true,
    soundVolume: 40,
    micHotkey: { code: 'KeyJ', ctrl: true, alt: false, shift: false, meta: false },
    audio: { suppression: 'rnnoise', echoCancellation: false, autoGainControl: false, gain: 1.5 },
    yandexMusicToken: 'kept-token',
  };
  localStorage.setItem('cord:preferences:v1', JSON.stringify(before));
  expect(readPreferences()).toMatchObject({ ...before, outputVolume: 100 });
  savePreferences({ outputVolume: 35 });
  expect(readPreferences()).toMatchObject({ ...before, outputVolume: 35 });
  localStorage.setItem('cord:preferences:v1', JSON.stringify({ outputVolume: 400 }));
  expect(readPreferences()).toMatchObject({ outputVolume: 100 });
});

it('забывает убранные настройки — режим сети, приём, уступку камеры — без ошибок и без следа (R06/R08)', () => {
  localStorage.setItem(
    'cord:preferences:v1',
    JSON.stringify({ network: 'stable', reception: 'best', cameraYieldsToScreen: true, outputVolume: 50 }),
  );
  const read = readPreferences() as unknown as Record<string, unknown>;
  expect(read.outputVolume).toBe(50);
  expect('network' in read).toBe(false);
  expect('reception' in read).toBe(false);
  expect('cameraYieldsToScreen' in read).toBe(false);
  savePreferences({ outputVolume: 60 });
  const stored = JSON.parse(localStorage.getItem('cord:preferences:v1')!) as Record<string, unknown>;
  expect('network' in stored).toBe(false);
  expect('cameraYieldsToScreen' in stored).toBe(false);
});

/**
 * Приём и отдача — разные решения. Раньше второе задавалось первым: выставил уровень камеры
 * руками, и вместе с ним выключалась адаптация приёма. Теперь у приёма своя память.
 */

it('stores the Yandex token; integrations over the call are always shown (R21: the switch is gone)', () => {
  savePreferences({ showIntegrationPanel: false, yandexMusicToken: 'saved-yandex-token' });
  // Выключенное раньше «Боты справа» не прячет интеграции навсегда: переключателя больше нет.
  expect(readPreferences()).toMatchObject({
    showIntegrationPanel: true,
    yandexMusicToken: 'saved-yandex-token',
  });
});

it('помнит недавние ссылки кинозала — только ссылки на страницы и не больше десяти', () => {
  expect(readPreferences().cinemaLinks).toEqual([]);
  savePreferences({ cinemaLinks: ['https://youtu.be/dQw4w9WgXcQ'] });
  expect(readPreferences().cinemaLinks).toEqual(['https://youtu.be/dQw4w9WgXcQ']);
  const many = Array.from({ length: 14 }, (_, index) => `https://example.com/${index}`);
  localStorage.setItem(
    'cord:preferences:v1',
    JSON.stringify({
      cinemaLinks: ['javascript:alert(1)', 42, `https://example.com/${'a'.repeat(2000)}`, ...many],
    }),
  );
  expect(readPreferences().cinemaLinks).toEqual(many.slice(0, 10));
  localStorage.setItem('cord:preferences:v1', JSON.stringify({ cinemaLinks: 'https://youtu.be/x' }));
  expect(readPreferences().cinemaLinks).toEqual([]);
});

it('помнит прошлый выбор площадки у музыки и кинозала — только имя площадки (T59)', () => {
  expect(readPreferences().lastPlatform).toEqual({});
  savePreferences({ lastPlatform: { music: 'soundcloud', cinema: 'rutube' } });
  expect(readPreferences().lastPlatform).toEqual({ music: 'soundcloud', cinema: 'rutube' });
  localStorage.setItem(
    'cord:preferences:v1',
    JSON.stringify({ lastPlatform: { music: '<script>', cinema: 42, games: 'poker' } }),
  );
  expect(readPreferences().lastPlatform).toEqual({});
  localStorage.setItem('cord:preferences:v1', JSON.stringify({ lastPlatform: 'youtube' }));
  expect(readPreferences().lastPlatform).toEqual({});
});

it('показ помнит режим и превью (R95/R80/Р-84): запись без режима — не выбор, превью есть, уровень без них их не стирает — клиент для Windows', () => {
  asDesktop();
  localStorage.setItem('cord:preferences:v1', JSON.stringify({ screen: { resolution: 1080, fps: 30 } }));
  expect(readPreferences().screen).toMatchObject({ resolution: 1080, fps: 30, preview: true });
  // «Не выбирал режим» ≠ «выбрал Плавность»: в записи режима нет, умолчание решает `modeOf`.
  expect(readPreferences().screen.mode).toBeUndefined();
  expect(modeOf(readPreferences().screen)).toBe('sharp');
  savePreferences({ screen: { resolution: 1080, fps: 30, mode: 'smooth', preview: false } });
  expect(readPreferences().screen).toMatchObject({ mode: 'smooth', preview: false });
  // Ряд качества знает только кадр и частоту — режим и превью остаются.
  savePreferences({ screen: { resolution: 720, fps: 60 } });
  expect(readPreferences().screen).toMatchObject({
    resolution: 720,
    fps: 30,
    mode: 'smooth',
    preview: false,
  });
  // Правка без режима не дописывает его в запись: «не выбирал» сохраняется как «не выбирал».
  localStorage.setItem('cord:preferences:v1', JSON.stringify({ screen: { resolution: 1080, fps: 30 } }));
  savePreferences({ screen: { resolution: 720, fps: 30 } });
  expect(JSON.parse(localStorage.getItem('cord:preferences:v1')!).screen).not.toHaveProperty('mode');
  localStorage.setItem(
    'cord:preferences:v1',
    JSON.stringify({ screen: { resolution: 1080, fps: 30, mode: 'blurry' } }),
  );
  expect(readPreferences().screen.mode).toBeUndefined();
});

it('режим показа, записанный до 1.1.4, — не выбор: прежний код дописывал «Плавность» всем (R184) — клиент для Windows', () => {
  asDesktop();
  // Так лежит запись у любого, кто до 1.1.4 сохранял хоть одну настройку: режим без отметки выбора.
  localStorage.setItem(
    'cord:preferences:v1',
    JSON.stringify({ screen: { resolution: 1080, fps: 30, mode: 'smooth' } }),
  );
  expect(readPreferences().screen.mode).toBeUndefined();
  expect(modeOf(readPreferences().screen)).toBe('sharp');
  // Любая правка настроек дочищает запись.
  savePreferences({ layout: 'speaker' });
  expect(JSON.parse(localStorage.getItem('cord:preferences:v1')!).screen).not.toHaveProperty('mode');
  // Выбор с 1.1.4 помнится — и переживает правку уровня и чтение записи, пришедшей от оболочки.
  savePreferences({ screen: { resolution: 1080, fps: 30, mode: 'smooth' } });
  savePreferences({ screen: { resolution: 720, fps: 60 } });
  expect(readPreferences().screen).toMatchObject({ resolution: 720, fps: 30, mode: 'smooth' });
  const stored = JSON.parse(localStorage.getItem('cord:preferences:v1')!);
  localStorage.setItem('cord:preferences:v1', JSON.stringify(stored));
  expect(modeOf(readPreferences().screen)).toBe('smooth');
});

it('в браузере показ — 720p или 1080p в «Чёткости»: режим и 1440p из записи не действуют (R185)', () => {
  localStorage.setItem(
    'cord:preferences:v1',
    JSON.stringify({ screen: { resolution: 1440, fps: 60, mode: 'smooth', modeChosen: true } }),
  );
  expect(readPreferences().screen).toMatchObject({ resolution: 1080, preview: true });
  expect(readPreferences().screen.mode).toBeUndefined();
  expect(modeOf(readPreferences().screen)).toBe('sharp');
  savePreferences({ screen: { resolution: 720, fps: 30 } });
  expect(readPreferences().screen.resolution).toBe(720);
  // Тот же выбор в клиенте для Windows действует: ограничение — у места, не у записи.
  localStorage.setItem(
    'cord:preferences:v1',
    JSON.stringify({ screen: { resolution: 1080, fps: 60, mode: 'smooth', modeChosen: true } }),
  );
  asDesktop();
  expect(readPreferences().screen).toMatchObject({ resolution: 1080, fps: 30, mode: 'smooth' });
});

it('показ помнит звук окна показа (R60): старая запись и незнакомое — без звука, правка уровня его не стирает', () => {
  localStorage.setItem('cord:preferences:v1', JSON.stringify({ screen: { resolution: 1080, fps: 30 } }));
  expect(readPreferences().screen.audio).toBe('none');
  savePreferences({ screen: { resolution: 1080, fps: 30, audio: 'app' } });
  expect(readPreferences().screen.audio).toBe('app');
  // Ряд качества в настройках «Видео» о звуке не знает — звук остаётся.
  savePreferences({ screen: { resolution: 720, fps: 60 } });
  expect(readPreferences().screen).toMatchObject({ resolution: 720, audio: 'app' });
  localStorage.setItem(
    'cord:preferences:v1',
    JSON.stringify({ screen: { resolution: 1080, fps: 30, audio: 'loud' } }),
  );
  expect(readPreferences().screen.audio).toBe('none');
});

describe('шумоподавление по умолчанию — «Усиленное», выбор человека не трогается (R145)', () => {
  const key = 'cord:preferences:v1';
  const worklet = () => vi.stubGlobal('AudioWorkletNode', class {});
  const phone = (coarse: boolean) =>
    vi.stubGlobal('matchMedia', (query: string) => ({ matches: coarse && query === '(pointer: coarse)' }));
  afterEach(() => vi.unstubAllGlobals());

  it('новый человек на компьютере — «Усиленное», без отметки выбора', () => {
    worklet();
    phone(false);
    expect(readPreferences().audio).toMatchObject({ suppression: 'rnnoise', suppressionChosen: false });
  });

  it('без AudioWorklet и на телефоне — «Стандартное» (R147)', () => {
    phone(false);
    expect(readPreferences().audio.suppression).toBe('browser');
    worklet();
    phone(true);
    expect(readPreferences().audio.suppression).toBe('browser');
  });

  it('прежняя запись, целиком равная старому умолчанию, — «не выбирал»: получает новое умолчание', () => {
    worklet();
    phone(false);
    localStorage.setItem(
      key,
      JSON.stringify({
        audio: { suppression: 'browser', echoCancellation: true, autoGainControl: true, gain: 1 },
      }),
    );
    expect(readPreferences().audio).toMatchObject({ suppression: 'rnnoise', suppressionChosen: false });
  });

  it('прежняя запись с любым отличием — выбор человека: остаётся как есть', () => {
    worklet();
    phone(false);
    localStorage.setItem(key, JSON.stringify({ audio: { suppression: 'off' } }));
    expect(readPreferences().audio).toMatchObject({ suppression: 'off', suppressionChosen: true });
    localStorage.setItem(key, JSON.stringify({ audio: { suppression: 'browser', gain: 1.4 } }));
    expect(readPreferences().audio).toMatchObject({
      suppression: 'browser',
      suppressionChosen: true,
      gain: 1.4,
    });
  });

  it('выбранное «Стандартное» с отметкой переживает и сохранение других настроек', () => {
    worklet();
    phone(false);
    savePreferences({
      audio: { ...readPreferences().audio, suppression: 'browser', suppressionChosen: true },
    });
    savePreferences({ outputVolume: 40 });
    expect(readPreferences().audio).toMatchObject({ suppression: 'browser', suppressionChosen: true });
  });

  it('невыбранное умолчание не застывает в записи: сохранение других настроек его не закрепляет', () => {
    worklet();
    phone(false);
    savePreferences({ outputVolume: 40 });
    expect(JSON.parse(localStorage.getItem(key)!).audio.suppressionChosen).toBe(false);
    phone(true);
    expect(readPreferences().audio.suppression).toBe('browser');
  });
});

it('«звук встречи»: сочетание — Ctrl+F8 (R199), снятое сочетание помнится (R156)', () => {
  expect(readPreferences()).toMatchObject({
    deafenHotkey: { code: 'F8', ctrl: true, shift: false, alt: false, meta: false },
  });
  savePreferences({ deafenHotkey: null });
  expect(readPreferences()).toMatchObject({ deafenHotkey: null });
  localStorage.setItem('cord:preferences:v1', JSON.stringify({ deafenHotkey: { code: 'Escape' } }));
  expect(readPreferences()).toMatchObject({ deafenHotkey: { code: 'F8' } });
});

it('прежние умолчания, которые человек не менял, переезжают на Ctrl+F7 и Ctrl+F8; своё сочетание остаётся (R199)', () => {
  const was = (code: string) => ({ code, ctrl: true, alt: false, shift: true, meta: false });
  localStorage.setItem(
    'cord:preferences:v1',
    JSON.stringify({ micHotkey: was('KeyM'), deafenHotkey: was('KeyD') }),
  );
  expect(readPreferences()).toMatchObject({ micHotkey: { code: 'F7' }, deafenHotkey: { code: 'F8' } });
  localStorage.setItem(
    'cord:preferences:v1',
    JSON.stringify({ micHotkey: was('KeyK'), deafenHotkey: was('KeyJ') }),
  );
  expect(readPreferences()).toMatchObject({ micHotkey: { code: 'KeyK' }, deafenHotkey: { code: 'KeyJ' } });
});

it('«звук встречи» — не настройка (R161): выключенный в прошлой встрече в настройки не попадает', () => {
  localStorage.setItem('cord:preferences:v1', JSON.stringify({ deafened: true }));
  expect(readPreferences()).not.toHaveProperty('deafened');
  savePreferences({ soundVolume: 50 });
  expect(JSON.parse(localStorage.getItem('cord:preferences:v1')!)).not.toHaveProperty('deafened');
});

describe('лента игры у покерного стола — только по выбору (20.12.2026)', () => {
  const key = 'cord:preferences:v1';

  it('новый человек — без ленты, подсказки остаются', () => {
    expect(readPreferences()).toMatchObject({ pokerFeed: false, pokerFeedChosen: false, pokerHints: true });
  });

  it('прежняя запись с `pokerFeed: true` без отметки — не выбор: прежние версии дописывали его всем', () => {
    localStorage.setItem(key, JSON.stringify({ pokerFeed: true, pokerHints: false }));
    expect(readPreferences()).toMatchObject({ pokerFeed: false, pokerFeedChosen: false, pokerHints: false });
  });

  it('включённая в «Настройках игры» лента помнится и переживает сохранение других настроек', () => {
    savePreferences({ ...readPreferences(), pokerFeed: true, pokerFeedChosen: true });
    savePreferences({ outputVolume: 40 });
    expect(readPreferences()).toMatchObject({ pokerFeed: true, pokerFeedChosen: true });
    // Выключенная после выбора — выключена, отметка остаётся.
    savePreferences({ ...readPreferences(), pokerFeed: false, pokerFeedChosen: true });
    expect(readPreferences()).toMatchObject({ pokerFeed: false, pokerFeedChosen: true });
  });

  it('невыбранное умолчание не застывает: сохранение других настроек не включает ленту', () => {
    localStorage.setItem(key, JSON.stringify({ pokerFeed: true }));
    savePreferences({ outputVolume: 40 });
    expect(JSON.parse(localStorage.getItem(key)!)).toMatchObject({
      pokerFeed: false,
      pokerFeedChosen: false,
    });
    expect(readPreferences().pokerFeed).toBe(false);
  });
});
