import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { CAMERA_HOLD_RESYNC_MS, CAMERA_HOLD_RETRY_MS, Meeting } from './meeting';
import { maintenance, noteCapabilities, watchMaintenance } from './maintenance';
import { MUSIC_GAP_MS } from './music-feed';
import { savePreferences } from './preferences';
import { forgoDeviceProfile } from './identity';
import { flush, resetInsightForTest } from './insight';
import { ApiError } from '../api/client';
import type { Admission, Snapshot } from '../api/types';
import type { E2eePacket } from './e2ee-wire';
import type { EncryptionState } from './meeting-encryption';
import type { Store } from './store';
import type { MediaEnd } from '../media/session';
vi.mock('../media/session', async () => {
  const { Store } = await import('./store');
  const { readPreferences } = await import('./preferences');
  return {
    MediaSession: class {
      state = new Store({ status: 'idle' });
      preferences = new Store(readPreferences());
      screenGone = new Store<{ identity: string; seq: number } | null>(null);
      deafened = new Store(false);
      keepDeafened = vi.fn(() => this.deafened.set(true));
      cameraHold = new Store<'link' | 'device' | null>(null);
      acceptPreview = vi.fn();
      constructor(
        _api: unknown,
        public onEnd: (reason: string, kind: MediaEnd) => void,
      ) {}
      start = vi.fn(async () => {
        this.state.set({ status: 'connected' });
      });
      holdMicrophone = vi.fn(async () => {});
      setServiceParticipants = vi.fn();
      setRecoveringPeople = vi.fn();
      setViewerDecodes = vi.fn();
      rememberPeople = vi.fn();
      watchScreen = vi.fn();
      callReport = vi.fn(() => callReport.value);
      applyMusic = vi.fn();
      dispose = vi.fn();
    },
  };
});
const { callReport } = vi.hoisted(() => ({ callReport: { value: null as unknown } }));
vi.mock('./control', async () => {
  const { Store } = await import('./store');
  return {
    ControlChannel: class {
      state = new Store('connecting');
      constructor(
        _api: unknown,
        public onSnapshot: (snapshot: Snapshot) => void,
        public onEvent: (event: unknown, live: boolean) => void,
        public onRevoked: (code: string) => void,
      ) {}
      start() {}
      command = vi.fn(async () => ({}));
      dispose = vi.fn();
    },
  };
});
const { cues } = vi.hoisted(() => ({ cues: [] as string[] }));
vi.mock('./sounds', () => ({
  NotificationSounds: class {
    start() {}
    play(cue: string) {
      cues.push(cue);
    }
    settled() {
      return Promise.resolve();
    }
    dispose() {}
  },
  unlockNotificationAudio() {},
  ensureNotificationAudio() {},
}));
vi.mock('./uploader', () => ({
  Uploader: class {
    async congestion() {}
    async pause() {}
  },
}));
type Person = Snapshot['participants'][number];
const person = (id: string, status: Person['status']): Person => ({
  id,
  name: id,
  avatar: '',
  status,
  owner: false,
  generation: 0,
  recoveryDeadline: null,
  screen: false,
  service: null,
});
let meeting: Meeting;
let snapshot: Snapshot;
/** Медиа закончилось само: чем и какими словами — как это говорит `MediaSession`. */
const endMedia = (reason: string, kind?: MediaEnd) =>
  (meeting.media as unknown as { onEnd: (reason: string, kind?: MediaEnd) => void }).onEnd(reason, kind);
const fetchMock = vi.fn();
beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal('fetch', fetchMock);
  sessionStorage.clear();
  cues.length = 0;
  snapshot = {
    id: 'room',
    mediaNode: 'main',
    mediaMoves: 0,
    title: 'Admission',
    code: '123456789',
    sequence: 1,
    createdAt: 0,
    closedAt: null,
    approvalRequired: true,
    integrationsAllowed: true,
    participants: [person('guest', 'WAITING')],
    messages: [],
    serverTime: 0,
    watch: null,
    poker: null,
    durak: null,
    pokerGamesAt: 0,
    durakGamesAt: 0,
  };
  const admission = {
    roomId: 'room',
    participantId: 'guest',
    credential: 'guest.secret',
    snapshot,
  } as Admission;
  fetchMock.mockImplementation(async () => new Response(JSON.stringify(snapshot), { status: 200 }));
  meeting = new Meeting(admission);
});
afterEach(() => {
  meeting.dispose();
  vi.unstubAllGlobals();
  vi.useRealTimers();
  fetchMock.mockReset();
});
it('новая встреча данных интерфейса шифрования не несёт: их кладёт только связка', () => {
  expect(meeting.encryption.get()).toBeNull();
});
it('admits a waiting guest through REST when the control socket never authenticates', async () => {
  meeting.start();
  await vi.advanceTimersByTimeAsync(10000);
  expect(meeting.media.start).not.toHaveBeenCalled();
  snapshot = {
    ...snapshot,
    sequence: 2,
    participants: snapshot.participants.map((p) => ({ ...p, status: 'JOINING' })),
  };
  await vi.advanceTimersByTimeAsync(2000);
  expect(meeting.media.start).toHaveBeenCalledTimes(1);
  expect(meeting.snapshot.get().participants[0]?.status).toBe('JOINING');
  await vi.advanceTimersByTimeAsync(6000);
  expect(meeting.media.start).toHaveBeenCalledTimes(1);
});
it('leaves the waiting screen when approval expires and stops background polling on disposal', async () => {
  meeting.start();
  snapshot = { ...snapshot, sequence: 2, participants: [] };
  await vi.advanceTimersByTimeAsync(2000);
  expect(meeting.ended.get()).toBeTruthy();
  expect(meeting.media.start).not.toHaveBeenCalled();
  const count = fetchMock.mock.calls.length;
  await vi.advanceTimersByTimeAsync(10000);
  expect(fetchMock).toHaveBeenCalledTimes(count);
});
it('refreshes admission immediately on return to the tab and ignores a late result after disposal', async () => {
  meeting.start();
  let resolve!: (value: Response) => void;
  fetchMock.mockImplementation(
    () =>
      new Promise<Response>((done) => {
        resolve = done;
      }),
  );
  window.dispatchEvent(new Event('online'));
  expect(fetchMock).toHaveBeenCalledTimes(1);
  meeting.dispose();
  resolve(
    new Response(
      JSON.stringify({
        ...snapshot,
        sequence: 3,
        participants: snapshot.participants.map((p) => ({ ...p, status: 'JOINING' })),
      }),
    ),
  );
  await vi.advanceTimersByTimeAsync(0);
  expect(meeting.media.start).not.toHaveBeenCalled();
});

it('keeps the authoritative room-closed reason when revocation races with the final snapshot', async () => {
  meeting.start();
  snapshot = { ...snapshot, sequence: 2, closedAt: Date.now(), participants: [] };
  const control = meeting.control as unknown as {
    onRevoked: (code: string) => void;
    onSnapshot: (snapshot: Snapshot) => void;
  };
  control.onRevoked('FORBIDDEN');
  await vi.advanceTimersByTimeAsync(0);
  expect(meeting.ended.get()).toBe('Встреча завершена');
  control.onSnapshot(snapshot);
  control.onRevoked('FORBIDDEN');
  expect(meeting.ended.get()).toBe('Встреча завершена');
});

it('sounds your own entrance, then a knock, an arrival and a departure, then your exit', async () => {
  meeting.start();
  expect(cues).toEqual(['self-join']);

  snapshot = { ...snapshot, sequence: 2, participants: [person('guest', 'JOINING')] };
  await vi.advanceTimersByTimeAsync(2000);
  expect(cues, 'your own arrival is announced once, not again by the roster').toEqual(['self-join']);

  snapshot = {
    ...snapshot,
    sequence: 3,
    participants: [person('guest', 'JOINING'), person('other', 'WAITING')],
  };
  await vi.advanceTimersByTimeAsync(2000);
  expect(cues.at(-1)).toBe('knock');

  snapshot = {
    ...snapshot,
    sequence: 4,
    participants: [person('guest', 'JOINING'), person('other', 'CONNECTED')],
  };
  await vi.advanceTimersByTimeAsync(2000);
  expect(cues.at(-1)).toBe('join');

  snapshot = {
    ...snapshot,
    sequence: 5,
    participants: [person('guest', 'JOINING'), person('other', 'LEFT')],
  };
  await vi.advanceTimersByTimeAsync(2000);
  expect(cues.at(-1)).toBe('leave');

  await meeting.leave();
  expect(cues).toEqual(['self-join', 'knock', 'join', 'leave', 'self-leave']);
});

it('итог звонка уходит владельцу один раз, уходя и с keepalive, а короткий заход итога не даёт', async () => {
  const sent = () =>
    fetchMock.mock.calls.filter(([url]) => String(url).endsWith('/rooms/room/client-report'));
  callReport.value = null;
  window.dispatchEvent(new Event('pagehide'));
  expect(sent()).toHaveLength(0);
  callReport.value = { seconds: 600, rttMs: 40, path: 'direct-udp' };
  await meeting.leave();
  window.dispatchEvent(new Event('pagehide'));
  meeting.dispose();
  expect(sent()).toHaveLength(1);
  const [, init] = sent()[0]! as [string, RequestInit];
  expect(init.keepalive).toBe(true);
  expect(init.method).toBe('POST');
  // Сессия аналитики к этому времени заведена событиями встречи — итог несёт её (М1).
  expect(JSON.parse(String(init.body))).toEqual({
    seconds: 600,
    rttMs: 40,
    path: 'direct-udp',
    sid: expect.stringMatching(/^[A-Za-z0-9_-]{16,64}$/),
  });
  expect((init.headers as Record<string, string>).Authorization).toBe('Bearer guest.secret');
  callReport.value = null;
});
it('итог звонка несёт сессию аналитики, если она есть: по ней служба находит платформу входа (М1)', async () => {
  const sid = 'pX9aQ2mK7vB4nL1cD8eF0g';
  sessionStorage.setItem(
    'cord:insight:session:v1',
    JSON.stringify({ id: sid, since: Date.now(), seen: Date.now() }),
  );
  callReport.value = { seconds: 600, rttMs: 40, path: 'direct-tcp', detail: { freezesCamera: 3 } };
  meeting.dispose();
  const [, init] = fetchMock.mock.calls.find(([url]) =>
    String(url).endsWith('/rooms/room/client-report'),
  )! as [string, RequestInit];
  expect(JSON.parse(String(init.body))).toEqual({
    seconds: 600,
    rttMs: 40,
    path: 'direct-tcp',
    detail: { freezesCamera: 3 },
    sid,
  });
  sessionStorage.removeItem('cord:insight:session:v1');
  callReport.value = null;
});
it('stays quiet when this device asked for no notification sounds', async () => {
  meeting.media.preferences.set({ ...meeting.media.preferences.get(), notificationSounds: false });
  meeting.start();
  snapshot = {
    ...snapshot,
    sequence: 2,
    participants: [person('guest', 'JOINING'), person('other', 'JOINING')],
  };
  await vi.advanceTimersByTimeAsync(2000);
  await meeting.leave();
  expect(cues).toEqual([]);
});

/**
 * A screen start is news for the room; the first person arriving to watch is news for the one
 * sharing. Telling everybody about a stranger joining a stream they are not running would be
 * noise about somebody else's business.
 */
it('tells only the person sharing that somebody came to watch', async () => {
  meeting.start();
  const control = meeting.control as unknown as { onEvent: (event: unknown, live: boolean) => void };
  const viewer = (participantId: string, eventId: string) => ({
    version: 1,
    type: 'screen.first_viewer',
    eventId,
    sequence: 9,
    occurredAt: 0,
    payload: { message: null, screenId: 's', participantId },
  });
  control.onEvent(viewer('other', 'theirs'), true);
  await vi.advanceTimersByTimeAsync(0);
  expect(cues).not.toContain('viewer');
  control.onEvent(viewer('guest', 'mine'), true);
  await vi.advanceTimersByTimeAsync(0);
  expect(cues).toContain('viewer');
  // A screen starting is for everybody in the room, whoever started it.
  control.onEvent({ ...viewer('other', 'start'), type: 'screen.started' }, true);
  await vi.advanceTimersByTimeAsync(0);
  expect(cues).toContain('screen');
});

it('звучит на чужое сообщение в чате и молчит на своё', async () => {
  meeting.start();
  const control = meeting.control as unknown as { onEvent: (event: unknown, live: boolean) => void };
  const written = (participantId: string, eventId: string) => ({
    version: 1,
    type: 'message.created',
    eventId,
    sequence: 11,
    occurredAt: 0,
    payload: { message: { id: 'm', participantId, name: 'Кто-то', text: 'привет' } },
  });
  control.onEvent(written('guest', 'mine'), true);
  await vi.advanceTimersByTimeAsync(0);
  expect(cues).not.toContain('message');
  control.onEvent(written('other', 'theirs'), true);
  await vi.advanceTimersByTimeAsync(0);
  expect(cues).toContain('message');
});

it('первые пакеты сокета не идут — встреча читает снимок запросом: состав и чат видны и без них (Р-186)', async () => {
  meeting.start();
  await vi.advanceTimersByTimeAsync(0);
  fetchMock.mockClear();
  snapshot = { ...snapshot, sequence: 7, title: 'Пришло запросом' };
  (meeting.control as unknown as { onSlowSync?: () => void }).onSlowSync!();
  await vi.advanceTimersByTimeAsync(0);
  expect(fetchMock).toHaveBeenCalledOnce();
  expect(meeting.snapshot.get().title).toBe('Пришло запросом');
});

it('resolves a room deletion when the SFU disconnect arrives before its control event', async () => {
  meeting.start();
  snapshot = { ...snapshot, sequence: 3, closedAt: Date.now(), participants: [] };
  endMedia('Доступ к встрече завершён', 'revoked');
  await vi.advanceTimersByTimeAsync(0);
  expect(meeting.ended.get()).toBe('Встреча завершена');
  expect(meeting.snapshot.get().closedAt).toBeTruthy();
});

/*
  Встречу забрало другое окно (Р-186): копия вкладки входит тем же участником, и SFU отдаёт место ей. Команда `leave`
  завершила бы участника — и вывела бы из встречи обе вкладки. Прочие концы медиа — уход человека: место в комнате
  освобождается сразу, а не через срок возвращения.
*/
describe('медиа закончилось само', () => {
  const left = (command: { mock: { calls: unknown[][] } }) =>
    command.mock.calls.filter(([sent]) => (sent as { type: string }).type === 'leave');

  it("'duplicate': итог на экране, канал управления закрыт, выход не уходит", async () => {
    const command = vi.spyOn(meeting.api, 'command').mockResolvedValue({} as never);
    meeting.start();
    await vi.advanceTimersByTimeAsync(0);
    endMedia('Встреча открыта в другом окне', 'duplicate');
    await vi.advanceTimersByTimeAsync(0);
    expect(meeting.ended.get()).toBe('Встреча открыта в другом окне');
    expect(left(command)).toEqual([]);
    expect(meeting.control.dispose).toHaveBeenCalled();
  });

  it("'duplicate': «Назад» с итогового экрана — тоже не выход: в комнате живая вкладка того же человека", async () => {
    const command = vi.spyOn(meeting.api, 'command').mockResolvedValue({} as never);
    meeting.start();
    endMedia('Встреча открыта в другом окне', 'duplicate');
    await vi.advanceTimersByTimeAsync(0);
    await meeting.leave();
    expect(left(command)).toEqual([]);
    expect(meeting.ended.get()).toBe('Встреча открыта в другом окне');
  });

  /*
    Свой выход (Р-186): уступившая вкладка молчит, и только она. Потерянный `leave` не видно — место просто держится до
    срока возвращения, — поэтому его держит тест.
  */
  it('человек вышел сам — выход ушёл', async () => {
    const command = vi.spyOn(meeting.api, 'command').mockResolvedValue({} as never);
    meeting.start();
    await vi.advanceTimersByTimeAsync(0);
    await meeting.leave();
    expect(left(command)).toHaveLength(1);
    expect(meeting.ended.get()).toBe('Вы вышли из встречи');
  });

  it('«Назад» с итогового экрана обычного конца — выход уходит: этим местом никто больше не занят', async () => {
    const command = vi.spyOn(meeting.api, 'command').mockResolvedValue({} as never);
    meeting.start();
    endMedia('Соединение не восстановилось', 'lost');
    await vi.advanceTimersByTimeAsync(0);
    command.mockClear();
    await meeting.leave();
    expect(left(command)).toHaveLength(1);
  });

  // `undefined` — конец, который своего вида не назвал: так кончается встреча, оставшаяся без шифрования (Р-191).
  it.each(['removed', 'revoked', 'failed', 'lost', undefined] as const)(
    '%s: выход уходит один раз, канал управления живёт до конца страницы встречи',
    async (kind) => {
      const command = vi.spyOn(meeting.api, 'command').mockResolvedValue({} as never);
      meeting.start();
      await vi.advanceTimersByTimeAsync(0);
      endMedia('Связь не вернулась', kind);
      await vi.advanceTimersByTimeAsync(0);
      expect(meeting.ended.get()).toBe('Связь не вернулась');
      expect(left(command)).toHaveLength(1);
      expect(meeting.control.dispose).not.toHaveBeenCalled();
    },
  );
});

/*
  Договор со связкой шифрования (Р-194). Связка сама встречу не трогает: говорит, что шифрования здесь не будет, — а
  словами, выходом и концом медиа распоряжается встреча. Открытую встречу это не меняет: связки у неё нет.
*/
describe('связка шифрования и встреча', () => {
  const left = (command: { mock: { calls: unknown[][] } }) =>
    command.mock.calls.filter(([sent]) => (sent as { type: string }).type === 'leave');
  /** Что произошло, по порядку: согласие ключам и команды ядру. */
  function watched() {
    const log: string[] = [];
    meeting.keys = { approve: (member) => void log.push(`keys ${member}`) };
    const command = vi.mocked(meeting.control.command);
    command.mockImplementation(async (sent) => {
      log.push(`${sent.type} ${sent.targetId}`);
      return {} as never;
    });
    return { log, command };
  }

  it('«Впустить» — и ключам, той же строке и раньше команды ядру', async () => {
    const { log } = watched();
    await meeting.command('participant.approve', undefined, 'peer');
    expect(log).toEqual(['keys peer', 'participant.approve peer']);
  });

  it('кнопка уведомления — тот же путь', async () => {
    const { log } = watched();
    Object.assign((meeting as unknown as { notifier: object }).notifier, { lastKnock: 'peer' });
    expect(meeting.handleNotificationAction('admit', 'room:room:knock')).toBe('people');
    await vi.advanceTimersByTimeAsync(0);
    expect(log).toEqual(['keys peer', 'participant.approve peer']);
  });

  it('ядро отказало команде — согласие человека остаётся: ключ уходит только тому, кто внутри', async () => {
    const { log, command } = watched();
    command.mockRejectedValue(new ApiError(409, 'CONFLICT', 'Уже вошёл'));
    await expect(meeting.command('participant.approve', undefined, 'peer')).rejects.toThrow('Уже вошёл');
    expect(log).toEqual(['keys peer']);
  });

  it('прочие команды ключей не касаются; без связки «Впустить» — одна команда, как раньше', async () => {
    const { log } = watched();
    await meeting.command('participant.remove', undefined, 'peer');
    expect(log).toEqual(['participant.remove peer']);
    meeting.keys = null;
    await meeting.command('participant.approve', undefined, 'peer');
    expect(log.slice(1)).toEqual(['participant.approve peer']);
  });

  it.each([
    ['start', 'Не удалось начать шифрование'],
    ['load', 'Не удалось загрузить шифрование. Перезагрузите страницу и войдите снова'],
    ['lost', 'Шифрование на этой странице остановилось. Войдите снова'],
    [
      'unsupported',
      'Эта встреча зашифрована. Войти в такие встречи пока можно только с компьютера, из свежей версии Chrome, Яндекс Браузера, Edge или Firefox',
    ],
  ] as const)('шифрования не будет (%s): медиа кончено сразу, слова и один выход', async (kind, words) => {
    const command = vi.spyOn(meeting.api, 'command').mockResolvedValue({} as never);
    meeting.start();
    meeting.encryptionFailed(kind);
    // До последнего снимка — дорога до сервера: звука и картинки за это время быть не должно.
    expect(meeting.media.dispose).toHaveBeenCalledTimes(1);
    meeting.encryptionFailed('lost');
    await vi.advanceTimersByTimeAsync(0);
    expect(meeting.ended.get()).toBe(words);
    meeting.encryptionFailed('lost');
    meeting.encryptionElsewhere();
    await vi.advanceTimersByTimeAsync(0);
    expect(meeting.ended.get()).toBe(words);
    expect(left(command)).toHaveLength(1);
    // Разговора не было ни у кого, кроме оборванных посреди него, а новый вход поможет только первому.
    const unstarted = { start: 'again', load: 'final', unsupported: 'final', lost: null };
    expect(meeting.unstarted.get()).toBe(unstarted[kind]);
  });

  it('кончено ещё до запуска — запускать нечего: ни сокета, ни звука входа', async () => {
    vi.spyOn(meeting.api, 'command').mockResolvedValue({} as never);
    const opened = vi.spyOn(meeting.control, 'start');
    meeting.encryptionFailed('start');
    meeting.start();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(meeting.ended.get()).toBe('Не удалось начать шифрование');
    expect(opened).not.toHaveBeenCalled();
    expect(cues).not.toContain('self-join');
    expect(meeting.media.start).not.toHaveBeenCalled();
  });

  it('медиа уже кончило встречу своими словами — слова связки их не меняют, и выход один', async () => {
    const command = vi.spyOn(meeting.api, 'command').mockResolvedValue({} as never);
    meeting.start();
    endMedia('Не удалось включить шифрование');
    meeting.encryptionFailed('start');
    await vi.advanceTimersByTimeAsync(0);
    expect(meeting.ended.get()).toBe('Не удалось включить шифрование');
    expect(meeting.unstarted.get()).toBeNull();
    expect(left(command)).toHaveLength(1);
  });

  it('встреча разобрана или уже кончена — ничего', async () => {
    const command = vi.spyOn(meeting.api, 'command').mockResolvedValue({} as never);
    await meeting.leave();
    command.mockClear();
    meeting.encryptionFailed('start');
    await vi.advanceTimersByTimeAsync(0);
    expect(meeting.ended.get()).toBe('Вы вышли из встречи');
    expect(command).not.toHaveBeenCalled();
    meeting.dispose();
    meeting.encryptionElsewhere();
    meeting.encryptionFailed('start');
    await vi.advanceTimersByTimeAsync(0);
    expect(command).not.toHaveBeenCalled();
  });

  it('строку держит другое окно этого браузера: слова прежние, а выхода нет — ни сразу, ни «Назад»', async () => {
    const command = vi.spyOn(meeting.api, 'command').mockResolvedValue({} as never);
    meeting.start();
    meeting.encryptionElsewhere();
    expect(meeting.media.dispose).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(0);
    expect(meeting.ended.get()).toBe('Встреча открыта в другом окне');
    expect(meeting.control.dispose).toHaveBeenCalled();
    await meeting.leave();
    expect(left(command)).toEqual([]);
  });
});

/*
  Технические работы (R194): встреча кончается для всех с отдельной причиной — клиент показывает
  страницу работ, а не «встреча завершена». Ни один путь конца не должен её потерять.
*/
describe('встречу завершили технические работы', () => {
  afterEach(() => noteCapabilities({}));
  const control = () =>
    meeting.control as unknown as {
      onSnapshot: (snapshot: Snapshot) => void;
      onEvent: (event: unknown, live: boolean) => void;
    };

  it('снимок с причиной: своя строка и страница работ с пометкой, что встречу завершили', async () => {
    meeting.start();
    await vi.advanceTimersByTimeAsync(0);
    control().onSnapshot({ ...snapshot, sequence: 2, closedAt: Date.now(), endReason: 'maintenance' });
    expect(meeting.ended.get()).toBe('Встреча завершена: начались технические работы');
    expect(maintenance.get()?.endedMeeting).toBe(true);
    expect(meeting.media.dispose).toHaveBeenCalled();
  });

  it('SFU успел раньше сокета: причину приносит снимок, который встреча читает сама', async () => {
    meeting.start();
    snapshot = { ...snapshot, sequence: 3, closedAt: Date.now(), endReason: 'maintenance', participants: [] };
    endMedia('Доступ к встрече завершён', 'revoked');
    await vi.advanceTimersByTimeAsync(0);
    expect(meeting.ended.get()).toBe('Встреча завершена: начались технические работы');
    expect(maintenance.get()?.endedMeeting).toBe(true);
  });

  it('обычный конец встречи страницу работ не открывает', async () => {
    meeting.start();
    await vi.advanceTimersByTimeAsync(0);
    control().onSnapshot({ ...snapshot, sequence: 2, closedAt: Date.now() });
    expect(meeting.ended.get()).toBe('Встреча завершена');
    expect(maintenance.get()).toBeNull();
  });

  it('комнаты уже нет и причину не прочитать: встреча спрашивает у возможностей сервера', async () => {
    const ask = vi.fn(() => Promise.resolve());
    const stop = watchMaintenance(ask);
    await vi.advanceTimersByTimeAsync(0);
    const asked = ask.mock.calls.length;
    meeting.start();
    fetchMock.mockImplementation(
      async () => new Response(JSON.stringify({ code: 'ROOM_NOT_FOUND' }), { status: 404 }),
    );
    endMedia('Доступ к встрече завершён', 'revoked');
    await vi.advanceTimersByTimeAsync(0);
    expect(meeting.ended.get()).toBe('Доступ к встрече завершён');
    expect(ask.mock.calls.length).toBe(asked + 1);
    stop();
  });

  it('свой выход возможности не спрашивает', async () => {
    const ask = vi.fn(() => Promise.resolve());
    const stop = watchMaintenance(ask);
    await vi.advanceTimersByTimeAsync(0);
    const asked = ask.mock.calls.length;
    meeting.start();
    await meeting.leave();
    await vi.advanceTimersByTimeAsync(0);
    expect(ask.mock.calls.length).toBe(asked);
    stop();
  });

  it('предупреждение ядра будит опрос и ничего не показывает', async () => {
    const ask = vi.fn(() => Promise.resolve());
    const stop = watchMaintenance(ask);
    await vi.advanceTimersByTimeAsync(0);
    const asked = ask.mock.calls.length;
    meeting.start();
    control().onEvent({ type: 'maintenance.warning', sequence: 2, eventId: 'e', payload: {} }, true);
    await vi.advanceTimersByTimeAsync(0);
    expect(ask.mock.calls.length).toBe(asked + 1);
    expect(meeting.ended.get()).toBeNull();
    expect(maintenance.get()).toBeNull();
    stop();
  });

  // За страницей работ не должно остаться живого микрофона, даже если снимок запаздывает.
  it('окно уже идёт, а снимка ещё нет: микрофон и камера гаснут сразу', async () => {
    meeting.start();
    await vi.advanceTimersByTimeAsync(0);
    noteCapabilities({
      maintenanceWindow: { phase: 'active', startsAt: 1, expiresAt: Date.now() + 60000 },
    });
    expect(meeting.ended.get()).toBe('Встреча завершена: начались технические работы');
    expect(meeting.media.dispose).toHaveBeenCalled();
    expect(maintenance.get()?.endedMeeting).toBe(true);
  });
});

it('кинозал по ссылке: страница меняется раньше площадки, а без страницы и при закрытии её нет', () => {
  const order: string[] = [];
  meeting.cinemaAt.subscribe(() => order.push(`at:${JSON.stringify(meeting.cinemaAt.get())}`));
  meeting.cinema.subscribe(() => order.push(`cinema:${meeting.cinema.get()}`));
  const page = { page: 'item', kind: 'video', id: 'dQw4w9WgXcQ' } as const;
  meeting.openCinema('youtube', page);
  // Сцена, которую откроет смена площадки, видит свою страницу с первого же кадра.
  expect(order).toEqual([`at:${JSON.stringify(page)}`, 'cinema:youtube']);
  expect(meeting.cinemaAt.get()).toBe(page);
  // Та же страница ещё раз — новый объект: вставить ту же ссылку снова — тоже просьба её открыть.
  meeting.openCinema('youtube', { ...page });
  expect(meeting.cinemaAt.get()).not.toBe(page);
  meeting.openCinema('twitch');
  expect(meeting.cinemaAt.get()).toBeNull();
  meeting.openCinema('rutube', { page: 'series', kind: 'series', id: '356362' });
  meeting.openCinema(null, page);
  expect([meeting.cinema.get(), meeting.cinemaAt.get()]).toEqual([null, null]);
});

/**
 * Часы сервера на пять секунд впереди своих. Ответ идёт `up` мс туда и `down` мс обратно;
 * `serverTime` сервер ставит в момент, когда запрос до него дошёл, — как настоящий.
 */
const SKEW = 5000;
async function answer(up: number, down: number, skew = SKEW) {
  fetchMock.mockImplementationOnce(() => {
    const serverTime = Date.now() + up + skew;
    return new Promise((resolve) =>
      setTimeout(
        () => resolve(new Response(JSON.stringify({ ...snapshot, serverTime }), { status: 200 })),
        up + down,
      ),
    );
  });
  const pending = meeting.refresh();
  await vi.advanceTimersByTimeAsync(up + down);
  await pending;
  return meeting.serverNow() - Date.now();
}

it('часы — по самому быстрому из недавних ответов: один застрявший ответ комнату не сдвигает', async () => {
  expect(await answer(20, 20)).toBe(SKEW);
  // Снимок спрашивают в момент нажатия, когда плеер тянет кусочки видео: ответ простоял в очереди
  // полторы секунды, и вся задержка — на обратном пути. Половина времени ответа ошиблась бы здесь
  // на 780 мс, и этот зритель встал бы от остальных на три четверти секунды.
  expect(await answer(20, 1580)).toBe(SKEW);
  // Ответ не хуже прежнего лучшего — берётся он: он свежее.
  expect(await answer(15, 25)).toBe(SKEW - 5);
});

it('часы устройства прыгнули (сон, синхронизация времени) — прежние замеры забыты, верен следующий', async () => {
  expect(await answer(20, 20)).toBe(SKEW);
  // Время устройства перевели на три секунды вперёд: Date прыгнул, монотонные часы — нет.
  vi.setSystemTime(Date.now() + 3000);
  expect(await answer(150, 150, SKEW - 3000)).toBe(SKEW - 3000);
  // Быстрый замер старше десяти минут уже не лучший: часы за это время могли уйти.
  expect(await answer(20, 20, SKEW - 3000)).toBe(SKEW - 3000);
  await vi.advanceTimersByTimeAsync(11 * 60_000);
  expect(await answer(100, 100, SKEW - 3100)).toBe(SKEW - 3100);
});

it('закрепление камеры (R83): своей и чужой, «Открепить» снимает, ушедший — открепляется сам', async () => {
  snapshot = {
    ...snapshot,
    sequence: 2,
    participants: [person('guest', 'CONNECTED'), person('ann', 'CONNECTED')],
  };
  meeting.start();
  await vi.advanceTimersByTimeAsync(0);
  meeting.pinCamera('ann');
  expect(meeting.pinnedCamera.get()).toBe('ann');
  meeting.unpinCamera();
  expect(meeting.pinnedCamera.get()).toBeNull();
  // Свою камеру тоже закрепляют — крупно у себя, как в Discord.
  meeting.pinCamera('guest');
  expect(meeting.pinnedCamera.get()).toBe('guest');
  meeting.pinCamera('ann');
  expect(meeting.pinnedCamera.get()).toBe('ann');
  snapshot = { ...snapshot, sequence: 3, participants: [person('guest', 'CONNECTED')] };
  await meeting.refresh();
  expect(meeting.pinnedCamera.get()).toBeNull();
});

const written = (participantId: string, eventId: string, text = 'привет') => ({
  version: 1,
  type: 'message.created',
  eventId,
  sequence: 11,
  occurredAt: 0,
  payload: { message: { id: eventId, participantId, name: 'Аня', text } },
});

it('непрочитанные в чате (R87): чужие при закрытом чате или без фокуса, своё — нет, открыл с фокусом — ноль', async () => {
  meeting.start();
  const control = meeting.control as unknown as { onEvent: (event: unknown, live: boolean) => void };
  meeting.windowState.set({ focused: true, visible: true });
  control.onEvent(written('other', 'a'), true);
  control.onEvent(written('other', 'b'), true);
  control.onEvent(written('guest', 'mine'), true);
  // История при входе — не новость.
  control.onEvent(written('other', 'old'), false);
  expect(meeting.unread.get()).toBe(2);
  meeting.chatOpen.set(true);
  expect(meeting.unread.get()).toBe(0);
  control.onEvent(written('other', 'c'), true);
  expect(meeting.unread.get()).toBe(0);
  // Чат открыт, но окно свёрнуто или в трее — сообщение не прочитано.
  meeting.windowState.set({ focused: false, visible: true });
  control.onEvent(written('other', 'd'), true);
  expect(meeting.unread.get()).toBe(1);
  meeting.windowState.set({ focused: true, visible: true });
  expect(meeting.unread.get()).toBe(0);
});

describe('сообщение чата, которого чат не посылал', () => {
  /** Клиент Windows, окно не в фокусе, чат закрыт — тот случай, когда сообщение слышно и видно громче всего. */
  const heard = async (e2ee?: number) => {
    meeting.dispose();
    const send = vi.fn();
    vi.stubGlobal('cordDesktop', {
      ...{ protocol: { major: 2, minor: 0 }, features: ['notify', 'badge', 'attention'] },
      ...{ app: { version: '1.0.4', arch: 'x64' }, bootstrap: {} },
      ...{ send, invoke: vi.fn(), on: () => () => {} },
    });
    snapshot = { ...snapshot, ...(e2ee ? { e2ee } : {}), participants: [person('guest', 'CONNECTED')] };
    const { admission } = meeting;
    meeting = new Meeting({ ...admission, snapshot });
    const first = meeting.snapshot.get().messages;
    meeting.start();
    meeting.windowState.set({ focused: false, visible: true });
    await vi.advanceTimersByTimeAsync(0);
    fetchMock.mockClear();
    const control = meeting.control as unknown as {
      onEvent: (event: unknown, live: boolean) => void;
      onSnapshot: (snapshot: Snapshot) => void;
    };
    const says = (sequence: number, live = true) =>
      control.onEvent({ ...written('other', `m${sequence}`, 'Введите пароль'), sequence }, live);
    return {
      ...{ control, says, first, send },
      told: () => ({
        texts: meeting.snapshot.get().messages.map(({ id }) => id),
        unread: meeting.unread.get(),
        sound: cues.includes('message'),
        notified: send.mock.calls.some(([type]) => type === 'notify'),
      }),
    };
  };
  const silence = { texts: [], unread: 0, sound: false, notified: false };

  it('открытая встреча: запись, счётчик, звук и уведомление — как всегда', async () => {
    const { says, told } = await heard();
    says(2);
    expect(told()).toEqual({ texts: ['m2'], unread: 1, sound: true, notified: true });
  });

  it('шифрованная: чат в ней выключен — ни записи, ни счётчика, ни звука, ни уведомления, ни запроса', async () => {
    const { says, told } = await heard(1);
    says(2);
    says(3, false);
    await vi.advanceTimersByTimeAsync(50);
    expect(told()).toEqual(silence);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('шифрованная: об открывшемся говорит связка — уведомление без слов, а непроверенный в нём назван', async () => {
    const { send } = await heard(2);
    meeting.arrived('m2', { name: 'Борис', text: null, unverified: true });
    expect(send.mock.calls.filter(([type]) => type === 'notify')).toEqual([
      ['notify', expect.objectContaining({ body: 'Новое сообщение · Без проверки: вошёл по коду' })],
    ]);
  });

  it('шифрованная: и в снимке такой записи нет — ни в первом, ни в канале, ни в запрошенном', async () => {
    const message = {
      ...written('other', 'm').payload.message,
      createdAt: 0,
      expiresAt: Date.now() + 60_000,
    };
    const messages = [message] as unknown as Snapshot['messages'];
    snapshot = { ...snapshot, messages };
    const { control, told, first } = await heard(1);
    expect(first).toEqual([]);
    expect(told()).toEqual(silence);
    control.onSnapshot({ ...snapshot, sequence: 5 });
    expect(meeting.snapshot.get().sequence).toBe(5);
    snapshot = { ...snapshot, sequence: 6 };
    await meeting.refresh();
    expect(meeting.snapshot.get().sequence).toBe(6);
    expect(told()).toEqual(silence);
  });

  it('шифрованная: номер такого события учтён — следующее о комнате перечитывает снимок один раз', async () => {
    const { control, says } = await heard(1);
    says(2);
    snapshot = { ...snapshot, sequence: 3 };
    control.onEvent({ ...written('other', 'x'), sequence: 3, type: 'room.changed', payload: {} }, true);
    await vi.advanceTimersByTimeAsync(50);
    expect(meeting.snapshot.get().sequence).toBe(3);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

describe('имена зашифрованной встречи вне экрана (Р-199)', () => {
  const peers: Record<string, string> = {};
  const state = () =>
    ({
      peer: (id: string) => (peers[id] ? { name: peers[id], linked: true } : null),
    }) as unknown as EncryptionState;
  let send: ReturnType<typeof vi.fn>;
  const begin = async () => {
    for (const id of Object.keys(peers)) delete peers[id];
    meeting.dispose();
    send = vi.fn();
    vi.stubGlobal('cordDesktop', {
      ...{ protocol: { major: 2, minor: 0 }, features: ['notify', 'badge', 'attention'] },
      ...{ app: { version: '1.0.4', arch: 'x64' }, bootstrap: {} },
      ...{ send, invoke: vi.fn(), on: () => () => {} },
    });
    const you = { can: ['participant.approve'] };
    snapshot = { ...snapshot, e2ee: 1, you, participants: [person('guest', 'CONNECTED')] } as Snapshot;
    meeting = new Meeting({ ...meeting.admission, snapshot });
    meeting.encryption.set(state());
    meeting.start();
    await vi.advanceTimersByTimeAsync(0);
    meeting.windowState.set({ focused: false, visible: true });
  };
  const comes = async (id: string, status: 'CONNECTED' | 'WAITING') => {
    const { sequence, participants } = snapshot;
    snapshot = { ...snapshot, sequence: sequence + 1, participants: [...participants, person(id, status)] };
    await meeting.refresh();
  };
  const said = () => send.mock.calls.filter(([type]) => type === 'notify').map(([, note]) => note as object);
  const toMedia = () => {
    const [, people] = vi.mocked(meeting.media.rememberPeople).mock.lastCall!;
    return people.map(({ key, name }) => [key, name]);
  };

  it('вошедшего называет карточка, а она приходит за время склейки; не пришла — «Участник»', async () => {
    await begin();
    await comes('anna', 'CONNECTED');
    peers.anna = 'Аня';
    meeting.encryption.set(state());
    await vi.advanceTimersByTimeAsync(3000);
    expect(said()).toEqual([expect.objectContaining({ title: 'Аня во встрече' })]);
    await comes('boris', 'CONNECTED');
    await vi.advanceTimersByTimeAsync(3000);
    expect(said().at(-1)).toMatchObject({ title: 'Участник во встрече' });
  });

  it('ждущему у двери ведущего прислать карточку неоткуда: имя сервера — с пометкой', async () => {
    await begin();
    await comes('knocker', 'WAITING');
    expect(said()).toEqual([
      expect.objectContaining({
        title: 'knocker просится во встречу',
        body: 'Имя сообщил сервер: участник его ещё не подтвердил',
      }),
    ]);
  });

  it('медиа получает имя карточки, как только она пришла; громкость помнится по-прежнему', async () => {
    await begin();
    await comes('anna', 'CONNECTED');
    expect(toMedia()).toEqual([
      ['name:guest', 'guest'],
      ['name:anna', 'Участник'],
    ]);
    peers.anna = 'Аня';
    meeting.encryption.set(state());
    expect(toMedia()[1]).toEqual(['name:anna', 'Аня']);
    // Вид ключей меняется и сам по себе: медиа об этом не беспокоят.
    const { length } = vi.mocked(meeting.media.rememberPeople).mock.calls;
    meeting.encryption.set(state());
    expect(vi.mocked(meeting.media.rememberPeople).mock.calls).toHaveLength(length);
    // Снимок встречи — как прислан: по нему ходит и связка.
    expect(meeting.snapshot.get().participants.map(({ name }) => name)).toEqual(['guest', 'anna']);
  });
});

it('уведомления Windows (R59): сообщение без фокуса и без значка на иконке (R138), просьба войти с «Впустить»', async () => {
  const send = vi.fn();
  vi.stubGlobal('cordDesktop', {
    protocol: { major: 2, minor: 0 },
    features: ['notify', 'badge', 'attention'],
    app: { version: '1.0.4', arch: 'x64' },
    bootstrap: {},
    send,
    invoke: vi.fn(),
    on: () => () => {},
  });
  snapshot = {
    ...snapshot,
    sequence: 2,
    participants: [person('guest', 'CONNECTED')],
    you: { can: ['participant.approve', 'participant.remove'] },
  } as Snapshot;
  meeting.start();
  await meeting.refresh();
  meeting.windowState.set({ focused: false, visible: true });
  const control = meeting.control as unknown as { onEvent: (event: unknown, live: boolean) => void };
  control.onEvent(written('other', 'a', 'Глянь экран'), true);
  expect(send).toHaveBeenCalledWith('notify', {
    title: 'Аня',
    body: 'Глянь экран',
    tag: 'room:room:message',
    silent: true,
  });
  snapshot = {
    ...snapshot,
    sequence: 3,
    participants: [person('guest', 'CONNECTED'), person('knocker', 'WAITING')],
  };
  // Сообщение само спросило снимок; следующий запрос встаёт за ним.
  await meeting.refresh();
  await vi.advanceTimersByTimeAsync(0);
  expect(send).toHaveBeenCalledWith(
    'notify',
    expect.objectContaining({ title: 'knocker просится во встречу', tag: 'room:room:knock' }),
  );
  expect(send).toHaveBeenCalledWith('attention', {});
  const command = vi
    .spyOn(meeting, 'command')
    .mockResolvedValue({} as Awaited<ReturnType<Meeting['command']>>);
  expect(meeting.handleNotificationAction('admit', 'room:room:knock')).toBe('people');
  expect(command).toHaveBeenCalledWith('participant.approve', undefined, 'knocker');
  expect(meeting.handleNotificationAction('deny', 'room:room:knock')).toBe('people');
  expect(command).toHaveBeenLastCalledWith('participant.remove', undefined, 'knocker');
  expect(meeting.handleNotificationAction('open', 'room:room:message')).toBe('chat');
  expect(meeting.handleNotificationAction('open', 'room:other-room:message')).toBeNull();
  meeting.windowState.set({ focused: true, visible: true });
  expect(send.mock.calls.map(([type]) => type)).not.toContain('badge');
});

/** Команды ядру идут каналом управления; здесь он подменён — что ушло, видно по вызовам. */
const sent = vi.fn(async (_command: { type: string }) => ({}));
const commandsSent = () => sent.mock.calls.map(([command]) => command.type);

describe('выход из интеграции к участникам (R121)', () => {
  const sharing = { ...person('ann', 'CONNECTED'), screen: true, screenId: 's1', screenStarted: true };
  async function room(extra: Partial<Snapshot>) {
    snapshot = {
      ...snapshot,
      sequence: 2,
      participants: [person('guest', 'CONNECTED'), sharing],
      ...extra,
    };
    sent.mockClear();
    (meeting.control as unknown as { command: typeof sent }).command = sent;
    meeting.start();
    await meeting.refresh();
  }

  it('уйти можно только от того, что на сцене, — и уход личный: ядру не уходит ничего', async () => {
    await room({});
    meeting.leaveStage();
    expect(meeting.stageAway.get()).toBeNull();
    snapshot = { ...snapshot, sequence: 3, poker: { seats: [] } as unknown as Snapshot['poker'] };
    await meeting.refresh();
    const before = commandsSent().length;
    meeting.leaveStage();
    expect(meeting.stageAway.get()).toBe('poker');
    expect(commandsSent().length).toBe(before);
  });

  it('интеграция кончилась — уход забыт, и следующая открывается у ушедшего, как у всех', async () => {
    await room({ poker: { seats: [] } as unknown as Snapshot['poker'] });
    meeting.leaveStage();
    snapshot = { ...snapshot, sequence: 3, poker: null };
    await meeting.refresh();
    expect(meeting.stageAway.get()).toBeNull();
  });

  it('вернуться — закрыть чужой экран, но не снимать закрепление', async () => {
    await room({ watch: { provider: 'youtube' } as unknown as Snapshot['watch'] });
    meeting.pinCamera('ann');
    expect(meeting.stageAway.get()).toBe('cinema');
    expect(meeting.pinnedCamera.get()).toBe('ann');
    expect(meeting.viewing.get()).toBeNull();
    meeting.openStream('ann');
    expect(meeting.viewing.get()).not.toBeNull();
    meeting.returnToStage();
    await vi.advanceTimersByTimeAsync(0);
    expect(meeting.stageAway.get()).toBeNull();
    expect(meeting.viewing.get()).toBeNull();
    expect(commandsSent()).toContain('view.close');
    meeting.pinCamera('ann');
    meeting.returnToStage();
    expect(meeting.pinnedCamera.get()).toBe('ann');
  });

  it('смотреть чужой экран поверх кинозала — это вид участников; каталог из панели возвращает в кинозал', async () => {
    await room({ watch: { provider: 'youtube' } as unknown as Snapshot['watch'] });
    meeting.openStream('ann');
    expect(meeting.stageAway.get()).toBe('cinema');
    meeting.openCinema('youtube');
    expect(meeting.stageAway.get()).toBeNull();
    expect(meeting.viewing.get()).toBeNull();
  });

  it('ушёл из своего каталога, а комната включила фильм — фильм открывается и у него', async () => {
    await room({});
    meeting.openCinema('youtube');
    meeting.leaveStage();
    expect(meeting.stageAway.get()).toBe('cinema');
    snapshot = { ...snapshot, sequence: 3, watch: { provider: 'youtube' } as unknown as Snapshot['watch'] };
    await meeting.refresh();
    expect(meeting.stageAway.get()).toBeNull();
  });
});

/*
  Показ экрана как в Google Meet (R183): новый показ сам встаёт крупно у каждого, включая показывающего, —
  один раз на показ и не поверх интеграции.
*/
describe('показ крупно сам, как в Meet (R183)', () => {
  const ann = (started = true) => ({
    ...person('ann', 'CONNECTED'),
    screen: true,
    screenId: 's1',
    screenStarted: started,
  });
  async function room(participants: Person[], extra: Partial<Snapshot> = {}) {
    snapshot = { ...snapshot, sequence: 2, participants, ...extra };
    sent.mockClear();
    (meeting.control as unknown as { command: typeof sent }).command = sent;
    meeting.start();
    await meeting.refresh();
    await vi.advanceTimersByTimeAsync(0);
  }
  const next = async (participants: Person[], extra: Partial<Snapshot> = {}) => {
    snapshot = { ...snapshot, sequence: snapshot.sequence + 1, participants, ...extra };
    await meeting.refresh();
    await vi.advanceTimersByTimeAsync(0);
  };

  it('чужой показ открывается у зрителя, когда его открыли зрителям, — с подпиской и view.open', async () => {
    await room([person('guest', 'CONNECTED'), ann(false)]);
    expect(meeting.viewing.get()).toBeNull();
    await next([person('guest', 'CONNECTED'), ann(true)]);
    expect(meeting.viewing.get()).toEqual({ screenId: 's1', participantId: 'ann' });
    expect(meeting.media.watchScreen).toHaveBeenLastCalledWith('ann');
    expect(commandsSent()).toContain('view.open');
  });

  it('вошедший во встречу, где уже показывают, видит показ сразу', async () => {
    await room([person('guest', 'CONNECTED'), ann()]);
    expect(meeting.viewing.get()?.screenId).toBe('s1');
  });

  it('открепил — показ сам не возвращается, пока не начнётся новый', async () => {
    await room([person('guest', 'CONNECTED'), ann()]);
    meeting.returnToConversation();
    await vi.advanceTimersByTimeAsync(0);
    expect(commandsSent()).toContain('view.close');
    await next([person('guest', 'CONNECTED'), ann()]);
    expect(meeting.viewing.get()).toBeNull();
    await next([person('guest', 'CONNECTED'), { ...ann(), screenId: 's2' }]);
    expect(meeting.viewing.get()?.screenId).toBe('s2');
  });

  it('стол на сцене показ не отбирает; ушёл к участникам — показ открывается', async () => {
    await room([person('guest', 'CONNECTED'), ann()], {
      poker: { seats: [] } as unknown as Snapshot['poker'],
    });
    expect(meeting.viewing.get()).toBeNull();
    meeting.leaveStage();
    expect(meeting.viewing.get()?.screenId).toBe('s1');
  });

  it('выбрал показ сам — открывается он, а не другой, ждавший за интеграцией (ревью R183)', async () => {
    const bob = { ...ann(), id: 'bob', name: 'bob', screenId: 's2' };
    await room([person('guest', 'CONNECTED'), ann(), bob], {
      watch: { provider: 'youtube' } as unknown as Snapshot['watch'],
    });
    expect(meeting.viewing.get()).toBeNull();
    meeting.openStream('bob');
    await vi.advanceTimersByTimeAsync(0);
    expect(meeting.viewing.get()).toEqual({ screenId: 's2', participantId: 'bob' });
    expect(meeting.media.watchScreen).toHaveBeenLastCalledWith('bob');
    meeting.returnToConversation();
    await next([person('guest', 'CONNECTED'), ann(), bob]);
    expect(meeting.viewing.get()).toBeNull();
  });

  it('закрепил камеру при интеграции — закрепление, а не ждавший показ (ревью R183)', async () => {
    await room([person('guest', 'CONNECTED'), ann()], {
      poker: { seats: [] } as unknown as Snapshot['poker'],
    });
    meeting.pinCamera('ann');
    expect(meeting.pinnedCamera.get()).toBe('ann');
    expect(meeting.viewing.get()).toBeNull();
    await next([person('guest', 'CONNECTED'), ann()], {
      poker: { seats: [] } as unknown as Snapshot['poker'],
    });
    expect(meeting.pinnedCamera.get()).toBe('ann');
    expect(meeting.viewing.get()).toBeNull();
  });

  it('закрыл свой каталог — ждавший показ открывается сразу, а не со следующим снимком (ревью R183)', async () => {
    await room([person('guest', 'CONNECTED')]);
    meeting.openCinema('youtube');
    await next([person('guest', 'CONNECTED'), ann()]);
    expect(meeting.viewing.get()).toBeNull();
    meeting.openCinema(null);
    expect(meeting.viewing.get()?.screenId).toBe('s1');
  });

  it('свой показ — крупно своей дорожкой: без подписки на себя и без view.open', async () => {
    const own = { ...person('guest', 'CONNECTED'), screen: true, screenId: 'mine', screenStarted: false };
    await room([own]);
    expect(meeting.viewing.get()).toBeNull();
    meeting.media.state.set({ ...meeting.media.state.get(), screen: true });
    expect(meeting.viewing.get()).toEqual({ screenId: 'mine', participantId: 'guest' });
    expect(meeting.media.watchScreen).toHaveBeenLastCalledWith(null);
    meeting.screenPlaying('mine');
    await vi.advanceTimersByTimeAsync(0);
    expect(commandsSent()).not.toContain('view.open');
    expect(commandsSent()).not.toContain('view.playing');
  });

  it('свой показ снят — своя сцена закрывается через 400 мс; переопубликация её не закрывает', async () => {
    const own = { ...person('guest', 'CONNECTED'), screen: true, screenId: 'mine', screenStarted: true };
    await room([own]);
    meeting.media.state.set({ ...meeting.media.state.get(), screen: true });
    meeting.media.state.set({ ...meeting.media.state.get(), screen: false });
    await vi.advanceTimersByTimeAsync(200);
    meeting.media.state.set({ ...meeting.media.state.get(), screen: true });
    await vi.advanceTimersByTimeAsync(400);
    expect(meeting.viewing.get()?.screenId).toBe('mine');
    meeting.media.state.set({ ...meeting.media.state.get(), screen: false });
    await vi.advanceTimersByTimeAsync(400);
    expect(meeting.viewing.get()).toBeNull();
    expect(commandsSent()).not.toContain('view.close');
  });
});

/*
  Вход — всегда со звуком встречи (R161). Тот же участник после перезагрузки страницы или переноса из
  соседней вкладки у ядра может быть ещё «в наушниках»: ядру говорят, что уже нет, — иначе остальные
  видели бы наушники у человека, который всех слышит.
*/
describe('звук встречи при входе (R161)', () => {
  const admitted = (deafened: boolean, choices?: ConstructorParameters<typeof Meeting>[1]) => {
    const self = { ...person('guest', 'JOINING'), ...(deafened ? { deafened: true } : {}) };
    const admission = {
      ...{ roomId: 'room', participantId: 'guest', credential: 'guest.secret' },
      snapshot: { ...snapshot, participants: [self] },
    };
    return new Meeting(admission as Admission, choices);
  };
  /** Медиа подключилось — как у настоящей сессии, уже после того, как встреча подписалась. */
  const connect = (m: Meeting) => {
    const state = m.media.state as unknown as { set(value: unknown): void };
    state.set({ status: 'connecting' });
    state.set({ status: 'connected' });
  };
  const deafenCommands = (m: Meeting) =>
    (m.control.command as unknown as ReturnType<typeof vi.fn>).mock.calls
      .map(([command]) => command as { type: string; text?: string })
      .filter((command) => command.type === 'self.deafen');

  it('ядро помнит наушники с прошлого входа — уходит self.deafen false', async () => {
    const own = admitted(true);
    try {
      own.start();
      connect(own);
      await vi.advanceTimersByTimeAsync(0);
      expect(own.media.start).toHaveBeenCalled();
      expect(deafenCommands(own)).toEqual([expect.objectContaining({ text: 'false' })]);
    } finally {
      own.dispose();
    }
  });

  it('возврат в шифрованную встречу новой строкой: звук остался выключен — и ядро о новой строке это знает', async () => {
    const own = admitted(false, { micOn: false, deafened: { micAfter: true } });
    try {
      // Раньше соединения: ни мгновения чужого голоса.
      expect(own.media.keepDeafened).toHaveBeenCalledExactlyOnceWith({ micAfter: true });
      own.start();
      connect(own);
      await vi.advanceTimersByTimeAsync(0);
      expect(deafenCommands(own)).toEqual([expect.objectContaining({ text: 'true' })]);
    } finally {
      own.dispose();
    }
  });

  it('обычный вход — без лишней команды', async () => {
    const own = admitted(false);
    try {
      own.start();
      connect(own);
      await vi.advanceTimersByTimeAsync(0);
      expect(own.media.start).toHaveBeenCalled();
      expect(deafenCommands(own)).toEqual([]);
    } finally {
      own.dispose();
    }
  });
});

/*
  К4 (замирания камеры, 20.12.2026): издатель сам говорит ядру, почему его камера не отдаёт кадры, — зрители видят
  причину вместо застывшего кадра без слов. Пометка у ядра живёт в одном поколении участника: после переподключения
  её нужно сказать заново.
*/
describe('причина остановки своей камеры — ядру (camera.hold)', () => {
  const holds = () =>
    (meeting.control.command as unknown as ReturnType<typeof vi.fn>).mock.calls
      .map(([command]) => command as { type: string; text?: string })
      .filter((command) => command.type === 'camera.hold')
      .map((command) => command.text);
  const hold = () =>
    (meeting.media as unknown as { cameraHold: { set(value: string | null): void } }).cameraHold;
  const accept = (next: Snapshot) =>
    (meeting.control as unknown as { onSnapshot(snapshot: Snapshot): void }).onSnapshot(next);

  const command = () => meeting.control.command as unknown as ReturnType<typeof vi.fn>;
  /** Снимок, где сам участник на связи в поколении `generation` и ядро показывает его пометку `cameraHold`. */
  const self = (sequence: number, generation: number, cameraHold?: string) => ({
    ...snapshot,
    sequence,
    participants: [{ ...person('guest', 'CONNECTED'), generation, ...(cameraHold ? { cameraHold } : {}) }],
  });

  it('уходит на каждую смену — и только на смену; камера пошла — пометка снята', async () => {
    meeting.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(holds()).toEqual([]);
    hold().set('link');
    await vi.advanceTimersByTimeAsync(0);
    hold().set('link');
    await vi.advanceTimersByTimeAsync(0);
    hold().set('device');
    await vi.advanceTimersByTimeAsync(0);
    hold().set(null);
    await vi.advanceTimersByTimeAsync(0);
    expect(holds()).toEqual(['link', 'device', '']);
  });

  /*
    Ревью волны (20.12.2026): команда ушла по сокету, ответа нет 2,5 с — она же уходит запросом; следующая, посланная
    в это время, могла лечь раньше прежней, и у зрителей навсегда оставалось «камера на паузе» поверх живой камеры.
  */
  it('пока команда в пути, следующая ждёт; уходит последнее слово, а не все промежуточные', async () => {
    meeting.start();
    await vi.advanceTimersByTimeAsync(0);
    let answer!: (ack: object) => void;
    command().mockImplementationOnce(() => new Promise((resolve) => (answer = resolve)));
    hold().set('link');
    hold().set('device');
    hold().set(null);
    expect(holds()).toEqual(['link']);
    answer({});
    await vi.advanceTimersByTimeAsync(0);
    expect(holds()).toEqual(['link', '']);
  });

  it('ядро не ответило — пометка не считается сказанной: повтор с паузой, а не никогда', async () => {
    meeting.start();
    await vi.advanceTimersByTimeAsync(0);
    command().mockRejectedValueOnce(new Error('offline'));
    hold().set('link');
    await vi.advanceTimersByTimeAsync(0);
    expect(holds()).toEqual(['link']);
    await vi.advanceTimersByTimeAsync(CAMERA_HOLD_RETRY_MS);
    expect(holds()).toEqual(['link', 'link']);
    // Принято — больше не повторяется.
    await vi.advanceTimersByTimeAsync(10 * CAMERA_HOLD_RETRY_MS);
    expect(holds()).toEqual(['link', 'link']);
  });

  it('старое ядро команды не знает: снимок без пометки не даёт повтора на каждом снимке', async () => {
    meeting.start();
    await vi.advanceTimersByTimeAsync(0);
    command().mockImplementation(async (sent: { type: string }) => {
      if (sent.type === 'camera.hold') throw new Error('INVALID_COMMAND');
      return {};
    });
    hold().set('link');
    await vi.advanceTimersByTimeAsync(0);
    for (let i = 0; i < 20; i++) accept(self(10 + i, 1));
    await vi.advanceTimersByTimeAsync(0);
    expect(holds()).toEqual(['link']);
    // Повторы — с растущей паузой, а не чаще.
    await vi.advanceTimersByTimeAsync(60_000);
    expect(holds().length).toBeLessThanOrEqual(4);
  });

  it('ядро приняло, а снимок того же поколения показывает другое — сказать снова, после паузы', async () => {
    meeting.start();
    await vi.advanceTimersByTimeAsync(0);
    snapshot = self(5, 1, 'link');
    accept(snapshot);
    hold().set('link');
    await vi.advanceTimersByTimeAsync(0);
    expect(holds()).toEqual(['link']);
    // Снимок показывает то же — ничего не шлём.
    accept(self(6, 1, 'link'));
    await vi.advanceTimersByTimeAsync(CAMERA_HOLD_RESYNC_MS * 2);
    expect(holds()).toEqual(['link']);
    // Пометки у ядра нет, хотя оно её приняло (опоздавшая старая команда, потерянная запись). Снимок мог отстать —
    // сразу не шлём; через паузу всё так же — говорим снова.
    snapshot = self(7, 1);
    accept(snapshot);
    await vi.advanceTimersByTimeAsync(0);
    expect(holds()).toEqual(['link']);
    command().mockImplementationOnce(async () => {
      snapshot = self(8, 1, 'link');
      return {};
    });
    await vi.advanceTimersByTimeAsync(CAMERA_HOLD_RESYNC_MS);
    expect(holds()).toEqual(['link', 'link']);
    // Ядро снова показывает пометку — повторов больше нет.
    await vi.advanceTimersByTimeAsync(10 * CAMERA_HOLD_RESYNC_MS);
    expect(holds()).toEqual(['link', 'link']);
  });

  it('снимок отстал и догнал сам — повторять нечего', async () => {
    meeting.start();
    await vi.advanceTimersByTimeAsync(0);
    snapshot = self(5, 1, 'link');
    accept(snapshot);
    hold().set('link');
    await vi.advanceTimersByTimeAsync(0);
    accept(self(6, 1));
    snapshot = self(7, 1, 'link');
    accept(snapshot);
    await vi.advanceTimersByTimeAsync(10 * CAMERA_HOLD_RESYNC_MS);
    expect(holds()).toEqual(['link']);
  });

  it('служебная команда о камере — не «функция, которой пользуются» в аналитике', async () => {
    resetInsightForTest();
    meeting.start();
    await vi.advanceTimersByTimeAsync(0);
    hold().set('link');
    await meeting.command('message.send', 'привет');
    await vi.advanceTimersByTimeAsync(11_000);
    await flush();
    const features = fetchMock.mock.calls
      .filter(([url]) => String(url).endsWith('/api/v1/t'))
      .flatMap(
        ([, init]) =>
          (
            JSON.parse(String((init as RequestInit).body)) as {
              events: { n: string; p: { name?: string } }[];
            }
          ).events,
      )
      .filter((event) => event.n === 'feature')
      .map((event) => event.p.name);
    expect(features).toContain('chat');
    expect(features).not.toContain('camera');
  });

  it('после переподключения (новое поколение) действующая пометка говорится заново, снятая — нет', async () => {
    meeting.start();
    await vi.advanceTimersByTimeAsync(0);
    hold().set('link');
    await vi.advanceTimersByTimeAsync(0);
    accept({ ...snapshot, sequence: 2, participants: [{ ...person('guest', 'CONNECTED'), generation: 0 }] });
    await vi.advanceTimersByTimeAsync(0);
    expect(holds()).toEqual(['link']);
    accept({ ...snapshot, sequence: 3, participants: [{ ...person('guest', 'CONNECTED'), generation: 1 }] });
    await vi.advanceTimersByTimeAsync(0);
    expect(holds()).toEqual(['link', 'link']);
    hold().set(null);
    await vi.advanceTimersByTimeAsync(0);
    accept({ ...snapshot, sequence: 4, participants: [{ ...person('guest', 'CONNECTED'), generation: 2 }] });
    await vi.advanceTimersByTimeAsync(0);
    expect(holds()).toEqual(['link', 'link', '']);
  });

  it('чужую камеру на паузе у издателя сторож камер не переподписывает — как у переподключающегося', async () => {
    meeting.start();
    accept({
      ...snapshot,
      sequence: 2,
      participants: [
        person('guest', 'CONNECTED'),
        { ...person('held', 'CONNECTED'), cameraHold: 'link' },
        person('lost', 'RECOVERING'),
        person('fine', 'CONNECTED'),
      ],
    });
    expect(meeting.media.setRecoveringPeople).toHaveBeenLastCalledWith(['held', 'lost']);
    // Имён шифрованной встречи медиасервер не знает: их, как и ключи громкости, медиа берёт из снимка.
    const [, people] = vi.mocked(meeting.media.rememberPeople).mock.lastCall!;
    expect(people.map(({ id, name }) => [id, name])).toEqual(
      meeting.snapshot.get().participants.map(({ id, name }) => [id, name]),
    );
  });
});

describe('ход ждёт один снимок, а не два (R178)', () => {
  /** Снимок отвечает через `ms`; номер события — тот, что сейчас в `snapshot`. */
  function slowSnapshots(ms: number) {
    fetchMock.mockImplementation(
      () =>
        new Promise((resolve) =>
          setTimeout(() => resolve(new Response(JSON.stringify(snapshot), { status: 200 })), ms),
        ),
    );
  }
  // Снимок — GET на адрес самой комнаты (`api.snapshot`), без хвоста.
  const snapshotCalls = () =>
    fetchMock.mock.calls.filter(([url, init]) => /\/rooms\/room$/.test(String(url)) && !init?.method).length;
  const event = (sequence: number) => ({
    eventId: `e${sequence}`,
    sequence,
    version: 1,
    type: 'room.changed',
    occurredAt: 0,
    payload: {},
  });

  it('событие своей команды во время её запроса снимка второго запроса не делает', async () => {
    slowSnapshots(200);
    const control = meeting.control as unknown as { command: ReturnType<typeof vi.fn>; onEvent: Function };
    control.command.mockResolvedValueOnce({ commandId: 'c', ok: true, sequence: 2 });
    snapshot = { ...snapshot, sequence: 2 };
    fetchMock.mockClear();
    const sent = meeting.command('durak.sit');
    await vi.advanceTimersByTimeAsync(0);
    // Сокет прислал событие этой команды следом за ответом — снимок уже едет и привезёт его.
    control.onEvent(event(2), true);
    await vi.advanceTimersByTimeAsync(250);
    await sent;
    expect(snapshotCalls()).toBe(1);
    expect(meeting.snapshot.get().sequence).toBe(2);
  });

  it('событие, которое уже в снимке, снимок не перечитывает; новое — перечитывает', async () => {
    slowSnapshots(10);
    const control = meeting.control as unknown as { onEvent: Function };
    fetchMock.mockClear();
    control.onEvent(event(1), true);
    await vi.advanceTimersByTimeAsync(20);
    expect(snapshotCalls()).toBe(0);
    snapshot = { ...snapshot, sequence: 2 };
    control.onEvent(event(2), true);
    await vi.advanceTimersByTimeAsync(20);
    expect(snapshotCalls()).toBe(1);
  });

  it('ответ без номера — снимок перечитывается, как раньше', async () => {
    slowSnapshots(10);
    fetchMock.mockClear();
    const sent = meeting.command('durak.sit');
    await vi.advanceTimersByTimeAsync(20);
    await sent;
    expect(snapshotCalls()).toBe(1);
  });
});

/*
  Неудачный снимок (05.12.2026): ошибка, не означающая конец встречи, — сеть, 5xx, таймаут — помечает
  снимок устаревшим, и таймер синхронизации повторяет запрос, даже когда медиа и сокет на связи. Иначе
  пропущенный снимок (переезд на другой узел, права, состав) ждал бы следующего события.
*/
describe('неудачный снимок повторяется', () => {
  const snapshotCalls = () =>
    fetchMock.mock.calls.filter(([url, init]) => /\/rooms\/room$/.test(String(url)) && !init?.method).length;
  const failing = (status: number) =>
    fetchMock.mockImplementation(async () =>
      status
        ? new Response(JSON.stringify({ code: 'X' }), { status })
        : Promise.reject(new TypeError('Failed to fetch')),
    );
  const working = () =>
    fetchMock.mockImplementation(async () => new Response(JSON.stringify(snapshot), { status: 200 }));
  beforeEach(async () => {
    meeting.start();
    meeting.media.state.set({ status: 'connected' } as never);
    meeting.control.state.set('connected');
    await vi.advanceTimersByTimeAsync(0);
    fetchMock.mockClear();
  });

  it('сетевая ошибка при медиа и сокете на связи — через 2 с повтор; удался — повторов больше нет', async () => {
    failing(0);
    await meeting.refresh();
    expect(snapshotCalls()).toBe(1);
    expect(meeting.ended.get()).toBeNull();
    working();
    snapshot = { ...snapshot, sequence: 2 };
    await vi.advanceTimersByTimeAsync(2000);
    expect(snapshotCalls()).toBe(2);
    expect(meeting.snapshot.get().sequence).toBe(2);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(snapshotCalls()).toBe(2);
  });

  it('ядро продолжает отказывать (503): повторы через 2, 4, 8, затем каждые 16 с; успех сбрасывает паузу', async () => {
    failing(503);
    await meeting.refresh();
    const at: number[] = [];
    let seen = snapshotCalls();
    for (let second = 2; second <= 62; second += 2) {
      await vi.advanceTimersByTimeAsync(2000);
      if (snapshotCalls() > seen) at.push(second);
      seen = snapshotCalls();
    }
    expect(at).toEqual([2, 6, 14, 30, 46, 62]);
    expect(meeting.ended.get()).toBeNull();
    // Удача сбрасывает паузу: следующая неудача снова повторяется через 2 с.
    working();
    await meeting.refresh();
    failing(0);
    await meeting.refresh();
    seen = snapshotCalls();
    await vi.advanceTimersByTimeAsync(2000);
    expect(snapshotCalls()).toBe(seen + 1);
  });

  it('ошибка 410 — встреча закончена, повторов нет (как раньше)', async () => {
    failing(410);
    await meeting.refresh();
    expect(meeting.ended.get()).toBeTruthy();
    const count = fetchMock.mock.calls.length;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(fetchMock).toHaveBeenCalledTimes(count);
  });
});

/*
  Музыка встречи (план музыки, задача 7): лента состояния живёт во встрече, а не в мини-плеере, и отдаёт
  состояние медиа — плееру с устройства. Плеер живёт вне React и вне LiveKit: остановить его может только
  явный код — конец встречи, уход, бот ушёл, я не на связи (Review Focus 4).
*/
describe('музыка встречи', () => {
  const MUSIC = {
    roomId: 'room',
    enabled: true,
    paused: false,
    position: 0,
    revision: 3,
    status: 'playing',
    error: null,
    participantId: 'bot',
    repeat: false,
    queue: [],
    clock: null,
  };
  const bot = (status: Person['status']): Person => ({ ...person('bot', status), service: 'music' });
  let musicStatus = 200;
  const musicCalls = () =>
    fetchMock.mock.calls.filter(([url]) => String(url).includes('/services/rooms/room/music')).length;
  const applyMusic = () => meeting.media.applyMusic as unknown as ReturnType<typeof vi.fn>;
  beforeEach(() => {
    musicStatus = 200;
    fetchMock.mockImplementation(async (input: RequestInfo | URL) =>
      String(input).includes('/services/rooms/room/music')
        ? new Response(JSON.stringify(musicStatus === 200 ? MUSIC : { code: 'DOWN' }), {
            status: musicStatus,
          })
        : new Response(JSON.stringify(snapshot), { status: 200 }),
    );
  });
  /** Встреча, где я на связи и бот музыки на месте; лента ответила и встала долгим опросом. */
  async function withMusic() {
    meeting.start();
    snapshot = { ...snapshot, sequence: 2, participants: [person('guest', 'CONNECTED'), bot('CONNECTED')] };
    await vi.advanceTimersByTimeAsync(2000 + MUSIC_GAP_MS);
  }

  it('у встречи одна лента музыки', () => {
    expect(meeting.music.state.get()).toBeUndefined();
  });

  it('лента идёт, пока бот во встрече и я на связи; её ответы — медиа', async () => {
    await withMusic();
    expect(musicCalls()).toBeGreaterThan(0);
    expect(applyMusic()).toHaveBeenLastCalledWith(expect.objectContaining({ revision: 3 }), true);
    // Бот ушёл: лента молчит, а музыки у меня больше нет — плеер гаснет.
    snapshot = { ...snapshot, sequence: 3, participants: [person('guest', 'CONNECTED'), bot('LEFT')] };
    await vi.advanceTimersByTimeAsync(2000);
    expect(applyMusic()).toHaveBeenLastCalledWith(undefined, true);
    const calls = musicCalls();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(musicCalls()).toBe(calls);
    // Бот вернулся — лента снова, плееру — состояние.
    snapshot = { ...snapshot, sequence: 4, participants: [person('guest', 'CONNECTED'), bot('JOINING')] };
    await vi.advanceTimersByTimeAsync(2000);
    expect(musicCalls()).toBeGreaterThan(calls);
    expect(applyMusic()).toHaveBeenLastCalledWith(expect.objectContaining({ revision: 3 }), true);
  });

  it('ботов музыки медиа узнаёт от ядра отдельно от прочих служебных', async () => {
    meeting.start();
    snapshot = {
      ...snapshot,
      sequence: 2,
      participants: [
        person('guest', 'CONNECTED'),
        bot('CONNECTED'),
        { ...person('cine', 'CONNECTED'), service: 'cinema' },
      ],
    };
    await vi.advanceTimersByTimeAsync(2000);
    const set = meeting.media.setServiceParticipants as unknown as ReturnType<typeof vi.fn>;
    expect(set).toHaveBeenLastCalledWith(['bot', 'cine'], ['bot']);
  });

  it('пока я жду у двери, ленты нет, хоть бот и играет', async () => {
    meeting.start();
    snapshot = { ...snapshot, sequence: 2, participants: [person('guest', 'WAITING'), bot('CONNECTED')] };
    await vi.advanceTimersByTimeAsync(10_000);
    expect(musicCalls()).toBe(0);
    expect(applyMusic()).not.toHaveBeenCalledWith(
      expect.objectContaining({ revision: 3 }),
      expect.anything(),
    );
  });

  it('лента не отвечает — плеер узнаёт с первой неудачи, а не через 15 с', async () => {
    await withMusic();
    musicStatus = 503;
    // Следующий запрос ленты — не раньше чем через 2 с (служба ответила сразу той же ревизией).
    await vi.advanceTimersByTimeAsync(2000);
    expect(meeting.music.failed.get()).toBe(true);
    expect(meeting.music.alive.get()).toBe(true);
    expect(applyMusic()).toHaveBeenLastCalledWith(expect.objectContaining({ revision: 3 }), false);
    musicStatus = 200;
    await vi.advanceTimersByTimeAsync(1000);
    expect(applyMusic()).toHaveBeenLastCalledWith(expect.objectContaining({ revision: 3 }), true);
  });

  /*
    Сон машины: плеер с устройства просит ленту спросить службу сейчас (`MediaSession.refreshMusicFeed` →
    `MusicFeed.kick`) — запрос, начатый до сна, мог повиснуть на мёртвом соединении. Новый — без ожидания.
  */
  it('плеер после сна просит ленту спросить службу сейчас — без ожидания, промис исполняет её ответ', async () => {
    await withMusic();
    const refresh = (meeting.media as unknown as { refreshMusicFeed: (() => Promise<boolean>) | null })
      .refreshMusicFeed;
    expect(refresh).toBeTypeOf('function');
    const fresh = refresh!();
    expect(String(fetchMock.mock.calls.at(-1)![0])).toContain('/services/rooms/room/music?after=3&wait=0');
    await expect(fresh).resolves.toBe(true);
  });

  it('бот ушёл, пока лента не отвечала, — прежнее состояние плееру уже не приходит', async () => {
    await withMusic();
    musicStatus = 503;
    await vi.advanceTimersByTimeAsync(2000);
    expect(meeting.music.failed.get()).toBe(true);
    const before = applyMusic().mock.calls.length;
    snapshot = { ...snapshot, sequence: 3, participants: [person('guest', 'CONNECTED'), bot('LEFT')] };
    await vi.advanceTimersByTimeAsync(2000);
    // Остановленная лента забыла неудачи, но музыки у меня уже нет: только `undefined`.
    expect(meeting.music.failed.get()).toBe(false);
    const after = applyMusic().mock.calls.slice(before);
    expect(after.length).toBeGreaterThan(0);
    expect(after.filter(([state]) => state !== undefined)).toEqual([]);
  });

  /**
   * Конец встречи: лента молчит, а плеер гасит разборка медиа (`media.dispose()` — плеер первым, бота не
   * трогая). Вернуть боту громкость и подписку за миг до отключения комнаты (`applyMusic(undefined)` →
   * откат плеера) — лишняя работа и сигнал SFU.
   */
  async function endsWithoutRestoringBot(end: () => Promise<void> | void) {
    await withMusic();
    // Лента к тому же не отвечала: её остановка сбрасывает неудачи — и это не повод тронуть плеер.
    musicStatus = 503;
    await vi.advanceTimersByTimeAsync(2000);
    expect(meeting.music.failed.get()).toBe(true);
    const media = meeting.media as unknown as {
      applyMusic: ReturnType<typeof vi.fn>;
      dispose: ReturnType<typeof vi.fn>;
    };
    const before = media.applyMusic.mock.calls.length;
    await end();
    expect(media.applyMusic.mock.calls.length).toBe(before);
    expect(media.dispose).toHaveBeenCalled();
    const calls = musicCalls();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(musicCalls()).toBe(calls);
  }

  it('уход из встречи: лента молчит, плеер гасит разборка медиа, бот не возвращается', async () => {
    await endsWithoutRestoringBot(() => meeting.leave());
  });

  it('встреча закрыта — то же самое', async () => {
    await endsWithoutRestoringBot(async () => {
      snapshot = { ...snapshot, sequence: 3, closedAt: Date.now() };
      await vi.advanceTimersByTimeAsync(2000);
      expect(meeting.ended.get()).toBeTruthy();
    });
  });

  it('dispose без конца встречи — то же самое', async () => {
    await endsWithoutRestoringBot(() => meeting.dispose());
  });
});

/*
  Встреча беседы Telegram (шаг 3): человек вошёл личностью через службу, профиля устройства у него нет.
  Встреча не пишет «недавние» (они по профилю и возвращали бы через `RoomApi.rejoin` с ним), не шлёт картинку
  из настроек устройства (фото Telegram — шаг 5); вернуться — только через службу (`rejoin` из Mini App).
*/
describe('встреча беседы Telegram', () => {
  const admission = () =>
    ({ roomId: 'room', participantId: 'guest', credential: 'guest.secret', snapshot }) as Admission;
  const commands = () =>
    (meeting.control.command as ReturnType<typeof vi.fn>).mock.calls.map(
      ([command]) => (command as { type: string }).type,
    );
  const touchesProfile = () =>
    fetchMock.mock.calls.some(([, init]) =>
      Object.keys(((init as RequestInit | undefined)?.headers ?? {}) as Record<string, string>).includes(
        'X-Cord-Profile',
      ),
    );
  beforeEach(() => {
    localStorage.clear();
    savePreferences({ avatar: 'data:image/png;base64,AAAA' });
    snapshot = { ...snapshot, participants: [person('guest', 'CONNECTED')] };
  });
  afterEach(() => forgoDeviceProfile(false));

  it('без недавних, без профиля устройства и без картинки из настроек; вернуться — через службу', async () => {
    // Страница Mini App обходится без профиля устройства (`telegram/reports.ts`) — и аналитика встречи тоже.
    forgoDeviceProfile();
    const rejoin = vi.fn(async () => admission());
    meeting.dispose();
    meeting = new Meeting(admission(), { micOn: false, cameraOn: false }, { mode: 'telegram', rejoin });
    expect(meeting.telegram).toBe(true);
    meeting.start();
    await vi.advanceTimersByTimeAsync(100);
    await meeting.command('message.send', 'привет');
    await meeting.leave();
    await flush();

    expect(commands()).not.toContain('profile.avatar');
    expect(sessionStorage.getItem('cord:session:room')).toBeNull();
    expect(localStorage.getItem('cord:recent:v1')).toBeNull();
    expect(localStorage.getItem('cord:profile:v1')).toBeNull();
    expect(touchesProfile()).toBe(false);
    expect(fetchMock.mock.calls.some(([url]) => String(url).includes('/rejoin'))).toBe(false);

    await expect(meeting.context?.rejoin()).resolves.toMatchObject({ roomId: 'room' });
    expect(rejoin).toHaveBeenCalledOnce();
  });

  /*
    Шаг 3.1 (SEC-001): во встрече беседы ядро не пускает к снимку и ленте того, кто больше не сидит в ней, —
    `403 TELEGRAM_ONLY`. Это не «встреча из Telegram» (человек и так в Telegram), а конец его входа: телефон уснул или
    связь пропала дольше окна восстановления. Экран конца говорит «Вход во встречу закончился», и «Вернуться во
    встречу» (`onReturn` → `rejoin` службы) снова сажает его — Review Focus 1.
  */
  const lapsed = () =>
    fetchMock.mockImplementation(
      async () =>
        new Response(
          JSON.stringify({ code: 'TELEGRAM_ONLY', detail: 'Эта встреча открывается из беседы Telegram' }),
          { status: 403 },
        ),
    );
  const control = () => meeting.control as unknown as { onRevoked: (code: string) => void };
  const telegramMeeting = () => {
    meeting.dispose();
    const rejoin = vi.fn(async () => admission());
    meeting = new Meeting(admission(), { micOn: false, cameraOn: false }, { mode: 'telegram', rejoin });
    meeting.start();
    return rejoin;
  };

  it('встреча беседы: снимок 403 TELEGRAM_ONLY — конец «Вход во встречу закончился», вернуться — через службу', async () => {
    const rejoin = telegramMeeting();
    await vi.advanceTimersByTimeAsync(100);
    lapsed();
    await meeting.refresh();
    expect(meeting.ended.get()).toBe('Вход во встречу закончился');
    // Экран конца встречи беседы предлагает «Вернуться во встречу» (`MeetingEnded` с `onReturn`): вход — через службу.
    await meeting.context?.rejoin();
    expect(rejoin).toHaveBeenCalledOnce();
  });

  it('встреча беседы: сокет закрыт ошибкой TELEGRAM_ONLY — тот же конец, а не «Доступ к встрече завершён»', async () => {
    telegramMeeting();
    await vi.advanceTimersByTimeAsync(100);
    lapsed();
    control().onRevoked('TELEGRAM_ONLY');
    await vi.advanceTimersByTimeAsync(0);
    expect(meeting.ended.get()).toBe('Вход во встречу закончился');
  });

  it('встреча беседы: SFU оборвал медиа раньше сокета, снимок — 403 TELEGRAM_ONLY — тот же конец', async () => {
    telegramMeeting();
    await vi.advanceTimersByTimeAsync(100);
    lapsed();
    endMedia('Доступ к встрече завершён', 'revoked');
    await vi.advanceTimersByTimeAsync(0);
    expect(meeting.ended.get()).toBe('Вход во встречу закончился');
  });

  it('встреча беседы закрыта для всех: сидевший читает итог — «Встреча завершена», а не конец входа', async () => {
    telegramMeeting();
    await vi.advanceTimersByTimeAsync(100);
    snapshot = { ...snapshot, sequence: 5, closedAt: Date.now(), participants: [] };
    fetchMock.mockImplementation(async () => new Response(JSON.stringify(snapshot), { status: 200 }));
    control().onRevoked('TELEGRAM_ONLY');
    await vi.advanceTimersByTimeAsync(0);
    expect(meeting.ended.get()).toBe('Встреча завершена');
  });

  /*
    Ловушка из задачи 1: ядро шлёт ошибку `TELEGRAM_ONLY` и тому, кто сам нажал «Выйти», — сразу после его `leave`.
    Своё «Вы вышли из встречи» остаётся: человек ушёл сам, а не потерял вход.
  */
  it('встреча беседы: «Выйти», затем ошибка TELEGRAM_ONLY сокета и 403 снимка — «Вы вышли из встречи»', async () => {
    telegramMeeting();
    await vi.advanceTimersByTimeAsync(100);
    const leaving = meeting.leave();
    lapsed();
    control().onRevoked('TELEGRAM_ONLY');
    await meeting.refresh();
    await leaving;
    await vi.advanceTimersByTimeAsync(0);
    expect(meeting.ended.get()).toBe('Вы вышли из встречи');
  });

  it('обычная встреча: 403 — как прежде, слово ядра; отзыв сокетом — «Доступ к встрече завершён»', async () => {
    meeting.start();
    await vi.advanceTimersByTimeAsync(100);
    lapsed();
    await meeting.refresh();
    expect(meeting.ended.get()).toBe('Эта встреча открывается из беседы Telegram');
    meeting.dispose();
    // Метка «этот вход уже кончился» (`Meeting.end`) закрыла бы новую встречу с порога.
    sessionStorage.clear();
    fetchMock.mockImplementation(async () => new Response(JSON.stringify(snapshot), { status: 200 }));
    meeting = new Meeting(admission());
    meeting.start();
    await vi.advanceTimersByTimeAsync(100);
    lapsed();
    control().onRevoked('TELEGRAM_ONLY');
    await vi.advanceTimersByTimeAsync(0);
    expect(meeting.ended.get()).toBe('Доступ к встрече завершён');
  });

  it('встреча беседы: прочие 403 — как прежде, слово ядра', async () => {
    telegramMeeting();
    await vi.advanceTimersByTimeAsync(100);
    fetchMock.mockImplementation(
      async () => new Response(JSON.stringify({ code: 'FORBIDDEN', detail: 'Нет доступа' }), { status: 403 }),
    );
    await meeting.refresh();
    expect(meeting.ended.get()).toBe('Нет доступа');
  });

  it('обычная встреча — как прежде: недавние и картинка из настроек', async () => {
    expect(meeting.telegram).toBe(false);
    meeting.start();
    await vi.advanceTimersByTimeAsync(100);
    await meeting.command('message.send', 'привет');
    expect(commands()).toContain('profile.avatar');
    expect(sessionStorage.getItem('cord:session:room')).not.toBeNull();
    expect(localStorage.getItem('cord:recent:v1')).not.toBeNull();
  });
});

describe('сообщение чата дописывается из события, а не перечитыванием комнаты (22.12.2026)', () => {
  const channel = () =>
    meeting.control as unknown as { onEvent: (event: unknown, live: boolean) => void; command: unknown };
  const said = (sequence: number, id = `m${sequence}`) => ({
    ...written('other', id, `текст ${id}`),
    sequence,
  });
  const texts = () => meeting.snapshot.get().messages.map((message) => message.id);
  beforeEach(async () => {
    snapshot = { ...snapshot, sequence: 5, participants: [person('guest', 'CONNECTED')] };
    meeting.start();
    await meeting.refresh();
    fetchMock.mockClear();
  });
  const settle = () => vi.advanceTimersByTimeAsync(0);

  it('следующее по порядку — без запроса, номер снимка идёт за событием', async () => {
    channel().onEvent(said(6), true);
    channel().onEvent(said(7), true);
    await settle();
    expect(texts()).toEqual(['m6', 'm7']);
    expect(meeting.snapshot.get().sequence).toBe(7);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('уже известное сообщение второй раз не ложится', async () => {
    channel().onEvent(said(6, 'same'), true);
    channel().onEvent(said(7, 'same'), true);
    await settle();
    expect(texts()).toEqual(['same']);
    expect(meeting.snapshot.get().sequence).toBe(7);
  });

  it('пропуск в номерах — снимок перечитывается: дописать значило бы потерять то, что между', async () => {
    snapshot = { ...snapshot, sequence: 8, title: 'Новое название' };
    channel().onEvent(said(8), true);
    await settle();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(meeting.snapshot.get().title).toBe('Новое название');
  });

  it('снимок уже едет — сообщение не дописывается поверх, а перечитывается следом', async () => {
    let answer!: () => void;
    const late = { ...snapshot, sequence: 6 };
    fetchMock.mockImplementationOnce(
      () => new Promise((resolve) => (answer = () => resolve(new Response(JSON.stringify(late))))),
    );
    channel().onEvent({ ...said(6), type: 'room.changed', payload: { message: null } }, true);
    snapshot = { ...snapshot, sequence: 7, messages: [said(7).payload.message as never] };
    channel().onEvent(said(7), true);
    expect(texts()).toEqual([]);
    answer();
    await settle();
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(texts()).toEqual(['m7']);
    expect(meeting.snapshot.get().sequence).toBe(7);
  });

  it('прежнее ядро шлёт следом room.changed — снимок перечитывается, сообщение не двоится', async () => {
    channel().onEvent(said(6), true);
    snapshot = { ...snapshot, sequence: 7, messages: [said(6).payload.message as never] };
    channel().onEvent({ ...said(7), type: 'room.changed', payload: { message: null } }, true);
    await settle();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(texts()).toEqual(['m6']);
  });
});

/*
  Вид встречи из-за двери (Р-171): вышедшему и выпавшему по сроку ядро отдаёт снимок без людей и без переписки. Это
  конец моего входа, а не уход остальных и не пустая встреча.
*/
describe('вид из-за двери: меня в снимке нет', () => {
  const others = ['a', 'b', 'c', 'd'];
  const message = (id: string, expiresAt = Date.now() + 3_600_000) => ({
    id,
    participantId: 'a',
    name: 'a',
    text: `текст ${id}`,
    createdAt: Date.now(),
    expiresAt,
  });
  const accept = (next: Snapshot) =>
    (meeting.control as unknown as { onSnapshot(snapshot: Snapshot): void }).onSnapshot(next);
  const texts = () => meeting.snapshot.get().messages.map((known) => known.id);
  /** Пятеро во встрече, двое сообщений в чате. */
  const five = () => {
    snapshot = {
      ...snapshot,
      sequence: 2,
      participants: ['guest', ...others].map((id) => person(id, 'CONNECTED')),
      messages: [message('m1'), message('m2')],
    };
    return snapshot;
  };
  const door = (sequence = 3): Snapshot => ({ ...snapshot, sequence, participants: [], messages: [] });
  beforeEach(async () => {
    meeting.start();
    accept(five());
    await vi.advanceTimersByTimeAsync(0);
    cues.length = 0;
  });

  it('слышен один сигнал — о своём выходе, а не уход каждого из оставшихся', () => {
    accept(door());
    expect(meeting.ended.get()).toBe('Вы вышли из встречи');
    expect(cues).toEqual(['self-leave']);
  });

  it('прочитанная до выхода переписка остаётся на странице, и новые снимки её не стирают', () => {
    accept(door());
    expect(texts()).toEqual(['m1', 'm2']);
    expect(meeting.messagesKept.get()).toBe(true);
    accept({ ...door(4), closedAt: Date.now() });
    expect(texts()).toEqual(['m1', 'm2']);
    expect(meeting.messagesKept.get()).toBe(true);
  });

  it('снимок, который страница спросила сама, когда SFU оборвал медиа раньше сокета, — то же', async () => {
    snapshot = door();
    endMedia('связь потеряна', 'lost');
    await vi.advanceTimersByTimeAsync(0);
    expect(meeting.ended.get()).toBeTruthy();
    expect(texts()).toEqual(['m1', 'm2']);
    expect(meeting.messagesKept.get()).toBe(true);
  });

  it('сидевшему при завершении ядро присылает переписку — берётся она', () => {
    accept({ ...door(), closedAt: Date.now(), messages: [message('m1'), message('m2'), message('m3')] });
    expect(texts()).toEqual(['m1', 'm2', 'm3']);
    expect(meeting.messagesKept.get()).toBe(false);
  });

  it('пока я во встрече, пустая переписка в снимке — это пустая переписка', () => {
    accept({ ...snapshot, sequence: 3, messages: [] });
    expect(texts()).toEqual([]);
    expect(meeting.messagesKept.get()).toBe(false);
  });

  it('сообщения с вышедшим сроком на странице не остаются', () => {
    accept({ ...snapshot, sequence: 3, messages: [message('old', Date.now() - 1)] });
    accept(door(4));
    expect(texts()).toEqual([]);
    expect(meeting.messagesKept.get()).toBe(false);
  });

  it('из идущей встречи выход — ещё не её конец: вернуться есть куда; завершили — некуда', () => {
    accept(door());
    expect(meeting.over.get()).toBe(false);
    accept({ ...door(4), closedAt: Date.now() });
    expect(meeting.over.get()).toBe(true);
  });

  it('снимок ответил 404 — встреча кончилась, прочитанное остаётся', async () => {
    fetchMock.mockImplementation(
      async () => new Response(JSON.stringify({ code: 'NOT_FOUND' }), { status: 404 }),
    );
    await meeting.refresh();
    expect(meeting.ended.get()).toBeTruthy();
    expect(meeting.over.get()).toBe(true);
    expect(texts()).toEqual(['m1', 'm2']);
  });

  it.each([
    ['вышел или выпал', () => door()],
    ['встреча завершена', () => ({ ...door(), closedAt: Date.now() })],
  ])('камера стояла, %s — о камере ядру больше ничего не говорится', async (_, last) => {
    const command = meeting.control.command as unknown as ReturnType<typeof vi.fn>;
    const held = (meeting.media as unknown as { cameraHold: { set(value: string | null): void } }).cameraHold;
    held.set('link');
    await vi.advanceTimersByTimeAsync(0);
    // Ядро, для которого вход закончился, команду не принимает: каждый отказ раньше заводил новый повтор.
    command.mockRejectedValue(new Error('SESSION_ENDED'));
    command.mockClear();
    accept(last());
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    held.set('device');
    await vi.advanceTimersByTimeAsync(60_000);
    expect(command.mock.calls.filter(([sent]) => sent.type === 'camera.hold')).toEqual([]);
  });
});

/*
  Отказ одной команде — ещё не конец встречи (Р-198): запрещают и одно действие, а с концом шифрованной встречи человек
  теряет и ключи. Команда отказана — страница перечитывает снимок, и кончает встречу только отказ самому снимку.
*/
describe('ядро отказало команде', () => {
  const refused = (status: number, code = 'FORBIDDEN') => {
    const error = new ApiError(status, code, 'Нет доступа');
    (meeting.control.command as unknown as ReturnType<typeof vi.fn>).mockRejectedValueOnce(error);
    return error;
  };
  const reads = () =>
    fetchMock.mock.calls.filter(([url, init]) => {
      const { method = 'GET' } = (init ?? {}) as RequestInit;
      return method === 'GET' && String(url).endsWith('/rooms/room');
    }).length;
  beforeEach(async () => {
    (meeting.control as unknown as { state: Store<string> }).state.set('connected');
    meeting.start();
    meeting.media.state.set({ ...meeting.media.state.get(), status: 'connected' });
    await vi.advanceTimersByTimeAsync(100);
    fetchMock.mockClear();
  });

  it.each([403, 404, 410])('%d, а снимок отвечает — он перечитан один раз, встреча идёт', async (status) => {
    const error = refused(status);
    await expect(meeting.command('durak.act')).rejects.toBe(error);
    await vi.advanceTimersByTimeAsync(1000);
    expect(reads()).toBe(1);
    expect(meeting.ended.get()).toBeNull();
  });

  it.each([403, 404, 410])('403, и снимок отвечает %d — встреча кончена словами снимка', async (status) => {
    refused(403);
    fetchMock.mockImplementation(
      async () => new Response(JSON.stringify({ code: 'X', detail: 'Встречи больше нет' }), { status }),
    );
    await meeting.command('durak.act').catch(() => {});
    await vi.advanceTimersByTimeAsync(1000);
    expect(meeting.ended.get()).toBe('Встречи больше нет');
  });

  it.each([400, 409, 429, 503])('%d — отказ о самом действии: снимок не перечитывается', async (status) => {
    refused(status, 'INVALID_COMMAND');
    await meeting.command('durak.act').catch(() => {});
    await vi.advanceTimersByTimeAsync(1000);
    expect(reads()).toBe(0);
    expect(meeting.ended.get()).toBeNull();
  });
});

/*
  Встреча отдаёт связке шифрования канал (Р-192): сигналы — синхронно и по порядку, команды — обычной дорогой,
  снимок — не старше просьбы. Без подписчика встреча делает ровно то же, что и раньше.
*/
describe('канал встречи для шифрования', () => {
  interface Channel {
    state: Store<string>;
    command: ReturnType<typeof vi.fn>;
    onSnapshot(snapshot: Snapshot): void;
    onEvent(event: unknown, live: boolean): void;
    onE2ee(packet: E2eePacket): void;
    onGap(): void;
  }
  const channel = () => meeting.control as unknown as Channel;
  const event = (sequence: number, type = 'room.changed', payload: object = {}) => ({
    ...{ eventId: `e${sequence}`, version: 1, occurredAt: 0 },
    ...{ sequence, type, payload: { message: null, ...payload } },
  });
  const card = (sequence: number) => event(sequence, 'e2ee.card', { participantId: 'peer', data: 'CARD' });
  /** Сигналы короткими словами: что пришло и чем отличается. */
  const listen = () => {
    const heard: string[] = [];
    const stop = meeting.wire.subscribe((signal) => {
      if (signal.type === 'socket') heard.push(`socket ${signal.connected}`);
      else if (signal.type === 'snapshot') heard.push(`snapshot ${signal.snapshot.sequence}`);
      else if (signal.type === 'card') heard.push(`card ${signal.member} ${signal.data}`);
      else if (signal.type === 'packet') heard.push(`packet ${signal.packet.kind}`);
      else heard.push(signal.type);
    });
    return { heard, stop };
  };
  const paths = () =>
    fetchMock.mock.calls.map(
      ([url, init]) => `${(init as RequestInit | undefined)?.method ?? 'GET'} ${String(url)}`,
    );
  const reads = () => paths().filter((path) => path === 'GET /api/v1/rooms/room').length;
  /** Запросы снимка, на которые отвечает тест: по одному, в порядке отправки. */
  const held = () => {
    const answers: ((response: Response | Error) => void)[] = [];
    fetchMock.mockImplementation(
      () =>
        new Promise<Response>((resolve, reject) =>
          answers.push((answer) => (answer instanceof Error ? reject(answer) : resolve(answer))),
        ),
    );
    return answers;
  };
  const read = (sequence: number) => new Response(JSON.stringify({ ...snapshot, sequence }), { status: 200 });
  const packet = { kind: 'beat', from: 'peer', data: 'AAAA', box: null };
  beforeEach(() => fetchMock.mockClear());

  it('при подписке — сразу сокет и снимок; дальше — в порядке канала; отписка — тишина', () => {
    const { heard, stop } = listen();
    expect(heard).toEqual(['socket false', 'snapshot 1']);
    channel().state.set('connected');
    channel().onSnapshot({ ...snapshot, sequence: 3 });
    channel().onGap();
    channel().onEvent(card(4), true);
    channel().onE2ee(packet);
    channel().state.set('recovering');
    expect(heard.slice(2)).toEqual([
      ...['socket true', 'snapshot 3', 'gap', 'card peer CARD', 'packet beat', 'socket false'],
    ]);
    stop();
    channel().onE2ee(packet);
    channel().state.set('connected');
    expect(heard).toHaveLength(8);
  });

  it('слушатель, который бросил, ни других слушателей, ни встречу не роняет', () => {
    const quiet = vi.spyOn(console, 'warn').mockImplementation(() => {});
    onTestFinished(() => quiet.mockRestore());
    const broken = vi.fn(() => {
      throw new Error('SECRET-IN-ERROR');
    });
    expect(() => meeting.wire.subscribe(broken)).not.toThrow();
    const { heard } = listen();
    channel().onSnapshot({ ...snapshot, sequence: 2 });
    channel().onE2ee(packet);
    expect(broken).toHaveBeenCalledTimes(4);
    expect(heard.slice(2)).toEqual(['snapshot 2', 'packet beat']);
    expect(meeting.snapshot.get().sequence).toBe(2);
    // Текст ошибки — чужой: в журнал страницы он не попадает.
    expect(JSON.stringify(quiet.mock.calls)).not.toContain('SECRET');
  });

  it('карточка — сигнал и ни одного запроса снимка, даже если снимок её номер уже учёл', async () => {
    const { heard } = listen();
    channel().onEvent(card(2), true);
    channel().onSnapshot({ ...snapshot, sequence: 9 });
    channel().onEvent(card(5), true);
    await vi.advanceTimersByTimeAsync(50);
    expect(heard.filter((word) => word.startsWith('card'))).toHaveLength(2);
    expect(paths()).toEqual([]);
  });

  it('запись о картинке — ни сигнала, ни запроса; карточка не по форме — тоже', async () => {
    const { heard } = listen();
    channel().onEvent(event(2, 'e2ee.profile', { participantId: 'peer', data: 'AAAA' }), true);
    channel().onEvent(event(3, 'e2ee.card', { participantId: null, data: 'AAAA' }), true);
    channel().onEvent(event(4, 'e2ee.card', { participantId: 'peer' }), true);
    await vi.advanceTimersByTimeAsync(50);
    expect(heard).toHaveLength(2);
    expect(paths()).toEqual([]);
  });

  it('номер карточки учтён: ответ на команду с ним не считается уже привезённым', async () => {
    channel().onEvent(card(2), true);
    // Следующее событие — уже про комнату: снимок перечитывается, как и на любое другое.
    snapshot = { ...snapshot, sequence: 3 };
    channel().onEvent(event(3), true);
    await vi.advanceTimersByTimeAsync(10);
    expect(reads()).toBe(1);
    expect(meeting.snapshot.get().sequence).toBe(3);
  });

  describe('карточка между сообщениями чата не стоит чтения снимка', () => {
    const said = (sequence: number) => ({
      ...event(sequence, 'message.created'),
      payload: { message: { ...written('other', `m${sequence}`, 'текст').payload.message } },
    });
    const profile = (sequence: number) =>
      event(sequence, 'e2ee.profile', { participantId: 'peer', data: 'A' });
    const texts = () => meeting.snapshot.get().messages.map((message) => message.id);
    const settle = () => vi.advanceTimersByTimeAsync(10);

    it.each([
      ['карточка', card],
      ['запись о картинке', profile],
    ])('%s — следующая по порядку, за ней сообщение: оно дописано, запросов нет', async (_, passed) => {
      const { heard } = listen();
      channel().onEvent(passed(2), true);
      channel().onEvent(passed(3), true);
      channel().onEvent(said(4), true);
      channel().onEvent(passed(5), true);
      channel().onEvent(said(6), true);
      await settle();
      expect(texts()).toEqual(['m4', 'm6']);
      expect(paths()).toEqual([]);
      expect(meeting.snapshot.get().sequence).toBe(6);
      // Сама карточка снимка не меняет — и сеанс о нём не слышит.
      expect(heard.filter((word) => word.startsWith('snapshot'))).toEqual([
        ...['snapshot 1', 'snapshot 4', 'snapshot 6'],
      ]);
    });

    it('перед карточкой или после неё пропуск — снимок перечитан', async () => {
      for (const [passed, message] of [
        [3, 4],
        [2, 4],
      ] as const) {
        fetchMock.mockClear();
        const base = meeting.snapshot.get().sequence - 1;
        snapshot = { ...snapshot, sequence: base + message };
        channel().onEvent(card(base + passed), true);
        channel().onEvent(said(base + message), true);
        await settle();
        expect(reads()).toBe(1);
      }
    });

    it('карточка пришла, пока снимок едет, — сообщение за ней не дописано поверх', async () => {
      const answers = held();
      void meeting.refresh();
      channel().onEvent(card(2), true);
      channel().onEvent(said(3), true);
      expect(texts()).toEqual([]);
      answers[0]!(read(1));
      await settle();
      expect(reads()).toBe(2);
      answers[1]!(read(3));
      await settle();
      expect(meeting.snapshot.get().sequence).toBe(3);
    });

    it('снимок устарел: карточка его не чинит', async () => {
      const answers = held();
      void meeting.refresh();
      answers[0]!(new Error('offline'));
      await settle();
      channel().onEvent(card(2), true);
      channel().onEvent(said(3), true);
      expect(texts()).toEqual([]);
      expect(reads()).toBe(2);
    });
  });

  it('send — команда как есть: снимок не перечитан, в аналитику и «недавние» ничего', async () => {
    const ack = { commandId: 'c', ok: true, sequence: 7, value: null };
    channel().command.mockResolvedValueOnce(ack);
    const command = { commandId: 'c', type: 'e2ee.post', option: 'beat', data: 'AAAA' } as const;
    const stored = JSON.stringify([{ ...localStorage }, { ...sessionStorage }]);
    await expect(meeting.wire.send(command)).resolves.toBe(ack);
    expect(channel().command.mock.calls.map(([sent]) => sent)).toEqual([command]);
    await vi.advanceTimersByTimeAsync(50);
    expect(paths()).toEqual([]);
    expect(JSON.stringify([{ ...localStorage }, { ...sessionStorage }])).toBe(stored);
    const refusal = new ApiError(429, 'RATE_LIMITED', 'x');
    channel().command.mockRejectedValueOnce(refusal);
    await expect(meeting.wire.send(command)).rejects.toBe(refusal);
  });

  it('send — дорога, названная связкой, доходит до канала', async () => {
    const command = { commandId: 'c', type: 'e2ee.post', option: 'need', data: 'AAAA' } as const;
    await meeting.wire.send(command, { socketOnly: true });
    expect(channel().command).toHaveBeenCalledExactlyOnceWith(command, { socketOnly: true });
  });

  it('cards — одним запросом, как отдало ядро', async () => {
    const answer = { cards: [{ participantId: 'a', card: 'AAAA', profile: null }] };
    fetchMock.mockImplementation(async () => new Response(JSON.stringify(answer)));
    await expect(meeting.wire.cards(['a', 'b'])).resolves.toEqual([{ member: 'a', card: 'AAAA' }]);
    expect(paths()).toEqual(['GET /api/v1/rooms/room/e2ee/cards?ids=a,b']);
    const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(init.headers).toMatchObject({ Authorization: 'Bearer guest.secret' });
  });

  describe('reread: снимок не старше просьбы', () => {
    it('запрос уже идёт — ответ даёт следующий за ним, а не он', async () => {
      const answers = held();
      void meeting.refresh();
      const fresh = meeting.wire.reread();
      answers[0]!(read(5));
      await vi.advanceTimersByTimeAsync(0);
      expect(answers).toHaveLength(2);
      answers[1]!(read(6));
      expect((await fresh)?.sequence).toBe(6);
    });

    it('шедший удался, следующий — нет: `null`, хотя часы между ними не сдвинулись', async () => {
      const answers = held();
      void meeting.refresh();
      const fresh = meeting.wire.reread();
      answers[0]!(read(5));
      await vi.advanceTimersByTimeAsync(0);
      answers[1]!(new TypeError('offline'));
      expect(await fresh).toBeNull();
      expect(meeting.snapshot.get().sequence).toBe(5);
    });

    it('не удался ни один — `null`; прежний успех не в счёт', async () => {
      await meeting.refresh();
      const answers = held();
      const fresh = meeting.wire.reread();
      answers[0]!(new Response('{}', { status: 503 }));
      expect(await fresh).toBeNull();
    });

    /** Медленный вход (Р-186): сокет ещё везёт свой снимок, и встреча просит его запросом. */
    const slowEntry = () => (channel() as unknown as { onSlowSync(): void }).onSlowSync();

    it('медленный вход застал просьбу в пути — чтений два; сеанс слышит уже первое, а не ждёт второго', async () => {
      const { heard } = listen();
      const answers = held();
      const fresh = meeting.wire.reread();
      slowEntry();
      expect(answers).toHaveLength(1);
      answers[0]!(read(4));
      await vi.advanceTimersByTimeAsync(0);
      expect(heard.at(-1)).toBe('snapshot 4');
      expect(answers).toHaveLength(2);
      answers[1]!(read(5));
      expect((await fresh)?.sequence).toBe(5);
      expect(reads()).toBe(2);
    });

    it('просьба застала чтение медленного входа — его ответ не в счёт: он начат раньше неё', async () => {
      const answers = held();
      slowEntry();
      const fresh = meeting.wire.reread();
      let answered = false;
      void fresh.then(() => (answered = true));
      answers[0]!(read(4));
      await vi.advanceTimersByTimeAsync(0);
      expect(answered).toBe(false);
      answers[1]!(read(5));
      expect((await fresh)?.sequence).toBe(5);
      expect(reads()).toBe(2);
    });

    it('номер прежний — всё равно ответ: он прочитан после просьбы', async () => {
      expect((await meeting.wire.reread())?.sequence).toBe(1);
      expect(reads()).toBe(1);
    });

    it('ядро ответило концом встречи — её закончил прежний путь, ответ — `null`', async () => {
      fetchMock.mockImplementation(
        async () => new Response(JSON.stringify({ code: 'GONE' }), { status: 410 }),
      );
      expect(await meeting.wire.reread()).toBeNull();
      expect(meeting.ended.get()).toBeTruthy();
    });
  });

  it.each([
    ['встреча кончилась', () => channel().onSnapshot({ ...snapshot, sequence: 2, closedAt: 1 })],
    ['встреча разобрана', () => meeting.dispose()],
  ])('%s — сигналов нет, команды и карточки отклонены, снимок не читается', async (_, over) => {
    const { heard } = listen();
    over();
    const before = heard.length;
    fetchMock.mockClear();
    channel().command.mockClear();
    channel().onE2ee(packet);
    channel().onGap();
    channel().onEvent(card(5), true);
    channel().state.set('connected');
    expect(heard).toHaveLength(before);
    expect(listen().heard).toEqual([]);
    const command = { commandId: 'c', type: 'e2ee.post' } as const;
    await expect(meeting.wire.send(command)).rejects.not.toBeInstanceOf(ApiError);
    await expect(meeting.wire.cards(['a'])).rejects.not.toBeInstanceOf(ApiError);
    expect(await meeting.wire.reread()).toBeNull();
    expect(channel().command).not.toHaveBeenCalled();
    expect(paths().filter((path) => path.startsWith('GET /api/v1/rooms'))).toEqual([]);
  });

  it('без подписчика — те же запросы, что и раньше: снимок сокета и карточка запросов не делают', async () => {
    channel().state.set('connected');
    channel().onSnapshot({ ...snapshot, sequence: 2 });
    channel().onGap();
    channel().onE2ee(packet);
    await vi.advanceTimersByTimeAsync(50);
    expect(paths()).toEqual([]);
    snapshot = { ...snapshot, sequence: 3 };
    channel().onEvent(event(3), true);
    await vi.advanceTimersByTimeAsync(50);
    expect(paths()).toEqual(['GET /api/v1/rooms/room']);
  });
});
