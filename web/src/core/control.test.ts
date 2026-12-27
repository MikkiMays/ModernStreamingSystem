import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { ApiError, type RoomApi } from '../api/client';
import type { Ack, Command } from '../api/types';
import { i18next } from '../i18n';
import {
  ControlChannel,
  FIRST_SYNC_MS,
  FRAME_MAX,
  PROBE_MS,
  REFUSED_RETRY_MS,
  REFUSED_SETTLED_MS,
  RETRY_MS,
  SETTLED_MS,
  SILENCE_MS,
} from './control';
class Socket {
  static OPEN = 1;
  static CONNECTING = 0;
  static all: Socket[] = [];
  readyState = 1;
  send = vi.fn();
  close = vi.fn();
  onopen?: () => void;
  onclose?: (event: { code: number }) => void;
  onerror?: () => void;
  onmessage?: (event: { data: string }) => void;
  constructor() {
    Socket.all.push(this);
  }
  receive(packet: object) {
    this.onmessage?.({ data: JSON.stringify(packet) });
  }
  /** Сокет закрылся; код — тот, что браузер отдаёт в `CloseEvent` (`1006` — обрыв). */
  drop(code = 1006) {
    this.readyState = 3;
    this.onclose?.({ code });
  }
}
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  Socket.all = [];
});
it('correlates PING and suppresses notifications from replay after reconnect', () => {
  vi.useFakeTimers();
  vi.stubGlobal('WebSocket', Socket);
  const events = vi.fn();
  const channel = new ControlChannel(
    { admission: { roomId: 'room' }, credential: 'credential' } as RoomApi,
    vi.fn(),
    events,
    vi.fn(),
  );
  channel.start();
  const first = Socket.all[0]!;
  first.onopen?.();
  first.receive({ type: 'authenticated', liveAfter: 5 });
  first.receive({ type: 'snapshot', snapshot: { sequence: 5 } });
  const request = JSON.parse(first.send.mock.calls.at(-1)![0] as string) as { requestId: string };
  expect(request.requestId).toBeTruthy();
  first.receive({ type: 'pong', requestId: request.requestId });
  expect(channel.ping.get()).not.toBeNull();
  first.receive({ type: 'event', event: { version: 1, sequence: 6, type: 'screen.started' } });
  expect(events).toHaveBeenLastCalledWith(expect.any(Object), true);
  first.drop();
  expect(channel.ping.get()).toBeNull();
  vi.advanceTimersByTime(1);
  const next = Socket.all[1]!;
  next.onopen?.();
  next.receive({ type: 'authenticated', liveAfter: 8 });
  events.mockClear();
  for (const sequence of [7, 8, 8, 9])
    next.receive({ type: 'event', event: { version: 1, sequence, type: 'screen.first_viewer' } });
  expect(events.mock.calls.map(([, live]) => live)).toEqual([false, false, true]);
  channel.dispose();
});

/**
 * Сеть сменилась (VPN), а сокет «открыт»: открытый — не значит живой. По знаку сети уходит
 * ping, и без pong за три секунды сокет закрывается — а не ждёт пятнадцать секунд `lastPong`.
 */
it('по знаку сети проверяет открытый сокет пингом и закрывает его без ответа', () => {
  vi.useFakeTimers();
  vi.stubGlobal('WebSocket', Socket);
  const channel = new ControlChannel(
    { admission: { roomId: 'room' }, credential: 'credential' } as RoomApi,
    vi.fn(),
    vi.fn(),
    vi.fn(),
  );
  channel.start();
  const socket = Socket.all[0]!;
  socket.onopen?.();
  socket.receive({ type: 'authenticated', liveAfter: 5 });
  const firstPing = JSON.parse(socket.send.mock.calls.at(-1)![0] as string) as { requestId: string };
  socket.receive({ type: 'pong', requestId: firstPing.requestId });
  const sent = socket.send.mock.calls.length;
  window.dispatchEvent(new Event('online'));
  expect(socket.send.mock.calls.length).toBe(sent + 1);
  const probe = JSON.parse(socket.send.mock.calls.at(-1)![0] as string) as {
    type: string;
    requestId: string;
  };
  expect(probe.type).toBe('ping');
  // Pong пришёл — сокет жив, закрывать нечего.
  socket.receive({ type: 'pong', requestId: probe.requestId });
  vi.advanceTimersByTime(4000);
  expect(socket.close).not.toHaveBeenCalled();
  // Второй знак сети — и тишина: через три секунды сокет закрыт.
  window.dispatchEvent(new Event('online'));
  vi.advanceTimersByTime(4000);
  expect(socket.close).toHaveBeenCalled();
  channel.dispose();
});

/** Кадр превью показа — пакет без номера: он не событие комнаты и не трогает счёт событий. */
it('пакет preview отдаётся встрече и не сбивает последовательность событий', () => {
  vi.useFakeTimers();
  vi.stubGlobal('WebSocket', Socket);
  const events = vi.fn();
  const channel = new ControlChannel(
    { admission: { roomId: 'room' }, credential: 'credential' } as RoomApi,
    vi.fn(),
    events,
    vi.fn(),
  );
  const preview = vi.fn();
  channel.onPreview = preview;
  channel.start();
  const socket = Socket.all[0]!;
  socket.onopen?.();
  socket.receive({ type: 'authenticated', liveAfter: 5 });
  socket.receive({ type: 'snapshot', snapshot: { sequence: 5 } });
  socket.receive({ type: 'preview', participantId: 'peer', image: 'AAAA' });
  expect(preview).toHaveBeenCalledWith('peer', 'AAAA');
  socket.receive({ type: 'event', event: { version: 1, sequence: 6, type: 'screen.started' } });
  expect(events).toHaveBeenCalledTimes(1);
  expect(socket.onclose).toBeDefined();
  channel.dispose();
});

/*
  Встреча беседы Telegram (шаг 3.1, SEC-001): ядро не пускает к ленте того, кто больше не сидит во встрече, — пакет
  `error` с кодом `TELEGRAM_ONLY`, и сокет закрывается. Как `FORBIDDEN`: канал закрыт насовсем и говорит встрече,
  почему; новых соединений нет — иначе спящий телефон стучался бы в закрытую дверь без конца.
*/
it('ошибка TELEGRAM_ONLY — канал закрыт, встреча узнаёт код, новых соединений нет', () => {
  vi.useFakeTimers();
  vi.stubGlobal('WebSocket', Socket);
  const revoked = vi.fn();
  const channel = new ControlChannel(
    { admission: { roomId: 'room' }, credential: 'credential' } as RoomApi,
    vi.fn(),
    vi.fn(),
    revoked,
  );
  channel.start();
  const socket = Socket.all[0]!;
  socket.onopen?.();
  socket.receive({
    type: 'error',
    code: 'TELEGRAM_ONLY',
    message: 'Эта встреча открывается из беседы Telegram',
  });
  expect(revoked).toHaveBeenCalledExactlyOnceWith('TELEGRAM_ONLY');
  expect(channel.state.get()).toBe('closed');
  expect(socket.close).toHaveBeenCalled();
  // Ядро закрыло сокет следом — переподключения нет.
  socket.drop(1008);
  window.dispatchEvent(new Event('online'));
  vi.advanceTimersByTime(60_000);
  expect(Socket.all).toHaveLength(1);
});

it('FORBIDDEN — как прежде, с кодом; прочие ошибки канал не закрывают', () => {
  vi.stubGlobal('WebSocket', Socket);
  const revoked = vi.fn();
  const channel = new ControlChannel(
    { admission: { roomId: 'room' }, credential: 'credential' } as RoomApi,
    vi.fn(),
    vi.fn(),
    revoked,
  );
  channel.start();
  const socket = Socket.all[0]!;
  socket.onopen?.();
  socket.receive({ type: 'error', code: 'RATE_LIMITED', message: 'Слишком часто' });
  expect(revoked).not.toHaveBeenCalled();
  expect(channel.state.get()).not.toBe('closed');
  socket.receive({ type: 'error', code: 'FORBIDDEN', message: 'Нет доступа' });
  expect(revoked).toHaveBeenCalledExactlyOnceWith('FORBIDDEN');
  expect(channel.state.get()).toBe('closed');
});

/*
  Возвращение сокета (Р-186): что решает код закрытия, что — состоялось ли соединение, и сколько молчания страница
  терпит. Часы и сокет подменные; `random` — середина разброса, если тест не говорит о нём сам.
*/
describe('возвращение сокета', () => {
  // Канал слушает знак сети у общего окна: не убранный здесь, он откликнулся бы на `online` соседнего теста.
  const opened: ControlChannel[] = [];
  afterEach(() => {
    for (const channel of opened.splice(0)) channel.dispose();
  });
  /** Что канал сказал встрече. */
  const told = { snapshot: vi.fn(), event: vi.fn(), revoked: vi.fn() };
  const start = (random: () => number = () => 0.5) => {
    vi.useFakeTimers();
    vi.stubGlobal('WebSocket', Socket);
    for (const heard of Object.values(told)) heard.mockClear();
    const channel = new ControlChannel(
      { admission: { roomId: 'room' }, credential: 'credential' } as RoomApi,
      told.snapshot,
      told.event,
      told.revoked,
      random,
    );
    opened.push(channel);
    channel.start();
    return channel;
  };
  const current = () => Socket.all.at(-1)!;
  /** Ядро впустило: `authenticated` и больше ничего. */
  const enter = (socket: Socket) => {
    socket.onopen?.();
    socket.receive({ type: 'authenticated', liveAfter: 0 });
  };
  /** Соединение живёт столько и всё это время отвечает. */
  const live = (socket: Socket, ms: number) => {
    enter(socket);
    socket.receive({ type: 'pong' });
    for (let left = ms; left > 0; left -= 1000) {
      vi.advanceTimersByTime(Math.min(1000, left));
      socket.receive({ type: 'pong' });
    }
  };
  /** Новая попытка — ровно через столько: ни миллисекундой раньше. */
  const retried = (ms: number) => {
    const before = Socket.all.length;
    if (ms > 0) vi.advanceTimersByTime(ms - 1);
    if (ms > 0) expect(Socket.all.length - before, `попытки раньше ${ms} мс`).toBe(0);
    vi.advanceTimersByTime(ms > 0 ? 1 : 0);
    expect(Socket.all.length - before, `попытки через ${ms} мс`).toBe(1);
    return current();
  };

  it('обрыв состоявшегося соединения — новая попытка сразу, сколько бы раз он ни повторился', () => {
    start();
    for (let outage = 0; outage < 3; outage++) {
      live(current(), SETTLED_MS);
      current().drop();
      retried(0);
    }
  });

  it.each([
    ['нижний край', 0, 0.8],
    ['верхний край', 1, 1.2],
  ])('обрывы сразу после входа — лестница с разбросом: %s', (_, random, factor) => {
    start(() => random);
    for (const step of RETRY_MS) {
      enter(current());
      current().drop();
      retried(step * factor);
    }
    // Последняя ступень повторяется.
    enter(current());
    current().drop();
    retried(RETRY_MS.at(-1)! * factor);
  });

  it('соединение, прожившее чуть меньше срока, попыток не забывает; прожившее срок — забывает', () => {
    start();
    current().drop();
    live(retried(RETRY_MS[0]!), SETTLED_MS - 1000);
    current().drop();
    live(retried(RETRY_MS[1]!), SETTLED_MS);
    current().drop();
    retried(RETRY_MS[0]!);
  });

  it('соединение, не принёсшее ни одного пакета после входа, не состоялось, сколько бы ни прожило', () => {
    start();
    current().drop();
    enter(retried(RETRY_MS[0]!));
    vi.advanceTimersByTime(SETTLED_MS * 2);
    current().drop();
    retried(RETRY_MS[1]!);
  });

  it('отказ по правилу (1008) — своя лестница без нулевой ступени, последняя повторяется', () => {
    start();
    for (const step of [...REFUSED_RETRY_MS, REFUSED_RETRY_MS.at(-1)!]) {
      enter(current());
      current().drop(1008);
      retried(step);
    }
  });

  it('вытесненный давно вошедший сокет сразу не возвращается, и короткое соединение отказов не прощает', () => {
    start();
    live(current(), SETTLED_MS * 2);
    current().drop(1008);
    live(retried(REFUSED_RETRY_MS[0]!), 10_000);
    current().drop(1008);
    retried(REFUSED_RETRY_MS[1]!);
  });

  it('соединение, прожившее минуту, забывает об отказах', () => {
    start();
    current().drop(1008);
    live(retried(REFUSED_RETRY_MS[0]!), REFUSED_SETTLED_MS - 1000);
    current().drop(1008);
    live(retried(REFUSED_RETRY_MS[1]!), REFUSED_SETTLED_MS);
    current().drop(1008);
    retried(REFUSED_RETRY_MS[0]!);
  });

  it('об отказах забывает прожитая минута, а не код, которым соединение закрылось', () => {
    start();
    current().drop(1008);
    live(retried(REFUSED_RETRY_MS[0]!), REFUSED_SETTLED_MS);
    current().drop();
    enter(retried(RETRY_MS[0]!));
    current().drop(1008);
    retried(REFUSED_RETRY_MS[0]!);
  });

  it.each([
    ['SLOW', 4009],
    ['без кода', 1005],
    ['обрыв', 1006],
  ])('закрытие не по правилу (%s) — обычная лестница, счёт отказов прежний', (_, code) => {
    start();
    current().drop(1008);
    enter(retried(REFUSED_RETRY_MS[0]!));
    current().drop(code);
    enter(retried(RETRY_MS[0]!));
    current().drop(code);
    enter(retried(RETRY_MS[1]!));
    current().drop(1008);
    retried(REFUSED_RETRY_MS[1]!);
  });

  it('знак сети во время паузы после отказа соединяет сразу, но об отказе не забывает', () => {
    start();
    current().drop(1008);
    vi.advanceTimersByTime(100);
    window.dispatchEvent(new Event('online'));
    expect(Socket.all).toHaveLength(2);
    // Прежняя пауза отменена: второго соединения по ней нет.
    vi.advanceTimersByTime(REFUSED_RETRY_MS[0]!);
    expect(Socket.all).toHaveLength(2);
    current().drop(1008);
    retried(REFUSED_RETRY_MS[1]!);
  });

  /*
    Снимок большой встречи по медленному каналу едет десятки секунд, и за нашим шлюзом этот срок — самый короткий на
    всей дороге: он и решает, удастся ли вход. Условие включения шифрования — такой встрече первым приходит больше.
  */
  it('вход по медленному каналу: до первого пакета страница ждёт 45 секунд, а не 15', () => {
    expect(FIRST_SYNC_MS).toBeGreaterThanOrEqual(45_000);
    start();
    const socket = current();
    enter(socket);
    vi.advanceTimersByTime(SILENCE_MS + 1000);
    expect(socket.close).not.toHaveBeenCalled();
    vi.advanceTimersByTime(FIRST_SYNC_MS - SILENCE_MS - 2000);
    expect(socket.close).not.toHaveBeenCalled();
    vi.advanceTimersByTime(2000);
    expect(socket.close).toHaveBeenCalled();
  });

  it.each([
    ['pong', { type: 'pong' }],
    ['снимок', { type: 'snapshot', snapshot: { sequence: 0 } }],
    ['событие', { type: 'event', event: { version: 1, sequence: 0, type: 'room.changed' } }],
  ])('после первого пакета (%s) молчание — прежние пятнадцать секунд', (_, packet) => {
    start();
    const socket = current();
    enter(socket);
    socket.receive(packet);
    vi.advanceTimersByTime(SILENCE_MS - 1000);
    expect(socket.close).not.toHaveBeenCalled();
    vi.advanceTimersByTime(2000);
    expect(socket.close).toHaveBeenCalled();
  });

  it('признак жизни — любой пакет: события идут, а pong застрял — соединение живое', () => {
    start();
    enter(current());
    for (let second = 0; second < 30; second++) {
      vi.advanceTimersByTime(1000);
      current().receive({ type: 'event', event: { version: 1, sequence: second, type: 'room.changed' } });
    }
    expect(current().close).not.toHaveBeenCalled();
  });

  it('скрытая страница спрашивает ping как прежде — раз в шесть секунд, даже когда события идут', () => {
    vi.spyOn(document, 'hidden', 'get').mockReturnValue(true);
    try {
      start();
      enter(current());
      const pings = () =>
        current()
          .send.mock.calls.map(
            ([frame]) => JSON.parse(frame as string) as { type: string; requestId?: string },
          )
          .filter((packet) => packet.type === 'ping');
      let answered = 0;
      for (let second = 0; second < 18; second++) {
        for (; answered < pings().length; answered++)
          current().receive({ type: 'pong', requestId: pings()[answered]!.requestId });
        current().receive({ type: 'event', event: { version: 1, sequence: second, type: 'room.changed' } });
        vi.advanceTimersByTime(1000);
      }
      expect(pings()).toHaveLength(4);
    } finally {
      vi.restoreAllMocks();
    }
  });

  it.each([
    ['до первого пакета', false],
    ['после первого пакета', true],
  ])('проба по знаку сети закрывает сокет за три секунды %s: отвечает ей только pong', (_, synced) => {
    start();
    const socket = current();
    enter(socket);
    if (synced) socket.receive({ type: 'pong' });
    window.dispatchEvent(new Event('online'));
    socket.receive({ type: 'event', event: { version: 1, sequence: 0, type: 'room.changed' } });
    vi.advanceTimersByTime(PROBE_MS - 1000);
    expect(socket.close).not.toHaveBeenCalled();
    vi.advanceTimersByTime(2000);
    expect(socket.close).toHaveBeenCalled();
  });

  it('закрытие сокета встреча видит сразу: на «восстанавливаем» стоят плашка и чтение снимка запросами', () => {
    const channel = start();
    const socket = current();
    enter(socket);
    socket.receive({ type: 'pong' });
    expect(channel.state.get()).toBe('connected');
    socket.drop();
    expect(channel.state.get()).toBe('recovering');
    expect(channel.ping.get()).toBeNull();
  });

  it('четыре секунды жизни — ещё не соединение, десять — уже', () => {
    start();
    current().drop();
    live(retried(0), 4000);
    current().drop();
    live(retried(500), 10_000);
    current().drop();
    retried(0);
  });

  /*
    Сокет, который страница сама сочла мёртвым. Другая сторона молчит, и браузер откладывает `close` на свой срок
    ожидания: ждать его значило бы молчать вместе с ним. Подменный сокет здесь так и делает — `close()` на нём ничего
    не говорит, пока тест не скажет сам.
  */
  const verdicts: [string, (socket: Socket) => void][] = [
    ['не впустило за срок входа', (socket) => socket.onopen?.()],
    ['ни одного пакета после входа', (socket) => enter(socket)],
    [
      'замолчал после первых пакетов',
      (socket) => {
        enter(socket);
        socket.receive({ type: 'pong' });
      },
    ],
    [
      'не ответил на пробу по знаку сети',
      (socket) => {
        enter(socket);
        socket.receive({ type: 'pong' });
        window.dispatchEvent(new Event('online'));
      },
    ],
  ];
  /** Ждать приговора: до того мига, когда страница просит браузер закрыть сокет, и ни миллисекундой дольше. */
  const condemned = (socket: Socket) => {
    for (let waited = 0; !socket.close.mock.calls.length; waited += 1000) {
      expect(waited, 'приговора нет').toBeLessThan(60_000);
      vi.advanceTimersByTime(1000);
    }
  };

  it.each(verdicts)('%s — сокет оставлен тут же: закрытия от браузера никто не ждёт', (_, dying) => {
    const channel = start();
    const dead = current();
    dying(dead);
    condemned(dead);
    expect(channel.state.get()).toBe('recovering');
    expect(channel.ping.get()).toBeNull();
    // Обычная лестница, и это её первая ступень — сразу.
    vi.advanceTimersByTime(1);
    expect(Socket.all).toHaveLength(2);
    enter(current());
    expect(channel.state.get()).toBe('connected');
  });

  it.each(verdicts)(
    '%s — дальше странице всё равно, что он скажет: ни пакет, ни 1008 через минуту',
    (_, dying) => {
      const channel = start();
      const dead = current();
      dying(dead);
      condemned(dead);
      vi.advanceTimersByTime(1);
      const next = current();
      enter(next);
      next.receive({ type: 'snapshot', snapshot: { sequence: 3 } });
      for (const heard of Object.values(told)) heard.mockClear();

      dead.receive({ type: 'snapshot', snapshot: { sequence: 9 } });
      dead.receive({ type: 'event', event: { version: 1, sequence: 4, type: 'room.changed' } });
      dead.receive({ type: 'error', code: 'FORBIDDEN', message: 'Нет доступа' });
      for (let second = 0; second < 55; second++) {
        vi.advanceTimersByTime(1000);
        next.receive({ type: 'pong' });
      }
      dead.drop(1008);
      for (const heard of Object.values(told)) expect(heard).not.toHaveBeenCalled();
      expect(channel.state.get()).toBe('connected');
      vi.advanceTimersByTime(1000);
      expect(Socket.all).toHaveLength(2);
      // Счёт отказов прежний: первый настоящий — первая ступень.
      next.drop(1008);
      retried(REFUSED_RETRY_MS[0]!);
    },
  );

  it('оставленный сокет считается обычным обрывом, и посреди паузы его тоже никто не слушает', () => {
    const channel = start();
    current().drop();
    const dead = retried(RETRY_MS[0]!);
    enter(dead);
    condemned(dead);
    // Соединение не состоялось — вторая ступень; слово и закрытие приходят раньше, чем она вышла.
    vi.advanceTimersByTime(100);
    dead.receive({ type: 'authenticated', liveAfter: 0 });
    dead.receive({ type: 'snapshot', snapshot: { sequence: 9 } });
    expect(channel.state.get()).toBe('recovering');
    expect(told.snapshot).not.toHaveBeenCalled();
    dead.drop(1008);
    enter(retried(RETRY_MS[1]! - 100));
    // И второй паузы — по лестнице отказов — за ним не осталось.
    vi.advanceTimersByTime(REFUSED_RETRY_MS[0]! * 2);
    expect(Socket.all).toHaveLength(3);
  });

  /*
    Соединение кончает сама страница, и не потому, что сокет мёртв: пакет потерян или не прочитан, сокет сорвался. Дальше
    — то же, что с мёртвым: `close` от такого сокета может не прийти вовсе, соединение умолкает и посреди закрытия.
    Последнее число — с какого номера страница просит следующее соединение.
  */
  const event = (sequence: number, version = 1) => ({
    type: 'event',
    event: { version, sequence, type: 'room.changed' },
  });
  const endings: [string, (socket: Socket) => void, number][] = [
    ['пропуск в номерах событий', (socket) => socket.receive(event(9)), -1],
    ['событие незнакомой версии', (socket) => socket.receive(event(6, 2)), -1],
    ['нечитаемый пакет', (socket) => socket.onmessage?.({ data: '{' }), -1],
    ['ошибка сокета', (socket) => socket.onerror?.(), 5],
  ];

  it.each(endings)(
    '%s — сокет оставлен тут же, новый — по лестнице, и `close` никто не ждёт',
    (_, end, after) => {
      const channel = start();
      const left = current();
      // Соединение состоялось, и вопроса на руках нет: последний ping отвечен.
      live(left, SETTLED_MS);
      left.receive({ type: 'snapshot', snapshot: { sequence: 5 } });
      end(left);
      expect(channel.state.get()).toBe('recovering');
      expect(channel.ping.get()).toBeNull();
      expect(left.close).toHaveBeenCalled();
      const next = retried(RETRY_MS[0]!);
      enter(next);
      expect(channel.state.get()).toBe('connected');
      expect(JSON.parse(next.send.mock.calls[0]![0] as string)).toMatchObject({ type: 'auth', after });
    },
  );

  it.each(endings)('%s — поздний пакет и позднее закрытие ничего не меняют, и 1008 тоже', (_, end) => {
    const channel = start();
    current().drop();
    const left = retried(RETRY_MS[0]!);
    enter(left);
    left.receive({ type: 'snapshot', snapshot: { sequence: 5 } });
    end(left);
    for (const heard of Object.values(told)) heard.mockClear();
    vi.advanceTimersByTime(100);
    left.receive({ type: 'authenticated', liveAfter: 0 });
    left.receive({ type: 'snapshot', snapshot: { sequence: 9 } });
    left.receive(event(0));
    left.receive({ type: 'error', code: 'FORBIDDEN', message: 'Нет доступа' });
    left.drop(1008);
    expect(channel.state.get()).toBe('recovering');
    for (const heard of Object.values(told)) expect(heard).not.toHaveBeenCalled();
    // Соединение не состоялось: вторая ступень, и пауза одна.
    const next = retried(RETRY_MS[1]! - 100);
    enter(next);
    vi.advanceTimersByTime(REFUSED_RETRY_MS[0]! * 2);
    expect(Socket.all).toHaveLength(3);
    // Счёт отказов прежний: первый настоящий — первая ступень.
    next.drop(1008);
    retried(REFUSED_RETRY_MS[0]!);
  });

  it('первый пакет не идёт дольше прежних пятнадцати секунд — встреча узнаёт об этом один раз; сокет ждёт дальше', () => {
    const channel = start();
    const slow = vi.fn();
    channel.onSlowSync = slow;
    const socket = current();
    enter(socket);
    vi.advanceTimersByTime(14_000);
    expect(slow).not.toHaveBeenCalled();
    vi.advanceTimersByTime(3000);
    expect(slow).toHaveBeenCalledOnce();
    vi.advanceTimersByTime(20_000);
    expect(slow).toHaveBeenCalledOnce();
    expect(channel.state.get()).toBe('connected');
    expect(socket.close).not.toHaveBeenCalled();
  });

  it('первый пакет пришёл вовремя — о медленном входе речи нет', () => {
    const channel = start();
    channel.onSlowSync = vi.fn();
    live(current(), 40_000);
    expect(channel.onSlowSync).not.toHaveBeenCalled();
  });

  /*
    Таймеры скрытой вкладки браузер будит раз в минуту. Минута тишины между побудками ничего не говорит о сокете:
    приговор — только вопрос, оставшийся без ответа.
  */
  const sleepMinute = () => {
    vi.setSystemTime(Date.now() + 58_000);
    vi.advanceTimersByTime(2000);
  };
  const pingsOf = (socket: Socket) =>
    socket.send.mock.calls
      .map(([frame]) => JSON.parse(frame as string) as { type: string; requestId: string })
      .filter((packet) => packet.type === 'ping');

  it('таймер опоздал на минуту, а сокет здоров — один ping и никакого закрытия', () => {
    vi.spyOn(document, 'hidden', 'get').mockReturnValue(true);
    try {
      const channel = start();
      const socket = current();
      enter(socket);
      for (let minute = 1; minute <= 5; minute++) {
        socket.receive({ type: 'pong', requestId: pingsOf(socket).at(-1)!.requestId });
        sleepMinute();
        expect(pingsOf(socket)).toHaveLength(1 + minute);
      }
      expect(socket.close).not.toHaveBeenCalled();
      expect(channel.state.get()).toBe('connected');
    } finally {
      vi.restoreAllMocks();
    }
  });

  /*
    Вопрос без ответа и срок пробы — дело того сокета, которому их задали. Достанься они следующему, он своего ping не
    послал бы, и страница сочла бы мёртвым здоровое соединение.
  */
  const online = () => window.dispatchEvent(new Event('online'));
  it.each<[string, (socket: Socket) => void]>([
    ['оборвался', (socket) => socket.drop()],
    [
      'закрыт страницей, и знак сети пришёл посреди закрытия',
      (socket) => {
        socket.close.mockImplementation(() => void (socket.readyState = 2));
        socket.receive(event(9));
        online();
      },
    ],
    [
      'закрывается ядром, и знак сети пришёл раньше `close`',
      (socket) => {
        socket.readyState = 2;
        online();
      },
    ],
  ])('прежний сокет с вопросом на руках %s — новый спрашивает своё и живёт тихую минуту', (_, end) => {
    const channel = start();
    const old = current();
    enter(old);
    online();
    end(old);
    expect(channel.state.get()).toBe('recovering');
    vi.advanceTimersByTime(0);
    expect(Socket.all).toHaveLength(2);
    const next = current();
    enter(next);
    expect(pingsOf(next)).toHaveLength(1);
    // Ответ идёт пять секунд — дольше срока пробы, которой этому сокету не устраивали.
    const answers: { at: number; requestId: string }[] = [];
    for (let second = 0; second < 60; second++) {
      for (const { requestId } of pingsOf(next).slice(answers.length))
        answers.push({ at: second + 5, requestId });
      for (const { at, requestId } of answers) if (at === second) next.receive({ type: 'pong', requestId });
      if (second === 30) old.drop(1008);
      vi.advanceTimersByTime(1000);
    }
    expect(next.close).not.toHaveBeenCalled();
    expect(Socket.all).toHaveLength(2);
    expect(channel.state.get()).toBe('connected');
  });

  it('побудки прежнего сокета кончаются вместе с ним: до входа новый ни о чём не спрашивает', () => {
    start();
    live(current(), SETTLED_MS);
    current().drop();
    const next = retried(RETRY_MS[0]!);
    next.onopen?.();
    vi.advanceTimersByTime(4000);
    expect(pingsOf(next)).toHaveLength(0);
  });

  it('страница проспала минуту с вопросом на руках: сначала — прочитать, что пришло, потом — судить', () => {
    start();
    const socket = current();
    enter(socket);
    // Каждый сон — заново: прошлый на следующий вопрос не засчитывается.
    for (let sleep = 0; sleep < 3; sleep++) {
      socket.receive({ type: 'pong' });
      vi.advanceTimersByTime(2000);
      sleepMinute();
      expect(socket.close).not.toHaveBeenCalled();
    }
    socket.receive({ type: 'pong' });
    vi.advanceTimersByTime(10_000);
    expect(socket.close).not.toHaveBeenCalled();
  });

  it('ответа нет и после пробуждения — сокет мёртв', () => {
    start();
    const socket = current();
    enter(socket);
    socket.receive({ type: 'pong' });
    vi.advanceTimersByTime(2000);
    sleepMinute();
    vi.advanceTimersByTime(2000);
    expect(socket.close).toHaveBeenCalled();
  });
});

/*
  Команда длиннее кадра (Р-186). Такой кадр ядро не принимает и закрывает сокет: команда доходила только повтором
  через две с половиной секунды, а встреча на миг теряла канал. Она уходит запросом сразу, сокета не трогая.
*/
describe('команда длиннее кадра', () => {
  const connected = () => {
    vi.useFakeTimers();
    vi.stubGlobal('WebSocket', Socket);
    const ack = { commandId: 'c' } as Ack;
    const command = vi.fn(async (_: Command) => ack);
    const channel = new ControlChannel(
      { admission: { roomId: 'room' }, credential: 'credential', command } as unknown as RoomApi,
      vi.fn(),
      vi.fn(),
      vi.fn(),
    );
    channel.start();
    const socket = Socket.all[0]!;
    socket.onopen?.();
    socket.receive({ type: 'authenticated', liveAfter: 0 });
    socket.send.mockClear();
    return { channel, socket, command, ack };
  };
  /** Команда, чей кадр — ровно столько знаков. */
  const framed = (length: number): Command => {
    const command = { commandId: 'c', type: 'message.send', text: '' } satisfies Command;
    const empty = JSON.stringify({ type: 'command', command }).length;
    return { ...command, text: 'я'.repeat(length - empty) };
  };

  it.each([
    ['поле в 9000 знаков', () => framed(9100)],
    ['на знак длиннее предела', () => framed(FRAME_MAX + 1)],
  ])('%s — запросом сразу, сокет открыт и не тронут', async (_, make) => {
    const { channel, socket, command, ack } = connected();
    const long = make();
    const answer = channel.command(long);
    expect(command).toHaveBeenCalledExactlyOnceWith(long);
    expect(socket.send).not.toHaveBeenCalled();
    expect(socket.close).not.toHaveBeenCalled();
    await expect(answer).resolves.toBe(ack);
    // Повтора по сроку у неё нет: она ушла один раз.
    vi.advanceTimersByTime(5000);
    expect(command).toHaveBeenCalledOnce();
  });

  it('кадр ровно в предел — в сокет, той же строкой, что измерена; ответ — оттуда же', async () => {
    const { channel, socket, command, ack } = connected();
    const longest = framed(FRAME_MAX);
    const answer = channel.command(longest);
    const [frame] = socket.send.mock.calls[0]! as [string];
    expect(frame).toHaveLength(FRAME_MAX);
    expect(JSON.parse(frame)).toEqual({ type: 'command', command: longest });
    socket.receive({ type: 'ack', ack });
    await expect(answer).resolves.toEqual(ack);
    expect(command).not.toHaveBeenCalled();
  });
});

/*
  Шифрование (Р-192). Пакеты участников идут мимо номеров событий, как превью: содержимого канал не читает и сокета
  из-за чужого пакета не рвёт. Снимок, который сокет принёс вместо событий, — знак, что часть их прошла мимо.
*/
describe('пакеты шифрования, пропуск событий и отказ с номером команды', () => {
  const entered = () => {
    vi.useFakeTimers();
    vi.stubGlobal('WebSocket', Socket);
    const api = vi.fn(async (_: Command) => ({ commandId: 'c' }) as Ack);
    const [snapshots, events, revoked] = [vi.fn(), vi.fn(), vi.fn()];
    const channel = new ControlChannel(
      { admission: { roomId: 'room' }, credential: 'credential', command: api } as unknown as RoomApi,
      snapshots,
      events,
      revoked,
    );
    const [packets, gaps] = [vi.fn(), vi.fn()];
    channel.onE2ee = packets;
    channel.onGap = gaps;
    channel.start();
    const socket = Socket.all[0]!;
    socket.onopen?.();
    socket.receive({ type: 'authenticated', liveAfter: 5 });
    return { channel, socket, api, snapshots, events, revoked, packets, gaps };
  };
  const event = (sequence: number) => ({
    type: 'event',
    event: { version: 1, sequence, type: 'room.changed', payload: { message: null } },
  });

  it('пакет доходит до встречи как есть и номеров событий не двигает', () => {
    const { channel, socket, events, packets } = entered();
    socket.receive({ type: 'snapshot', snapshot: { sequence: 5 } });
    socket.receive({ type: 'e2ee', kind: 'key', from: 'peer', data: 'AAAA', box: 'BBBB' });
    socket.receive({ type: 'e2ee', kind: 'beat', from: 'peer', data: 'CCCC' });
    expect(packets.mock.calls).toEqual([
      [{ kind: 'key', from: 'peer', data: 'AAAA', box: 'BBBB' }],
      [{ kind: 'beat', from: 'peer', data: 'CCCC', box: null }],
    ]);
    socket.receive(event(6));
    expect(events).toHaveBeenCalledTimes(1);
    expect(socket.close).not.toHaveBeenCalled();
    channel.dispose();
  });

  it('пакет не по форме пропущен, сокет цел; без подписчика — тоже', () => {
    const { channel, socket, packets } = entered();
    for (const broken of [
      { kind: 7, from: 'peer', data: 'AAAA' },
      { kind: 'key', data: 'AAAA' },
      { kind: 'key', from: 'peer' },
      { kind: 'key', from: 'peer', data: { a: 1 } },
      { kind: 'key', from: 'peer', data: 'AAAA', box: 5 },
    ])
      socket.receive({ type: 'e2ee', ...broken });
    expect(packets).not.toHaveBeenCalled();
    channel.onE2ee = null;
    socket.receive({ type: 'e2ee', kind: 'key', from: 'peer', data: 'AAAA' });
    expect(socket.close).not.toHaveBeenCalled();
    channel.dispose();
  });

  it('снимок сокета — каждый раз знак пропуска, и всегда после самого снимка; события подряд — нет', () => {
    const { channel, socket, snapshots, gaps } = entered();
    gaps.mockImplementation(() => expect(snapshots.mock.calls.length).toBe(gaps.mock.calls.length));
    socket.receive({ type: 'snapshot', snapshot: { sequence: 5 } });
    expect(gaps).toHaveBeenCalledTimes(1);
    socket.receive(event(6));
    socket.receive(event(7));
    expect(gaps).toHaveBeenCalledTimes(1);
    socket.receive({ type: 'snapshot', snapshot: { sequence: 9 } });
    expect(gaps).toHaveBeenCalledTimes(2);
    channel.dispose();
  });

  it('отказ с номером ждущей команды отклоняет её сразу, и запрос следом не уходит', async () => {
    const { channel, socket, api } = entered();
    const refused = channel.command({ commandId: 'mine', type: 'e2ee.post' }).catch((e: unknown) => e);
    const other = channel.command({ commandId: 'other', type: 'e2ee.post' });
    socket.receive({
      type: 'error',
      ...{ commandId: 'mine', status: 429, code: 'RATE_LIMITED', message: 'Слишком часто' },
    });
    const error = await refused;
    expect(error).toBeInstanceOf(ApiError);
    expect(error).toMatchObject({ status: 429, code: 'RATE_LIMITED', message: 'Слишком часто' });
    vi.advanceTimersByTime(2500);
    // Запасным запросом ушла только чужая отказу команда.
    expect(api.mock.calls.map(([command]) => command.commandId)).toEqual(['other']);
    await other;
    channel.dispose();
  });

  it('отказ с номером, но без статуса — отказ по содержанию; о чужом номере — ничего', async () => {
    const { channel, socket } = entered();
    const refused = channel.command({ commandId: 'mine', type: 'e2ee.post' }).catch((e: unknown) => e);
    socket.receive({ type: 'error', commandId: 'unknown', code: 'INVALID_COMMAND', message: 'x' });
    socket.receive({ type: 'error', commandId: 'mine', code: 'INVALID_COMMAND', message: 'Недоступно' });
    expect(await refused).toMatchObject({ status: 400, code: 'INVALID_COMMAND' });
    expect(socket.close).not.toHaveBeenCalled();
    channel.dispose();
  });

  it('слова отказа — на языке человека, как у отказа запросу', async () => {
    const { channel, socket } = entered();
    await i18next.changeLanguage('en');
    onTestFinished(async () => void (await i18next.changeLanguage('ru')));
    const refused = channel.command({ commandId: 'mine', type: 'e2ee.post' }).catch((e: unknown) => e);
    const refusal = { status: 409, code: 'E2EE_CLIENT_REQUIRED', message: 'Обновите страницу' };
    socket.receive({ type: 'error', commandId: 'mine', ...refusal });
    expect(((await refused) as ApiError).message).toMatch(/^For an encrypted meeting/);
    channel.dispose();
  });

  it('отказ без номера — как прежде: команда ждёт ответа и через 2,5 с уходит запросом', async () => {
    const { channel, socket, api } = entered();
    const answer = channel.command({ commandId: 'mine', type: 'e2ee.post' });
    socket.receive({ type: 'error', code: 'RATE_LIMITED', message: 'Слишком часто' });
    vi.advanceTimersByTime(2499);
    expect(api).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(api).toHaveBeenCalledTimes(1);
    await expect(answer).resolves.toEqual({ commandId: 'c' });
    channel.dispose();
  });

  /** Команды, ушедшие сокетом: их номера. */
  const framed = (...sockets: Socket[]) =>
    sockets
      .flatMap(({ send }) => send.mock.calls.map(([frame]) => JSON.parse(frame as string) as Frame))
      .flatMap(({ type, command }) => (type === 'command' ? [command!.commandId] : []));
  type Frame = { type: string; command?: Command };
  /** Номер говорит, какой отправке отказали, а не что команда не выполнена (`docs/architecture.md`). */
  const refusal = { type: 'error', commandId: 'mine', status: 429, code: 'RATE_LIMITED', message: 'Часто' };

  it('отказ пришёл после ответа — ответ в силе, запрос не уходит', async () => {
    const { channel, socket, api } = entered();
    const answer = channel.command({ commandId: 'mine', type: 'e2ee.post' });
    const ack = { commandId: 'mine', sequence: 7 };
    socket.receive({ type: 'ack', ack });
    socket.receive(refusal);
    await expect(answer).resolves.toEqual(ack);
    vi.advanceTimersByTime(5000);
    expect(api).not.toHaveBeenCalled();
    expect(socket.close).not.toHaveBeenCalled();
    channel.dispose();
  });

  it('отказ опоздал, и команду уже повторил запрос — решает ответ запроса', async () => {
    const { channel, socket, api } = entered();
    let accept!: (ack: Ack) => void;
    api.mockImplementationOnce(() => new Promise((resolve) => (accept = resolve)));
    const answer = channel.command({ commandId: 'mine', type: 'e2ee.post' });
    vi.advanceTimersByTime(2500);
    socket.receive(refusal);
    accept({ commandId: 'mine', sequence: 7 } as Ack);
    await expect(answer).resolves.toMatchObject({ sequence: 7 });
    expect(api).toHaveBeenCalledTimes(1);
    expect(framed(socket)).toEqual(['mine']);
    channel.dispose();
  });

  it('сокет оставлен — ни пакета, ни пропуска, ни отказа от него; команду повторяет запрос, а не новый сокет', async () => {
    const { channel, socket, api, packets, gaps } = entered();
    socket.receive({ type: 'snapshot', snapshot: { sequence: 5 } });
    const answer = channel.command({ commandId: 'mine', type: 'e2ee.post' });
    gaps.mockClear();
    // Пропуск в номерах: страница оставляет сокет сама, а он договаривает.
    socket.receive(event(9));
    socket.receive({ type: 'e2ee', kind: 'key', from: 'peer', data: 'AAAA' });
    socket.receive({ type: 'snapshot', snapshot: { sequence: 9 } });
    socket.receive(refusal);
    expect(packets).not.toHaveBeenCalled();
    expect(gaps).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1000);
    const next = Socket.all[1]!;
    next.onopen?.();
    next.receive({ type: 'authenticated', liveAfter: 9 });
    vi.advanceTimersByTime(1500);
    await expect(answer).resolves.toEqual({ commandId: 'c' });
    expect(api.mock.calls.map(([command]) => command.commandId)).toEqual(['mine']);
    expect(framed(socket, next)).toEqual(['mine']);
    channel.dispose();
  });

  it.each([
    ['FORBIDDEN', 403],
    ['HISTORY_EXPIRED', 410],
    ['TELEGRAM_ONLY', 403],
  ])('отказ %s с номером команды — отказ этой команде, а не конец встречи', async (code, status) => {
    const { channel, socket, api, revoked } = entered();
    const refused = channel.command({ commandId: 'mine', type: 'durak.act' }).catch((e: unknown) => e);
    socket.receive({ type: 'error', commandId: 'mine', status, code, message: 'Нет доступа' });
    expect(await refused).toMatchObject({ status, code });
    expect(revoked).not.toHaveBeenCalled();
    expect(channel.state.get()).toBe('connected');
    // Ядро закрывает такой сокет само: канал возвращается, как после любого отказа по правилу.
    socket.drop(1008);
    vi.advanceTimersByTime(REFUSED_RETRY_MS[0]! * 1.2);
    expect(Socket.all).toHaveLength(2);
    expect(api).not.toHaveBeenCalled();
    channel.dispose();
  });

  it('отказ команде, которой канал уже не ждёт, встречи не кончает; отказ без номера — отзыв, как прежде', () => {
    const { channel, socket, revoked } = entered();
    const refusal = { type: 'error', status: 403, code: 'FORBIDDEN', message: 'Нет доступа' };
    socket.receive({ ...refusal, commandId: 'forgotten' });
    expect(revoked).not.toHaveBeenCalled();
    socket.receive(refusal);
    expect(revoked).toHaveBeenCalledExactlyOnceWith('FORBIDDEN');
    expect(channel.state.get()).toBe('closed');
  });
});

/*
  Дорога команды следует из того, откуда придёт ответ (Р-198). Обычную сокет и запрос несут одинаково: ответ на неё —
  «принята». Команда `socketOnly` ждёт другого: ответят на неё через сокет же, и запрос в обход мёртвого сокета лишь
  потратил бы пределы на ответ, которого никто не получит.
*/
describe('команда только для сокета', () => {
  const entered = () => {
    vi.useFakeTimers();
    vi.stubGlobal('WebSocket', Socket);
    const api = vi.fn(async (_: Command) => ({ commandId: 'c' }) as Ack);
    const channel = new ControlChannel(
      { admission: { roomId: 'room' }, credential: 'credential', command: api } as unknown as RoomApi,
      vi.fn(),
      vi.fn(),
      vi.fn(),
    );
    channel.start();
    onTestFinished(() => channel.dispose());
    const socket = Socket.all[0]!;
    const enter = () => {
      socket.onopen?.();
      socket.receive({ type: 'authenticated', liveAfter: 5 });
      socket.send.mockClear();
    };
    /** Чем кончилась команда к этому мигу. */
    const ask = (command: Command) => {
      const outcome = { is: 'pending' as unknown };
      void channel.command(command, { socketOnly: true }).then(
        (ack) => (outcome.is = ack),
        (error: unknown) => (outcome.is = error),
      );
      return outcome;
    };
    return { socket, api, enter, ask };
  };
  const NEED: Command = { commandId: 'need', type: 'e2ee.post', option: 'need' };
  const soon = () => vi.advanceTimersByTimeAsync(0);

  it('сокета нет — ответа не будет: сразу сбой связи, запрос не уходит ни тогда, ни потом', async () => {
    const { socket, api, enter, ask } = entered();
    const outcome = ask(NEED);
    await soon();
    expect(outcome.is).toBeInstanceOf(Error);
    expect(outcome.is).not.toBeInstanceOf(ApiError);
    enter();
    await vi.advanceTimersByTimeAsync(5000);
    expect(api).not.toHaveBeenCalled();
    expect(socket.send.mock.calls.filter(([frame]) => String(frame).includes('need'))).toEqual([]);
  });

  it('сокет промолчал 2,5 с — сбой связи, а не запрос; запоздалый ответ ничего не меняет', async () => {
    const { socket, api, enter, ask } = entered();
    enter();
    const outcome = ask(NEED);
    expect(socket.send).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(2499);
    expect(outcome.is).toBe('pending');
    await vi.advanceTimersByTimeAsync(1);
    expect(outcome.is).toBeInstanceOf(Error);
    expect(outcome.is).not.toBeInstanceOf(ApiError);
    const { is } = outcome;
    socket.receive({ type: 'ack', ack: { commandId: 'need' } });
    await vi.advanceTimersByTimeAsync(5000);
    expect(outcome.is).toBe(is);
    expect(api).not.toHaveBeenCalled();
  });

  it('сокет отвечает — всё как у любой команды: и «принята», и отказ', async () => {
    const { socket, api, enter, ask } = entered();
    enter();
    const taken = ask(NEED);
    socket.receive({ type: 'ack', ack: { commandId: 'need', sequence: 0 } });
    await soon();
    expect(taken.is).toEqual({ commandId: 'need', sequence: 0 });
    const refused = ask({ ...NEED, commandId: 'often' });
    const words = { status: 429, code: 'RATE_LIMITED', message: 'Часто' };
    socket.receive({ type: 'error', commandId: 'often', ...words });
    await soon();
    expect(refused.is).toMatchObject({ status: 429 });
    expect(api).not.toHaveBeenCalled();
  });

  it('не помещается в кадр — сбой связи: запросом она не уходит и тут', async () => {
    const { socket, api, enter, ask } = entered();
    enter();
    const outcome = ask({ ...NEED, text: 'я'.repeat(FRAME_MAX) });
    await soon();
    expect(outcome.is).toBeInstanceOf(Error);
    expect(socket.send).not.toHaveBeenCalled();
    expect(api).not.toHaveBeenCalled();
  });
});
