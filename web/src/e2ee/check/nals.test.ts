// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { concat, hex, unhex } from '../cfe1/bytes';
import { layouts } from '../cfe1/codecs/index';
import { nalsOf, sample } from '../cfe1/testing';
import { describeFrame, FOREIGN_SETS, withoutSets, withSets } from './nals';

const first = (name: string) => sample(name).frames[0]!;

describe('наборы параметров в кадре', () => {
  it('типы NAL, тип слайса и наборы ключевого кадра', () => {
    const shape = describeFrame('h264', first('h264-main-320x180').data);
    expect(shape.types).toEqual([7, 8, 6, 5]);
    expect(shape.sliceType).toBe(7);
    expect(shape.sets.map((set) => set.slice(0, 2))).toEqual(['67', '68']);
    expect(describeFrame('h265', first('h265-main-320x180').data)).toMatchObject({
      types: [32, 33, 34, 39, 20],
      sliceType: 2,
    });
  });
  it('в начале дельты — свой тип слайса и ни одного набора', () => {
    const delta = sample('h264-main-320x180').frames.find(({ key }) => !key)!;
    const shape = describeFrame('h264', delta.data);
    expect([5, 6]).toContain(shape.sliceType);
    expect(shape.sets).toEqual([]);
  });

  for (const [codec, name] of [
    ['h264', 'h264-main-320x180'],
    ['h265', 'h265-main-320x180'],
  ] as const) {
    it(`${codec}: без наборов остальные NAL — те же байты`, () => {
      const frame = first(name).data;
      const bare = withoutSets(codec, frame);
      expect(layouts[codec].own(bare)).toEqual([]);
      const sets = new Set(layouts[codec].own(frame).map(hex));
      expect(nalsOf(bare).map(hex)).toEqual(
        nalsOf(frame)
          .map(hex)
          .filter((nal) => !sets.has(nal)),
      );
    });
    it(`${codec}: чужие наборы встают на место своих, слайс тот же`, () => {
      const frame = first(name).data;
      const next = withSets(codec, frame, FOREIGN_SETS[codec]);
      expect(layouts[codec].own(next).map(hex)).toEqual(FOREIGN_SETS[codec].map(hex));
      expect(nalsOf(next).at(-1)).toEqual(nalsOf(frame).at(-1));
      expect(layouts[codec].plain(next, 0)).not.toBeNull();
    });
  }
  it('кадр без наборов чужих не получает: дельта остаётся дельтой', () => {
    const delta = sample('h264-main-320x180').frames.find(({ key }) => !key)!.data;
    expect(withSets('h264', delta, FOREIGN_SETS.h264)).toEqual(delta);
    expect(withoutSets('h264', delta)).toEqual(delta);
  });
  it('не Annex B — как пришёл', () => {
    const frame = concat([unhex('112233')]);
    expect(withoutSets('h264', frame)).toEqual(frame);
    expect(describeFrame('h264', frame)).toEqual({ types: [], sliceType: null, sets: [] });
  });
});
