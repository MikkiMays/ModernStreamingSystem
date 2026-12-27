// @vitest-environment node
import { describe, expect, it } from 'vitest';
import type { Member } from '../state';
import { NO_KEYS_MAX, NoKeys } from './no-keys';

const [ANNA, BORIS] = ['1', '2'].map((digit) => `${digit.repeat(8)}-0000-4000-8000-000000000000`) as [
  Member,
  Member,
];
const range = (count: number) => Array.from({ length: count }, (_, i) => i);

describe('кадры без ключа: предел — один на отправителя', () => {
  it('сколько номеров ни назови, ждёт не больше четырёх, и время этого не меняет', () => {
    const noKeys = new NoKeys();
    const taken = range(256).filter((kid) => noKeys.admit(BORIS, kid, 0));
    expect(taken).toHaveLength(NO_KEYS_MAX);
    for (const at of range(100))
      for (const kid of range(256)) expect(noKeys.admit(BORIS, kid, at * 1000)).toBeNull();
    // Предел одного другого не касается.
    expect(noKeys.admit(ANNA, 1, 0)).not.toBeNull();
  });

  it('подано — место занято ещё секунду: за любую секунду не больше четырёх', () => {
    const noKeys = new NoKeys();
    const times: number[] = [];
    for (let at = 0; at < 10_000; at += 7) {
      const taken = noKeys.admit(BORIS, at % 256, at);
      if (!taken) continue;
      taken.waiting = false;
      times.push(at);
    }
    for (const from of times)
      expect(times.filter((at) => at >= from && at < from + 1000).length).toBeLessThan(5);
    expect(times.length).toBeGreaterThan(36);
  });

  it('номер, чьё событие ещё ждёт, второй раз места не занимает', () => {
    const noKeys = new NoKeys();
    const first = noKeys.admit(BORIS, 7, 0)!;
    expect(noKeys.admit(BORIS, 7, 1)).toBeNull();
    expect(range(3).map((kid) => noKeys.admit(BORIS, kid, 2))).not.toContain(null);
    first.waiting = false;
    expect(noKeys.admit(BORIS, 7, 999)).toBeNull();
    expect(noKeys.admit(BORIS, 7, 1000)).not.toBeNull();
  });

  it.each([1, 2, 3])(
    'честная смена ключа, %i номера разом: каждый слышен сразу и не реже раза в секунду',
    (count) => {
      const noKeys = new NoKeys();
      const heard = range(count).map((): number[] => []);
      for (let at = 0; at < 5000; at += 250)
        for (const kid of range(count)) {
          const taken = noKeys.admit(BORIS, kid, at);
          if (!taken) continue;
          taken.waiting = false;
          heard[kid]!.push(at);
        }
      for (const times of heard) {
        expect(times[0]).toBe(0);
        for (let i = 1; i < times.length; i++) expect(times[i]! - times[i - 1]!).toBeLessThanOrEqual(1000);
        expect(times.at(-1)).toBeGreaterThanOrEqual(4000);
      }
    },
  );

  it('помнится только ждущее и последняя секунда', () => {
    const noKeys = new NoKeys();
    for (const i of range(5000)) {
      const from = `${String(i).padStart(8, '0')}-0000-4000-8000-000000000000`;
      noKeys.admit(from, 0, i * 100)!.waiting = false;
    }
    expect(noKeys.size).toBeLessThan(12);
  });
});
