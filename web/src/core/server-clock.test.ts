import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  CLOCK_REFRESH_MS,
  CLOCK_RETRY_MS,
  CLOCK_SAMPLES,
  MAX_RTT_MS,
  ServerClock,
  pickOffset,
  type ClockSample,
} from './server-clock';

/** Проба: ушла в `sentAt`, шла `rtt` мс, сервер ответил посередине пути со смещением `offset`. */
const sample = (sentAt: number, rtt: number, offset: number, skew = 0): ClockSample => ({
  sentAt,
  receivedAt: sentAt + rtt,
  serverNow: sentAt + rtt / 2 + offset + skew,
});

describe('pickOffset', () => {
  it('берёт пробу с наименьшим оборотом', () => {
    expect(
      pickOffset([
        { sentAt: 0, receivedAt: 100, serverNow: 5050 },
        { sentAt: 200, receivedAt: 240, serverNow: 5225 },
        { sentAt: 300, receivedAt: 390, serverNow: 5340 },
      ]),
    ).toEqual({ offset: 5005, rtt: 40 });
  });

  it('меньше трёх проб — оценки нет', () => {
    expect(pickOffset([])).toBeNull();
    expect(pickOffset([sample(0, 40, 5000)])).toBeNull();
    expect(pickOffset([sample(0, 40, 5000), sample(100, 30, 5000)])).toBeNull();
    expect(pickOffset([sample(0, 40, 5000), sample(100, 30, 5000), sample(200, 50, 5000)])).toEqual({
      offset: 5000,
      rtt: 30,
    });
  });

  it('проба с оборотом больше секунды не участвует — ни в выборе, ни в счёте', () => {
    expect(pickOffset([sample(0, 40, 5000), sample(100, 30, 5000), sample(200, 1500, 5000)])).toBeNull();
    expect(
      pickOffset([
        sample(0, 40, 5000),
        sample(100, 30, 5000),
        sample(200, 50, 5000),
        sample(300, 1500, 9000),
      ]),
    ).toEqual({ offset: 5000, rtt: 30 });
  });

  it('граница оборота: ровно секунда годится, на миллисекунду больше — нет', () => {
    expect(MAX_RTT_MS).toBe(1000);
    const two = [sample(0, 40, 5000), sample(100, 30, 5000)];
    expect(pickOffset([...two, sample(200, 999, 5000)])).not.toBeNull();
    expect(pickOffset([...two, sample(200, 1000, 5000)])).not.toBeNull();
    expect(pickOffset([...two, sample(200, 1001, 5000)])).toBeNull();
    expect(pickOffset([sample(0, 1000, 5000), sample(2000, 1000, 5000), sample(4000, 1000, 5000)])).toEqual({
      offset: 5000,
      rtt: 1000,
    });
  });

  it('одна проба-выброс оценку не сдвигает, где бы в серии ни стояла', () => {
    const steady = [0, 100, 200, 300, 400, 500].map((sentAt, i) => sample(sentAt, 38 + i, 5000));
    // Застряла на обратном пути: 900 мс оборота, и «середина пути» врёт на 400 мс.
    const outlier = sample(600, 900, 5000, -400);
    const clean = pickOffset(steady);
    expect(clean).toEqual({ offset: 5000, rtt: 38 });
    for (let place = 0; place <= steady.length; place++)
      expect(pickOffset([...steady.slice(0, place), outlier, ...steady.slice(place)])).toEqual(clean);
  });

  it('равный оборот — первая из равных: порядок проб задаёт ответ однозначно', () => {
    expect(pickOffset([sample(0, 40, 5001), sample(100, 40, 5002), sample(200, 40, 5003)])).toEqual({
      offset: 5001,
      rtt: 40,
    });
  });

  it('негодные пробы отбрасываются: ответ раньше запроса, не число', () => {
    const good = [sample(0, 40, 5000), sample(100, 30, 5000), sample(200, 50, 5000)];
    const bad: ClockSample[] = [
      { sentAt: 300, receivedAt: 290, serverNow: 5300 },
      { sentAt: 400, receivedAt: 410, serverNow: Number.NaN },
      { sentAt: Number.NaN, receivedAt: 510, serverNow: 5500 },
      { sentAt: 600, receivedAt: Number.POSITIVE_INFINITY, serverNow: 5600 },
    ];
    expect(pickOffset([...bad, ...good])).toEqual({ offset: 5000, rtt: 30 });
    expect(pickOffset([...bad, ...good.slice(0, 2)])).toBeNull();
  });

  it('оборот ноль — годная проба', () => {
    expect(pickOffset([sample(0, 0, 5000), sample(100, 30, 5000), sample(200, 50, 5000)])).toEqual({
      offset: 5000,
      rtt: 0,
    });
  });

  it('пробы не меняет', () => {
    const samples = Object.freeze([sample(0, 40, 5000), sample(100, 30, 5000), sample(200, 50, 5000)]);
    const before = JSON.stringify(samples);
    pickOffset(samples);
    expect(JSON.stringify(samples)).toBe(before);
  });
});

describe('ServerClock', () => {
  const OFFSET = 7_000_000;
  /** Местные часы теста: идут только тогда, когда их двигает подставной запрос. */
  let local = 0;
  const visibility = (state: 'visible' | 'hidden') => {
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => state });
    document.dispatchEvent(new Event('visibilitychange'));
  };
  /** Служба времени: ответ идёт `rtt` мс, сервер отвечает посередине пути; `fail` — запрос не удался. */
  const service = (plan: (call: number) => { rtt?: number; skew?: number; fail?: boolean } = () => ({})) => {
    let call = 0;
    return vi.fn(async () => {
      const { rtt = 20, skew = 0, fail = false } = plan(call++);
      const sentAt = local;
      local += rtt;
      if (fail) throw new Error('offline');
      return { now: sentAt + rtt / 2 + OFFSET + skew };
    });
  };
  const settle = () => vi.advanceTimersByTimeAsync(0);

  beforeEach(() => {
    vi.useFakeTimers();
    local = 1000;
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'visible' });
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    Reflect.deleteProperty(document, 'visibilityState');
  });

  it('до сверки времени нет', () => {
    const clock = new ServerClock(service(), () => local);
    expect(clock.now()).toBeNull();
    expect(clock.state.get()).toBeNull();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('start — ровно семь запросов подряд, и время сервера — местное плюс смещение', async () => {
    const fetchTime = service();
    const clock = new ServerClock(fetchTime, () => local);
    clock.start();
    await settle();
    expect(CLOCK_SAMPLES).toBe(7);
    expect(fetchTime).toHaveBeenCalledTimes(7);
    expect(clock.state.get()).toEqual({ offset: OFFSET, rtt: 20, at: local });
    expect(clock.now()).toBe(local + OFFSET);
    local += 12_345;
    expect(clock.now()).toBe(local + OFFSET);
    clock.dispose();
  });

  it('запросы идут по одному: следующий — после ответа на предыдущий', async () => {
    const answers: (() => void)[] = [];
    const fetchTime = vi.fn(
      () => new Promise<{ now: number }>((resolve) => answers.push(() => resolve({ now: local + OFFSET }))),
    );
    const clock = new ServerClock(fetchTime, () => local);
    clock.start();
    for (let asked = 1; asked <= 7; asked++) {
      await settle();
      expect(fetchTime).toHaveBeenCalledTimes(asked);
      expect(clock.now()).toBeNull();
      answers[asked - 1]!();
    }
    await settle();
    expect(fetchTime).toHaveBeenCalledTimes(7);
    expect(clock.now()).toBe(local + OFFSET);
    clock.dispose();
  });

  it('раз в пять минут — ещё серия', async () => {
    const fetchTime = service();
    const clock = new ServerClock(fetchTime, () => local);
    clock.start();
    await settle();
    expect(CLOCK_REFRESH_MS).toBe(300_000);
    await vi.advanceTimersByTimeAsync(CLOCK_REFRESH_MS - 1);
    expect(fetchTime).toHaveBeenCalledTimes(7);
    await vi.advanceTimersByTimeAsync(1);
    expect(fetchTime).toHaveBeenCalledTimes(14);
    await vi.advanceTimersByTimeAsync(CLOCK_REFRESH_MS);
    expect(fetchTime).toHaveBeenCalledTimes(21);
    clock.dispose();
  });

  it('новая серия заменяет смещение и будит подписчиков', async () => {
    let offset = 0;
    const fetchTime = vi.fn(async () => {
      local += 20;
      return { now: local - 10 + OFFSET + offset };
    });
    const clock = new ServerClock(fetchTime, () => local);
    const heard = vi.fn();
    clock.state.subscribe(heard);
    clock.start();
    await settle();
    expect(heard).toHaveBeenCalledTimes(1);
    offset = 35;
    await vi.advanceTimersByTimeAsync(CLOCK_REFRESH_MS);
    expect(heard).toHaveBeenCalledTimes(2);
    expect(clock.state.get()?.offset).toBe(OFFSET + 35);
    expect(clock.now()).toBe(local + OFFSET + 35);
    clock.dispose();
  });

  it('вкладка вернулась — ещё серия; ушла — нет', async () => {
    const fetchTime = service();
    const clock = new ServerClock(fetchTime, () => local);
    clock.start();
    await settle();
    visibility('hidden');
    await settle();
    expect(fetchTime).toHaveBeenCalledTimes(7);
    visibility('visible');
    await settle();
    expect(fetchTime).toHaveBeenCalledTimes(14);
    clock.dispose();
  });

  it('серия по возврату вкладки отодвигает плановую: таймер один, пять минут — от последней сверки', async () => {
    const fetchTime = service();
    const clock = new ServerClock(fetchTime, () => local);
    clock.start();
    await settle();
    await vi.advanceTimersByTimeAsync(120_000);
    visibility('visible');
    await settle();
    expect(fetchTime).toHaveBeenCalledTimes(14);
    expect(vi.getTimerCount()).toBe(1);
    await vi.advanceTimersByTimeAsync(CLOCK_REFRESH_MS - 1);
    expect(fetchTime).toHaveBeenCalledTimes(14);
    await vi.advanceTimersByTimeAsync(1);
    expect(fetchTime).toHaveBeenCalledTimes(21);
    clock.dispose();
  });

  it('серия уже идёт — вторая рядом не начинается', async () => {
    const answers: (() => void)[] = [];
    const fetchTime = vi.fn(
      () => new Promise<{ now: number }>((resolve) => answers.push(() => resolve({ now: local + OFFSET }))),
    );
    const clock = new ServerClock(fetchTime, () => local);
    clock.start();
    clock.start();
    visibility('visible');
    await settle();
    expect(fetchTime).toHaveBeenCalledTimes(1);
    for (let i = 0; i < 7; i++) {
      answers[i]!();
      await settle();
    }
    expect(fetchTime).toHaveBeenCalledTimes(7);
    expect(vi.getTimerCount()).toBe(1);
    clock.dispose();
  });

  it('повторный start при идущих часах ничего не делает', async () => {
    const fetchTime = service();
    const clock = new ServerClock(fetchTime, () => local);
    clock.start();
    await settle();
    clock.start();
    await settle();
    expect(fetchTime).toHaveBeenCalledTimes(7);
    expect(vi.getTimerCount()).toBe(1);
    clock.dispose();
  });

  it('часть запросов не удалась — оценка по остальным', async () => {
    const fetchTime = service((call) => ({ fail: call === 0 || call === 3 || call === 6 }));
    const clock = new ServerClock(fetchTime, () => local);
    clock.start();
    await settle();
    expect(fetchTime).toHaveBeenCalledTimes(7);
    expect(clock.state.get()).toEqual({ offset: OFFSET, rtt: 20, at: local });
    clock.dispose();
  });

  it('одна проба-выброс в серии смещение не сдвигает', async () => {
    const fetchTime = service((call) => (call === 2 ? { rtt: 900, skew: -400 } : { rtt: 20 + call }));
    const clock = new ServerClock(fetchTime, () => local);
    clock.start();
    await settle();
    expect(clock.state.get()).toMatchObject({ offset: OFFSET, rtt: 20 });
    clock.dispose();
  });

  it('удались меньше трёх — времени по-прежнему нет, повтор через полминуты, а не через пять минут', async () => {
    const fetchTime = service((call) => ({ fail: call < 5 }));
    const clock = new ServerClock(fetchTime, () => local);
    clock.start();
    await settle();
    expect(fetchTime).toHaveBeenCalledTimes(7);
    expect(clock.now()).toBeNull();
    expect(CLOCK_RETRY_MS).toBe(30_000);
    await vi.advanceTimersByTimeAsync(CLOCK_RETRY_MS - 1);
    expect(fetchTime).toHaveBeenCalledTimes(7);
    await vi.advanceTimersByTimeAsync(1);
    expect(fetchTime).toHaveBeenCalledTimes(14);
    expect(clock.now()).toBe(local + OFFSET);
    // Сверились — дальше обычным шагом.
    await vi.advanceTimersByTimeAsync(CLOCK_RETRY_MS);
    expect(fetchTime).toHaveBeenCalledTimes(14);
    await vi.advanceTimersByTimeAsync(CLOCK_REFRESH_MS - CLOCK_RETRY_MS);
    expect(fetchTime).toHaveBeenCalledTimes(21);
    clock.dispose();
  });

  it('неудачная серия прежнее смещение не стирает', async () => {
    let down = false;
    const fetchTime = service(() => ({ fail: down }));
    const clock = new ServerClock(fetchTime, () => local);
    const heard = vi.fn();
    clock.start();
    await settle();
    const synced = clock.state.get();
    clock.state.subscribe(heard);
    down = true;
    await vi.advanceTimersByTimeAsync(CLOCK_REFRESH_MS);
    expect(fetchTime).toHaveBeenCalledTimes(14);
    expect(clock.state.get()).toBe(synced);
    expect(heard).not.toHaveBeenCalled();
    expect(clock.now()).toBe(local + OFFSET);
    down = false;
    await vi.advanceTimersByTimeAsync(CLOCK_RETRY_MS);
    expect(fetchTime).toHaveBeenCalledTimes(21);
    expect(clock.state.get()).not.toBe(synced);
    clock.dispose();
  });

  it('ответ без числа — не проба', async () => {
    const fetchTime = vi.fn(async () => {
      local += 20;
      return { now: undefined as unknown as number };
    });
    const clock = new ServerClock(fetchTime, () => local);
    clock.start();
    await settle();
    expect(fetchTime).toHaveBeenCalledTimes(7);
    expect(clock.now()).toBeNull();
    clock.dispose();
  });

  it('dispose — таймеров нет, вкладка серию больше не будит', async () => {
    const fetchTime = service();
    const clock = new ServerClock(fetchTime, () => local);
    clock.start();
    await settle();
    expect(vi.getTimerCount()).toBe(1);
    clock.dispose();
    expect(vi.getTimerCount()).toBe(0);
    visibility('visible');
    await vi.advanceTimersByTimeAsync(CLOCK_REFRESH_MS * 2);
    expect(fetchTime).toHaveBeenCalledTimes(7);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('dispose посреди серии — серия обрывается: ни новых запросов, ни состояния, ни таймера', async () => {
    const answers: (() => void)[] = [];
    const fetchTime = vi.fn(
      () => new Promise<{ now: number }>((resolve) => answers.push(() => resolve({ now: local + OFFSET }))),
    );
    const clock = new ServerClock(fetchTime, () => local);
    clock.start();
    await settle();
    answers[0]!();
    await settle();
    expect(fetchTime).toHaveBeenCalledTimes(2);
    clock.dispose();
    answers[1]!();
    await settle();
    expect(fetchTime).toHaveBeenCalledTimes(2);
    expect(clock.state.get()).toBeNull();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('после dispose часы можно запустить снова; оборванная серия новой не мешает', async () => {
    const answers: (() => void)[] = [];
    const slow = vi.fn(
      () => new Promise<{ now: number }>((resolve) => answers.push(() => resolve({ now: local + 1 }))),
    );
    let fetchTime: () => Promise<{ now: number }> = slow;
    const clock = new ServerClock(
      () => fetchTime(),
      () => local,
    );
    clock.start();
    await settle();
    clock.dispose();
    const fast = service();
    fetchTime = fast;
    clock.start();
    await settle();
    expect(fast).toHaveBeenCalledTimes(7);
    answers[0]!();
    await settle();
    expect(slow).toHaveBeenCalledTimes(1);
    expect(clock.state.get()?.offset).toBe(OFFSET);
    expect(vi.getTimerCount()).toBe(1);
    clock.dispose();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('без подстановок спрашивает службу времени и считает по монотонным часам страницы', async () => {
    const fetch = vi.fn(
      async (_input: RequestInfo | URL, _init?: RequestInit) =>
        new Response(JSON.stringify({ now: performance.timeOrigin + performance.now() + OFFSET }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
    );
    vi.stubGlobal('fetch', fetch);
    const clock = new ServerClock();
    clock.start();
    await settle();
    expect(fetch).toHaveBeenCalledTimes(7);
    expect(fetch.mock.calls.every(([url]) => url === '/api/v1/services/time')).toBe(true);
    const now = clock.now()!;
    expect(Math.abs(now - (performance.timeOrigin + performance.now() + OFFSET))).toBeLessThan(1000);
    clock.dispose();
  });
});
