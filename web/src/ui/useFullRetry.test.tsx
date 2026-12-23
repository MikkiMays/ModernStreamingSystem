// @vitest-environment jsdom
import { act, cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiError } from '../api/client';
import { retryDelayMs, serversFull, type FullWait } from '../core/servers-full';
import { FullRetry } from './ServersFull';

/*
  «Все серверы сейчас заняты» (Р-167): попытка — не раньше `Retry-After` и с разбросом, одна на отказ; ушёл человек —
  попыток нет.
*/
const refusal = (retryAfter?: number) => new ApiError(503, 'SERVERS_FULL', 'Заняты', {}, retryAfter);
let hidden = false;

beforeEach(() => {
  vi.useFakeTimers();
  vi.spyOn(Math, 'random').mockReturnValue(0);
  hidden = false;
  vi.spyOn(document, 'hidden', 'get').mockImplementation(() => hidden);
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.useRealTimers();
});
const pass = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));

describe('отказ «серверы заняты»', () => {
  it('узнаётся по коду, а не по 503; срок — из ответа, без него — 30 с', () => {
    expect(serversFull(refusal(45))).toEqual({ seconds: 45 });
    expect(serversFull(refusal())).toEqual({ seconds: 30 });
    expect(serversFull(refusal(86_400))).toEqual({ seconds: 300 });
    expect(serversFull(new ApiError(503, 'SERVER_BUSY', 'Занят', {}, 2))).toBeNull();
    expect(serversFull(new Error('сеть'))).toBeNull();
  });

  it('разброс — только вверх: раньше Retry-After не приходим', () => {
    expect(retryDelayMs({ seconds: 30 }, () => 0)).toBe(30_000);
    expect(retryDelayMs({ seconds: 30 }, () => 1)).toBe(45_000);
  });
});

describe('повтор сам', () => {
  const show = (wait: FullWait, busy = false) => {
    const retry = vi.fn();
    const view = render(<FullRetry wait={wait} busy={busy} onRetry={retry} />);
    return { retry, view };
  };

  it('отсчёт виден, попытка — одна, когда срок вышел', async () => {
    const { retry } = show({ seconds: 30 });
    expect(screen.getByText('Попробуем сами через 0:30')).toBeVisible();
    await pass(29_000);
    expect(screen.getByText('Попробуем сами через 0:01')).toBeVisible();
    expect(retry).not.toHaveBeenCalled();
    await pass(1_000);
    expect(retry).toHaveBeenCalledOnce();
    await pass(120_000);
    expect(retry).toHaveBeenCalledOnce();
  });

  it('новый отказ — новый отсчёт; пока попытка идёт — отсчёта нет', async () => {
    const { retry, view } = show({ seconds: 30 }, true);
    await pass(60_000);
    expect(retry).not.toHaveBeenCalled();
    expect(screen.getByText('Пробуем войти…')).toBeVisible();
    view.rerender(<FullRetry wait={{ seconds: 30 }} busy={false} onRetry={retry} />);
    await pass(30_000);
    expect(retry).toHaveBeenCalledOnce();
  });

  it('экран закрыли — попыток нет', async () => {
    const { retry, view } = show({ seconds: 30 });
    view.unmount();
    await pass(120_000);
    expect(retry).not.toHaveBeenCalled();
  });

  it('вкладка скрыта — ждём возвращения, вернулся — сразу', async () => {
    const { retry } = show({ seconds: 30 });
    hidden = true;
    await pass(120_000);
    expect(retry).not.toHaveBeenCalled();
    hidden = false;
    act(() => void document.dispatchEvent(new Event('visibilitychange')));
    expect(retry).toHaveBeenCalledOnce();
  });
});
