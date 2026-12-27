// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { advance, fakeClock } from './testing';
import { deadline } from './timers';

describe('срок ответа', () => {
  beforeEach(() => void fakeClock());
  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it('страница опаздывает каждый раз — лишний срок всё равно один', async () => {
    const now = performance.now.bind(performance);
    let late = 0;
    vi.spyOn(performance, 'now').mockImplementation(() => now() + late);
    const expired = vi.fn();
    deadline(1000, expired);
    late = 1000;
    await advance(1000);
    expect(expired).not.toHaveBeenCalled();
    late = 2000;
    await advance(1000);
    expect(expired).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });
});
