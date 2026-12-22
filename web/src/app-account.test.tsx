import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { Admission } from './api/types';
import { ApiError } from './api/client';
import { getRecent } from './core/recent';
import { listRecent, recordVisit } from './core/recent-meetings';
import { accountApi, markAccountEntry, setSignedHint, unmarkAccountEntry } from './core/telegram-account';
import { rememberMeeting } from './core/recent';

/*
  Вход во встречу из аккаунта Telegram (шаг 6, задача 7, Ruling 7 сверки). Встреча беседы (цель `place`) живёт
  контекстом `TelegramMeeting`: вернуться в неё после обрыва и перезагрузки можно только через службу — пропуск
  встречи беседы без ручательства ядро не принимает (`403 TELEGRAM_ONLY`). Встреча полки (цель `room`) возвращается
  своим пропуском, но в «Недавние» устройства не пишется, а прежняя строка «Недавних» этой встречи уходит.
*/
const ROOM = '00000000-0000-4000-8000-000000000001';
const stubs = vi.hoisted(() => ({
  capabilities: vi.fn(),
  snapshot: vi.fn(),
  lastPrejoin: null as null | {
    destination: unknown;
    onJoin: (admission: unknown, choices: unknown) => Promise<void> | void;
  },
  lastView: null as null | { onReturn?: () => void },
  lastHome: null as null | { login?: unknown; section?: string; onLoginShown?: () => void },
  meetings: [] as { admission: { roomId: string }; context: unknown; dispose: ReturnType<typeof vi.fn> }[],
}));
vi.mock('./api/client', async (original) => {
  const actual = await original<typeof import('./api/client')>();
  return {
    ...actual,
    publicApi: { capabilities: stubs.capabilities },
    RoomApi: class {
      snapshot = stubs.snapshot;
    },
  };
});
vi.mock('./core/session', async (original) => {
  const { Store } = await import('./core/store');
  return {
    ...(await original<typeof import('./core/session')>()),
    session: new Store({ token: 't', expiresAt: 4102444800, name: '', passwordRequired: false }),
    greetHostConnection: () => {},
  };
});
vi.mock('./ui/Home', async (original) => ({
  ...(await original<typeof import('./ui/Home')>()),
  Home: (props: {
    onJoin: (destination: unknown) => void;
    login?: unknown;
    section?: string;
    onLoginShown?: () => void;
  }) => {
    stubs.lastHome = props;
    const { onJoin } = props;
    return (
      <div>
        главная
        <button onClick={() => onJoin({ kind: 'account', target: { place: 'pAAAA' }, title: 'Семья' })}>
          беседа из аккаунта
        </button>
        <button onClick={() => onJoin({ kind: 'account', target: { room: ROOM }, title: 'Планёрка' })}>
          встреча из аккаунта
        </button>
      </div>
    );
  },
}));
// «Подключиться» (сервер ещё не ответил): кнопка ставит сессию и зовёт `onConnected`, как настоящий экран.
vi.mock('./ui/Connect', async () => {
  const { session } = await import('./core/session');
  return {
    Connect: ({ onConnected }: { onConnected: () => void }) => (
      <button
        onClick={() => {
          session.set({ token: 't', expiresAt: 4102444800, name: '', passwordRequired: false });
          onConnected();
        }}
      >
        подключиться
      </button>
    ),
  };
});
vi.mock('./ui/Prejoin', () => ({
  Prejoin: (props: NonNullable<typeof stubs.lastPrejoin>) => {
    stubs.lastPrejoin = props;
    return <div>предвход</div>;
  },
}));
vi.mock('./core/meeting', async () => {
  const { Store } = await import('./core/store');
  return {
    Meeting: class {
      ended = new Store<string | null>(null);
      snapshot = new Store({ title: 'Семья' });
      dispose = vi.fn();
      constructor(
        readonly admission: { roomId: string },
        readonly choices: unknown,
        readonly context: unknown = null,
      ) {
        stubs.meetings.push(this as never);
      }
    },
  };
});
vi.mock('./ui/MeetingView', () => ({
  MeetingView: (props: { onReturn?: () => void }) => {
    stubs.lastView = props;
    return <div>встреча идёт</div>;
  },
}));
vi.mock('./ui/useMeetingBeacon', () => ({ useMeetingBeacon: () => {} }));
vi.mock('./ui/support/HelpHost', () => ({ HelpHost: () => null }));

const { default: App } = await import('./App');

const admission = (roomId = ROOM, participantId = 'me') =>
  ({
    roomId,
    credential: `${roomId}.secret`,
    participantId,
    inviteUrl: null,
    recoverySeconds: 30,
    snapshot: {
      id: roomId,
      title: 'Семья',
      code: '123456789',
      closedAt: null,
      participants: [{ id: participantId, status: 'CONNECTED', owner: false }],
    },
  }) as unknown as Admission;
const context = (index: number) =>
  stubs.meetings[index]!.context as { mode: string; rejoin: (leave?: string) => Promise<Admission> } | null;

beforeEach(() => {
  localStorage.clear();
  sessionStorage.clear();
  // Страница помнит встречи, открытые из аккаунта, до перезагрузки; здесь «перезагрузка» — каждый тест.
  unmarkAccountEntry(ROOM);
  history.replaceState(null, '', '/');
  stubs.meetings.length = 0;
  stubs.lastPrejoin = null;
  stubs.lastView = null;
  stubs.lastHome = null;
  stubs.capabilities.mockReset();
  stubs.capabilities.mockResolvedValue({});
  stubs.snapshot.mockReset();
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

it('placeEntryReturnsThroughService: встреча беседы из аккаунта — контекст Telegram, возврат через службу', async () => {
  const enter = vi.spyOn(accountApi, 'enter').mockResolvedValue(admission(ROOM, 'me-2'));
  render(<App />);
  fireEvent.click(await screen.findByText('беседа из аккаунта'));
  await screen.findByText('предвход');
  expect(stubs.lastPrejoin!.destination).toEqual({
    kind: 'account',
    target: { place: 'pAAAA' },
    title: 'Семья',
  });
  await act(() => stubs.lastPrejoin!.onJoin(admission(), { micOn: false, cameraOn: false }));
  await screen.findByText('встреча идёт');
  expect(context(0)).toMatchObject({ mode: 'telegram' });
  // Ни листов Mini App, ни места: их рисует только Mini App.
  expect(context(0)).not.toHaveProperty('place');
  expect(context(0)).not.toHaveProperty('guests');
  await context(0)!.rejoin('other-room');
  expect(enter).toHaveBeenCalledWith({ place: 'pAAAA' }, '', expect.any(String), 'other-room');
  // «Недавние» устройства — без неё; допуск вкладки — есть (перезагрузка).
  expect(listRecent()).toEqual([]);
  expect(getRecent(ROOM)).toBeDefined();
  // Конец встречи: «Вернуться во встречу» — снова через службу, и снова встреча беседы.
  expect(stubs.lastView!.onReturn).toBeDefined();
  await act(async () => stubs.lastView!.onReturn!());
  await waitFor(() => expect(stubs.meetings).toHaveLength(2));
  expect(stubs.meetings[0]!.dispose).toHaveBeenCalled();
  expect(enter).toHaveBeenCalledTimes(2);
  expect(context(1)).toMatchObject({ mode: 'telegram' });
});

it('перезагрузка во встрече беседы из аккаунта: сидит — та же встреча с контекстом; пропуск отслужил — вход через службу', async () => {
  markAccountEntry(ROOM, { place: 'pAAAA' });
  rememberMeeting(admission());
  history.replaceState(null, '', `/room/${ROOM}`);
  stubs.snapshot.mockResolvedValue(admission().snapshot);
  render(<App />);
  await screen.findByText('встреча идёт');
  expect(context(0)).toMatchObject({ mode: 'telegram' });
  cleanup();

  stubs.snapshot.mockRejectedValue(
    new ApiError(403, 'TELEGRAM_ONLY', 'Эта встреча открывается из беседы Telegram', {
      code: 'TELEGRAM_ONLY',
    }),
  );
  history.replaceState(null, '', `/room/${ROOM}`);
  render(<App />);
  await screen.findByText('предвход');
  expect(stubs.lastPrejoin!.destination).toEqual({
    kind: 'account',
    target: { place: 'pAAAA' },
    title: 'Семья',
    resumed: true,
  });
  expect(screen.queryByRole('alert')).toBeNull();
});

it('accountEntryDropsStaleRecent: вход из аккаунта убирает прежнюю строку «Недавних» и не пишет новую', async () => {
  recordVisit(admission(ROOM, 'device-me'));
  expect(listRecent().map((entry) => entry.roomId)).toEqual([ROOM]);
  render(<App />);
  fireEvent.click(await screen.findByText('встреча из аккаунта'));
  await screen.findByText('предвход');
  await act(() => stubs.lastPrejoin!.onJoin(admission(), { micOn: false, cameraOn: false }));
  await screen.findByText('встреча идёт');
  expect(listRecent()).toEqual([]);
  expect(localStorage.getItem('cord:recent:v1')).not.toContain(`${ROOM}.secret`);
  // Встреча полки возвращается своим пропуском: контекста нет, допуск вкладки записан.
  expect(context(0)).toBeNull();
  expect(stubs.lastView!.onReturn).toBeUndefined();
  expect(getRecent(ROOM)?.credential).toBe(`${ROOM}.secret`);
});

it('«Выйти» в соседней вкладке, затем перезагрузка во встрече полки из аккаунта — пропуск в «Недавние» не попадает', async () => {
  setSignedHint(true);
  render(<App />);
  fireEvent.click(await screen.findByText('встреча из аккаунта'));
  await screen.findByText('предвход');
  await act(() => stubs.lastPrejoin!.onJoin(admission(), { micOn: false, cameraOn: false }));
  await screen.findByText('встреча идёт');
  localStorage.removeItem('cord:tg-signed:v1');
  act(() => {
    window.dispatchEvent(new StorageEvent('storage', { key: 'cord:tg-signed:v1', newValue: null }));
  });
  expect(getRecent(ROOM)).toBeUndefined();
  // Встреча идёт и после «Выйти» (решение 20) и снова пишет допуск вкладки (`Meeting.remember`).
  rememberMeeting(admission());
  cleanup();
  /*
    Настоящая перезагрузка (правило 20, п. 6): модули страницы — заново, у новой страницы нет ничего из памяти прежней
    (отметок `account-entries` в памяти модуля, кэша запросов), только `sessionStorage` вкладки и `localStorage`.
    Без этого тест проходил и тогда, когда отметка «пропуск аккаунта» жила лишь в памяти страницы.
  */
  vi.resetModules();
  const { default: Reloaded } = await import('./App');
  history.replaceState(null, '', `/room/${ROOM}`);
  stubs.snapshot.mockResolvedValue(admission().snapshot);
  render(<Reloaded />);
  await waitFor(() => expect(stubs.meetings).toHaveLength(2));
  expect(listRecent()).toEqual([]);
  expect(localStorage.getItem('cord:recent:v1') ?? '').not.toContain(`${ROOM}.secret`);
});

it('M3: перезагрузка во встрече полки, вошедшей из аккаунта и привязанной к беседе, — назад через службу', async () => {
  markAccountEntry(ROOM, { room: ROOM });
  rememberMeeting(admission());
  history.replaceState(null, '', `/room/${ROOM}`);
  // Пропуск привязанной встречи без ручательства ядро не принимает.
  stubs.snapshot.mockRejectedValue(
    new ApiError(403, 'TELEGRAM_ONLY', 'Эта встреча открывается из беседы Telegram', {
      code: 'TELEGRAM_ONLY',
    }),
  );
  render(<App />);
  await screen.findByText('предвход');
  expect(stubs.lastPrejoin!.destination).toEqual({
    kind: 'account',
    target: { room: ROOM },
    title: 'Семья',
    resumed: true,
  });
  expect(screen.queryByRole('alert')).toBeNull();
  cleanup();
  // Не сидит (вышел), пропуск жив — тоже через службу: она знает, какой дверью входить.
  stubs.snapshot.mockReset();
  stubs.snapshot.mockResolvedValue({ ...admission().snapshot, participants: [] });
  rememberMeeting(admission());
  history.replaceState(null, '', `/room/${ROOM}`);
  render(<App />);
  await waitFor(() =>
    expect(stubs.lastPrejoin?.destination).toEqual({
      kind: 'account',
      target: { room: ROOM },
      title: 'Семья',
      resumed: true,
    }),
  );
});

it('итог входа из адреса — главной, адрес чистый; строка ошибки им не занята', async () => {
  history.replaceState(null, '', '/?tg=expired');
  render(<App />);
  await screen.findByText('главная');
  expect(stubs.lastHome!.login).toBe('expired');
  expect(location.pathname + location.search).toBe('/');
  expect(screen.queryByRole('alert')).toBeNull();
  // Сказано — забыть: вернувшись на главную, человек его не увидит снова.
  act(() => stubs.lastHome!.onLoginShown!());
  expect(stubs.lastHome!.login).toBeNull();
});

it('итог входа доживает до главной через «Подключиться» (правило 20, п. 5)', async () => {
  const { session } = await import('./core/session');
  session.set(null);
  history.replaceState(null, '', '/?tg=failed');
  render(<App />);
  fireEvent.click(await screen.findByText('подключиться'));
  await screen.findByText('главная');
  expect(stubs.lastHome!.login).toBe('failed');
});

it('удачный вход из настроек (`&open=accounts`) открывает «Настройки → Аккаунты»; подсунутый — нет', async () => {
  localStorage.setItem('cord:tg-pending:v1', String(Date.now()));
  history.replaceState(null, '', '/?tg=ok&open=accounts');
  render(<App />);
  await screen.findByText('главная');
  expect(stubs.lastHome).toMatchObject({ login: 'ok', section: 'accounts' });
  cleanup();
  // Вход здесь не начинали: `ok` в адресе — подсунутая ссылка, ни итога, ни раздела.
  history.replaceState(null, '', '/?tg=ok&open=accounts');
  render(<App />);
  await screen.findByText('главная');
  expect(stubs.lastHome).toMatchObject({ login: null, section: undefined });
});

it('«Выйти» в соседней вкладке — допуски встреч аккаунта этой вкладки стёрты, встречи устройства целы', async () => {
  setSignedHint(true);
  markAccountEntry(ROOM, { room: ROOM });
  rememberMeeting(admission());
  rememberMeeting(admission('device-room'));
  render(<App />);
  await screen.findByText('главная');
  localStorage.removeItem('cord:tg-signed:v1');
  act(() => {
    window.dispatchEvent(new StorageEvent('storage', { key: 'cord:tg-signed:v1', newValue: null }));
  });
  expect(getRecent(ROOM)).toBeUndefined();
  expect(getRecent('device-room')).toBeDefined();
});
