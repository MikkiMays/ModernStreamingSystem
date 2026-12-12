import { afterEach, expect, it, vi } from 'vitest';
import type { RoomApi } from '../api/client';
import { ControlChannel } from './control';
class Socket {
  static OPEN = 1;
  static CONNECTING = 0;
  static all: Socket[] = [];
  readyState = 1;
  send = vi.fn();
  close = vi.fn();
  onopen?: () => void;
  onclose?: () => void;
  onmessage?: (event: { data: string }) => void;
  constructor() {
    Socket.all.push(this);
  }
  receive(packet: object) {
    this.onmessage?.({ data: JSON.stringify(packet) });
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
  first.onclose?.();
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
  socket.onclose?.();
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
