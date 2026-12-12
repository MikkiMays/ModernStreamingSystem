import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { failureText, resetFailures } from '../core/failure';
import { installMediaAccess, TELEGRAM_WEB } from './media-access';

/*
  Камера и микрофон в Telegram Web (A и K): Mini App там — iframe, и доступ к устройствам держит клиент.
  Тест поднимает настоящий iframe jsdom: клиент — его окно-родитель (`host`; у vitest это не глобальный
  `window`, а окно jsdom), сообщения клиента приходят событием `message` с источником-родителем, запросы
  Mini App — `postMessage` родителю.
*/

interface Posted {
  eventType: string;
  eventData?: unknown;
}

let frame: HTMLIFrameElement;
let scope: Window;
let host: Window;
let native: ReturnType<typeof vi.fn>;
let nativeQuery: ReturnType<typeof vi.fn>;
let posted: { message: Posted; origin: unknown }[];
const stream = { id: 'stream' } as unknown as MediaStream;

/** Окно Mini App: `inFrame` — iframe с родителем, иначе — само окно теста (приложения Telegram, браузер). */
function open(inFrame = true) {
  frame = document.createElement('iframe');
  document.body.append(frame);
  scope = inFrame ? frame.contentWindow! : window;
  host = scope.parent;
  native = vi.fn().mockResolvedValue(stream);
  nativeQuery = vi.fn().mockResolvedValue({ state: 'granted', name: 'geolocation' });
  Object.defineProperty(scope.navigator, 'mediaDevices', {
    configurable: true,
    value: { getUserMedia: native },
  });
  Object.defineProperty(scope.navigator, 'permissions', {
    configurable: true,
    value: { query: nativeQuery },
  });
  posted = [];
  vi.spyOn(host, 'postMessage').mockImplementation(((message: string, origin: unknown) => {
    posted.push({ message: JSON.parse(message) as Posted, origin });
  }) as typeof host.postMessage);
}

/** Событие клиента Telegram Web: от родителя, с его адреса. */
function client(
  eventType: string,
  eventData?: unknown,
  from: { source?: Window | null; origin?: string } = {},
) {
  scope.dispatchEvent(
    new MessageEvent('message', {
      data: JSON.stringify({ eventType, eventData }),
      source: 'source' in from ? from.source : host,
      origin: from.origin ?? TELEGRAM_WEB,
    }),
  );
}

const requests = () =>
  posted
    .filter((item) => item.message.eventType === 'web_app_request_media_access')
    .map((item) => item.message);
const media = () => scope.navigator.mediaDevices;
/** Дать отработать цепочкам обещаний подмены. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

beforeEach(() => {
  resetFailures();
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => {
  vi.restoreAllMocks();
  frame.remove();
  for (const name of ['mediaDevices', 'permissions']) Reflect.deleteProperty(window.navigator, name);
  Reflect.deleteProperty(window, 'TelegramWebviewProxy');
});

describe('где подмена ставится', () => {
  it('не iframe (приложения Telegram, браузер) — ничего не меняется и клиенту ничего не уходит', () => {
    open(false);
    expect(installMediaAccess(scope)).toBe(false);
    expect(media().getUserMedia).toBe(native);
    expect(scope.navigator.permissions.query).toBe(nativeQuery);
    expect(posted).toEqual([]);
  });

  it('iframe с мостом приложения (`TelegramWebviewProxy`) — не Telegram Web, не ставится', () => {
    open();
    Object.defineProperty(scope, 'TelegramWebviewProxy', { configurable: true, value: { postEvent() {} } });
    expect(installMediaAccess(scope)).toBe(false);
    expect(media().getUserMedia).toBe(native);
    expect(posted).toEqual([]);
  });

  it('браузер без `getUserMedia` — подменять нечего', () => {
    open();
    Object.defineProperty(scope.navigator, 'mediaDevices', { configurable: true, value: undefined });
    expect(installMediaAccess(scope)).toBe(false);
    expect(posted).toEqual([]);
  });

  it('iframe Telegram Web — подмена стоит, клиент спрошен: `web_app_check_media_access` на адрес Telegram Web', () => {
    open();
    expect(installMediaAccess(scope)).toBe(true);
    expect(media().getUserMedia).not.toBe(native);
    expect(posted).toEqual([
      {
        message: { eventType: 'web_app_check_media_access', eventData: { shim_installed: true } },
        origin: 'https://web.telegram.org',
      },
    ]);
  });
});

describe('пока клиент не сказал, что доступ держит он', () => {
  it('ответа нет или `supported` нет — `getUserMedia` идёт в браузер как раньше', async () => {
    open();
    installMediaAccess(scope);
    await expect(media().getUserMedia({ audio: true })).resolves.toBe(stream);
    client('media_access_checked', { supported: false, microphone: 'denied' });
    await expect(media().getUserMedia({ audio: true })).resolves.toBe(stream);
    expect(native).toHaveBeenCalledTimes(2);
    expect(requests()).toEqual([]);
  });

  it('`media_access_requested` и `media_access_changed` до `supported` — не в счёт', async () => {
    open();
    installMediaAccess(scope);
    client('media_access_requested', { microphone: 'denied' });
    client('media_access_changed', { microphone: 'denied' });
    await expect(media().getUserMedia({ audio: true })).resolves.toBe(stream);
  });

  it('сообщение не от родителя, с чужого адреса или не по протоколу — не в счёт', async () => {
    open();
    installMediaAccess(scope);
    const denied = { supported: true, microphone: 'denied' };
    client('media_access_checked', denied, { source: scope });
    client('media_access_checked', denied, { source: null });
    client('media_access_checked', denied, { origin: 'https://web.telegram.org.example' });
    scope.dispatchEvent(new MessageEvent('message', { data: 'не JSON', source: host, origin: TELEGRAM_WEB }));
    scope.dispatchEvent(
      new MessageEvent('message', { data: { eventType: 'x' }, source: host, origin: TELEGRAM_WEB }),
    );
    scope.dispatchEvent(new MessageEvent('message', { data: 'null', source: host, origin: TELEGRAM_WEB }));
    await expect(media().getUserMedia({ audio: true })).resolves.toBe(stream);
  });
});

describe('доступ держит клиент (`supported`)', () => {
  beforeEach(() => {
    open();
    installMediaAccess(scope);
  });

  it('не спрашивали — сначала запрос клиенту, после ответа «выдан» — настоящий `getUserMedia`', async () => {
    client('media_access_checked', { supported: true, camera: 'not_requested', microphone: 'not_requested' });
    const constraints = { audio: { deviceId: 'mic' } };
    const asked = media().getUserMedia(constraints);
    await settle();
    expect(requests()).toEqual([
      { eventType: 'web_app_request_media_access', eventData: { camera: false, microphone: true } },
    ]);
    expect(posted.at(-1)!.origin).toBe(TELEGRAM_WEB);
    // Ответа ещё нет: браузер не тронут.
    expect(native).not.toHaveBeenCalled();
    client('media_access_requested', { camera: 'not_requested', microphone: 'granted' });
    await expect(asked).resolves.toBe(stream);
    expect(native).toHaveBeenCalledTimes(1);
    expect(native).toHaveBeenCalledWith(constraints);
    // Дальше микрофон выдан — без нового запроса.
    await media().getUserMedia({ audio: true });
    expect(requests()).toHaveLength(1);
    expect(native).toHaveBeenCalledTimes(2);
  });

  it('камера и микрофон вместе — один запрос на оба', async () => {
    client('media_access_checked', { supported: true });
    const asked = media().getUserMedia({ audio: true, video: { width: 1280 } });
    await settle();
    expect(requests()[0]!.eventData).toEqual({ camera: true, microphone: true });
    client('media_access_requested', { camera: 'granted', microphone: 'granted' });
    await expect(asked).resolves.toBe(stream);
  });

  it('уже выдан — сразу в браузер, клиента не спрашиваем', async () => {
    client('media_access_checked', { supported: true, camera: 'denied', microphone: 'granted' });
    await expect(media().getUserMedia({ audio: true })).resolves.toBe(stream);
    expect(requests()).toEqual([]);
  });

  it('отказ — `NotAllowedError` без запроса и без `getUserMedia`', async () => {
    client('media_access_checked', { supported: true, camera: 'granted', microphone: 'denied' });
    const error = await media()
      .getUserMedia({ audio: true })
      .catch((reason: unknown) => reason);
    expect(error).toBeInstanceOf(DOMException);
    expect((error as DOMException).name).toBe('NotAllowedError');
    expect(native).not.toHaveBeenCalled();
    expect(requests()).toEqual([]);
    expect(failureText(error, 'microphone')).toBe(
      'Нет доступа к микрофону — разрешите его для Cord в браузере или в настройках системы',
    );
  });

  it('человек отказал в окне клиента — `NotAllowedError`; окно закрыли без ответа — тоже, а не второй запрос', async () => {
    client('media_access_checked', { supported: true });
    const refused = media().getUserMedia({ video: true });
    await settle();
    client('media_access_requested', { camera: 'denied', microphone: 'not_requested' });
    await expect(refused).rejects.toMatchObject({ name: 'NotAllowedError' });
    const dismissed = media().getUserMedia({ audio: true });
    await settle();
    client('media_access_requested', { camera: 'denied', microphone: 'not_requested' });
    await expect(dismissed).rejects.toMatchObject({ name: 'NotAllowedError' });
    expect(requests()).toHaveLength(2);
    expect(native).not.toHaveBeenCalled();
  });

  it('устройства нет — `NotFoundError`, и он главнее отказа по соседнему устройству', async () => {
    client('media_access_checked', { supported: true, camera: 'denied', microphone: 'unavailable' });
    const error = await media()
      .getUserMedia({ audio: true, video: true })
      .catch((reason: unknown) => reason);
    expect((error as DOMException).name).toBe('NotFoundError');
    expect(native).not.toHaveBeenCalled();
    expect(failureText(error, 'microphone')).toBe('Микрофон не найден — проверьте, что он подключён');
  });

  it('доступ выдан, но нужна перезагрузка — `NotAllowedError` и подсказка перезагрузить', async () => {
    client('media_access_checked', { supported: true });
    const asked = media().getUserMedia({ audio: true });
    await settle();
    client('media_access_requested', { microphone: 'granted', reload_required: true });
    const error = await asked.catch((reason: unknown) => reason);
    expect(error).toBeInstanceOf(DOMException);
    expect((error as DOMException).name).toBe('NotAllowedError');
    expect(native).not.toHaveBeenCalled();
    expect(failureText(error, 'microphone')).toBe(
      'Доступ разрешён, но заработает после перезагрузки — закройте Cord в Telegram и откройте его снова',
    );
    // Камеру при этом не выдавали: её отказ — обычный, подсказка о перезагрузке ввела бы в заблуждение.
    client('media_access_changed', { camera: 'denied', microphone: 'granted', reload_required: true });
    const camera = await media()
      .getUserMedia({ video: true })
      .catch((reason: unknown) => reason);
    expect(failureText(camera, 'camera')).toBe(
      'Нет доступа к камере — разрешите его для Cord в браузере или в настройках системы',
    );
  });

  it('два запроса подряд — клиенту уходит один, оба ждут его ответа', async () => {
    client('media_access_checked', { supported: true });
    const first = media().getUserMedia({ audio: true });
    const second = media().getUserMedia({ audio: true });
    await settle();
    expect(requests()).toHaveLength(1);
    client('media_access_requested', { microphone: 'granted' });
    await expect(first).resolves.toBe(stream);
    await expect(second).resolves.toBe(stream);
    expect(requests()).toHaveLength(1);
    expect(native).toHaveBeenCalledTimes(2);
  });

  it('второй запрос о другом устройстве ждёт ответа на первый и спрашивает своё', async () => {
    client('media_access_checked', { supported: true });
    const microphone = media().getUserMedia({ audio: true });
    const camera = media().getUserMedia({ video: true });
    await settle();
    expect(requests().map((item) => item.eventData)).toEqual([{ camera: false, microphone: true }]);
    client('media_access_requested', { microphone: 'granted', camera: 'not_requested' });
    await expect(microphone).resolves.toBe(stream);
    await settle();
    expect(requests().map((item) => item.eventData)).toEqual([
      { camera: false, microphone: true },
      { camera: true, microphone: false },
    ]);
    client('media_access_requested', { microphone: 'granted', camera: 'granted' });
    await expect(camera).resolves.toBe(stream);
  });

  it('клиент сообщил о перемене (`media_access_changed`) — следующий запрос идёт по новому состоянию', async () => {
    client('media_access_checked', { supported: true, microphone: 'granted' });
    client('media_access_changed', { microphone: 'denied' });
    await expect(media().getUserMedia({ audio: true })).rejects.toMatchObject({ name: 'NotAllowedError' });
    // Незнакомое слово состояния прежнее не затирает.
    client('media_access_changed', { microphone: 'granted' });
    client('media_access_changed', { microphone: 'later' });
    await expect(media().getUserMedia({ audio: true })).resolves.toBe(stream);
  });

  it('запрос без камеры и микрофона — в браузер как есть', async () => {
    client('media_access_checked', { supported: true, camera: 'denied', microphone: 'denied' });
    await expect(media().getUserMedia({})).resolves.toBe(stream);
    await expect(media().getUserMedia()).resolves.toBe(stream);
    expect(native).toHaveBeenCalledTimes(2);
  });

  it('отказ самого браузера после выданного доступа доходит как есть', async () => {
    client('media_access_checked', { supported: true, microphone: 'granted' });
    const busy = new DOMException('Could not start audio source', 'NotReadableError');
    native.mockRejectedValueOnce(busy);
    await expect(media().getUserMedia({ audio: true })).rejects.toBe(busy);
  });
});

describe('`permissions.query` камеры и микрофона', () => {
  const query = (name: string) => scope.navigator.permissions.query({ name: name as PermissionName });

  beforeEach(() => {
    open();
    installMediaAccess(scope);
  });

  it('пока доступ не у клиента и для прочих разрешений — ответ браузера', async () => {
    await query('camera');
    client('media_access_checked', { supported: true });
    await query('geolocation');
    expect(nativeQuery).toHaveBeenCalledTimes(2);
    expect(nativeQuery).toHaveBeenLastCalledWith({ name: 'geolocation' });
  });

  it('состояние — от клиента: не спрашивали — `prompt`, отказ и «нет устройства» — `denied`', async () => {
    client('media_access_checked', { supported: true, camera: 'unavailable', microphone: 'not_requested' });
    const camera = await query('camera');
    const microphone = await query('microphone');
    expect(nativeQuery).not.toHaveBeenCalled();
    expect([camera.name, camera.state]).toEqual(['camera', 'denied']);
    expect([microphone.name, microphone.state]).toEqual(['microphone', 'prompt']);
    client('media_access_changed', { camera: 'denied', microphone: 'granted' });
    expect(camera.state).toBe('denied');
    expect(microphone.state).toBe('granted');
  });

  it('перемена состояния — событие `change` и `onchange`; без перемены события нет', async () => {
    client('media_access_checked', { supported: true, microphone: 'not_requested' });
    const status = await query('microphone');
    const heard = vi.fn();
    const on = vi.fn();
    status.addEventListener('change', heard);
    status.onchange = on;
    client('media_access_changed', { microphone: 'not_requested' });
    expect(heard).not.toHaveBeenCalled();
    client('media_access_changed', { microphone: 'denied' });
    expect(heard).toHaveBeenCalledTimes(1);
    expect(on).toHaveBeenCalledTimes(1);
    expect(status.state).toBe('denied');
  });
});
