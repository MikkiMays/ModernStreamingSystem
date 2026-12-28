import { describe, expect, it, vi } from 'vitest';
import type { MusicReport } from './music-player';
import type { PlayoutSample } from './playout';
import { INTERVAL_MS, MAX_WINDOW_PAUSE_SECONDS, RxQuality, type RxObservation } from './rx-quality';

const sample = (patch: Partial<PlayoutSample>): PlayoutSample => ({ timestamp: 0, ...patch });

const music = (sample: PlayoutSample, targetMs = 800): RxObservation => ({
  id: 'TR_music',
  kind: 'media',
  sample,
  targetMs,
});
const voice = (sample: PlayoutSample, targetMs = 120): RxObservation => ({
  id: 'TR_voice',
  kind: 'conversation',
  sample,
  targetMs,
});

describe('сводка приёма раз в 10 с (rooms/{id}/quality)', () => {
  it('до первого окна сводки нет, затем — разности по классам без номеров дорожек', () => {
    const rx = new RxQuality();
    rx.observe(
      [
        music(
          sample({
            concealedSamples: 100,
            silentConcealedSamples: 20,
            totalSamplesReceived: 1000,
            concealmentEvents: 1,
            packetsLost: 0,
            jitterBufferDelay: 0.8,
            jitterBufferEmittedCount: 1000,
          }),
        ),
        voice(
          sample({ concealedSamples: 0, totalSamplesReceived: 1000, concealmentEvents: 0, packetsLost: 0 }),
        ),
      ],
      0,
    );
    expect(rx.flush(2_000)).toBeNull();
    rx.observe(
      [
        // 480 заглушки, из них 80 — тишина DTX: слышно 400; 96 000 отсчётов — две секунды 48 кГц.
        music(
          sample({
            concealedSamples: 580,
            silentConcealedSamples: 100,
            totalSamplesReceived: 97_000,
            concealmentEvents: 4,
            packetsLost: 2,
            jitterBufferDelay: 0.8 + 96_000 * 0.65,
            jitterBufferEmittedCount: 97_000,
          }),
          800,
        ),
        voice(
          sample({ concealedSamples: 0, totalSamplesReceived: 97_000, concealmentEvents: 0, packetsLost: 0 }),
          120,
        ),
      ],
      2_000,
    );
    expect(rx.flush(9_999)).toBeNull();
    const summary = rx.flush(INTERVAL_MS);
    expect(summary).toEqual({
      tracks: [
        { kind: 'media', concealed: 400, total: 96_000, events: 3, lost: 2, targetMs: 800, delayMs: 650 },
        {
          kind: 'conversation',
          concealed: 0,
          total: 96_000,
          events: 0,
          lost: 0,
          targetMs: 120,
          delayMs: null,
        },
      ],
    });
    expect(JSON.stringify(summary).length).toBeLessThan(2048);
    // Следующее окно начинается с нуля; счётчики продолжают расти с прежней точки.
    expect(rx.flush(INTERVAL_MS + 1)).toBeNull();
    rx.observe(
      [
        music(
          sample({
            concealedSamples: 580,
            silentConcealedSamples: 100,
            totalSamplesReceived: 193_000,
            concealmentEvents: 4,
            packetsLost: 2,
          }),
          850,
        ),
      ],
      12_000,
    );
    expect(rx.flush(2 * INTERVAL_MS)).toEqual({
      tracks: [
        { kind: 'media', concealed: 0, total: 96_000, events: 0, lost: 0, targetMs: 850, delayMs: null },
      ],
    });
  });

  it('сброс соединения и исчезнувшая дорожка не дают отрицательных разностей', () => {
    const rx = new RxQuality();
    rx.observe([music(sample({ totalSamplesReceived: 50_000, concealedSamples: 300 }))], 0);
    rx.reset();
    // Счётчики новой дорожки начались с нуля: первый отчёт после сброса — точка отсчёта, не разность.
    rx.observe([music(sample({ totalSamplesReceived: 1_000, concealedSamples: 0 }))], 1_000);
    rx.observe([music(sample({ totalSamplesReceived: 2_000, concealedSamples: 10 }))], 3_000);
    expect(rx.flush(11_000)).toEqual({
      tracks: [
        { kind: 'media', concealed: 10, total: 1_000, events: 0, lost: 0, targetMs: 800, delayMs: null },
      ],
    });
    // Дорожка ушла и вернулась под тем же номером с меньшими счётчиками — разность не отрицательная.
    rx.observe([], 12_000);
    rx.observe([music(sample({ totalSamplesReceived: 100, concealedSamples: 0 }))], 13_000);
    rx.observe([music(sample({ totalSamplesReceived: 50, concealedSamples: 0 }))], 15_000);
    expect(rx.flush(21_000)).toEqual({
      tracks: [{ kind: 'media', concealed: 0, total: 0, events: 0, lost: 0, targetMs: 800, delayMs: null }],
    });
  });
  it('отдача (R152): секунды по источнику, кодеку и железу, ограничения и смены кодека — в той же сводке', () => {
    const rx = new RxQuality();
    rx.observe([], 0);
    const camera = { source: 'camera', codec: 'av1', hw: 'hw', cpuSeconds: 0, otherSeconds: 0 } as const;
    rx.observeTx({ ...camera, seconds: 3, bandwidthSeconds: 0.5 });
    rx.observeTx({ ...camera, seconds: 3.1, bandwidthSeconds: 1 });
    rx.observeTx({
      source: 'screen',
      codec: 'h264',
      hw: 'sw',
      seconds: 3,
      cpuSeconds: 4,
      bandwidthSeconds: -1,
      otherSeconds: 0,
    });
    rx.observeTx({ ...camera, seconds: 0, bandwidthSeconds: 0 });
    rx.noteSwitches([{ source: 'screen', from: 'h265', to: 'h264', reason: 'cpu' }]);
    expect(rx.flush(5_000)).toBeNull();
    expect(rx.flush(INTERVAL_MS)).toEqual({
      tracks: [],
      tx: [
        { ...camera, seconds: 6.1, bandwidthSeconds: 1.5 },
        // Ограничение не дольше самой отдачи; отрицательное — ноль.
        {
          source: 'screen',
          codec: 'h264',
          hw: 'sw',
          seconds: 3,
          cpuSeconds: 3,
          bandwidthSeconds: 0,
          otherSeconds: 0,
        },
      ],
      switches: [{ source: 'screen', from: 'h265', to: 'h264', reason: 'cpu' }],
    });
    // Окно началось заново; переподключение отдачу не теряет.
    rx.observeTx({ ...camera, seconds: 2, bandwidthSeconds: 0 });
    rx.reset();
    rx.observe([], 2 * INTERVAL_MS);
    expect(rx.flush(3 * INTERVAL_MS)).toEqual({
      tracks: [],
      tx: [{ ...camera, seconds: 2, bandwidthSeconds: 0 }],
    });
    // Ни приёма, ни отдачи — сводки нет.
    expect(rx.flush(4 * INTERVAL_MS)).toBeNull();
  });
  it('байты (R239): принятое — разностью счётчиков отчёта, отданное — суммой замеров; окно обнуляет оба', () => {
    const rx = new RxQuality();
    // Отчёт inbound-rtp приходит целиком: байты лежат в нём рядом с полями декодера.
    const inbound = (bytesReceived: number, headerBytesReceived: number, totalSamplesReceived: number) =>
      ({ timestamp: 0, bytesReceived, headerBytesReceived, totalSamplesReceived }) as PlayoutSample;
    rx.observe([voice(inbound(10_000, 1_000, 0)), music(inbound(500_000, 20_000, 0))], 0);
    // Первый отчёт — точка отсчёта: то, что пришло до него, в сводку не идёт.
    rx.observe([voice(inbound(14_000, 1_400, 96_000)), music(inbound(900_000, 36_000, 96_000))], 2_000);
    // Дорожку переподписали — счётчик пошёл с нуля; отрицательной разности нет.
    rx.observe([voice(inbound(300, 30, 100)), music(inbound(1_000_000, 40_000, 192_000))], 4_000);
    const camera = {
      source: 'camera',
      codec: 'vp9',
      hw: 'hw',
      cpuSeconds: 0,
      bandwidthSeconds: 0,
      otherSeconds: 0,
    } as const;
    rx.observeTx({ ...camera, seconds: 3, bytes: 250_000 });
    rx.observeTx({ ...camera, seconds: 3, bytes: 300_000.4 });
    // Замер без байт (сессия их не передала) и замер без времени в счёт не идут.
    rx.observeTx({ ...camera, seconds: 3 });
    rx.observeTx({ ...camera, seconds: 0, bytes: 999 });
    const summary = rx.flush(INTERVAL_MS);
    expect(summary?.bytesDown).toBe(4_000 + 400 + (400_000 + 16_000) + (100_000 + 4_000));
    expect(summary?.bytesUp).toBe(550_000);
    // Новое окно: счётчики сводки обнулены, точка отсчёта дорожек прежняя.
    rx.observe([music(inbound(1_010_000, 40_400, 288_000))], INTERVAL_MS + 2_000);
    const next = rx.flush(2 * INTERVAL_MS);
    expect(next?.bytesDown).toBe(10_400);
    expect(next).not.toHaveProperty('bytesUp');
  });

  it('путь до узла (R239): потери — долей пакетов, оборот — средним, TURN — если был, замирания, переподключения и секунды микрофона', () => {
    const rx = new RxQuality();
    const video = (packetsReceived: number, packetsLost: number, freezeCount: number): RxObservation => ({
      id: 'TR_video',
      kind: 'video',
      sample: sample({ packetsReceived, packetsLost, freezeCount }),
      targetMs: 0,
    });
    rx.observe([video(1_000, 10, 1)], 0);
    rx.observeLink({ rttMs: 80, relay: false, microphone: true }, 0);
    rx.observe([video(1_980, 30, 3)], 2_000);
    rx.observeLink({ rttMs: 120, relay: true, microphone: true }, 2_000);
    // Микрофон выключили; вкладка спала дольше пяти секунд — этот промежуток в секунды микрофона не идёт.
    rx.observeLink({ rttMs: null, relay: null, microphone: false }, 4_000);
    rx.observeLink({ rttMs: 100, relay: false, microphone: true }, 9_500);
    rx.noteReconnect();
    const summary = rx.flush(INTERVAL_MS);
    expect(summary?.net).toEqual({
      loss: 0.02, // 20 потеряно из 1000 пакетов окна
      rttMs: 100,
      relay: true,
      freezes: 2,
      reconnects: 1,
      micSeconds: 2,
      // Замер видео без названного источника — камера (М2).
      detail: { freezesCamera: 2 },
    });
    // Новое окно без замеров пути: поля нет вовсе, а не нули.
    rx.observe([video(2_980, 30, 3)], INTERVAL_MS + 2_000);
    const next = rx.flush(2 * INTERVAL_MS);
    expect(next?.net).toEqual({ loss: 0 });
    const idle = new RxQuality();
    idle.observe([], 0);
    expect(idle.flush(INTERVAL_MS)).toBeNull();
  });
});

/*
  Музыка (план музыки по общим часам, задача 8): способ воспроизведения, расхождение и подгрузки за окно — ядру в
  `cord.music.*` (`RxQuality.java`). Поле — только когда музыка во встрече была. Ядро отвергает сводку целиком,
  если число вышло за его пределы (расхождение 0…10 000 мс, подгрузок 0…1000), поэтому они зажимаются здесь.
*/
describe('музыка в сводке', () => {
  it('отчёт плеера за окно — в поле music; спрашивается только в конце окна', () => {
    const rx = new RxQuality();
    const report = vi.fn((): MusicReport | null => ({ mode: 'local', driftMs: 10, stalls: 1 }));
    rx.observe([], 0);
    expect(rx.flush(INTERVAL_MS - 1, report)).toBeNull();
    // Окно плеера не сброшено раньше времени: его отчёт уйдёт целиком.
    expect(report).not.toHaveBeenCalled();
    // Ничего другого не измерено — сводка всё равно уходит: музыка была.
    expect(rx.flush(INTERVAL_MS, report)).toEqual({
      tracks: [],
      music: { mode: 'local', driftMs: 10, stalls: 1 },
    });
    expect(report).toHaveBeenCalledOnce();
  });

  it('музыки не было — поля нет', () => {
    const rx = new RxQuality();
    rx.observe([music(sample({ totalSamplesReceived: 0 }))], 0);
    rx.observe([music(sample({ totalSamplesReceived: 480_000 }))], 2_000);
    const summary = rx.flush(INTERVAL_MS, () => null);
    expect(summary?.tracks).toHaveLength(1);
    expect(summary).not.toHaveProperty('music');
    const idle = new RxQuality();
    idle.observe([], 0);
    expect(idle.flush(INTERVAL_MS, () => null)).toBeNull();
  });

  it('числа — в пределах ядра: расхождение целое 0…10 000 мс, подгрузок 0…1000; негодное число — без поля', () => {
    const music = (report: MusicReport) => {
      const rx = new RxQuality();
      rx.observe([], 0);
      return rx.flush(INTERVAL_MS, () => report)?.music;
    };
    expect(music({ mode: 'local', driftMs: 12_345.6, stalls: 5000 })).toEqual({
      mode: 'local',
      driftMs: 10_000,
      stalls: 1000,
    });
    expect(music({ mode: 'local', driftMs: 3.4, stalls: 1.6 })).toEqual({
      mode: 'local',
      driftMs: 3,
      stalls: 2,
    });
    expect(music({ mode: 'local', driftMs: -5, stalls: -1 })).toEqual({
      mode: 'local',
      driftMs: 0,
      stalls: 0,
    });
    expect(music({ mode: 'local', driftMs: Number.NaN, stalls: Number.NaN })).toEqual({
      mode: 'local',
      stalls: 0,
    });
  });

  it('причина отката — только из списка ядра, `feed` в нём есть; незнакомая не уходит', () => {
    const fallback = (why: string) => {
      const rx = new RxQuality();
      rx.observe([], 0);
      return rx.flush(INTERVAL_MS, () => ({
        mode: 'live',
        stalls: 0,
        fallback: why as MusicReport['fallback'],
      }))?.music;
    };
    for (const why of ['unsupported', 'clock', 'no-url', 'format', 'stalled', 'blocked', 'feed'])
      expect(fallback(why)).toEqual({ mode: 'live', stalls: 0, fallback: why });
    expect(fallback('platform')).toEqual({ mode: 'live', stalls: 0 });
  });
});

describe('разрезы замираний, паузы SFU и сторож пути в сводке (М2)', () => {
  const video = (
    id: string,
    source: RxObservation['source'],
    freezeCount: number,
    totalFreezesDuration?: number,
  ): RxObservation => ({
    id,
    kind: 'video',
    source,
    sample: sample({ packetsReceived: 100, freezeCount, totalFreezesDuration }),
    targetMs: 0,
  });

  it('замирания — по источнику и по длительности; прежнее поле остаётся суммой', () => {
    const rx = new RxQuality();
    rx.observe(
      [video('TR_cam', 'camera', 0, 0), video('TR_scr', 'screen', 0, 0), video('TR_cin', 'cinema', 5, 9)],
      0,
    );
    // Камера: два замирания за 0,4 с — по 0,2 с; показ: одно на 5 с; кинозал стоит на прежних счётчиках.
    rx.observe(
      [video('TR_cam', 'camera', 2, 0.4), video('TR_scr', 'screen', 1, 5), video('TR_cin', 'cinema', 5, 9)],
      2_000,
    );
    // Камера: ещё одно на 0,8 с.
    rx.observe(
      [
        video('TR_cam', 'camera', 3, 1.2),
        video('TR_scr', 'screen', 1, 5),
        video('TR_cin', 'cinema', 6, 11.5),
      ],
      4_000,
    );
    expect(rx.flush(INTERVAL_MS)?.net).toEqual({
      freezes: 5,
      detail: {
        freezesCamera: 3,
        freezesScreen: 1,
        freezesCinema: 1,
        freezeLe300: 2,
        freezeLe1s: 1,
        freezeLe3s: 1,
        freezeGt3s: 1,
      },
    });
  });

  it('браузер без длительности замираний: источник посчитан, корзин нет', () => {
    const rx = new RxQuality();
    rx.observe([video('TR_cam', 'camera', 0)], 0);
    rx.observe([video('TR_cam', 'camera', 4)], 2_000);
    expect(rx.flush(INTERVAL_MS)?.net).toEqual({ freezes: 4, detail: { freezesCamera: 4 } });
  });

  it('поток завели заново — событие посчитано, хотя счётчик замираний его не видит (Р-206)', () => {
    const rx = new RxQuality();
    const camera = (packetsReceived: number, trackIdentifier = 'camera-1'): RxObservation => ({
      id: 'TR_cam',
      kind: 'video',
      source: 'camera',
      sample: { timestamp: 0, packetsReceived, trackIdentifier, freezeCount: 0, totalFreezesDuration: 0 },
      targetMs: 0,
    });
    rx.observe([camera(900)], 0);
    rx.observe([camera(40)], 2_000);
    rx.observe([camera(140)], 4_000);
    expect(rx.flush(INTERVAL_MS)?.net?.detail).toEqual({ videoRebuilds: 1 });
    // Новое окно — заново; переподписка — другая дорожка браузера, и событием не считается.
    rx.observe([camera(10, 'camera-2')], INTERVAL_MS + 2_000);
    expect(rx.flush(2 * INTERVAL_MS)?.net?.detail).toBeUndefined();
  });

  it('у звука счётчик пошёл заново — это не картинка', () => {
    const rx = new RxQuality();
    const voice = (packetsReceived: number): RxObservation => ({
      id: 'TR_mic',
      kind: 'conversation',
      sample: { timestamp: 0, packetsReceived, trackIdentifier: 'mic-1' },
      targetMs: 0,
    });
    rx.observe([voice(900)], 0);
    rx.observe([voice(40)], 2_000);
    expect(rx.flush(INTERVAL_MS)?.net?.detail).toBeUndefined();
  });

  it('паузы SFU и исходы сторожа пути копятся за окно и начинаются заново', () => {
    const rx = new RxQuality();
    rx.observe([], 0);
    rx.notePauses({ count: 1, seconds: 2.4 });
    rx.notePauses({ count: 2, seconds: 1.4 });
    rx.noteRetries(['skipped', 'recovered', 'unchanged', 'unchanged']);
    expect(rx.flush(INTERVAL_MS)?.net).toEqual({
      detail: { pauses: 3, pauseSeconds: 4, retriesRecovered: 1, retriesUnchanged: 2, retriesSkipped: 1 },
    });
    expect(rx.flush(2 * INTERVAL_MS)).toBeNull();
  });

  /*
    Секунды пауз — сумма по дорожкам: двенадцать камер на паузе всё десятисекундное окно — уже 120 с, а пропущенные
    опросы растягивают окно. Прежний потолок в 60 с (ревью волны 20.12.2026) срезал такие окна молча; план — 600.
  */
  it('секунды пауз — сумма по дорожкам: окно в 10 с даёт и 120 с; потолок — 600, дальше — сбой часов', () => {
    const rx = new RxQuality();
    rx.observe([], 0);
    rx.notePauses({ count: 12, seconds: 120 });
    expect(rx.flush(INTERVAL_MS)?.net).toEqual({ detail: { pauses: 12, pauseSeconds: 120 } });
    rx.notePauses({ count: 1, seconds: 5_000 });
    expect(rx.flush(2 * INTERVAL_MS)?.net).toEqual({
      detail: { pauses: 1, pauseSeconds: MAX_WINDOW_PAUSE_SECONDS },
    });
    expect(MAX_WINDOW_PAUSE_SECONDS).toBe(600);
  });
});
