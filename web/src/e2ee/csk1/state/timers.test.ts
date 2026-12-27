// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { Timers } from './timers';

describe('таблица сроков', () => {
  const drain = (timers: Timers, upTo: number) => {
    const fired: [string, number][] = [];
    for (let due = timers.pop(upTo); due; due = timers.pop(upTo)) fired.push([due.key, due.at]);
    return fired;
  };

  it('отдаёт по возрастанию срока, а равные — в порядке постановки', () => {
    const timers = new Timers();
    timers.set('late', 30);
    timers.set('second', 20);
    timers.set('third', 20);
    timers.set('first', 10);
    expect(drain(timers, 25)).toEqual([
      ['first', 10],
      ['second', 20],
      ['third', 20],
    ]);
    expect(timers.next()).toBe(30);
  });

  it('новый срок того же ключа заменяет прежний и встаёт в очередь равных последним', () => {
    const timers = new Timers();
    timers.set('a', 10);
    timers.set('b', 20);
    timers.set('a', 20);
    expect(timers.at('a')).toBe(20);
    expect(drain(timers, 100)).toEqual([
      ['b', 20],
      ['a', 20],
    ]);
  });

  it('срок, поставленный между двумя pop, отдаётся в том же проходе', () => {
    const timers = new Timers();
    timers.set('a', 10);
    timers.set('c', 30);
    expect(timers.pop(30)).toEqual({ key: 'a', at: 10 });
    timers.set('b', 15);
    expect(drain(timers, 30)).toEqual([
      ['b', 15],
      ['c', 30],
    ]);
  });

  it('снятый срок не срабатывает; пустая таблица — null', () => {
    const timers = new Timers();
    expect(timers.next()).toBeNull();
    timers.set('a', 10);
    timers.clear('a');
    timers.clear('неизвестный');
    expect(timers.at('a')).toBeNull();
    expect(timers.next()).toBeNull();
    expect(timers.pop(100)).toBeNull();
  });

  it('миллион замен одного срока не растит память', () => {
    const timers = new Timers();
    for (let i = 0; i < 1_000_000; i++) timers.set('a', i);
    expect(timers.size).toEqual({ live: 1, stored: expect.any(Number) });
    expect(timers.size.stored).toBeLessThan(200);
    expect(drain(timers, 1e9)).toEqual([['a', 999_999]]);
  });

  it('совпадает с простой моделью на случайных действиях', () => {
    let seed = 7;
    const random = (n: number) => (seed = (seed * 48_271) % 2_147_483_647) % n;
    const timers = new Timers();
    let model: { key: string; at: number; order: number }[] = [];
    for (let step = 0; step < 20_000; step++) {
      const key = `k${random(40)}`;
      const kind = random(4);
      if (kind < 2) {
        const at = random(500);
        timers.set(key, at);
        model = [...model.filter((one) => one.key !== key), { key, at, order: step }];
      } else if (kind === 2) {
        timers.clear(key);
        model = model.filter((one) => one.key !== key);
      } else {
        const upTo = random(500);
        const due = model.filter((one) => one.at <= upTo).sort((a, b) => a.at - b.at || a.order - b.order)[0];
        expect(timers.pop(upTo)).toEqual(due ? { key: due.key, at: due.at } : null);
        model = model.filter((one) => one !== due);
      }
      expect(timers.next()).toBe(model.length ? Math.min(...model.map((one) => one.at)) : null);
    }
  });
});
