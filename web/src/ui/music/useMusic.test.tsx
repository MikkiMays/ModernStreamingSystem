import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ReactNode } from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import type { Meeting } from '../../core/meeting';
import { readPreferences, type Preferences } from '../../core/preferences';
import { MusicFeed } from '../../core/music-feed';
import { MusicApi, type MusicState } from '../../core/services';
import { Store } from '../../core/store';
import { encryptionState } from '../encryption/testing';
import { MUSIC_POLL_MS, useMusic } from './useMusic';

/*
  Музыка встречи — один хук на панель, мини-плеер и чип (R31, R44): состояние — из ленты встречи (одна на
  встречу, `core/music-feed.ts`), нажатие видно сразу у всех, статус издателя (голод, переподключение) — как
  прислала служба.
*/

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  localStorage.clear();
});

const STATE: MusicState = {
  roomId: 'room',
  enabled: true,
  paused: false,
  position: 12,
  revision: 4,
  status: 'playing',
  error: null,
  participantId: 'bot',
  repeat: false,
  queue: [
    {
      id: 'a',
      title: 'Играющий',
      artist: '',
      duration: 200,
      addedBy: 'Гость',
      source: 'youtube',
      cover: null,
    },
  ],
};

function serve(state: (url: string) => MusicState = () => STATE, catalog: Record<string, unknown> = {}) {
  const calls: string[] = [];
  let release: (() => void) | null = null;
  const fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    calls.push(`${init?.method ?? 'GET'} ${url}`);
    if (url.endsWith('/music/commands')) await new Promise<void>((resolve) => (release = resolve));
    const body = url.endsWith('/services/catalog')
      ? {
          services: [],
          sources: ['youtube'],
          ...catalog,
        }
      : url.includes('/music')
        ? state(url)
        : null;
    return new Response(JSON.stringify(body), {
      status: body ? 200 : 404,
      headers: { 'Content-Type': 'application/json' },
    });
  });
  vi.stubGlobal('fetch', fetch);
  return { calls, release: () => release?.() };
}

function meeting(): Meeting {
  const preferences = new Store<Preferences>(readPreferences());
  const admission = { roomId: 'room', participantId: 'self', credential: 'token' };
  return {
    admission,
    music: new MusicFeed(new MusicApi(admission as Meeting['admission'])),
    snapshot: new Store({
      participants: [
        { id: 'self', owner: true, status: 'CONNECTED' },
        { id: 'bot', service: 'music', status: 'CONNECTED' },
      ],
      integrationsAllowed: true,
    }),
    ended: new Store<string | null>(null),
    media: {
      preferences,
      saveSettings: (patch: Partial<Preferences>) => preferences.set({ ...preferences.get(), ...patch }),
    },
    refresh: vi.fn(async () => {}),
  } as unknown as Meeting;
}

function both(room: Meeting) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={client}>{children}</QueryClientProvider>
  );
  const panel = renderHook(() => useMusic(room), { wrapper });
  const mini = (poll = true) => renderHook(() => useMusic(room, { poll }), { wrapper });
  return { panel, mini };
}

/** Запросы состояния музыки — и обычные, и долгого опроса (`?after=…&wait=…`). */
const polls = (calls: string[]) =>
  calls.filter((call) => /^GET \/api\/v1\/services\/rooms\/room\/music(\?|$)/.test(call)).length;

describe('useMusic', () => {
  it('кто добавил трек, назвал сервер: в зашифрованной встрече имя — из карточки, в открытой — его слово', async () => {
    serve();
    const added = async (room: Meeting) => {
      const { panel } = both(room);
      await waitFor(() => expect(panel.result.current.state?.queue).toHaveLength(1));
      return panel.result.current.state!.queue[0]!.addedBy;
    };
    expect(await added(meeting())).toBe('Гость');
    const sealed = (peers: Parameters<typeof encryptionState>[0]) => {
      const room = meeting();
      const { participants } = room.snapshot.get();
      const guest = { id: 'guest', name: 'Гость', status: 'CONNECTED' };
      room.snapshot.set({ ...room.snapshot.get(), participants: [...participants, guest] } as never);
      Object.assign(room.admission, { snapshot: { e2ee: 1 } });
      return Object.assign(room, { encryption: new Store(encryptionState(peers)) });
    };
    expect(await added(sealed({}))).toBe('Участник');
    expect(await added(sealed({ peers: { guest: { name: 'Гоша', linked: true } } }))).toBe('Гоша');
  });

  it('два потребителя — один цикл ленты на встречу; ушли оба — лента молчит', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const { calls } = serve();
    const { panel, mini } = both(meeting());
    await waitFor(() => expect(panel.result.current.state).toBeDefined());
    // Второй потребитель открылся позже первого: свой опрос со сдвигом был бы вторым.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(700);
    });
    const widget = mini();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10);
    });
    const before = polls(calls);
    // Служба в подставке параметров опроса не знает и отвечает сразу — лента спрашивает раз в MUSIC_POLL_MS.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(MUSIC_POLL_MS * 3);
    });
    expect(polls(calls) - before).toBe(3);
    // Ушёл один — лента идёт для оставшегося; ушли оба — молчит.
    panel.unmount();
    const one = polls(calls);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(MUSIC_POLL_MS * 2);
    });
    expect(polls(calls) - one).toBe(2);
    widget.unmount();
    const none = polls(calls);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(MUSIC_POLL_MS * 3);
    });
    expect(polls(calls)).toBe(none);
  });

  it('состояние ленты встречи видно экрану и без его опроса', () => {
    const { calls } = serve();
    const room = meeting();
    room.music.accept({ ...STATE, revision: 9, status: 'paused' });
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const wrapper = ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={client}>{children}</QueryClientProvider>
    );
    const quiet = renderHook(() => useMusic(room, { poll: false }), { wrapper });
    expect(quiet.result.current.state?.status).toBe('paused');
    expect(quiet.result.current.loading).toBe(false);
    act(() => room.music.accept({ ...STATE, revision: 10, status: 'playing' }));
    expect(quiet.result.current.state?.status).toBe('playing');
    expect(polls(calls)).toBe(0);
  });

  it('без просьбы (poll: false) лента не просыпается, а состояние встречи видно', async () => {
    const { calls } = serve();
    const room = meeting();
    const { mini } = both(room);
    const quiet = mini(false);
    await new Promise((resolve) => setTimeout(resolve, 50));
    // Первый потребитель (`panel`) просит — состояние есть у обоих, а цикл один.
    expect(quiet.result.current.state?.revision).toBe(4);
    expect(polls(calls)).toBe(1);
  });

  it('ответ команды — в ленту встречи', async () => {
    const { release } = serve((url) => ({ ...STATE, revision: url.endsWith('/music/commands') ? 5 : 4 }));
    const room = meeting();
    const { panel } = both(room);
    await waitFor(() => expect(panel.result.current.state).toBeDefined());
    act(() => panel.result.current.command('pause', undefined, { paused: true, status: 'paused' }));
    await act(async () => release());
    await waitFor(() => expect(room.music.state.get()?.revision).toBe(5));
    expect(panel.result.current.state?.revision).toBe(5);
  });

  it('ответ «включить» после того, как служба начала счёт ревизий заново, — на экране сразу', async () => {
    const disabled = { ...STATE, enabled: false, revision: 57, status: 'disabled' as const, queue: [] };
    serve((url) =>
      url.endsWith('/music/enable') ? { ...STATE, revision: 2, status: 'connecting' } : disabled,
    );
    const room = meeting();
    room.music.accept(disabled);
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const wrapper = ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={client}>{children}</QueryClientProvider>
    );
    const view = renderHook(() => useMusic(room, { poll: false }), { wrapper });
    act(() => view.result.current.enable());
    await waitFor(() => expect(view.result.current.state?.enabled).toBe(true));
    expect(room.music.state.get()?.revision).toBe(2);
  });

  /** Лента отвечает отказом службы (503), остальное — как обычно. */
  function failing() {
    serve();
    const fetch = vi.mocked(globalThis.fetch);
    const answer = fetch.getMockImplementation()!;
    fetch.mockImplementation(async (input, init) =>
      String(input).includes('/rooms/room/music') ? new Response('{}', { status: 503 }) : answer(input, init),
    );
  }

  it('одна неудача ленты — ещё не «служба недоступна»: экрану — со второй подряд', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    failing();
    const room = meeting();
    const { panel } = both(room);
    await waitFor(() => expect(room.music.misses.get()).toBe(1));
    // Плееру — с первой неудачи (`failed`), экран виджет целиком не заменяет.
    expect(room.music.failed.get()).toBe(true);
    expect(panel.result.current.failed).toBe(false);
    expect(panel.result.current.down).toBe(false);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1000);
    });
    await waitFor(() => expect(room.music.misses.get()).toBe(2));
    expect(panel.result.current.failed).toBe(true);
    expect(panel.result.current.down).toBe(true);
  });

  it('лента не жива — «служба недоступна» и без второй неудачи', async () => {
    failing();
    const room = meeting();
    const { panel } = both(room);
    await waitFor(() => expect(room.music.misses.get()).toBe(1));
    expect(panel.result.current.down).toBe(false);
    // Повтор повис: ответа нет 15 с с первой неудачи.
    act(() => room.music.alive.set(false));
    expect(panel.result.current.failed).toBe(true);
    expect(panel.result.current.down).toBe(true);
  });

  it('служба не ответила — «не удалось», «Повторить» спрашивает сразу', async () => {
    let down = true;
    const { calls } = serve();
    const fetch = vi.mocked(globalThis.fetch);
    const answer = fetch.getMockImplementation()!;
    fetch.mockImplementation(async (input, init) =>
      down && String(input).includes('/rooms/room/music')
        ? new Response('{}', { status: 503 })
        : answer(input, init),
    );
    const room = meeting();
    const { panel } = both(room);
    // Вторая неудача подряд — после паузы в секунду.
    await waitFor(() => expect(panel.result.current.failed).toBe(true), { timeout: 3000 });
    expect(panel.result.current.down).toBe(true);
    down = false;
    const before = polls(calls);
    await act(async () => panel.result.current.retry());
    await waitFor(() => expect(panel.result.current.state?.revision).toBe(4));
    expect(polls(calls)).toBe(before + 1);
    expect(panel.result.current.failed).toBe(false);
    expect(panel.result.current.down).toBe(false);
  });

  it('нажатие видно сразу у обоих, пока служба не ответила', async () => {
    const { release } = serve();
    const { panel, mini } = both(meeting());
    const widget = mini();
    await waitFor(() => expect(widget.result.current.state).toBeDefined());
    act(() => widget.result.current.command('pause', undefined, { paused: true, status: 'paused' }));
    expect(widget.result.current.state?.paused).toBe(true);
    expect(panel.result.current.state?.paused).toBe(true);
    await act(async () => release());
  });

  it('статус издателя — как прислала служба: голод и переподключение', async () => {
    let status: MusicState['status'] = 'starved';
    serve(() => ({ ...STATE, revision: STATE.revision + (status === 'starved' ? 0 : 1), status }));
    const { panel } = both(meeting());
    await waitFor(() => expect(panel.result.current.state?.status).toBe('starved'));
    status = 'reconnecting';
    await act(async () => {
      await panel.result.current.retry();
    });
    await waitFor(() => expect(panel.result.current.state?.status).toBe('reconnecting'));
  });

  it('площадка, до которой сервер не достаёт, — по каталогу и по отказу; «Повторить» снимает отказ', async () => {
    serve(undefined, { sources: ['youtube', 'yandex'], unreachable: ['youtube'] });
    const { panel } = both(meeting());
    await waitFor(() => expect(panel.result.current.unreachable('youtube')).toBe(true));
    expect(panel.result.current.unreachable('yandex')).toBe(false);
    act(() => panel.result.current.refuse('yandex'));
    expect(panel.result.current.unreachable('yandex')).toBe(true);
    act(() => panel.result.current.retry());
    expect(panel.result.current.unreachable('yandex')).toBe(false);
  });
});
