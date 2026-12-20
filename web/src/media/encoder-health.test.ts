import { describe, expect, it } from 'vitest';
import {
  EncoderHealth,
  encoderStarved,
  readUpstream,
  SLEEPING_LAYER_BPS,
  STARVED_BPS,
  softwareEncoder,
  upstreamDelta,
  upstreamWatched,
  type EncoderSample,
  type HealthContext,
  type UpstreamReading,
} from './encoder-health';

const sample = (patch: Partial<EncoderSample> = {}): EncoderSample => ({
  limitation: 'none',
  encodeMs: 4,
  targetFps: 30,
  software: false,
  ...patch,
});
const hardware: HealthContext = { expectHw: true, lowest: false, restorable: false };
const fellBack: HealthContext = { expectHw: true, lowest: false, restorable: true };

describe('сторож кодировщика', () => {
  it('отступает после трёх жалоб на процессор подряд; спокойный замер начинает счёт заново', () => {
    const h = new EncoderHealth();
    expect(h.observe(sample({ limitation: 'cpu' }), hardware).verdict).toBe('none');
    expect(h.observe(sample(), hardware).verdict).toBe('none');
    expect(h.observe(sample({ limitation: 'cpu' }), hardware).verdict).toBe('none');
    expect(h.observe(sample({ limitation: 'cpu' }), hardware).verdict).toBe('none');
    expect(h.observe(sample({ limitation: 'cpu' }), hardware)).toEqual({
      verdict: 'fallback',
      reason: 'cpu',
    });
  });

  it('молчание Safari (`unknown`) не сбрасывает и не копит жалобы', () => {
    const h = new EncoderHealth();
    h.observe(sample({ limitation: 'cpu' }), hardware);
    h.observe(sample({ limitation: 'unknown', encodeMs: null }), hardware);
    h.observe(sample({ limitation: 'cpu' }), hardware);
    expect(h.observe(sample({ limitation: 'cpu' }), hardware).verdict).toBe('fallback');
  });

  it('время кадра больше 0,8 бюджета три раза подряд — отступ раньше, чем Chromium скажет `cpu`', () => {
    const h = new EncoderHealth();
    // 60 fps: бюджет 16,7 мс, порог 13,3 мс.
    const slow = sample({ targetFps: 60, encodeMs: 14 });
    expect(h.observe(slow, hardware).verdict).toBe('none');
    expect(h.observe(slow, hardware).verdict).toBe('none');
    expect(h.observe(slow, hardware)).toEqual({ verdict: 'fallback', reason: 'encode-time' });
    // 13 мс при 60 fps — в бюджете.
    const ok = new EncoderHealth();
    for (let i = 0; i < 5; i++)
      expect(ok.observe(sample({ targetFps: 60, encodeMs: 13 }), hardware).verdict).toBe('none');
  });

  it('ждали железо, а кодирует процессор — отступ после двух замеров; программную ступень это не трогает', () => {
    const h = new EncoderHealth();
    expect(h.observe(sample({ software: true }), hardware).verdict).toBe('none');
    expect(h.observe(sample({ software: true }), hardware)).toEqual({
      verdict: 'fallback',
      reason: 'software',
    });
    const sw = new EncoderHealth();
    for (let i = 0; i < 5; i++)
      expect(sw.observe(sample({ software: true }), { ...hardware, expectHw: false }).verdict).toBe('none');
  });

  it('на программном H.264 при `cpu` — подсказка стримеру, а не понижение', () => {
    const h = new EncoderHealth();
    const lowest: HealthContext = { expectHw: false, lowest: true, restorable: false };
    h.observe(sample({ limitation: 'cpu', software: true }), lowest);
    h.observe(sample({ limitation: 'cpu', software: true }), lowest);
    expect(h.observe(sample({ limitation: 'cpu', software: true }), lowest)).toEqual({
      verdict: 'hint',
      reason: 'cpu',
    });
    expect(h.loadFalls).toBe(0);
  });

  it('возвращается через 4 спокойных замера, каждый следующий раз вдвое терпеливее, после трёх — остаётся', () => {
    const h = new EncoderHealth();
    const fall = () => {
      let verdict = 'none';
      for (let i = 0; i < 3; i++) verdict = h.observe(sample({ limitation: 'cpu' }), hardware).verdict;
      return verdict;
    };
    const calm = (n: number) => {
      let verdict = 'none';
      for (let i = 0; i < n; i++) verdict = h.observe(sample({ limitation: 'bandwidth' }), fellBack).verdict;
      return verdict;
    };
    expect(fall()).toBe('fallback');
    expect(calm(3)).toBe('none');
    expect(calm(1)).toBe('restore');
    expect(fall()).toBe('fallback');
    expect(calm(7)).toBe('none');
    expect(calm(1)).toBe('restore');
    // Новый кодировщик после переопубликации: подряд — заново, но число отступов помнится.
    h.restart();
    expect(fall()).toBe('fallback');
    expect(calm(30)).toBe('none');
    expect(h.loadFalls).toBe(3);
  });

  it('без отступа из-за нагрузки возвращаться некуда', () => {
    const h = new EncoderHealth();
    for (let i = 0; i < 10; i++) expect(h.observe(sample(), hardware).verdict).toBe('none');
  });
});

describe('программный кодировщик по статистике', () => {
  it('сначала `powerEfficientEncoder`, потом имя', () => {
    expect(softwareEncoder({ powerEfficientEncoder: true, encoderImplementation: 'libvpx' })).toBe(false);
    expect(softwareEncoder({ powerEfficientEncoder: false })).toBe(true);
    expect(softwareEncoder({ encoderImplementation: 'SimulcastEncoderAdapter (libvpx, libvpx)' })).toBe(true);
    expect(softwareEncoder({ encoderImplementation: 'OpenH264' })).toBe(true);
    expect(softwareEncoder({ encoderImplementation: 'libaom' })).toBe(true);
    expect(
      softwareEncoder({
        encoderImplementation: 'MediaFoundationVideoEncodeAccelerator (NVIDIA AV1 Encoder MFT)',
      }),
    ).toBe(false);
    expect(softwareEncoder({})).toBeNull();
  });
});

/** Отчёт `getStats` своей видеодорожки: слои и кодек. */
function report(layers: Record<string, unknown>[], codec: Record<string, unknown> = {}) {
  return new Map<string, Record<string, unknown>>([
    ...layers.map(
      (layer, index) =>
        [
          `OT${index}`,
          { id: `OT${index}`, type: 'outbound-rtp', kind: 'video', codecId: 'C1', timestamp: 1000, ...layer },
        ] as [string, Record<string, unknown>],
    ),
    [
      'C1',
      {
        id: 'C1',
        type: 'codec',
        mimeType: 'video/AV1',
        sdpFmtpLine: 'level-idx=5;profile=0;tier=0',
        ...codec,
      },
    ],
  ]) as unknown as RTCStatsReport;
}

describe('отчёт отдачи', () => {
  it('самый крупный слой — «что мы отдаём»; кодек, профиль, слои и железо — его', () => {
    const reading = readUpstream(
      report([
        { frameWidth: 320, frameHeight: 180, bytesSent: 100, qualityLimitationReason: 'none' },
        {
          frameWidth: 1280,
          frameHeight: 720,
          framesPerSecond: 30,
          bytesSent: 900,
          qualityLimitationReason: 'bandwidth',
          scalabilityMode: 'L1T3',
          encoderImplementation: 'MediaFoundationVideoEncodeAccelerator (NVIDIA AV1 Encoder MFT)',
          powerEfficientEncoder: true,
          totalEncodeTime: 1.5,
          framesEncoded: 300,
          qualityLimitationDurations: { none: 8, cpu: 0, bandwidth: 2, other: 0 },
        },
      ]),
    );
    expect(reading).toMatchObject({
      width: 1280,
      height: 720,
      fps: 30,
      bytes: 1000,
      limitation: 'bandwidth',
      layers: 2,
    });
    expect(reading.top).toMatchObject({
      id: 'OT1',
      mime: 'video/AV1',
      fmtp: 'level-idx=5;profile=0;tier=0',
      scalabilityMode: 'L1T3',
      software: false,
      encodeTime: 1.5,
      frames: 300,
      limits: { cpu: 0, bandwidth: 2, other: 0 },
    });
    // Safari причину не называет.
    expect(readUpstream(report([{ frameWidth: 640 }])).limitation).toBe('unknown');
    expect(readUpstream(undefined)).toMatchObject({ layers: 0, top: null, limitation: 'none' });
  });

  it('верхний слой спит (dynacast) — «что мы отдаём» и счётчики — у верхнего из бодрствующих (ревью волны 2, L12, M2)', () => {
    const layers = [
      { rid: 'q', frameWidth: 320, frameHeight: 180, framesPerSecond: 30, framesEncoded: 900, active: true },
      { rid: 'h', frameWidth: 640, frameHeight: 360, framesPerSecond: 30, framesEncoded: 880, active: true },
      { rid: 'f', frameWidth: 1280, frameHeight: 720, framesPerSecond: 0, framesEncoded: 300, active: false },
    ];
    const reading = readUpstream(report(layers));
    expect(reading).toMatchObject({ width: 640, height: 360, fps: 30, layers: 3, awake: 2, dormant: true });
    expect(reading.top).toMatchObject({ frames: 880, active: true });
    // Safari и Firefox `active` в отчёте не пишут: что спит, говорят параметры отправителя (по rid).
    const silent = layers.map(({ active: _active, ...layer }) => layer);
    const params = [
      { rid: 'q', active: true },
      { rid: 'h', active: true },
      { rid: 'f', active: false },
    ];
    expect(readUpstream(report(silent), params)).toMatchObject({ width: 640, awake: 2, dormant: true });
    expect(readUpstream(report(silent), params).top).toMatchObject({ frames: 880, active: true });
    // Спят все — верхний остаётся «что мы отдаём», но он не бодрствует: сторож и ступень нагрузки его не судят.
    const asleep = readUpstream(report(layers.map((layer) => ({ ...layer, active: false }))));
    expect(asleep).toMatchObject({ width: 1280, awake: 0 });
    expect(asleep.top?.active).toBe(false);
  });

  it('разности: мс на кадр, секунды ограничений; другой верхний слой — счётчики заново', () => {
    const at = (timestamp: number, encodeTime: number, frames: number, cpu: number, id = 'OT0') =>
      readUpstream(
        report([
          {
            id,
            timestamp,
            frameWidth: 1920,
            bytesSent: timestamp * 100,
            totalEncodeTime: encodeTime,
            framesEncoded: frames,
            qualityLimitationDurations: { cpu, bandwidth: 0, other: 0 },
          },
        ]),
      );
    const first = at(1000, 1, 100, 0);
    const second = at(4000, 2.2, 190, 2.5);
    expect(upstreamDelta(undefined, first)).toMatchObject({ seconds: 0, encodeMs: null });
    const delta = upstreamDelta(first, second);
    expect(delta.seconds).toBe(3);
    expect(delta.bytes).toBe(300_000);
    expect(delta.encodeMs).toBeCloseTo((1.2 * 1000) / 90);
    expect(delta.limited).toEqual({ cpu: 2.5, bandwidth: 0, other: 0 });
    const republished = upstreamDelta(second, at(7000, 0.1, 10, 0, 'OT9'));
    expect(republished).toMatchObject({
      seconds: 3,
      encodeMs: null,
      limited: { cpu: 0, bandwidth: 0, other: 0 },
    });
  });
});

/**
 * Смотрят ли камеру (05.12.2026). Firefox и Safari не пишут `active` в `outbound-rtp`: слой, который
 * dynacast выключил за ненадобностью, в отчёте выглядел живым, и сторож камеры через 6 с перезахватывал
 * камеру — картинка моргала у всех. Состояние слоёв во всех браузерах есть в параметрах отправителя.
 * Правило одно для всех браузеров: выключен хотя бы один слой — «не смотрят» (так Chromium и считал
 * через `dormant`).
 */
describe('смотрят ли камеру — по отчёту и параметрам отправителя', () => {
  const reading = (over: Partial<UpstreamReading> = {}): UpstreamReading => ({
    width: 640,
    height: 480,
    fps: 30,
    bytes: 1,
    at: 1,
    limitation: 'none',
    dormant: false,
    layers: 1,
    awake: 1,
    top: null,
    sourceFrames: null,
    availableBps: null,
    targetBps: null,
    ...over,
  });

  it('слой выключен в параметрах отправителя — не смотрят, даже если отчёт об этом молчит', () => {
    expect(upstreamWatched(reading(), [{ active: false }], false)).toBe(false);
  });
  it('часть слоёв выключена — смотрят тот, что включён: счётчик кадров — у верхнего из бодрствующих (ревью волны 2)', () => {
    expect(
      upstreamWatched(
        reading({ layers: 2, awake: 1, dormant: true }),
        [{ active: false }, { active: true }],
        false,
      ),
    ).toBe(true);
  });
  it('все слои выключены — не смотрят', () => {
    expect(
      upstreamWatched(
        reading({ layers: 2, awake: 0, dormant: true }),
        [{ active: false }, { active: false }],
        false,
      ),
    ).toBe(false);
  });
  it('все слои включены — смотрят', () => {
    expect(upstreamWatched(reading({ layers: 2 }), [{ active: true }, { active: true }], false)).toBe(true);
  });
  it('отдача приостановлена SDK — не смотрят', () => {
    expect(upstreamWatched(reading(), [{ active: true }], true)).toBe(false);
  });
  it('отчёт называет единственный слой спящим — не смотрят (как раньше)', () => {
    expect(upstreamWatched(reading({ dormant: true, awake: 0 }), null, false)).toBe(false);
  });
  it('параметров нет, отчёт без спящих слоёв — смотрят (как раньше)', () => {
    expect(upstreamWatched(reading(), null, false)).toBe(true);
  });
  it('слоёв в отчёте нет — не смотрят', () => {
    expect(upstreamWatched(reading({ layers: 0 }), [{ active: true }], false)).toBe(false);
  });
  it('пустой список слоёв в параметрах — как будто параметров нет; слой без `active` — активен', () => {
    expect(upstreamWatched(reading(), [], false)).toBe(true);
    expect(upstreamWatched(reading(), [{}], false)).toBe(true);
  });

  /*
    Firefox: LiveKit гасит там слой не одним `active`, а потолком битрейта — 10 бит/с, кадр вчетверо
    меньше, 2 кадра в секунду (`LocalVideoTrack.ts:764-778`). Параметры при этом могут говорить
    `active: true`, а кадров на 10 бит/с не бывает.
  */
  it('Firefox: слой «включён», но потолок 10 бит/с — LiveKit так его погасил: не смотрят', () => {
    expect(upstreamWatched(reading(), [{ active: true, maxBitrate: 10 }], false)).toBe(false);
  });
  it('обычный потолок битрейта — смотрят', () => {
    expect(upstreamWatched(reading(), [{ active: true, maxBitrate: 1_200_000 }], false)).toBe(true);
  });
  it('Firefox: один из двух слоёв погашен потолком — смотрят второй, как и при `active: false`', () => {
    const encodings = [
      { active: true, maxBitrate: 10 },
      { active: true, maxBitrate: 750_000 },
    ];
    expect(upstreamWatched(reading({ layers: 2 }), encodings, false)).toBe(true);
    expect(upstreamWatched(reading({ layers: 2 }), [encodings[0]!, encodings[0]!], false)).toBe(false);
  });
  it('потолка нет вовсе — смотрят', () => {
    expect(upstreamWatched(reading(), [{ active: true }], false)).toBe(true);
  });
  it('потолок не число (`NaN`, `undefined`) — как будто его нет: смотрят', () => {
    expect(upstreamWatched(reading(), [{ active: true, maxBitrate: NaN }], false)).toBe(true);
    expect(upstreamWatched(reading(), [{ active: true, maxBitrate: undefined }], false)).toBe(true);
  });
  it('граница — 1 кбит/с: ниже — погашен, ровно столько и выше — нет', () => {
    expect(SLEEPING_LAYER_BPS).toBe(1_000);
    expect(upstreamWatched(reading(), [{ maxBitrate: SLEEPING_LAYER_BPS - 1 }], false)).toBe(false);
    expect(upstreamWatched(reading(), [{ maxBitrate: SLEEPING_LAYER_BPS }], false)).toBe(true);
  });
});

describe('полоса отправителя и кадры источника (К4, М2)', () => {
  /** Отчёт отправителя: слои, источник кадров и выбранная пара кандидатов. */
  const withTransport = (layers: Record<string, unknown>[], extra: Record<string, unknown>[]) => {
    const stats = report(layers) as unknown as Map<string, Record<string, unknown>>;
    for (const stat of extra) stats.set(String(stat.id), stat);
    return stats as unknown as RTCStatsReport;
  };

  it('кадры источника, оценка полосы выбранной пары и цель кодировщика читаются из того же отчёта', () => {
    const reading = readUpstream(
      withTransport(
        [
          { frameWidth: 1280, framesEncoded: 300, targetBitrate: 900_000 },
          { frameWidth: 320, framesEncoded: 300, targetBitrate: 100_000 },
        ],
        [
          { id: 'SV1', type: 'media-source', kind: 'video', frames: 412 },
          { id: 'SA1', type: 'media-source', kind: 'audio' },
          { id: 'T1', type: 'transport', selectedCandidatePairId: 'CP2' },
          { id: 'CP1', type: 'candidate-pair', state: 'succeeded', availableOutgoingBitrate: 5_000_000 },
          { id: 'CP2', type: 'candidate-pair', state: 'succeeded', availableOutgoingBitrate: 640_000 },
        ],
      ),
    );
    expect(reading).toMatchObject({ sourceFrames: 412, availableBps: 640_000, targetBps: 1_000_000 });
  });

  it('браузер этих полей не отдаёт — «не знаем», а не ноль', () => {
    expect(readUpstream(report([{ frameWidth: 1280, framesEncoded: 300 }]))).toMatchObject({
      sourceFrames: null,
      availableBps: null,
      targetBps: null,
    });
  });

  it('кодировщику не дали полосы: по замеру (цель — ноль, полосы меньше слоя) или только по слову браузера', () => {
    const none = { limitation: 'none', availableBps: null, targetBps: null };
    // Замер — сильное свидетельство: распределитель дал ноль или оценка полосы ниже самого скромного слоя.
    expect(encoderStarved({ ...none, availableBps: STARVED_BPS - 1 })).toBe('measured');
    expect(encoderStarved({ ...none, limitation: 'unknown', targetBps: 0 })).toBe('measured');
    expect(encoderStarved({ ...none, limitation: 'bandwidth', availableBps: 50_000 })).toBe('measured');
    // Одно слово браузера (`qualityLimitationReason`) — слабое: оно бывает и при полосе на полслоя.
    expect(encoderStarved({ ...none, limitation: 'bandwidth' })).toBe('named');
    expect(
      encoderStarved({ ...none, limitation: 'bandwidth', availableBps: 900_000, targetBps: 400_000 }),
    ).toBe('named');
    // Полоса есть и причина не названа (Safari) — не голод; процессор — тоже не полоса.
    expect(encoderStarved({ ...none, limitation: 'unknown', availableBps: 900_000 })).toBe(false);
    expect(
      encoderStarved({ ...none, limitation: 'cpu', availableBps: STARVED_BPS, targetBps: 300_000 }),
    ).toBe(false);
    // Ничего не известно — не голод: придержать перезахват можно только по свидетельству.
    expect(encoderStarved(none)).toBe(false);
  });
});
