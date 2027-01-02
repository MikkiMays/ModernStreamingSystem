// @vitest-environment node
import { describe, expect, it } from 'vitest';
import {
  cardOf,
  type Harness,
  harness,
  hidOf,
  keyOf,
  metrics,
  range,
  row,
  snapshotOf,
  START,
  started,
} from './testing';
import type { Effect } from './types';

describe('машина: часы и пустое состояние', () => {
  it('новая машина ничего не решила и ничего не ждёт', () => {
    const { machine } = harness();
    expect(machine.deadline()).toBeNull();
    expect(machine.view()).toEqual({
      phase: 'idle',
      publish: false,
      send: null,
      hold: false,
      readers: null,
      rcp: [],
      ask: [],
      tiles: [],
      overall: 'ok',
      warnings: [],
      warningsMore: 0,
      overflow: false,
    });
    expect(() => JSON.stringify(machine.debug())).not.toThrow();
  });

  it('tick без сроков — ни одного действия', () => {
    const { feed } = harness();
    expect(feed({ type: 'tick' })).toEqual([]);
  });

  it('вход из прошлого обрабатывается в текущем времени и виден метрикой', () => {
    const { feed, now } = harness();
    feed({ type: 'tick' });
    expect(feed({ type: 'tick' }, now() - 5000)).toEqual([{ type: 'metric', name: 'clock_back' }]);
    expect(feed({ type: 'tick' }, now())).toEqual([]);
  });

  it('вход не по договору отбрасывается с метрикой, а не бросает', () => {
    const { machine } = harness();
    const wrong: unknown[] = [
      null,
      undefined,
      7,
      {},
      { type: 'nothing', at: 1 },
      { type: 'tick' },
      { type: 'tick', at: NaN },
      { type: 'tick', at: Infinity },
      { type: 'snapshot', at: 1, seq: 1, rows: null, telegram: false },
      { type: 'snapshot', at: 1, seq: 'x', rows: [], telegram: false },
      { type: 'snapshot', at: 1, seq: 1, rows: [null], telegram: false },
      { type: 'card', at: 1 },
      { type: 'key', at: 1, from: 'a', helloId: 'b', g: 1, run: 1, list: 'нет', hash: '', box: 'opened' },
      { type: 'need', at: 1, from: 'a', haveList: -1, haveKey: 0, vias: [] },
      { type: 'worker', at: 1, event: { kind: 'что-то' } },
      { type: 'posted', at: 1, id: 1, result: 'нет такого' },
    ];
    for (const input of wrong) {
      expect(machine.feed(input as never), JSON.stringify(input)).toEqual([
        { type: 'metric', name: 'bad_input' },
      ]);
    }
    expect(machine.deadline()).toBeNull();
  });

  it('пропуск в массиве — тоже не по договору: вход отброшен, машина работает дальше', () => {
    const h = started([1, 2]);
    const hole = new Array(1);
    for (const wrong of [
      { type: 'snapshot', seq: 2, telegram: false, rows: hole },
      { ...keyOf(1, 1), list: hole },
      { type: 'need', from: row(1), haveList: 1, haveKey: 1, vias: hole },
    ]) {
      expect(h.machine.feed({ ...wrong, at: h.now() } as never), wrong.type).toEqual([
        { type: 'metric', name: 'bad_input' },
      ]);
    }
    h.feed(keyOf(1, 1));
    expect(h.take('receive.set')).toMatchObject([{ from: row(1), g: 1 }]);
  });
});

describe('машина: порядок и остановка', () => {
  const kinds = (effects: Effect[]) => effects.map(({ type }) => type);

  it('сначала сроки, потом вход; view — последним и только при перемене', () => {
    const h = started([1, 2]);
    h.feed({ type: 'posted', id: 1, result: 'ok' });
    h.advance(1000);
    h.feed(snapshotOf(2, [1]));
    // К этому мигу строка 2 ушла: её сообщение уже не принимается, хотя пришло тем же входом.
    const effects = h.feed(keyOf(2, 1), h.now() + 1000);
    expect(kinds(effects)).toEqual(['send.expire', 'post.need', 'view']);
    expect(h.feed({ type: 'tick' })).toEqual([]);
  });

  it('fault оболочки — закрытая остановка: запрет публикации, срок ключам отправки, приём снят, дальше тишина', () => {
    const h = started([1, 2]);
    h.feed(keyOf(1, 1));
    h.feed(keyOf(2, 1, { to: [1] }));
    h.feed(keyOf(2, 2, { to: [1] }));
    expect(h.feed({ type: 'fault' })).toEqual([
      { type: 'publish', allowed: false },
      { type: 'send.expire', upTo: 1, at: START },
      { type: 'receive.remove', from: row(1), g: 1 },
      { type: 'receive.remove', from: row(2), g: 1 },
      { type: 'receive.remove', from: row(2), g: 2 },
      { type: 'metric', name: 'fault', reason: 'shell' },
      { type: 'view' },
    ]);
    expect(h.machine.view()).toMatchObject({
      phase: 'failed',
      publish: false,
      hold: false,
      rcp: [],
      tiles: [],
    });
    expect(h.machine.deadline()).toBeNull();
    for (const input of [snapshotOf(2, [1]), { type: 'armed' as const }, { type: 'fault' as const }])
      expect(h.feed(input)).toEqual([]);
    expect(JSON.parse(JSON.stringify(h.machine.debug()))).toMatchObject({ phase: 'failed' });
  });

  it('[Р3] один снимок не останавливает шифрование: четыре тысячи ушедших показаны внутри снова', () => {
    const h = started([]);
    const crowd = range(1, 4000);
    h.feed(snapshotOf(2, crowd));
    h.feed(snapshotOf(3, []));
    h.advance(1000);
    const seen = metrics(h.feed(snapshotOf(4, crowd)));
    expect(new Set(seen)).toEqual(new Set(['gone_shown']));
    expect(seen.length).toBeLessThanOrEqual(16);
    expect(h.machine.view().phase).toBe('running');
  });

  it('[Р3] тысяча строк с придержанными сообщениями ушла разом — одно held.drop', () => {
    const h = started([]);
    const crowd = range(1, 1000);
    h.feed(snapshotOf(2, crowd));
    for (const n of crowd) h.feed({ type: 'held', from: row(n), id: n });
    h.feed(snapshotOf(3, []));
    h.advance(1000);
    expect(h.take('held.drop').map(({ ids }) => [...ids].sort((a, b) => a - b))).toEqual([crowd]);
    expect(h.machine.view().phase).toBe('running');
  });

  it('[Р1] уход получателя при молчащем ядре: идеальный хозяин и опоздавший на 10 с решают одно и то же', () => {
    const safety = new Set<Effect['type']>(['send.expire', 'post.key', 'send.use', 'receive.remove']);
    /** С какими сроками ключ стоял у воркера последним: опоздавшему промежуточных не называют. */
    const lastTerms = (effects: Effect[]) =>
      Object.fromEntries(
        effects.flatMap((one) => (one.type === 'receive.set' ? [[`${one.from} ${one.g}`, one]] : [])),
      );
    const play = (wait: (h: Harness) => void) => {
      const h = started([1, 2, 3]);
      for (const n of [1, 2, 3]) h.feed(keyOf(n, 1, { to: [1, 2, 3].filter((other) => other !== n) }));
      h.feed({ type: 'posted', id: 1, result: 'ok' });
      h.advance(10_000);
      h.feed(snapshotOf(2, [1, 3]));
      h.feed(keyOf(1, 2, { to: [3] }));
      h.log.length = 0;
      wait(h);
      expect(h.machine.view().send).toEqual({ built: 2, active: 2, run: 2 });
      return { decided: h.log.filter(({ type }) => safety.has(type)), terms: lastTerms(h.log) };
    };
    const ideal = play((h) => h.advance(10_000));
    const late = play((h) => h.feed({ type: 'tick' }, h.now() + 10_000));
    expect(new Set(ideal.decided.map(({ type }) => type))).toEqual(safety);
    expect(Object.keys(ideal.terms).length).toBeGreaterThan(1);
    // Ключ, который опоздавший успел снять, он уже не ставит.
    const standing = Object.keys(late.terms);
    expect(standing.length).toBeGreaterThan(0);
    expect(late.terms).toEqual(Object.fromEntries(standing.map((key) => [key, ideal.terms[key]])));
    expect(late.decided).toEqual(ideal.decided);
    expect(ideal.decided).toContainEqual(
      expect.objectContaining({ type: 'post.key', list: [hidOf(1), hidOf(3)] }),
    );
  });

  it('карточка, закреплённая после конца, ничего не меняет', () => {
    const h = started([1]);
    h.feed(snapshotOf(2, [1], { self: 'absent' }));
    expect(h.feed(cardOf(2))).toEqual([]);
    expect(h.machine.view().phase).toBe('ended');
  });
});
