import { describe, expect, it } from 'vitest';
import { CallQuality, codecOf } from './call-quality';
import { unknownLink, type LinkState } from './link-quality';
import type { RxObservation } from './rx-quality';

const link = (patch: Partial<LinkState>): LinkState => ({ ...unknownLink, ...patch });

/** Отчёт getStats одной дорожки: видео приёма с кодеком и замираниями. */
function report(bytes: number, extra: Record<string, unknown> = {}, mime = 'video/VP8') {
  return new Map<string, Record<string, unknown>>([
    [
      'IT01V',
      { id: 'IT01V', type: 'inbound-rtp', kind: 'video', bytesReceived: bytes, codecId: 'C1', ...extra },
    ],
    ['C1', { id: 'C1', type: 'codec', mimeType: mime }],
  ]) as unknown as RTCStatsReport;
}

describe('итог звонка (client-report)', () => {
  it('короткий заход — не звонок, и итога нет', () => {
    const quality = new CallQuality();
    quality.observe(link({ rttMs: 30 }), [], 0);
    quality.observe(link({ rttMs: 30 }), [], 8_000);
    expect(quality.summary()).toBeNull();
  });

  it('медиана оборота, средние потери и джиттер, битрейт, замирания, путь и кодек', () => {
    const quality = new CallQuality();
    const at = (seconds: number) => seconds * 1000;
    quality.observe(link({ rttMs: 20, lossPercent: 0, jitterMs: 4, path: 'direct-udp' }), [report(0)], 0);
    quality.observe(
      link({ rttMs: 40, lossPercent: 10, jitterMs: 8, path: 'relay-udp' }),
      [report(250_000, { freezeCount: 1, totalFreezesDuration: 0.4 })],
      at(2),
    );
    quality.observe(
      link({ rttMs: 300, lossPercent: 2, jitterMs: 12, path: 'relay-udp' }),
      [report(500_000, { freezeCount: 2, totalFreezesDuration: 1.2 })],
      at(10),
    );
    expect(quality.summary()).toEqual({
      seconds: 10,
      rttMs: 40,
      lossPercent: 4,
      jitterMs: 8,
      // 500 000 байт за 10 с — 400 кбит/с.
      bitrateKbps: 400,
      freezes: 2,
      freezeSeconds: 1,
      lossySeconds: 2,
      path: 'relay-udp',
      codec: 'vp8',
      publishCodec: null,
    });
  });

  it('кодек отдачи — тот, которым ушло больше всего байт (R152)', () => {
    const quality = new CallQuality();
    quality.observe(link({}), [report(0)], 0);
    quality.notePublished('h265', 300_000);
    quality.notePublished('av1', 900_000);
    quality.notePublished('h265', 100_000);
    quality.notePublished('vp9', 0);
    quality.observe(link({}), [report(50_000)], 6_000);
    quality.observe(link({}), [report(100_000)], 12_000);
    expect(quality.summary()?.publishCodec).toBe('av1');
  });

  it('уснувшая вкладка и пересборка связи звонком не считаются', () => {
    const quality = new CallQuality();
    quality.observe(link({}), [report(0)], 0);
    quality.observe(link({}), [report(100_000)], 6_000);
    // Минута без опросов: вкладка спала. Байты за неё в битрейт не идут.
    quality.observe(link({}), [report(9_000_000)], 66_000);
    quality.observe(link({}), [report(9_100_000)], 72_000);
    const summary = quality.summary()!;
    expect(summary.seconds).toBe(12);
    expect(summary.bitrateKbps).toBe(133);
    expect(summary).toMatchObject({ rttMs: null, lossPercent: null, jitterMs: null, path: 'unknown' });
  });

  it('кодек — только из перечисления', () => {
    expect(codecOf('video/H264')).toBe('h264');
    expect(codecOf('video/hevc')).toBe('h265');
    expect(codecOf('video/x-my-camera')).toBe('other');
    expect(codecOf('audio/opus')).toBeNull();
    expect(codecOf(undefined)).toBeNull();
  });
});

describe('разрезы итога звонка (М1)', () => {
  const video = (
    id: string,
    source: RxObservation['source'],
    freezeCount: number,
    totalFreezesDuration?: number,
  ): RxObservation => ({
    id,
    kind: 'video',
    source,
    sample: { timestamp: 0, freezeCount, totalFreezesDuration },
    targetMs: 0,
  });
  /** Звонок на 20 с, чтобы итог был. */
  function call() {
    const quality = new CallQuality();
    quality.observe(link({ rttMs: 30, path: 'direct-tcp' }), [], 0);
    quality.observe(link({ rttMs: 30, path: 'direct-tcp' }), [], 10_000);
    quality.observe(link({ rttMs: 30, path: 'direct-tcp' }), [], 20_000);
    return quality;
  }

  it('замирания по источнику и длительности копятся за весь звонок', () => {
    const quality = call();
    quality.observeVideo([video('TR_cam', 'camera', 1, 0.2), video('TR_scr', 'screen', 0, 0)]);
    quality.observeVideo([video('TR_cam', 'camera', 3, 1.8), video('TR_scr', 'screen', 1, 4)]);
    // Дорожку переподписали: счётчики пошли заново — прежнее не теряется и не вычитается.
    quality.observeVideo([video('TR_cam2', 'camera', 0, 0)]);
    quality.observeVideo([video('TR_cam2', 'camera', 1, 0.1)]);
    expect(quality.summary()?.detail).toEqual({
      freezesCamera: 3,
      freezesScreen: 1,
      freezeLe300: 1,
      freezeLe1s: 2,
      freezeGt3s: 1,
    });
  });

  it('потоки, заведённые заново, — числом за весь звонок (Р-206)', () => {
    const quality = call();
    const seen = (packetsReceived: number, trackIdentifier = 'camera-1'): RxObservation => ({
      ...video('TR_cam', 'camera', 0, 0),
      sample: { timestamp: 0, packetsReceived, trackIdentifier, freezeCount: 0 },
    });
    for (const one of [seen(900), seen(40), seen(300), seen(20), seen(5, 'camera-2')])
      quality.observeVideo([one]);
    expect(quality.summary()?.detail).toEqual({ videoRebuilds: 2 });
    expect(quality.summary()?.freezeSeconds).toBe(0);
  });

  it('паузы SFU и исходы сторожа пути суммируются; секунды пауз — не дольше звонка', () => {
    const quality = call();
    quality.notePauses({ count: 2, seconds: 3.6 });
    quality.notePauses({ count: 1, seconds: 500 });
    quality.noteRetries(['unchanged', 'skipped']);
    quality.noteRetries(['unchanged']);
    expect(quality.summary()?.detail).toEqual({
      pauses: 3,
      pauseSeconds: 20,
      retriesUnchanged: 2,
      retriesSkipped: 1,
    });
  });

  it('без событий новых полей в итоге нет: прежнее ядро и прежние отчёты видят то же, что раньше', () => {
    const summary = call().summary();
    expect(Object.keys(summary ?? {}).sort()).toEqual(
      [
        'bitrateKbps',
        'codec',
        'freezeSeconds',
        'freezes',
        'jitterMs',
        'lossPercent',
        'lossySeconds',
        'path',
        'publishCodec',
        'rttMs',
        'seconds',
      ].sort(),
    );
  });
});
