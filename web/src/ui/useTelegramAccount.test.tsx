import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Admission } from '../api/types';
import { ApiError, publicApi } from '../api/client';
import { cacheFavorites, favoriteApi, type Favorite } from '../core/favorites';
import { getRecent, rememberMeeting } from '../core/recent';
import { listRecent, recordVisit } from '../core/recent-meetings';
import {
  accountApi,
  markAccountEntry,
  setSignedHint,
  signedHint,
  type AccountHome,
  type AccountMe,
  type AccountRoom,
} from '../core/telegram-account';
import * as link from '../core/telegram-link';
import { useAccountHome, useSaved, useTelegramAccount } from './useTelegramAccount';

/*
  Аккаунт на сайте (задача 7): без отметки «здесь входили» служба о входе не спрашивается (решение 19); «Выйти» не
  оставляет на устройстве ничего от аккаунта (Review Focus 1); сессию стёрли — тихо «не вошёл» (Review Focus 3);
  неудачный опрос главной не стирает список (Review Focus 5); звезда вошедшего — в аккаунт (решение 23).
*/
const ROOM = '00000000-0000-4000-8000-000000000001';
const DEVICE_ROOM = '00000000-0000-4000-8000-000000000002';
const me: AccountMe = {
  name: 'Ника',
  username: 'nika',
  avatar: null,
  avatarOwn: false,
  cordNo: '#CORD-1',
  invisible: false,
};
const row = (roomId: string, extra: Partial<AccountRoom> = {}): AccountRoom => ({
  roomId,
  title: 'Планёрка',
  code: '333444555',
  state: 'open',
  people: 1,
  owner: false,
  bound: false,
  pinned: false,
  alias: null,
  savedAt: '2026-12-19T10:00:00Z',
  enteredAt: '2026-12-19T10:00:00Z',
  ...extra,
});
const home = (shelf: AccountRoom[]): AccountHome => ({
  me: { name: 'Ника', avatar: null },
  live: [],
  places: [],
  friends: [],
  shelf,
});
const favorite = (roomId: string): Favorite => ({
  roomId,
  title: 'Своя',
  code: '111222333',
  savedAt: 1,
  closed: false,
  canJoin: true,
  owner: false,
  pinned: false,
});
const admission = (roomId: string) =>
  ({
    roomId,
    credential: `${roomId}.secret`,
    participantId: `${roomId}-me`,
    inviteUrl: null,
    recoverySeconds: 30,
    snapshot: {
      id: roomId,
      title: 'Планёрка',
      code: '333444555',
      closedAt: null,
      participants: [{ id: `${roomId}-me`, owner: false }],
    },
  }) as unknown as Admission;
/** Главная и аккаунт, как их читает облик: поля запроса — при отрисовке (react-query следит за прочитанным). */
function useHomeView() {
  const account = useTelegramAccount();
  const { data, isError, error } = useAccountHome();
  return { account, home: { data, isError, error } };
}
const sessionEnded = () =>
  new ApiError(401, 'TG_WEB_SESSION', 'Вход через Telegram закончился. Войдите ещё раз', {
    code: 'TG_WEB_SESSION',
  });

/** Что из ответов службы о аккаунте ещё лежит в кэше запросов. */
const accountData = () =>
  client
    .getQueryCache()
    .findAll({ queryKey: ['telegram-account'] })
    .map((query) => query.state.data)
    .filter((data) => data !== undefined);
const fetchMock = vi.fn<(url: string, init?: RequestInit) => Promise<Response>>();
let client: QueryClient;
const wrapper = ({ children }: { children: ReactNode }) => (
  <QueryClientProvider client={client}>{children}</QueryClientProvider>
);

beforeEach(() => {
  localStorage.clear();
  sessionStorage.clear();
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  fetchMock.mockReset();
  fetchMock.mockResolvedValue(new Response(null, { status: 204 }));
  vi.stubGlobal('fetch', fetchMock);
  vi.spyOn(link, 'telegramCatalog').mockResolvedValue({
    username: 'cord_online_bot',
    ready: true,
    login: false,
  });
  vi.spyOn(accountApi, 'me').mockResolvedValue(me);
  vi.spyOn(accountApi, 'home').mockResolvedValue(home([]));
  vi.spyOn(accountApi, 'logout').mockResolvedValue(undefined);
  vi.spyOn(publicApi, 'capabilities').mockResolvedValue({} as never);
  vi.spyOn(favoriteApi, 'list').mockResolvedValue([]);
});
afterEach(() => {
  cleanup();
  client.clear();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('кто вошёл', () => {
  it('без отметки «здесь входили» запросов к службе о входе нет — «не вошёл»', async () => {
    const { result } = renderHook(useHomeView, { wrapper });
    await waitFor(() => expect(link.telegramCatalog).toHaveBeenCalled());
    expect(result.current.account.status).toBe('out');
    expect(accountApi.me).not.toHaveBeenCalled();
    expect(accountApi.home).not.toHaveBeenCalled();
    expect(fetchMock.mock.calls.filter(([url]) => url.includes('/telegram/web/'))).toEqual([]);
  });

  it('с отметкой — проверка, затем «вошёл» с профилем', async () => {
    setSignedHint(true);
    const { result } = renderHook(() => useTelegramAccount(), { wrapper });
    expect(result.current.status).toBe('checking');
    await waitFor(() => expect(result.current.status).toBe('in'));
    expect(result.current.me?.name).toBe('Ника');
  });

  it('вход доступен: сайт, и служба открыла вход или устройство открыло показ (tg-preview)', async () => {
    const { result } = renderHook(() => useTelegramAccount(), { wrapper });
    await waitFor(() => expect(link.telegramCatalog).toHaveBeenCalled());
    expect(result.current.available).toBe(false);
    localStorage.setItem('cord:tg-login-preview', '1');
    const preview = renderHook(() => useTelegramAccount(), { wrapper });
    expect(preview.result.current.available).toBe(true);
    localStorage.clear();
    client.clear();
    vi.mocked(link.telegramCatalog).mockResolvedValue({
      username: 'cord_online_bot',
      ready: true,
      login: true,
    });
    const open = renderHook(() => useTelegramAccount(), { wrapper });
    await waitFor(() => expect(open.result.current.available).toBe(true));
  });

  it('signOutLeavesNoAccountTraces: после «Выйти» на устройстве нет ни полки аккаунта, ни допусков его встреч', async () => {
    // Полка устройства и встреча устройства в «Недавних» — их «Выйти» не трогает.
    cacheFavorites([favorite(DEVICE_ROOM)]);
    recordVisit(admission(DEVICE_ROOM));
    localStorage.setItem('cord:tg-login-preview', '1');
    // Отметки устройства (В-4): ответ о переносе полки и закрытая подсказка «Выйти» не снимает.
    localStorage.setItem('cord:tg-import:v1', 'kept');
    localStorage.setItem('cord:tg-hint:v1', 'signed');
    setSignedHint(true);
    vi.mocked(accountApi.home).mockResolvedValue(home([row(ROOM)]));
    // Зашёл во встречу из аккаунта: допуск вкладки есть, в «Недавних» устройства её нет.
    markAccountEntry(ROOM, { room: ROOM });
    rememberMeeting(admission(ROOM));
    expect(getRecent(ROOM)).toBeDefined();
    const { result } = renderHook(useHomeView, { wrapper });
    await waitFor(() => expect(result.current.home.data?.shelf).toHaveLength(1));
    const before = new Set(Object.keys(localStorage));

    await act(() => result.current.account.signOut());

    expect(accountApi.logout).toHaveBeenCalledOnce();
    expect(result.current.account.status).toBe('out');
    expect(signedHint()).toBe(false);
    // Из ключей устройства ушла только отметка «здесь входили»; новых не появилось.
    const after = new Set(Object.keys(localStorage));
    expect([...before].filter((key) => !after.has(key))).toEqual(['cord:tg-signed:v1']);
    expect([...after].filter((key) => !before.has(key))).toEqual([]);
    expect(localStorage.getItem('cord:recent:v1')).not.toContain(ROOM);
    expect(listRecent().map((entry) => entry.roomId)).toEqual([DEVICE_ROOM]);
    expect(localStorage.getItem('cord:favorites:v1')).toContain(DEVICE_ROOM);
    // Кэш запросов аккаунта пуст (ни профиля, ни полки), допуск встречи аккаунта во вкладке стёрт.
    expect(accountData()).toEqual([]);
    expect(getRecent(ROOM)).toBeUndefined();
    expect(sessionStorage.getItem('cord:tg-entered:v1')).toBeNull();
    expect(accountApi.home).toHaveBeenCalledOnce();
  });

  it('«Выйти» не дошло до службы — остаёмся вошедшими, отказ виден', async () => {
    setSignedHint(true);
    vi.mocked(accountApi.logout).mockRejectedValue(new TypeError('Failed to fetch'));
    const { result } = renderHook(() => useTelegramAccount(), { wrapper });
    await waitFor(() => expect(result.current.status).toBe('in'));
    await act(() => expect(result.current.signOut()).rejects.toThrow());
    expect(signedHint()).toBe(true);
    expect(result.current.status).toBe('in');
  });

  it('другая вкладка вышла — здесь тоже «не вошёл»', async () => {
    setSignedHint(true);
    const { result } = renderHook(() => useTelegramAccount(), { wrapper });
    await waitFor(() => expect(result.current.status).toBe('in'));
    localStorage.removeItem('cord:tg-signed:v1');
    act(() => {
      window.dispatchEvent(new StorageEvent('storage', { key: 'cord:tg-signed:v1', newValue: null }));
    });
    expect(result.current.status).toBe('out');
  });
});

describe('вход приостановлен (M9)', () => {
  it('отметка есть, а «кто вошёл» отвечает 503 TG_OFF — «приостановлен», а не «не вошёл»: «Выйти» остаётся', async () => {
    setSignedHint(true);
    vi.mocked(accountApi.me).mockRejectedValue(
      new ApiError(503, 'TG_OFF', 'Cord в Telegram сейчас недоступен', { code: 'TG_OFF' }),
    );
    const { result } = renderHook(useTelegramAccount, { wrapper });
    await waitFor(() => expect(result.current.status).toBe('paused'), { timeout: 3000 });
    expect(signedHint()).toBe(true);
    await act(() => result.current.signOut());
    expect(accountApi.logout).toHaveBeenCalledOnce();
    expect(result.current.status).toBe('out');
    expect(signedHint()).toBe(false);
  });
});

describe('главная вошедшего', () => {
  it('sessionGoneTurnsSignedOutQuietly: 401 опроса — «не вошёл», без ошибки и без отметки', async () => {
    setSignedHint(true);
    vi.mocked(accountApi.home)
      .mockResolvedValueOnce(home([row(ROOM)]))
      .mockRejectedValue(sessionEnded());
    const { result } = renderHook(useHomeView, { wrapper });
    await waitFor(() => expect(result.current.home.data?.shelf).toHaveLength(1));
    await act(() => client.refetchQueries({ queryKey: ['telegram-account', 'home'] }));
    await waitFor(() => expect(result.current.account.status).toBe('out'));
    expect(result.current.home.isError).toBe(false);
    expect(result.current.home.error).toBeNull();
    expect(signedHint()).toBe(false);
    expect(accountData()).toEqual([]);
  });

  it('служба без шага 6 (404 без кода) — тоже тихо «не вошёл»', async () => {
    setSignedHint(true);
    vi.mocked(accountApi.me).mockRejectedValue(new ApiError(404, 'REQUEST_FAILED', 'нет', {}));
    const { result } = renderHook(() => useTelegramAccount(), { wrapper });
    await waitFor(() => expect(result.current.status).toBe('out'));
    expect(signedHint()).toBe(false);
  });

  it('homePollFailureKeepsList: опрос раз в 15 с; неудачный оставляет прежний список', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    setSignedHint(true);
    vi.mocked(accountApi.home)
      .mockResolvedValueOnce(home([row(ROOM)]))
      .mockRejectedValue(
        new ApiError(503, 'TG_OFF', 'Cord в Telegram сейчас недоступен', { code: 'TG_OFF' }),
      );
    const { result } = renderHook(useHomeView, { wrapper });
    await waitFor(() => expect(result.current.home.data?.shelf).toHaveLength(1));
    await act(() => vi.advanceTimersByTimeAsync(15_000));
    await waitFor(() => expect(accountApi.home).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(result.current.home.isError).toBe(true));
    expect(result.current.home.data?.shelf.map((room) => room.roomId)).toEqual([ROOM]);
    expect(result.current.account.status).toBe('in');
  });
});

describe('звезда обеих полок', () => {
  it('вошедший: звезда сохраняет в аккаунт; снятие убирает с обеих полок', async () => {
    setSignedHint(true);
    vi.mocked(accountApi.home)
      .mockResolvedValueOnce(home([row(ROOM)]))
      .mockResolvedValue(home([]));
    vi.mocked(favoriteApi.list).mockResolvedValue([favorite(ROOM)]);
    const save = vi.spyOn(accountApi, 'save').mockResolvedValue(row(ROOM));
    const remove = vi.spyOn(accountApi, 'remove').mockResolvedValue(undefined);
    const removeDevice = vi.spyOn(favoriteApi, 'remove').mockImplementation(async () => {
      vi.mocked(favoriteApi.list).mockResolvedValue([]);
    });
    const saveDevice = vi.spyOn(favoriteApi, 'save');
    const { result } = renderHook(() => useSaved(ROOM), { wrapper });
    await waitFor(() => expect(accountApi.home).toHaveBeenCalled());
    await waitFor(() => expect(result.current.saved).toBe(true));
    await act(() => result.current.toggle(admission(ROOM)));
    expect(remove).toHaveBeenCalledWith(ROOM);
    expect(removeDevice).toHaveBeenCalledWith(ROOM);
    await waitFor(() => expect(result.current.saved).toBe(false));
    await act(() => result.current.toggle(admission(ROOM)));
    expect(save).toHaveBeenCalledWith(admission(ROOM));
    expect(saveDevice).not.toHaveBeenCalled();
    await waitFor(() => expect(result.current.saved).toBe(true));
  });

  it('вошедшему предел полки устройства не указ', async () => {
    vi.mocked(favoriteApi.list).mockResolvedValue(
      Array.from({ length: 10 }, (_, i) =>
        favorite(`00000000-0000-4000-8000-0000000001${String(i).padStart(2, '0')}`),
      ),
    );
    const { result } = renderHook(() => useSaved(ROOM), { wrapper });
    await waitFor(() => expect(result.current.full).toBe(true));
    act(() => setSignedHint(true));
    await waitFor(() => expect(accountApi.home).toHaveBeenCalled());
    expect(result.current.full).toBe(false);
  });

  it('не вошёл или встреча привязана к беседе — звезда полки устройства', async () => {
    const saveDevice = vi.spyOn(favoriteApi, 'save').mockResolvedValue(undefined);
    const save = vi.spyOn(accountApi, 'save');
    const out = renderHook(() => useSaved(ROOM), { wrapper });
    await act(() => out.result.current.toggle(admission(ROOM)));
    out.unmount();
    setSignedHint(true);
    const bound = renderHook(() => useSaved(ROOM, true), { wrapper });
    await act(() => bound.result.current.toggle(admission(ROOM)));
    expect(saveDevice).toHaveBeenCalledTimes(2);
    expect(save).not.toHaveBeenCalled();
    expect(accountApi.home).not.toHaveBeenCalled();
  });

  it('404 без кода у звезды — не конец сессии: вошедший остаётся вошедшим (решение контролёра 13)', async () => {
    setSignedHint(true);
    vi.mocked(accountApi.home).mockResolvedValue(home([row(ROOM)]));
    vi.spyOn(accountApi, 'remove').mockRejectedValue(new ApiError(404, 'REQUEST_FAILED', 'нет', {}));
    const { result } = renderHook(() => ({ star: useSaved(ROOM), account: useTelegramAccount() }), {
      wrapper,
    });
    await waitFor(() => expect(result.current.star.saved).toBe(true));
    await act(() => expect(result.current.star.toggle(admission(ROOM))).rejects.toThrow());
    expect(signedHint()).toBe(true);
    expect(result.current.account.status).toBe('in');
  });

  it('сессию стёрли, пока шла звезда — «не вошёл», отказ словами службы', async () => {
    setSignedHint(true);
    vi.spyOn(accountApi, 'save').mockRejectedValue(sessionEnded());
    const { result } = renderHook(() => ({ star: useSaved(ROOM), account: useTelegramAccount() }), {
      wrapper,
    });
    await waitFor(() => expect(result.current.account.status).toBe('in'));
    await act(() =>
      expect(result.current.star.toggle(admission(ROOM))).rejects.toThrow('Вход через Telegram закончился'),
    );
    expect(signedHint()).toBe(false);
    await waitFor(() => expect(result.current.account.status).toBe('out'));
  });
});
