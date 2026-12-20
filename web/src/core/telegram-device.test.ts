import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  announceDeviceSignIn,
  deviceApi,
  deviceCodeFromAddress,
  deviceLoginHere,
  heldDeviceCode,
  holdDeviceCode,
  onDeviceSignIn,
} from './telegram-device';

/*
  Вход через Telegram в приложениях по коду устройства (шаг 6.1): клиент службы — те же правила, что у аккаунта сайта
  (`X-Cord-Web: 1`, слово клиента, cookie того же источника), — и отметки страницы `/device`: код из адреса уходит в
  хранилище вкладки на время входа через Telegram и из адреса убирается.
*/
const kind = vi.hoisted(() => ({ value: 'desktop' as 'web' | 'desktop' | 'android' | 'telegram' }));
vi.mock('./client-kind', () => ({
  CLIENT_HEADER: 'X-Cord-Client',
  clientKind: () => kind.value,
  clientHeaders: () => ({ 'X-Cord-Client': kind.value }),
}));

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
const fetchMock = vi.fn<(url: string, init?: RequestInit) => Promise<Response>>();
const call = (index = 0) => {
  const [url, init] = fetchMock.mock.calls[index]!;
  return {
    url,
    method: init?.method ?? 'GET',
    headers: (init?.headers ?? {}) as Record<string, string>,
    body: init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : undefined,
    init,
  };
};
const SECRET = 'S'.repeat(43);
const LINK_CODE = 'd' + 'A'.repeat(22);

beforeEach(() => {
  kind.value = 'desktop';
  sessionStorage.clear();
  history.replaceState(null, '', '/');
  fetchMock.mockReset();
  vi.stubGlobal('fetch', fetchMock);
});
afterEach(() => vi.unstubAllGlobals());

describe('клиент входа по коду', () => {
  it('ручки и тела: выдача, опрос, отмена, спрос и решение', async () => {
    fetchMock.mockImplementation(async (url) =>
      url.endsWith('/device') || url.endsWith('/poll') || url.endsWith('/look')
        ? json({ status: 'pending' })
        : new Response(null, { status: 204 }),
    );
    await deviceApi.start();
    await deviceApi.poll(SECRET);
    await deviceApi.cancel(SECRET);
    await deviceApi.look('ABCD-EFGH');
    await deviceApi.confirm(LINK_CODE, true);
    await deviceApi.confirm('ABCD-EFGH', false);
    const base = '/api/v1/telegram/web/device';
    expect(fetchMock.mock.calls.map((_, i) => `${call(i).method} ${call(i).url}`)).toEqual([
      `POST ${base}`,
      `POST ${base}/poll`,
      `POST ${base}/cancel`,
      `POST ${base}/look`,
      `POST ${base}/confirm`,
      `POST ${base}/confirm`,
    ]);
    expect(call(0).body).toEqual({});
    expect(call(1).body).toEqual({ device: SECRET });
    expect(call(2).body).toEqual({ device: SECRET });
    expect(call(3).body).toEqual({ code: 'ABCD-EFGH' });
    expect(call(4).body).toEqual({ code: LINK_CODE, approve: true });
    expect(call(5).body).toEqual({ code: 'ABCD-EFGH', approve: false });
    for (const [i] of fetchMock.mock.calls.entries()) {
      expect(call(i).headers['X-Cord-Web']).toBe('1');
      expect(call(i).headers['X-Cord-Client']).toBe('desktop');
      expect(call(i).init?.credentials).toBe('same-origin');
    }
  });

  it('опрос отменяется вместе с окном: сигнал вызывающего доходит до запроса', async () => {
    fetchMock.mockImplementation(
      (_url, init) =>
        new Promise((_resolve, reject) =>
          init?.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError'))),
        ),
    );
    const stop = new AbortController();
    const asked = deviceApi.poll(SECRET, stop.signal);
    stop.abort();
    await expect(asked).rejects.toBeTruthy();
  });

  it('вход по коду — только в приложениях Windows и Android', () => {
    for (const [value, here] of [
      ['desktop', true],
      ['android', true],
      ['web', false],
      ['telegram', false],
    ] as const) {
      kind.value = value;
      expect(deviceLoginHere()).toBe(here);
    }
  });
});

describe('страница /device', () => {
  it('код из адреса — в хранилище вкладки и прочь из адреса; прочие параметры остаются', () => {
    history.replaceState(null, '', `/device?code=${LINK_CODE}&tg=ok#x`);
    expect(deviceCodeFromAddress()).toBe(LINK_CODE);
    expect(location.pathname + location.search + location.hash).toBe('/device?tg=ok#x');
    expect(heldDeviceCode()).toBe(LINK_CODE);
    // Второй раз в адресе кода нет — берётся удержанный (возврат от Telegram).
    expect(deviceCodeFromAddress()).toBe(LINK_CODE);
  });

  it('из адреса — только ссылочный код: короткий выбрасывается, а не идёт в вопрос (повторное ревью, H1)', () => {
    history.replaceState(null, '', '/device?code=ABCD-EFGH');
    expect(deviceCodeFromAddress()).toBeNull();
    expect(location.search).toBe('');
    expect(heldDeviceCode()).toBeNull();
    // Удержанный прежде ссылочный код чужой короткий из адреса не подменяет и не стирает.
    holdDeviceCode(LINK_CODE);
    history.replaceState(null, '', '/device?code=abcd%20efgh');
    expect(deviceCodeFromAddress()).toBe(LINK_CODE);
  });

  it('удержанный код можно снять; негодный текст не удерживается', () => {
    holdDeviceCode('ABCD-EFGH');
    expect(heldDeviceCode()).toBe('ABCD-EFGH');
    holdDeviceCode(null);
    expect(heldDeviceCode()).toBeNull();
    history.replaceState(null, '', `/device?code=${'x'.repeat(200)}`);
    expect(deviceCodeFromAddress()).toBeNull();
    expect(location.search).toBe('');
  });
});

describe('итог входа по коду', () => {
  it('приложение вошло — слушатели узнают; отписка работает', () => {
    const heard = vi.fn();
    const stop = onDeviceSignIn(heard);
    announceDeviceSignIn();
    expect(heard).toHaveBeenCalledTimes(1);
    stop();
    announceDeviceSignIn();
    expect(heard).toHaveBeenCalledTimes(1);
  });
});
