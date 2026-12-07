import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MUSIC_GAP_MS, MUSIC_LOST_MS, MUSIC_POLL_MS, MUSIC_WAIT_S, MusicFeed } from './music-feed';
import type { MusicState } from './services';

/*
  Лента музыки встречи: одно состояние на встречу для плеера и экрана, долгим опросом службы. Плееру
  нужен источник, который не зависит от того, смонтирован ли мини-плеер (Review Focus 5 плана музыки).
*/

type Wait = { after: number; seconds: number; signal: AbortSignal };
interface Call {
  wait: Wait | undefined;
  at: number;
  resolve: (state: MusicState) => void;
  reject: (error: unknown) => void;
}

function service() {
  const calls: Call[] = [];
  const api = {
    state: vi.fn(
      (wait?: Wait) =>
        new Promise<MusicState>((resolve, reject) => calls.push({ wait, at: Date.now(), resolve, reject })),
    ),
  };
  return { api, calls };
}

/** Состояние новой службы (с ключом `clock`); `legacy` — службы постарше, без него. */
function state(revision: number, extra: Partial<MusicState> = {}, legacy = false): MusicState {
  const value: MusicState = {
    roomId: 'room',
    enabled: true,
    paused: false,
    position: 0,
    revision,
    status: 'playing',
    error: null,
    participantId: 'bot',
    repeat: false,
    queue: [],
    clock: null,
    ...extra,
  };
  if (legacy) delete value.clock;
  return value;
}

const flush = () => vi.advanceTimersByTimeAsync(0);
/** Ответ принят: следующий запрос — не раньше {@link MUSIC_GAP_MS} от начала прежнего. */
const answered = () => vi.advanceTimersByTimeAsync(MUSIC_GAP_MS);

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

describe('лента музыки', () => {
  it('первый запрос — сразу, дальше долгий опрос несёт ревизию', async () => {
    const { api, calls } = service();
    const feed = new MusicFeed(api);
    feed.setPresent(true);
    expect(calls).toHaveLength(1);
    // Состояния ещё нет: служба отвечает сразу, а не ждёт смены.
    expect(calls[0]!.wait).toMatchObject({ seconds: 0 });
    calls[0]!.resolve(state(4));
    await answered();
    expect(feed.state.get()?.revision).toBe(4);
    expect(calls).toHaveLength(2);
    expect(calls[1]!.wait).toEqual({ after: 4, seconds: MUSIC_WAIT_S, signal: expect.any(AbortSignal) });
    expect(calls[1]!.wait!.signal.aborted).toBe(false);
    feed.dispose();
  });

  it('долгий опрос, отстоявший срок той же ревизией, сразу встаёт снова', async () => {
    const { api, calls } = service();
    const feed = new MusicFeed(api);
    feed.accept(state(4));
    feed.setPresent(true);
    expect(calls[0]!.wait).toMatchObject({ after: 4, seconds: MUSIC_WAIT_S });
    await vi.advanceTimersByTimeAsync(MUSIC_WAIT_S * 1000);
    const answer = state(4, { clock: null });
    calls[0]!.resolve(answer);
    await flush();
    expect(calls).toHaveLength(2);
    expect(calls[1]!.wait).toMatchObject({ after: 4 });
    // Ответ той же ревизии всё равно принят: в нём может быть новый адрес с пропуском.
    expect(feed.state.get()).toBe(answer);
    feed.dispose();
  });

  it('старое состояние не затирает новое', async () => {
    const { api, calls } = service();
    const feed = new MusicFeed(api);
    feed.setPresent(true);
    calls[0]!.resolve(state(4));
    await answered();
    // Ответ команды обогнал ответ опроса.
    feed.accept(state(6));
    calls[1]!.resolve(state(5));
    await answered();
    expect(feed.state.get()?.revision).toBe(6);
    expect(calls[2]!.wait).toMatchObject({ after: 6 });
    // Команда с ревизией меньше текущей тоже не принимается; равная — принимается.
    feed.accept(state(5));
    expect(feed.state.get()?.revision).toBe(6);
    const same = state(6, { position: 1 });
    feed.accept(same);
    expect(feed.state.get()).toBe(same);
    feed.dispose();
  });

  it('ответ опроса с ревизией ниже его after — служба начала счёт заново: принимается', async () => {
    const { api, calls } = service();
    const feed = new MusicFeed(api);
    feed.accept(state(40));
    feed.setPresent(true);
    expect(calls[0]!.wait).toMatchObject({ after: 40 });
    calls[0]!.resolve(state(2));
    await answered();
    expect(feed.state.get()?.revision).toBe(2);
    expect(calls[1]!.wait).toMatchObject({ after: 2 });
    feed.dispose();
  });

  /*
    Служба забывает выключенную пустую музыку комнаты (уборка) и заводит её заново с ревизии 0: ответ «включить»
    приходит с ревизией меньше той, что лента видела. Он не ждёт ответа ленты — иначе экран так и показывал бы
    «Включить музыку». Сброс — только ответ включения: устаревший ответ другой команды («пауза» перед чужим
    «выключить») вернул бы на экран плеер, а другой трек — прежний трек.
  */
  it('ответ включения музыки принимается и с ревизией меньше текущей — служба начала счёт заново', () => {
    const { api } = service();
    const feed = new MusicFeed(api);
    feed.accept(state(57, { enabled: false, status: 'disabled' }));
    // Устаревший ответ, где музыка тоже выключена, — не сброс.
    feed.accept(state(50, { enabled: false, status: 'disabled' }), { enabling: true });
    expect(feed.state.get()?.revision).toBe(57);
    // Устаревший ответ другой команды, где музыка ещё включена, — не сброс.
    feed.accept(state(40, { paused: true, status: 'paused' }));
    expect(feed.state.get()?.revision).toBe(57);
    const enabled = state(2, { status: 'connecting' });
    feed.accept(enabled, { enabling: true });
    expect(feed.state.get()).toBe(enabled);
    // Включённая уже музыка: устаревший ответ (другой трек, меньшая ревизия) не принимается.
    const track = { trackId: 'b', position: 0, anchor: 1, paused: false, url: null, next: null };
    feed.accept(state(9, { clock: track }));
    feed.accept(state(8, { clock: { ...track, trackId: 'a' } }));
    expect(feed.state.get()?.revision).toBe(9);
    feed.accept(state(7, { enabled: false, status: 'disabled' }));
    expect(feed.state.get()?.revision).toBe(9);
    feed.dispose();
  });

  it('быстрый ответ без новой ревизии — следующий запрос не раньше MUSIC_POLL_MS', async () => {
    const { api, calls } = service();
    const feed = new MusicFeed(api);
    feed.accept(state(4));
    feed.setPresent(true);
    calls[0]!.resolve(state(4));
    await flush();
    await vi.advanceTimersByTimeAsync(MUSIC_POLL_MS - 100);
    expect(calls).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(100);
    expect(calls).toHaveLength(2);
    feed.dispose();
  });

  it('системные часы перевели посреди запроса — паузы по монотонному времени: ни 12 с тишины, ни запроса без паузы', async () => {
    for (const shift of [-10_000, 10_000]) {
      const { api, calls } = service();
      const feed = new MusicFeed(api);
      feed.accept(state(4));
      feed.setPresent(true);
      vi.setSystemTime(Date.now() + shift);
      calls[0]!.resolve(state(4));
      await flush();
      await vi.advanceTimersByTimeAsync(MUSIC_POLL_MS - 1);
      expect(calls).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(calls).toHaveLength(2);
      feed.dispose();
    }
  });

  it('служба отвечает новыми ревизиями залпом — запросы не чаще раза в MUSIC_GAP_MS', async () => {
    expect(MUSIC_GAP_MS).toBe(250);
    const { api, calls } = service();
    const feed = new MusicFeed(api);
    const start = Date.now();
    feed.setPresent(true);
    for (let i = 0; i < 4; i++) {
      calls[i]!.resolve(state(10 + i));
      await vi.advanceTimersByTimeAsync(MUSIC_GAP_MS);
    }
    expect(calls.map((call) => call.at - start)).toEqual([0, 250, 500, 750, 1000]);
    // Ответ, шедший дольше, следующий запрос не задерживает.
    await vi.advanceTimersByTimeAsync(400);
    calls[4]!.resolve(state(20));
    await flush();
    expect(calls[5]!.at - start).toBe(1400);
    feed.dispose();
  });

  it('служба без часов (нет ключа clock) параметров опроса не знает — не чаще MUSIC_POLL_MS и при новых ревизиях', async () => {
    const { api, calls } = service();
    const feed = new MusicFeed(api);
    feed.setPresent(true);
    for (let i = 0; i < 4; i++) {
      calls[i]!.resolve(state(10 + i, {}, true));
      await flush();
      expect(feed.state.get()?.revision).toBe(10 + i);
      await vi.advanceTimersByTimeAsync(MUSIC_POLL_MS - 1);
      expect(calls).toHaveLength(i + 1);
      await vi.advanceTimersByTimeAsync(1);
      expect(calls).toHaveLength(i + 2);
    }
    feed.dispose();
  });

  it('ошибки — с паузой 1, 2, 4, 8 с; 15 с без ответа — лента не жива; первый ответ возвращает всё', async () => {
    const { api, calls } = service();
    const feed = new MusicFeed(api);
    const start = Date.now();
    feed.setPresent(true);
    expect(feed.failed.get()).toBe(false);
    const pauses = [1000, 2000, 4000];
    for (let i = 0; i < 3; i++) {
      calls[i]!.reject(new TypeError('offline'));
      await flush();
      expect(feed.failed.get()).toBe(true);
      await vi.advanceTimersByTimeAsync(pauses[i]! - 1);
      expect(calls).toHaveLength(i + 1);
      await vi.advanceTimersByTimeAsync(1);
      expect(calls).toHaveLength(i + 2);
    }
    expect(calls.map((call) => call.at - start)).toEqual([0, 1000, 3000, 7000]);
    // Неудачи идут: следующая пауза — 8 с, и дальше не растёт.
    calls[3]!.reject(new DOMException('timeout', 'TimeoutError'));
    await vi.advanceTimersByTimeAsync(MUSIC_LOST_MS - 1 - (Date.now() - start));
    expect(feed.alive.get()).toBe(true);
    await vi.advanceTimersByTimeAsync(1);
    expect(feed.alive.get()).toBe(false);
    expect(calls.map((call) => call.at - start)).toEqual([0, 1000, 3000, 7000, 15000]);
    calls[4]!.reject(new TypeError('offline'));
    await vi.advanceTimersByTimeAsync(8000);
    expect(calls.at(-1)!.at - start).toBe(23000);
    calls.at(-1)!.resolve(state(7));
    await answered();
    expect(feed.failed.get()).toBe(false);
    expect(feed.alive.get()).toBe(true);
    expect(feed.state.get()?.revision).toBe(7);
    expect(calls.at(-1)!.wait).toMatchObject({ after: 7, seconds: MUSIC_WAIT_S });
    feed.dispose();
  });

  it('после удачи пауза ошибок начинается с секунды, а «не жива» отсчитывается от новой первой неудачи', async () => {
    const { api, calls } = service();
    const feed = new MusicFeed(api);
    feed.setPresent(true);
    calls[0]!.reject(new TypeError('offline'));
    await vi.advanceTimersByTimeAsync(1000);
    calls[1]!.resolve(state(3));
    await answered();
    const at = Date.now();
    calls[2]!.reject(new TypeError('offline'));
    await flush();
    await vi.advanceTimersByTimeAsync(1000);
    expect(calls[3]!.at - at).toBe(1000);
    await vi.advanceTimersByTimeAsync(MUSIC_LOST_MS - 1000 - 1);
    expect(feed.alive.get()).toBe(true);
    feed.dispose();
  });

  it('неудачи подряд видны счётом: «повторить» его не обнуляет, ответ и остановка — обнуляют', async () => {
    const { api, calls } = service();
    const feed = new MusicFeed(api);
    feed.setPresent(true);
    expect(feed.misses.get()).toBe(0);
    calls[0]!.reject(new TypeError('offline'));
    await flush();
    expect(feed.misses.get()).toBe(1);
    // «Повторить» спрашивает сразу, но служба от этого не ожила.
    feed.refresh();
    calls[1]!.reject(new TypeError('offline'));
    await flush();
    expect(feed.misses.get()).toBe(2);
    await vi.advanceTimersByTimeAsync(1000);
    calls[2]!.resolve(state(4));
    await flush();
    expect(feed.misses.get()).toBe(0);
    await answered();
    calls[3]!.reject(new TypeError('offline'));
    await flush();
    expect(feed.misses.get()).toBe(1);
    feed.setPresent(false);
    expect(feed.misses.get()).toBe(0);
    feed.dispose();
  });

  it('остановка забывает неудачи: снова нужная лента начинает с чистого листа', async () => {
    const { api, calls } = service();
    const feed = new MusicFeed(api);
    feed.setPresent(true);
    calls[0]!.reject(new TypeError('offline'));
    await vi.advanceTimersByTimeAsync(1000);
    calls[1]!.reject(new TypeError('offline'));
    await vi.advanceTimersByTimeAsync(MUSIC_LOST_MS);
    expect(feed.alive.get()).toBe(false);
    feed.setPresent(false);
    expect(feed.failed.get()).toBe(false);
    expect(feed.alive.get()).toBe(true);
    // Бот вернулся: первая неудача — пауза в секунду, а не продолжение прежнего счёта.
    feed.setPresent(true);
    const at = Date.now();
    calls.at(-1)!.reject(new TypeError('offline'));
    await vi.advanceTimersByTimeAsync(1000);
    expect(calls.at(-1)!.at - at).toBe(1000);
    feed.dispose();
  });

  it('отмена запроса своей рукой — не неудача', async () => {
    const { api, calls } = service();
    const feed = new MusicFeed(api);
    feed.setPresent(true);
    feed.setPresent(false);
    calls[0]!.reject(new DOMException('aborted', 'AbortError'));
    await flush();
    expect(feed.failed.get()).toBe(false);
    feed.dispose();
  });

  it('без бота и без экранов лента молчит; экран, который просит, её будит', async () => {
    const { api, calls } = service();
    const feed = new MusicFeed(api);
    feed.setPresent(true);
    calls[0]!.resolve(state(4));
    await answered();
    const pending = calls[1]!;
    feed.setPresent(false);
    expect(pending.wait!.signal.aborted).toBe(true);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(calls).toHaveLength(2);
    // Состояние остаётся последним.
    expect(feed.state.get()?.revision).toBe(4);
    const panel = Symbol('panel');
    const mini = Symbol('mini');
    const leavePanel = feed.want(panel);
    expect(calls).toHaveLength(3);
    expect(calls[2]!.wait).toMatchObject({ after: 4, seconds: MUSIC_WAIT_S });
    // Второй экран второго цикла не заводит.
    const leaveMini = feed.want(mini);
    feed.setPresent(true);
    feed.setPresent(false);
    expect(calls).toHaveLength(3);
    leavePanel();
    expect(calls[2]!.wait!.signal.aborted).toBe(false);
    leaveMini();
    expect(calls[2]!.wait!.signal.aborted).toBe(true);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(calls).toHaveLength(3);
    feed.dispose();
  });

  it('«повторить» во время паузы после ошибки спрашивает сразу, а идущий опрос не рвёт', async () => {
    const { api, calls } = service();
    const feed = new MusicFeed(api);
    feed.setPresent(true);
    calls[0]!.reject(new TypeError('offline'));
    await flush();
    expect(calls).toHaveLength(1);
    feed.refresh();
    expect(calls).toHaveLength(2);
    calls[1]!.resolve(state(4));
    await answered();
    const longPoll = calls[2]!;
    feed.refresh();
    expect(calls).toHaveLength(3);
    expect(longPoll.wait!.signal.aborted).toBe(false);
    feed.dispose();
  });

  /*
    Сон машины: запрос, начатый до сна, висит на мёртвом соединении до своего срока (25 с), а лента всё это время
    говорит «играет», хотя во сне музыку могли поставить на паузу. Плеер, заметив сон, просит ленту спросить службу
    сейчас (`kick`): прежний запрос обрывается, новый — с той же ревизией и без ожидания, служба отвечает сразу.
  */
  describe('спросить сейчас (после сна)', () => {
    it('обрывает висящий запрос и спрашивает сразу, без ожидания; обрыв — не неудача; дальше — долгий опрос', async () => {
      const { api, calls } = service();
      const feed = new MusicFeed(api);
      feed.setPresent(true);
      calls[0]!.resolve(state(4));
      await answered();
      const hanging = calls[1]!;
      expect(hanging.wait).toMatchObject({ after: 4, seconds: MUSIC_WAIT_S });
      const fresh = vi.fn();
      void feed.kick().then(fresh);
      expect(hanging.wait!.signal.aborted).toBe(true);
      expect(calls).toHaveLength(3);
      expect(calls[2]!.wait).toMatchObject({ after: 4, seconds: 0 });
      hanging.reject(new DOMException('aborted', 'AbortError'));
      await flush();
      expect(feed.failed.get()).toBe(false);
      expect(feed.misses.get()).toBe(0);
      expect(fresh).not.toHaveBeenCalled();
      // Во сне поставили паузу: ответ сразу с новой ревизией.
      const paused = state(5, { paused: true, status: 'paused' });
      calls[2]!.resolve(paused);
      await flush();
      expect(feed.state.get()).toBe(paused);
      expect(fresh).toHaveBeenCalledWith(true);
      // Ответ без ожидания — не признак службы без долгого опроса: следующий запрос — обычный долгий.
      await answered();
      expect(calls).toHaveLength(4);
      expect(calls[3]!.wait).toMatchObject({ after: 5, seconds: MUSIC_WAIT_S });
      feed.dispose();
    });

    it('ответ той же ревизии — тоже свежий: промис исполняется, долгий опрос встаёт через MUSIC_GAP_MS', async () => {
      const { api, calls } = service();
      const feed = new MusicFeed(api);
      feed.accept(state(4));
      feed.setPresent(true);
      const fresh = vi.fn();
      void feed.kick().then(fresh);
      calls.at(-1)!.resolve(state(4));
      await flush();
      expect(fresh).toHaveBeenCalledWith(true);
      const asked = calls.length;
      await vi.advanceTimersByTimeAsync(MUSIC_GAP_MS - 1);
      expect(calls).toHaveLength(asked);
      await vi.advanceTimersByTimeAsync(1);
      expect(calls).toHaveLength(asked + 1);
      expect(calls.at(-1)!.wait).toMatchObject({ after: 4, seconds: MUSIC_WAIT_S });
      feed.dispose();
    });

    it('ждёт паузы после неудачи — спрашивает сразу; неудача — промис ждёт следующего ответа', async () => {
      const { api, calls } = service();
      const feed = new MusicFeed(api);
      feed.accept(state(4));
      feed.setPresent(true);
      calls[0]!.reject(new TypeError('offline'));
      await flush();
      const fresh = vi.fn();
      void feed.kick().then(fresh);
      expect(calls).toHaveLength(2);
      expect(calls[1]!.wait).toMatchObject({ after: 4, seconds: 0 });
      // Сеть после сна ещё не поднялась: свежего ответа нет, лента повторяет по своему расписанию.
      calls[1]!.reject(new TypeError('offline'));
      await flush();
      expect(fresh).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(2000);
      expect(calls).toHaveLength(3);
      calls[2]!.resolve(state(4));
      await flush();
      expect(fresh).toHaveBeenCalledWith(true);
      // Пауз между повторами kick не множит: таймер — только следующий запрос.
      expect(vi.getTimerCount()).toBe(1);
      feed.dispose();
    });

    it('лента остановлена — промис ждёт её ответа, когда она снова нужна; конец встречи — false', async () => {
      const { api, calls } = service();
      const feed = new MusicFeed(api);
      const fresh = vi.fn();
      void feed.kick().then(fresh);
      expect(calls).toHaveLength(0);
      feed.setPresent(true);
      calls[0]!.resolve(state(2));
      await flush();
      expect(fresh).toHaveBeenCalledWith(true);
      const late = vi.fn();
      void feed.kick().then(late);
      feed.dispose();
      await flush();
      expect(late).toHaveBeenCalledWith(false);
      await expect(feed.kick()).resolves.toBe(false);
      expect(vi.getTimerCount()).toBe(0);
    });
  });

  /*
    Подписчик ленты (встреча → медиа → плеер) бросил исключение — это ошибка приложения: из опроса она уходит
    наружу (в браузере — `unhandledrejection`, учёт `watchFailures`), но лента идёт дальше. Иначе одна ошибка
    плеера навсегда оставила бы встречу без состояния музыки — и без паузы у этого слушателя. Ответ с таким
    подписчиком — всё равно ответ, а не неудача.
  */
  it('подписчик бросил исключение — ошибка уходит наружу, а лента идёт дальше', async () => {
    const thrown: unknown[] = [];
    const proto = MusicFeed.prototype as unknown as { poll(now?: boolean): Promise<void> };
    const poll = proto.poll;
    const spy = vi.spyOn(proto, 'poll').mockImplementation(function (this: unknown, now?: boolean) {
      return poll.call(this, now).catch((error: unknown) => void thrown.push(error));
    });
    try {
      const { api, calls } = service();
      const feed = new MusicFeed(api);
      const boom = () => {
        throw new Error('subscriber');
      };
      feed.state.subscribe(boom);
      feed.failed.subscribe(boom);
      feed.alive.subscribe(boom);
      feed.setPresent(true);
      const fresh = vi.fn();
      void feed.kick().then(fresh);
      calls.at(-1)!.resolve(state(4));
      await answered();
      expect(thrown).toEqual([new Error('subscriber')]);
      expect(feed.state.get()?.revision).toBe(4);
      expect(feed.failed.get()).toBe(false);
      expect(feed.misses.get()).toBe(0);
      expect(fresh).toHaveBeenCalledWith(true);
      expect(calls.at(-1)!.wait).toMatchObject({ after: 4, seconds: MUSIC_WAIT_S });
      // Неудача с таким подписчиком — повтор по расписанию.
      const asked = calls.length;
      calls.at(-1)!.reject(new TypeError('offline'));
      await flush();
      expect(thrown).toHaveLength(2);
      await vi.advanceTimersByTimeAsync(1000);
      expect(calls).toHaveLength(asked + 1);
      calls.at(-1)!.resolve(state(5));
      await answered();
      expect(feed.state.get()?.revision).toBe(5);
      expect(feed.failed.get()).toBe(false);
      expect(calls).toHaveLength(asked + 2);
      feed.dispose();
    } finally {
      spy.mockRestore();
    }
  });

  it('подписчик остановил ленту прямо в ответе — цикл не продолжается', async () => {
    const { api, calls } = service();
    const feed = new MusicFeed(api);
    feed.state.subscribe(() => feed.setPresent(false));
    feed.setPresent(true);
    calls[0]!.resolve(state(4));
    await vi.advanceTimersByTimeAsync(60_000);
    expect(calls).toHaveLength(1);
    expect(vi.getTimerCount()).toBe(0);
    feed.dispose();
  });

  it('подписчик закрыл ленту на неудаче — ни повтора, ни таймеров', async () => {
    const { api, calls } = service();
    const feed = new MusicFeed(api);
    feed.failed.subscribe(() => feed.dispose());
    feed.setPresent(true);
    calls[0]!.reject(new TypeError('offline'));
    await flush();
    expect(vi.getTimerCount()).toBe(0);
    // Остановка обнулила счёт неудач — неудача, на которой остановили, в него уже не идёт.
    expect(feed.misses.get()).toBe(0);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(calls).toHaveLength(1);
  });

  it('dispose отменяет запрос и не оставляет таймеров', async () => {
    const { api, calls } = service();
    const feed = new MusicFeed(api);
    feed.setPresent(true);
    calls[0]!.reject(new TypeError('offline'));
    await flush();
    // Пауза перед повтором и отсчёт «не жива» — оба таймера идут.
    expect(vi.getTimerCount()).toBe(2);
    feed.dispose();
    expect(vi.getTimerCount()).toBe(0);

    const second = service();
    const live = new MusicFeed(second.api);
    live.setPresent(true);
    live.dispose();
    expect(second.calls[0]!.wait!.signal.aborted).toBe(true);
    second.calls[0]!.resolve(state(9));
    await flush();
    expect(live.state.get()).toBeUndefined();
    // После конца ничего не будит ленту снова.
    live.setPresent(true);
    live.want(Symbol('late'));
    live.refresh();
    live.accept(state(10));
    expect(second.calls).toHaveLength(1);
    expect(live.state.get()).toBeUndefined();
    expect(vi.getTimerCount()).toBe(0);
  });
});
