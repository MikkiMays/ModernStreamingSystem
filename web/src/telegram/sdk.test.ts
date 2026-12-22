import { emitEvent, miniApp, mockTelegramEnv, retrieveRawInitData } from '@tma.js/sdk';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { LOOK_KEY } from './look';
import { performanceClass, startTelegram, telegramBridge } from './sdk';

const RAW =
  'auth_date=1760000000&hash=89d6079ad6762351f38c6dbbc41bb53048019256a9443988af7a48bcad16ba31' +
  '&signature=6fbdaab833d39f54518bd5c3eb3f511d035e68cb' +
  '&user=%7B%22id%22%3A5%2C%22first_name%22%3A%22Ivan%22%7D&start_param=bLink&chat_type=supergroup' +
  '&chat_instance=-42';

/**
 * Что Mini App говорит Telegram при запуске — через подменённый мост SDK (`mockTelegramEnv`), без
 * настоящего клиента. Ответы клиента на запросы зон и окна приходят событиями, как у Telegram.
 */
function launch(
  platform: string,
  data = RAW,
  version = '9.1',
  /** Облако Telegram (`CloudStorage`): что в нём лежит; `null` — клиент на запросы облака не отвечает. */
  cloud: Record<string, string> | null = null,
) {
  const calls: { name: string; params: unknown }[] = [];
  mockTelegramEnv({
    resetPostMessage: true,
    launchParams: {
      tgWebAppPlatform: platform,
      tgWebAppVersion: version,
      tgWebAppData: data,
      tgWebAppStartParam: 'bLink',
      tgWebAppThemeParams: { bg_color: '#212d3b', text_color: '#ffffff', button_color: '#2481cc' },
    },
    onEvent: (event) => {
      calls.push(event);
      const reply = () => {
        if (event.name === 'web_app_request_viewport')
          emitEvent('viewport_changed', {
            height: 800,
            width: 390,
            is_expanded: true,
            is_state_stable: true,
          });
        if (event.name === 'web_app_request_safe_area')
          emitEvent('safe_area_changed', { top: 47, bottom: 34, left: 0, right: 0 });
        if (event.name === 'web_app_request_content_safe_area')
          emitEvent('content_safe_area_changed', { top: 46, bottom: 0, left: 0, right: 0 });
        if (event.name === 'web_app_request_fullscreen')
          emitEvent('fullscreen_changed', { is_fullscreen: true });
        if (event.name === 'web_app_invoke_custom_method' && cloud) {
          const { req_id, method, params } = event.params as {
            req_id: string;
            method: string;
            params: { keys?: string[]; key?: string; value?: string };
          };
          if (method === 'getStorageValues')
            emitEvent('custom_method_invoked', {
              req_id,
              result: Object.fromEntries((params.keys ?? []).map((key) => [key, cloud[key] ?? ''])),
            });
          if (method === 'saveStorageValue') {
            cloud[params.key!] = params.value!;
            emitEvent('custom_method_invoked', { req_id, result: true });
          }
        }
      };
      setTimeout(reply, 0);
    },
  });
  return calls;
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 50));

/** Параметры запуска — в адресе, как их кладёт Telegram (`#tgWebAppData=…`); моста при этом может и не быть. */
function launchAddress() {
  const hash = new URLSearchParams({
    tgWebAppData: RAW,
    tgWebAppVersion: '9.1',
    tgWebAppPlatform: 'tdesktop',
    tgWebAppThemeParams: JSON.stringify({ bg_color: '#ffffff', text_color: '#000000' }),
  });
  history.replaceState(null, '', `/tg#${hash.toString()}`);
}

/** Окно для проверки моста: только то, на что смотрит `telegramBridge`. */
const fakeWindow = (extra: Record<string, unknown> = {}) => {
  const win = { ...extra } as Record<string, unknown>;
  win.parent ??= win;
  return win as unknown as Window;
};

/** Свойства окна, которые тест подменяет (мост `external`, рамка), — как были у jsdom. */
const ORIGINAL = Object.fromEntries(
  (['external', 'parent', 'self'] as const).map((key) => [key, Object.getOwnPropertyDescriptor(window, key)]),
);
/** Подменить свойство окна на время теста (`afterEach` вернёт прежнее). */
const replaceOnWindow = (key: keyof typeof ORIGINAL, value: unknown) =>
  Object.defineProperty(window, key, { value, configurable: true });

describe('запуск Mini App (sdk.ts)', () => {
  afterEach(() => {
    sessionStorage.clear();
    localStorage.clear();
    delete document.documentElement.dataset.look;
    delete document.documentElement.dataset.perf;
    document.documentElement.removeAttribute('style');
    history.replaceState(null, '', '/');
    // Мост и рамка, подставленные тестом, — прочь: следующий тест начинает с обычного браузера.
    delete (window as unknown as Record<string, unknown>).TelegramWebviewProxy;
    for (const [key, descriptor] of Object.entries(ORIGINAL))
      if (descriptor) Object.defineProperty(window, key, descriptor);
  });

  it('вне Telegram оболочки нет', () => {
    expect(startTelegram()).toBeNull();
  });

  it('на телефоне: цвета до ready(), свайп выключен, окно развёрнуто, полный экран, зоны в CSS', async () => {
    const calls = launch('ios');
    const shell = startTelegram();
    expect(shell?.initData).toBe(RAW);
    expect(shell?.platform).toBe('ios');
    const names = () => calls.map((call) => call.name);
    expect(names()).toContain('web_app_ready');
    expect(names().indexOf('web_app_set_header_color')).toBeLessThan(names().indexOf('web_app_ready'));
    // Шапка — цвета облика: по умолчанию он фирменный, и у ночной темы Telegram это ночной синий Cord.
    expect(calls).toContainEqual({ name: 'web_app_set_header_color', params: { color: '#0e1428' } });
    expect(calls).toContainEqual({
      name: 'web_app_setup_swipe_behavior',
      params: { allow_vertical_swipe: false },
    });
    expect(document.documentElement.dataset.theme).toBe('dark');
    await settle();
    expect(names()).toContain('web_app_expand');
    expect(names()).toContain('web_app_request_fullscreen');
    expect(document.documentElement.style.getPropertyValue('--tg-inset-top')).toBe('93px');
    expect(document.documentElement.style.getPropertyValue('--tg-inset-bottom')).toBe('34px');
  });

  it('на Desktop полного экрана не просит; «Назад», отклик и подтверждение закрытия — по просьбе', async () => {
    const calls = launch('tdesktop');
    const shell = startTelegram()!;
    await settle();
    expect(calls.map((call) => call.name)).not.toContain('web_app_request_fullscreen');
    shell.back(() => {});
    shell.haptic('success');
    shell.confirmClosing(true);
    shell.back(null);
    expect(calls).toContainEqual({ name: 'web_app_setup_back_button', params: { is_visible: true } });
    expect(calls).toContainEqual({ name: 'web_app_setup_back_button', params: { is_visible: false } });
    expect(calls).toContainEqual({
      name: 'web_app_trigger_haptic_feedback',
      params: { type: 'notification', notification_type: 'success' },
    });
    expect(calls).toContainEqual({
      name: 'web_app_setup_closing_behavior',
      params: { need_confirmation: true },
    });
  });

  // Шаг 5: смена вкладки хаба — лёгкий щелчок выбора, как у переключателей самого Telegram.
  it("haptic('select') — selectionChanged", async () => {
    const calls = launch('ios');
    const shell = startTelegram()!;
    await settle();
    shell.haptic('select');
    expect(calls).toContainEqual({
      name: 'web_app_trigger_haptic_feedback',
      params: { type: 'selection_change' },
    });
  });

  it('зоны: в CSS — и верхняя зона кнопок Telegram отдельно (--tg-content-top)', async () => {
    launch('ios');
    startTelegram();
    await settle();
    expect(document.documentElement.style.getPropertyValue('--tg-content-top')).toBe('46px');
  });

  it('язык человека — из параметров запуска (`user.language_code`); не назван — его нет', () => {
    launch('ios');
    expect(startTelegram()?.language).toBeNull();
    launch(
      'ios',
      RAW.replace(
        '%22first_name%22%3A%22Ivan%22',
        '%22first_name%22%3A%22Ivan%22%2C%22language_code%22%3A%22en%22',
      ),
    );
    expect(startTelegram()?.language).toBe('en');
  });

  /*
    SEC-009: параметры запуска — это просто адрес, их можно вставить в обычный браузер и войти чужим `initData`.
    Настоящий клиент Telegram даёт мост — тот же, по которому его находит официальный `telegram-web-app.js`:
    `TelegramWebviewProxy` (iOS, Android, macOS), `external.notify` (старые Desktop), рамка у Telegram Web.
  */
  it('initData в адресе, моста нет, страница не в рамке — оболочки нет', () => {
    launchAddress();
    // Параметры запуска читаются — прежде этого хватало для входа.
    expect(retrieveRawInitData()).toBe(RAW);
    expect(telegramBridge()).toBeNull();
    // Стили SDK от прежних запусков этого файла — прочь (каждый `init()` ставит свой).
    for (const style of document.querySelectorAll('#telegram-custom-styles')) style.remove();
    expect(startTelegram()).toBeNull();
    // SDK не запускался вовсе: `init()` не ставил своих стилей и не стучался в мост, которого нет.
    expect(document.getElementById('telegram-custom-styles')).toBeNull();
  });

  it('мост приложения (TelegramWebviewProxy) — оболочка есть', () => {
    launch('android');
    expect(telegramBridge()).toBe('webview');
    expect(startTelegram()?.initData).toBe(RAW);
  });

  it('external.notify — оболочка есть, и Telegram слышит её через этот мост', () => {
    launchAddress();
    const notify = vi.fn();
    replaceOnWindow('external', { notify });
    expect(telegramBridge()).toBe('external');
    expect(startTelegram()?.platform).toBe('tdesktop');
    const sent = notify.mock.calls.map(
      ([raw]) => (JSON.parse(String(raw)) as { eventType: string }).eventType,
    );
    expect(sent).toContain('web_app_ready');
  });

  it('в рамке (Telegram Web) — оболочка есть, и Telegram слышит её через рамку', () => {
    launchAddress();
    // Страница в рамке: родитель — другое окно (у jsdom `top` не подменить — SDK узнаёт рамку по `self !== top`).
    const parent = { postMessage: vi.fn() };
    replaceOnWindow('parent', parent);
    replaceOnWindow('self', parent);
    expect(telegramBridge()).toBe('frame');
    expect(startTelegram()?.initData).toBe(RAW);
    const sent = parent.postMessage.mock.calls.map(
      ([raw]) => (JSON.parse(String(raw)) as { eventType: string }).eventType,
    );
    expect(sent).toContain('web_app_ready');
  });

  it('мост — по виду, как у telegram-web-app.js: не функция — не мост', () => {
    expect(telegramBridge(fakeWindow())).toBeNull();
    expect(telegramBridge(fakeWindow({ TelegramWebviewProxy: { postEvent() {} } }))).toBe('webview');
    expect(telegramBridge(fakeWindow({ TelegramWebviewProxy: { postEvent: 'нет' } }))).toBeNull();
    expect(telegramBridge(fakeWindow({ external: { notify() {} } }))).toBe('external');
    // У обычного браузера `window.external` есть, но без `notify`.
    expect(telegramBridge(fakeWindow({ external: { AddSearchProvider() {} } }))).toBeNull();
    expect(telegramBridge(fakeWindow({ parent: {} }))).toBe('frame');
  });

  /*
    Тема встречи беседы — тема Telegram (L2): оболочка говорит её схему и сообщает о смене (ночной режим посреди
    встречи); цвета и `data-theme` к этому моменту уже у корня.
  */
  it('тема — схема Telegram; смена — подписчику, после цветов; отписка — тишина', async () => {
    launch('ios');
    const shell = startTelegram()!;
    expect(shell.theme()).toBe('dark');
    const heard: string[] = [];
    const stop = shell.onTheme((scheme) => heard.push(`${scheme}:${document.documentElement.dataset.theme}`));
    emitEvent('theme_changed', { theme_params: { bg_color: '#ffffff', text_color: '#000000' } });
    await settle();
    expect(shell.theme()).toBe('light');
    expect(heard).toEqual(['light:light']);
    stop();
    emitEvent('theme_changed', { theme_params: { bg_color: '#17212b', text_color: '#f5f5f5' } });
    await settle();
    expect(shell.theme()).toBe('dark');
    expect(heard).toEqual(['light:light']);
  });
  /*
    Шаг 4б, задача 7: сканер QR Telegram — только на телефоне (на Desktop и в Web Telegram его нет), выбор беседы
    (`request_chat`, Mini Apps 9.6) — своим сообщением моста: в `@tma.js/sdk` 3.3.0 этого метода нет. Ссылка `t.me`
    — внутри Telegram (`openTelegramLink`), а не во внешнем браузере.
  */
  it('scanQr на tdesktop отвечает null и сканер не просит', async () => {
    const calls = launch('tdesktop');
    const shell = startTelegram()!;
    await expect(shell.scanQr('Наведите на QR-код')).resolves.toBeNull();
    expect(calls.map((call) => call.name)).not.toContain('web_app_open_scan_qr_popup');
  });

  it('scanQr на телефоне: сканер с подписью; чужой QR пропускает, свой — забирает и закрывает сканер', async () => {
    const calls = launch('ios');
    const shell = startTelegram()!;
    const scanned = shell.scanQr('Наведите на QR-код', (qr) => qr.startsWith('https://t.me/'));
    await settle();
    expect(calls).toContainEqual({
      name: 'web_app_open_scan_qr_popup',
      params: { text: 'Наведите на QR-код' },
    });
    emitEvent('qr_text_received', { data: 'https://example.com/чужой' });
    emitEvent('qr_text_received', { data: 'https://t.me/cord_online_bot?startapp=k1' });
    await expect(scanned).resolves.toBe('https://t.me/cord_online_bot?startapp=k1');
    expect(calls.map((call) => call.name)).toContain('web_app_close_scan_qr_popup');
  });

  it('scanQr: сканер закрыли без кода — null', async () => {
    launch('android');
    const shell = startTelegram()!;
    const scanned = shell.scanQr('Наведите на QR-код');
    await settle();
    emitEvent('scan_qr_popup_closed');
    await expect(scanned).resolves.toBeNull();
  });

  it('requestChat: клиент старше 9.6 — false без сообщения моста', async () => {
    const calls = launch('ios');
    const shell = startTelegram()!;
    await expect(shell.requestChat('btn-1')).resolves.toBe(false);
    expect(calls.map((call) => call.name)).not.toContain('web_app_request_chat');
  });

  it('requestChat: 9.6 — web_app_request_chat с req_id; беседу отдали — true, отказались — false', async () => {
    const calls = launch('ios', RAW, '9.6');
    const shell = startTelegram()!;
    const shared = shell.requestChat('btn-1');
    expect(calls).toContainEqual({ name: 'web_app_request_chat', params: { req_id: 'btn-1' } });
    emitEvent('requested_chat_sent', {});
    await expect(shared).resolves.toBe(true);
    const declined = shell.requestChat('btn-2');
    emitEvent('requested_chat_failed', { error: 'USER_DECLINED' });
    await expect(declined).resolves.toBe(false);
  });

  it('requestChat без моста (обычный браузер) — false', async () => {
    launch('ios', RAW, '9.6');
    const shell = startTelegram()!;
    delete (window as unknown as Record<string, unknown>).TelegramWebviewProxy;
    await expect(shell.requestChat('btn-1')).resolves.toBe(false);
  });

  it('openTelegram — ссылка t.me внутри Telegram (web_app_open_tg_link), не во внешнем браузере', async () => {
    const calls = launch('ios');
    const shell = startTelegram()!;
    shell.openTelegram('https://t.me/cord_online_bot?startgroup=cord&admin=pin_messages+manage_topics');
    expect(calls).toContainEqual({
      name: 'web_app_open_tg_link',
      params: { path_full: '/cord_online_bot?startgroup=cord&admin=pin_messages+manage_topics' },
    });
    expect(calls.map((call) => call.name)).not.toContain('web_app_open_link');
  });
});

/*
  Волна оформления (22.12.2026): облик Mini App — фирменный «Cord» (по умолчанию) или «Как в Telegram». Оболочка красит
  страницу и края Telegram (шапка, фон, низ) в цвет облика, помнит выбор на устройстве и в облаке Telegram
  (`CloudStorage`, ключ `look`): новее та запись, что сделана позже.
*/
describe('облик Mini App (sdk.ts)', () => {
  const root = document.documentElement;
  const NIGHT = { bg_color: '#212d3b', text_color: '#ffffff', button_color: '#2481cc' } as const;
  const DAY = { bg_color: '#ffffff', text_color: '#000000' } as const;
  /**
   * Тема клиента на время теста. Состояние SDK — одно на файл (компоненты монтируются один раз), и тема могла
   * остаться от прежнего теста: её называет событие Telegram, как при смене ночного режима на ходу.
   */
  const paint = async (theme: Record<string, `#${string}`> = NIGHT) => {
    emitEvent('theme_changed', { theme_params: theme });
    await settle();
  };
  /** Цвета краёв Telegram, как их знает SDK: шапка, фон под страницей, низ. */
  const edges = () => [miniApp.headerColor(), miniApp.bgColor(), miniApp.bottomBarColor()];

  afterEach(() => {
    sessionStorage.clear();
    localStorage.clear();
    delete root.dataset.look;
    delete root.dataset.perf;
    root.removeAttribute('style');
    history.replaceState(null, '', '/');
    vi.useRealTimers();
  });

  it('по умолчанию — фирменный: гамма Cord в схеме темы Telegram, края Telegram — её фон', async () => {
    launch('ios');
    const shell = startTelegram()!;
    await paint();
    expect(shell.look()).toBe('cord');
    expect(root.dataset.look).toBe('cord');
    expect(root.dataset.theme).toBe('dark');
    expect(root.style.getPropertyValue('--bg')).toBe('#0e1428');
    expect(root.style.getPropertyValue('--poster-to')).toBe('#2b55dd');
    expect(edges()).toEqual(['#0e1428', '#0e1428', '#0e1428']);
    // Первый запуск ничего не записывает: выбора ещё не было.
    expect(localStorage.getItem(LOOK_KEY)).toBeNull();
  });

  it('дневная тема Telegram — дневная гамма Cord; ночной режим включили на ходу — ночная', async () => {
    launch('ios');
    const shell = startTelegram()!;
    await paint(DAY);
    expect(shell.theme()).toBe('light');
    expect(root.dataset.theme).toBe('light');
    expect(root.style.getPropertyValue('--bg')).toBe('#eef2fb');
    expect(edges()).toEqual(['#eef2fb', '#eef2fb', '#eef2fb']);
    await paint(NIGHT);
    expect(shell.theme()).toBe('dark');
    expect(root.style.getPropertyValue('--bg')).toBe('#0e1428');
    expect(edges()).toEqual(['#0e1428', '#0e1428', '#0e1428']);
  });

  it('устройство помнит «Как в Telegram» — страница сразу в теме клиента, переменных плаката нет', async () => {
    localStorage.setItem(LOOK_KEY, 'telegram.1766400000000');
    launch('ios');
    const shell = startTelegram()!;
    // До любого события Telegram: облик известен сразу, первый кадр уже в нём.
    expect(shell.look()).toBe('telegram');
    expect(root.dataset.look).toBe('telegram');
    expect(root.style.getPropertyValue('--poster-to')).toBe('');
    await paint();
    expect(root.style.getPropertyValue('--bg')).toBe('#212d3b');
    expect(edges()).toEqual(['#212d3b', '#212d3b', '#212d3b']);
  });

  it('испорченная запись устройства — облик по умолчанию', () => {
    localStorage.setItem(LOOK_KEY, 'neon.12');
    launch('ios');
    expect(startTelegram()!.look()).toBe('cord');
  });

  it('setLook: перекрашивает страницу и края Telegram, будит подписчиков, пишет на устройство и в облако', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-22T12:00:00Z'));
    const cloud: Record<string, string> = {};
    launch('ios', RAW, '9.1', cloud);
    const shell = startTelegram()!;
    await paint();
    const heard: string[] = [];
    const off = shell.onLook((look) => heard.push(look));
    shell.setLook('telegram');
    expect(shell.look()).toBe('telegram');
    expect(root.dataset.look).toBe('telegram');
    expect(root.style.getPropertyValue('--bg')).toBe('#212d3b');
    // Гамма Cord снята целиком: переменных плаката у «Как в Telegram» нет — лист становится поверхностью темы.
    expect(root.style.getPropertyValue('--poster-from')).toBe('');
    expect(edges()).toEqual(['#212d3b', '#212d3b', '#212d3b']);
    expect(heard).toEqual(['telegram']);
    const written = `telegram.${Date.parse('2026-12-22T12:00:00Z')}`;
    expect(localStorage.getItem(LOOK_KEY)).toBe(written);
    await settle();
    expect(cloud).toEqual({ look: written });
    // Тот же облик ещё раз — перекраски и оповещения нет.
    shell.setLook('telegram');
    expect(heard).toEqual(['telegram']);
    off();
    shell.setLook('cord');
    expect(heard).toEqual(['telegram']);
    expect(root.dataset.look).toBe('cord');
    expect(root.style.getPropertyValue('--bg')).toBe('#0e1428');
    expect(edges()).toEqual(['#0e1428', '#0e1428', '#0e1428']);
    // Профиль устройства Cord Mini App не заводит — и выбор облика его не заводит.
    expect(Object.keys(localStorage)).toEqual([LOOK_KEY]);
  });

  it('в облаке запись новее, чем на устройстве, — берётся она: облик выбран на другом устройстве', async () => {
    localStorage.setItem(LOOK_KEY, 'cord.1766400000000');
    launch('ios', RAW, '9.1', { look: 'telegram.1766400009999' });
    const shell = startTelegram()!;
    const heard: string[] = [];
    shell.onLook((look) => heard.push(look));
    // Пока облако не ответило — облик устройства.
    expect(shell.look()).toBe('cord');
    await paint();
    expect(shell.look()).toBe('telegram');
    expect(heard).toEqual(['telegram']);
    expect(root.dataset.look).toBe('telegram');
    expect(edges()).toEqual(['#212d3b', '#212d3b', '#212d3b']);
    expect(localStorage.getItem(LOOK_KEY)).toBe('telegram.1766400009999');
  });

  it('в облаке запись старее или чужая — остаётся выбор устройства', async () => {
    localStorage.setItem(LOOK_KEY, 'telegram.1766400009999');
    launch('ios', RAW, '9.1', { look: 'cord.1766400000000' });
    const older = startTelegram()!;
    await settle();
    expect(older.look()).toBe('telegram');
    launch('ios', RAW, '9.1', { look: '<script>' });
    const foreign = startTelegram()!;
    await settle();
    expect(foreign.look()).toBe('telegram');
    expect(localStorage.getItem(LOOK_KEY)).toBe('telegram.1766400009999');
  });

  it('облако молчит — облик устройства, и выбор человека всё равно применяется', async () => {
    const calls = launch('ios');
    const shell = startTelegram()!;
    await settle();
    // Запись облака спрошена, но клиент не ответил.
    expect(calls.map((call) => call.name)).toContain('web_app_invoke_custom_method');
    expect(shell.look()).toBe('cord');
    shell.setLook('telegram');
    expect(shell.look()).toBe('telegram');
    expect(root.dataset.look).toBe('telegram');
  });

  it('класс устройства Android — из User-Agent клиента; не Android или не назван — null', () => {
    const android = (level: string) =>
      `Mozilla/5.0 (Linux; Android 14) Chrome/120 Mobile Safari/537.36 Telegram-Android/11.3.3 (Xiaomi Redmi 9A; Android 14; SDK 34; ${level})`;
    expect(performanceClass(android('LOW'))).toBe('low');
    expect(performanceClass(android('AVERAGE'))).toBe('average');
    expect(performanceClass(android('HIGH'))).toBe('high');
    expect(
      performanceClass('Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) Safari/604.1'),
    ).toBeNull();
    expect(performanceClass('Mozilla/5.0 (Linux; Android 14) Telegram-Android/11.3.3')).toBeNull();
  });
});
