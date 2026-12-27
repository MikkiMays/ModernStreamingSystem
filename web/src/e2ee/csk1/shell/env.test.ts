// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { pageEnv } from './env';

/** Часы и таймеры — подставные: ни одна проверка не ждёт настоящего времени. */
describe('боевое окружение', () => {
  beforeEach(() => void vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] }));
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('часы — монотонные часы страницы, без начала отсчёта и без системных', () => {
    const env = pageEnv();
    expect(env.now()).toBe(performance.now());
    vi.advanceTimersByTime(1234);
    expect(env.now()).toBe(performance.now());
    expect(env.now()).toBeLessThan(performance.timeOrigin);
  });

  it('случайность — столько байт, сколько просили, и каждый раз другие', () => {
    const env = pageEnv();
    const [first, second] = [env.random(32), env.random(32)];
    expect(first).toHaveLength(32);
    expect(first).not.toEqual(second);
    expect(env.random(12)).toHaveLength(12);
  });

  it('таймер срабатывает не раньше срока, прошедший срок — сразу, снятый — никогда', () => {
    const env = pageEnv();
    const fired: string[] = [];
    env.timer(env.now() + 100, () => fired.push('later'));
    env.timer(env.now() - 5, () => fired.push('past'));
    env.timer(env.now() + 50, () => fired.push('cancelled'))();
    vi.advanceTimersByTime(0);
    expect(fired).toEqual(['past']);
    vi.advanceTimersByTime(99);
    expect(fired).toEqual(['past']);
    vi.advanceTimersByTime(1);
    expect(fired).toEqual(['past', 'later']);
  });

  it('таймер, разбуженный раньше своих часов, ждёт остаток', () => {
    const env = pageEnv();
    let now = 0;
    vi.spyOn(performance, 'now').mockImplementation(() => now);
    const fire = vi.fn();
    env.timer(100, fire);
    now = 99.4;
    vi.advanceTimersByTime(100);
    expect(fire).not.toHaveBeenCalled();
    now = 100;
    vi.advanceTimersByTime(1);
    expect(fire).toHaveBeenCalledTimes(1);
  });

  it('задержка длиннее 2^31 − 1 мс режется на части: браузер такую исполнил бы сразу', () => {
    const env = pageEnv();
    const fire = vi.fn();
    const set = vi.spyOn(globalThis, 'setTimeout');
    env.timer(env.now() + 2 ** 31 + 1000, fire);
    vi.advanceTimersByTime(2 ** 31 - 1);
    expect(fire).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1001);
    expect(fire).toHaveBeenCalledTimes(1);
    for (const [, delay] of set.mock.calls) expect(delay).toBeLessThanOrEqual(2 ** 31 - 1);
  });

  it('снятый посреди частей не срабатывает', () => {
    const env = pageEnv();
    const fire = vi.fn();
    const cancel = env.timer(env.now() + 2 ** 31 + 1000, fire);
    vi.advanceTimersByTime(2 ** 31);
    cancel();
    vi.advanceTimersByTime(10_000);
    expect(fire).not.toHaveBeenCalled();
  });

  /** `navigator.locks` браузера: занятую отдаёт `null`, свободную держит, пока не решится обещание обработчика. */
  function locks() {
    const held = new Set<string>();
    const requests: unknown[] = [];
    return {
      held,
      requests,
      async request(name: string, options: unknown, granted: (lock: unknown) => unknown): Promise<unknown> {
        requests.push(options);
        if (held.has(name)) return granted(null);
        held.add(name);
        try {
          return await granted({ name });
        } finally {
          held.delete(name);
        }
      },
    };
  }

  it('блокировка берётся без ожидания, занятая — null, отпущенная свободна', async () => {
    const manager = locks();
    vi.stubGlobal('navigator', { locks: manager });
    const env = pageEnv();
    const release = await env.lock('row');
    expect(release).toBeTypeOf('function');
    expect(manager.held).toEqual(new Set(['row']));
    expect(manager.requests).toEqual([{ ifAvailable: true }]);
    expect(await env.lock('row')).toBeNull();
    (release as () => void)();
    await new Promise((resolve) => setImmediate(resolve));
    expect(manager.held.size).toBe(0);
    expect(await env.lock('row')).toBeTypeOf('function');
  });

  it('блокировок в браузере нет или они запрещены — unsupported', async () => {
    vi.stubGlobal('navigator', {});
    expect(await pageEnv().lock('row')).toBe('unsupported');
    const refuse = { request: () => Promise.reject(new Error('refused')) };
    vi.stubGlobal('navigator', { locks: refuse });
    expect(await pageEnv().lock('row')).toBe('unsupported');
  });
});
