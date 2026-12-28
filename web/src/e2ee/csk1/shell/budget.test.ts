// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { DERIVE_MAX } from '../state';
import { Budget } from './budget';
import type { PacketKind } from './entrance';

/** Сколько подряд пропустит ведро в один и тот же миг. */
const burst = (budget: Budget, from: string, kind: PacketKind, at: number, tries = 10_000) => {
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
    expect(burst(budget, 'row', 'ask', 0)).toBe(30);
    expect(burst(budget, 'row', 'hist', 0)).toBe(30);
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

describe('предел своих сообщений чата', () => {
  /** Сколько своих сообщений вышло за самую полную минуту из `minutes`, если просить без остановки. */
  const busiest = (minutes: number, spend: (at: number) => boolean) => {
    const sent: number[] = [];
    for (let at = 0; at < minutes * 60_000; at += 50) if (spend(at)) sent.push(at);
    return Math.max(...sent.map((from) => sent.filter((at) => at >= from && at < from + 60_000).length));
  };

  it('одному просящему — ответ в секунду, и отказ ему не мешает другим', () => {
    const budget = new Budget();
    expect(budget.answer('one', 0)).toBe(true);
    expect(budget.answer('one', 999)).toBe(false);
    expect(budget.answer('two', 999)).toBe(true);
    expect(budget.answer('one', 1000)).toBe(true);
  });

  it('одному просящему — не больше двенадцати ответов за любую минуту: чужих он не съест', () => {
    const budget = new Budget();
    const most = busiest(5, (at) => budget.answer('greedy', at));
    expect(most).toBeLessThanOrEqual(12);
    expect(most).toBeGreaterThan(10);
    // Шесть подряд — по одному в секунду; отказ не тратит ни общего запаса, ни чужого.
    const fresh = new Budget();
    const answered = Array.from({ length: 30 }, (_, i) => fresh.answer('greedy', i * 1000));
    expect(answered.filter(Boolean)).toHaveLength(8);
    for (let i = 0; i < 14; i++) expect(fresh.answer(`honest ${i}`, 29_000)).toBe(true);
  });

  it('просящий держится строже отвечающего: просьбу, дошедшую чуть раньше срока, не отвергнут', () => {
    const [mine, theirs] = [new Budget(), new Budget()];
    const asked: number[] = [];
    for (let at = 0, last = -Infinity; at < 300_000; at += 50) {
      if (at < last + 1100 || !mine.ask('row', at)) continue;
      // Первая шла долго, остальные — быстро; отдых считают от ответа.
      last = at + (asked.length ? 0 : 900);
      if (!theirs.answer('me', last)) expect.fail(`refused at ${at}`);
      asked.push(at);
    }
    expect(asked.length).toBeGreaterThan(30);
  });

  it('когда спросить снова, известно заранее', () => {
    const budget = new Budget();
    expect(budget.askAt('row', 0)).toBe(0);
    for (let i = 0; i < 5; i++) expect(budget.ask('row', 0)).toBe(true);
    expect(budget.ask('row', 0)).toBe(false);
    expect(budget.askAt('row', 0)).toBe(10_000);
    expect(budget.askAt('row', 4000)).toBe(10_000);
    expect(budget.askAt('other', 4000)).toBe(4000);
    expect(budget.ask('row', 10_000)).toBe(true);
    expect(budget.size).toBe(1);
  });

  it('ответов всем и своих просьб — не больше, чем примет ядро: шестьдесят за любую минуту', () => {
    const answers = new Budget();
    let turn = 0;
    expect(busiest(5, (at) => answers.answer(`row ${turn++ % 50}`, at))).toBeLessThanOrEqual(60);
    const asks = new Budget();
    const most = busiest(5, (at) => asks.ask(`row ${turn++ % 50}`, at));
    expect(most).toBeLessThanOrEqual(60);
    expect(most).toBeGreaterThan(50);
  });

  it('десяти новичкам разом хватает запаса; отказ общего предела запаса просящего не тратит', () => {
    const budget = new Budget();
    const answered = Array.from({ length: 30 }, (_, i) => budget.answer(`row ${i}`, 0));
    expect(answered.lastIndexOf(true)).toBeGreaterThanOrEqual(9);
    expect(budget.answer('late', 500)).toBe(false);
    // Общего снова хватает на один ответ — и он не ждёт своей секунды: ему ещё не отвечали.
    expect(budget.answer('late', 1350)).toBe(true);
  });

  it('свои сообщения запаса принимаемых не тратят', () => {
    const budget = new Budget();
    for (let i = 0; i < 40; i++) budget.ask('row', 0);
    for (let i = 0; i < 40; i++) budget.answer('row', 0);
    expect(burst(budget, 'row', 'ask', 0)).toBe(30);
  });
});
