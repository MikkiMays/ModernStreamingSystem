// @vitest-environment node
import { describe, expect, it } from 'vitest';
import type { Pair } from './core';
import { OrderMemory } from './order';

const p = (generation: number, counter: number): Pair => ({ generation, counter });

/** Память одной привязки; `see` судит единицу и, если она согласована, отдаёт её. */
function memory(video: boolean, floor: Pair | null = null) {
  const order = new OrderMemory(floor);
  const judge = (pair: Pair, timestamp: number | undefined, key = false) =>
    order.judge(pair, timestamp, key, video);
  const deliver = (pair: Pair, timestamp: number | undefined, key = false) =>
    order.delivered(pair, timestamp, key, video);
  const see = (pair: Pair, timestamp: number | undefined, key = false) => {
    const verdict = judge(pair, timestamp, key);
    if (verdict === 'ok') deliver(pair, timestamp, key);
    return verdict;
  };
  return { judge, deliver, see };
}

describe('правило 1: пары и метки времени согласованы', () => {
  it('первая единица согласована всегда; дальше метка не убывает вместе с парой', () => {
    const { see, judge } = memory(false);
    expect(see(p(1, 10), 5000)).toBe('ok');
    expect(see(p(1, 11), 5960)).toBe('ok');
    expect(judge(p(1, 12), 5959), 'счётчик больше, метка меньше').toBe('order');
    expect(judge(p(1, 9), 5001), 'счётчик меньше, метка больше').toBe('order');
    expect(judge(p(1, 9), 4040), 'опоздавшая честная').toBe('ok');
  });

  it('судят ближайшие соседи с обеих сторон, а не последняя отданная', () => {
    const { see, judge } = memory(false);
    see(p(1, 10), 1000);
    see(p(1, 30), 3000);
    see(p(1, 20), 2000);
    expect(judge(p(1, 25), 2500)).toBe('ok');
    expect(judge(p(1, 25), 1999)).toBe('order');
    expect(judge(p(1, 25), 3001)).toBe('order');
    expect(judge(p(1, 15), 1500)).toBe('ok');
    expect(judge(p(1, 15), 2500)).toBe('order');
    see(p(1, 5), 500);
    see(p(1, 40), 4000);
    expect(judge(p(1, 25), 1999), 'и после отданных позже, но дальше стоящих').toBe('order');
    expect(judge(p(1, 25), 3001)).toBe('order');
  });

  it('равные метки согласованы: слои SVC одной картинки', () => {
    const { see } = memory(true);
    expect(see(p(1, 0), 900, true)).toBe('ok');
    expect([see(p(1, 1), 900), see(p(1, 2), 900), see(p(1, 3), 3900)]).toEqual(['ok', 'ok', 'ok']);
  });

  it('метка переходит через 2³²', () => {
    const { see, judge } = memory(false);
    see(p(1, 1), 0xffffff00);
    expect(see(p(1, 2), 0x000002c0)).toBe('ok');
    expect(judge(p(1, 3), 0xffffffff)).toBe('order');
    expect(judge(p(1, 0), 0xfffffb40)).toBe('ok');
    expect(judge(p(1, 0), 0x00000300)).toBe('order');
  });

  it('помнит 128 последних отданных: вытесненная больше не судит', () => {
    const { see, judge } = memory(false);
    see(p(1, 1000), 1_000_000);
    for (let i = 1; i <= 127; i++) see(p(1, 1000 + i), 1_000_000 + i * 960);
    expect(judge(p(1, 999), 1_000_001), 'ближайшая большая — ещё здесь').toBe('order');
    see(p(1, 1128), 1_000_000 + 128 * 960);
    expect(judge(p(1, 999), 1_000_001), 'теперь ближайшая — следующая за ней').toBe('ok');
    expect(judge(p(1, 999), 1_000_961)).toBe('order');
  });

  it('смена поколения памяти не обнуляет: соседями бывают единицы разных ключей', () => {
    const { see, judge } = memory(false);
    see(p(2, 900), 9000);
    see(p(3, 0), 9960);
    expect(judge(p(2, 901), 10_920), 'прежнее поколение с меткой позже нового').toBe('order');
    expect(judge(p(2, 901), 9500), 'и с меткой раньше').toBe('ok');
    expect(judge(p(2, 901), 8999), 'между ними судят обе').toBe('order');
    expect(judge(p(3, 1), 9959)).toBe('order');
  });

  it('без метки времени правило не применяется, и единица в память не ложится', () => {
    const { see, judge } = memory(false);
    see(p(1, 10), 1000);
    expect(see(p(1, 11), undefined)).toBe('ok');
    expect(see(p(1, 5), undefined)).toBe('ok');
    expect(judge(p(1, 12), 1000)).toBe('ok');
  });
});

describe('правило 2: ключевой кадр видео только вперёд', () => {
  it('пара ключевой больше предыдущей ключевой, пара остальных — больше последней ключевой', () => {
    const { see, judge } = memory(true);
    see(p(1, 10), 1000, true);
    see(p(1, 11), 2000);
    expect(judge(p(1, 9), 3000, true)).toBe('order');
    expect(judge(p(1, 10), 3000, true), 'та же пара').toBe('order');
    expect(judge(p(1, 9), 1000), 'дельта до ключевой, метка не раньше её').toBe('order');
    expect(judge(p(1, 12), 3000)).toBe('ok');
    expect(judge(p(1, 12), 3000, true)).toBe('ok');
  });

  it('ключевая начинает память правила 1 заново: новый слой после более поздних дельт старого', () => {
    const { see, judge } = memory(true);
    see(p(1, 10), 1000, true);
    see(p(1, 50), 5000);
    see(p(2, 3), 6000);
    expect(see(p(1, 40), 7000, true), 'пара меньше отданных дельт, метка больше').toBe('ok');
    expect(judge(p(1, 41), 7100), 'дельты нового слоя сверяются только с ней').toBe('ok');
    expect(judge(p(2, 4), 7200)).toBe('ok');
  });

  it('действует и без меток времени', () => {
    const { see, judge } = memory(true);
    see(p(1, 10), undefined, true);
    expect(judge(p(1, 9), undefined)).toBe('order');
    expect(judge(p(1, 9), undefined, true)).toBe('order');
    expect(judge(p(1, 11), undefined)).toBe('ok');
  });

  it('у звука ключевых нет', () => {
    const { see, judge } = memory(false);
    see(p(1, 10), 1000);
    expect(judge(p(1, 9), 1000)).toBe('ok');
  });
});

describe('опоздавшая единица видео', () => {
  it('не ключевая с меткой раньше последней ключевой — late, хотя правило 2 она тоже нарушила бы', () => {
    const { see, judge } = memory(true);
    see(p(1, 10), 1000, true);
    expect(judge(p(1, 9), 999)).toBe('late');
    expect(judge(p(1, 60), 999), 'и с большей парой: хвост прежнего слоя').toBe('late');
    expect(judge(p(1, 60), 1000), 'та же метка — не опоздавшая').toBe('ok');
  });

  it('ключевая с меньшей парой и более ранней меткой — late; одного из двух мало', () => {
    const { see, judge } = memory(true);
    see(p(2, 10), 1000, true);
    expect(judge(p(2, 9), 999, true)).toBe('late');
    expect(judge(p(1, 500), 999, true), 'прежнее поколение').toBe('late');
    expect(judge(p(2, 9), 1000, true), 'метка не раньше — нарушение правила 2').toBe('order');
    expect(judge(p(2, 9), 1001, true)).toBe('order');
    expect(judge(p(2, 9), undefined, true), 'метки нет — судит правило 2').toBe('order');
    expect(judge(p(2, 60), 999, true), 'пара больше — ключевой нового слоя').toBe('ok');
  });

  it('через перенос метки', () => {
    const { see, judge } = memory(true);
    see(p(1, 10), 0x00000010, true);
    expect(judge(p(1, 9), 0xfffffff0)).toBe('late');
    expect(judge(p(1, 11), 0x00000020)).toBe('ok');
  });

  it('у ключевой не было метки — не применяется', () => {
    const { see, judge } = memory(true);
    see(p(1, 10), undefined, true);
    expect(judge(p(1, 11), 5)).toBe('ok');
  });
});

describe('правило 3: нижняя граница новой привязки', () => {
  it('пара не больше границы — floor, раньше всех прочих правил', () => {
    const { see, judge } = memory(true, p(2, 10));
    for (const pair of [p(2, 10), p(2, 5), p(1, 9999)]) {
      expect(judge(pair, 100)).toBe('floor');
      expect(judge(pair, 100, true)).toBe('floor');
      expect(judge(pair, undefined)).toBe('floor');
    }
    expect(see(p(2, 11), 5000, true)).toBe('ok');
    expect(judge(p(2, 10), 4000), 'не late').toBe('floor');
    expect(judge(p(3, 0), 6000)).toBe('ok');
  });
});
