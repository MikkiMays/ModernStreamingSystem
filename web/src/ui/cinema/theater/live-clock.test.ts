import { describe, expect, it } from 'vitest';
import {
  LIVE_DELAY_S,
  landing,
  liveBack,
  liveStep,
  liveTarget,
  locate,
  positionOf,
  seekAim,
  spansAdStart,
  touchesAd,
  windowStart,
} from './live-clock';

/** Решение такта у эфира, который можно подтягивать скоростью, без рекламы рядом и не на старте. */
const step = (offsetS: number, patch: Partial<Parameters<typeof liveStep>[0]> = {}) =>
  liveStep({ offsetS, inAdAhead: false, targetInAd: false, rateSafe: true, starting: false, ...patch });

describe('liveTarget: общая секунда эфира — часы службы минус задержка площадки', () => {
  it('12 с за часами службы', () => {
    expect(liveTarget(1_000_000, 12)).toBe(988_000);
  });
  it('площадки с часами комнаты — пока только Twitch', () => {
    expect(LIVE_DELAY_S).toEqual({ twitch: 12 });
  });
});

describe('liveStep: что сделать с плеером на этом такте', () => {
  it('мёртвая зона ±0,4 с — ничего', () => {
    expect(step(0.4)).toEqual({ kind: 'none' });
    expect(step(-0.4)).toEqual({ kind: 'none' });
    expect(step(0)).toEqual({ kind: 'none' });
  });

  it('общая секунда вне буфера: до 3 с — скоростью, позади — 1,05, впереди — 0,95', () => {
    expect(step(-2)).toEqual({ kind: 'rate', rate: 1.05 });
    expect(step(2)).toEqual({ kind: 'rate', rate: 0.95 });
    expect(step(-3)).toEqual({ kind: 'rate', rate: 1.05 });
  });

  it('позади больше 3 с — перемотка; через начало рекламы — нет, только скорость', () => {
    expect(step(-5)).toEqual({ kind: 'seek' });
    expect(step(-5, { inAdAhead: true })).toEqual({ kind: 'rate', rate: 1.05 });
  });

  it('впереди больше 3 с — перемотка назад; в рекламу — нет, только скорость', () => {
    expect(step(5)).toEqual({ kind: 'seek' });
    expect(step(5, { targetInAd: true })).toEqual({ kind: 'rate', rate: 0.95 });
  });

  it('реклама мешает только в своём направлении', () => {
    expect(step(5, { inAdAhead: true })).toEqual({ kind: 'seek' });
    expect(step(-5, { targetInAd: true })).toEqual({ kind: 'seek' });
  });

  it('скорость менять нельзя — до 3 с ничего, дальше перемотка', () => {
    expect(step(-2, { rateSafe: false })).toEqual({ kind: 'none' });
    expect(step(-5, { rateSafe: false })).toEqual({ kind: 'seek' });
    expect(step(-5, { rateSafe: false, inAdAhead: true })).toEqual({ kind: 'none' });
  });

  /*
    Решение контролёра 07.12.2026: приоритет владельца — все на одной секунде. Перемотка внутри загруженного дешёвая,
    поэтому место общей секунды в буфере — перемотка уже дальше 1 с, и у устройств без честной скорости тоже;
    скорость — только 0,4…1 с.
  */
  it('общая секунда в буфере: дальше 1 с — перемотка в обе стороны, и без честной скорости тоже; ближе — скорость', () => {
    const near = { buffered: true };
    expect(step(-2, near)).toEqual({ kind: 'seek' });
    expect(step(1.5, near)).toEqual({ kind: 'seek' });
    expect(step(-2, { ...near, rateSafe: false })).toEqual({ kind: 'seek' });
    expect(step(-0.8, near)).toEqual({ kind: 'rate', rate: 1.05 });
    expect(step(0.8, near)).toEqual({ kind: 'rate', rate: 0.95 });
    expect(step(-0.8, { ...near, rateSafe: false })).toEqual({ kind: 'none' });
    // Правила рекламы и пауза между перемотками — те же.
    expect(step(-2, { ...near, inAdAhead: true })).toEqual({ kind: 'rate', rate: 1.05 });
    expect(step(2, { ...near, targetInAd: true })).toEqual({ kind: 'rate', rate: 0.95 });
    expect(step(-2, { ...near, canSeek: false })).toEqual({ kind: 'rate', rate: 1.05 });
  });

  it('подтяжка не тянет (`catchUp`) — перемотка, а не мигание скорости; нельзя перемотать — скорость остаётся', () => {
    expect(step(-0.8, { stalled: true, rate: 1.05 })).toEqual({ kind: 'seek' });
    expect(step(-0.8, { stalled: true, rate: 1.05, inAdAhead: true })).toEqual({ kind: 'none' });
    expect(step(-0.8, { stalled: true, rate: 1.05, canSeek: false })).toEqual({ kind: 'none' });
    // В мёртвой зоне незачем.
    expect(step(-0.1, { stalled: true })).toEqual({ kind: 'none' });
  });

  it('старт: окно начинается позже общей секунды — стоим на его начале до неё', () => {
    expect(step(8, { starting: true })).toEqual({ kind: 'hold' });
    // Дождались: дальше — как всегда.
    expect(step(0.3, { starting: true })).toEqual({ kind: 'none' });
  });

  it('перемотка только что была — до следующей только скорость', () => {
    expect(step(-5, { canSeek: false })).toEqual({ kind: 'rate', rate: 1.05 });
    expect(step(-5, { canSeek: false, rateSafe: false })).toEqual({ kind: 'none' });
  });

  it('скорость уже та — менять нечего; в мёртвой зоне подтяжка доводится почти до нуля, а не до края зоны', () => {
    expect(step(-2, { rate: 1.05 })).toEqual({ kind: 'none' });
    // Впереди на 0,3 с и ещё тормозим — тормозим дальше: иначе устройства стояли бы у краёв зоны, в 0,8 с друг от друга.
    expect(step(0.3, { rate: 0.95 })).toEqual({ kind: 'none' });
    expect(step(0.1, { rate: 0.95 })).toEqual({ kind: 'rate', rate: 1 });
    // Проскочили — сразу обычная скорость.
    expect(step(-0.3, { rate: 0.95 })).toEqual({ kind: 'rate', rate: 1 });
    // Скорость менять нельзя, а она не 1 — вернуть.
    expect(step(-2, { rate: 1.05, rateSafe: false })).toEqual({ kind: 'rate', rate: 1 });
  });
});

/** Куски по 2 с: начало на шкале `<video>` и время эфира (мс). */
const piece = (start: number, date: number | null, duration = 2) => ({
  start,
  duration,
  programDateTime: date,
});

describe('positionOf: где на своей шкале общая секунда', () => {
  const D = 1_790_000_000_000;
  const list = [piece(10, D), piece(12, D + 2000), piece(14, D + 4000)];

  it('внутри куска — по его времени', () => {
    expect(positionOf(list, D + 3000)).toBe(13);
    expect(positionOf(list, D)).toBe(10);
  });

  it('раньше начала окна или позже края — не достать', () => {
    expect(positionOf(list, D - 1)).toBeNull();
    expect(positionOf(list, D + 6000)).toBeNull();
    expect(positionOf([], D)).toBeNull();
    expect(positionOf([piece(0, null)], D)).toBeNull();
  });

  it('если время эфира скачет на стыке с рекламой: в пропуске — начало следующего куска, в повторе — первый по списку', () => {
    // На выходе из рекламы у Twitch время непрерывно (замер 07.12.2026); вход в мидролл не мерен — на случай скачка.
    const seams = [
      piece(0, D),
      piece(2, D + 5000),
      piece(4, D + 7000),
      piece(6, D + 4000),
      piece(8, D + 6000),
    ];
    expect(positionOf(seams, D + 3000)).toBe(2);
    expect(positionOf(seams, D + 5500)).toBe(2.5);
    // Это же время есть и в эфире после рекламы (6,5), но позиция с часами идёт только вперёд — у всех одинаково.
    expect(positionOf(seams, D + 4500)).toBe(2);
    expect(positionOf(seams, D + 7500)).toBe(4.5);
    expect(positionOf(seams, D + 9000)).toBeNull();
  });
});

describe('locate: общая секунда в пропуске времени на стыке', () => {
  const D = 1_790_000_000_000;
  const seams = [piece(0, D), piece(2, D + 5000), piece(4, D + 7000)];
  it('внутри куска — не пропуск; в пропуске — начало следующего куска и пометка', () => {
    expect(locate(seams, D + 1000)).toEqual({ position: 1, gap: false });
    expect(locate(seams, D + 3000)).toEqual({ position: 2, gap: true });
    expect(locate(seams, D + 9500)).toBeNull();
  });
});

describe('seekAim: поправка перемотки внутри загруженного на свой промах', () => {
  it('до первого замера — 0,4 с, как у записи; дальше — медиана своих промахов, не больше 1 с', () => {
    expect(seekAim([])).toBe(0.4);
    expect(seekAim([0.3])).toBe(0.3);
    expect(seekAim([0.2, 1.5, 0.3])).toBe(0.3);
    expect(seekAim([0.2, 0.4])).toBeCloseTo(0.3, 9);
    expect(seekAim([1.5, 1.6])).toBe(1);
    expect(seekAim([0])).toBe(0);
  });
});

describe('windowStart: начало доступного окна', () => {
  it('первый кусок со временем эфира', () => {
    expect(windowStart([piece(0, null), piece(2, 5000)])).toEqual({ position: 2, date: 5000 });
    expect(windowStart([])).toBeNull();
  });
});

describe('реклама на пути перемотки', () => {
  const ads = [{ start: 20, end: 30 }];

  it('вперёд: начало рекламы между позицией и целью', () => {
    expect(spansAdStart(ads, 15, 25)).toBe(true);
    expect(spansAdStart(ads, 15, 20)).toBe(true);
    // Уже внутри рекламы — начала впереди нет.
    expect(spansAdStart(ads, 22, 28)).toBe(false);
    expect(spansAdStart(ads, 31, 40)).toBe(false);
  });

  it('назад: реклама между целью и позицией — и в ней цель, и мимо неё путь', () => {
    expect(touchesAd(ads, 35, 25)).toBe(true);
    // Цель до рекламы, а мы после неё: назад — значит смотреть её снова.
    expect(touchesAd(ads, 35, 15)).toBe(true);
    expect(touchesAd(ads, 22, 15)).toBe(true);
    expect(touchesAd(ads, 40, 31)).toBe(false);
    expect(touchesAd(ads, 20, 10)).toBe(false);
  });

  it('упреждение перемотки вперёд кончается у начала ближайшей рекламы впереди цели', () => {
    // Позади на 6 с, реклама с T + 1, ожидание данных 1,5 с: приземление T + 1,9 перескочило бы её начало.
    expect(landing([{ start: 42, end: 60 }], 41, 1.9)).toBe(42);
    expect(landing([], 41, 1.9)).toBeCloseTo(42.9, 9);
    // Реклама позади цели (цель в ней) — не помеха.
    expect(landing([{ start: 30, end: 45 }], 40, 0.4)).toBeCloseTo(40.4, 9);
    expect(landing([{ start: 50, end: 60 }], 40, 1.4)).toBeCloseTo(41.4, 9);
  });

  it('LIVE назад: не в рекламу — тогда на её конец, если он позади нас; внутри рекламы — не трогать', () => {
    expect(liveBack(ads, 18, 10)).toBe(10);
    expect(liveBack(ads, 35, 25)).toBe(30);
    expect(liveBack(ads, 35, 15)).toBe(30);
    expect(liveBack(ads, 26, 22)).toBeNull();
  });
});
