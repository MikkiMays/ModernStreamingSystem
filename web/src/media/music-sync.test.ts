import { describe, expect, it } from 'vitest';
import {
  RATE_GAIN,
  RATE_LIMIT,
  SYNC_QUIET_S,
  SYNC_SEEK_S,
  clockPosition,
  expectedPosition,
  musicGain,
  planSync,
} from './music-sync';

const at = (drift: number, extra = {}) =>
  planSync({
    expected: 100,
    currentTime: 100 + drift,
    outputLatency: 0,
    playing: true,
    seekCost: 0,
    ...extra,
  });

/**
 * Расхождение без ошибки округления: одно из двух мест — ноль, и разность равна `drift` бит в бит.
 * Только так проверяется сам порог, а не его окрестность.
 */
const exact = (drift: number) =>
  planSync({
    expected: drift < 0 ? -drift : 0,
    currentTime: drift < 0 ? 0 : drift,
    outputLatency: 0,
    playing: true,
    seekCost: 0,
  });

describe('пороги', () => {
  it('значения — из спецификации', () => {
    expect([SYNC_QUIET_S, SYNC_SEEK_S, RATE_GAIN, RATE_LIMIT]).toEqual([0.008, 0.25, 0.5, 0.02]);
  });
});

describe('planSync', () => {
  it.each([
    [0, 'none', 1],
    [0.0079, 'none', 1],
    [-0.0079, 'none', 1],
    [0.0081, 'rate', 0.99595],
    [0.03, 'rate', 0.985],
    [-0.03, 'rate', 1.015],
    [0.04, 'rate', 0.98],
    [0.1, 'rate', 0.98],
    [-0.1, 'rate', 1.02],
    [0.2499, 'rate', 0.98],
    [-0.2499, 'rate', 1.02],
  ])('расхождение %f с → %s', (drift, kind, rate) => {
    const action = at(drift);
    expect(action.kind).toBe(kind);
    if (action.kind === 'rate') expect(action.rate).toBeCloseTo(rate, 5);
  });

  it('дальше четверти секунды — перемотка на общее место', () => {
    expect(at(0.2501)).toEqual({ kind: 'seek', to: 100 });
    expect(at(-0.2501)).toEqual({ kind: 'seek', to: 100 });
  });

  it('не играет, а должен — перемотка с поправкой на вывод и на саму перемотку', () => {
    expect(at(0, { playing: false, outputLatency: 0.05, seekCost: 0.08 })).toEqual({
      kind: 'seek',
      to: expect.closeTo(100.13, 5),
    });
  });

  it('задержка вывода входит в расхождение', () => {
    expect(at(0.05, { outputLatency: 0.05 }).kind).toBe('none');
    expect(at(0, { outputLatency: 0.2 })).toEqual({ kind: 'rate', rate: expect.closeTo(1.02, 5) });
  });

  // Пороги строгие: ровно на пороге действует более мягкая ступень. Знак расхождения ступень не меняет.
  it.each([
    // тишина ↔ подстройка скорости, 8 мс
    [0.007999, 'none', 1],
    [0.008, 'none', 1],
    [0.008001, 'rate', 0.9959995],
    [-0.007999, 'none', 1],
    [-0.008, 'none', 1],
    [-0.008001, 'rate', 1.0040005],
    // полка подстройки: ±2 % начиная с 40 мс
    [0.0399, 'rate', 0.98005],
    [0.04, 'rate', 0.98],
    [0.0401, 'rate', 0.98],
    [-0.0399, 'rate', 1.01995],
    [-0.04, 'rate', 1.02],
    [-0.0401, 'rate', 1.02],
    // подстройка ↔ перемотка, 250 мс
    [0.249999, 'rate', 0.98],
    [0.25, 'rate', 0.98],
    [0.250001, 'seek', 0],
    [-0.249999, 'rate', 1.02],
    [-0.25, 'rate', 1.02],
    [-0.250001, 'seek', 0.250001],
  ])('граница: расхождение ровно %f с → %s', (drift, kind, value) => {
    const action = exact(drift);
    expect(action.kind).toBe(kind);
    if (action.kind === 'rate') expect(action.rate).toBeCloseTo(value, 9);
    if (action.kind === 'seek') expect(action.to).toBe(value);
  });

  it('скорость не выходит за ±2 % ни при каком расхождении внутри четверти секунды', () => {
    for (let drift = -0.25; drift <= 0.25; drift += 0.001) {
      const action = exact(drift);
      if (action.kind !== 'rate') continue;
      expect(action.rate).toBeGreaterThanOrEqual(1 - RATE_LIMIT);
      expect(action.rate).toBeLessThanOrEqual(1 + RATE_LIMIT);
      // Опережает — медленнее, отстаёт — быстрее.
      expect(Math.sign(1 - action.rate)).toBe(Math.sign(drift));
    }
  });

  it('памяти нет: тот же вход — то же действие, сколько бы раз и в каком бы порядке ни спрашивали', () => {
    const inputs = [0, 0.3, 0.009, -0.3, 0.008, 0.02].map((drift) => ({
      expected: 50,
      currentTime: 50 + drift,
      outputLatency: 0.01,
      playing: true,
      seekCost: 0.05,
    }));
    const first = inputs.map(planSync);
    expect([...inputs].reverse().map(planSync).reverse()).toEqual(first);
    expect(inputs.map(planSync)).toEqual(first);
  });

  it('стоит, а должен играть — перемотка при любом расхождении, даже нулевом', () => {
    for (const drift of [0, 0.004, -0.004, 0.1, -0.1, 5, -5])
      expect(at(drift, { playing: false })).toEqual({ kind: 'seek', to: 100 });
  });

  it('перемотка целится в общее место, а не в своё: прежнее место плеера на неё не влияет', () => {
    expect(at(40, { outputLatency: 0.03, seekCost: 0.1 })).toEqual({
      kind: 'seek',
      to: expect.closeTo(100.13, 9),
    });
    expect(at(-40, { outputLatency: 0.03, seekCost: 0.1 })).toEqual({
      kind: 'seek',
      to: expect.closeTo(100.13, 9),
    });
  });

  it('общее место ещё до начала файла — перемотка не уходит в отрицательное место', () => {
    const early = { expected: -1.5, currentTime: 0, outputLatency: 0.05, seekCost: 0.08 };
    expect(planSync({ ...early, playing: false })).toEqual({ kind: 'seek', to: 0 });
    expect(planSync({ ...early, playing: true })).toEqual({ kind: 'seek', to: 0 });
    // До начала меньше, чем уйдёт на вывод и перемотку, — целимся уже в файл.
    expect(planSync({ ...early, expected: -0.05, playing: false })).toEqual({
      kind: 'seek',
      to: expect.closeTo(0.08, 9),
    });
  });

  it.each([
    ['expected', Number.NaN],
    ['expected', Number.POSITIVE_INFINITY],
    ['expected', Number.NEGATIVE_INFINITY],
    ['currentTime', Number.NaN],
    ['currentTime', Number.POSITIVE_INFINITY],
  ])('%s = %f — плеер не трогаем: ни перемотки в никуда, ни скорости NaN', (field, value) => {
    expect(at(0, { [field]: value })).toEqual({ kind: 'none' });
    expect(at(0, { [field]: value, playing: false })).toEqual({ kind: 'none' });
  });

  it.each([Number.NaN, -0.05, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY])(
    'задержка вывода %f — как нулевая',
    (outputLatency) => {
      expect(at(0, { outputLatency })).toEqual({ kind: 'none' });
      expect(at(0.03, { outputLatency })).toEqual({ kind: 'rate', rate: expect.closeTo(0.985, 9) });
      expect(at(1, { outputLatency })).toEqual({ kind: 'seek', to: 100 });
    },
  );

  it.each([Number.NaN, -0.08, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY])(
    'цена перемотки %f — как нулевая',
    (seekCost) => {
      expect(at(1, { seekCost })).toEqual({ kind: 'seek', to: 100 });
      expect(at(0, { seekCost, playing: false })).toEqual({ kind: 'seek', to: 100 });
    },
  );
});

describe('ожидаемое место', () => {
  const clock = { position: 10, anchor: 1_000_000, paused: false };

  it('ожидаемое место', () => {
    expect(expectedPosition(clock, 1_002_500)).toBe(12.5);
    expect(expectedPosition(clock, 998_500)).toBe(8.5);
    expect(expectedPosition({ ...clock, paused: true }, 1_002_500)).toBe(10);
    expect(clockPosition(clock, 1_400_000, 200)).toBe(200);
    expect(clockPosition(clock, 0, 200)).toBe(0);
  });

  it('ровно в anchor звучит position', () => {
    expect(expectedPosition(clock, 1_000_000)).toBe(10);
    expect(clockPosition(clock, 1_000_000, 200)).toBe(10);
  });

  it('до anchor — место раньше position; у трека с начала оно отрицательное, а стрелка стоит на нуле', () => {
    const fresh = { position: 0, anchor: 1_000_000, paused: false };
    expect(expectedPosition(fresh, 998_500)).toBe(-1.5);
    expect(clockPosition(fresh, 998_500, 200)).toBe(0);
    expect(expectedPosition(fresh, 999_999)).toBeCloseTo(-0.001, 9);
    expect(expectedPosition(fresh, 1_000_001)).toBeCloseTo(0.001, 9);
  });

  it('на паузе место стоит на position — и до anchor, и после, сколько бы ни прошло', () => {
    const paused = { ...clock, paused: true };
    for (const serverNow of [0, 999_800, 1_000_000, 1_000_200, 9_000_000]) {
      expect(expectedPosition(paused, serverNow)).toBe(10);
      expect(clockPosition(paused, serverNow, 200)).toBe(10);
    }
    expect(clockPosition({ ...paused, position: 500 }, 0, 200)).toBe(200);
    expect(clockPosition({ ...paused, position: -3 }, 0, 200)).toBe(0);
  });

  it('границы стрелки: ровно конец, чуть до и чуть после', () => {
    expect(clockPosition(clock, 1_189_999, 200)).toBeCloseTo(199.999, 9);
    expect(clockPosition(clock, 1_190_000, 200)).toBe(200);
    expect(clockPosition(clock, 1_190_001, 200)).toBe(200);
  });

  it('длительность ещё неизвестна (NaN у `<audio>` до метаданных) — сверху не зажимаем, снизу — ноль', () => {
    expect(clockPosition(clock, 1_400_000, Number.NaN)).toBe(410);
    expect(clockPosition(clock, 1_400_000, Number.POSITIVE_INFINITY)).toBe(410);
    expect(clockPosition(clock, 0, Number.NaN)).toBe(0);
  });

  it('длительность ноль или меньше — стрелка на нуле', () => {
    expect(clockPosition(clock, 1_400_000, 0)).toBe(0);
    expect(clockPosition(clock, 1_400_000, -5)).toBe(0);
  });

  it('часы без числа — стрелка на нуле, а не NaN', () => {
    expect(clockPosition(clock, Number.NaN, 200)).toBe(0);
    expect(clockPosition({ ...clock, anchor: Number.NaN }, 1_000_000, 200)).toBe(0);
    expect(clockPosition({ ...clock, position: Number.NaN }, 1_000_000, 200)).toBe(0);
    expect(clockPosition({ ...clock, position: Number.NaN, paused: true }, 1_000_000, 200)).toBe(0);
    // Само ожидаемое место не выдумывается: NaN доходит до `planSync`, а тот плеер не трогает.
    expect(expectedPosition(clock, Number.NaN)).toBeNaN();
    expect(
      planSync({
        expected: expectedPosition(clock, Number.NaN),
        currentTime: 3,
        outputLatency: 0,
        playing: true,
        seekCost: 0,
      }),
    ).toEqual({ kind: 'none' });
  });
});

describe('musicGain', () => {
  it('громкость музыки — как у дорожки бота', () => {
    expect(musicGain({ bot: 0.5 }, 'bot', false, 80)).toBeCloseTo(0.4);
    expect(musicGain({}, 'bot', false, 100)).toBe(1);
    expect(musicGain({ bot: 2 }, 'bot', true, 100)).toBe(0);
  });

  it('усиление выше единицы и ноль ползунка проходят как есть', () => {
    expect(musicGain({ bot: 2 }, 'bot', false, 100)).toBe(2);
    expect(musicGain({ bot: 0 }, 'bot', false, 100)).toBe(0);
    expect(musicGain({ bot: 1 }, 'bot', false, 0)).toBe(0);
  });

  it('участника музыки ещё нет — громкость одна общая', () => {
    expect(musicGain({ bot: 0.5 }, null, false, 80)).toBeCloseTo(0.8);
    expect(musicGain({ other: 0.5 }, 'bot', false, 50)).toBe(0.5);
  });

  it.each([
    [{ bot: Number.NaN }, 100],
    [{ bot: -1 }, 100],
    [{ bot: 1 }, Number.NaN],
    [{ bot: 1 }, -20],
    [{ bot: Number.POSITIVE_INFINITY }, 100],
  ])('негодная громкость %o при общей %f — тишина, а не NaN в узле усиления', (volumes, output) => {
    expect(musicGain(volumes, 'bot', false, output)).toBe(0);
  });
});
