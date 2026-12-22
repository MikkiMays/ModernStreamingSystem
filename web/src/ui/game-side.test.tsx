import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ChessTable as ChessState, GarticTable as GarticState, Snapshot } from '../api/types';
import type { Meeting } from '../core/meeting';
import { readPreferences } from '../core/preferences';
import { Store } from '../core/store';
import ChessTable from './ChessTable';
import GarticTable from './GarticTable';
import { GameSideButton, SIDE_COLUMN, useGameSide } from './game-side';

/*
  Правая колонка у игр (владелец, 22.12.2026: «сделать возможным в играх скрывать правую панель»): одна кнопка на
  все столы, выбор — по игре и на устройстве, а то, без чего не сыграть, остаётся и при скрытой колонке.
*/
vi.mock('./GamePeople', () => ({
  GamePeople: () => <div />,
  GamePerson: ({ memberId }: { memberId: string }) => <span>{memberId}</span>,
}));

const HIDE = 'Скрыть панель справа';
const SHOW = 'Показать панель справа';

function meeting(snapshot: unknown, participantId = 'self') {
  return {
    admission: { participantId },
    snapshot: new Store(snapshot as Snapshot),
    control: { state: new Store('connected') },
    command: vi.fn().mockResolvedValue({}),
    serverNow: () => 10_000,
  } as unknown as Meeting;
}
const fen = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1';
const chess = {
  id: 'chess-one',
  hostId: 'self',
  preset: '10-5',
  phase: 'playing',
  fen,
  initialFen: fen,
  turn: 'white',
  white: { memberId: 'self', name: 'Аня', away: false },
  black: { memberId: 'other', name: 'Борис', away: false },
  whiteMs: 600_000,
  blackMs: 600_000,
  anchorAt: 10_000,
  deadline: 610_000,
  incrementMs: 5000,
  ply: 0,
  moves: [],
  legalMoves: ['e2e4'],
  check: false,
  result: null,
  winner: null,
  drawOffer: 'black',
  claimableDraws: [],
  claimableMoves: [],
  rematchRequests: [],
  revision: 1,
  startedAt: 10_000,
  finishedAt: 0,
  pgn: '',
  closesAt: 0,
} as ChessState;
const player = (memberId: string, name: string) => ({
  memberId,
  name,
  score: 0,
  away: false,
  active: true,
  guessed: false,
  submitted: false,
});
const gartic = {
  gameId: 'game-1',
  hostId: 'other',
  mode: 'classic',
  phase: 'drawing',
  revision: 1,
  turnToken: 12,
  round: 1,
  rounds: 3,
  turnSeconds: 60,
  step: 0,
  totalSteps: 3,
  drawerId: 'other',
  deadline: 60_000,
  phaseStartedAt: 0,
  players: [player('self', 'Аня'), player('other', 'Борис')],
  you: {
    memberId: 'self',
    playing: true,
    canDraw: false,
    canGuess: true,
    canSubmit: false,
    submitted: false,
    prompt: null,
    choices: [],
    previous: null,
  },
  canvas: [],
  guesses: [],
  answer: null,
  hint: '_____',
  albums: [],
  revealAlbum: 0,
  revealEntry: 0,
  revealed: null,
  closesAt: 0,
} as unknown as GarticState;

beforeEach(() => localStorage.clear());
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('правая колонка у игр', () => {
  it('шахматы: колонка скрывается одной кнопкой, а чей ход, ничья и «Сдаться» остаются', () => {
    render(<ChessTable meeting={meeting({ chess, participants: [{ id: 'self', name: 'Аня' }] })} />);
    const table = document.querySelector('.chess')!;
    const button = screen.getByRole('button', { name: HIDE });
    expect(button).toHaveAttribute('aria-expanded', 'true');
    expect(document.getElementById(button.getAttribute('aria-controls')!)).toHaveClass('chess-sidebar');
    expect(table).not.toHaveAttribute('data-side');

    button.focus();
    fireEvent.click(button);

    expect(table).toHaveAttribute('data-side', 'hidden');
    // Та же кнопка: фокус с клавиатуры остаётся на ней.
    expect(screen.getByRole('button', { name: SHOW })).toBe(button);
    expect(button).toHaveAttribute('aria-expanded', 'false');
    expect(button).toHaveFocus();
    expect(document.querySelector('#chess-status')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Сдаться' })).toBeInTheDocument();
    expect(document.querySelector('.chess-draw-offer')).toBeInTheDocument();
  });

  it('выбор помнится на устройстве и только у своей игры', () => {
    const first = render(<ChessTable meeting={meeting({ chess, participants: [] })} />);
    fireEvent.click(screen.getByRole('button', { name: HIDE }));
    expect(readPreferences().gameSidePanel).toEqual({ poker: true, durak: true, chess: false, gartic: true });
    first.unmount();

    render(<ChessTable meeting={meeting({ chess, participants: [] })} />);
    expect(document.querySelector('.chess')).toHaveAttribute('data-side', 'hidden');
    fireEvent.click(screen.getByRole('button', { name: SHOW }));
    expect(document.querySelector('.chess')).not.toHaveAttribute('data-side');
    expect(readPreferences().gameSidePanel.chess).toBe(true);
  });

  it('Gartic: колонка скрыта — поле догадки на месте; вне раунда кнопки нет', () => {
    const room = meeting({ gartic, participants: [] });
    render(<GarticTable meeting={room} />);
    fireEvent.click(screen.getByRole('button', { name: HIDE }));
    expect(document.querySelector('.gartic')).toHaveAttribute('data-side', 'hidden');
    expect(screen.getByRole('textbox')).toBeInTheDocument();
    act(() => room.snapshot.set({ gartic: { ...gartic, phase: 'lobby' }, participants: [] } as never));
    expect(screen.queryByRole('button', { name: SHOW })).toBeNull();
    expect(document.querySelector('.gartic')).not.toHaveAttribute('data-side');
  });

  it('движение: стол переезжает из прежнего места, а при «меньше движения» встаёт сразу', () => {
    let calm = false;
    vi.stubGlobal('matchMedia', (query: string) => ({
      matches: query.includes('reduced-motion') ? calm : query === SIDE_COLUMN,
      media: query,
      addEventListener() {},
      removeEventListener() {},
    }));
    const animate = vi.fn();
    function Table() {
      const side = useGameSide('poker', { stay: ['.felt'], enter: ['.column'] });
      return (
        <div data-stage-layer="poker" data-hidden={!side.shown || undefined}>
          <GameSideButton side={side} />
          <div
            className="felt"
            ref={(node) => {
              if (!node) return;
              node.animate = animate;
              // Колонка скрыта — стол шире и правее.
              node.getBoundingClientRect = () =>
                (node.closest('[data-hidden]')
                  ? { left: 100, top: 0, width: 800, height: 400 }
                  : { left: 0, top: 0, width: 400, height: 200 }) as DOMRect;
            }}
          />
        </div>
      );
    }
    render(<Table />);
    fireEvent.click(screen.getByRole('button', { name: HIDE }));
    expect(animate).toHaveBeenCalledTimes(1);
    expect(animate.mock.calls[0]![0]).toEqual({
      translate: ['-300px -100px', '0px 0px'],
      scale: ['0.5', '1'],
    });

    calm = true;
    fireEvent.click(screen.getByRole('button', { name: SHOW }));
    expect(animate).toHaveBeenCalledTimes(1);
  });
});
