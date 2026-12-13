import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiError } from '../api/client';
import { retryAfter, serviceAbsent, TelegramLinkApi } from './telegram-link';

/*
  Панель «Подключить Telegram» говорит со службой Telegram пропуском комнаты создателя (шаг 4б, задача 6;
  ручки — `services/telegram/internal/api/bind.go`): `Authorization: Bearer`, ожидание 15 с. Отказы — как у остальных
  ручек: код службы (`TG_*`) или ядра как есть; 404 вовсе без кода — службы нет (старше веба или не поднята).
*/
const ROOM = '0b7c2f1e-5d4a-4c3b-9a8e-7f6d5c4b3a21';
const json = (body: unknown, status = 200, extra: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', ...extra },
  });
const fetchMock = vi.fn<(url: string, init?: RequestInit) => Promise<Response>>();
const call = (index = 0) => {
  const [url, init] = fetchMock.mock.calls[index]!;
  return {
    url,
    method: init?.method ?? 'GET',
    headers: (init?.headers ?? {}) as Record<string, string>,
    init,
  };
};

beforeEach(() => {
  fetchMock.mockReset();
  vi.stubGlobal('fetch', fetchMock);
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('клиент привязки Telegram', () => {
  const api = new TelegramLinkApi(ROOM, 'room-credential');

  it('пути и методы — ручки службы, пропуск комнаты — заголовком Bearer', async () => {
    fetchMock.mockImplementation(async () => new Response(null, { status: 204 }));
    await api.status();
    await api.issue();
    await api.cancel();
    await api.unbind('pAAAAAAAAAAAAAAAAAAAAAA');
    await api.host();
    await api.unhost();
    const base = `/api/v1/telegram/rooms/${ROOM}`;
    expect(fetchMock.mock.calls.map((_, i) => `${call(i).method} ${call(i).url}`)).toEqual([
      `GET ${base}`,
      `POST ${base}/codes`,
      `DELETE ${base}/code`,
      `DELETE ${base}/places/pAAAAAAAAAAAAAAAAAAAAAA`,
      `POST ${base}/host`,
      `DELETE ${base}/host`,
    ]);
    for (const [i] of fetchMock.mock.calls.entries()) {
      expect(call(i).headers.Authorization).toBe('Bearer room-credential');
      // Тела у этих ручек нет: всё — в пути и в пропуске.
      expect(call(i).init?.body).toBeUndefined();
    }
  });

  it('каталог — без пропуска комнаты; ответ как есть', async () => {
    fetchMock.mockResolvedValue(json({ username: 'cord_online_bot', ready: true }));
    expect(await api.catalog()).toEqual({ username: 'cord_online_bot', ready: true });
    expect(call().url).toBe('/api/v1/telegram/catalog');
    expect(call().headers.Authorization).toBeUndefined();
  });

  it('ожидание — 15 с, а не обычные 8: служба ходит в ядро и в учёт', async () => {
    // Таймер `AbortSignal.timeout` поддельным часам не подчиняется — проверяется заказанный срок.
    const timeout = vi.spyOn(AbortSignal, 'timeout');
    fetchMock.mockImplementation(async () => json({ username: null, ready: false }));
    await api.catalog();
    await api.status();
    await api.issue();
    expect(timeout.mock.calls.map(([ms]) => ms)).toEqual([15_000, 15_000, 15_000]);
    expect(fetchMock.mock.calls.every(([, init]) => init?.signal instanceof AbortSignal)).toBe(true);
    timeout.mockRestore();
  });

  it('опрос можно оборвать своим сигналом (панель закрыли)', async () => {
    fetchMock.mockImplementation(
      (_, init) =>
        new Promise((_, reject) =>
          init!.signal!.addEventListener('abort', () => reject(init!.signal!.reason)),
        ),
    );
    const stop = new AbortController();
    const pending = api.status(stop.signal).catch((error: unknown) => error);
    stop.abort();
    expect(call().init?.signal?.aborted).toBe(true);
    await pending;
  });

  it('ответы службы — разобраны: код, ссылки, срок, опрос; состояние привязки', async () => {
    const code = {
      code: 'K7M4-QX9P',
      link: 'https://t.me/cord_online_bot?startapp=kAAAAAAAAAAAAAAAAAAAAAA&mode=fullscreen',
      startgroup: 'https://t.me/cord_online_bot?startgroup=kAAAAAAAAAAAAAAAAAAAAAA&admin=pin_messages',
      expiresAt: '2026-12-13T12:10:00Z',
      interval: 3,
    };
    const status = {
      place: { id: 'pB', chatTitle: 'Игры', topicName: 'ДОТА', topic: true, picture: null, emoji: null },
      bound: { by: { name: 'Иван', username: 'ivan' }, at: '2026-12-13T12:01:00Z', method: 'code' },
      host: 'off',
      code: null,
    };
    fetchMock.mockResolvedValueOnce(json(code)).mockResolvedValueOnce(json(status));
    expect(await api.issue()).toEqual(code);
    expect(await api.status()).toEqual(status);
  });

  it('отказ службы или ядра — ApiError с его кодом; 429 — ещё и сколько ждать (Retry-After)', async () => {
    fetchMock
      .mockResolvedValueOnce(
        json({ code: 'TG_ALREADY_BOUND', detail: 'У этой беседы уже есть встреча' }, 409),
      )
      .mockResolvedValueOnce(
        json({ code: 'TG_RATE_LIMIT', detail: 'Слишком часто. Попробуйте чуть позже' }, 429, {
          'Retry-After': '7',
        }),
      )
      .mockResolvedValueOnce(json({ code: 'NOT_OWNER', detail: 'Только создатель встречи' }, 403))
      .mockResolvedValueOnce(json({ code: 'HOST_UNAVAILABLE', detail: 'Вход организатором…' }, 409));
    const bound = await api.issue().catch((error: unknown) => error);
    expect(bound).toBeInstanceOf(ApiError);
    expect(bound).toMatchObject({ status: 409, code: 'TG_ALREADY_BOUND' });
    expect(retryAfter(bound)).toBeNull();
    const limited = await api.status().catch((error: unknown) => error);
    expect(limited).toMatchObject({ status: 429, code: 'TG_RATE_LIMIT' });
    expect(retryAfter(limited)).toBe(7);
    expect(await api.status().catch((error: unknown) => error)).toMatchObject({
      status: 403,
      code: 'NOT_OWNER',
    });
    expect(await api.unhost().catch((error: unknown) => error)).toMatchObject({
      status: 409,
      code: 'HOST_UNAVAILABLE',
    });
  });

  it('404 без кода — службы нет: каталог — null, остальное — «Cord в Telegram сейчас недоступен»', async () => {
    fetchMock.mockImplementation(async () => new Response('404 page not found', { status: 404 }));
    expect(await api.catalog()).toBeNull();
    const absent = await api.status().catch((error: unknown) => error);
    expect(absent).toMatchObject({ status: 503, code: 'TG_OFF' });
    expect((absent as Error).message).toBe('Cord в Telegram сейчас недоступен. Попробуйте позже');
  });

  it('404 с кодом — не «службы нет»: встречи нет (ядро) и код не подошёл (служба) — как есть', async () => {
    fetchMock.mockResolvedValueOnce(json({ code: 'ROOM_NOT_FOUND', detail: 'Встреча не найдена' }, 404));
    const gone = await api.status().catch((error: unknown) => error);
    expect(gone).toMatchObject({ status: 404, code: 'ROOM_NOT_FOUND' });
    expect(serviceAbsent(gone)).toBe(false);
    expect(
      serviceAbsent(new ApiError(404, 'TG_NO_MEETING', 'Встречи пока нет', { code: 'TG_NO_MEETING' })),
    ).toBe(false);
    expect(serviceAbsent(new ApiError(404, 'REQUEST_FAILED', '404', {}))).toBe(true);
  });

  it('номер встречи и место — в пути целиком закодированы', async () => {
    fetchMock.mockImplementation(async () => new Response(null, { status: 204 }));
    await new TelegramLinkApi('a/b', 'c').unbind('p?x');
    expect(call().url).toBe('/api/v1/telegram/rooms/a%2Fb/places/p%3Fx');
  });
});
