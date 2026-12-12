import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { flush as flushFailures, noteFailure, resetFailures } from '../core/failure';
import { forgoDeviceProfile, PROFILE_KEY } from '../core/identity';
import { flush as flushInsight, resetInsightForTest, track } from '../core/insight';
import { startReports } from './reports';

/*
  Mini App Telegram (шаг 3): человек беседы входит личностью через службу, профиля устройства у него нет.
  Аналитика и счёт ошибок остаются — Mini App тоже продукт, его сбои и путь входа нужны владельцу, — но без
  профиля: ни заголовка `X-Cord-Profile`, ни поля `profile`, ни записи `cord:profile:v1` в хранилище.
*/
const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) => new Response(null, { status: 204 }));

beforeEach(() => {
  localStorage.clear();
  sessionStorage.clear();
  resetInsightForTest();
  resetFailures();
  fetchMock.mockClear();
  vi.stubGlobal('fetch', fetchMock);
  Object.defineProperty(navigator, 'sendBeacon', { value: undefined, configurable: true });
});
afterEach(() => {
  resetInsightForTest();
  resetFailures();
  forgoDeviceProfile(false);
  vi.unstubAllGlobals();
});

it('аналитика и счёт ошибок уходят без профиля устройства, и профиль не заводится', async () => {
  startReports();
  track('screen', { name: 'meeting' });
  await flushInsight();
  noteFailure('telegram', 'offline');
  await flushFailures(false);

  const urls = fetchMock.mock.calls.map(([url]) => String(url));
  expect(urls).toEqual(expect.arrayContaining(['/api/v1/t', '/api/v1/client-errors']));
  for (const [, init] of fetchMock.mock.calls) {
    expect(Object.keys((init?.headers ?? {}) as Record<string, string>)).not.toContain('X-Cord-Profile');
    expect(JSON.parse(String(init?.body))).not.toHaveProperty('profile');
  }
  expect(localStorage.getItem(PROFILE_KEY)).toBeNull();
});
