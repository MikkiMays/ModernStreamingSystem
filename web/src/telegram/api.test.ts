import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiError } from '../api/client';
import { TelegramApi } from './api';

/*
  Клиент службы Telegram (шаг 3, `services/telegram/internal/api`): `initData` — только в `session`, дальше —
  сессия службы, и она живёт только в памяти страницы. Профиль устройства к службе не уходит. Шаг 3.1 (M1):
  `initData` живёт час, а Mini App бывает открыт полдня — экран места обновляется по сессии (`app/place`), и она
  же продлевается.
*/
const INIT = 'auth_date=1&hash=x&start_param=pAAAA';
const welcome = {
  session: 'session-token',
  user: { name: 'Иван', language: 'ru' },
  place: { id: 'pAAAA', chatTitle: 'ДОТА', topicName: 'Север', topic: true },
  role: 'admin',
  meeting: null,
};
const admission = { roomId: 'room', participantId: 'p', credential: 'c', snapshot: {} };
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
const fetchMock = vi.fn<(url: string, init?: RequestInit) => Promise<Response>>();
const headers = (index: number) => (fetchMock.mock.calls[index]![1]?.headers ?? {}) as Record<string, string>;

beforeEach(() => {
  localStorage.clear();
  sessionStorage.clear();
  fetchMock.mockReset();
  vi.stubGlobal('fetch', fetchMock);
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});
const urls = () => fetchMock.mock.calls.map(([url]) => url);
const expired = { code: 'TG_SESSION', detail: 'Сеанс Cord в Telegram закончился' };
const stale = { code: 'TG_INIT_DATA', detail: 'Telegram не подтвердил вход' };

describe('клиент службы Telegram', () => {
  it('сессия — по initData, ответ без токена; токен — только в памяти', async () => {
    fetchMock.mockResolvedValueOnce(json(welcome));
    const api = new TelegramApi(INIT);
    const answer = await api.open();
    expect(answer).toEqual({
      user: welcome.user,
      place: welcome.place,
      role: 'admin',
      meeting: null,
    });
    expect(fetchMock.mock.calls[0]![0]).toBe('/api/v1/telegram/app/session');
    expect(fetchMock.mock.calls[0]![1]?.method).toBe('POST');
    expect(headers(0).Authorization).toBe(`tma ${INIT}`);
    expect(JSON.stringify({ ...localStorage })).not.toContain('session-token');
    expect(JSON.stringify({ ...sessionStorage })).not.toContain('session-token');
  });

  it('вход и создание — с сессией службы, без initData и без профиля устройства', async () => {
    fetchMock
      .mockResolvedValueOnce(json(welcome))
      .mockResolvedValueOnce(json(admission))
      .mockResolvedValueOnce(json(admission));
    const api = new TelegramApi(INIT);
    await api.open();
    await expect(api.enter('11111111-2222-3333-4444-555555555555')).resolves.toEqual(admission);
    await expect(api.createMeeting()).resolves.toEqual(admission);
    expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([
      '/api/v1/telegram/app/session',
      '/api/v1/telegram/app/enter',
      '/api/v1/telegram/app/places/current/meeting',
    ]);
    expect(headers(1).Authorization).toBe('Session session-token');
    expect(JSON.parse(String(fetchMock.mock.calls[1]![1]?.body))).toEqual({
      leave: '11111111-2222-3333-4444-555555555555',
    });
    // Название встречи беседы — название беседы или темы (шаг 4а): его выбирает служба, веб его не шлёт.
    expect(JSON.parse(String(fetchMock.mock.calls[2]![1]?.body))).toEqual({});
    for (const index of [0, 1, 2]) expect(Object.keys(headers(index))).not.toContain('X-Cord-Profile');
    expect(localStorage.getItem('cord:profile:v1')).toBeNull();
  });

  it('создание из другой встречи — только leave, без названия', async () => {
    fetchMock.mockResolvedValueOnce(json(welcome)).mockResolvedValueOnce(json(admission));
    const api = new TelegramApi(INIT);
    await api.open();
    await expect(api.createMeeting('11111111-2222-3333-4444-555555555555')).resolves.toEqual(admission);
    expect(JSON.parse(String(fetchMock.mock.calls[1]![1]?.body))).toEqual({
      leave: '11111111-2222-3333-4444-555555555555',
    });
  });

  it('картинки места и человека (шаг 4а) — как прислала служба: путь или null', async () => {
    const pictured = {
      ...welcome,
      user: { ...welcome.user, avatar: '/api/v1/telegram/media/Ivan0aaaaaaaaaaaaaaaaa' },
      place: {
        ...welcome.place,
        picture: '/api/v1/telegram/media/Chat0aaaaaaaaaaaaaaaaa',
        emoji: null,
      },
    };
    fetchMock.mockResolvedValueOnce(json(pictured));
    const answer = await new TelegramApi(INIT).open();
    expect(answer.user.avatar).toBe('/api/v1/telegram/media/Ivan0aaaaaaaaaaaaaaaaa');
    expect(answer.place?.picture).toBe('/api/v1/telegram/media/Chat0aaaaaaaaaaaaaaaaa');
    expect(answer.place?.emoji).toBeNull();
  });

  it('сессия кончилась (TG_SESSION) — новая по тому же initData и один повтор', async () => {
    fetchMock
      .mockResolvedValueOnce(json(welcome))
      .mockResolvedValueOnce(json(expired, 401))
      .mockResolvedValueOnce(json({ ...welcome, session: 'fresh-token' }))
      .mockResolvedValueOnce(json(admission));
    const api = new TelegramApi(INIT);
    await api.open();
    await expect(api.enter()).resolves.toEqual(admission);
    expect(headers(2).Authorization).toBe(`tma ${INIT}`);
    expect(headers(3).Authorization).toBe('Session fresh-token');
  });

  it('прочие отказы — как есть: код, текст и подробности (ALREADY_IN_MEETING со встречей)', async () => {
    const busy = { code: 'ALREADY_IN_MEETING', detail: 'Вы уже во встрече', roomId: 'other', title: 'Вечер' };
    fetchMock.mockResolvedValueOnce(json(welcome)).mockResolvedValueOnce(json(busy, 409));
    const api = new TelegramApi(INIT);
    await api.open();
    const error = await api.enter().catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ApiError);
    expect(error).toMatchObject({ status: 409, code: 'ALREADY_IN_MEETING', problem: busy });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('второй open() идёт в app/place с сессией, initData не уходит; сессия заменяется новой', async () => {
    fetchMock
      .mockResolvedValueOnce(json(welcome))
      .mockResolvedValueOnce(
        json({ ...welcome, session: 'renewed-token', meeting: { roomId: 'r', title: 'Т' } }),
      )
      .mockResolvedValueOnce(json(admission));
    const api = new TelegramApi(INIT);
    await api.open();
    await expect(api.open()).resolves.toEqual({
      user: welcome.user,
      place: welcome.place,
      role: 'admin',
      meeting: { roomId: 'r', title: 'Т' },
    });
    await api.enter();
    expect(urls()).toEqual([
      '/api/v1/telegram/app/session',
      '/api/v1/telegram/app/place',
      '/api/v1/telegram/app/enter',
    ]);
    expect(fetchMock.mock.calls[1]![1]?.method).toBe('POST');
    expect(headers(1).Authorization).toBe('Session session-token');
    expect(headers(2).Authorization).toBe('Session renewed-token');
    for (const index of [1, 2]) expect(JSON.stringify(fetchMock.mock.calls[index])).not.toContain(INIT);
    expect(JSON.stringify({ ...sessionStorage, ...localStorage })).not.toContain('renewed-token');
  });

  it('app/place: сессия кончилась (TG_SESSION) — app/session по initData вместо неё', async () => {
    fetchMock
      .mockResolvedValueOnce(json(welcome))
      .mockResolvedValueOnce(json(expired, 401))
      .mockResolvedValueOnce(json({ ...welcome, session: 'fresh-token' }))
      .mockResolvedValueOnce(json(admission));
    const api = new TelegramApi(INIT);
    await api.open();
    await expect(api.open()).resolves.toMatchObject({ place: welcome.place });
    await api.enter();
    expect(urls()).toEqual([
      '/api/v1/telegram/app/session',
      '/api/v1/telegram/app/place',
      '/api/v1/telegram/app/session',
      '/api/v1/telegram/app/enter',
    ]);
    expect(headers(2).Authorization).toBe(`tma ${INIT}`);
    expect(headers(3).Authorization).toBe('Session fresh-token');
  });

  it('сессия кончилась и initData устарел — наружу TG_SESSION («Сеанс закончился»), а не «Вход не подтверждён»', async () => {
    fetchMock
      .mockResolvedValueOnce(json(welcome))
      .mockResolvedValueOnce(json(expired, 401))
      .mockResolvedValueOnce(json(stale, 401))
      .mockResolvedValueOnce(json(expired, 401))
      .mockResolvedValueOnce(json(stale, 401));
    const api = new TelegramApi(INIT);
    await api.open();
    // «Проверить снова», «Обновить» — экран места.
    await expect(api.open()).rejects.toMatchObject({ status: 401, code: 'TG_SESSION' });
    // «Войти во встречу», «Вернуться во встречу» — вход.
    await expect(api.enter()).rejects.toMatchObject({ status: 401, code: 'TG_SESSION' });
    expect(urls()).toEqual([
      '/api/v1/telegram/app/session',
      '/api/v1/telegram/app/place',
      '/api/v1/telegram/app/session',
      '/api/v1/telegram/app/enter',
      '/api/v1/telegram/app/session',
    ]);
  });

  it('первое открытие с устаревшим initData — как прежде, TG_INIT_DATA', async () => {
    fetchMock.mockResolvedValueOnce(json(stale, 401));
    await expect(new TelegramApi(INIT).open()).rejects.toMatchObject({ code: 'TG_INIT_DATA' });
  });

  it('app/place 404 без кода службы (служба старше веба) — app/session по initData', async () => {
    fetchMock
      .mockResolvedValueOnce(json(welcome))
      .mockResolvedValueOnce(new Response('404 page not found', { status: 404 }))
      .mockResolvedValueOnce(json({ ...welcome, session: 'fresh-token' }));
    const api = new TelegramApi(INIT);
    await api.open();
    await expect(api.open()).resolves.toMatchObject({ place: welcome.place });
    expect(urls().at(-1)).toBe('/api/v1/telegram/app/session');
    expect(headers(2).Authorization).toBe(`tma ${INIT}`);
  });

  it('отказ службы у app/place — как есть: места нет (404 TG_PLACE_UNKNOWN) — не повод для initData', async () => {
    fetchMock
      .mockResolvedValueOnce(json(welcome))
      .mockResolvedValueOnce(json({ code: 'TG_PLACE_UNKNOWN', detail: 'Такой беседы в Cord нет' }, 404));
    const api = new TelegramApi(INIT);
    await api.open();
    await expect(api.open()).rejects.toMatchObject({ status: 404, code: 'TG_PLACE_UNKNOWN' });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('продление: через 6 часов — один тихий app/place и сессия заменена; через 5 — ни одного', async () => {
    vi.useFakeTimers();
    fetchMock
      .mockResolvedValueOnce(json(welcome))
      .mockResolvedValueOnce(json({ ...welcome, session: 'renewed-token' }))
      .mockResolvedValueOnce(json(admission));
    const api = new TelegramApi(INIT);
    await api.open();
    const stop = api.keepFresh();
    await vi.advanceTimersByTimeAsync(5 * 3600_000);
    // Человек вернулся к Mini App через пять часов — сессии ещё жить и жить.
    document.dispatchEvent(new Event('visibilitychange'));
    await vi.advanceTimersByTimeAsync(0);
    expect(urls()).toEqual(['/api/v1/telegram/app/session']);
    await vi.advanceTimersByTimeAsync(1.5 * 3600_000);
    expect(urls()).toEqual(['/api/v1/telegram/app/session', '/api/v1/telegram/app/place']);
    expect(headers(1).Authorization).toBe('Session session-token');
    // Продлённая — свежая: следующие полчаса и возврат на экран нового продления не просят.
    await vi.advanceTimersByTimeAsync(3600_000);
    document.dispatchEvent(new Event('visibilitychange'));
    await vi.advanceTimersByTimeAsync(0);
    expect(urls()).toHaveLength(2);
    await api.enter();
    expect(headers(2).Authorization).toBe('Session renewed-token');
    stop();
  });

  it('продление: телефон спал дольше 6 часов — app/place при возврате на экран; отказ — тихо', async () => {
    vi.useFakeTimers();
    fetchMock
      .mockResolvedValueOnce(json(welcome))
      .mockResolvedValueOnce(json(expired, 401))
      .mockResolvedValueOnce(json(expired, 401))
      .mockResolvedValueOnce(json({ ...welcome, session: 'fresh-token' }));
    const api = new TelegramApi(INIT);
    await api.open();
    const stop = api.keepFresh();
    // Таймеры спящей страницы стоят — время идёт: часы прыгнули на 13 часов.
    vi.setSystemTime(Date.now() + 13 * 3600_000);
    document.dispatchEvent(new Event('visibilitychange'));
    await vi.advanceTimersByTimeAsync(0);
    expect(urls()).toEqual(['/api/v1/telegram/app/session', '/api/v1/telegram/app/place']);
    // Сессия, от которой служба отказалась, второй раз не продлевается: ни через полчаса, ни при возврате на экран.
    document.dispatchEvent(new Event('visibilitychange'));
    await vi.advanceTimersByTimeAsync(3600_000);
    expect(urls()).toHaveLength(2);
    // Тихое продление не идёт за initData и экрана не меняет: отказ дождётся действия человека.
    await expect(api.open()).resolves.toMatchObject({ place: welcome.place });
    expect(urls().slice(2)).toEqual(['/api/v1/telegram/app/place', '/api/v1/telegram/app/session']);
    stop();
    fetchMock.mockClear();
    vi.setSystemTime(Date.now() + 13 * 3600_000);
    document.dispatchEvent(new Event('visibilitychange'));
    await vi.advanceTimersByTimeAsync(3600_000);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
