import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { sendFailures } from '../api/client';
import type { Snapshot } from '../api/types';
import { failureText, flush as flushFailures, resetFailures, startFailureReports } from '../core/failure';
import { flush as flushInsight, resetInsightForTest, startInsight } from '../core/insight';
import type { Meeting } from '../core/meeting';
import { secretFor, shareLink } from '../core/meeting-mode';
import { session } from '../core/session';
import { diagnosticsText, noteError, recentErrors } from '../core/support';

/**
 * Ссылка участника — код и секрет (Р-196) — от адресной строки до выхода из встречи: приложение настоящее, ядро и сокет
 * подменены. Ядру идёт код; от фрагмента — ничего, ни в чём: адреса, тела и заголовки запросов, сокет, аналитика, счёт
 * ошибок, журнал страницы, недавние ошибки, диагностика. То же о ссылке-приглашении — `e2ee/meeting/secret-stays.test.ts`.
 */
const stage = vi.hoisted(() => ({ meeting: null as unknown }));
vi.mock('./MeetingView', () => ({
  MeetingView: ({ meeting }: { meeting: unknown }) => {
    stage.meeting = meeting;
    return <p>встреча идёт</p>;
  },
}));
// Подъём шифрования — забота связки и её тестов; умение страницы проверяется по-настоящему.
vi.mock('../core/meeting-encryption', async (original) => ({
  ...(await original<typeof import('../core/meeting-encryption')>()),
  encryptMeeting: async () => {},
}));
vi.mock('../media/session', async () => {
  const { Store } = await import('../core/store');
  const { readPreferences } = await import('../core/preferences');
  return {
    MediaSession: class {
      state = new Store({ status: 'idle' });
      preferences = new Store(readPreferences());
      screenGone = new Store(null);
      deafened = new Store(false);
      cameraHold = new Store(null);
      constructor() {
        return new Proxy(this, {
          get: (target, name) => (name in target ? Reflect.get(target, name) : () => Promise.resolve(null)),
        });
      }
      callReport = () => ({ seconds: 60 });
    },
  };
});

const { default: App } = await import('../App');
// Приложение грузит встречу по нажатию: загруженная заранее, она не тратит срок ожидания на занятой машине.
await import('../core/meeting');

/** Свой у каждого теста: в какую встречу он вёл, страница помнит до перезагрузки. */
let CODE = '';
/** 16 байт base64url: последний знак — из четырёх допустимых, иначе это не секрет. */
const SECRET = 'S3cretOfTheLink_-0123A';
const FRAGMENT = `#k=${SECRET}&kg=77`;
/** Ждать столько приходится только упавшему. */
const LONG = { timeout: 20_000 };
let room = '';
let rooms = 0;

/** Всё, что ушло со страницы, строками; `log` — её журнал. */
let out: string[];
let log: string[];
/** Тело маяка читается не сразу: проверять ушедшее можно, когда прочитаны все. */
let reading: Promise<unknown>[];
/** Каким номером режима ядро назовёт встречу; нет — открытая. */
let e2ee: number | undefined;

class FakeSocket {
  static OPEN = 1;
  static CONNECTING = 0;
  static last: FakeSocket;
  readyState = 1;
  onopen?: () => void;
  onmessage?: (event: { data: string }) => void;
  constructor(url: string) {
    out.push(url);
    FakeSocket.last = this;
  }
  send = (data: string) => void out.push(data);
  close() {}
  receive = (packet: object) => this.onmessage?.({ data: JSON.stringify(packet) });
}
const snapshot = () =>
  ({
    ...{ id: room, title: 'Встреча', code: CODE, sequence: 1, createdAt: 0, closedAt: null, e2ee },
    ...{ messages: [], serverTime: 0, integrationsAllowed: true },
    participants: [{ id: 'me', name: 'Ника', avatar: '', status: 'CONNECTED', owner: false, generation: 1 }],
  }) as unknown as Snapshot;

beforeEach(() => {
  [out, log, reading] = [[], [], []];
  // Секреты ссылок страница помнит до перезагрузки: встреча у каждого теста своя.
  room = `10111213-1415-1617-1819-${String(++rooms).padStart(12, '0')}`;
  CODE = String(123456000 + rooms);
  e2ee = 1;
  stage.meeting = null;
  localStorage.clear();
  sessionStorage.clear();
  localStorage.setItem('cord:name', 'Ника');
  resetFailures();
  resetInsightForTest();
  session.set({ token: 't', expiresAt: 4102444800, name: '', passwordRequired: false });
  vi.stubGlobal('WebSocket', FakeSocket);
  vi.stubGlobal(
    'MediaStream',
    class {
      getTracks = () => [];
      getVideoTracks = () => [];
      getAudioTracks = () => [];
    },
  );
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init: RequestInit = {}) => {
      out.push(`${init.method ?? 'GET'} ${url} ${JSON.stringify(init.headers)} ${String(init.body)}`);
      if (url.endsWith('/join-by-code'))
        return Response.json({
          ...{ roomId: room, participantId: 'me', credential: 'me.pass', inviteUrl: null },
          snapshot: snapshot(),
        });
      if (url.endsWith('/commands')) return Response.json({ code: 'RATE_LIMITED' }, { status: 429 });
      if (url.endsWith(room)) return Response.json(snapshot());
      return new Response(null, { status: 204 });
    }),
  );
  const beacon = (url: string, body: Blob) => {
    out.push(url);
    reading.push(body.text().then((text) => out.push(text)));
    return true;
  };
  Object.defineProperty(navigator, 'sendBeacon', { configurable: true, value: beacon });
  for (const level of ['log', 'info', 'warn', 'error', 'debug'] as const)
    vi.spyOn(console, level).mockImplementation((...words: unknown[]) => {
      const all = (word: unknown) =>
        JSON.stringify(word, word instanceof Error ? Object.getOwnPropertyNames(word) : undefined);
      log.push(words.map(all).join(' '));
    });
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  history.replaceState(null, '', '/');
});

/** Открыть ссылку и войти с экрана входа. */
async function open() {
  history.replaceState(null, '', `/join/${CODE}${FRAGMENT}`);
  startFailureReports(sendFailures);
  startInsight();
  render(<App />);
  await act(
    async () => void fireEvent.click(await screen.findByRole('button', { name: 'Войти во встречу' })),
  );
}
/** Дослать отложенное и просмотреть всё: ни секрета, ни его поколения под именем поля. */
async function clean() {
  await flushFailures(false);
  await flushInsight();
  await Promise.all(reading);
  for (const word of [...out, ...log, ...recentErrors(), diagnosticsText()])
    for (const secret of [SECRET, 'kg=77']) expect(word).not.toContain(secret);
}

it('вход по ссылке участника, встреча, отказ и выход: ядру идёт код, а от фрагмента — ничего', async () => {
  await open();
  await screen.findByText('встреча идёт', {}, LONG);
  // Секрет здесь есть — иначе и утекать было бы нечему.
  expect(secretFor(room)).toEqual({ k: SECRET, kg: '77' });
  expect(shareLink(`${location.origin}/join/${CODE}`, room)).toBe(
    `${location.origin}/join/${CODE}${FRAGMENT}`,
  );
  const joined = out.filter((line) => line.includes('/join-by-code'));
  expect(joined).toHaveLength(1);
  expect(JSON.parse(joined[0]!.slice(joined[0]!.lastIndexOf(' {"')))).toEqual({
    ...{ commandId: expect.any(String), code: CODE, name: 'Ника' },
  });

  const meeting = stage.meeting as Meeting;
  meeting.start();
  FakeSocket.last.onopen?.();
  FakeSocket.last.receive({ type: 'authenticated' });
  FakeSocket.last.receive({ type: 'snapshot', snapshot: snapshot() });
  await meeting.command('invite.create').catch(() => {});
  failureText(new TypeError('x'), 'join');
  // Попади ссылка в слова ошибки, недавние ошибки всё равно её отбросят — и порванную пробелом тоже.
  noteError(`не открылась ${location.origin}/join/${CODE}${FRAGMENT}`);
  noteError(`не открылась /join/${CODE} ${FRAGMENT.replace('&', ' &')}`);
  await meeting.leave();
  await clean();
  const all = out.join('\n');
  for (const part of ['"type":"auth"', 'session_start', 'client-errors', 'invite.create'])
    expect(all).toContain(part);
  // На устройстве секрет — в одном месте.
  const kept = (storage: Storage) => Object.keys(storage).filter((key) => storage[key].includes(SECRET));
  expect([kept(sessionStorage), kept(localStorage)]).toEqual([[], ['cord:e2ee:rooms:v1']]);
}, 30_000);

it('ядро назвало встречу открытой: страница отказа, выход — и тоже без секрета', async () => {
  e2ee = undefined;
  await open();
  await screen.findByRole('heading', { level: 1, name: 'Не входите в эту встречу' }, LONG);
  expect(screen.getByRole('alert')).toHaveTextContent('Ссылка ведёт в зашифрованную встречу');
  expect(stage.meeting).toBeNull();
  expect(out.filter((line) => line.includes('"type":"leave"'))).toHaveLength(1);
  await clean();
  expect(Object.values(localStorage).join()).not.toContain(SECRET);
}, 30_000);
