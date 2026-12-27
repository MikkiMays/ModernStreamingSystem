// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { withLimit } from './limits';
import type { KeyLimit } from './messages';

const build = (now: number, ...limits: [number, number][]) =>
  limits.reduce<KeyLimit[]>((known, [upTo, at]) => withLimit(known, { upTo, at }, now), []);
const pairs = (limits: readonly KeyLimit[]) => limits.map(({ upTo, at }) => [upTo, at]);

describe('пределы перехода', () => {
  it('остаются только те, которых не покрывает другой: больше поколений и не позже', () => {
    expect(pairs(build(0, [1, 500], [3, 900], [2, 950]))).toEqual([
      [1, 500],
      [3, 900],
    ]);
    expect(pairs(build(0, [1, 500], [2, 600], [3, 400]))).toEqual([[3, 400]]);
    expect(pairs(build(0, [2, 500], [2, 500]))).toEqual([[2, 500]]);
    expect(pairs(build(0, [2, 500], [2, 400]))).toEqual([[2, 400]]);
    expect(pairs(build(0, [2, 500], [3, 500]))).toEqual([[3, 500]]);
  });

  it('наступившие сходятся в один — с наибольшим поколением, в каком бы порядке ни наступали', () => {
    expect(pairs(build(1000, [1, 500], [3, 900], [2, 100]))).toEqual([[3, 900]]);
    expect(pairs(build(1000, [3, 900], [4, 1000], [5, 1001]))).toEqual([
      [4, 1000],
      [5, 1001],
    ]);
    // Наступивший покрывает и будущий предел меньшего поколения.
    expect(pairs(build(1000, [2, 5000], [3, 900]))).toEqual([[3, 900]]);
  });

  it('миг, который не число, — уже наступивший', () => {
    expect(pairs(build(0, [1, 500], [3, NaN], [2, 100]))).toEqual([[3, NaN]]);
    expect(build(0, [1, 500], [3, '9e99' as unknown as number], [4, 100])).toHaveLength(2);
  });
});
