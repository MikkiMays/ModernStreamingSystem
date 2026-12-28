import { describe, expect, it } from 'vitest';
import { emptyTally, freezeFields, PauseMeter, rebuilt, tallyFreezes, videoSourceOf } from './freeze-stats';

describe('счёт замираний по источнику и длительности (М2)', () => {
  it('корзины: до 0,3 с, до 1 с, до 3 с и дольше — граница входит в меньшую', () => {
    const tally = emptyTally();
    tallyFreezes(tally, 'camera', 1, 0.3);
    tallyFreezes(tally, 'camera', 1, 0.31);
    tallyFreezes(tally, 'camera', 1, 1);
    tallyFreezes(tally, 'camera', 1, 3);
    tallyFreezes(tally, 'camera', 1, 3.01);
    expect(tally.lengths).toEqual([1, 2, 1, 1]);
    expect(tally.camera).toBe(5);
  });

  it('несколько замираний за один опрос делят длительность поровну', () => {
    const tally = emptyTally();
    tallyFreezes(tally, 'screen', 4, 2);
    expect(tally).toEqual({ camera: 0, screen: 4, cinema: 0, lengths: [0, 4, 0, 0], rebuilds: 0 });
  });

  it('замирание без длительности считается по источнику, но в корзины не идёт: длину не выдумываем', () => {
    const tally = emptyTally();
    tallyFreezes(tally, 'cinema', 3, 0);
    expect(tally).toEqual({ camera: 0, screen: 0, cinema: 3, lengths: [0, 0, 0, 0], rebuilds: 0 });
  });

  it('нулевой и отрицательный счёт ничего не меняют', () => {
    const tally = emptyTally();
    tallyFreezes(tally, 'camera', 0, 5);
    tallyFreezes(tally, 'camera', -2, 5);
    expect(tally).toEqual(emptyTally());
  });

  it('поля сводки — только ненулевые, целыми и не больше потолка', () => {
    expect(freezeFields(emptyTally())).toEqual({});
    const tally = emptyTally();
    tallyFreezes(tally, 'camera', 2, 0.4);
    tallyFreezes(tally, 'screen', 1, 5);
    expect(freezeFields(tally)).toEqual({
      freezesCamera: 2,
      freezesScreen: 1,
      freezeLe300: 2,
      freezeGt3s: 1,
    });
    tallyFreezes(tally, 'cinema', 1_000_000, 0);
    expect(freezeFields(tally).freezesCinema).toBe(100_000);
  });
});

describe('приём дорожки начался заново (Р-206)', () => {
  const at = (packetsReceived?: number, trackIdentifier: string | undefined = 'camera-1') => ({
    packetsReceived,
    trackIdentifier,
  });

  it('счётчик принятых пакетов упал у той же дорожки', () => {
    expect(rebuilt(at(900), at(40))).toBe(true);
    expect(rebuilt(at(900), at(0))).toBe(true);
  });

  it.each([
    ['счётчик растёт', at(900), at(980)],
    ['стоит: SFU ничего не шлёт', at(900), at(900)],
    ['дорожка другая: переподписка', at(900), at(40, 'camera-2')],
    ['браузер дорожку не назвал', { packetsReceived: 900 }, { packetsReceived: 40 }],
    ['счётчика не было', at(undefined), at(40)],
    ['счётчика не стало', at(900), at(undefined)],
  ])('%s — нет', (_, before, now) => {
    expect(rebuilt(before, now)).toBe(false);
  });

  it('в поля идёт числом событий, без длительности; не было — поля нет', () => {
    const tally = emptyTally();
    expect(freezeFields(tally)).toEqual({});
    tally.rebuilds = 2;
    expect(freezeFields(tally)).toEqual({ videoRebuilds: 2 });
  });
});

describe('паузы видео от SFU: сколько и сколько секунд (М2)', () => {
  it('пауза целиком внутри окна — одна, со своей длиной', () => {
    const meter = new PauseMeter();
    meter.begin('TR_a', 1_000);
    meter.end('TR_a', 5_000);
    expect(meter.take(10_000)).toEqual({ count: 1, seconds: 4 });
    expect(meter.take(20_000)).toEqual({ count: 0, seconds: 0 });
  });

  it('идущая пауза делится между окнами без двойного счёта', () => {
    const meter = new PauseMeter();
    meter.begin('TR_a', 0);
    expect(meter.take(10_000)).toEqual({ count: 1, seconds: 10 });
    meter.end('TR_a', 15_000);
    expect(meter.take(20_000)).toEqual({ count: 0, seconds: 5 });
  });

  it('повторное «пауза» той же дорожки новой паузой не считается, «снята» без паузы — ничего', () => {
    const meter = new PauseMeter();
    meter.end('TR_a', 0);
    meter.begin('TR_a', 1_000);
    meter.begin('TR_a', 2_000);
    meter.end('TR_a', 3_000);
    expect(meter.take(4_000)).toEqual({ count: 1, seconds: 2 });
  });

  it('пересборка связи закрывает все паузы: о новых SFU скажет заново', () => {
    const meter = new PauseMeter();
    meter.begin('TR_a', 0);
    meter.begin('TR_b', 1_000);
    meter.endAll(2_000);
    expect(meter.take(10_000)).toEqual({ count: 2, seconds: 3 });
    expect(meter.take(20_000)).toEqual({ count: 0, seconds: 0 });
  });

  it('отписка закрывает паузу ушедшей дорожки', () => {
    const meter = new PauseMeter();
    meter.begin('TR_a', 0);
    meter.begin('TR_b', 0);
    meter.retain(new Set(['TR_b']), 3_000);
    expect(meter.take(10_000)).toEqual({ count: 2, seconds: 13 });
    expect(meter.take(12_000)).toEqual({ count: 0, seconds: 2 });
  });
});

describe('чьё это видео (М2)', () => {
  it('служебный участник — кинозал, чем бы он ни публиковал; показ — показ; остальное — камера', () => {
    expect(videoSourceOf({ service: true, screen: true })).toBe('cinema');
    expect(videoSourceOf({ service: true, screen: false })).toBe('cinema');
    expect(videoSourceOf({ service: false, screen: true })).toBe('screen');
    expect(videoSourceOf({ service: false, screen: false })).toBe('camera');
  });
});
