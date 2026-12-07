import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Admission } from '../api/types';
import { MusicApi, servicesApi, type MusicState } from './services';
import { recentErrors } from './support';

const admission = { roomId: 'room-1', participantId: 'self', credential: 'token' } as unknown as Admission;
const STATE = { roomId: 'room-1', enabled: true, revision: 7, clock: null } as unknown as MusicState;

function serve(body: unknown) {
  const fetch = vi.fn(
    async (_input: RequestInfo | URL, _init?: RequestInit) =>
      new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } }),
  );
  vi.stubGlobal('fetch', fetch);
  return fetch;
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('состояние музыки', () => {
  it('без ожидания — прежний адрес без параметров и обычный срок', async () => {
    const fetch = serve(STATE);
    const timeout = vi.spyOn(AbortSignal, 'timeout');
    await expect(new MusicApi(admission).state()).resolves.toEqual(STATE);
    const [url, init] = fetch.mock.calls[0]!;
    expect(url).toBe('/api/v1/services/rooms/room-1/music');
    expect((init!.headers as Record<string, string>).Authorization).toBe('Bearer token');
    expect(timeout.mock.calls).toEqual([[8000]]);
  });

  it('долгий опрос — ревизия и секунды в адресе, срок запроса на пять секунд дольше ожидания', async () => {
    const fetch = serve(STATE);
    const timeout = vi.spyOn(AbortSignal, 'timeout');
    const stop = new AbortController();
    await new MusicApi(admission).state({ after: 7, seconds: 20, signal: stop.signal });
    const [url, init] = fetch.mock.calls[0]!;
    expect(url).toBe('/api/v1/services/rooms/room-1/music?after=7&wait=20');
    expect(timeout.mock.calls).toEqual([[25000]]);
    expect(init!.signal!.aborted).toBe(false);
    stop.abort();
    expect(init!.signal!.aborted).toBe(true);
  });

  it('первый запрос ленты (без ожидания) — срок 15 с, а не 5: состояние нужно и при медленной сети', async () => {
    serve(STATE);
    const timeout = vi.spyOn(AbortSignal, 'timeout');
    await new MusicApi(admission).state({ after: 0, seconds: 0, signal: new AbortController().signal });
    expect(timeout.mock.calls).toEqual([[15000]]);
  });

  it('ревизия ноль — тоже ревизия', async () => {
    const fetch = serve(STATE);
    await new MusicApi(admission).state({ after: 0, seconds: 15, signal: new AbortController().signal });
    expect(fetch.mock.calls[0]![0]).toBe('/api/v1/services/rooms/room-1/music?after=0&wait=15');
  });
});

describe('часы службы', () => {
  it('время — без входа, срок три секунды', async () => {
    const fetch = serve({ now: 1_765_000_000_000 });
    const timeout = vi.spyOn(AbortSignal, 'timeout');
    await expect(servicesApi.time()).resolves.toEqual({ now: 1_765_000_000_000 });
    const [url, init] = fetch.mock.calls[0]!;
    expect(url).toBe('/api/v1/services/time');
    expect((init!.headers as Record<string, string>).Authorization).toBeUndefined();
    expect(timeout.mock.calls).toEqual([[3000]]);
  });

  it('отказ службы времени — ошибка с кодом ответа, а в последние ошибки поддержки он не попадает', async () => {
    const before = [...recentErrors()];
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(JSON.stringify({ detail: 'Not Found' }), { status: 404 })),
    );
    await expect(servicesApi.time()).rejects.toMatchObject({ status: 404 });
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('', { status: 502 })),
    );
    await expect(servicesApi.time()).rejects.toMatchObject({ status: 502 });
    expect(recentErrors()).toEqual(before);
  });

  it('обрыв сети и срок — тоже мимо последних ошибок', async () => {
    const before = [...recentErrors()];
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        throw new TypeError('Failed to fetch');
      }),
    );
    await expect(servicesApi.time()).rejects.toBeInstanceOf(TypeError);
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        throw new DOMException('signal timed out', 'TimeoutError');
      }),
    );
    await expect(servicesApi.time()).rejects.toMatchObject({ name: 'TimeoutError' });
    expect(recentErrors()).toEqual(before);
  });
});
