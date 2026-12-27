// @vitest-environment node
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { WorkerClock } from './clock';

/** Повторимая случайность: упавший прогон обязан падать снова. */
function random(seed: number) {
  let state = seed;
  return () => {
    state = (state * 1103515245 + 12345) & 0x7fffffff;
    return state / 0x7fffffff;
  };
}

describe('часы воркера глазами страницы', () => {
  it('срок не позже назначенного и не раньше него больше, чем на наименьшую задержку', () => {
    for (let seed = 1; seed <= 300; seed++) {
      const next = random(seed);
      /** Начала часов расходятся на что угодно: воркер моложе страницы, а то и «старше» её. */
      const offset = (next() - 0.5) * 1e7;
      const clock = new WorkerClock();
      let page = next() * 1e6;
      let least = Number.POSITIVE_INFINITY;
      for (let i = 0; i < 20; i++) {
        page += next() * 5000;
        const latency = next() ** 4 * 3000;
        least = Math.min(least, latency);
        clock.heard(page - offset, page + latency);
        page += latency;
        const at = page + (next() - 0.3) * 1e5;
        // Миг, в который предел сработает на самом деле, — часами страницы.
        const acts = clock.toWorker(at) + offset;
        expect(acts).toBeLessThanOrEqual(at + 1e-6);
        expect(acts).toBeGreaterThanOrEqual(at - least - 1e-6);
      }
    }
  });

  it('миг от воркера не раньше настоящего и не позже нынешнего', () => {
    const clock = new WorkerClock();
    clock.heard(1000, 5040); // разница 4000, дошло за 40
    expect(clock.toPage(1500, 9000)).toBe(5540);
    expect(clock.toPage(1500, 5510)).toBe(5510);
    clock.heard(2000, 6003);
    expect(clock.toPage(1500, 9000)).toBe(5503);
    clock.heard(3000, 7100); // задержалось: о разнице это не говорит ничего нового
    expect(clock.toPage(1500, 9000)).toBe(5503);
  });

  it('пока не слышали ничего, переводить нечем; «уже» и «никогда» остаются собой', () => {
    const clock = new WorkerClock();
    expect(clock.known).toBe(false);
    clock.heard(NaN, 5);
    clock.heard(undefined as unknown as number, 5);
    expect(clock.known).toBe(false);
    clock.heard(10, 5);
    expect(clock.known).toBe(true);
    expect(clock.toWorker(Number.NEGATIVE_INFINITY)).toBe(Number.NEGATIVE_INFINITY);
    expect(clock.toWorker(Number.POSITIVE_INFINITY)).toBe(Number.POSITIVE_INFINITY);
    expect(clock.toWorker(100)).toBe(105);
  });
});

it('часов, которые переводит человек, в слое нет', () => {
  const files = readdirSync(import.meta.dirname).filter((name) => name.endsWith('.ts'));
  expect(files.length).toBeGreaterThan(15);
  const wall = /timeOrigin|Date\.now|new Date\b|Date\(\)/;
  const users = files.filter(
    (name) => !name.endsWith('.test.ts') && wall.test(readFileSync(join(import.meta.dirname, name), 'utf8')),
  );
  expect(users).toEqual([]);
});
