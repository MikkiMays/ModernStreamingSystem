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

/*
  Шаг 5: хаб — Mini App, открытый из лички бота (без `start_param`). Сессия хаба — без места; место, открытое из
  хаба, получает свою сессию (`app/place {place}`), и клиент держит обе (Ruling 3): хаб, профиль и вход в место — по
  сессии хаба, вход во встречу и экран места — по сессии места. Иначе новая сессия по `initData` после конца сессии
  места — без места, и повтор входа получил бы `TG_PLACE_UNKNOWN`.
*/
const HUB_INIT = 'auth_date=1&hash=x';
const PLACE = 'pBBBBBBBBBBBBBBBBBBBBBB';
const hubWelcome = (session = 'hub-token') => ({
  session,
  user: { name: 'Иван', language: 'ru' },
  place: null,
  role: null,
  meeting: null,
  hub: true,
});
const placeWelcome = (session = 'place-token') => ({
  ...welcome,
  session,
  place: { ...welcome.place, id: PLACE },
  meeting: { roomId: 'r', title: 'Т' },
});
const hubAnswer = { live: [], places: [], friends: [] };
const me = {
  name: 'Иван Петров',
  username: 'ivan',
  avatar: null,
  avatarOwn: false,
  cordNo: '#CORD-51971',
  invisible: false,
};
const body = (index: number) => {
  const sent = fetchMock.mock.calls[index]![1]?.body;
  return sent === undefined ? undefined : (JSON.parse(String(sent)) as unknown);
};
const method = (index: number) => fetchMock.mock.calls[index]![1]?.method ?? 'GET';

describe('клиент службы Telegram: хаб (шаг 5)', () => {
  it('сессия без места — хаб: ответ несёт hub, токена в ответе нет', async () => {
    fetchMock.mockResolvedValueOnce(json(hubWelcome()));
    const answer = await new TelegramApi(HUB_INIT).open();
    expect(answer).toEqual({
      user: { name: 'Иван', language: 'ru' },
      place: null,
      role: null,
      meeting: null,
      hub: true,
    });
  });

  it('openAt шлёт app/place с {place} и сессией хаба, initData не уходит', async () => {
    fetchMock.mockResolvedValueOnce(json(hubWelcome())).mockResolvedValueOnce(json(placeWelcome()));
    const api = new TelegramApi(HUB_INIT);
    await api.open();
    await expect(api.openAt(PLACE)).resolves.toEqual({
      user: welcome.user,
      place: { ...welcome.place, id: PLACE },
      role: 'admin',
      meeting: { roomId: 'r', title: 'Т' },
    });
    expect(urls()).toEqual(['/api/v1/telegram/app/session', '/api/v1/telegram/app/place']);
    expect(method(1)).toBe('POST');
    expect(headers(1).Authorization).toBe('Session hub-token');
    expect(body(1)).toEqual({ place: PLACE });
    expect(JSON.stringify(fetchMock.mock.calls[1])).not.toContain(HUB_INIT);
    expect(JSON.stringify({ ...sessionStorage, ...localStorage })).not.toContain('place-token');
  });

  it('hub() — GET app/hub с сессией хаба, без тела', async () => {
    fetchMock.mockResolvedValueOnce(json(hubWelcome())).mockResolvedValueOnce(json(hubAnswer));
    const api = new TelegramApi(HUB_INIT);
    await api.open();
    await expect(api.hub()).resolves.toEqual(hubAnswer);
    expect(urls()[1]).toBe('/api/v1/telegram/app/hub');
    expect(method(1)).toBe('GET');
    expect(headers(1).Authorization).toBe('Session hub-token');
    expect(body(1)).toBeUndefined();
  });

  it('TG_SESSION у hub() — новая сессия по initData и один повтор', async () => {
    fetchMock
      .mockResolvedValueOnce(json(hubWelcome()))
      .mockResolvedValueOnce(json(expired, 401))
      .mockResolvedValueOnce(json(hubWelcome('fresh-hub')))
      .mockResolvedValueOnce(json(hubAnswer));
    const api = new TelegramApi(HUB_INIT);
    await api.open();
    await expect(api.hub()).resolves.toEqual(hubAnswer);
    expect(urls()).toEqual([
      '/api/v1/telegram/app/session',
      '/api/v1/telegram/app/hub',
      '/api/v1/telegram/app/session',
      '/api/v1/telegram/app/hub',
    ]);
    expect(headers(2).Authorization).toBe(`tma ${HUB_INIT}`);
    expect(headers(3).Authorization).toBe('Session fresh-hub');
  });

  it('TG_SESSION у hub() и устаревший initData — наружу TG_SESSION, повтора нет', async () => {
    fetchMock
      .mockResolvedValueOnce(json(hubWelcome()))
      .mockResolvedValueOnce(json(expired, 401))
      .mockResolvedValueOnce(json(stale, 401));
    const api = new TelegramApi(HUB_INIT);
    await api.open();
    await expect(api.hub()).rejects.toMatchObject({ status: 401, code: 'TG_SESSION' });
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it('me() — GET app/me; updateMe — PATCH с телом как есть (avatar: null не теряется)', async () => {
    fetchMock
      .mockResolvedValueOnce(json(hubWelcome()))
      .mockResolvedValueOnce(json(me))
      .mockResolvedValueOnce(json({ ...me, invisible: true }));
    const api = new TelegramApi(HUB_INIT);
    await api.open();
    await expect(api.me()).resolves.toEqual(me);
    await expect(api.updateMe({ invisible: true, avatar: null })).resolves.toMatchObject({ invisible: true });
    expect(urls().slice(1)).toEqual(['/api/v1/telegram/app/me', '/api/v1/telegram/app/me']);
    expect(method(1)).toBe('GET');
    expect(method(2)).toBe('PATCH');
    expect(body(2)).toEqual({ invisible: true, avatar: null });
    for (const index of [1, 2]) expect(headers(index).Authorization).toBe('Session hub-token');
  });

  it('eraseMe — DELETE app/me; сессии забыты: следующий запрос идёт по initData', async () => {
    fetchMock
      .mockResolvedValueOnce(json(hubWelcome()))
      .mockResolvedValueOnce(new Response(null, { status: 204 }))
      .mockResolvedValueOnce(json(hubWelcome('after-token')))
      .mockResolvedValueOnce(json(hubAnswer));
    const api = new TelegramApi(HUB_INIT);
    await api.open();
    await expect(api.eraseMe()).resolves.toBeUndefined();
    expect(urls()[1]).toBe('/api/v1/telegram/app/me');
    expect(method(1)).toBe('DELETE');
    expect(headers(1).Authorization).toBe('Session hub-token');
    await api.hub();
    expect(urls().slice(2)).toEqual(['/api/v1/telegram/app/session', '/api/v1/telegram/app/hub']);
    expect(headers(2).Authorization).toBe(`tma ${HUB_INIT}`);
    expect(headers(3).Authorization).toBe('Session after-token');
  });

  /*
    Итоговая проверка шага 5 (I-2): служба стирает данные до 40 с (ядро — до трёх попыток по 8 с), её сервер отвечает
    не дольше 45 с. Обычные 15 с ручек хаба оборвали бы удаление, которое служба доведёт: человек увидел бы «не
    получилось», а данные удалены.
  */
  it('eraseMe ждёт ответа дольше срока сервера службы (45 с), прочие ручки хаба — 15 с', async () => {
    const waits: number[] = [];
    const timeout = AbortSignal.timeout.bind(AbortSignal);
    vi.spyOn(AbortSignal, 'timeout').mockImplementation((ms: number) => {
      waits.push(ms);
      return timeout(ms);
    });
    try {
      fetchMock
        .mockResolvedValueOnce(json(hubWelcome()))
        .mockResolvedValueOnce(json(hubAnswer))
        .mockResolvedValueOnce(json(me))
        .mockResolvedValueOnce(new Response(null, { status: 204 }));
      const api = new TelegramApi(HUB_INIT);
      await api.open();
      await api.hub();
      await api.me();
      await api.eraseMe();
      expect(method(3)).toBe('DELETE');
      const [session, hub, profile, erase] = waits;
      expect([session, hub, profile]).toEqual([15_000, 15_000, 15_000]);
      expect(erase).toBeGreaterThan(45_000);
      // Сигнал удаления — тот, что с этим сроком.
      expect(fetchMock.mock.calls[3]![1]?.signal).toBe(vi.mocked(AbortSignal.timeout).mock.results[3]!.value);
    } finally {
      vi.mocked(AbortSignal.timeout).mockRestore();
    }
  });

  it('eraseMe: служба ответила на 40-й секунде — удаление удалось, а не оборвалось', async () => {
    vi.useFakeTimers();
    // Сигнал удаления срабатывает по своему сроку на поддельных часах: так видно, оборвал бы он ответ службы или нет.
    vi.spyOn(AbortSignal, 'timeout').mockImplementation((ms: number) => {
      const controller = new AbortController();
      setTimeout(() => controller.abort(new DOMException('timeout', 'TimeoutError')), ms);
      return controller.signal;
    });
    try {
      fetchMock.mockResolvedValueOnce(json(hubWelcome())).mockImplementationOnce(
        (_url, init) =>
          new Promise<Response>((resolve, reject) => {
            const answer = setTimeout(() => resolve(new Response(null, { status: 204 })), 40_000);
            init?.signal?.addEventListener('abort', () => {
              clearTimeout(answer);
              reject(init.signal!.reason);
            });
          }),
      );
      const api = new TelegramApi(HUB_INIT);
      await api.open();
      const erased = api.eraseMe();
      const outcome = erased.then(
        () => 'удалено',
        () => 'оборвано',
      );
      await vi.advanceTimersByTimeAsync(40_000);
      await expect(outcome).resolves.toBe('удалено');
    } finally {
      vi.mocked(AbortSignal.timeout).mockRestore();
    }
  });

  /*
    Ruling 3: две сессии. Вход во встречу и экран места — по сессии места; хаб и профиль — по сессии хаба, даже когда
    место открыто: сессия места к хабу отношения не имеет.
  */
  it('место из хаба: вход и экран места — по сессии места, хаб — по сессии хаба', async () => {
    fetchMock
      .mockResolvedValueOnce(json(hubWelcome()))
      .mockResolvedValueOnce(json(placeWelcome()))
      .mockResolvedValueOnce(json(admission))
      .mockResolvedValueOnce(json(placeWelcome('place-renewed')))
      .mockResolvedValueOnce(json(admission))
      .mockResolvedValueOnce(json(hubAnswer));
    const api = new TelegramApi(HUB_INIT);
    await api.open();
    await api.openAt(PLACE);
    await api.enter();
    // «Проверить снова», «Обновить» на экране места — app/place по сессии места, без тела.
    await expect(api.open()).resolves.toMatchObject({ place: { id: PLACE } });
    await api.createMeeting();
    await api.hub();
    expect(urls()).toEqual([
      '/api/v1/telegram/app/session',
      '/api/v1/telegram/app/place',
      '/api/v1/telegram/app/enter',
      '/api/v1/telegram/app/place',
      '/api/v1/telegram/app/places/current/meeting',
      '/api/v1/telegram/app/hub',
    ]);
    expect(headers(2).Authorization).toBe('Session place-token');
    expect(headers(3).Authorization).toBe('Session place-token');
    expect(body(3)).toBeUndefined();
    expect(headers(4).Authorization).toBe('Session place-renewed');
    expect(headers(5).Authorization).toBe('Session hub-token');
  });

  it('место из хаба: сессия места кончилась — новая сессия хаба по initData, снова app/place {place}, один повтор', async () => {
    fetchMock
      .mockResolvedValueOnce(json(hubWelcome()))
      .mockResolvedValueOnce(json(placeWelcome()))
      .mockResolvedValueOnce(json(expired, 401))
      .mockResolvedValueOnce(json(hubWelcome('fresh-hub')))
      .mockResolvedValueOnce(json(placeWelcome('fresh-place')))
      .mockResolvedValueOnce(json(admission))
      .mockResolvedValueOnce(json(hubAnswer));
    const api = new TelegramApi(HUB_INIT);
    await api.open();
    await api.openAt(PLACE);
    await expect(api.enter()).resolves.toEqual(admission);
    expect(urls()).toEqual([
      '/api/v1/telegram/app/session',
      '/api/v1/telegram/app/place',
      '/api/v1/telegram/app/enter',
      '/api/v1/telegram/app/session',
      '/api/v1/telegram/app/place',
      '/api/v1/telegram/app/enter',
    ]);
    expect(headers(3).Authorization).toBe(`tma ${HUB_INIT}`);
    expect(headers(4).Authorization).toBe('Session fresh-hub');
    expect(body(4)).toEqual({ place: PLACE });
    expect(headers(5).Authorization).toBe('Session fresh-place');
    // Новая сессия хаба — и для хаба.
    await api.hub();
    expect(headers(6).Authorization).toBe('Session fresh-hub');
  });

  it('экран места из хаба: сессия места кончилась — open() снова входит в то же место, а не в хаб', async () => {
    fetchMock
      .mockResolvedValueOnce(json(hubWelcome()))
      .mockResolvedValueOnce(json(placeWelcome()))
      .mockResolvedValueOnce(json(expired, 401))
      .mockResolvedValueOnce(json(hubWelcome('fresh-hub')))
      .mockResolvedValueOnce(json(placeWelcome('fresh-place')));
    const api = new TelegramApi(HUB_INIT);
    await api.open();
    await api.openAt(PLACE);
    await expect(api.open()).resolves.toMatchObject({ place: { id: PLACE } });
    expect(urls().slice(2)).toEqual([
      '/api/v1/telegram/app/place',
      '/api/v1/telegram/app/session',
      '/api/v1/telegram/app/place',
    ]);
    expect(body(4)).toEqual({ place: PLACE });
  });

  it('место из хаба не открылось (отказ app/place {place}) — open() («Обновить») спрашивает то же место снова', async () => {
    fetchMock
      .mockResolvedValueOnce(json(hubWelcome()))
      .mockResolvedValueOnce(json({ code: 'TG_BOT_NOT_ADMIN', detail: 'Cord не видит участников' }, 403))
      .mockResolvedValueOnce(json(placeWelcome()));
    const api = new TelegramApi(HUB_INIT);
    await api.open();
    await expect(api.openAt(PLACE)).rejects.toMatchObject({ code: 'TG_BOT_NOT_ADMIN' });
    await expect(api.open()).resolves.toMatchObject({ place: { id: PLACE } });
    expect(headers(2).Authorization).toBe('Session hub-token');
    expect(body(2)).toEqual({ place: PLACE });
  });

  it('вернулись в хаб — сессия места забыта: open() продлевает сессию хаба', async () => {
    fetchMock
      .mockResolvedValueOnce(json(hubWelcome()))
      .mockResolvedValueOnce(json(placeWelcome()))
      .mockResolvedValueOnce(json(hubWelcome('hub-renewed')));
    const api = new TelegramApi(HUB_INIT);
    await api.open();
    await api.openAt(PLACE);
    api.leavePlace();
    await expect(api.open()).resolves.toMatchObject({ place: null, hub: true });
    expect(headers(2).Authorization).toBe('Session hub-token');
    expect(body(2)).toBeUndefined();
  });

  /*
    Ruling 27(3): вход и создание идут только по сессии места. Места нет (хаб без места, место уже закрыли) — «Сеанс
    закончился», как у ручек хаба без сессии хаба, а не запрос с пустым `Authorization: Session `.
  */
  it('вход без сессии места (в хабе без места) — TG_SESSION, запроса входа нет', async () => {
    fetchMock
      .mockResolvedValueOnce(json(hubWelcome()))
      .mockResolvedValueOnce(json(hubWelcome('hub-renewed')))
      .mockResolvedValueOnce(json(hubWelcome('hub-renewed-2')));
    const api = new TelegramApi(HUB_INIT);
    await api.open();
    await expect(api.enter()).rejects.toMatchObject({ code: 'TG_SESSION', status: 401 });
    await expect(api.createMeeting()).rejects.toMatchObject({ code: 'TG_SESSION' });
    // Сессию места спрашивали `open()` (по сессии хаба — места не пришло); повтора по `initData` нет — он места не даст.
    expect(urls()).toEqual([
      '/api/v1/telegram/app/session',
      '/api/v1/telegram/app/place',
      '/api/v1/telegram/app/place',
    ]);
    for (const index of fetchMock.mock.calls.keys())
      expect(headers(index).Authorization).not.toBe('Session ');
  });

  it('продление: обе сессии — хаба и места, каждая своей; вернулись в хаб — только хаба', async () => {
    vi.useFakeTimers();
    fetchMock
      .mockResolvedValueOnce(json(hubWelcome()))
      .mockResolvedValueOnce(json(placeWelcome()))
      // Продление — app/place по своей сессии: служба отвечает той же формой с новым токеном.
      .mockImplementation(async (url, init) => {
        const authorization = (init?.headers as Record<string, string>).Authorization;
        if (url === '/api/v1/telegram/app/hub') return json(hubAnswer);
        if (url === '/api/v1/telegram/app/enter') return json(admission);
        if (authorization === 'Session place-token') return json(placeWelcome('place-renewed'));
        if (authorization === 'Session hub-token') return json(hubWelcome('hub-renewed'));
        return json(hubWelcome('hub-again'));
      });
    const api = new TelegramApi(HUB_INIT);
    await api.open();
    await api.openAt(PLACE);
    const stop = api.keepFresh();
    await vi.advanceTimersByTimeAsync(6.5 * 3600_000);
    const renewed = fetchMock.mock.calls
      .slice(2)
      .map(([url, init]) => `${url} ${(init?.headers as Record<string, string>).Authorization}`);
    expect(renewed.sort()).toEqual([
      '/api/v1/telegram/app/place Session hub-token',
      '/api/v1/telegram/app/place Session place-token',
    ]);
    await api.enter();
    await api.hub();
    expect(headers(4).Authorization).toBe('Session place-renewed');
    expect(headers(5).Authorization).toBe('Session hub-renewed');
    // Вернулись в хаб: сессию места больше не продлеваем — продление пишет посещение месту, на которое не смотрят.
    api.leavePlace();
    fetchMock.mockClear();
    await vi.advanceTimersByTimeAsync(6.5 * 3600_000);
    expect(urls()).toEqual(['/api/v1/telegram/app/place']);
    expect(headers(0).Authorization).toBe('Session hub-renewed');
    stop();
  });
});

/*
  Шаг 4б, задача 7: привязка существующей встречи и лист «Встреча беседы». Ручки места (`redeem`, отвязка, лист,
  «Вернуть кнопку», темы) — по сессии места; выбор беседы камерой (`choose-chat`, `chosen`) — по сессии хаба: Mini
  App открыт ссылкой с длинным кодом, места в нём нет. Другое место той же беседы (тема из листа) — `app/place
  {place}` по сессии места: дверь беседы сессии хаба не даёт.
*/
describe('клиент службы Telegram: привязка (шаг 4б)', () => {
  const ROOM = '11111111-2222-3333-4444-555555555555';
  const TOPIC = 'pTTTTTTTTTTTTTTTTTTTTTT';

  it('redeem — POST app/places/current/redeem {code, via} по сессии места; без via — только code', async () => {
    fetchMock
      .mockResolvedValueOnce(json(welcome))
      .mockResolvedValueOnce(json({ meeting: { roomId: ROOM, title: 'Север' } }))
      .mockResolvedValueOnce(json({ meeting: { roomId: ROOM, title: 'Север' } }));
    const api = new TelegramApi(INIT);
    await api.open();
    await expect(api.redeem('k7m4-qx9p')).resolves.toEqual({ meeting: { roomId: ROOM, title: 'Север' } });
    await api.redeem('kAAAAAAAAAAAAAAAAAAAAAA', 'qr');
    expect(urls().slice(1)).toEqual([
      '/api/v1/telegram/app/places/current/redeem',
      '/api/v1/telegram/app/places/current/redeem',
    ]);
    expect(method(1)).toBe('POST');
    expect(headers(1).Authorization).toBe('Session session-token');
    expect(body(1)).toEqual({ code: 'k7m4-qx9p' });
    expect(body(2)).toEqual({ code: 'kAAAAAAAAAAAAAAAAAAAAAA', via: 'qr' });
  });

  it('лист: placeMeeting — GET, unbind — DELETE (replace — ?replace=1), restoreDoor — POST app/door', async () => {
    const sheet = {
      roomId: ROOM,
      title: 'Север',
      method: 'code',
      boundAt: '2026-12-13T12:01:00Z',
      boundBy: { name: 'Иван', username: 'ivan' },
      door: 'pinned',
      canPin: true,
      canTopics: true,
      forum: true,
    };
    fetchMock
      .mockResolvedValueOnce(json(welcome))
      .mockResolvedValueOnce(json(sheet))
      .mockResolvedValueOnce(new Response(null, { status: 204 }))
      .mockResolvedValueOnce(new Response(null, { status: 204 }))
      .mockResolvedValueOnce(new Response(null, { status: 204 }));
    const api = new TelegramApi(INIT);
    await api.open();
    await expect(api.placeMeeting()).resolves.toEqual(sheet);
    await api.unbind();
    await api.unbind(true);
    await api.restoreDoor();
    expect(urls().slice(1)).toEqual([
      '/api/v1/telegram/app/places/current/meeting',
      '/api/v1/telegram/app/places/current/meeting',
      '/api/v1/telegram/app/places/current/meeting?replace=1',
      '/api/v1/telegram/app/door',
    ]);
    expect([1, 2, 3, 4].map(method)).toEqual(['GET', 'DELETE', 'DELETE', 'POST']);
    for (const index of [1, 2, 3, 4]) expect(headers(index).Authorization).toBe('Session session-token');
    expect(body(1)).toBeUndefined();
    expect(body(2)).toBeUndefined();
  });

  it('темы: служба шлёт встречу объектом и цвет числом RGB — веб сводит к «есть встреча» и #RRGGBB', async () => {
    fetchMock.mockResolvedValueOnce(json(welcome)).mockResolvedValueOnce(
      json({
        general: { place: PLACE, meeting: { roomId: ROOM, title: 'ДОТА' } },
        topics: [
          { place: TOPIC, name: 'Юг', emoji: null, color: 0x6fb9f0, closed: false, meeting: null },
          {
            place: 'pUUUUUUUUUUUUUUUUUUUUUU',
            name: 'Без цвета',
            emoji: null,
            color: 0,
            closed: true,
            meeting: null,
          },
        ],
      }),
    );
    const api = new TelegramApi(INIT);
    await api.open();
    await expect(api.topics()).resolves.toEqual({
      general: { place: PLACE, meeting: true },
      topics: [
        { place: TOPIC, name: 'Юг', emoji: null, color: '#6FB9F0', closed: false, meeting: false },
        {
          place: 'pUUUUUUUUUUUUUUUUUUUUUU',
          name: 'Без цвета',
          emoji: null,
          color: null,
          closed: true,
          meeting: false,
        },
      ],
    });
  });

  it('темы: topics — GET app/topics, newTopic — POST app/topics {name}', async () => {
    const topics = { general: { place: PLACE, meeting: true }, topics: [] };
    const created = { place: { id: TOPIC, chatTitle: 'ДОТА', topicName: 'Юг', topic: true } };
    fetchMock
      .mockResolvedValueOnce(json(welcome))
      .mockResolvedValueOnce(json(topics))
      .mockResolvedValueOnce(json(created));
    const api = new TelegramApi(INIT);
    await api.open();
    await expect(api.topics()).resolves.toEqual(topics);
    await expect(api.newTopic('Юг')).resolves.toEqual(created);
    expect(urls().slice(1)).toEqual(['/api/v1/telegram/app/topics', '/api/v1/telegram/app/topics']);
    expect([1, 2].map(method)).toEqual(['GET', 'POST']);
    expect(body(2)).toEqual({ name: 'Юг' });
    expect(headers(2).Authorization).toBe('Session session-token');
  });

  it('дверь беседы: другое место (тема из листа) — app/place {place} по сессии места, без initData', async () => {
    fetchMock
      .mockResolvedValueOnce(json(welcome))
      .mockResolvedValueOnce(
        json({ ...welcome, session: 'topic-token', place: { ...welcome.place, id: TOPIC } }),
      )
      .mockResolvedValueOnce(json(admission));
    const api = new TelegramApi(INIT);
    await api.open();
    await expect(api.openAt(TOPIC)).resolves.toMatchObject({ place: { id: TOPIC } });
    await api.createMeeting();
    expect(urls()).toEqual([
      '/api/v1/telegram/app/session',
      '/api/v1/telegram/app/place',
      '/api/v1/telegram/app/places/current/meeting',
    ]);
    expect(headers(1).Authorization).toBe('Session session-token');
    expect(body(1)).toEqual({ place: TOPIC });
    expect(headers(2).Authorization).toBe('Session topic-token');
  });

  it('дверь беседы: сессия места кончилась при переходе к теме — новая по initData, затем снова app/place {тема}', async () => {
    fetchMock
      .mockResolvedValueOnce(json(welcome))
      .mockResolvedValueOnce(json(expired, 401))
      .mockResolvedValueOnce(json({ ...welcome, session: 'fresh-door' }))
      .mockResolvedValueOnce(
        json({ ...welcome, session: 'topic-token', place: { ...welcome.place, id: TOPIC } }),
      );
    const api = new TelegramApi(INIT);
    await api.open();
    await expect(api.openAt(TOPIC)).resolves.toMatchObject({ place: { id: TOPIC } });
    expect(urls()).toEqual([
      '/api/v1/telegram/app/session',
      '/api/v1/telegram/app/place',
      '/api/v1/telegram/app/session',
      '/api/v1/telegram/app/place',
    ]);
    expect(headers(3).Authorization).toBe('Session fresh-door');
    expect(body(3)).toEqual({ place: TOPIC });
  });

  it('выбор беседы: chooseChat и chosen — по сессии хаба', async () => {
    fetchMock
      .mockResolvedValueOnce(json({ ...hubWelcome(), link: { title: 'Планёрка' } }))
      .mockResolvedValueOnce(json({ button: 'btn-1', request: 7 }))
      .mockResolvedValueOnce(json({ state: 'waiting' }))
      .mockResolvedValueOnce(json({ state: 'ready', place: PLACE, forum: true }));
    const api = new TelegramApi(HUB_INIT);
    await expect(api.open()).resolves.toMatchObject({ place: null, link: { title: 'Планёрка' } });
    await expect(api.chooseChat()).resolves.toEqual({ button: 'btn-1', request: 7 });
    await expect(api.chosen(7)).resolves.toEqual({ state: 'waiting' });
    await expect(api.chosen(7)).resolves.toEqual({ state: 'ready', place: PLACE, forum: true });
    expect(urls().slice(1)).toEqual([
      '/api/v1/telegram/app/choose-chat',
      '/api/v1/telegram/app/chosen',
      '/api/v1/telegram/app/chosen',
    ]);
    expect([1, 2].map(method)).toEqual(['POST', 'POST']);
    expect(body(2)).toEqual({ request: 7 });
    for (const index of [1, 2, 3]) expect(headers(index).Authorization).toBe('Session hub-token');
  });

  it('catalog — GET /telegram/catalog без сессии; службы нет (404 без кода) — null', async () => {
    fetchMock
      .mockResolvedValueOnce(json({ username: 'cord_online_bot', ready: true }))
      .mockResolvedValueOnce(new Response('404 page not found', { status: 404 }));
    const api = new TelegramApi(INIT);
    await expect(api.catalog()).resolves.toEqual({ username: 'cord_online_bot', ready: true });
    await expect(api.catalog()).resolves.toBeNull();
    expect(urls()).toEqual(['/api/v1/telegram/catalog', '/api/v1/telegram/catalog']);
    expect(headers(0).Authorization).toBeUndefined();
  });
});

describe('клиент службы Telegram: гостевые пропуски (шаг 4б, волна 2)', () => {
  it('issuePass — POST app/passes {}, passes — GET, revokePass — DELETE app/passes/{id}; всё по сессии места', async () => {
    const issued = {
      id: 'AbCdEfGhIjKlMnOp',
      url: 'https://cord.online/g#AbCdEfGhIjKlMnOpQrStUv',
      expiresAt: '2026-12-14T12:00:00Z',
    };
    const list = { passes: [], left: { mine: 9, meeting: 49 } };
    fetchMock
      .mockResolvedValueOnce(json(welcome))
      .mockResolvedValueOnce(json(issued))
      .mockResolvedValueOnce(json(list))
      .mockResolvedValueOnce(new Response(null, { status: 204 }));
    const api = new TelegramApi(INIT);
    await api.open();
    await expect(api.issuePass()).resolves.toEqual(issued);
    await expect(api.passes()).resolves.toEqual(list);
    await api.revokePass('AbCdEfGhIjKlMnOp');
    expect(urls().slice(1)).toEqual([
      '/api/v1/telegram/app/passes',
      '/api/v1/telegram/app/passes',
      '/api/v1/telegram/app/passes/AbCdEfGhIjKlMnOp',
    ]);
    expect([1, 2, 3].map(method)).toEqual(['POST', 'GET', 'DELETE']);
    for (const index of [1, 2, 3]) expect(headers(index).Authorization).toBe('Session session-token');
    expect(body(1)).toEqual({});
    expect(body(2)).toBeUndefined();
    expect(body(3)).toBeUndefined();
  });
});
