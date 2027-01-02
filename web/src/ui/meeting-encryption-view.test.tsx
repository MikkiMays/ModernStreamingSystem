import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { Meeting } from '../core/meeting';
import { Store } from '../core/store';
import { encryptionState as state, tilesOf } from './encryption/testing';

/*
  Шифрование на экране встречи (e2ee-ui §8.3, §10): что вместо чего и что рядом с чем. Сцена, пульт, шапка и панель
  здесь — заглушки: у каждой свои тесты.
*/
vi.mock('./Stage', () => ({ Stage: () => <p>сцена</p>, AudioLayer: () => null }));
vi.mock('./StageOverlay', () => ({ StageOverlay: () => null }));
vi.mock('./StageNotch', () => ({ StageNotch: () => null }));
vi.mock('./CallDock', () => ({ CallDock: () => null }));
const loadSealedChat = vi.hoisted(() => vi.fn(async () => {}));
vi.mock('./Sidebar', () => ({
  Sidebar: ({ panel }: { panel: string }) => <p>панель: {panel}</p>,
  loadSealedChat,
}));
vi.mock('./MeetingHeader', () => ({ MeetingHeader: () => null }));
vi.mock('./Invite', () => ({ Invite: () => null }));
vi.mock('./Settings', () => ({ Settings: () => null }));
vi.mock('./MeetingSettings', () => ({ MeetingSettings: () => null }));
vi.mock('./EndMeeting', () => ({ EndMeeting: () => null }));
vi.mock('./InviteCopiedNotice', () => ({ InviteCopiedNotice: () => null }));
vi.mock('./BackgroundNote', () => ({ BackgroundNote: () => null }));
vi.mock('./NodeNotices', () => ({ NodeNotices: () => null }));
vi.mock('./useStageHotkey', () => ({ useStageHotkey: () => {} }));
vi.mock('./useDesktopOverlay', () => ({ useDesktopOverlay: () => {} }));
vi.mock('./useTrayChat', () => ({ useTrayChat: () => {} }));
vi.mock('./useCallInBackground', () => ({ useCallInBackground: () => ({}) }));
vi.mock('./cinema/useYieldToCinema', () => ({ useYieldToCinema: () => {} }));
vi.mock('../core/sounds', () => ({ signal: vi.fn() }));

import { MeetingView } from './MeetingView';

beforeEach(() => vi.useFakeTimers());
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

const names = ['Мама', 'Дима', 'Олег'];
function open(
  encryption: ReturnType<typeof state> | null,
  onAgain?: () => void,
  { mode = encryption ? 1 : 0, status = 'CONNECTED' } = {},
) {
  const media = new Store<Record<string, unknown>>({ status: 'connected', error: null, blocked: null });
  const store = <T,>(value: T) => new Store(value);
  const meeting = {
    admission: {
      roomId: 'room',
      participantId: 'me',
      credential: 'token',
      snapshot: { e2ee: mode || undefined },
    },
    encryption: new Store(encryption),
    snapshot: store({
      id: 'room',
      title: 'Планёрка',
      messages: [],
      participants: [
        { id: 'me', name: 'Я', status: 'CONNECTED' },
        ...names.map((name, at) => ({ id: `view-${at}`, name, status })),
      ],
    }),
    ended: store(null),
    messagesKept: store(false),
    over: store(false),
    unstarted: store(null),
    chatOpen: store(false),
    viewing: store(null),
    stageAway: store(null),
    cinema: store(null),
    control: { state: store('connected') },
    media: {
      state: media,
      tracks: store([]),
      volumes: store({}),
      preferences: store({}),
      pathHint: store(false),
      deafened: store(false),
      videoBlocked: store(false),
      music: { state: store({ needsGesture: false }) },
      audio: { blocked: store(false) },
      cameraLog: { lines: () => [] },
      micLog: { lines: () => [] },
      callReport: () => null,
      report: vi.fn(),
    },
    api: { files: vi.fn(async () => []) },
    stageOccupant: () => null,
    start: vi.fn(async () => {}),
    dispose: vi.fn(),
    leave: vi.fn(),
    command: vi.fn(async () => {}),
  } as unknown as Meeting;
  render(
    <QueryClientProvider client={new QueryClient()}>
      <MeetingView meeting={meeting} theme="dark" onHome={vi.fn()} onAgain={onAgain} />
    </QueryClientProvider>,
  );
  return { meeting, media };
}

const guests = {
  peers: Object.fromEntries(names.map((name, at) => [`view-${at}`, { name, linked: false }])),
  view: {
    ask: names.map((_, at) => `view-${at}`),
    tiles: tilesOf(Object.fromEntries(names.map((_, at) => [`view-${at}`, 'waiting']))),
  },
};

it('открытая встреча: сцена и ни одной плашки о ключах', () => {
  open(null);
  expect(screen.getByText('сцена')).toBeInTheDocument();
  expect(document.querySelector('.key-notices')).toBeNull();
});

it('часть чата приходит заранее — и только встрече, у которой он есть', () => {
  open(null);
  open(state());
  expect(loadSealedChat).not.toHaveBeenCalled();
  open(state(), undefined, { mode: 2 });
  expect(loadSealedChat).toHaveBeenCalledOnce();
});

it('меня не впустили — вместо сцены экран ожидания, впустили — сцена', () => {
  const { meeting } = open(state({ hasLink: false, view: { overall: 'waiting', tiles: guests.view.tiles } }));
  expect(screen.getByRole('heading', { name: 'Ждём, пока вас впустят' })).toBeInTheDocument();
  expect(screen.queryByText('сцена')).toBeNull();
  act(() => meeting.encryption.set(state({ hasLink: false, view: { tiles: tilesOf({ 'view-0': 'ok' }) } })));
  expect(screen.getByText('сцена')).toBeInTheDocument();
});

it('вопросы у двери — на сцене; «Ещё просятся» открывает участников', () => {
  open(state(guests));
  expect(screen.getAllByRole('group', { name: /^Гость назвался/ })).toHaveLength(2);
  fireEvent.click(screen.getByRole('button', { name: 'Ещё просятся: 1' }));
  expect(screen.getByText('панель: people')).toBeInTheDocument();
});

it('связь восстанавливается — видна только плашка о связи', () => {
  const { media } = open(state({ view: { overall: 'no-key', tiles: tilesOf({ 'view-0': 'no-key' }) } }));
  expect(screen.getByText('Нет ключа шифрования')).toBeInTheDocument();
  act(() => media.set({ ...media.get(), status: 'recovering', remaining: 5 }));
  expect(screen.queryByText('Нет ключа шифрования')).toBeNull();
  expect(screen.getByText('Возвращаемся в разговор')).toBeInTheDocument();
});

const banners = () =>
  [...document.querySelectorAll('.control-banner, .recovery-banner')].map((one) => one.textContent);
it('нет связи с сервером: пока слышно всех — слова прежние, а не слышно из-за ключей — одна честная плашка', () => {
  const { meeting } = open(state({ view: { tiles: tilesOf({ 'view-0': 'ok' }) } }));
  act(() => meeting.control.state.set('recovering'));
  expect(banners()).toEqual(['Восстанавливаем чат и управление. Аудио и видео продолжают работать.']);
  act(() => meeting.encryption.set(state({ view: { tiles: tilesOf({ 'view-0': 'no-key' }) } })));
  expect(banners()).toEqual([
    'Нет связи с сервером. Ключи шифрования обновятся, когда она вернётся, — до этого кого-то может быть не слышно.',
  ]);
  expect(screen.queryByRole('button', { name: 'Переподключиться' })).toBeNull();
  act(() => meeting.control.state.set('connected'));
  expect(banners()).toEqual([]);
});

const deaf = { overall: 'no-key', tiles: tilesOf({ 'view-0': 'no-key', 'view-1': 'no-key' }) } as const;
it.each<[string, ReturnType<typeof state> | null, string?]>([
  ['меня ещё не впустили', state({ hasLink: false, view: { ...guests.view, overall: 'waiting' } })],
  ['вошедший без ключа', state({ view: { tiles: tilesOf({ 'view-0': 'ok', 'view-1': 'waiting' }) } })],
  ['отправители сами переподключаются', state({ view: deaf }), 'RECOVERING'],
  ['ключи возвращаются', state({ phase: 'rejoining', view: null })],
  ['модуль ключей не начал', null],
])('нет связи с сервером, %s — звука не обещает никто', (_, encryption, status) => {
  const { meeting } = open(encryption, undefined, { mode: 1, status });
  act(() => meeting.control.state.set('recovering'));
  expect(banners()).toEqual([expect.stringMatching(/^Нет связи с сервером\./)]);
});

it('открытая встреча без связи с сервером — слова прежние', () => {
  const { meeting } = open(null);
  act(() => meeting.control.state.set('recovering'));
  expect(banners()).toEqual(['Восстанавливаем чат и управление. Аудио и видео продолжают работать.']);
});

it('встреча кончилась — о ключах больше ни слова', () => {
  const { meeting } = open(state({ view: { overall: 'no-key', tiles: tilesOf({ 'view-0': 'no-key' }) } }));
  act(() => meeting.ended.set('Встреча завершена'));
  expect(document.querySelector('.key-notices')).toBeNull();
  expect(screen.queryByText('сцена')).toBeNull();
});

it('шифрование не началось — «Войти заново» первой и ни слова благодарности; у другого конца её нет', () => {
  const onAgain = vi.fn();
  const { meeting } = open(state({ phase: 'starting', view: null }), onAgain);
  act(() => meeting.ended.set('Не удалось начать шифрование'));
  const buttons = () => screen.getAllByRole('button').map((button) => button.textContent);
  expect(buttons()).toEqual(['На главную']);
  expect(screen.getByText(/Спасибо за разговор/)).toBeInTheDocument();
  act(() => meeting.unstarted.set('again'));
  expect(buttons()).toEqual(['Войти заново', 'На главную']);
  expect(screen.queryByText(/Спасибо за разговор/)).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Войти заново' }));
  expect(onAgain).toHaveBeenCalledOnce();
});

it('браузер так не умеет — разговора не было: ни благодарности, ни «Войти заново»', () => {
  const { meeting } = open(state({ phase: 'starting', view: null }), vi.fn());
  act(() => {
    meeting.unstarted.set('final');
    meeting.ended.set('Эта встреча зашифрована');
  });
  expect(screen.getByRole('heading', { name: 'Эта встреча зашифрована' })).toBeInTheDocument();
  expect(document.querySelector('.ended-stage p')).toBeNull();
  expect(screen.getAllByRole('button').map((button) => button.textContent)).toEqual(['На главную']);
});

it('вышел из идущей встречи — читать переписку и файлы не зовут: в зашифрованной их нет', () => {
  const { meeting } = open(state({}));
  act(() => meeting.ended.set('Вы вышли из встречи'));
  expect(document.querySelector('.ended-stage p')!.textContent).toBe('Спасибо за разговор.');
});

it('открытая встреча — зовут, как и прежде', () => {
  const { meeting } = open(null);
  act(() => meeting.ended.set('Вы вышли из встречи'));
  expect(document.querySelector('.ended-stage p')!.textContent).toBe(
    'Спасибо за разговор.Чтобы читать переписку и файлы, вернитесь во встречу.',
  );
});
