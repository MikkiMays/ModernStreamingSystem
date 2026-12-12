import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiError } from '../api/client';
import { TelegramApi } from './api';

/*
  Клиент службы Telegram (шаг 3, `services/telegram/internal/api`): `initData` — только в `session`, дальше —
  сессия службы, и она живёт только в памяти страницы. Профиль устройства к службе не уходит.
*/
const INIT = 'auth_date=1&hash=x&start_param=pAAAA';
const welcome = {
  session: 'session-token',
  user: { name: 'Иван', language: 'ru' },
  place: { id: 'pAAAA', chatTitle: 'ДОТА', topicName: 'Север' },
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
afterEach(() => vi.unstubAllGlobals());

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
    await expect(api.createMeeting('Север')).resolves.toEqual(admission);
    expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([
      '/api/v1/telegram/app/session',
      '/api/v1/telegram/app/enter',
      '/api/v1/telegram/app/places/current/meeting',
    ]);
    expect(headers(1).Authorization).toBe('Session session-token');
    expect(JSON.parse(String(fetchMock.mock.calls[1]![1]?.body))).toEqual({
      leave: '11111111-2222-3333-4444-555555555555',
    });
    expect(JSON.parse(String(fetchMock.mock.calls[2]![1]?.body))).toEqual({ title: 'Север' });
    for (const index of [0, 1, 2]) expect(Object.keys(headers(index))).not.toContain('X-Cord-Profile');
    expect(localStorage.getItem('cord:profile:v1')).toBeNull();
  });

  it('сессия кончилась (TG_SESSION) — новая по тому же initData и один повтор', async () => {
    const expired = { code: 'TG_SESSION', detail: 'Сеанс Cord в Telegram закончился' };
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
});
