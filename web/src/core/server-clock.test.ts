import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  CLOCK_KEEP_MS,
  CLOCK_REFRESH_MS,
  CLOCK_RETRY_MS,
  CLOCK_SAMPLES,
  CLOCK_VISIBLE_MIN_MS,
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
  /** Они же — монотонные и системные часы: идут вместе, машина не спит (кроме тестов сна). */
  const awake = () => local;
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
    const clock = new ServerClock(service(), awake, awake);
    expect(clock.now()).toBeNull();
    expect(clock.state.get()).toBeNull();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('start — ровно семь запросов подряд, и время сервера — местное плюс смещение', async () => {
    const fetchTime = service();
    const clock = new ServerClock(fetchTime, awake, awake);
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
    const clock = new ServerClock(fetchTime, awake, awake);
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
    const clock = new ServerClock(fetchTime, awake, awake);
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
    const clock = new ServerClock(fetchTime, awake, awake);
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
    const clock = new ServerClock(fetchTime, awake, awake);
    clock.start();
    await settle();
    local += CLOCK_VISIBLE_MIN_MS + 1;
    visibility('hidden');
    await settle();
    expect(fetchTime).toHaveBeenCalledTimes(7);
    visibility('visible');
    await settle();
    expect(fetchTime).toHaveBeenCalledTimes(14);
    clock.dispose();
  });

  it('вкладка вернулась раньше чем через полминуты после сверки — серии нет', async () => {
    const fetchTime = service();
    const clock = new ServerClock(fetchTime, awake, awake);
    clock.start();
    await settle();
    expect(CLOCK_VISIBLE_MIN_MS).toBe(30_000);
    local += CLOCK_VISIBLE_MIN_MS;
    visibility('visible');
    await settle();
    expect(fetchTime).toHaveBeenCalledTimes(7);
    local += 1;
    visibility('visible');
    await settle();
    expect(fetchTime).toHaveBeenCalledTimes(14);
    // Отсчёт — от последней сверки, а не от первой.
    local += CLOCK_VISIBLE_MIN_MS - 1000;
    visibility('visible');
    await settle();
    expect(fetchTime).toHaveBeenCalledTimes(14);
    clock.dispose();
  });

  it('сверки ещё не было — вкладка будит серию сразу', async () => {
    let down = true;
    const fetchTime = service(() => ({ fail: down }));
    const clock = new ServerClock(fetchTime, awake, awake);
    clock.start();
    await settle();
    expect(clock.now()).toBeNull();
    down = false;
    visibility('visible');
    await settle();
    expect(fetchTime).toHaveBeenCalledTimes(14);
    expect(clock.now()).toBe(local + OFFSET);
    clock.dispose();
  });

  it('серия по возврату вкладки отодвигает плановую: таймер один, пять минут — от последней сверки', async () => {
    const fetchTime = service();
    const clock = new ServerClock(fetchTime, awake, awake);
    clock.start();
    await settle();
    await vi.advanceTimersByTimeAsync(120_000);
    local += 120_000;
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
    const clock = new ServerClock(fetchTime, awake, awake);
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
    const clock = new ServerClock(fetchTime, awake, awake);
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
    const clock = new ServerClock(fetchTime, awake, awake);
    clock.start();
    await settle();
    expect(fetchTime).toHaveBeenCalledTimes(7);
    expect(clock.state.get()).toEqual({ offset: OFFSET, rtt: 20, at: local });
    clock.dispose();
  });

  it('одна проба-выброс в серии смещение не сдвигает', async () => {
    const fetchTime = service((call) => (call === 2 ? { rtt: 900, skew: -400 } : { rtt: 20 + call }));
    const clock = new ServerClock(fetchTime, awake, awake);
    clock.start();
    await settle();
    expect(clock.state.get()).toMatchObject({ offset: OFFSET, rtt: 20 });
    clock.dispose();
  });

  it('удались меньше трёх — времени по-прежнему нет, повтор через полминуты, а не через пять минут', async () => {
    const fetchTime = service((call) => ({ fail: call < 5 }));
    const clock = new ServerClock(fetchTime, awake, awake);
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

  /*
    Часы только для иглы трека (плеера с устройства у слушателя нет): точность до долей секунды ей не нужна, а
    сверяются все люди встречи. Неудача — следующая серия по сроку, а не через полминуты; возврат вкладки серию
    не будит. Плееру — как прежде.
  */
  describe('часы только для иглы', () => {
    it('отказы службы — повтор через пять минут, а не через полминуты', async () => {
      const fetchTime = service(() => ({ fail: true }));
      const clock = new ServerClock(fetchTime, awake, awake);
      clock.start('needle');
      await settle();
      expect(fetchTime).toHaveBeenCalledTimes(7);
      await vi.advanceTimersByTimeAsync(CLOCK_RETRY_MS);
      expect(fetchTime).toHaveBeenCalledTimes(7);
      await vi.advanceTimersByTimeAsync(CLOCK_REFRESH_MS - CLOCK_RETRY_MS);
      expect(fetchTime).toHaveBeenCalledTimes(14);
      // За час отказов — 12 серий, а не 120.
      await vi.advanceTimersByTimeAsync(3_600_000 - CLOCK_REFRESH_MS);
      expect(fetchTime).toHaveBeenCalledTimes(7 * 13);
      clock.dispose();
    });

    it('вкладка вернулась — серии нет: ни после сверки, ни после неудачи', async () => {
      let down = false;
      const fetchTime = service(() => ({ fail: down }));
      const clock = new ServerClock(fetchTime, awake, awake);
      clock.start('needle');
      await settle();
      expect(fetchTime).toHaveBeenCalledTimes(7);
      local += CLOCK_VISIBLE_MIN_MS + 1;
      visibility('hidden');
      visibility('visible');
      await settle();
      expect(fetchTime).toHaveBeenCalledTimes(7);
      down = true;
      await vi.advanceTimersByTimeAsync(CLOCK_REFRESH_MS);
      expect(fetchTime).toHaveBeenCalledTimes(14);
      local += CLOCK_VISIBLE_MIN_MS + 1;
      visibility('hidden');
      visibility('visible');
      await settle();
      expect(fetchTime).toHaveBeenCalledTimes(14);
      clock.dispose();
    });

    it('плееру — как прежде: неудача — через полминуты, вкладка будит серию', async () => {
      const fetchTime = service((call) => ({ fail: call < 7 }));
      const clock = new ServerClock(fetchTime, awake, awake);
      clock.start('player');
      await settle();
      await vi.advanceTimersByTimeAsync(CLOCK_RETRY_MS);
      expect(fetchTime).toHaveBeenCalledTimes(14);
      local += CLOCK_VISIBLE_MIN_MS + 1;
      visibility('hidden');
      visibility('visible');
      await settle();
      expect(fetchTime).toHaveBeenCalledTimes(21);
      clock.dispose();
    });
  });

  /*
    Сон машины: монотонные часы страницы во сне могут стоять, системные — идут, и время службы по прежнему смещению
    отстаёт на весь сон. Плеер с устройства это замечает сам (`music-player.ts`, `watchClocks`), а у слушателя без
    него часы держат иглу — по ним она показывала бы место минутной давности до следующей серии через пять минут.
  */
  describe('сон машины', () => {
    /** Служба, чьи часы шли и во сне: `asleep.ms` — сколько машина спала. */
    const sleepy = () => {
      const asleep = { ms: 0 };
      let down = false;
      const fetchTime = vi.fn(async () => {
        const sentAt = local;
        local += 20;
        if (down) throw new Error('offline');
        return { now: sentAt + 10 + OFFSET + asleep.ms };
      });
      const wall = () => local + 5_000 + asleep.ms;
      return { asleep, fetchTime, wall, offline: (value: boolean) => (down = value) };
    };

    it('системные часы ушли от монотонных больше чем на секунду — времени нет, сверка сразу; удалась — время снова', async () => {
      const { asleep, fetchTime, wall } = sleepy();
      const clock = new ServerClock(fetchTime, awake, wall);
      clock.start('needle');
      await settle();
      expect(clock.now()).toBe(local + OFFSET);
      // Идут вместе — не сон, сколько бы ни прошло; расхождение до секунды — тоже.
      local += 120_000;
      expect(clock.now()).toBe(local + OFFSET);
      asleep.ms = 1000;
      expect(clock.now()).toBe(local + OFFSET);
      expect(fetchTime).toHaveBeenCalledTimes(7);
      asleep.ms = 60_000;
      expect(clock.now()).toBeNull();
      // Серия одна, сколько бы раз ни спросили время.
      expect(clock.now()).toBeNull();
      expect(fetchTime).toHaveBeenCalledTimes(8);
      await settle();
      expect(fetchTime).toHaveBeenCalledTimes(14);
      expect(clock.now()).toBe(local + OFFSET + 60_000);
      clock.dispose();
    });

    it('сверка после сна не удалась — времени нет до удачной; повтор — по сроку, а не на каждый вопрос', async () => {
      const { asleep, fetchTime, wall, offline } = sleepy();
      const clock = new ServerClock(fetchTime, awake, wall);
      clock.start('needle');
      await settle();
      offline(true);
      asleep.ms = 60_000;
      expect(clock.now()).toBeNull();
      await settle();
      expect(fetchTime).toHaveBeenCalledTimes(14);
      for (let i = 0; i < 10; i++) expect(clock.now()).toBeNull();
      await settle();
      expect(fetchTime).toHaveBeenCalledTimes(14);
      offline(false);
      await vi.advanceTimersByTimeAsync(CLOCK_REFRESH_MS);
      expect(fetchTime).toHaveBeenCalledTimes(21);
      expect(clock.now()).toBe(local + OFFSET + 60_000);
      clock.dispose();
    });

    /*
      Машина уснула посреди серии: пробы до сна и после дают смещения, разошедшиеся на весь сон, а оборот у пробы
      через сон по монотонным часам мал — лучшей могла стать проба до сна. Принять её значило бы запомнить новое
      расхождение часов со старым смещением: время врало бы на весь сон, а сон больше не замечался бы.
    */
    it('уснула посреди серии — оценка не принимается, а следующая серия идёт сразу', async () => {
      const { asleep, fetchTime, wall } = sleepy();
      const clock = new ServerClock(fetchTime, awake, wall);
      clock.start('player');
      await settle();
      const first = clock.state.get();
      fetchTime.mockImplementationOnce(async () => {
        const sentAt = local;
        local += 5;
        return { now: sentAt + 2.5 + OFFSET };
      });
      fetchTime.mockImplementationOnce(async () => {
        asleep.ms = 60_000;
        local += 20;
        return { now: local - 10 + OFFSET + asleep.ms };
      });
      await expect(clock.resync()).resolves.toBe(false);
      expect(clock.state.get()).toBe(first);
      expect(clock.now()).toBeNull();
      await settle();
      expect(fetchTime).toHaveBeenCalledTimes(21);
      expect(clock.now()).toBe(local + OFFSET + 60_000);
      clock.dispose();
    });

    it('плееру — так же: его «сверься сейчас» и сверка по сну — одна серия', async () => {
      const { asleep, fetchTime, wall } = sleepy();
      const clock = new ServerClock(fetchTime, awake, wall);
      clock.start('player');
      await settle();
      asleep.ms = 60_000;
      expect(clock.now()).toBeNull();
      await expect(clock.resync()).resolves.toBe(true);
      expect(fetchTime).toHaveBeenCalledTimes(14);
      expect(clock.now()).toBe(local + OFFSET + 60_000);
      clock.dispose();
    });
  });

  it('неудачная серия прежнее смещение не стирает', async () => {
    let down = false;
    const fetchTime = service(() => ({ fail: down }));
    const clock = new ServerClock(fetchTime, awake, awake);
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
    const clock = new ServerClock(fetchTime, awake, awake);
    clock.start();
    await settle();
    expect(fetchTime).toHaveBeenCalledTimes(7);
    expect(clock.now()).toBeNull();
    clock.dispose();
  });

  it('dispose — таймеров нет, вкладка серию больше не будит', async () => {
    const fetchTime = service();
    const clock = new ServerClock(fetchTime, awake, awake);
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
    const clock = new ServerClock(fetchTime, awake, awake);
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
    const clock = new ServerClock(() => fetchTime(), awake, awake);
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

  describe('служба без часов', () => {
    const gone = () => Object.assign(new Error('404'), { status: 404 });

    it('404 — серия обрывается на первом ответе, повторов нет, состояние говорит об этом', async () => {
      const fetchTime = vi.fn(async (): Promise<{ now: number }> => {
        local += 20;
        throw gone();
      });
      const clock = new ServerClock(fetchTime, awake, awake);
      const heard = vi.fn();
      clock.unsupported.subscribe(heard);
      expect(clock.unsupported.get()).toBe(false);
      clock.start();
      await settle();
      expect(fetchTime).toHaveBeenCalledTimes(1);
      expect(clock.unsupported.get()).toBe(true);
      expect(heard).toHaveBeenCalledTimes(1);
      expect(clock.now()).toBeNull();
      expect(vi.getTimerCount()).toBe(0);
      await vi.advanceTimersByTimeAsync(CLOCK_REFRESH_MS * 3);
      local += CLOCK_REFRESH_MS * 3;
      visibility('visible');
      await settle();
      await expect(clock.resync()).resolves.toBe(false);
      expect(fetchTime).toHaveBeenCalledTimes(1);
      clock.dispose();
    });

    it('404 посреди серии — прежние пробы не в счёт, времени нет', async () => {
      let call = 0;
      const fetchTime = vi.fn(async () => {
        local += 20;
        if (call++ === 4) throw gone();
        return { now: local - 10 + OFFSET };
      });
      const clock = new ServerClock(fetchTime, awake, awake);
      clock.start();
      await settle();
      expect(fetchTime).toHaveBeenCalledTimes(5);
      expect(clock.unsupported.get()).toBe(true);
      expect(clock.state.get()).toBeNull();
      expect(clock.now()).toBeNull();
      clock.dispose();
    });

    it('служба откатилась на прежнюю посреди встречи — времени больше нет', async () => {
      let old = false;
      const fetchTime = vi.fn(async () => {
        local += 20;
        if (old) throw gone();
        return { now: local - 10 + OFFSET };
      });
      const clock = new ServerClock(fetchTime, awake, awake);
      clock.start();
      await settle();
      expect(clock.now()).toBe(local + OFFSET);
      old = true;
      await vi.advanceTimersByTimeAsync(CLOCK_REFRESH_MS);
      expect(clock.unsupported.get()).toBe(true);
      expect(clock.now()).toBeNull();
      expect(vi.getTimerCount()).toBe(0);
      clock.dispose();
    });

    it('другие отказы — не признак: повтор через полминуты, как прежде', async () => {
      for (const status of [500, 502, 403, undefined]) {
        const fetchTime = vi.fn(async (): Promise<{ now: number }> => {
          local += 20;
          throw Object.assign(new Error('fail'), { status });
        });
        const clock = new ServerClock(fetchTime, awake, awake);
        clock.start();
        await settle();
        expect(fetchTime).toHaveBeenCalledTimes(7);
        expect(clock.unsupported.get()).toBe(false);
        await vi.advanceTimersByTimeAsync(CLOCK_RETRY_MS);
        expect(fetchTime).toHaveBeenCalledTimes(14);
        clock.dispose();
      }
    });

    it('новый запуск часов спрашивает службу заново', async () => {
      let old = true;
      const fetchTime = vi.fn(async () => {
        local += 20;
        if (old) throw gone();
        return { now: local - 10 + OFFSET };
      });
      const clock = new ServerClock(fetchTime, awake, awake);
      clock.start();
      await settle();
      expect(clock.unsupported.get()).toBe(true);
      clock.dispose();
      old = false;
      clock.start();
      await settle();
      expect(clock.unsupported.get()).toBe(false);
      expect(clock.now()).toBe(local + OFFSET);
      clock.dispose();
    });
  });

  describe('новая оценка против прежней', () => {
    /** Служба с задаваемым оборотом и перекосом ответа: перекос — ошибка оценки, а не часов. */
    const tunable = () => {
      const net = { rtt: 20, skew: 0, shift: 0 };
      const fetchTime = vi.fn(async () => {
        const sentAt = local;
        local += net.rtt;
        return { now: sentAt + net.rtt / 2 + OFFSET + net.skew + net.shift };
      });
      return { net, fetchTime };
    };

    it('оборот заметно хуже, прежняя моложе десяти минут — прежняя остаётся, подписчиков не будят', async () => {
      const { net, fetchTime } = tunable();
      const clock = new ServerClock(fetchTime, awake, awake);
      clock.start();
      await settle();
      const first = clock.state.get();
      expect(first).toMatchObject({ offset: OFFSET, rtt: 20 });
      const heard = vi.fn();
      clock.state.subscribe(heard);
      // 2 · 20 + 10 = 50: оборот 51 — «заметно хуже»; перекос 20 мс укладывается в погрешности обеих оценок.
      Object.assign(net, { rtt: 51, skew: 20 });
      await vi.advanceTimersByTimeAsync(CLOCK_REFRESH_MS);
      expect(fetchTime).toHaveBeenCalledTimes(14);
      expect(clock.state.get()).toBe(first);
      expect(heard).not.toHaveBeenCalled();
      // Сверка состоялась: следующая — обычным шагом, а не через полминуты.
      await vi.advanceTimersByTimeAsync(CLOCK_RETRY_MS);
      expect(fetchTime).toHaveBeenCalledTimes(14);
      clock.dispose();
    });

    it('ровно на границе (2·rtt + 10) — новая принимается', async () => {
      const { net, fetchTime } = tunable();
      const clock = new ServerClock(fetchTime, awake, awake);
      clock.start();
      await settle();
      Object.assign(net, { rtt: 50, skew: 20 });
      await vi.advanceTimersByTimeAsync(CLOCK_REFRESH_MS);
      expect(clock.state.get()).toMatchObject({ offset: OFFSET + 20, rtt: 50 });
      clock.dispose();
    });

    it('прежней десять минут — новая принимается и с худшим оборотом', async () => {
      const { net, fetchTime } = tunable();
      const clock = new ServerClock(fetchTime, awake, awake);
      clock.start();
      await settle();
      expect(CLOCK_KEEP_MS).toBe(600_000);
      Object.assign(net, { rtt: 200, skew: 20 });
      await vi.advanceTimersByTimeAsync(CLOCK_REFRESH_MS);
      expect(clock.state.get()).toMatchObject({ rtt: 20 });
      local += CLOCK_KEEP_MS;
      await vi.advanceTimersByTimeAsync(CLOCK_REFRESH_MS);
      expect(clock.state.get()).toMatchObject({ offset: OFFSET + 20, rtt: 200 });
      clock.dispose();
    });

    it('оценки противоречат друг другу сильнее своих погрешностей — часы ушли, верна новая', async () => {
      const { net, fetchTime } = tunable();
      const clock = new ServerClock(fetchTime, awake, awake);
      clock.start();
      await settle();
      // Машина спала минуту, монотонные часы стояли: смещение выросло на минуту, а сеть после сна хуже.
      Object.assign(net, { rtt: 300, shift: 60_000 });
      await expect(clock.resync()).resolves.toBe(true);
      expect(clock.state.get()).toMatchObject({ offset: OFFSET + 60_000, rtt: 300 });
      expect(clock.now()).toBe(local + OFFSET + 60_000);
      clock.dispose();
    });
  });

  describe('сверься сейчас', () => {
    it('серия сразу, не дожидаясь срока и полуминуты после прошлой', async () => {
      const fetchTime = service();
      const clock = new ServerClock(fetchTime, awake, awake);
      clock.start();
      await settle();
      await expect(clock.resync()).resolves.toBe(true);
      expect(fetchTime).toHaveBeenCalledTimes(14);
      // Плановая отсчитывается от этой сверки, таймер по-прежнему один.
      expect(vi.getTimerCount()).toBe(1);
      await vi.advanceTimersByTimeAsync(CLOCK_REFRESH_MS - 1);
      expect(fetchTime).toHaveBeenCalledTimes(14);
      await vi.advanceTimersByTimeAsync(1);
      expect(fetchTime).toHaveBeenCalledTimes(21);
      clock.dispose();
    });

    it('серия уже идёт — ответ тот же, второй серии нет', async () => {
      const answers: (() => void)[] = [];
      const fetchTime = vi.fn(
        () => new Promise<{ now: number }>((resolve) => answers.push(() => resolve({ now: local + OFFSET }))),
      );
      const clock = new ServerClock(fetchTime, awake, awake);
      clock.start();
      const done = vi.fn();
      void clock.resync().then(done);
      void clock.resync().then(done);
      for (let i = 0; i < 7; i++) {
        await settle();
        expect(done).not.toHaveBeenCalled();
        answers[i]!();
      }
      await settle();
      expect(fetchTime).toHaveBeenCalledTimes(7);
      expect(done.mock.calls).toEqual([[true], [true]]);
      clock.dispose();
    });

    it('сверка не удалась — ответ «нет», прежнее смещение на месте', async () => {
      let down = false;
      const fetchTime = service(() => ({ fail: down }));
      const clock = new ServerClock(fetchTime, awake, awake);
      clock.start();
      await settle();
      down = true;
      await expect(clock.resync()).resolves.toBe(false);
      expect(clock.now()).toBe(local + OFFSET);
      clock.dispose();
    });

    it('часы не запущены — запросов нет', async () => {
      const fetchTime = service();
      const clock = new ServerClock(fetchTime, awake, awake);
      await expect(clock.resync()).resolves.toBe(false);
      clock.start();
      await settle();
      clock.dispose();
      await expect(clock.resync()).resolves.toBe(false);
      expect(fetchTime).toHaveBeenCalledTimes(7);
      expect(vi.getTimerCount()).toBe(0);
    });

    it('оборванная серия отвечает «нет»', async () => {
      const answers: (() => void)[] = [];
      const fetchTime = vi.fn(
        () => new Promise<{ now: number }>((resolve) => answers.push(() => resolve({ now: local + OFFSET }))),
      );
      const clock = new ServerClock(fetchTime, awake, awake);
      clock.start();
      const asked = clock.resync();
      await settle();
      clock.dispose();
      answers[0]!();
      await expect(asked).resolves.toBe(false);
    });
  });

  it('подписчик бросил исключение — серия закрыта, таймер стоит, следующая сверка идёт', async () => {
    const fetchTime = service();
    const clock = new ServerClock(fetchTime, awake, awake);
    clock.start();
    await settle();
    const stop = clock.state.subscribe(() => {
      throw new Error('subscriber');
    });
    await expect(clock.resync()).rejects.toThrow('subscriber');
    expect(fetchTime).toHaveBeenCalledTimes(14);
    expect(vi.getTimerCount()).toBe(1);
    stop();
    // Не застряли в «серия идёт»: и плановая сверка, и просьба работают.
    await vi.advanceTimersByTimeAsync(CLOCK_REFRESH_MS);
    expect(fetchTime).toHaveBeenCalledTimes(21);
    await expect(clock.resync()).resolves.toBe(true);
    expect(fetchTime).toHaveBeenCalledTimes(28);
    clock.dispose();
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
