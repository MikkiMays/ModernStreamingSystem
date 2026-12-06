import { describe, expect, it } from 'vitest';
import { checkRange, fromMoscow, moscowIso, normalizeTime, roundUp5, toMoscow } from './time';
import { endOf } from './time-range';

describe('время пульта — по Москве', () => {
  it('московские дата и время ↔ момент, в ядро — ISO со смещением +03:00', () => {
    const ms = fromMoscow({ day: '2026-12-07', time: '04:00' })!;
    expect(new Date(ms).toISOString()).toBe('2026-12-07T01:00:00.000Z');
    expect(moscowIso(ms)).toBe('2026-12-07T04:00:00+03:00');
    expect(toMoscow(ms)).toEqual({ day: '2026-12-07', time: '04:00' });
    // Полночь по Москве — ещё предыдущий день по UTC.
    expect(toMoscow(Date.parse('2026-12-06T21:30:00Z'))).toEqual({ day: '2026-12-07', time: '00:30' });
  });

  it('время принимает «4:00», «0400», «04.00»; несуществующее — отказ', () => {
    expect(normalizeTime('4:00')).toBe('04:00');
    expect(normalizeTime('0400')).toBe('04:00');
    expect(normalizeTime('04.30')).toBe('04:30');
    expect(normalizeTime('24:00')).toBeNull();
    expect(normalizeTime('завтра')).toBeNull();
    expect(fromMoscow({ day: '2026-02-31', time: '04:00' })).toBeNull();
  });

  it('проверка окна: прошлое, конец раньше начала, длиннее 6 часов', () => {
    const now = Date.parse('2026-12-06T12:00:00Z');
    const hour = 3_600_000;
    expect(checkRange(now + hour, now + 2 * hour, { now })).toBeNull();
    expect(checkRange(now - hour, now + hour, { now })).toBe('startPast');
    expect(checkRange(now - hour, now + hour, { now, future: false })).toBeNull();
    expect(checkRange(now + hour, now + hour, { now })).toBe('endBeforeStart');
    expect(checkRange(now + hour, now + 8 * hour, { now })).toBe('tooLong');
    expect(checkRange(null, now, { now })).toBe('startInvalid');
    expect(checkRange(now + hour, null, { now })).toBe('endInvalid');
  });

  it('конец окна: быстрым отрезком или временем «по»; раньше начала — значит, на следующий день', () => {
    const start = fromMoscow({ day: '2026-12-07', time: '23:00' })!;
    expect(moscowIso(endOf(start, { span: 30, endTime: '' })!)).toBe('2026-12-07T23:30:00+03:00');
    expect(moscowIso(endOf(start, { span: null, endTime: '01:00' })!)).toBe('2026-12-08T01:00:00+03:00');
    expect(endOf(start, { span: null, endTime: '1 ч' })).toBeNull();
  });

  it('начало «через 15 минут» округляется до 5 минут', () => {
    expect(new Date(roundUp5(Date.parse('2026-12-06T12:07:10Z'))).toISOString()).toBe(
      '2026-12-06T12:10:00.000Z',
    );
  });
});
