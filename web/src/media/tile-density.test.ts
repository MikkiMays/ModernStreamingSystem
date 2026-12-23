import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { RemoteVideoTrack, TrackEvent } from 'livekit-client';
import { askWith, tileDensity, tileSize, type TileSize } from './tile-density';

describe('сколько пикселей просить у SFU на плитку', () => {
  /** Просьба в пикселях; слой SFU — первый не мельче 0,9 просьбы. */
  const ask = (height: number, ratio: number, size: TileSize) =>
    Math.round(height * tileDensity(ratio, height, size));

  it('до четырёх человек и у крупной плитки — все пиксели экрана', () => {
    expect(tileSize(4, true, false)).toBe('full');
    expect(tileSize(4, false, false)).toBe('full');
    expect(tileSize(25, false, true)).toBe('full');
    for (const ratio of [1, 1.25, 1.5, 2, 3]) expect(tileDensity(ratio, 200, 'full')).toBe(ratio);
  });

  it('пять–шестнадцать в сетке — 360 вместо 720 на плотном экране, но не 180', () => {
    expect(tileSize(5, true, false)).toBe('grid');
    expect(tileSize(16, true, false)).toBe('grid');
    // MacBook 3×3: 412 пикселей просили слой 720.
    expect(ask(206, 2, 'grid')).toBe(275);
    // 4K 150 %, шестнадцать.
    expect(ask(282, 1.5, 'grid')).toBe(282);
    // Ноутбук 125 % 3×3: 232 пикселя получают 360 и дальше — как было.
    expect(ask(186, 1.25, 'grid')).toBe(233);
    // Телефон ×3, шестнадцать: 201 пиксель — как было.
    expect(ask(67, 3, 'grid')).toBe(201);
  });

  it('обычный монитор не меняется никогда, и больше прежнего не просит никто', () => {
    for (const height of [60, 116, 186, 259, 351, 471])
      for (const size of ['grid', 'small'] as const) {
        expect(ask(height, 1, size)).toBe(height);
        for (const ratio of [0.8, 1.25, 1.5, 2, 3])
          expect(tileDensity(ratio, height, size)).toBeLessThanOrEqual(ratio);
      }
  });

  it('лента лиц и сетка больше шестнадцати — до 180', () => {
    expect(tileSize(5, false, false)).toBe('small');
    expect(tileSize(17, true, false)).toBe('small');
    expect(ask(103, 2, 'small')).toBe(137);
    expect(ask(84, 3, 'small')).toBe(168);
  });

  it('размер ещё не известен — плотность экрана', () => {
    expect(tileDensity(2, 0, 'grid')).toBe(2);
  });
});

describe('просьба плитки у настоящей дорожки LiveKit', () => {
  beforeAll(() => {
    if (typeof MediaStream === 'undefined')
      vi.stubGlobal(
        'MediaStream',
        class {
          getTracks = () => [];
          addTrack() {}
          removeTrack() {}
        },
      );
  });
  afterEach(() => {
    vi.useRealTimers();
    window.devicePixelRatio = 1;
  });

  function remote(settings: object | undefined = { pixelDensity: 'screen' }) {
    const media = { id: 'm', kind: 'video', addEventListener() {}, removeEventListener() {} };
    const track = new RemoteVideoTrack(
      media as unknown as MediaStreamTrack,
      'TR_1',
      undefined as unknown as RTCRtpReceiver,
      settings,
    );
    const asked: number[] = [];
    track.on(TrackEvent.VideoDimensionsChanged, (size) => asked.push(Math.ceil(size.height)));
    track.observeElementInfo({
      element: {},
      width: () => 400,
      height: () => 225,
      visible: true,
      pictureInPicture: false,
      visibilityChangedAt: 0,
      observe() {},
      stopObserving() {},
    });
    return { track, asked };
  }

  it('меняется без изменения размера плитки, одним сообщением, и возвращается', () => {
    vi.useFakeTimers();
    window.devicePixelRatio = 2;
    const { track, asked } = remote();
    vi.advanceTimersByTime(200);
    expect(asked).toEqual([450]);
    const release = askWith(track, (ratio) => tileDensity(ratio, 225, 'grid'));
    vi.advanceTimersByTime(200);
    expect(asked).toEqual([450, 300]);
    // Плитка переехала в крупное место: старая вернула полную плотность, новая попросила её же.
    release();
    askWith(track, (ratio) => tileDensity(ratio, 225, 'full'));
    vi.advanceTimersByTime(200);
    expect(asked).toEqual([450, 300, 450]);
  });

  it('общие настройки комнаты не трогает: у остальных дорожек всё по-прежнему', () => {
    vi.useFakeTimers();
    window.devicePixelRatio = 3;
    const shared = { pixelDensity: 'screen' as const };
    const one = remote(shared);
    const other = remote(shared);
    askWith(one.track, () => 1);
    vi.advanceTimersByTime(200);
    expect(shared).toEqual({ pixelDensity: 'screen' });
    expect(one.asked).toEqual([225]);
    expect(other.asked).toEqual([675]);
  });

  it('своя дорожка и подделка без приёма — без действия', () => {
    expect(() => askWith({}, () => 1)()).not.toThrow();
  });
});
