import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { createElement } from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { sendFailures } from '../../api/client';
import type { Admission, Snapshot } from '../../api/types';
import { failureText, flush as flushFailures, resetFailures, startFailureReports } from '../../core/failure';
import { flush as flushInsight, resetInsightForTest, startInsight } from '../../core/insight';
import { parseInvite, type Destination } from '../../core/invitation';
import { Meeting } from '../../core/meeting';
import { noteLinkSecret, rememberMode, shareLink } from '../../core/meeting-mode';
import { session } from '../../core/session';
import { diagnosticsText, recentErrors } from '../../core/support';
import { Invite } from '../../ui/Invite';
import { Prejoin } from '../../ui/Prejoin';

/**
 * Секрет ссылки остаётся на устройстве (Р-192): ядро получает приглашение, а ключ к содержимому — нет. Человек входит по
 * ссылке, говорит во встрече, получает отказ, выходит — и всё, что страница за это время отдала наружу, просмотрено
 * целиком: адреса, тела и заголовки запросов, сокет, аналитика, журнал страницы, диагностика для поддержки.
 */

/** Приложение здесь грузится настоящее, целиком, — на медленной машине дольше обычного срока теста и обычного ожидания. */
vi.setConfig({ testTimeout: 60_000 });
const SOON = { timeout: 30_000 };

vi.mock('../../media/session', async () => {
  const { Store } = await import('../../core/store');
  const { readPreferences } = await import('../../core/preferences');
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

const ROOM = '10111213-1415-1617-1819-1a1b1c1d1e1f';
const INVITE = 'i'.repeat(43);
/** 16 байт base64url: последний знак — из четырёх допустимых, иначе это не секрет. */
const SECRET = 'S3cretOfTheLink_-0123A';
const LINK = `https://cord.example/join/${ROOM}#invite=${INVITE}&k=${SECRET}&kg=77`;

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

/** Всё, что ушло со страницы, строками; `log` — её журнал: он остаётся в браузере, но читают его и чужие глаза. */
let out: string[];
let log: string[];
/** Тело маяка читается не сразу: проверять ушедшее можно, когда прочитаны все. */
let reading: Promise<unknown>[];
const person = { id: 'me', name: 'Ника', avatar: '', status: 'CONNECTED', owner: false, generation: 1 };
const snapshot = {
  ...{ id: ROOM, title: 'Встреча', code: '123456789', sequence: 1, createdAt: 0, closedAt: null, e2ee: 1 },
  ...{ participants: [person], messages: [], serverTime: 0, integrationsAllowed: true },
} as unknown as Snapshot;
const admission = {
  ...{ roomId: ROOM, participantId: 'me', credential: 'me.pass', snapshot },
  inviteUrl: `https://cord.example/join/${ROOM}#invite=${INVITE}`,
} as unknown as Admission;

beforeEach(() => {
  [out, log, reading] = [[], [], []];
  localStorage.clear();
  sessionStorage.clear();
  localStorage.setItem('cord:name', 'Ника');
  resetFailures();
  resetInsightForTest();
  vi.stubGlobal('WebSocket', FakeSocket);
  // Предпросмотр предвхода: дорожек нет, в разрешении отказано.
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
      if (url.endsWith('/join')) return new Response(JSON.stringify(admission));
      if (url.endsWith('/commands')) return new Response('{"code":"RATE_LIMITED"}', { status: 429 });
      if (url.endsWith(ROOM)) return new Response(JSON.stringify(snapshot));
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
      // Ошибка в журнале видна целиком: и след, и причина, и то, что приложил к ней движок.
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

/** Ни секрета, ни его поколения под именем поля. */
const clean = (words: readonly string[]) => {
  for (const word of words) for (const secret of [SECRET, 'kg=77']) expect(word).not.toContain(secret);
};

it('вход по ссылке, встреча, отказ и выход: наружу секрет не уходит ничем', async () => {
  history.replaceState(null, '', new URL(LINK).pathname + new URL(LINK).hash);
  startFailureReports(sendFailures);
  startInsight();
  const destination = parseInvite(location.href) as Extract<Destination, { kind: 'invite' }>;
  expect(destination.secret).toEqual({ k: SECRET, kg: '77' });

  const onJoin = vi.fn();
  render(createElement(Prejoin, { destination, onBack: vi.fn(), onJoin }));
  await act(async () => void fireEvent.click(screen.getByRole('button', { name: 'Войти во встречу' })));
  await vi.waitFor(() => expect(onJoin).toHaveBeenCalled(), SOON);

  // Так встречу запомнит связка шифрования.
  noteLinkSecret(ROOM, destination.secret!);
  rememberMode(ROOM, 1);
  const meeting = new Meeting(admission);
  meeting.wire.subscribe(() => {});
  meeting.start();
  FakeSocket.last.onopen?.();
  FakeSocket.last.receive({ type: 'authenticated' });
  FakeSocket.last.receive({ type: 'snapshot', snapshot });
  void meeting.wire
    .send({ commandId: 'c1', type: 'e2ee.post', option: 'beat', data: 'AAAA' })
    .catch(() => {});
  await meeting.wire.reread();
  await meeting.wire.cards(['me']).catch(() => {});
  failureText(new TypeError('x'), 'join');
  await meeting.leave();
  meeting.dispose();
  await flushFailures(false);
  await flushInsight();
  await Promise.all(reading);

  // Просмотрено настоящее: вход, сокет, аналитика и счёт ошибок здесь есть.
  const all = out.join('\n');
  for (const part of [INVITE, '"type":"auth"', 'session_start', 'client-errors', 'e2ee.post'])
    expect(all).toContain(part);
  clean(out);
  clean([...log, ...recentErrors(), diagnosticsText()]);
});

it('ссылка, которую не прочесть, — в адресе страницы и в поле входа: ни журналу, ни ошибкам, ни запросам', async () => {
  // Движок, который в своей ошибке повторяет саму ссылку (так делают Firefox и WebKit).
  const Real = URL;
  vi.stubGlobal(
    'URL',
    class extends Real {
      constructor(value: string | URL, base?: string | URL) {
        if (!Real.canParse(value, base)) throw new TypeError(`URL constructor: ${value} is not a valid URL.`);
        super(value, base);
      }
    },
  );
  startFailureReports(sendFailures);
  startInsight();
  session.set({ token: 't', expiresAt: 4102444800, name: '', passwordRequired: false });
  // Приглашение в адресе испорчено, секрет цел.
  history.replaceState(null, '', `/join/${ROOM}#invite=short&k=${SECRET}&kg=77`);
  const { default: App } = await import('../../App');
  render(createElement(App));

  const field = await screen.findByLabelText('Код встречи или ссылка', {}, SOON);
  for (const torn of [LINK.replace('//', '// '), LINK.replace('cord.', 'cord .')]) {
    fireEvent.change(field, { target: { value: torn } });
    await act(async () => void fireEvent.submit(field.closest('form')!));
    expect(screen.getByRole('alert')).toHaveTextContent('Введите 9 цифр кода или полную ссылку приглашения');
  }
  await flushFailures(false);
  await flushInsight();
  await Promise.all(reading);

  const all = out.join('\n');
  for (const part of ['session_start', 'client-errors']) expect(all).toContain(part);
  expect(log.join('\n')).toContain('[cord] invite failed');
  expect(recentErrors().join('\n')).toContain('invite');
  const seen = [...out, ...log, ...recentErrors(), diagnosticsText()];
  clean(seen);
  for (const word of seen) expect(word).not.toContain(INVITE);
});

it('в беседу зовёт бот, а он — через сервер Cord: в запросе секрета нет, и об этом сказано под кнопкой', async () => {
  noteLinkSecret(ROOM, { k: SECRET, kg: '77' });
  rememberMode(ROOM, 1);
  // Встреча Cord, привязанная к беседе: ссылка у неё есть, а зовут в неё только через бота.
  const bound = { ...admission, snapshot: { ...snapshot, titleLocked: true } } as Admission;
  const meeting = new Meeting(bound);
  render(createElement(Invite, { meeting, open: true, onOpenChange: vi.fn() }));
  const button = screen.getByRole('button', { name: 'Позвать в беседу' });
  expect(button.nextElementSibling).toHaveTextContent(
    'Приглашённых через бота придётся впускать вручную: секрет проверки через сервер Cord не передаётся',
  );
  await act(async () => void fireEvent.click(button));
  const asked = out.filter((line) => line.includes('{"kind":"talk"}'));
  expect(asked).toHaveLength(1);
  expect(asked[0]).toContain(ROOM);
  clean([...out, ...log, document.body.innerHTML]);
  meeting.dispose();
});

it('на устройстве секрет — в одном месте: ни «недавние», ни история встреч, ни вкладка его не хранят', async () => {
  const destination = parseInvite(LINK) as Extract<Destination, { kind: 'invite' }>;
  noteLinkSecret(ROOM, destination.secret!);
  rememberMode(ROOM, 1);
  const meeting = new Meeting(admission);
  await meeting.leave();
  meeting.dispose();
  const kept = (storage: Storage) => Object.keys(storage).filter((key) => storage[key].includes(SECRET));
  expect(Object.keys(sessionStorage)).toContain(`cord:session:${ROOM}`);
  expect(kept(sessionStorage)).toEqual([]);
  expect(kept(localStorage)).toEqual(['cord:e2ee:rooms:v1']);
  // А человеку, который делится ссылкой своей встречи, — она целиком; адрес чужого сервера ссылкой на неё не служит.
  const here = (link: string) => link.replace('https://cord.example', location.origin);
  expect(shareLink(here(admission.inviteUrl!), ROOM)).toBe(here(LINK));
  expect(shareLink(admission.inviteUrl!, ROOM)).toBeNull();
});
