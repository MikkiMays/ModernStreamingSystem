import { describe, expect, it } from 'vitest';
import { liveJump, liveLatency } from './live-edge';

describe('liveLatency', () => {
  it('Twitch: объявлено 5 с, куски по 2 с — запас 6 с', () => {
    expect(liveLatency(5, Array(16).fill(2))).toBe(6);
  });
  it('объявленная совпадает с настоящей — поправки нет', () => {
    expect(liveLatency(2, [2, 2, 2])).toBeNull();
    expect(liveLatency(6, [6, 6, 5.9])).toBeNull();
  });
  it('не меньше 4 с при совсем коротких кусках', () => {
    expect(liveLatency(5, [1, 1, 1, 1])).toBe(4);
  });
  it('нет кусков или мусор — поправки нет', () => {
    expect(liveLatency(5, [])).toBeNull();
    expect(liveLatency(Number.NaN, [2, 2])).toBeNull();
  });
  it('средняя — по последним десяти кускам, мусорные длины не в счёт', () => {
    // Старые куски по 6 с в общей средней дали бы 4,7 с — и поправки не было бы.
    expect(liveLatency(6, [...Array(20).fill(6), ...Array(10).fill(2)])).toBe(6);
    expect(liveLatency(5, [2, Number.NaN, 0, 2])).toBe(6);
  });
});
describe('liveJump', () => {
  it('край впереди — прыгаем к нему', () => expect(liveJump(40, 50)).toBe(50));
  it('край позади (растущий преролл) — назад не идём', () => expect(liveJump(18, 10)).toBeNull());
  it('уже у края (меньше полсекунды) — не трогаем', () => expect(liveJump(49.8, 50)).toBeNull());
  it('край неизвестен — не прыгаем', () => expect(liveJump(40, null)).toBeNull());
});
