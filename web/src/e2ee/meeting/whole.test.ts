import { RoomEvent, Track } from 'livekit-client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { Admission, Snapshot } from '../../api/types';
import { Meeting } from '../../core/meeting';
import { encryptMeeting } from '../../core/meeting-encryption';
import { fakeRtc, FakeWorker } from '../media/testing-rtc';

/**
 * Настоящая встреча, настоящий сеанс медиа и настоящая связка — та дорога, которой идёт приложение. Подставные — комната
 * SDK, воркер, сокет и ответы ядра. Держит главное правило: шифрование не вышло — медиа не соединялось ни разу.
 */
interface PageRoom {
  connected: number;
  emit(event: string, ...args: unknown[]): void;
}
/** Связка здесь грузится настоящая, целиком, — на медленной машине дольше обычного срока теста и обычного ожидания. */
vi.setConfig({ testTimeout: 60_000 });
const SOON = { timeout: 30_000 };

const { rooms } = vi.hoisted(() => ({ rooms: [] as PageRoom[] }));
vi.mock('livekit-client', async (importOriginal) => {
  const sdk = await importOriginal<typeof import('livekit-client')>();
  const { EventEmitter } = await import('node:events');
  class FakeRoom extends EventEmitter {
    connected = 0;
    state = 'disconnected';
    engine = { client: { sendAddTrack() {} } };
    remoteParticipants = new Map();
    localParticipant = Object.assign(new EventEmitter(), {
      trackPublications: new Map(),
      isMicrophoneEnabled: false,
      isCameraEnabled: false,
      isScreenShareEnabled: false,
      getTrackPublication: () => undefined,
    });
    constructor() {
      super();
      rooms.push(this);
    }
    async disconnect() {
      this.state = 'disconnected';
    }
    async connect() {
      this.connected++;
      this.state = 'connected';
      this.emit(sdk.RoomEvent.Connected);
    }
  }
  return { ...sdk, Room: FakeRoom, createLocalAudioTrack: vi.fn() };
});

const workers: LiveWorker[] = [];
/** Воркер слоя, который отвечает сразу. */
class LiveWorker extends FakeWorker {
  constructor() {
    super();
    workers.push(this);
  }
  override postMessage(...args: Parameters<FakeWorker['postMessage']>) {
    super.postMessage(...args);
    const [message] = args;
    const stats = { generation: null, halted: false, failed: 0, dropped: 0, pipes: [] };
    if (message.t === 'init') queueMicrotask(() => this.say({ t: 'ready' }));
    if (message.t === 'stats')
      queueMicrotask(() => this.say({ t: 'stats', request: message.request, stats }));
  }
}

const ROOM = '10111213-1415-1617-1819-1a1b1c1d1e1f';
const ME = '00000001-0000-4000-8000-000000000000';
const snapshot = {
  ...{ id: ROOM, sequence: 1, createdAt: 0, closedAt: null, messages: [], serverTime: 0, e2ee: 1 },
  ...{ title: 'x', code: '1', approvalRequired: false, integrationsAllowed: true, mediaNode: 'main' },
  participants: [{ id: ME, name: 'Анна', status: 'JOINING', generation: 0, service: null }],
} as unknown as Snapshot;
/** Чем ядро отвечает сейчас. */
let told = snapshot;
/** Запросы к ядру: метод, путь и вид команды. */
const asked: string[] = [];
const live: Meeting[] = [];

beforeEach(() => {
  asked.length = 0;
  workers.length = 0;
  told = snapshot;
  sessionStorage.clear();
  rooms.length = 0;
  fakeRtc();
  vi.stubGlobal('Worker', LiveWorker);
  vi.stubGlobal(
    'WebSocket',
    class {
      close() {}
    },
  );
  vi.stubGlobal('fetch', async (url: string, init: RequestInit = {}) => {
    const { type = '' } = JSON.parse((init.body as string | undefined) ?? '{}') as { type?: string };
    asked.push(
      [init.method ?? 'GET', String(url).replace(`/api/v1/rooms/${ROOM}`, ''), type].join(' ').trim(),
    );
    const answer = /token/.test(url) ? { url: 'ws://localhost', token: 'x' } : told;
    return new Response(JSON.stringify(answer), { status: 200 });
  });
});
afterEach(async () => {
  for (const one of live.splice(0)) one.dispose();
  await new Promise((resolve) => setTimeout(resolve));
  vi.doUnmock('./index');
  vi.unstubAllGlobals();
});

/** Блокировки браузера: `null` — их здесь нет. */
const locks = (value: object | null) =>
  Object.defineProperty(navigator, 'locks', { configurable: true, value: value ?? undefined });

/** Войти так, как входит приложение: связка — раньше запуска. */
async function enter() {
  const admission = { roomId: ROOM, participantId: ME, credential: `${ME}.x`, snapshot };
  const meeting = new Meeting(admission as unknown as Admission);
  live.push(meeting);
  await encryptMeeting(meeting, { rejoin: vi.fn() });
  meeting.start();
  return meeting;
}
/** Слова конца — когда ушёл и выход: он один. */
async function ending(meeting: Meeting) {
  await vi.waitFor(() => expect(asked.filter((line) => line.endsWith(' leave'))).toHaveLength(1), SOON);
  return meeting.ended.get();
}
const connected = () => rooms.map((room) => room.connected);
const tokens = () => asked.filter((line) => /token/.test(line));

it('всё поднялось — медиа соединяется, а встреча идёт: без этого остальное здесь ничего бы не значило', async () => {
  locks({ request: (_: string, __: object, run: (lock: object) => unknown) => Promise.resolve(run({})) });
  const meeting = await enter();
  await vi.waitFor(() => expect(connected()).toEqual([1]), SOON);
  expect(tokens()).toHaveLength(1);
  expect(meeting.ended.get()).toBeNull();
  expect(meeting.encryption.get()?.phase).toBe('starting');
});

it('ядро отказало одной команде — встреча идёт, и ключи её целы: о конце говорит только снимок (Р-198)', async () => {
  const sockets: Socket[] = [];
  class Socket {
    static OPEN = 1;
    readyState = 1;
    readonly sent: { type: string; command?: { commandId: string; type: string } }[] = [];
    onopen?: () => void;
    onmessage?: (event: { data: string }) => void;
    constructor() {
      sockets.push(this);
    }
    send = (data: string) => void this.sent.push(JSON.parse(data));
    receive = (packet: object) => this.onmessage?.({ data: JSON.stringify(packet) });
    close() {}
  }
  vi.stubGlobal('WebSocket', Socket);
  locks({ request: (_: string, __: object, run: (lock: object) => unknown) => Promise.resolve(run({})) });
  const meeting = await enter();
  const socket = sockets[0]!;
  socket.onopen?.();
  socket.receive({ type: 'authenticated', liveAfter: 1 });
  socket.receive({ type: 'snapshot', snapshot });
  const refused = meeting.command('participant.remove', undefined, 'boris').catch((error: unknown) => error);
  const { commandId } = socket.sent.flatMap(({ command }) =>
    command?.type === 'participant.remove' ? [command] : [],
  )[0]!;
  const reads = () => asked.filter((line) => line === 'GET').length;
  const before = reads();
  socket.receive({ type: 'error', commandId, status: 403, code: 'FORBIDDEN', message: 'Нет доступа' });
  expect(await refused).toMatchObject({ status: 403 });
  await vi.waitFor(() => expect(reads()).toBe(before + 1), SOON);
  await new Promise((resolve) => setTimeout(resolve));
  expect(meeting.ended.get()).toBeNull();
  expect(meeting.keys).not.toBeNull();
  expect(meeting.control.state.get()).toBe('connected');
});

/** Дорожка звука от участника — как её отдаёт событие подписки. */
function speak(identity: string) {
  const pc = new RTCPeerConnection({ encodedInsertableStreams: true } as RTCConfiguration);
  const source = Track.Source.Microphone;
  const track = Object.assign(new EventTarget(), {
    ...{
      receiver: pc.addTransceiver('audio').receiver,
      mediaStream: { id: identity },
      kind: 'audio',
      source,
    },
    ...{ attachedElements: [], mediaStreamTrack: {}, setVolume() {}, on: () => track, off: () => track },
  });
  const publication = { source, trackSid: `TR_${identity}`, track, isSubscribed: true, kind: 'audio' };
  rooms[0]!.emit(RoomEvent.TrackSubscribed, track, publication, { identity, trackPublications: new Map() });
}

it('открытый звук — только от бота музыки: чужое служебное слово у выдуманной строки и у живого человека его не даёт', async () => {
  locks({ request: (_: string, __: object, run: (lock: object) => unknown) => Promise.resolve(run({})) });
  const person = (id: string, service: string | null) =>
    ({ id, name: id, status: 'CONNECTED', generation: 0, service }) as Snapshot['participants'][number];
  const rows = (sequence: number, ...others: Snapshot['participants']) =>
    (told = { ...snapshot, sequence, participants: [...snapshot.participants, ...others] });
  rows(2, person('boris', null));
  const meeting = await enter();
  await vi.waitFor(() => expect(connected()).toEqual([1]), SOON);
  rows(3, person('boris', 'assistant'), person('ghost', 'assistant'), person('bot', 'music'));
  await meeting.refresh();
  for (const identity of ['boris', 'ghost', 'bot']) speak(identity);
  const modes = workers
    .flatMap((worker) => worker.of('bind-receiver'))
    .map(({ identity, mode }) => [identity, mode]);
  expect(modes).toEqual([
    ['boris', 'user'],
    ['ghost', 'user'],
    ['bot', 'service'],
  ]);
});

it('браузер ключей не удержит — конец своими словами, и медиа не соединялось', async () => {
  // Блокировок в этом браузере нет: сеанс ключей откажется сам, уже поверх поднятого слоя.
  locks(null);
  const meeting = await enter();
  expect(await ending(meeting)).toBe(
    'Эта встреча зашифрована. Войти в такие встречи пока можно только с компьютера, из свежей версии Chrome, Яндекс Браузера, Edge или Firefox',
  );
  expect(connected()).toEqual([0]);
  expect(tokens()).toEqual([]);
  expect(meeting.encryption.get()).toMatchObject({ phase: 'failed', failure: 'unsupported' });
});

it('связка не загрузилась — конец словами, и запущенная следом встреча открытой не стала', async () => {
  vi.doMock('./index', () => {
    throw new TypeError('Failed to fetch dynamically imported module');
  });
  vi.resetModules();
  expect(await ending(await enter())).toBe(
    'Не удалось загрузить шифрование. Перезагрузите страницу и войдите снова',
  );
  expect(connected()).toEqual([0]);
  expect(tokens()).toEqual([]);
});
