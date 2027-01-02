import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { Track } from 'livekit-client';
import { readdirSync, readFileSync } from 'node:fs';
import { join, sep } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Meeting } from '../core/meeting';
import type { EncryptionState } from '../core/meeting-encryption';
import { noteName } from '../core/meeting-mode';
import { Store } from '../core/store';
import { encryptionState } from './encryption/testing';

vi.mock('../core/session', async (original) => ({
  ...(await original<typeof import('../core/session')>()),
  serverInfo: async () => ({ maxParticipants: 10, fileMaxBytes: 1024 }),
}));

import { CallDock } from './CallDock';
import ChessTable from './ChessTable';
import { GamesGroup } from './GamesGroup';
import { Sidebar } from './Sidebar';
import { Stage } from './Stage';
import { StageNotch } from './StageNotch';
import { StageOverlay } from './StageOverlay';

/*
  Кем кого зовут экраны зашифрованной встречи (Р-199). Сервер здесь называет всех именами на «S-», а карточки — своими:
  «S-» на экране — значит, слово сервера выдано за имя. Можно ему быть только там, где стоит пометка.
*/
const CARDS = { ann: { name: 'Аня', linked: true } };
const person = (id: string, extra: object = {}) => ({
  ...{ id, name: `S-${id}`, avatar: '', status: 'CONNECTED', owner: false, generation: 1, service: null },
  ...{ recoveryDeadline: null, screen: false, screenId: null, screenStarted: false },
  ...extra,
});
const sharing = { screen: true, screenId: 'scr', screenStarted: true };
const camera = (id: string, name: string) => ({
  ...{ id: `TR_${id}`, participantId: id, name, source: Track.Source.Camera, local: false, muted: false },
  track: { kind: Track.Kind.Video, attach: vi.fn(), detach: vi.fn(), on: vi.fn(), off: vi.fn() },
});
/** Всё, что экранам нужно от встречи; чего нет — пусто. */
function fake({
  e2ee = 1,
  people = [person('me', { name: 'Я', owner: true }), person('ann'), person('new')],
  room = {},
  state = encryptionState({ peers: CARDS }),
}: { e2ee?: number; people?: unknown[]; room?: object; state?: EncryptionState | null } = {}) {
  const store = <T,>(value: T) => new Store(value);
  return {
    admission: { roomId: 'room', participantId: 'me', credential: 'pass', snapshot: e2ee ? { e2ee } : {} },
    encryption: store(e2ee ? state : null),
    snapshot: store({
      ...{ id: 'room', title: 'Планёрка', participants: people, messages: [], integrationsAllowed: true },
      ...{
        watch: null,
        poker: null,
        durak: null,
        chess: null,
        gartic: null,
        you: { can: ['participant.remove'] },
      },
      ...room,
    }),
    ...{ viewing: store(null), stageAway: store(null), pinnedCamera: store('ann'), cinema: store(null) },
    ...{ cinemaAt: store(null), unread: store(0), fileRevision: store(0), ended: store(null) },
    ...{ messagesKept: store(false), over: store(false), draft: store('') },
    media: {
      ...{ tracks: store([camera('ann', 'Аня'), camera('new', 'Участник')]), speaking: store([]) },
      ...{ screenPreviews: store({}), videoPaused: store({}), volumes: store({}) },
      ...{ state: store({ status: 'connected' }), deafened: store(false), outbound: store(null) },
      ...{ micHeading: store(undefined), cameraHeading: store(undefined) },
      preferences: store({ layout: 'grid', screen: {}, devices: {} }),
      levels: { watch: () => () => {}, tier: () => 0 },
      pip: { state: store({ available: false, active: false }) },
    },
    uploader: { state: store({ name: '', progress: 0, status: 'idle' }) },
    api: { files: vi.fn(async () => []) },
    control: { state: store('connected') },
    music: { state: store(undefined), misses: store(0), alive: store(true), want: () => () => {} },
    serverNow: () => 1000,
    command: vi.fn(async () => {}),
    refresh: vi.fn(),
  } as unknown as Meeting;
}
const draw = (node: React.ReactNode) =>
  render(<QueryClientProvider client={new QueryClient()}>{node}</QueryClientProvider>);
/** Слова сервера на странице — в тексте, подписях и подсказках, — кроме помеченных. */
function server(): string[] {
  const page = document.body.cloneNode(true) as HTMLElement;
  for (const marked of page.querySelectorAll('[data-from="server"]')) marked.remove();
  return page.innerHTML.match(/S-[^"<,]*/g) ?? [];
}
const spoken = () =>
  [...document.querySelectorAll('[aria-label]')].map((one) => one.getAttribute('aria-label'));

beforeEach(() => vi.useFakeTimers({ shouldAdvanceTime: true }));
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

const dock = (meeting: Meeting) => (
  <CallDock
    {...{ meeting, compact: false, ended: false, panel: null, people: 3, fullscreen: false }}
    {...{ togglePanel: vi.fn(), toggleFullscreen: vi.fn(), onLeave: vi.fn() }}
    {...{ onSettings: vi.fn(), onDiagnostics: vi.fn() }}
  />
);
const list = (meeting: Meeting) => (
  <Sidebar {...{ meeting, setPanel: vi.fn(), onClose: vi.fn(), onInvite: vi.fn() }} panel="people" />
);
const chess = {
  ...{ id: 'g', hostId: 'ann', preset: '10-5', phase: 'playing', turn: 'white', ply: 0, revision: 1 },
  ...{ fen: 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1', moves: [], legalMoves: [], pgn: '' },
  initialFen: 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1',
  ...{ whiteMs: 600_000, blackMs: 600_000, anchorAt: 0, deadline: 600_000, incrementMs: 0, check: false },
  ...{ result: null, winner: null, drawOffer: null, claimableDraws: [], claimableMoves: [] },
  ...{ rematchRequests: [], startedAt: 0, finishedAt: 0, closesAt: 0 },
  white: { memberId: 'ann', name: 'S-ann', away: false },
  black: { memberId: 'gone', name: 'S-gone', away: false },
};
const durakGame = {
  ...{
    id: 'g:1',
    mode: 'podkidnoy',
    modeName: 'Подкидной',
    deckSize: 36,
    startedAt: 1,
    finishedAt: 2,
    number: 1,
  },
  ...{ bouts: 5, foolName: 'S-ann', places: ['S-new'], highlights: [] },
  players: ['S-ann', 'S-new', 'S-gone'].map((name) => ({ name, fools: 1, games: 2 })),
};
const pokerGame = {
  ...{
    id: 'p:1',
    mode: 'friendly',
    modeName: 'Дружеский',
    startedAt: 1,
    finishedAt: 2,
    hands: 9,
    highlights: [],
  },
  players: [{ name: 'S-ann', place: 1, net: 5 }],
};

describe('слова сервера без пометки на экран не выходят', () => {
  it('сцена: подписи камер, буквы вместо картинок, закрепление, меню, показ', () => {
    const people = [person('me', { name: 'Я' }), person('ann', sharing), person('new')];
    draw(<Stage meeting={fake({ people })} />);
    expect(server()).toEqual([]);
    for (const label of ['Открепить: Аня', 'Действия: Аня', 'Действия: Участник', 'Камера: Аня'])
      expect(spoken()).toContain(label);
    expect(screen.getByText('Экран: Аня')).toBeInTheDocument();
    // Имя под плиткой — с пометкой, как прежде.
    act(() => void vi.advanceTimersByTime(1500));
    expect(screen.getByText('S-new')).toHaveAttribute('data-from', 'server');
  });

  it('карточка пришла — «Участник» становится именем сам', () => {
    const meeting = fake();
    draw(<Stage meeting={meeting} />);
    expect(spoken()).toContain('Действия: Участник');
    act(() =>
      meeting.encryption.set(encryptionState({ peers: { ...CARDS, new: { name: 'Новый', linked: false } } })),
    );
    expect(spoken()).toContain('Действия: Новый');
    expect(spoken()).not.toContain('Действия: Участник');
  });

  it('связка ещё не ответила — не называет сервер и тогда', () => {
    draw(<Stage meeting={fake({ state: null })} />);
    act(() => void vi.advanceTimersByTime(5000));
    expect(server()).toEqual([]);
  });

  it('список: кнопки «Разрешить» и «Исключить», меню, буквы', () => {
    draw(list(fake()));
    expect(server()).toEqual([]);
    expect(spoken()).toEqual(expect.arrayContaining(['Исключить: Аня', 'Исключить: Участник']));
    // Ищут тех, кого видят: и по карточке, и по помеченному.
    act(() => void vi.advanceTimersByTime(1500));
    for (const [text, found] of [
      ['аня', 'Аня'],
      ['s-new', 'S-new'],
    ] as const) {
      fireEvent.change(screen.getByRole('searchbox'), { target: { value: text } });
      expect(screen.getByText(found)).toBeInTheDocument();
      expect(document.querySelectorAll('.participant-row')).toHaveLength(1);
    }
  });

  it('пульт: кто показывает экран', () => {
    const people = [person('me', { name: 'Я' }), person('ann', sharing), person('new', sharing)];
    draw(dock(fake({ people })));
    expect(server()).toEqual([]);
    expect(document.body).toHaveTextContent('Сейчас экран показывает Аня, Участник.');
  });

  it('чип показа над интеграцией', () => {
    const people = [person('me', { name: 'Я' }), person('ann', sharing)];
    const durak = { seats: [{ index: 0, memberId: 'me', name: 'Я' }], phase: 'lobby', score: [] };
    draw(<StageOverlay meeting={fake({ people, room: { durak } })} onOpenServices={vi.fn()} />);
    expect(document.body).toHaveTextContent('Аня показывает экран');
    expect(server()).toEqual([]);
  });

  it('пульт: строка, которую сервер назвал служебной, экрана не показывает и показ не запрещает', () => {
    const service = person('svc', { ...sharing, name: 'S-Мама', service: 'music' });
    draw(dock(fake({ people: [person('me', { name: 'Я' }), service] })));
    expect(document.body).not.toHaveTextContent('Сейчас экран показывает');
    expect(server()).toEqual([]);
  });

  it('чёлка над участниками: кто рисует', () => {
    const drawing = (drawerId: string) => {
      const players = ['ann', 'new'].map((id) => ({ memberId: id, name: `S-${id}` }));
      const gartic = { ...{ mode: 'classic', phase: 'drawing', you: null, drawerId, players } };
      const meeting = fake({ room: { gartic } });
      meeting.stageAway.set('gartic' as never);
      draw(<StageNotch meeting={meeting} />);
      const said = document.querySelector('.stage-notch')!;
      expect(server()).toEqual([]);
      cleanup();
      return [said.textContent, said.getAttribute('aria-label')];
    };
    for (const words of drawing('ann')) expect(words).toContain('Рисует Аня');
    for (const words of drawing('new')) expect(words).toContain('Рисует Участник');
  });

  it('запись партии, которую человек сохраняет: игроки — как на доске; у открытой встречи — знак в знак', async () => {
    const pgn = (white: string, black: string) => `[White "${white}"]\n[Black "${black}"]\n\n1. e4 1-0\n`;
    const files: Blob[] = [];
    vi.spyOn(URL, 'createObjectURL').mockImplementation((file) => (files.push(file as Blob), 'blob:x'));
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
    const over = { ...chess, phase: 'over', winner: 'white', result: 'checkmate', finishedAt: 5 };
    const move = { ply: 1, uci: 'e2e4', san: 'e4', fen: chess.fen, by: 'white', at: 1 };
    const saved = { ...over, moves: [move], pgn: pgn('S-ann', 'S-gone') };
    for (const e2ee of [1, 0]) {
      draw(<ChessTable meeting={fake({ e2ee, room: { chess: saved } })} />);
      fireEvent.click(screen.getByRole('button', { name: /PGN/ }));
      cleanup();
    }
    expect(await Promise.all(files.map((file) => file.text()))).toEqual([
      pgn('Аня', 'Участник'),
      pgn('S-ann', 'S-gone'),
    ]);
    vi.restoreAllMocks();
  });

  it('себя человек видит под именем, которое набрал', () => {
    noteName('typed', 'Гоша');
    const meeting = fake({ people: [person('me'), person('ann')] });
    Object.assign(meeting.admission, { roomId: 'typed' });
    draw(list(meeting));
    expect(server()).toEqual([]);
    expect(screen.getByText('Гоша')).toBeInTheDocument();
  });

  it('стол игры: и соперник, которого во встрече уже нет', () => {
    draw(<ChessTable meeting={fake({ room: { chess } })} />);
    expect(server()).toEqual([]);
    expect(screen.getAllByText('Аня').length).toBeGreaterThan(0);
    expect(screen.getAllByText('Участник').length).toBeGreaterThan(0);
  });

  it('итоги прошлых игр: участник — именем карточки, остальные — «Участник», и каждый своей строкой', async () => {
    const meeting = fake();
    Object.assign(meeting.api, { games: async () => [pokerGame], durakGames: async () => [durakGame] });
    draw(<GamesGroup meeting={meeting} onBack={() => {}} />);
    await act(async () => void fireEvent.click(screen.getByRole('button', { name: 'История игр' })));
    const game = await screen.findByRole('button', { name: /Партия 1/ });
    expect(game).toHaveTextContent('дурак — Аня');
    expect(document.querySelectorAll('.games-score li')).toHaveLength(3);
    await act(async () => void fireEvent.click(game));
    expect(server()).toEqual([]);
  });

  it('открытая встреча — как всегда: имена называет сервер', () => {
    const people = [person('me', { name: 'Я' }), person('ann', sharing)];
    draw(<Stage meeting={fake({ e2ee: 0, people })} />);
    draw(dock(fake({ e2ee: 0, people })));
    expect(spoken()).toContain('Действия: S-ann');
    expect(screen.getByText('Экран: S-ann')).toBeInTheDocument();
    expect(document.body).toHaveTextContent('Сейчас экран показывает S-ann.');
  });
});

/**
 * Экран, который берёт снимок прямо у встречи, получает слова сервера — и имена тоже: нарисует он их сам или отдаст
 * снимок другому файлу, зашифрованная встреча выдаст их за имена молча. Поэтому такие экраны названы здесь все — с тем,
 * почему им можно. Новому, которому нужны люди или игры, — `useNames`.
 */
const RAW = {
  'название, режимы, права, узел, доска, кинозал: людей в этом нет': [
    'ui/BackgroundNote.tsx',
    'ui/Diagnostics.tsx',
    'ui/Invite.tsx',
    'ui/InviteFriends.tsx',
    'ui/MeetingSettings.tsx',
    'ui/NodeNotices.tsx',
    'ui/cinema/CinemaGroup.tsx',
    'ui/cinema/catalog/useTogether.ts',
    'ui/cinema/scenes/IviScene.tsx',
    'ui/cinema/scenes/LinkScene.tsx',
    'ui/cinema/scenes/RutubeScene.tsx',
    'ui/cinema/scenes/SwitcherScene.tsx',
    'ui/cinema/scenes/VkScene.tsx',
    'ui/cinema/useYieldToCinema.ts',
    'ui/useCallInBackground.ts',
    'ui/useMeetingFiles.ts',
  ],
  'людей узнают по номеру и считают, об играх — идут ли; имён не читают и те, кому снимок отдан дальше': [
    'ui/MeetingHeader.tsx',
    'ui/MeetingView.tsx',
    'ui/Services.tsx',
    'ui/encryption/SealedChat.tsx',
    'ui/music/MusicMini.tsx',
    'ui/settings/ServerSection.tsx',
    'ui/useStageView.ts',
  ],
  'слово сервера — с пометкой или рядом с карточкой: само шифрование': [
    'ui/encryption/EncryptionMark.tsx',
    'ui/encryption/KeyNotices.tsx',
    'ui/encryption/use-encryption.ts',
    'ui/encryption/use-names.ts',
  ],
  'другой вкладке встречу отдают целиком, как пришла': ['ui/useMeetingBeacon.ts'],
  'имена рисуют, но берут не отсюда': [
    // Человека ему дают сцена и список — уже названным; снимок нужен правам.
    'ui/ParticipantMenu.tsx',
    // Имена берёт у `useNames`; прямо из снимка — только открыта ли доска.
    'ui/Sidebar.tsx',
    // Доски в зашифрованной встрече нет.
    'ui/board/BoardStage.tsx',
    // Окна оболочки — не React: имена у них от `namesOf`, того же источника.
    'ui/useDesktopOverlay.ts',
  ],
};
it('кто берёт снимок мимо `useNames`, назван здесь, и имён из него не рисует', () => {
  const root = join(import.meta.dirname, '..');
  const drawn =
    /\b(?:person|participant|people|p|seat|player|owner|sharer|member|peer|album|entry)\??\.(?:name|ownerName|authorName)\b|<Avatar\b/;
  const raw = readdirSync(root, { recursive: true, encoding: 'utf8' })
    .map((file) => file.split(sep).join('/'))
    .filter((file) => file.startsWith('ui/') && /\.tsx?$/.test(file) && !/\.test\.tsx?$/.test(file))
    .map((file) => ({ file, text: readFileSync(join(root, file), 'utf8') }))
    .filter(({ text }) => /\bmeeting\??\.snapshot\b/.test(text));
  expect(raw.map(({ file }) => file).toSorted()).toEqual(Object.values(RAW).flat().toSorted());
  expect(
    raw
      .filter(({ text }) => drawn.test(text))
      .map(({ file }) => file)
      .toSorted(),
  ).toEqual(RAW['имена рисуют, но берут не отсюда']);
});
