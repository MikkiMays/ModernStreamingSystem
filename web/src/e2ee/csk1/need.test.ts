// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { type Bytes, compare, concat, u32, u8 } from './bytes';
import { buildNeed, FRESH, type Need, parseNeed } from './need';
import { flip, hex, property, type Random, ROOM, sequence, toHex } from './test-kit';

const MEMBER = sequence(16, 0x20);
/** Строки по возрастанию: первый байт — номер. */
const row = (i: number) => concat(u8(i), sequence(15));
const ask = (i: number, haveList = 0, haveKey = 0) => ({ sender: row(i), haveList, haveKey });
const via = (i: number, g = 1) => ({ voucher: row(i), g });
const times = <T>(count: number, make: (i: number) => T) => Array.from({ length: count }, (_, i) => make(i));

type Changes = Partial<{ type: number; room: Bytes; count: number; viaCount: number; tail: Bytes }> &
  Partial<Pick<Need, 'asks' | 'vias'>>;

/** Раскладка §9.1, записанная второй раз. */
function layout(changes: Changes = {}): Bytes {
  const field = {
    type: 0x20,
    room: ROOM,
    asks: [ask(1, 7, 5)],
    vias: [via(2, 9)],
    tail: hex(''),
    ...changes,
  };
  return concat(
    hex('63736b31'),
    u8(field.type),
    field.room,
    MEMBER,
    u8(field.count ?? field.asks.length),
    ...field.asks.flatMap(({ sender, haveList, haveKey }) => [sender, u32(haveList), u32(haveKey)]),
    u8(field.viaCount ?? field.vias.length),
    ...field.vias.flatMap(({ voucher, g }) => [voucher, u32(g)]),
    field.tail,
  );
}
const build = ({ asks = [ask(1, 7, 5)], vias = [via(2, 9)] }: Changes = {}) =>
  buildNeed(ROOM, MEMBER, asks, vias);

describe('запрос `need` (§9.1)', () => {
  it('раскладка; разобранное — то же, что собранное', () => {
    const need = build();
    expect(toHex(need.bytes)).toBe(toHex(layout()));
    expect(parseNeed(need.bytes, ROOM)).toEqual(need);
  });

  it('просьба о свежем поколении — haveKey = 0xFFFFFFFF; нули — ничего нет', () => {
    expect(FRESH).toBe(0xffffffff);
    const asks = [ask(1, 3, FRESH), ask(2, 0, 0)];
    expect(parseNeed(build({ asks }).bytes, ROOM)!.asks).toEqual(asks);
  });

  it('наибольшие номера: haveList, haveKey и поколение подсказки — 0xFFFFFFFE', () => {
    const full = build({ asks: [ask(1, FRESH - 1, FRESH - 1)], vias: [via(2, FRESH - 1)] });
    expect(parseNeed(full.bytes, ROOM)).toEqual(full);
  });

  it('наибольший — 64 записи и 4 подсказки — 1655 байт; подсказок может не быть', () => {
    const full = build({ asks: times(64, ask), vias: times(4, via) });
    expect(full.bytes).toHaveLength(1655);
    expect(parseNeed(full.bytes, ROOM)).toEqual(full);
    expect(parseNeed(build({ vias: [] }).bytes, ROOM)!.vias).toEqual([]);
  });

  it.each<[string, Changes]>([
    ['ни одной записи', { asks: [] }],
    ['65 записей', { asks: times(65, ask) }],
    ['5 подсказок', { vias: times(5, via) }],
    ['записи в обратном порядке', { asks: [ask(2), ask(1)] }],
    ['одна строка дважды', { asks: [ask(1), ask(1)] }],
    ['одна строка дважды с разными номерами', { asks: [ask(1, 1, 1), ask(1, 2, 2)] }],
    ['подсказки в обратном порядке', { vias: [via(2), via(1)] }],
    ['повтор подсказки', { vias: [via(1, 3), via(1, 4)] }],
    ['подсказка о поколении 0', { vias: [via(1, 0)] }],
    ['подсказка о поколении 0xFFFFFFFF', { vias: [via(1, FRESH)] }],
    ['haveList = 0xFFFFFFFF: это знак поля haveKey', { asks: [ask(1, FRESH, 0)] }],
  ])('отказ: %s — и RangeError у сборки', (_, changes) => {
    expect(parseNeed(layout(changes), ROOM)).toBeNull();
    expect(() => build(changes)).toThrow(RangeError);
  });

  it.each<[string, Changes]>([
    ['чужой тип', { type: 0x21 }],
    ['чужой ROOM', { room: flip(ROOM) }],
    ['счётчик записей больше', { count: 2 }],
    ['счётчик записей меньше', { count: 0 }],
    ['счётчик подсказок больше', { viaCount: 2 }],
    ['счётчик подсказок меньше', { viaCount: 0 }],
    ['лишний байт', { tail: hex('00') }],
  ])('отказ: %s', (_, changes) => {
    expect(parseNeed(layout(changes), ROOM)).toBeNull();
  });

  it('отказ при любой неполной длине', () => {
    const { bytes } = build();
    for (let length = 0; length < bytes.length; length++)
      expect(parseNeed(bytes.slice(0, length), ROOM)).toBeNull();
  });

  it('неверный вход сборки — RangeError', () => {
    expect(() => buildNeed(sequence(15), MEMBER, [ask(1)], [])).toThrow(RangeError);
    expect(() => buildNeed(ROOM, sequence(15), [ask(1)], [])).toThrow(RangeError);
    expect(() => build({ asks: [{ ...ask(1), sender: sequence(15) }] })).toThrow(RangeError);
    expect(() => build({ asks: [ask(1, 2 ** 32)] })).toThrow(RangeError);
    expect(() => build({ asks: [ask(1, 0, -1)] })).toThrow(RangeError);
    expect(() => build({ vias: [{ voucher: sequence(17), g: 1 }] })).toThrow(RangeError);
  });

  it('кодирование однозначно: parse(build(x)) = x, build(parse(b)) = b', () =>
    property(60, (random) => {
      const rows = (count: number) => times(count, () => random.bytes(16)).sort(compare);
      const some = (it: Random) => it.pick([0, 1, FRESH - 1, it.int(0, FRESH - 1)]);
      const asks = rows(random.int(1, 64)).map((sender) => ({
        sender,
        haveList: some(random),
        haveKey: random.pick([FRESH, some(random)]),
      }));
      const vias = rows(random.int(0, 4)).map((voucher) => ({ voucher, g: random.int(1, FRESH - 1) }));
      const member = random.bytes(16);
      const built = buildNeed(ROOM, member, asks, vias);
      const parsed = parseNeed(built.bytes, ROOM)!;
      expect({ member: parsed.member, asks: parsed.asks, vias: parsed.vias }).toEqual({ member, asks, vias });

      // Испорченный запрос не подписан и может остаться верным — но тогда собирается в те же байты.
      const noisy = flip(built.bytes, random.int(0, built.bytes.length * 8 - 1));
      const other = parseNeed(noisy, ROOM);
      if (other)
        expect(toHex(buildNeed(ROOM, other.member, other.asks, other.vias).bytes)).toBe(toHex(noisy));
    }));

  it('случайные байты разбор не роняют', () =>
    property(200, (random) => {
      const start = concat(hex('63736b3120'), ROOM, random.bytes(random.int(0, 120)));
      expect(() => parseNeed(start, ROOM)).not.toThrow();
    }));
});
