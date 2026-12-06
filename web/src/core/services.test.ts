import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Admission } from '../api/types';
import { MusicApi, servicesApi, type MusicState } from './services';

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
});
