import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { MusicClock } from '../core/services';
import {
  CLOCK_HOLD_MS,
  CLOCK_WAIT_MS,
  FEED_LOST_MS,
  MAX_FORMAT_FALLBACKS,
  MAX_STALL_FALLBACKS,
  MusicPlayer,
  PRELOAD_BEFORE_END_S,
  RESYNC_RETRY_MS,
  RETRY_DELAY_MS,
  RETRY_FORGET_MS,
  STALL_BURST,
  STALL_BURST_MS,
  STALL_FALLBACK_MS,
  SYNC_TICK_MS,
  TAIL_GRACE_S,
  type MusicPlayerDeps,
} from './music-player';
import { expectedPosition } from './music-sync';

/** Задержка вывода подставного контекста, с. */
const LATENCY = 0.02;
/** Начальная оценка времени перемотки, с. */
const SEEK_COST = 0.05;
/** Часы службы в начале каждого теста, мс. */
const SERVER_START = 9000;

const CLOCK: MusicClock = {
  trackId: 'a',
  position: 0,
  anchor: 10_000,
  paused: false,
  url: '/a?grant=1.x',
  next: null,
};

/**
 * Подставной `<audio>`: место идёт само по подменным часам теста — пока элемент играет, не перематывается и
 * данные есть, — со скоростью `playbackRate`. Вызовы считаются и пишутся в общий журнал теста.
 */
class FakeAudio extends EventTarget {
  static flac = 'probably';
  /** С каким `readyState` создаётся элемент: 0 — как в Safari, где без жеста ничего не грузится. */
  static startReady = 4;
  preload = '';
  src = '';
  paused = true;
  ended = false;
  seeking = false;
  duration = 200;
  error: { code: number } | null = null;
  preservesPitch = true;
  webkitPreservesPitch = true;
  mozPreservesPitch = true;
  /** Чем ответит `play()`: `null` — удачей. */
  playError: unknown = null;
  /** `play()` отвечает не сразу: промисы ждут здесь, исход решает тест. */
  holdPlay = false;
  plays: { resolve: () => void; reject: (error: unknown) => void }[] = [];
  /** Перемотка: 0 — мгновенно и без событий, число — через столько мс, `null` — завершает тест (`seeked()`). */
  seekMs: number | null = 0;
  /** Запас загрузки вперёд, с. */
  ahead = 60;
  /** Все присвоения `currentTime`. */
  seeks: number[] = [];
  count = { play: 0, pause: 0, load: 0, canPlayType: 0 };
  /** Сколько слушателей событий сейчас висит на элементе. */
  listeners = 0;
  private ready = FakeAudio.startReady;
  private base = 0;
  private since = 0;
  private rate = 1;

  constructor(
    readonly name: string,
    private log: string[],
  ) {
    super();
    everyAudio.push(this);
  }

  override addEventListener(...args: Parameters<EventTarget['addEventListener']>) {
    this.listeners++;
    super.addEventListener(...args);
  }
  override removeEventListener(...args: Parameters<EventTarget['removeEventListener']>) {
    this.listeners--;
    super.removeEventListener(...args);
  }
  private runs() {
    return !this.paused && !this.seeking && !this.ended && this.ready >= 3;
  }
  private freeze() {
    this.base = this.currentTime;
    this.since = performance.now();
  }
  get currentTime() {
    if (!this.runs()) return this.base;
    return Math.min(this.duration, this.base + ((performance.now() - this.since) / 1000) * this.rate);
  }
  set currentTime(value: number) {
    this.seeks.push(value);
    this.base = value;
    this.since = performance.now();
    this.ended = false;
    if (this.seekMs === 0) return;
    this.seeking = true;
    if (this.seekMs !== null) setTimeout(() => this.seeked(), this.seekMs);
  }
  get playbackRate() {
    return this.rate;
  }
  set playbackRate(value: number) {
    this.freeze();
    this.rate = value;
  }
  get readyState() {
    return this.ready;
  }
  set readyState(value: number) {
    this.freeze();
    this.ready = value;
  }
  get buffered() {
    const from = this.currentTime;
    const to = Math.min(this.duration, from + this.ahead);
    return { length: this.ahead > 0 ? 1 : 0, start: () => Math.max(0, from - 5), end: () => to };
  }
  /** Поставить место, как будто элемент сам там оказался: присвоением `currentTime` это не считается. */
  at(seconds: number) {
    this.base = seconds;
    this.since = performance.now();
  }
  fire(type: string) {
    this.dispatchEvent(new Event(type));
  }
  seeked() {
    this.seeking = false;
    this.since = performance.now();
    this.fire('seeked');
  }
  fail(code: number) {
    this.error = { code };
    this.fire('error');
  }
  finish() {
    this.base = this.duration;
    this.ended = true;
    this.fire('ended');
  }
  starve() {
    this.readyState = 2;
    this.fire('waiting');
  }
  feed() {
    this.readyState = 4;
    this.fire('canplay');
    this.fire('playing');
  }
  play() {
    this.count.play++;
    this.log.push(`${this.name}.play`);
    this.freeze();
    this.paused = false;
    if (this.holdPlay) return new Promise<void>((resolve, reject) => this.plays.push({ resolve, reject }));
    return this.playError ? Promise.reject(this.playError) : Promise.resolve();
  }
  pause() {
    this.count.pause++;
    this.log.push(`${this.name}.pause`);
    this.freeze();
    this.paused = true;
  }
  load() {
    this.count.load++;
    this.log.push(`${this.name}.load`);
    this.base = 0;
    this.since = performance.now();
    this.paused = true;
    this.seeking = false;
    this.ended = false;
    this.error = null;
  }
  removeAttribute(name: string) {
    if (name !== 'src') return;
    this.src = '';
    this.log.push(`${this.name}.unsrc`);
  }
  canPlayType() {
    this.count.canPlayType++;
    return FakeAudio.flac;
  }
}

function fakeContext() {
  const gain = {
    gain: { value: 1, setTargetAtTime: vi.fn(), cancelScheduledValues: vi.fn() },
    connect: vi.fn(),
    disconnect: vi.fn(),
  };
  const sources: {
    el: FakeAudio;
    connect: ReturnType<typeof vi.fn>;
    disconnect: ReturnType<typeof vi.fn>;
  }[] = [];
  return {
    currentTime: 3,
    outputLatency: LATENCY,
    baseLatency: 0,
    destination: { name: 'destination' },
    gain,
    sources,
    createGain: vi.fn(() => gain),
    createMediaElementSource: vi.fn((el: FakeAudio) => {
      const node = { el, connect: vi.fn(), disconnect: vi.fn() };
      sources.push(node);
      return node;
    }),
  };
}

/** Все подставные элементы теста: после каждого теста у освобождённых не должно остаться слушателей. */
const everyAudio: FakeAudio[] = [];

let t0 = 0;
/** Время службы сейчас, мс: идёт вместе с подменными часами теста. */
const now = () => SERVER_START + performance.now() - t0;
/** Общее место трека сейчас, с. */
const expected = (clock: MusicClock) => expectedPosition(clock, now());
const run = (ms: number) => vi.advanceTimersByTime(ms);
const settle = (ms = 0) => vi.advanceTimersByTimeAsync(ms);

function rig(over: Partial<MusicPlayerDeps> = {}, name = 'a') {
  const audios: FakeAudio[] = [];
  const events: string[] = [];
  const ctx = fakeContext();
  const knobs = { synced: true };
  const player = new MusicPlayer({
    context: ctx as unknown as AudioContext,
    serverNow: () => (knobs.synced ? now() : null),
    onMode: (mode, reason) => events.push(reason ? `onMode:${mode}:${reason}` : `onMode:${mode}`),
    createAudio: () => {
      const audio = new FakeAudio(`${name}${audios.length}`, events);
      audios.push(audio);
      return audio as unknown as HTMLAudioElement;
    },
    ...over,
  });
  /** Трек `CLOCK` поставлен до `anchor` и запущен: часы службы — ровно `anchor`, расхождение — ноль. */
  const start = (clock: MusicClock = CLOCK) => {
    const made = audios.length;
    player.apply(clock);
    run(clock.anchor - now());
    return audios[made]!;
  };
  return { player, audios, events, ctx, knobs, start, state: () => player.state.get() };
}

beforeEach(() => {
  vi.useFakeTimers();
  t0 = performance.now();
  FakeAudio.flac = 'probably';
  FakeAudio.startReady = 4;
  everyAudio.length = 0;
});
afterEach(() => {
  vi.useRealTimers();
  // Освобождённый элемент (адрес снят) плеер больше не слушает — в каком бы тесте это ни случилось.
  for (const audio of everyAudio) if (audio.src === '') expect(audio.listeners).toBe(0);
});

describe('старт по общим часам', () => {
  it('до anchor стоит, стартует по таймеру', () => {
    const { player, audios, events, ctx, state } = rig();
    player.apply(CLOCK);
    const el = audios[0]!;
    expect(audios).toHaveLength(1);
    expect(el.preload).toBe('auto');
    expect(el.src.endsWith('/a?grant=1.x')).toBe(true);
    expect([el.preservesPitch, el.webkitPreservesPitch, el.mozPreservesPitch]).toEqual([false, false, false]);
    expect(ctx.createMediaElementSource).toHaveBeenCalledTimes(1);
    expect(ctx.sources[0]!.connect).toHaveBeenCalledWith(ctx.gain);
    expect(ctx.gain.connect).toHaveBeenCalledWith(ctx.destination);
    expect(el.count.play).toBe(0);
    expect(events).toEqual([]);
    expect(state().mode).toBe('live');
    // Звук идёт до динамика 20 мс: `play()` — за 20 мс до общего момента, не раньше.
    run(979);
    expect(el.count.play).toBe(0);
    // До anchor такты цикла элемент не трогают: ни скорости, ни перемотки.
    expect(el.seeks).toEqual([]);
    expect(el.playbackRate).toBe(1);
    run(1);
    expect(el.count.play).toBe(1);
    expect(events).toEqual(['onMode:local', 'a0.play']);
    expect(state()).toMatchObject({ mode: 'local', fallback: null, buffering: false, needsGesture: false });
    run(20);
    expect(el.count.play).toBe(1);
    expect(el.currentTime - LATENCY).toBeCloseTo(expected(CLOCK), 9);
  });

  it('трек не с начала: до anchor элемент стоит на position', () => {
    const { player, audios } = rig();
    player.apply({ ...CLOCK, position: 30 });
    const el = audios[0]!;
    expect(el.currentTime).toBe(30);
    expect(el.paused).toBe(true);
    run(980);
    expect(el.count.play).toBe(1);
    expect(el.seeks).toEqual([30]);
  });

  it('никто не начинает раньше общего момента: узнавший позже стартует в тот же миг', () => {
    const early = rig({}, 'early');
    const late = rig({}, 'late');
    early.player.apply(CLOCK);
    run(700);
    late.player.apply(CLOCK);
    run(279);
    expect([early.audios[0]!.count.play, late.audios[0]!.count.play]).toEqual([0, 0]);
    run(1);
    expect([early.audios[0]!.count.play, late.audios[0]!.count.play]).toEqual([1, 1]);
    run(5000);
    expect(early.audios[0]!.currentTime).toBeCloseTo(late.audios[0]!.currentTime, 9);
  });

  it('пришёл посреди трека — сразу на общее место с поправкой на вывод и перемотку', () => {
    const { player, audios, events } = rig();
    const clock = { ...CLOCK, position: 10, anchor: 4000 };
    player.apply(clock);
    const el = audios[0]!;
    expect(events).toEqual(['onMode:local', 'a0.play']);
    expect(el.seeks).toHaveLength(1);
    expect(el.seeks[0]).toBeCloseTo(15 + LATENCY + SEEK_COST, 9);
  });

  it('таймер опоздал больше чем на 40 мс — старт с перемоткой, а не с отставанием', () => {
    const { player, audios } = rig();
    player.apply(CLOCK);
    const el = audios[0]!;
    run(979);
    // Вкладку придержали: к срабатыванию таймера общее место ушло на 0,3 с.
    t0 -= 300;
    run(1);
    expect(el.count.play).toBe(1);
    expect(el.seeks).toHaveLength(1);
    expect(el.seeks[0]).toBeCloseTo(0.3 + SEEK_COST, 6);
  });

  it('тот же трек с новым адресом не перезагружается', () => {
    const { player, audios, start } = rig();
    const el = start();
    const src = el.src;
    player.apply({ ...CLOCK, url: '/a?grant=2.y' });
    run(1000);
    expect(el.src).toBe(src);
    expect(el.count.load).toBe(0);
    expect(el.count.pause).toBe(0);
    expect(el.count.play).toBe(1);
    expect(audios).toHaveLength(1);
  });

  it('те же часы повторно — ничего не происходит', () => {
    const { player, audios, events, start } = rig();
    const el = start();
    for (let i = 0; i < 5; i++) {
      player.apply({ ...CLOCK });
      run(400);
    }
    expect(audios).toHaveLength(1);
    expect(el.count).toMatchObject({ play: 1, pause: 0, load: 0 });
    expect(el.seeks).toEqual([]);
    expect(events).toEqual(['onMode:local', 'a0.play']);
  });

  it('те же часы повторно и retry без отказа элемент не дёргают — даже когда он подгружается', () => {
    const { player, start } = rig();
    const el = start();
    el.starve();
    run(1000);
    player.apply({ ...CLOCK });
    player.apply({ ...CLOCK, url: '/a?grant=2.y' });
    player.retry();
    player.setFeedAlive(true);
    expect(el.seeks).toEqual([]);
    expect(el.count).toMatchObject({ play: 1, pause: 0 });
  });

  it('обработчик onMode выключил музыку — старт не продолжается', () => {
    const audios: FakeAudio[] = [];
    const player: MusicPlayer = new MusicPlayer({
      context: fakeContext() as unknown as AudioContext,
      serverNow: now,
      onMode: (mode) => {
        if (mode === 'local') player.apply(null);
      },
      createAudio: () => {
        audios.push(new FakeAudio('a', []));
        return audios.at(-1) as unknown as HTMLAudioElement;
      },
    });
    player.apply(CLOCK);
    run(3000);
    expect(audios[0]!.count.play).toBe(0);
    expect(audios[0]!.src).toBe('');
    expect(player.state.get().mode).toBe('idle');
    expect(vi.getTimerCount()).toBe(0);
  });

  it('трек по часам уже кончился — элемент не играет и дорожку бота не глушит', () => {
    const { player, audios, events } = rig();
    player.apply({ ...CLOCK, position: 0, anchor: SERVER_START - 300_000 });
    run(2000);
    expect(audios[0]!.count.play).toBe(0);
    expect(events).toEqual([]);
  });
});

describe('цикл синхронизации', () => {
  it('малое расхождение правится скоростью', () => {
    const { start, state } = rig();
    const el = start();
    el.at(expected(CLOCK) + LATENCY + 0.03);
    run(SYNC_TICK_MS);
    expect(el.playbackRate).toBeCloseTo(0.985, 6);
    expect(state().driftMs).toBeCloseTo(30, 0);
    expect(el.seeks).toEqual([]);
    el.at(expected(CLOCK) + LATENCY - 0.03);
    el.playbackRate = 1;
    run(SYNC_TICK_MS);
    expect(el.playbackRate).toBeCloseTo(1.015, 6);
    el.at(expected(CLOCK) + LATENCY);
    el.playbackRate = 1;
    run(SYNC_TICK_MS);
    expect(el.playbackRate).toBe(1);
    expect(state().driftMs).toBeCloseTo(0, 0);
  });

  it('подстройка скоростью сходится к общему месту сама', () => {
    const { start } = rig();
    const el = start();
    el.at(expected(CLOCK) + LATENCY + 0.2);
    run(30_000);
    expect(Math.abs(el.currentTime - LATENCY - expected(CLOCK))).toBeLessThan(0.009);
    expect(el.seeks).toEqual([]);
    expect(Math.abs(el.playbackRate - 1)).toBeLessThan(0.005);
  });

  it('большое — перемоткой; до seeked следующий такт ничего не меняет', () => {
    const { start } = rig();
    const el = start();
    el.seekMs = null;
    el.at(expected(CLOCK) + 0.4);
    el.playbackRate = 0.99;
    run(SYNC_TICK_MS);
    expect(el.seeks).toHaveLength(1);
    expect(el.seeks[0]).toBeCloseTo(expected(CLOCK) + LATENCY + SEEK_COST, 9);
    expect(el.playbackRate).toBe(1);
    expect(el.count.play).toBe(1);
    // Место элемента устарело (перемотка идёт) — по нему решений нет.
    run(SYNC_TICK_MS * 3);
    expect(el.seeks).toHaveLength(1);
    expect(el.playbackRate).toBe(1);
    el.seeked();
    run(SYNC_TICK_MS);
    // Перемотка заняла 0,75 с вместо 0,05 — элемент отстал, и следующая учитывает, сколько она длится.
    expect(el.seeks).toHaveLength(2);
    const cost = SEEK_COST + (0.75 - SEEK_COST) * 0.3;
    expect(el.seeks[1]).toBeCloseTo(expected(CLOCK) + LATENCY + cost, 6);
  });

  it('время перемотки — скользящее среднее, зажатое в секунду', () => {
    const { start } = rig();
    const el = start();
    el.seekMs = 5000;
    el.at(expected(CLOCK) + 0.4);
    run(SYNC_TICK_MS);
    // Пять секунд перемотки в среднее идут как одна: дальше секунды вперёд плеер не целится.
    run(5000);
    expect(el.seeks).toHaveLength(2);
    expect(el.seeks[1]).toBeCloseTo(expected(CLOCK) + LATENCY + SEEK_COST + (1 - SEEK_COST) * 0.3, 6);
  });

  it('элемент встал сам (система, гарнитура) — такт перематывает и запускает', () => {
    const { start } = rig();
    const el = start();
    run(2000);
    el.pause();
    run(SYNC_TICK_MS);
    expect(el.count.play).toBe(2);
    expect(el.seeks).toHaveLength(1);
    expect(el.seeks[0]).toBeCloseTo(expected(CLOCK) + LATENCY + SEEK_COST, 9);
  });

  it('трек доиграл, а следующих часов ещё нет — плеер ждёт у конца: ни перемоток, ни отката', () => {
    const { events, start, state } = rig();
    const el = start({ ...CLOCK, position: 195 });
    run(4980);
    el.finish();
    run(STALL_FALLBACK_MS * 3);
    expect(el.seeks).toEqual([195]);
    expect(el.count).toMatchObject({ play: 1, pause: 0, load: 0 });
    expect(state()).toMatchObject({ mode: 'local', fallback: null });
    expect(events.filter((line) => line.startsWith('onMode'))).toEqual(['onMode:local']);
  });

  it('после перемотки сглаженное расхождение считается заново', () => {
    const { start, state } = rig();
    const el = start();
    el.at(expected(CLOCK) + LATENCY + 0.03);
    run(SYNC_TICK_MS);
    expect(state().driftAvgMs).toBeCloseTo(6, 0);
    el.at(expected(CLOCK) + 0.4);
    run(SYNC_TICK_MS);
    expect(el.seeks).toHaveLength(1);
    // Подставная перемотка мгновенна — элемент впереди ровно на заложенное время перемотки.
    run(SYNC_TICK_MS);
    expect(state().driftMs).toBeCloseTo(SEEK_COST * 1000, 0);
    expect(state().driftAvgMs).toBeCloseTo(SEEK_COST * 1000, 0);
  });

  it('состояние: последнее и сглаженное расхождение, запас загрузки', () => {
    const { start, state } = rig();
    const el = start();
    el.ahead = 12.5;
    el.at(expected(CLOCK) + LATENCY + 0.03);
    run(SYNC_TICK_MS);
    expect(state().driftMs).toBeCloseTo(30, 0);
    // Сглаженное: такт старта дал ноль, этот — 30 мс, пятая часть идёт в среднее.
    expect(state().driftAvgMs).toBeCloseTo(6, 0);
    expect(state().aheadS).toBeCloseTo(12.5, 1);
    el.playbackRate = 1;
    el.at(expected(CLOCK) + LATENCY + 0.01);
    el.ahead = 0;
    run(SYNC_TICK_MS);
    expect(state().driftMs).toBeCloseTo(10, 0);
    expect(state().driftAvgMs).toBeCloseTo(6.8, 1);
    expect(state().aheadS).toBe(0);
  });

  it('такт меняет состояние одним обновлением', () => {
    const { player, start } = rig();
    const el = start();
    let updates = 0;
    player.state.subscribe(() => updates++);
    for (const [drift, ahead] of [
      [0.03, 20],
      [0.01, 30],
    ] as const) {
      el.playbackRate = 1;
      el.at(expected(CLOCK) + LATENCY + drift);
      el.ahead = ahead;
      updates = 0;
      run(SYNC_TICK_MS);
      expect(player.state.get().aheadS).toBe(ahead);
      expect(updates).toBe(1);
    }
  });

  it('задержка вывода: сумма outputLatency и baseLatency, а чего браузер не сообщил — ноль', () => {
    const { ctx, start } = rig();
    const el = start();
    Object.assign(ctx, { outputLatency: 0.15, baseLatency: 0.01 });
    el.at(expected(CLOCK) + 0.16);
    run(SYNC_TICK_MS);
    expect(el.playbackRate).toBe(1);
    Object.assign(ctx, { outputLatency: undefined, baseLatency: Number.NaN });
    el.at(expected(CLOCK));
    run(SYNC_TICK_MS);
    expect(el.playbackRate).toBe(1);
    expect(el.seeks).toEqual([]);
  });

  it('два плеера с одним clock приходят к одному месту', () => {
    const first = rig({}, 'first');
    const second = rig({}, 'second');
    const one = first.start();
    second.player.apply(CLOCK);
    const two = second.audios[0]!;
    run(3200);
    // Первый ушёл вперёд на 120 мс; второй отстал на три секунды, и перемотка у него идёт 0,3 с.
    one.at(one.currentTime + 0.12);
    two.seekMs = 300;
    two.at(two.currentTime - 3);
    run(40_000);
    expect(one.seeks).toEqual([]);
    expect(two.seeks.length).toBeGreaterThanOrEqual(1);
    const place = expected(CLOCK) + LATENCY;
    expect(Math.abs(one.currentTime - place)).toBeLessThan(0.009);
    expect(Math.abs(two.currentTime - place)).toBeLessThan(0.009);
    expect(Math.abs(one.currentTime - two.currentTime)).toBeLessThan(0.016);
  });
});

describe('пауза и перемотка по расписанию', () => {
  it('пауза по расписанию', () => {
    const { player, start } = rig();
    const el = start();
    run(3000);
    player.apply({ ...CLOCK, paused: true, position: 42, anchor: now() + 200 });
    expect(el.count.pause).toBe(0);
    // Звук в пути до динамика 20 мс: элемент встаёт за 20 мс до общего момента.
    run(179);
    expect(el.count.pause).toBe(0);
    run(1);
    expect(el.count.pause).toBe(1);
    expect(el.currentTime).toBe(42);
    expect(el.seeks).toEqual([42]);
    // На паузе цикл места не трогает.
    run(5000);
    expect(el.count).toMatchObject({ play: 1, pause: 1 });
    expect(el.seeks).toEqual([42]);
    expect(el.playbackRate).toBe(1);
  });

  it('пауза с anchor в прошлом — сразу', () => {
    const { player, start, state } = rig();
    const el = start();
    run(3000);
    el.at(expected(CLOCK) + LATENCY + 0.03);
    run(SYNC_TICK_MS);
    expect(el.playbackRate).not.toBe(1);
    player.apply({ ...CLOCK, paused: true, position: 42, anchor: now() - 50 });
    expect(el.count.pause).toBe(1);
    expect(el.currentTime).toBe(42);
    // Подстройка с паузой кончается: после неё трек стартует с обычной скоростью.
    expect(el.playbackRate).toBe(1);
    expect(state().mode).toBe('local');
  });

  it('до паузы подстройка не идёт: расписание уже другое', () => {
    const { player, start } = rig();
    const el = start();
    run(3000);
    player.apply({ ...CLOCK, paused: true, position: 42, anchor: now() + 800 });
    el.at(el.currentTime + 0.1);
    run(700);
    expect(el.playbackRate).toBe(1);
    expect(el.seeks).toEqual([]);
  });

  it('продолжение после паузы — тот же элемент, старт по новому anchor', () => {
    const { player, audios, events, start } = rig();
    const el = start();
    run(3000);
    player.apply({ ...CLOCK, paused: true, position: 3, anchor: now() - 1 });
    run(60_000);
    player.apply({ ...CLOCK, position: 3, anchor: now() + 1500 });
    run(1479);
    expect(el.count.play).toBe(1);
    run(1);
    expect(el.count.play).toBe(2);
    expect(audios).toHaveLength(1);
    expect(el.count.load).toBe(0);
    expect(events.filter((line) => line.startsWith('onMode'))).toEqual(['onMode:local']);
  });

  it('трек пришёл уже на паузе — элемент стоит на месте паузы, бот не заглушён', () => {
    const { player, audios, events } = rig();
    player.apply({ ...CLOCK, paused: true, position: 17, anchor: SERVER_START - 5000 });
    run(3000);
    const el = audios[0]!;
    expect(el.currentTime).toBe(17);
    expect(el.count.play).toBe(0);
    expect(events).toEqual([]);
  });

  it('перемотка командой: элемент встаёт на новое место и стартует в общий момент', () => {
    const { player, start } = rig();
    const el = start();
    run(3000);
    player.apply({ ...CLOCK, position: 120, anchor: now() + 1500 });
    expect(el.count.pause).toBe(1);
    expect(el.currentTime).toBe(120);
    run(1479);
    expect(el.count.play).toBe(1);
    run(1);
    expect(el.count.play).toBe(2);
    run(3000);
    expect(el.currentTime - LATENCY).toBeCloseTo(expected({ ...CLOCK, position: 120, anchor: 14_500 }), 6);
  });

  it('новые часы с той же фазой (издатель перезапущен) — звук не прерывается', () => {
    const { player, start } = rig();
    const el = start();
    run(5000);
    const rebased = { ...CLOCK, position: expected(CLOCK) + 1.5, anchor: now() + 1500 };
    player.apply(rebased);
    run(4000);
    expect(el.count).toMatchObject({ play: 1, pause: 0 });
    expect(el.seeks).toEqual([]);
    expect(el.playbackRate).toBe(1);
    expect(el.currentTime - LATENCY).toBeCloseTo(expected(rebased), 6);
  });
});

describe('освобождение', () => {
  it('нет часов — тишина и освобождение', () => {
    const { player, events, ctx, start, state } = rig();
    const el = start();
    run(3000);
    player.apply(null);
    expect(el.count.pause).toBe(1);
    expect(el.src).toBe('');
    expect(el.count.load).toBe(1);
    expect(ctx.sources[0]!.disconnect).toHaveBeenCalledTimes(1);
    expect(events.slice(-4)).toEqual(['a0.pause', 'a0.unsrc', 'a0.load', 'onMode:live']);
    expect(state()).toMatchObject({ mode: 'idle', fallback: null, buffering: false, driftMs: null });
    expect(vi.getTimerCount()).toBe(0);
    // Слушатели сняты: события освобождённого элемента плеер не слышит.
    expect(el.listeners).toBe(0);
    el.starve();
    el.fail(4);
    expect(state().stalls).toBe(0);
    expect(events.at(-1)).toBe('onMode:live');
  });

  it('музыку выключили (enabled: false) — остановка сразу, даже у самого конца трека', () => {
    const { player, start, state } = rig();
    const el = start();
    el.at(el.duration - 1);
    player.apply(CLOCK, false);
    expect(el.count.pause).toBe(1);
    expect(el.src).toBe('');
    expect(state().mode).toBe('idle');
    expect(vi.getTimerCount()).toBe(0);
  });

  it('dispose не оставляет таймеров', () => {
    const { player, audios, events, ctx, start } = rig();
    const next = { trackId: 'b', url: '/b?grant=1.x' };
    const el = start({ ...CLOCK, position: 180, next });
    run(SYNC_TICK_MS);
    expect(audios).toHaveLength(2);
    // Все таймеры разом: хвост старого трека, старт нового, цикл, срок молчания ленты.
    el.at(el.duration - 2);
    player.apply({
      trackId: 'b',
      position: 0,
      anchor: now() + 1500,
      paused: false,
      url: next.url,
      next: null,
    });
    player.setFeedAlive(false);
    expect(vi.getTimerCount()).toBeGreaterThanOrEqual(4);
    player.dispose();
    expect(vi.getTimerCount()).toBe(0);
    expect(audios.map((audio) => audio.src)).toEqual(['', '']);
    expect(audios.map((audio) => audio.count.load)).toEqual([1, 1]);
    expect(ctx.sources.map((node) => node.disconnect.mock.calls.length)).toEqual([1, 1]);
    expect(ctx.gain.disconnect).toHaveBeenCalledTimes(1);
    expect(events.at(-1)).toBe('onMode:live');
    expect(player.state.get().mode).toBe('idle');
    const made = audios.length;
    player.apply(CLOCK);
    player.setFeedAlive(false);
    player.retry();
    player.setGain(0.5);
    run(60_000);
    expect(audios).toHaveLength(made);
    expect(vi.getTimerCount()).toBe(0);
    expect(events.at(-1)).toBe('onMode:live');
  });

  it('dispose до первого трека — без единого вызова наружу', () => {
    const { player, events } = rig();
    player.dispose();
    expect(events).toEqual([]);
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe('подгрузка', () => {
  it('подгрузка считается и откатывает через 10 с', () => {
    const { player, audios, events, start, state } = rig();
    const el = start();
    el.starve();
    expect(state()).toMatchObject({ mode: 'local', buffering: true, stalls: 1 });
    // Один эпизод — одна остановка, сколько бы событий ни пришло.
    el.fire('waiting');
    el.fire('stalled');
    expect(state().stalls).toBe(1);
    run(STALL_FALLBACK_MS - SYNC_TICK_MS);
    expect(state().mode).toBe('local');
    expect(el.seeks).toEqual([]);
    run(SYNC_TICK_MS);
    // Порядок жёсткий: сначала элемент остановлен и освобождён, потом возвращается дорожка бота.
    expect(events.slice(-4)).toEqual(['a0.pause', 'a0.unsrc', 'a0.load', 'onMode:live:stalled']);
    expect(state()).toMatchObject({ mode: 'live', fallback: 'stalled', buffering: false, stalls: 1 });
    expect(vi.getTimerCount()).toBe(0);
    // До конца этого трека — живая дорожка.
    player.apply({ ...CLOCK, position: 50, anchor: now() + 1500 });
    run(3000);
    expect(audios).toHaveLength(1);
    // Новый трек — новая попытка.
    const second = start({ ...CLOCK, trackId: 'b', url: '/b?grant=1.x', anchor: now() + 1500 });
    expect(audios).toHaveLength(2);
    expect(state()).toMatchObject({ mode: 'local', fallback: null });
    second.starve();
    run(STALL_FALLBACK_MS);
    expect(events.at(-1)).toBe('onMode:live:stalled');
    expect(MAX_STALL_FALLBACKS).toBe(2);
    // После второго отката — живая дорожка до конца встречи.
    player.apply({ ...CLOCK, trackId: 'c', url: '/c?grant=1.x', anchor: now() + 1500 });
    run(3000);
    expect(audios).toHaveLength(2);
    expect(state()).toMatchObject({ mode: 'live', fallback: 'stalled' });
  });

  it('данные вернулись — перемотка на общее место, пометка снята', () => {
    const { start, state } = rig();
    const el = start();
    run(2000);
    el.starve();
    run(3000 + 100);
    expect(el.seeks).toEqual([]);
    // Звук пошёл с того места, где встал, — на общее место сразу по `playing`, а не на ближайшем такте.
    el.feed();
    expect(state()).toMatchObject({ mode: 'local', buffering: false, stalls: 1 });
    expect(el.seeks).toHaveLength(1);
    expect(el.seeks[0]).toBeCloseTo(expected(CLOCK) + LATENCY + SEEK_COST, 9);
    run(SYNC_TICK_MS);
    expect(el.seeks).toHaveLength(1);
    // Звук пошёл — отсчёт десяти секунд начинается заново.
    run(SYNC_TICK_MS);
    el.starve();
    run(STALL_FALLBACK_MS - SYNC_TICK_MS);
    expect(state()).toMatchObject({ mode: 'local', stalls: 2 });
  });

  it('остановка сразу после завершённой перемотки — новая остановка', () => {
    const { start, state } = rig();
    const el = start();
    el.at(expected(CLOCK) + 0.4);
    run(SYNC_TICK_MS);
    expect(el.seeks).toHaveLength(1);
    expect(el.seeking).toBe(false);
    el.starve();
    expect(state()).toMatchObject({ buffering: true, stalls: 1 });
  });

  it('`stalled` при полном запасе — не остановка: браузер шлёт его и тогда, когда звук идёт', () => {
    const { start, state } = rig();
    const el = start();
    el.fire('stalled');
    expect(state()).toMatchObject({ buffering: false, stalls: 0 });
    el.readyState = 2;
    el.fire('stalled');
    expect(state()).toMatchObject({ buffering: true, stalls: 1 });
  });

  it('ожидание после собственной перемотки — та же остановка, второй раз не считается', () => {
    const { start, state } = rig();
    const el = start();
    el.starve();
    run(1000);
    el.seekMs = null;
    el.feed();
    run(SYNC_TICK_MS);
    expect(el.seeking).toBe(true);
    el.starve();
    expect(state()).toMatchObject({ buffering: true, stalls: 1 });
  });

  it('до anchor и на паузе ожидание данных — не остановка', () => {
    const { player, audios, state } = rig();
    player.apply(CLOCK);
    audios[0]!.fire('waiting');
    expect(state().stalls).toBe(0);
    run(1000);
    player.apply({ ...CLOCK, paused: true, position: 1, anchor: now() - 1 });
    audios[0]!.fire('waiting');
    run(STALL_FALLBACK_MS * 2);
    expect(state()).toMatchObject({ mode: 'local', buffering: false, stalls: 0 });
  });

  it('перемотки по кругу без звука десять секунд — тоже откат', () => {
    const { events, start } = rig();
    const el = start();
    el.seekMs = null;
    el.at(expected(CLOCK) + 0.4);
    run(SYNC_TICK_MS);
    expect(el.seeking).toBe(true);
    run(STALL_FALLBACK_MS);
    expect(events.at(-1)).toBe('onMode:live:stalled');
  });

  it('к старту начало не загружено — бот звучит, пока элемент не готов; готов — захват и старт', () => {
    const { player, audios, events, state } = rig();
    player.apply(CLOCK);
    const el = audios[0]!;
    el.readyState = 1;
    run(2000);
    expect(el.count.play).toBe(0);
    expect(events).toEqual([]);
    expect(state().mode).toBe('live');
    el.feed();
    expect(events).toEqual(['onMode:local', 'a0.play']);
    expect(el.seeks.at(-1)).toBeCloseTo(expected(CLOCK) + LATENCY + SEEK_COST, 9);
    expect(state().stalls).toBe(0);
  });

  it('ждал данных почти десять секунд и дождался — отсчёт сторожа начинается заново', () => {
    const { player, audios, events, state } = rig();
    player.apply(CLOCK);
    const el = audios[0]!;
    el.readyState = 1;
    run(980 + STALL_FALLBACK_MS - 300);
    expect(events).toEqual([]);
    // Данные пришли, захват и перемотка на общее место — она идёт полсекунды.
    el.seekMs = 500;
    el.feed();
    expect(events.slice(-2)).toEqual(['onMode:local', 'a0.play']);
    run(SYNC_TICK_MS * 2);
    expect(state()).toMatchObject({ mode: 'local', fallback: null });
  });

  it('опоздавший у конца очереди: трек по часам кончился, пока элемент грузился, — не откат', () => {
    FakeAudio.startReady = 1;
    const { player, audios, events, state } = rig();
    player.apply({ ...CLOCK, position: 195, anchor: now() - 1000 });
    expect(audios[0]!.count.play).toBe(0);
    run(STALL_FALLBACK_MS * 3);
    expect(events).toEqual([]);
    expect(state()).toMatchObject({ mode: 'live', fallback: null });
    expect(audios[0]!.src).not.toBe('');
  });

  it('остановки трижды за минуту — откат, даже если каждая коротка', () => {
    expect([STALL_BURST, STALL_BURST_MS]).toEqual([3, 60_000]);
    const { events, start, state } = rig();
    const el = start();
    // Звук пошёл: браузер сообщает `playing` (подставной элемент сам его не шлёт).
    el.fire('playing');
    for (let i = 0; i < STALL_BURST - 1; i++) {
      el.starve();
      run(1000);
      el.feed();
      run(20_000);
    }
    expect(state()).toMatchObject({ mode: 'local', stalls: 2 });
    el.starve();
    expect(events.slice(-4)).toEqual(['a0.pause', 'a0.unsrc', 'a0.load', 'onMode:live:stalled']);
    expect(state()).toMatchObject({ mode: 'live', fallback: 'stalled', stalls: 3 });
  });

  it('после отката по частым остановкам следующий трек считает их заново', () => {
    const { start, state } = rig();
    const el = start();
    el.fire('playing');
    for (let i = 0; i < STALL_BURST; i++) {
      el.starve();
      run(1000);
      el.feed();
      run(10_000);
    }
    expect(state().fallback).toBe('stalled');
    const next = start({ ...CLOCK, trackId: 'b', url: '/b?grant=1.x', anchor: now() + 1500 });
    next.starve();
    expect(state()).toMatchObject({ mode: 'local', buffering: true, fallback: null });
  });

  it('остановки реже трёх в минуту — не откат', () => {
    const { start, state } = rig();
    const el = start();
    for (let i = 0; i < 5; i++) {
      el.starve();
      run(1000);
      el.feed();
      run(30_000);
    }
    expect(state()).toMatchObject({ mode: 'local', fallback: null, stalls: 5 });
  });

  it('быстрые переключения трека: подгрузка начала нового элемента — не частые остановки', () => {
    const { player, audios, start, state } = rig();
    start().fire('playing');
    run(5000);
    // Прошлый трек играл с устройства — новый к общему моменту не ждёт данных, а их нет: предзагрузки не было.
    FakeAudio.startReady = 1;
    for (const id of ['b', 'c', 'd']) {
      player.apply({ ...CLOCK, trackId: id, url: `/${id}?grant=1.x`, anchor: now() + 1500 });
      run(1500);
      const el = audios.at(-1)!;
      expect(el.count.play).toBe(1);
      el.fire('waiting');
      run(3000);
    }
    expect(state()).toMatchObject({ mode: 'local', fallback: null, stalls: 3 });
  });

  it('подгрузка начала трека не в счёт частых остановок: после неё две остановки за минуту — не откат', () => {
    const { player, audios, start, state } = rig();
    start().fire('playing');
    run(5000);
    FakeAudio.startReady = 1;
    player.apply({ ...CLOCK, trackId: 'b', url: '/b?grant=1.x', anchor: now() + 1500 });
    run(1500);
    const el = audios[1]!;
    el.fire('waiting');
    run(1000);
    el.feed();
    for (let i = 0; i < STALL_BURST - 1; i++) {
      run(5000);
      el.starve();
      run(1000);
      el.feed();
    }
    expect(state()).toMatchObject({ mode: 'local', fallback: null, stalls: 3 });
  });

  it('частые остановки считаются по треку: остановки прежнего новому не в счёт', () => {
    const { start, state } = rig();
    const el = start();
    el.fire('playing');
    for (let i = 0; i < STALL_BURST - 1; i++) {
      el.starve();
      run(1000);
      el.feed();
      run(5000);
    }
    const next = start({ ...CLOCK, trackId: 'b', url: '/b?grant=1.x', anchor: now() + 1500 });
    next.fire('playing');
    run(5000);
    next.starve();
    expect(state()).toMatchObject({ mode: 'local', fallback: null, buffering: true });
  });

  it('к старту элемент так и не готов десять секунд — откат', () => {
    const { player, audios, events, state } = rig();
    player.apply(CLOCK);
    audios[0]!.readyState = 0;
    run(1000 + STALL_FALLBACK_MS);
    expect(events).toEqual(['a0.pause', 'a0.unsrc', 'a0.load', 'onMode:live:stalled']);
    expect(state()).toMatchObject({ mode: 'live', fallback: 'stalled' });
    expect(audios[0]!.count.play).toBe(0);
  });
});

describe('ошибки элемента', () => {
  it('формат не играет: браузер без FLAC', () => {
    FakeAudio.flac = '';
    const { player, audios, events, ctx, state } = rig();
    player.apply(CLOCK);
    run(3000);
    expect(events).toEqual(['onMode:live:unsupported']);
    expect(state()).toMatchObject({ mode: 'live', fallback: 'unsupported' });
    // Элемент только спросили о формате: ни адреса, ни узла, ни запуска.
    expect(audios).toHaveLength(1);
    expect(audios[0]!.count).toMatchObject({ canPlayType: 1, play: 0, load: 0 });
    expect(audios[0]!.src).toBe('');
    expect(ctx.createMediaElementSource).not.toHaveBeenCalled();
    // До конца встречи: следующий трек не спрашивает заново.
    player.apply({ ...CLOCK, trackId: 'b', anchor: now() + 1500 });
    run(3000);
    expect(audios).toHaveLength(1);
    expect(audios[0]!.count.canPlayType).toBe(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('нет AudioContext — живая дорожка, элемент не создан', () => {
    const { player, audios, events } = rig({ context: null });
    player.apply(CLOCK);
    expect(events).toEqual(['onMode:live:unsupported']);
    expect(audios).toHaveLength(0);
  });

  it('контекст не принял элемент — живая дорожка', () => {
    const { player, audios, events, ctx } = rig();
    ctx.createMediaElementSource.mockImplementation(() => {
      throw new DOMException('closed', 'InvalidStateError');
    });
    player.apply(CLOCK);
    expect(events.filter((line) => line.startsWith('onMode'))).toEqual(['onMode:live:unsupported']);
    // Адрес уже был присвоен — загрузка прервана, а не только снят адрес.
    expect(audios[0]!.src).toBe('');
    expect(audios[0]!.count.load).toBe(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('ошибка элемента — повтор через секунду со свежим адресом из последних часов', () => {
    expect(RETRY_DELAY_MS).toBe(1000);
    const { player, audios, events, start, state } = rig();
    const el = start();
    run(2000);
    player.apply({ ...CLOCK, url: '/a?grant=2.y' });
    el.fail(4);
    // Сразу — тишина на месте, без новой загрузки: служба могла перезапускаться, пропуск — истечь.
    expect(el.count).toMatchObject({ load: 0, play: 1, pause: 1 });
    run(RETRY_DELAY_MS / 2);
    player.apply({ ...CLOCK, url: '/a?grant=3.z' });
    run(RETRY_DELAY_MS / 2 - 1);
    expect(el.count.load).toBe(0);
    run(1);
    // Повтор: тот же элемент, адрес из последних часов, общее место; дорожка бота не возвращается.
    expect(el.src.endsWith('/a?grant=3.z')).toBe(true);
    expect(el.count.load).toBe(1);
    expect(el.count.play).toBe(2);
    expect(el.seeks.at(-1)).toBeCloseTo(expected(CLOCK) + LATENCY + SEEK_COST, 9);
    expect(audios).toHaveLength(1);
    expect(state()).toMatchObject({ mode: 'local', fallback: null });
    expect(events.filter((line) => line.startsWith('onMode'))).toEqual(['onMode:local']);
  });

  it('пока повтор не начался, новое расписание элемент с ошибкой не запускает', () => {
    const { player, start } = rig();
    const el = start();
    run(2000);
    el.fail(4);
    const moved = { ...CLOCK, position: 60, anchor: now() - 10 };
    player.apply(moved);
    expect(el.count).toMatchObject({ load: 0, play: 1 });
    run(RETRY_DELAY_MS);
    // Повтор идёт по последним часам.
    expect(el.count).toMatchObject({ load: 1, play: 2 });
    expect(el.seeks.at(-1)).toBeCloseTo(expected(moved) + LATENCY + SEEK_COST, 9);
  });

  it('повтор не помог — живая дорожка до конца трека, следующий трек снова локально', () => {
    const { player, audios, events, start, state } = rig();
    const el = start();
    el.fail(4);
    run(RETRY_DELAY_MS);
    el.fail(4);
    expect(events.slice(-4)).toEqual(['a0.pause', 'a0.unsrc', 'a0.load', 'onMode:live:format']);
    expect(state()).toMatchObject({ mode: 'live', fallback: 'format' });
    expect(vi.getTimerCount()).toBe(0);
    // Тот же трек — живой дорожкой и дальше.
    player.apply({ ...CLOCK, position: 50, anchor: now() + 1500 });
    run(3000);
    expect(audios).toHaveLength(1);
    expect(state().fallback).toBe('format');
    // Следующий трек — снова локально.
    start({ ...CLOCK, trackId: 'b', url: '/b?grant=1.x', anchor: now() + 1500 });
    expect(audios).toHaveLength(2);
    expect(state()).toMatchObject({ mode: 'local', fallback: null });
  });

  it('два отката из-за ошибки элемента за встречу — живая дорожка до её конца', () => {
    expect(MAX_FORMAT_FALLBACKS).toBe(2);
    const { player, audios, start, state } = rig();
    for (const trackId of ['a', 'b']) {
      const el = start({ ...CLOCK, trackId, url: `/${trackId}?grant=1.x`, anchor: now() + 1500 });
      el.fail(4);
      run(RETRY_DELAY_MS);
      el.fail(4);
      expect(state()).toMatchObject({ mode: 'live', fallback: 'format' });
    }
    player.apply({ ...CLOCK, trackId: 'c', url: '/c?grant=1.x', anchor: now() + 1500 });
    run(3000);
    expect(audios).toHaveLength(2);
    expect(state()).toMatchObject({ mode: 'live', fallback: 'format' });
  });

  it('после минуты здоровой игры ошибка снова получает повтор', () => {
    expect(RETRY_FORGET_MS).toBe(60_000);
    for (const [healthy, retried] of [
      [RETRY_FORGET_MS, true],
      [RETRY_FORGET_MS - 1000, false],
    ] as const) {
      const { player, start, state } = rig();
      const el = start({ ...CLOCK, anchor: now() + 1000 });
      el.fail(4);
      run(RETRY_DELAY_MS);
      expect(el.count.load).toBe(1);
      run(healthy + SYNC_TICK_MS * 2);
      el.fail(4);
      run(RETRY_DELAY_MS);
      // Повтор — элемент загружен заново; откат — освобождён.
      expect(el.count.load).toBe(2);
      expect(el.src === '').toBe(!retried);
      expect(state()).toMatchObject(
        retried ? { mode: 'local', fallback: null } : { mode: 'live', fallback: 'format' },
      );
      player.dispose();
    }
  });

  it('минута здоровой игры — без перерыва: остановка на подгрузку и пауза начинают отсчёт заново', () => {
    const breaks: Record<string, (player: MusicPlayer, el: FakeAudio) => void> = {
      starve: (_player, el) => {
        el.starve();
        run(2000);
        el.feed();
      },
      pause: (player) => {
        player.apply({ ...CLOCK, paused: true, position: 30, anchor: now() - 1 });
        run(10_000);
        player.apply({ ...CLOCK, position: 30, anchor: now() + 1000 });
        run(1000);
      },
    };
    for (const pause of Object.values(breaks)) {
      const { player, start, state } = rig();
      const el = start({ ...CLOCK, anchor: now() + 1000 });
      el.fail(4);
      run(RETRY_DELAY_MS);
      run(40_000);
      pause(player, el);
      run(30_000);
      el.fail(4);
      expect(state()).toMatchObject({ mode: 'live', fallback: 'format' });
      player.dispose();
    }
  });

  it('повторный сигнал той же ошибки до повтора — не второй сбой', () => {
    const { start, state } = rig();
    const el = start();
    el.fail(4);
    el.fail(4);
    run(RETRY_DELAY_MS);
    expect(el.count.load).toBe(1);
    expect(state()).toMatchObject({ mode: 'local', fallback: null });
  });

  it('сеть оборвала загрузку дважды — откат до конца трека, как при остановке на подгрузку', () => {
    const { player, audios, events, start, state } = rig();
    const el = start();
    el.fail(2);
    run(RETRY_DELAY_MS);
    expect(el.count.load).toBe(1);
    el.fail(2);
    expect(events.at(-1)).toBe('onMode:live:stalled');
    start({ ...CLOCK, trackId: 'b', url: '/b?grant=1.x', anchor: now() + 1500 });
    expect(audios).toHaveLength(2);
    expect(state().mode).toBe('local');
    expect(player.report()).toMatchObject({ mode: 'local' });
  });

  it('автозапуск отклонён', async () => {
    const { player, audios, events, state } = rig();
    player.apply(CLOCK);
    audios[0]!.playError = new DOMException('', 'NotAllowedError');
    await settle(1000);
    expect(events).toEqual([
      'onMode:local',
      'a0.play',
      'a0.pause',
      'a0.unsrc',
      'a0.load',
      'onMode:live:blocked',
    ]);
    expect(state()).toMatchObject({ mode: 'live', fallback: 'blocked', needsGesture: true });
    // Без жеста новых попыток нет — и на следующем треке тоже.
    player.apply({ ...CLOCK });
    player.apply({ ...CLOCK, trackId: 'b', url: '/b?grant=1.x', anchor: now() + 1500 });
    await settle(3000);
    expect(audios).toHaveLength(1);
    player.apply(CLOCK);
    player.retry();
    player.apply(CLOCK);
    await settle();
    expect(audios).toHaveLength(2);
    expect(events.slice(-2)).toEqual(['onMode:local', 'a1.play']);
    expect(state()).toMatchObject({ mode: 'local', fallback: null, needsGesture: false });
  });

  /** Отказ автозапуска на первом треке. */
  const refused = async () => {
    const rigged = rig();
    rigged.player.apply(CLOCK);
    rigged.audios[0]!.playError = new DOMException('', 'NotAllowedError');
    await settle(1000);
    expect(rigged.state().fallback).toBe('blocked');
    return rigged;
  };

  it('retry() после отказа зовёт play() сразу, в самом жесте, — не дожидаясь данных', async () => {
    const { player, audios, events, state } = await refused();
    // Safari: новый элемент без данных, а звук разрешён только внутри обработчика жеста.
    FakeAudio.startReady = 0;
    player.retry();
    expect(audios).toHaveLength(2);
    expect(audios[1]!.count.play).toBe(1);
    expect(events.slice(-2)).toEqual(['onMode:local', 'a1.play']);
    expect(state()).toMatchObject({ mode: 'local', fallback: null, needsGesture: false });
  });

  it('retry() до общего момента — play() и сразу pause(): элемент разблокирован, старт по таймеру', async () => {
    const { player, audios, events } = await refused();
    player.apply({ ...CLOCK, trackId: 'b', url: '/b?grant=1.x', anchor: now() + 3000 });
    FakeAudio.startReady = 0;
    player.retry();
    const el = audios[1]!;
    expect(el.count).toMatchObject({ play: 1, pause: 1 });
    expect(el.paused).toBe(true);
    expect(el.currentTime).toBe(0);
    // Дорожка бота звучит: до общего момента ничего не глушим, снята только причина.
    expect(events.slice(-4)).toEqual(['onMode:live:blocked', 'onMode:live', 'a1.play', 'a1.pause']);
    // Вне жеста — обычный старт: к общему моменту данных нет — бот звучит, пока элемент не готов.
    run(2980);
    expect(el.count.play).toBe(1);
    expect(events.at(-1)).toBe('a1.pause');
    el.feed();
    expect(el.count.play).toBe(2);
    expect(events.slice(-2)).toEqual(['onMode:local', 'a1.play']);
  });

  // Граница — HAVE_CURRENT_DATA (2): с данными пара play()/pause() могла бы издать звук до onMode('local').
  it.each([
    [1, true],
    [2, false],
  ] as const)('retry() до общего момента, readyState %i: разблокировка — %s', async (ready, unlocked) => {
    const { player, audios, events } = await refused();
    player.apply({ ...CLOCK, trackId: 'b', url: '/b?grant=1.x', anchor: now() + 3000 });
    FakeAudio.startReady = ready;
    player.retry();
    const el = audios[1]!;
    expect(el.count).toMatchObject(unlocked ? { play: 1, pause: 1 } : { play: 0, pause: 0 });
    if (unlocked) return;
    // С данными play() — только после захвата.
    run(3000);
    el.feed();
    expect(events.slice(-2)).toEqual(['onMode:local', 'a1.play']);
    expect(el.count.play).toBe(1);
  });

  it('retry без отказа автозапуска ничего не делает', () => {
    const { player, audios, events, start } = rig();
    const el = start();
    const before = [...events];
    player.retry();
    run(1000);
    expect(events).toEqual(before);
    expect(audios).toHaveLength(1);
    expect(el.seeks).toEqual([]);
  });

  it('play() отвергнут не из-за жеста — как ошибка элемента: повтор, затем откат', async () => {
    const { player, audios, events } = rig();
    player.apply(CLOCK);
    audios[0]!.playError = new DOMException('', 'NotSupportedError');
    await settle(1000);
    expect(audios[0]!.count.load).toBe(0);
    await settle(RETRY_DELAY_MS);
    expect(audios[0]!.count.load).toBeGreaterThanOrEqual(1);
    expect(events.at(-1)).toBe('onMode:live:format');
  });

  it('ошибка элемента и отказ play() той же попытки — один сбой: один повтор, локальный плеер не запрещён', async () => {
    const { player, audios, events, state } = rig();
    player.apply(CLOCK);
    const el = audios[0]!;
    el.holdPlay = true;
    run(980);
    expect(el.count.play).toBe(1);
    // Сбой загрузки при ожидающем play() по HTML даёт два сигнала: событие error, затем отказ промиса.
    el.fail(4);
    el.plays[0]!.reject(new DOMException('', 'NotSupportedError'));
    await settle(2000);
    expect(el.count.load).toBe(1);
    expect(el.count.play).toBe(2);
    expect(state()).toMatchObject({ mode: 'local', fallback: null });
    expect(events.filter((line) => line.startsWith('onMode'))).toEqual(['onMode:local']);
    // Отказ промиса новой попытки — уже её сбой.
    el.plays[1]!.reject(new DOMException('', 'NotSupportedError'));
    await settle();
    expect(state().fallback).toBe('format');
  });

  it('play() прерван нашей же паузой (AbortError) — не ошибка', async () => {
    const { player, audios, events, state } = rig();
    player.apply(CLOCK);
    audios[0]!.playError = new DOMException('', 'AbortError');
    await settle(1000);
    expect(events).toEqual(['onMode:local', 'a0.play']);
    expect(state().mode).toBe('local');
  });
});

describe('следующий трек', () => {
  const next = { trackId: 'b', url: '/b?grant=1.x' };
  const second: MusicClock = {
    trackId: 'b',
    position: 0,
    anchor: 0,
    paused: false,
    url: next.url,
    next: null,
  };

  it('следующий трек подгружается за 30 с до конца', () => {
    const { player, audios, events, ctx, start } = rig();
    expect(PRELOAD_BEFORE_END_S).toBe(30);
    const el = start({ ...CLOCK, position: 169, next });
    run(SYNC_TICK_MS);
    expect(audios).toHaveLength(1);
    el.at(171);
    run(SYNC_TICK_MS);
    expect(audios).toHaveLength(2);
    const loaded = audios[1]!;
    expect(loaded.src.endsWith('/b?grant=1.x')).toBe(true);
    expect(loaded.preload).toBe('auto');
    expect(loaded.count.play).toBe(0);
    run(5000);
    expect(audios).toHaveLength(2);
    // Смена трека: подгруженный становится текущим без новой загрузки.
    player.apply({ ...second, anchor: now() + 1500 });
    expect(audios).toHaveLength(2);
    expect(el.count.pause).toBe(1);
    expect(el.src).toBe('');
    expect(loaded.count.load).toBe(0);
    run(1480);
    expect(loaded.count.play).toBe(1);
    expect(ctx.createMediaElementSource).toHaveBeenCalledTimes(2);
    // Дорожка бота между треками не возвращалась.
    expect(events.filter((line) => line.startsWith('onMode'))).toEqual(['onMode:local']);
  });

  it('next сменился — прежний подгруженный освобождён, новый подгружается', () => {
    const { player, audios, start } = rig();
    const clock = { ...CLOCK, position: 175, next };
    start(clock);
    run(SYNC_TICK_MS);
    expect(audios).toHaveLength(2);
    player.apply({ ...clock, next: { trackId: 'c', url: '/c?grant=1.x' } });
    expect(audios[1]!.src).toBe('');
    expect(audios[1]!.count.load).toBe(1);
    run(SYNC_TICK_MS);
    expect(audios).toHaveLength(3);
    expect(audios[2]!.src.endsWith('/c?grant=1.x')).toBe(true);
    player.apply({ ...clock, next: null });
    expect(audios[2]!.src).toBe('');
    run(5000);
    expect(audios).toHaveLength(3);
  });

  it('подгруженный не заиграл — его ошибка текущему не мешает и по кругу не повторяется', () => {
    const { audios, events, start, state } = rig();
    start({ ...CLOCK, position: 175, next });
    run(SYNC_TICK_MS);
    audios[1]!.fail(4);
    expect(audios[1]!.src).toBe('');
    run(5000);
    expect(audios).toHaveLength(2);
    expect(state().mode).toBe('local');
    expect(events.filter((line) => line.startsWith('onMode'))).toEqual(['onMode:local']);
  });

  it('контекст не принял подгружаемый элемент — новой попытки на каждом такте нет', () => {
    const { audios, ctx, events, start, state } = rig();
    const el = start({ ...CLOCK, position: 169, next });
    ctx.createMediaElementSource.mockImplementation(() => {
      throw new DOMException('closed', 'InvalidStateError');
    });
    el.at(171);
    run(SYNC_TICK_MS);
    expect(audios).toHaveLength(2);
    expect(audios[1]!.src).toBe('');
    expect(audios[1]!.count.load).toBe(1);
    run(5000);
    expect(audios).toHaveLength(2);
    expect(state().mode).toBe('local');
    expect(events.filter((line) => line.startsWith('onMode'))).toEqual(['onMode:local']);
  });

  it('повтор одного трека: тот же файл вторым элементом не грузится', () => {
    const { audios, start } = rig();
    start({ ...CLOCK, position: 175, next: { trackId: 'a', url: '/a?grant=1.x' } });
    run(5000);
    expect(audios).toHaveLength(1);
  });
});

describe('хвост', () => {
  const second = (): MusicClock => ({
    trackId: 'b',
    position: 0,
    anchor: now() + 1500,
    paused: false,
    url: '/b?grant=1.x',
    next: null,
  });

  it('хвост доигрывает, но не дольше нового anchor: осталось 1,2 с — старый доигрывает сам', () => {
    expect(TAIL_GRACE_S).toBe(2.5);
    const { player, audios, events, start, state } = rig();
    const old = start();
    old.at(old.duration - 1.2);
    player.apply(second());
    run(1200);
    expect(old.count.pause).toBe(0);
    expect(state().mode).toBe('local');
    old.finish();
    expect(old.src).toBe('');
    run(279);
    expect(audios[1]!.count.play).toBe(0);
    run(1);
    expect(audios[1]!.count.play).toBe(1);
    expect(events.filter((line) => line.startsWith('onMode'))).toEqual(['onMode:local']);
  });

  it('хвост доигрывает, но не дольше нового anchor: осталось 2,4 с — замолкает, когда вступает новый', () => {
    const { player, audios, events, start } = rig();
    const old = start();
    old.at(old.duration - 2.4);
    player.apply(second());
    run(1479);
    expect(old.count.pause).toBe(0);
    expect(audios[1]!.count.play).toBe(0);
    run(1);
    expect(old.count.pause).toBe(1);
    expect(old.src).toBe('');
    expect(events.slice(-4)).toEqual(['a0.pause', 'a0.unsrc', 'a0.load', 'a1.play']);
    expect(events.filter((line) => line.startsWith('onMode'))).toEqual(['onMode:local']);
  });

  it('хвост доигрывает, но не дольше нового anchor: осталась минута — это не хвост, пауза сразу', () => {
    const { player, start } = rig();
    const old = start();
    old.at(old.duration - 60);
    player.apply(second());
    expect(old.count.pause).toBe(1);
    expect(old.src).toBe('');
  });

  it('граница хвоста: ровно 2,5 с — доигрывает, чуть больше — нет', () => {
    for (const [left, kept] of [
      [TAIL_GRACE_S, true],
      [TAIL_GRACE_S + 0.01, false],
    ] as const) {
      const { player, start } = rig();
      const old = start({ ...CLOCK, anchor: now() + 1000 });
      old.at(old.duration - left);
      player.apply(second());
      expect(old.count.pause).toBe(kept ? 0 : 1);
      player.dispose();
    }
  });

  it('пауза нового трека обрывает хвост прежнего в общий момент паузы', () => {
    const { player, start } = rig();
    const old = start();
    old.at(old.duration - 2.4);
    const next = second();
    player.apply(next);
    player.apply({ ...next, paused: true, anchor: now() + 200 });
    run(179);
    expect(old.count.pause).toBe(0);
    run(1);
    expect(old.count.pause).toBe(1);
    expect(old.src).toBe('');
  });

  it('пауза позже конца хвоста его не продлевает', () => {
    const { player, start } = rig();
    const old = start();
    old.at(old.duration - 2.4);
    const next = second();
    player.apply(next);
    player.apply({ ...next, paused: true, anchor: now() + 2000 });
    run(1479);
    expect(old.src).not.toBe('');
    run(1);
    expect(old.src).toBe('');
  });

  it('часы пропали, пока доигрывает хвост, — хвост замолкает вместе с удержанием', () => {
    const { player, audios, start, state } = rig();
    const old = start();
    old.at(old.duration - 2.4);
    player.apply(second());
    player.apply(null, true);
    expect(old.src).toBe('');
    expect(audios[1]!.paused).toBe(true);
    expect(state().mode).toBe('local');
  });

  it('событие ended не пришло — хвост всё равно освобождается', () => {
    const { player, start } = rig();
    const old = start();
    old.at(old.duration - 1);
    player.apply({ ...second(), anchor: now() + 60_000 });
    run(1500);
    expect(old.src).toBe('');
  });

  it('следующий трек без файла: хвост доигрывает, и только потом возвращается дорожка бота', () => {
    const { player, events, start, state } = rig();
    const old = start();
    old.at(old.duration - 1.2);
    player.apply({ ...second(), url: null });
    run(1000);
    expect(events.filter((line) => line.startsWith('onMode'))).toEqual(['onMode:local']);
    expect(state().mode).toBe('local');
    old.finish();
    expect(events.slice(-4)).toEqual(['a0.pause', 'a0.unsrc', 'a0.load', 'onMode:live:no-url']);
    expect(state()).toMatchObject({ mode: 'live', fallback: 'no-url' });
    expect(vi.getTimerCount()).toBe(0);
  });

  it('следующий трек без файла, а хвост длиннее, чем до его anchor, — хвост обрывается в общий момент', () => {
    const { player, events, start } = rig();
    const old = start();
    old.at(old.duration - 2.4);
    player.apply({ ...second(), url: null });
    run(1479);
    expect(old.count.pause).toBe(0);
    run(1);
    expect(events.slice(-4)).toEqual(['a0.pause', 'a0.unsrc', 'a0.load', 'onMode:live:no-url']);
  });

  it('о смене трека узнали после его anchor — прежний замолкает раньше, чем вступает новый', () => {
    const { player, events, start } = rig();
    const old = start();
    old.at(old.duration - 2);
    player.apply({ ...second(), anchor: now() - 100 });
    expect(events.slice(-4)).toEqual(['a0.pause', 'a0.unsrc', 'a0.load', 'a1.play']);
    expect(events.filter((line) => line.startsWith('onMode'))).toEqual(['onMode:local']);
  });

  it('часы пропали при включённой музыке у самого конца — трек доигрывает', () => {
    const { player, events, start, state } = rig();
    const el = start();
    el.at(el.duration - 1.2);
    player.apply(null, true);
    run(1100);
    expect(el.count.pause).toBe(0);
    expect(state().mode).toBe('local');
    el.finish();
    expect(el.src).toBe('');
    expect(events.at(-1)).toBe('onMode:live');
    expect(state()).toMatchObject({ mode: 'live', fallback: null });
    expect(vi.getTimerCount()).toBe(0);
  });

  it('часы пропали у конца и вернулись те же — трек доигрывает как обычный, конец его не освобождает', () => {
    const { player, events, start, state } = rig();
    const clock = { ...CLOCK, position: 198 };
    const el = start(clock);
    run(800);
    player.apply(null, true);
    player.apply({ ...clock });
    expect(el.count.pause).toBe(0);
    expect(el.seeks).toEqual([198]);
    el.finish();
    run(3000);
    expect(el.src).not.toBe('');
    expect(state().mode).toBe('local');
    expect(events.filter((line) => line.startsWith('onMode'))).toEqual(['onMode:local']);
  });

  it('часы пропали — подгруженный следующий трек освобождается сразу', () => {
    const { player, audios, start } = rig();
    start({ ...CLOCK, position: 175, next: { trackId: 'b', url: '/b?grant=1.x' } });
    expect(audios).toHaveLength(2);
    player.apply(null, true);
    expect(audios[1]!.src).toBe('');
    expect(audios[0]!.src).not.toBe('');
  });

  it('часы пропали у конца, а ended не пришёл — освобождение по сроку', () => {
    const { player, start } = rig();
    const el = start();
    el.at(el.duration - 1.2);
    player.apply(null, true);
    run(1700);
    expect(el.src).toBe('');
    expect(vi.getTimerCount()).toBe(0);
  });

  it('повтор трека (тот же trackId с position 0) у конца — доигрывает и начинает сначала без загрузки', () => {
    const { player, audios, events, start } = rig();
    const el = start();
    el.at(el.duration - 1.2);
    const again = { ...CLOCK, anchor: now() + 1500 };
    player.apply(again);
    run(1200);
    expect(el.count.pause).toBe(0);
    expect(el.seeks).toEqual([]);
    el.finish();
    expect(el.currentTime).toBe(0);
    run(279);
    expect(el.count.play).toBe(1);
    run(1);
    expect(el.count.play).toBe(2);
    expect(audios).toHaveLength(1);
    expect(el.count.load).toBe(0);
    expect(events.filter((line) => line.startsWith('onMode'))).toEqual(['onMode:local']);
    run(3000);
    expect(el.currentTime - LATENCY).toBeCloseTo(expected(again), 6);
  });

  it('повтор трека: хвост длиннее, чем до нового anchor, — в общий момент элемент уходит в начало', () => {
    const { player, start } = rig();
    const el = start();
    el.at(el.duration - 2.4);
    const again = { ...CLOCK, anchor: now() + 1500 };
    player.apply(again);
    run(1479);
    expect(el.seeks).toEqual([]);
    run(1);
    expect(el.count.pause).toBe(0);
    expect(el.seeks).toHaveLength(1);
    expect(el.seeks[0]).toBeCloseTo(SEEK_COST, 9);
    run(3000);
    expect(Math.abs(el.currentTime - LATENCY - expected(again))).toBeLessThan(0.06);
  });

  it('повтор трека посреди файла — не хвост: элемент сразу встаёт в начало', () => {
    const { player, start } = rig();
    const el = start();
    el.at(100);
    player.apply({ ...CLOCK, anchor: now() + 1500 });
    expect(el.count.pause).toBe(1);
    expect(el.currentTime).toBe(0);
  });
});

describe('служба и лента', () => {
  it('краткий clock: null — пауза и удержание; тот же трек вернулся — без повторной загрузки', () => {
    const { player, audios, events, start, state } = rig();
    const el = start();
    run(4000);
    player.apply(null, true);
    expect(el.count.pause).toBe(1);
    expect(el.src).not.toBe('');
    expect(el.count.load).toBe(0);
    expect(state().mode).toBe('local');
    run(CLOCK_HOLD_MS - 1);
    expect(el.src).not.toBe('');
    const back = { ...CLOCK, position: 12, anchor: now() + 1500, url: '/a?grant=2.y' };
    player.apply(back);
    run(1480);
    expect(el.count.play).toBe(2);
    expect(audios).toHaveLength(1);
    expect(el.count.load).toBe(0);
    expect(el.src.endsWith('/a?grant=1.x')).toBe(true);
    expect(events.filter((line) => line.startsWith('onMode'))).toEqual(['onMode:local']);
    // Срок удержания снят: элемент жив и дальше.
    run(CLOCK_HOLD_MS * 2);
    expect(el.src).not.toBe('');
    expect(el.currentTime - LATENCY).toBeCloseTo(expected(back), 6);
  });

  it('clock: null дольше пяти секунд — элемент освобождён, дорожка бота возвращена', () => {
    const { player, events, start, state } = rig();
    const el = start();
    run(4000);
    player.apply(null, true);
    expect(CLOCK_HOLD_MS).toBe(5000);
    // Лента повторяет то же состояние — срок удержания от этого не продлевается.
    run(3000);
    player.apply(null, true);
    expect(el.count.pause).toBe(1);
    run(CLOCK_HOLD_MS - 3001);
    expect(el.src).not.toBe('');
    run(1);
    expect(el.src).toBe('');
    expect(events.at(-1)).toBe('onMode:live');
    expect(state()).toMatchObject({ mode: 'live', fallback: null });
    expect(vi.getTimerCount()).toBe(0);
  });

  it('во время удержания музыку выключили — освобождение сразу', () => {
    const { player, start, state } = rig();
    const el = start();
    player.apply(null, true);
    player.apply(null, false);
    expect(el.src).toBe('');
    expect(state().mode).toBe('idle');
    expect(vi.getTimerCount()).toBe(0);
  });

  it('музыка включена, трека нет — живая дорожка без причины и без элементов', () => {
    const { player, audios, events, state } = rig();
    player.apply(null, true);
    expect(state()).toMatchObject({ mode: 'live', fallback: null });
    expect(events).toEqual([]);
    expect(audios).toHaveLength(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('лента молчит 15 с — звучит живая дорожка бота, а не тишина при заглушённом', () => {
    const { player, audios, events, start, state } = rig();
    const el = start();
    player.setFeedAlive(false);
    player.setFeedAlive(false);
    run(FEED_LOST_MS - 1);
    expect(el.count.pause).toBe(0);
    expect(state()).toMatchObject({ mode: 'local', buffering: false });
    run(1);
    // Порядок жёсткий: элемент остановлен и освобождён — только потом бот.
    expect(events.slice(-4)).toEqual(['a0.pause', 'a0.unsrc', 'a0.load', 'onMode:live:feed']);
    expect(state()).toMatchObject({ mode: 'live', fallback: 'feed', buffering: false });
    expect(vi.getTimerCount()).toBe(0);
    // Ответ без живой ленты (то же расписание) файл не возвращает: о паузе мы бы не узнали.
    player.apply({ ...CLOCK });
    run(20_000);
    expect(audios).toHaveLength(1);
    expect(state()).toMatchObject({ mode: 'live', fallback: 'feed' });
    // Лента ожила — снова с устройства, с общего места.
    player.setFeedAlive(true);
    expect(audios).toHaveLength(2);
    expect(events.slice(-2)).toEqual(['onMode:local', 'a1.play']);
    expect(audios[1]!.seeks.at(-1)).toBeCloseTo(expected(CLOCK) + LATENCY + SEEK_COST, 6);
    expect(state()).toMatchObject({ mode: 'local', fallback: null });
  });

  it('лента вернулась с паузой, поставленной без неё, — файл не звучит: музыки после паузы нет', () => {
    const { player, audios, events, start, state } = rig();
    start();
    player.setFeedAlive(false);
    run(FEED_LOST_MS);
    expect(state().fallback).toBe('feed');
    // Состояние с паузой приходит вместе с ожившей лентой: сначала часы, потом «жива» (`applyMusic`).
    player.apply({ ...CLOCK, paused: true, position: 30, anchor: now() - 1000 });
    player.setFeedAlive(true);
    run(5000);
    expect(audios.at(-1)!.count.play).toBe(0);
    expect(audios.at(-1)!.currentTime).toBe(30);
    expect(events.filter((line) => line === 'onMode:local')).toHaveLength(1);
    expect(state()).toMatchObject({ mode: 'live', fallback: null });
  });

  it('музыка выключена — молчание ленты таймеров не заводит', () => {
    const { player, state } = rig();
    player.setFeedAlive(false);
    expect(vi.getTimerCount()).toBe(0);
    player.apply(null);
    player.setFeedAlive(false);
    expect(vi.getTimerCount()).toBe(0);
    expect(state().mode).toBe('idle');
  });

  it('лента ожила раньше срока — ничего не было', () => {
    const { player, start } = rig();
    const el = start();
    const timers = vi.getTimerCount();
    player.setFeedAlive(false);
    expect(vi.getTimerCount()).toBe(timers + 1);
    run(FEED_LOST_MS - 1);
    player.setFeedAlive(true);
    expect(vi.getTimerCount()).toBe(timers);
    run(FEED_LOST_MS);
    expect(el.count).toMatchObject({ play: 1, pause: 0 });
  });

  it('лента замолчала до старта — трек без неё не начинается, звучит бот', () => {
    const { player, audios, events } = rig();
    player.apply({ ...CLOCK, anchor: now() + 20_000 });
    player.setFeedAlive(false);
    run(30_000);
    expect(audios.every((audio) => audio.count.play === 0)).toBe(true);
    expect(events.at(-1)).toBe('onMode:live:feed');
    player.setFeedAlive(true);
    expect(audios.at(-1)!.count.play).toBe(1);
    expect(events.slice(-2)).toEqual(['onMode:local', `${audios.at(-1)!.name}.play`]);
  });

  it('нет файла или часов — живая дорожка', () => {
    {
      const { player, audios, events, state } = rig();
      player.apply({ ...CLOCK, url: null });
      run(3000);
      expect(events).toEqual(['onMode:live:no-url']);
      expect(state()).toMatchObject({ mode: 'live', fallback: 'no-url' });
      expect(audios).toHaveLength(0);
      expect(vi.getTimerCount()).toBe(0);
      // До следующего трека: у него файл есть.
      player.apply({ ...CLOCK, trackId: 'b', url: '/b?grant=1.x', anchor: now() + 1500 });
      run(1480);
      expect(events.slice(-2)).toEqual(['onMode:local', 'a0.play']);
      player.dispose();
    }
    {
      const { player, audios, events, knobs, state } = rig();
      knobs.synced = false;
      player.apply(CLOCK);
      expect(events).toEqual(['onMode:live:clock']);
      expect(state()).toMatchObject({ mode: 'live', fallback: 'clock' });
      expect(audios.every((audio) => audio.src === '')).toBe(true);
      knobs.synced = true;
      player.apply(CLOCK);
      run(1000);
      expect(events.slice(-2)).toEqual(['onMode:local', 'a0.play']);
      expect(state()).toMatchObject({ mode: 'local', fallback: null });
      player.dispose();
    }
  });

  it('часы сверились — плеер замечает сам, без нового apply', () => {
    const { player, events, knobs } = rig();
    knobs.synced = false;
    player.apply(CLOCK);
    expect(CLOCK_WAIT_MS).toBe(1000);
    run(CLOCK_WAIT_MS * 3);
    expect(events).toEqual(['onMode:live:clock']);
    knobs.synced = true;
    run(CLOCK_WAIT_MS);
    expect(events).toEqual(['onMode:live:clock', 'onMode:local', 'a0.play']);
    // Опрос часов снят: остался только цикл.
    expect(vi.getTimerCount()).toBe(1);
  });

  it('часов не стало посреди трека (служба без часов) — откат на живую дорожку', () => {
    const { events, knobs, start, state } = rig();
    const el = start();
    run(2000);
    knobs.synced = false;
    run(SYNC_TICK_MS);
    expect(el.src).toBe('');
    expect(events.slice(-4)).toEqual(['a0.pause', 'a0.unsrc', 'a0.load', 'onMode:live:clock']);
    expect(state()).toMatchObject({ mode: 'live', fallback: 'clock' });
  });
});

describe('сон машины', () => {
  /** Сверка часов, которой управляет тест. */
  const resyncer = () => {
    const answers: ((ok: boolean) => void)[] = [];
    const resync = vi.fn(() => new Promise<boolean>((resolve) => answers.push(resolve)));
    return { resync, answers };
  };

  it('часы машины разошлись больше чем на секунду — сверка сразу, до её конца перемоток нет', async () => {
    const { resync, answers } = resyncer();
    const { start } = rig({ resync });
    const el = start();
    run(SYNC_TICK_MS * 4);
    expect(resync).not.toHaveBeenCalled();
    // Системные часы ушли на минуту, монотонные — нет: чему верить, неизвестно.
    vi.setSystemTime(Date.now() + 60_000);
    el.at(expected(CLOCK) + 0.4);
    run(SYNC_TICK_MS);
    expect(resync).toHaveBeenCalledTimes(1);
    run(SYNC_TICK_MS * 8);
    expect(resync).toHaveBeenCalledTimes(1);
    expect(el.seeks).toEqual([]);
    expect(el.playbackRate).toBe(1);
    answers[0]!(true);
    await settle();
    // Сверка удалась — расписание пересчитано сразу: элемент на общем месте, не дожидаясь такта.
    expect(el.seeks).toHaveLength(1);
    expect(el.seeks[0]).toBeCloseTo(expected(CLOCK) + LATENCY + SEEK_COST, 9);
    // Дальше цикл правит расхождение как обычно.
    el.at(expected(CLOCK) + 0.4);
    run(SYNC_TICK_MS);
    expect(el.seeks).toHaveLength(2);
  });

  it('расхождение до секунды — не повод', () => {
    const { resync } = resyncer();
    const { start } = rig({ resync });
    start();
    run(SYNC_TICK_MS);
    vi.setSystemTime(Date.now() + 1000);
    run(SYNC_TICK_MS);
    vi.setSystemTime(Date.now() - 1000);
    run(SYNC_TICK_MS);
    expect(resync).not.toHaveBeenCalled();
    vi.setSystemTime(Date.now() - 1001);
    run(SYNC_TICK_MS);
    expect(resync).toHaveBeenCalledTimes(1);
  });

  it('сверка не удалась — повтор через пять секунд, перемоток по-прежнему нет', async () => {
    const { resync, answers } = resyncer();
    const { player, start } = rig({ resync });
    const el = start();
    run(SYNC_TICK_MS);
    vi.setSystemTime(Date.now() + 60_000);
    run(SYNC_TICK_MS);
    answers[0]!(false);
    await settle();
    el.at(expected(CLOCK) + 0.4);
    expect(RESYNC_RETRY_MS).toBe(5000);
    run(RESYNC_RETRY_MS / 2);
    // Ответ ленты повтор не торопит.
    player.apply({ ...CLOCK });
    run(RESYNC_RETRY_MS / 2 - 1);
    expect(resync).toHaveBeenCalledTimes(1);
    expect(el.seeks).toEqual([]);
    run(1);
    expect(resync).toHaveBeenCalledTimes(2);
    answers[1]!(true);
    await settle();
    expect(el.seeks).toHaveLength(1);
    expect(el.seeks[0]).toBeCloseTo(expected(CLOCK) + LATENCY + SEEK_COST, 9);
  });

  it('сверка бросила исключение — как неудача', async () => {
    const resync = vi.fn(() => Promise.reject(new Error('subscriber')));
    const { start } = rig({ resync });
    start();
    run(SYNC_TICK_MS);
    vi.setSystemTime(Date.now() + 60_000);
    await settle(SYNC_TICK_MS);
    expect(resync).toHaveBeenCalledTimes(1);
    await settle(RESYNC_RETRY_MS);
    expect(resync).toHaveBeenCalledTimes(2);
  });

  it('после сна новый трек не начинается по непроверенным часам', async () => {
    const { resync, answers } = resyncer();
    const { player, audios, events } = rig({ resync });
    player.apply({ ...CLOCK, url: null });
    vi.setSystemTime(Date.now() + 60_000);
    run(3000);
    player.apply({ ...CLOCK, trackId: 'b', url: '/b?grant=1.x', anchor: now() - 4000 });
    expect(resync).toHaveBeenCalledTimes(1);
    expect(events.at(-1)).toBe('onMode:live:clock');
    expect(audios.every((audio) => audio.count.play === 0)).toBe(true);
    answers[0]!(true);
    await settle(CLOCK_WAIT_MS);
    expect(events.slice(-2)).toEqual(['onMode:local', 'a0.play']);
  });

  it('смена трека при непроверенных часах — тоже после сверки', async () => {
    const { resync, answers } = resyncer();
    const { player, audios, events, start } = rig({ resync });
    start();
    run(SYNC_TICK_MS);
    vi.setSystemTime(Date.now() + 60_000);
    run(SYNC_TICK_MS);
    expect(resync).toHaveBeenCalledTimes(1);
    player.apply({ ...CLOCK, trackId: 'b', url: '/b?grant=1.x', anchor: now() - 4000 });
    expect(events.at(-1)).toBe('onMode:live:clock');
    expect(audios.map((audio) => audio.count.play)).toEqual([1]);
    answers[0]!(true);
    await settle();
    expect(events.slice(-2)).toEqual(['onMode:local', 'a1.play']);
  });

  it('музыку выключили и включили посреди сверки — часы под сомнением до её удачи', async () => {
    const { resync, answers } = resyncer();
    const { player, audios, events, start } = rig({ resync });
    start();
    run(SYNC_TICK_MS);
    vi.setSystemTime(Date.now() + 60_000);
    run(SYNC_TICK_MS);
    answers[0]!(false);
    await settle();
    // Музыку выключили: таймеров не остаётся, в том числе повтора сверки.
    player.apply(null);
    expect(vi.getTimerCount()).toBe(0);
    // Снова включили посреди трека: по непроверенным часам трек не начинается, сверка — сразу.
    const again = { ...CLOCK, anchor: now() - 1000 };
    player.apply(again);
    expect(events.at(-1)).toBe('onMode:live:clock');
    expect(audios).toHaveLength(1);
    expect(resync).toHaveBeenCalledTimes(2);
    // Неудача, пока музыка снова выключена, повтора не ставит; включили — сверка снова.
    player.apply(null);
    answers[1]!(false);
    await settle(RESYNC_RETRY_MS * 2);
    expect(vi.getTimerCount()).toBe(0);
    expect(resync).toHaveBeenCalledTimes(2);
    player.apply(again);
    expect(resync).toHaveBeenCalledTimes(3);
    expect(events.at(-1)).toBe('onMode:live:clock');
    // Удалась — трек с общего места.
    answers[2]!(true);
    await settle();
    expect(events.slice(-2)).toEqual(['onMode:local', 'a1.play']);
    expect(audios[1]!.seeks.at(-1)).toBeCloseTo(expected(again) + LATENCY + SEEK_COST, 9);
  });

  it('при непроверенных часах подстройка скоростью снята: ни 2 % ухода, пока сверка не удалась', () => {
    const { resync } = resyncer();
    const { start } = rig({ resync });
    const el = start();
    el.at(expected(CLOCK) + LATENCY + 0.03);
    run(SYNC_TICK_MS);
    expect(el.playbackRate).toBeCloseTo(0.985, 6);
    vi.setSystemTime(Date.now() + 60_000);
    run(SYNC_TICK_MS);
    expect(resync).toHaveBeenCalledTimes(1);
    expect(el.playbackRate).toBe(1);
  });

  it('таймер старта при непроверенных часах — звук только после сверки', async () => {
    const { resync, answers } = resyncer();
    const { player, audios, events } = rig({ resync });
    player.apply(CLOCK);
    const el = audios[0]!;
    run(SYNC_TICK_MS);
    vi.setSystemTime(Date.now() + 60_000);
    run(SYNC_TICK_MS);
    expect(resync).toHaveBeenCalledTimes(1);
    run(1000);
    expect(el.count.play).toBe(0);
    expect(events).toEqual([]);
    answers[0]!(true);
    await settle();
    expect(events).toEqual(['onMode:local', 'a0.play']);
    expect(el.seeks.at(-1)).toBeCloseTo(expected(CLOCK) + LATENCY + SEEK_COST, 9);
  });

  /**
   * Пять минут сна: монотонные часы стояли, системные ушли — время службы по прежнему смещению отстаёт на
   * столько же, пока сверка его не поправит (`skew`).
   */
  const SLEEP = 300_000;
  const sleeper = () => {
    const { resync, answers } = resyncer();
    const skew = { ms: 0 };
    const rigged = rig({ resync, serverNow: () => now() + skew.ms });
    /** Сон кончился: системные часы ушли вперёд, монотонные — нет. */
    const wake = () => vi.setSystemTime(Date.now() + SLEEP);
    /** Время службы на самом деле. */
    const truth = () => now() + SLEEP;
    /** Сверка удалась: время службы снова верное. */
    const synced = async (at: number) => {
      skew.ms = SLEEP;
      answers[at]!(true);
      await settle();
    };
    return { ...rigged, resync, answers, wake, truth, synced };
  };

  it('пауза, поставленная во сне, наступает сразу после сверки, а не через минуты', async () => {
    const { player, resync, start, wake, truth, synced } = sleeper();
    const el = start();
    run(3000);
    wake();
    // Ведущий поставил паузу за минуту до пробуждения; лента ответила раньше, чем удалась сверка.
    player.apply({ ...CLOCK, paused: true, position: 42, anchor: truth() - 60_000 });
    expect(resync).toHaveBeenCalledTimes(1);
    run(SYNC_TICK_MS * 4);
    await synced(0);
    expect(el.count.pause).toBe(1);
    expect(el.currentTime).toBe(42);
  });

  it('пауза, пришедшая при несверенных часах, наступает сразу: её место от часов не зависит', async () => {
    const { player, start, wake, truth, synced } = sleeper();
    const el = start();
    run(3000);
    wake();
    // Общий момент паузы — через 200 мс по верным часам, по отстающим — через пять минут: ждать его не по чему.
    player.apply({ ...CLOCK, paused: true, position: 42, anchor: truth() + 200 });
    expect(el.count.pause).toBe(1);
    expect(el.currentTime).toBe(42);
    // Сверка удалась — элемент так и стоит на месте паузы.
    await synced(0);
    run(1000);
    expect(el.count).toMatchObject({ play: 1, pause: 1 });
    expect(el.currentTime).toBe(42);
  });

  it('пауза, пока сверки не удаются, — музыка не играет дальше', async () => {
    const { player, resync, answers, start, wake, truth } = sleeper();
    const el = start();
    run(3000);
    wake();
    player.apply({ ...CLOCK, paused: true, position: 42, anchor: truth() + 200 });
    // Лента жива, а сверка нет: полминуты, семь неудач.
    for (let i = 0; i < 7; i++) {
      answers[i]!(false);
      await settle(RESYNC_RETRY_MS);
    }
    expect(resync).toHaveBeenCalledTimes(8);
    expect(el.paused).toBe(true);
    expect(el.currentTime).toBe(42);
    expect(el.count.play).toBe(1);
  });

  it('пауза при несверенных часах обрывает хвост прежнего трека сразу', () => {
    const { player, start, wake, truth } = sleeper();
    const old = start();
    old.at(old.duration - 2.4);
    const next = { ...CLOCK, trackId: 'b', url: '/b?grant=1.x', anchor: now() + 1500 };
    player.apply(next);
    wake();
    player.apply({ ...next, paused: true, anchor: truth() + 200 });
    run(0);
    expect(old.src).toBe('');
  });

  it('продолжение после паузы при несверенных часах — звучит дорожка бота, а не тишина', async () => {
    const { player, audios, answers, events, start, wake, truth, state, synced } = sleeper();
    const el = start();
    run(3000);
    player.apply({ ...CLOCK, paused: true, position: 3, anchor: now() - 1 });
    run(60_000);
    wake();
    // Во сне ведущий продолжил; лента ответила, сверка — нет.
    const resumed = { ...CLOCK, position: 3, anchor: truth() - 30_000 };
    player.apply(resumed);
    expect(el.src).toBe('');
    expect(events.slice(-4)).toEqual(['a0.pause', 'a0.unsrc', 'a0.load', 'onMode:live:clock']);
    answers[0]!(false);
    await settle(RESYNC_RETRY_MS);
    expect(state()).toMatchObject({ mode: 'live', fallback: 'clock' });
    expect(audios).toHaveLength(1);
    // Сверка удалась — снова с устройства, с общего места.
    await synced(1);
    expect(events.slice(-2)).toEqual(['onMode:local', 'a1.play']);
    expect(audios[1]!.seeks.at(-1)).toBeCloseTo(expectedPosition(resumed, truth()) + LATENCY + SEEK_COST, 9);
  });

  it('общий момент продолжения настал при несверенных часах — звучит дорожка бота, а не тишина', () => {
    const { player, resync, events, start, wake, state } = sleeper();
    const el = start();
    run(3000);
    player.apply({ ...CLOCK, paused: true, position: 3, anchor: now() - 1 });
    run(10_000);
    // Продолжение назначено до сна, общий момент наступил после него.
    player.apply({ ...CLOCK, position: 3, anchor: now() + 1500 });
    run(SYNC_TICK_MS);
    wake();
    run(SYNC_TICK_MS);
    expect(resync).toHaveBeenCalledTimes(1);
    run(1000);
    expect(el.src).toBe('');
    expect(events.at(-1)).toBe('onMode:live:clock');
    expect(state()).toMatchObject({ mode: 'live', fallback: 'clock' });
  });

  it('повтор трека у конца назначен до сна, а новые часы пришли после — звучит дорожка бота', () => {
    const { player, start, wake, truth, events } = sleeper();
    const el = start();
    el.at(el.duration - 2);
    player.apply({ ...CLOCK, anchor: now() + 1500 });
    wake();
    // Ведущий перемотал: элемент доиграет файл и встанет, а старта по новому расписанию не будет до сверки.
    player.apply({ ...CLOCK, position: 5, anchor: truth() + 1500 });
    expect(el.src).toBe('');
    expect(events.at(-1)).toBe('onMode:live:clock');
  });

  it('трек доиграл, а при несверенных часах его поставили сначала — звучит дорожка бота', () => {
    const { player, start, wake, truth, events } = sleeper();
    const el = start();
    el.finish();
    wake();
    player.apply({ ...CLOCK, anchor: truth() + 1500 });
    expect(el.src).toBe('');
    expect(events.at(-1)).toBe('onMode:live:clock');
  });

  it('элемент встал сам при несверенных часах — звучит дорожка бота', () => {
    const { resync, events, start, wake, state } = sleeper();
    const el = start();
    run(3000);
    wake();
    run(SYNC_TICK_MS);
    expect(resync).toHaveBeenCalledTimes(1);
    // Система забрала звук (звонок, гарнитура): элемент стоит, а поставить его на место не по чему.
    el.pause();
    run(SYNC_TICK_MS);
    expect(events.slice(-4)).toEqual(['a0.pause', 'a0.unsrc', 'a0.load', 'onMode:live:clock']);
    expect(state()).toMatchObject({ mode: 'live', fallback: 'clock' });
  });

  it('перемотка и повтор трека во сне — после сверки элемент играет с общего места, а не ждёт минуты', async () => {
    for (const position of [120, 0]) {
      const { player, start, wake, truth, synced } = sleeper();
      const el = start({ ...CLOCK, anchor: now() + 1000 });
      run(3000);
      wake();
      // Во сне ведущий перемотал (или поставил трек сначала); с тех пор прошла минута.
      const moved = { ...CLOCK, position, anchor: truth() - 60_000 };
      player.apply(moved);
      // До ответа сверки по отстающим часам решений нет: элемент не встаёт ждать «общий момент» минутами.
      run(SYNC_TICK_MS * 4);
      expect(el.paused).toBe(false);
      expect(el.count.pause).toBe(0);
      expect(el.seeks).toEqual([]);
      await synced(0);
      run(SYNC_TICK_MS);
      expect(el.paused).toBe(false);
      expect(Math.abs(el.currentTime - LATENCY - expectedPosition(moved, truth()))).toBeLessThan(0.06);
      player.dispose();
    }
  });

  /*
    Сон и устаревшая лента: запрос ленты, начатый до сна, висит на мёртвом соединении до своего срока (25 с), и её
    последнее состояние — «играет», хотя во сне музыку могли поставить на паузу. Сверка часов удаётся за секунду —
    и без ответа ленты файл играл бы до 25 с при паузе у остальных. Плеер просит ленту спросить службу сейчас
    (`refreshFeed` → `MusicFeed.kick`), а до её ответа файл не звучит: пауза — на месте паузы, иначе — бот.
  */
  describe('лента после сна', () => {
    /** Лента, которой управляет тест: `kick` — промис до её следующего ответа. */
    const feeder = () => {
      const pending: ((fresh: boolean) => void)[] = [];
      const kick = vi.fn(() => new Promise<boolean>((resolve) => pending.push(resolve)));
      const answered = async (fresh = true) => {
        for (const resolve of pending.splice(0)) resolve(fresh);
        await settle();
      };
      return { kick, answered };
    };

    it('лента спрашивает службу сразу; пока не ответила, файл не звучит — и после удачной сверки', async () => {
      const { resync, answers } = resyncer();
      const feed = feeder();
      const { player, audios, events, start, state } = rig({ resync, refreshFeed: feed.kick });
      const el = start();
      run(3000);
      expect(feed.kick).not.toHaveBeenCalled();
      vi.setSystemTime(Date.now() + 60_000);
      run(SYNC_TICK_MS);
      expect(feed.kick).toHaveBeenCalledTimes(1);
      expect(resync).toHaveBeenCalledTimes(1);
      // Последнее, что знает лента, — «играет»: файл замолк и освобождён, звучит бот (издатель о паузе знает).
      expect(el.src).toBe('');
      expect(events.slice(-4)).toEqual(['a0.pause', 'a0.unsrc', 'a0.load', 'onMode:live:feed']);
      // Сверка удалась, лента повторяет то же состояние без свежего ответа — файл так и молчит.
      answers[0]!(true);
      await settle(CLOCK_WAIT_MS * 3);
      player.apply({ ...CLOCK });
      run(SYNC_TICK_MS * 8);
      expect(audios).toHaveLength(1);
      expect(state()).toMatchObject({ mode: 'live', fallback: 'feed' });
      // Свежий ответ: во сне поставили паузу. Сначала состояние (`applyMusic`), потом исполняется промис ленты.
      player.apply({ ...CLOCK, paused: true, position: 42, anchor: now() - 30_000 });
      await feed.answered();
      run(5000);
      expect(audios.every((audio) => audio.count.play === (audio === el ? 1 : 0))).toBe(true);
      expect(audios.at(-1)!.currentTime).toBe(42);
      expect(state()).toMatchObject({ mode: 'live', fallback: null });
      expect(feed.kick).toHaveBeenCalledTimes(1);
    });

    it('свежий ответ «играет» — снова с устройства, с общего места', async () => {
      const { resync, answers } = resyncer();
      const feed = feeder();
      const { audios, events, start, state } = rig({ resync, refreshFeed: feed.kick });
      start();
      run(3000);
      vi.setSystemTime(Date.now() + 60_000);
      run(SYNC_TICK_MS);
      answers[0]!(true);
      await settle();
      expect(state().fallback).toBe('feed');
      await feed.answered();
      expect(events.slice(-2)).toEqual(['onMode:local', 'a1.play']);
      expect(audios[1]!.seeks.at(-1)).toBeCloseTo(expected(CLOCK) + LATENCY + SEEK_COST, 6);
      expect(state()).toMatchObject({ mode: 'local', fallback: null });
    });

    it('трек на паузе по последним часам — элемент стоит на месте паузы, а не освобождается', async () => {
      const { resync } = resyncer();
      const feed = feeder();
      const { player, events, start, state } = rig({ resync, refreshFeed: feed.kick });
      const el = start();
      run(3000);
      player.apply({ ...CLOCK, paused: true, position: 3, anchor: now() - 1 });
      vi.setSystemTime(Date.now() + 60_000);
      run(SYNC_TICK_MS);
      expect(feed.kick).toHaveBeenCalledTimes(1);
      expect(el.src).not.toBe('');
      expect(el.paused).toBe(true);
      expect(el.currentTime).toBe(3);
      expect(events.at(-1)).toBe('a0.pause');
      expect(state().mode).toBe('local');
    });

    it('сон замечен на ответе ленты, когда файл не звучал, — новый трек ждёт свежего ответа', async () => {
      const { resync, answers } = resyncer();
      const feed = feeder();
      const { player, audios, events } = rig({ resync, refreshFeed: feed.kick });
      player.apply({ ...CLOCK, url: null });
      vi.setSystemTime(Date.now() + 60_000);
      run(3000);
      const next = { ...CLOCK, trackId: 'b', url: '/b?grant=1.x', anchor: now() - 4000 };
      player.apply(next);
      expect(feed.kick).toHaveBeenCalledTimes(1);
      answers[0]!(true);
      await settle(CLOCK_WAIT_MS * 2);
      expect(audios.every((audio) => audio.count.play === 0)).toBe(true);
      expect(events.at(-1)).toBe('onMode:live:feed');
      await feed.answered();
      expect(events.slice(-2)).toEqual(['onMode:local', 'a0.play']);
    });

    it('сон снова до ответа ленты — ждём ответа на последний вопрос, а не на прежний', async () => {
      const { resync, answers } = resyncer();
      const pending: ((fresh: boolean) => void)[] = [];
      const kick = vi.fn(() => new Promise<boolean>((resolve) => pending.push(resolve)));
      const { player, events, start, state } = rig({ resync, refreshFeed: kick });
      start();
      run(3000);
      vi.setSystemTime(Date.now() + 60_000);
      run(SYNC_TICK_MS);
      answers[0]!(true);
      await settle();
      // Файл не звучит — такта нет: второй сон замечает следующий вызов ленты.
      vi.setSystemTime(Date.now() + 60_000);
      player.apply({ ...CLOCK });
      expect(kick).toHaveBeenCalledTimes(2);
      answers[1]!(true);
      pending[0]!(true);
      await settle();
      expect(state()).toMatchObject({ mode: 'live', fallback: 'feed' });
      pending[1]!(true);
      await settle();
      expect(events.at(-1)).toBe('a1.play');
      expect(state()).toMatchObject({ mode: 'local', fallback: null });
    });

    it('конец встречи — ответ ленты ничего не делает', async () => {
      const { resync } = resyncer();
      const feed = feeder();
      const { player, audios, start } = rig({ resync, refreshFeed: feed.kick });
      start();
      run(3000);
      vi.setSystemTime(Date.now() + 60_000);
      run(SYNC_TICK_MS);
      player.dispose();
      await feed.answered();
      expect(audios).toHaveLength(1);
      expect(vi.getTimerCount()).toBe(0);
    });
  });

  it('dispose посреди сверки — ни таймеров, ни действий по её ответу', async () => {
    const { resync, answers } = resyncer();
    const { player, start } = rig({ resync });
    start();
    run(SYNC_TICK_MS);
    vi.setSystemTime(Date.now() + 60_000);
    run(SYNC_TICK_MS);
    player.dispose();
    answers[0]!(false);
    await settle(RESYNC_RETRY_MS * 2);
    expect(resync).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('dispose, когда повтор неудачной сверки назначен, — повтора нет', async () => {
    const { resync, answers } = resyncer();
    const { player, start } = rig({ resync });
    start();
    run(SYNC_TICK_MS);
    vi.setSystemTime(Date.now() + 60_000);
    run(SYNC_TICK_MS);
    answers[0]!(false);
    await settle();
    player.dispose();
    expect(vi.getTimerCount()).toBe(0);
    await settle(RESYNC_RETRY_MS * 2);
    expect(resync).toHaveBeenCalledTimes(1);
  });
});

describe('громкость и сводка', () => {
  it('громкость', () => {
    const { player, ctx, start } = rig();
    player.setGain(0.4);
    const el = start();
    expect(ctx.gain.gain.value).toBe(0.4);
    expect(ctx.gain.gain.setTargetAtTime).not.toHaveBeenCalled();
    // На ходу — плавно, без щелчка.
    player.setGain(0.7);
    expect(ctx.gain.gain.setTargetAtTime).toHaveBeenCalledTimes(1);
    expect(ctx.gain.gain.setTargetAtTime.mock.calls[0]!.slice(0, 2)).toEqual([0.7, 3]);
    expect(ctx.gain.gain.value).toBe(0.4);
    // Элемент стоит — сразу.
    el.pause();
    player.setGain(0.2);
    expect(ctx.gain.gain.value).toBe(0.2);
    for (const bad of [Number.NaN, -1, Number.POSITIVE_INFINITY]) {
      player.setGain(bad);
      expect(ctx.gain.gain.value).toBe(0);
    }
  });

  it('громкость до старта ставится сразу, узел один', () => {
    const { player, ctx } = rig();
    player.apply(CLOCK);
    player.setGain(0.4);
    expect(ctx.gain.gain.value).toBe(0.4);
    expect(ctx.createGain).toHaveBeenCalledTimes(1);
  });

  it('узел громкости подключается к выходу встречи, если он задан', () => {
    const output = { name: 'mix' };
    const { player, ctx } = rig({ output: output as unknown as AudioNode });
    player.apply(CLOCK);
    expect(ctx.gain.connect).toHaveBeenCalledWith(output);
  });

  it('сводка', () => {
    const { player, start } = rig();
    expect(player.report()).toBeNull();
    const el = start();
    expect(player.report()).toMatchObject({ mode: 'local', stalls: 0 });
    for (const drift of [4, 10, 30]) {
      el.playbackRate = 1;
      el.at(expected(CLOCK) + LATENCY + drift / 1000);
      run(SYNC_TICK_MS);
    }
    el.starve();
    expect(player.report()).toEqual({ mode: 'local', driftMs: 10, stalls: 1 });
    expect(player.report()).toEqual({ mode: 'local', stalls: 0 });
  });

  it('сводка: живая дорожка с причиной; музыки не было — null', () => {
    const { player } = rig();
    player.apply({ ...CLOCK, url: null });
    expect(player.report()).toEqual({ mode: 'live', stalls: 0, fallback: 'no-url' });
    player.apply(null);
    // Окно, в котором музыка ещё была, — последнее; дальше сводки нет.
    expect(player.report()).toEqual({ mode: 'live', stalls: 0, fallback: 'no-url' });
    expect(player.report()).toBeNull();
  });

  it('сводка: расхождение по модулю, чётное число тактов — середина между соседними', () => {
    const { player, start } = rig();
    const el = start();
    player.report();
    for (const drift of [-6, 2, -20, 30]) {
      el.playbackRate = 1;
      el.at(expected(CLOCK) + LATENCY + drift / 1000);
      run(SYNC_TICK_MS);
    }
    expect(player.report()).toEqual({ mode: 'local', driftMs: 13, stalls: 0 });
  });
});
