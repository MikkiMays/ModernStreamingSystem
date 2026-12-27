// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { DERIVE_MAX } from '../state';
import { Budget } from './budget';

/** Сколько подряд пропустит ведро в один и тот же миг. */
const burst = (budget: Budget, from: string, kind: 'key' | 'need' | 'beat', at: number, tries = 10_000) => {
  let passed = 0;
  while (passed < tries && budget.take(from, kind, at)) passed++;
  return passed;
};

describe('предел входящих сообщений', () => {
  it('по умолчанию запас — четверть минутного предела, у каждого вида свой', () => {
    const budget = new Budget();
    expect(burst(budget, 'row', 'key', 0)).toBe(60);
    expect(burst(budget, 'row', 'need', 0)).toBe(30);
    expect(burst(budget, 'row', 'beat', 0)).toBe(10);
  });

  it('ведро наполняется ровно: за секунду — шестидесятая доля, а больше запаса не копится', () => {
    const budget = new Budget();
    burst(budget, 'row', 'key', 1000);
    expect(budget.take('row', 'key', 1249)).toBe(false);
    expect(budget.take('row', 'key', 1251)).toBe(true);
    expect(burst(budget, 'row', 'key', 3251)).toBe(8);
    expect(burst(budget, 'row', 'key', 10_000_000)).toBe(60);
  });

  it('у каждой строки своё ведро: заговорившая без остановки не мешает другим', () => {
    const budget = new Budget();
    burst(budget, 'loud', 'key', 0);
    for (let i = 0; i < 20_000; i++) budget.take('loud', 'key', 0);
    expect(burst(budget, 'quiet', 'key', 0)).toBe(60);
  });

  it('общий предел — на все строки и виды вместе, и отказ по нему ведра строки не тратит', () => {
    const budget = new Budget({ all: { burst: 100, perMinute: 60 } });
    expect(burst(budget, 'one', 'key', 0)).toBe(60);
    expect(burst(budget, 'two', 'key', 0)).toBe(40);
    expect(burst(budget, 'three', 'need', 0)).toBe(0);
    // Через минуту общего прибавилось 60: второй строке их хватает на весь её запас.
    expect(burst(budget, 'two', 'key', 60_000)).toBe(60);
  });

  it('шаги вывода — своим ведром строки: берутся числом, общего предела сообщений не тратят', () => {
    const budget = new Budget({ all: { burst: 1, perMinute: 1 } });
    expect(budget.derive('row', 2 * DERIVE_MAX - 1, 0)).toBe(true);
    // Не хватает на все — не берётся ничего.
    expect(budget.derive('row', 2, 0)).toBe(false);
    expect(budget.derive('row', 1, 0)).toBe(true);
    expect(budget.derive('row', 1, 0)).toBe(false);
    expect(budget.derive('other', 2 * DERIVE_MAX, 0)).toBe(true);
    expect(budget.derive('row', DERIVE_MAX, 30_000)).toBe(true);
    expect(budget.derive('row', 1, 30_000)).toBe(false);
    expect(budget.take('row', 'key', 30_000)).toBe(true);
  });

  it('вывод одной строки запасов других не меняет: ни своих у них, ни общего', () => {
    const left = (steps: number) => {
      const budget = new Budget({ all: { burst: 150, perMinute: 60 } });
      // Общее ведро уже в деле: полным его вывод и не нашёл бы.
      expect(budget.take('two', 'key', 0)).toBe(true);
      for (let i = 0; i < 10; i++) budget.derive('one', steps, 0);
      return [
        budget.derive('two', 2 * DERIVE_MAX, 0),
        ...(['key', 'need', 'beat'] as const).map((kind) => burst(budget, 'two', kind, 0)),
        // Остаток общего: свои запасы третьей больше него.
        burst(budget, 'three', 'key', 0),
      ];
    };
    expect(left(0)).toEqual([true, 59, 30, 10, 50]);
    expect(left(DERIVE_MAX)).toEqual(left(0));
  });

  it('отказ ведра не заводит: имена, которым отказано, памяти не занимают', () => {
    const budget = new Budget({ all: { burst: 1, perMinute: 1 } });
    expect(budget.take('row', 'key', 0)).toBe(true);
    for (let i = 0; i < 100; i++) {
      expect(budget.take(`row ${i}`, 'key', 0)).toBe(false);
      expect(budget.derive(`row ${i}`, 2 * DERIVE_MAX + 1, 0)).toBe(false);
    }
    expect(budget.size).toBe(1);
  });

  it('пределы можно назвать свои', () => {
    const budget = new Budget({ need: { burst: 2, perMinute: 60 } });
    expect(burst(budget, 'row', 'need', 0)).toBe(2);
    expect(budget.take('row', 'need', 1000)).toBe(true);
    expect(burst(budget, 'row', 'key', 0)).toBe(60);
  });

  it('полные вёдра забыты: сколько строк ни назови, память не растёт', () => {
    const budget = new Budget();
    for (let i = 0; i < 100_000; i++) budget.take(`row ${i}`, 'beat', i * 10);
    expect(budget.size).toBeLessThan(5000);
  });
});
