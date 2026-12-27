// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { type Harness, harness, ME, range, row, snapshotOf, START } from './testing';
import type { Tile } from './types';

const tileOf = ({ machine }: Harness, n: number): Tile | undefined =>
  machine.view().tiles.find((tile) => tile.member === row(n))?.tile;
const shownGone = ({ take }: Harness) =>
  take('metric').filter((metric) => metric.name === 'gone_shown').length;

interface RosterDebug {
  roster: { memory: number; gone: Record<string, number> };
}
/** Временная проверка: миг ухода наблюдаем через `send.expire` с задачи 5. */
const debugOf = ({ machine }: Harness) => (machine.debug() as RosterDebug).roster;

describe('снимки: уход строки', () => {
  it('вернулась раньше секунды — не ушла, и отсчёт начинается заново', () => {
    const h = harness();
    h.feed(snapshotOf(1, [1, 2]));
    h.advance(100);
    h.feed(snapshotOf(2, [2]));
    h.advance(999);
    h.feed(snapshotOf(3, [1, 2]));
    h.advance(5000);
    expect(tileOf(h, 1)).toBe('waiting');
    h.feed(snapshotOf(4, [2]));
    h.advance(999);
    h.feed(snapshotOf(5, [1, 2]));
    expect(tileOf(h, 1)).toBe('waiting');
    expect(shownGone(h)).toBe(0);
  });

  it('секунда не внутри — ушла навсегда; каждое новое появление — плитка и одна метрика', () => {
    const h = harness();
    h.feed(snapshotOf(1, [1, 2]));
    h.feed(snapshotOf(2, [2]));
    h.advance(1000);
    expect(tileOf(h, 1)).toBeUndefined();
    h.feed(snapshotOf(3, [1, 2]));
    h.feed(snapshotOf(4, [1, 2]));
    h.advance(60_000);
    expect(tileOf(h, 1)).toBe('reconnect');
    expect(tileOf(h, 2)).toBe('waiting');
    expect(shownGone(h)).toBe(1);
    h.feed(snapshotOf(5, [2]));
    h.feed(snapshotOf(6, [1, 2]));
    expect(tileOf(h, 1)).toBe('reconnect');
    expect(shownGone(h)).toBe(1);
  });

  it('«у двери» и «нет в снимке» — одно и то же', () => {
    const h = harness();
    h.feed(snapshotOf(1, [1, 2]));
    h.feed(snapshotOf(2, [2], { door: [1] }));
    h.advance(400);
    h.feed(snapshotOf(3, [2]));
    h.advance(400);
    h.feed(snapshotOf(4, [2], { door: [1] }));
    h.advance(200);
    h.feed(snapshotOf(5, [1, 2]));
    expect(tileOf(h, 1)).toBe('reconnect');
  });

  it('строка, не бывшая внутри, не уходит: дождалась у двери — вошла', () => {
    const h = harness();
    h.feed(snapshotOf(1, [2], { door: [1] }));
    h.feed(snapshotOf(2, [2]));
    h.advance(10_000);
    h.feed(snapshotOf(3, [1, 2]));
    expect(tileOf(h, 1)).toBe('waiting');
  });

  it('[Р1] хозяин опоздал на 5 с — миг ухода равен сроку, а не мигу вызова', () => {
    const h = harness();
    h.feed(snapshotOf(1, [1]));
    h.feed(snapshotOf(2, []));
    expect(h.machine.deadline()).toBe(START + 1000);
    h.feed({ type: 'tick' }, START + 6000);
    expect(debugOf(h).gone).toEqual({ [row(1)]: START + 1000 });
  });

  it('цена логического времени: возвращение, увиденное после срока, ушедшую не возвращает', () => {
    const h = harness();
    h.feed(snapshotOf(1, [1]));
    h.feed(snapshotOf(2, []));
    // Хозяин спал: снимок с вернувшейся строкой подан позже секунды.
    h.feed(snapshotOf(3, [1]), START + 3000);
    expect(tileOf(h, 1)).toBe('reconnect');
  });

  it('[Р2] снимок с меньшим номером ничего не меняет, с тем же — обрабатывается', () => {
    const h = harness();
    h.feed(snapshotOf(5, [1, 2]));
    h.feed(snapshotOf(6, [2]));
    expect(h.feed(snapshotOf(5, [1, 2, 3]))).toEqual([]);
    h.advance(1000);
    h.feed(snapshotOf(4, [1, 2]));
    expect(tileOf(h, 1)).toBeUndefined();
    h.feed(snapshotOf(6, [2, 3]));
    expect(tileOf(h, 3)).toBe('waiting');
  });

  it('строка, названная в снимке дважды по-разному, — не внутри', () => {
    const h = harness();
    h.feed(snapshotOf(1, [1, 2]));
    h.feed({
      type: 'snapshot',
      seq: 2,
      telegram: false,
      rows: [
        { member: row(1), inside: false },
        { member: row(1), inside: true },
        { member: row(2), inside: true },
        { member: ME, inside: true },
      ],
    });
    expect(h.machine.view().tiles).toEqual([{ member: row(2), tile: 'waiting' }]);
    h.advance(1000);
    h.feed(snapshotOf(3, [1, 2]));
    expect(tileOf(h, 1)).toBe('reconnect');
  });
});

describe('снимки: собственная строка', () => {
  it('[Р4] нет в снимке или у двери — ждём; была внутри и перестала — конец', () => {
    for (const self of ['absent', 'door'] as const) {
      const h = harness();
      h.feed(snapshotOf(1, [1], { self }));
      expect(h.machine.view().phase).toBe('idle');
      h.feed(snapshotOf(2, [1]));
      expect(h.machine.view().phase).not.toBe('ended');
      h.log.length = 0;
      const last = h.feed(snapshotOf(3, [1], { self }));
      expect(last).toEqual([
        { type: 'publish', allowed: false },
        { type: 'send.expire', upTo: 0, at: START },
        { type: 'view' },
      ]);
      expect(h.machine.view()).toMatchObject({ phase: 'ended', publish: false, rcp: [], tiles: [] });
      expect(h.machine.deadline()).toBeNull();
      expect(h.feed(snapshotOf(4, [1]))).toEqual([]);
      expect(h.feed({ type: 'fault' })).toEqual([]);
    }
  });

  it('строки последнего снимка не обрабатываются: уходов по нему нет', () => {
    const h = harness();
    h.feed(snapshotOf(1, [1]));
    h.feed(snapshotOf(2, [], { self: 'door' }));
    h.advance(5000);
    expect(debugOf(h).gone).toEqual({});
  });

  it('своей строки среди плиток нет', () => {
    const h = harness();
    h.feed(snapshotOf(1, [2, 1]));
    expect(h.machine.view().tiles.map((tile) => tile.member)).toEqual([row(1), row(2)]);
  });
});

describe('[Р3] память о виденных внутри', () => {
  /** Пачки по сто строк входят и уходят, пока памяти не станет мало; строка `keep` всё время внутри. */
  function churn(h: Harness, keep: number, first: number, count: number, seq: number): number {
    for (let n = first; n < first + count; n += 100) {
      h.feed(snapshotOf(seq++, [keep, ...range(n, 100)]));
      h.feed(snapshotOf(seq++, [keep]));
      h.advance(1000);
    }
    return seq;
  }
  const overflowed = ({ log }: Harness) =>
    log.filter((effect) => effect.type === 'metric' && effect.name === 'memory_overflow').length;

  it('5000 строк входят и уходят: в памяти 4096, метрика одна, живущая внутри не забыта', () => {
    const h = harness();
    let seq = churn(h, 1, 100, 4000, 1);
    expect(debugOf(h).memory).toBe(4001);
    expect(h.machine.view().overflow).toBe(false);
    seq = churn(h, 1, 4100, 1000, seq);
    expect(debugOf(h).memory).toBe(4096);
    expect(h.machine.view().overflow).toBe(true);
    expect(overflowed(h)).toBe(1);
    // Забыта самая давняя из ушедших: показанная снова, она «впервые», а не «ушедшая».
    h.feed(snapshotOf(seq++, [1, 100, 5000]));
    expect(tileOf(h, 100)).toBe('waiting');
    expect(tileOf(h, 5000)).toBe('reconnect');
    // Уход той, что всё это время была внутри, замечен.
    h.feed(snapshotOf(seq++, []));
    h.advance(1000);
    h.feed(snapshotOf(seq++, [1]));
    expect(tileOf(h, 1)).toBe('reconnect');
  });

  it('строка, у которой идёт секунда ухода, не забывается, и уход её замечен в срок', () => {
    const h = harness();
    // Строка 1 — самая давняя; к мигу переполнения у неё идёт секунда ухода.
    let seq = churn(h, 1, 100, 4000, 1);
    h.feed(snapshotOf(seq++, [2]));
    h.advance(500);
    h.feed(snapshotOf(seq++, [2, ...range(9000, 200)]));
    expect(h.machine.view().overflow).toBe(true);
    expect(debugOf(h).memory).toBe(4096);
    h.advance(499);
    expect(debugOf(h).gone[row(1)]).toBeUndefined();
    h.advance(1);
    expect(debugOf(h).gone[row(1)]).toBe(h.now());
  });

  it('снимок с 4200 строками внутри: лишние в память не попали', () => {
    const h = harness();
    h.feed(snapshotOf(1, range(1, 4200)));
    expect(debugOf(h).memory).toBe(4096);
    expect(h.machine.view().overflow).toBe(true);
    expect(overflowed(h)).toBe(1);
    h.feed(snapshotOf(2, []));
    h.advance(1000);
    h.feed(snapshotOf(3, [4096, 4097]));
    expect(tileOf(h, 4096)).toBe('reconnect');
    expect(tileOf(h, 4097)).toBe('waiting');
  });
});
