import '../chess.css';
import { useEffect, useMemo, useRef, useState, type PointerEvent } from 'react';
import {
  ArrowLeftRight,
  ChevronLeft,
  ChevronRight,
  ChevronsLeft,
  ChevronsRight,
  Download,
  Flag,
  Handshake,
  Play,
  RotateCcw,
  X,
} from 'lucide-react';
import { useTranslation } from 'react-i18next';
import type { ChessTable as ChessState } from '../api/types';
import type { Meeting } from '../core/meeting';
import {
  boardSquares,
  capturedPieces,
  clockLabel,
  clockRemaining,
  FILES,
  materialEdge,
  pieceColor,
  pieceImage,
  pieceLabel,
  positionAfter,
  positionFromFen,
  presetLabel,
  resultLabel,
  sanParts,
  squareAtPoint,
  type ChessColor,
  type ChessPiece,
  type ChessPieceKind,
} from '../core/chess';
import { allowed } from '../core/permissions';
import { ChessMotionLayer, useChessMotion, type BoardPoint } from './chess-motion';
import { GamePeople } from './GamePeople';
import { useChessSounds } from './useGameSounds';
import { GameSideButton, useGameSide } from './game-side';
import { IntegrationBarSlot, StageExitButton } from './IntegrationBar';
import { IconButton, Modal, useStore } from './primitives';
import { useNames } from './encryption/use-names';
import { failureText } from '../core/failure';

interface Drag {
  from: string;
  piece: ChessPiece;
  /** Палец закрывает клетку — фигура под ним крупнее и выше. */
  touch: boolean;
  /** Клетка под указателем. */
  over: string | null;
}
/** Рука с фигурой: меняется на каждый сдвиг указателя и потому живёт мимо React. */
interface Hand {
  from: string;
  pointerId: number;
  originX: number;
  originY: number;
  /** Где нарисована фигура, в клетках доски. */
  point: BoardPoint;
  bounds: DOMRect;
  touch: boolean;
}
const PROMOTIONS = ['q', 'r', 'b', 'n'] as const;

export default function ChessTable({ meeting }: { meeting: Meeting }) {
  const { room: snapshot } = useNames(meeting);
  const table = snapshot.chess;
  return table ? <ChessGame key={table.id} meeting={meeting} table={table} /> : null;
}

function ChessGame({ meeting, table }: { meeting: Meeting; table: ChessState }) {
  const { t } = useTranslation();
  const side = useGameSide('chess', { stay: ['.chess-playing-area'], enter: ['.chess-sidebar'] });
  const { room: snapshot } = useNames(meeting);
  const connection = useStore(meeting.control.state);
  const me = meeting.admission.participantId;
  const color: ChessColor | null =
    table.white?.memberId === me ? 'white' : table.black?.memberId === me ? 'black' : null;
  const host = allowed({ ...snapshot, chess: table }, me, 'chess.manage');
  const [flippedOverride, setFlipped] = useState<boolean | null>(null);
  const flipped = flippedOverride ?? color === 'black';
  const [selected, setSelected] = useState<string | null>(null);
  const [focused, setFocused] = useState(color === 'black' ? 'e7' : 'e2');
  const [reviewPly, setReviewPly] = useState<number | null>(null);
  const [promotion, setPromotion] = useState<string[] | null>(null);
  const [claimMove, setClaimMove] = useState<string | null>(null);
  const [confirmation, setConfirmation] = useState<'resign' | 'close' | null>(null);
  const [error, setError] = useState('');
  const [pending, setPending] = useState(false);
  const pendingRef = useRef(false);
  /** Свой ход, ушедший к ядру: доска показывает его сразу, отказ — возвращает фигуру. */
  const [ahead, setAhead] = useState<{ ply: number; uci: string } | null>(null);
  const [drag, setDrag] = useState<Drag | null>(null);
  /** Клетка под нажатым пальцем: ходы видны сразу, не дожидаясь отпускания. */
  const [pressed, setPressed] = useState<string | null>(null);
  const hand = useRef<Hand | null>(null);
  const held = useRef<HTMLDivElement>(null);
  const ignoreClick = useRef(false);
  const board = useRef<HTMLDivElement>(null);
  const notation = useRef<HTMLOListElement>(null);
  const previousPly = useRef(table.ply);
  const minimumPly = table.moves[0] ? table.moves[0].ply - 1 : table.ply;
  const shownPly = reviewPly === null ? table.ply : Math.max(minimumPly, Math.min(reviewPly, table.ply));
  const live = reviewPly === null;
  const shownFen = live
    ? table.fen
    : (table.moves.find((move) => move.ply === shownPly)?.fen ?? table.initialFen);
  /** Ход, которого ядро ещё не подтвердило: отправленный или тот, у которого выбирают фигуру или ничью. */
  const unconfirmed =
    live && table.phase === 'playing'
      ? (promotion?.[0]?.slice(0, 4) ?? claimMove ?? (ahead?.ply === table.ply ? ahead.uci : null))
      : null;
  const position = useMemo(() => {
    const confirmed = positionFromFen(shownFen);
    return unconfirmed ? positionAfter(confirmed, unconfirmed) : confirmed;
  }, [shownFen, unconfirmed]);
  const squares = boardSquares(flipped);
  const shownMove = table.moves.find((move) => move.ply === shownPly);
  const lastUci = unconfirmed ?? shownMove?.uci;
  const lastSquares = lastUci ? [lastUci.slice(0, 2), lastUci.slice(2, 4)] : [];
  const canMove =
    live &&
    table.phase === 'playing' &&
    color === table.turn &&
    !unconfirmed &&
    !pending &&
    connection === 'connected';
  const picked = unconfirmed ? null : (drag?.from ?? pressed ?? selected);
  const targets = new Set(
    picked ? table.legalMoves.filter((move) => move.startsWith(picked)).map((move) => move.slice(2, 4)) : [],
  );
  const captured = capturedPieces(
    table.initialFen,
    table.moves.filter((move) => move.ply <= shownPly),
  );
  const edge = materialEdge(position);
  const { motion, landsAt, release, giveBack } = useChessMotion({ meeting, table, position, live, flipped });
  const movingTo = new Set(motion.travels.map((travel) => travel.to));
  const returning = new Set(motion.back.map(({ square }) => square));
  // Ход, взятие, шах и мат звучат у всех от записи партии, когда фигура легла; часы тикают у того, чей ход.
  useChessSounds(
    meeting,
    table,
    color !== null && table.phase === 'playing' && table.turn === color,
    landsAt,
  );
  const spectators = snapshot.participants
    .filter(
      (person) =>
        !person.service &&
        ['JOINING', 'CONNECTED', 'RECOVERING'].includes(person.status) &&
        person.id !== table.white?.memberId &&
        person.id !== table.black?.memberId,
    )
    .map((person) => person.id);

  useEffect(() => {
    if (previousPly.current !== table.ply || table.phase !== 'playing' || connection !== 'connected') {
      setSelected(null);
      setPromotion(null);
      setClaimMove(null);
      setAhead(null);
      setDrag(null);
      setPressed(null);
      hand.current = null;
    }
    previousPly.current = table.ply;
  }, [table.ply, table.phase, connection]);
  /*
    Свежий ход — в конце списка ходов, и прокручивается только сам список. `scrollIntoView` двигал и всю
    доску (`.chess` прокручивается на телефоне): после первого же хода строка соперника над доской уезжала
    за шапку стола (20.12.2026).
  */
  useEffect(() => {
    const list = notation.current;
    if (!list) return;
    if (live) {
      list.scrollTop = list.scrollHeight;
      return;
    }
    // Перемотка: показанный ход остаётся на виду, и двигается опять только список.
    const row = list.querySelector<HTMLElement>('[aria-current]')?.closest('li');
    if (!row) list.scrollTop = 0;
    else if (row.offsetTop < list.scrollTop) list.scrollTop = row.offsetTop;
    else if (row.offsetTop + row.offsetHeight > list.scrollTop + list.clientHeight)
      list.scrollTop = row.offsetTop + row.offsetHeight - list.clientHeight;
  }, [table.ply, live, shownPly]);

  async function send(
    type: Parameters<Meeting['command']>[0],
    text?: string,
    extra?: Parameters<Meeting['command']>[3],
  ): Promise<boolean> {
    if (pendingRef.current) return false;
    pendingRef.current = true;
    setPending(true);
    setError('');
    try {
      await meeting.command(type, text, undefined, { contentId: table.id, positionMs: table.ply, ...extra });
      return true;
    } catch (cause) {
      setError(
        failureText(
          cause,
          'games',
          t(($) => $.chess.sendFailed),
        ),
      );
      return false;
    } finally {
      pendingRef.current = false;
      setPending(false);
    }
  }

  /** Доска показывает ход сразу; ядро отказало — фигура едет назад. */
  async function commit(uci: string) {
    const sent = { ply: table.ply, uci };
    setAhead(sent);
    if (!(await send('chess.move', uci))) setAhead((current) => (current === sent ? null : current));
  }

  function playMove(uci: string) {
    setPromotion(null);
    setSelected(null);
    if (table.claimableMoves.includes(uci)) setClaimMove(uci);
    else void commit(uci);
  }

  /** Поставить фигуру; `false` — такого хода нет. */
  function place(from: string, to: string): boolean {
    if (!canMove) return false;
    const choices = table.legalMoves.filter((move) => move.slice(0, 4) === `${from}${to}`);
    if (choices.length === 0) {
      const piece = position[to];
      setSelected(piece && pieceColor(piece) === color ? to : null);
      return false;
    }
    if (choices.some((move) => move.length === 5)) setPromotion(choices);
    else playMove(choices[0]!);
    return true;
  }

  function choose(square: string) {
    setFocused(square);
    if (!canMove || promotion || claimMove) return;
    if (selected === square) setSelected(null);
    else if (selected && targets.has(square)) place(selected, square);
    else {
      const piece = position[square];
      setSelected(piece && pieceColor(piece) === color ? square : null);
    }
  }

  function lift(square: string, event: PointerEvent<HTMLButtonElement>) {
    const piece = position[square];
    if (!canMove || promotion || claimMove || !piece || pieceColor(piece) !== color || event.button !== 0)
      return;
    event.currentTarget.focus();
    event.currentTarget.setPointerCapture?.(event.pointerId);
    const bounds = board.current?.getBoundingClientRect();
    if (!bounds) return;
    const touch = event.pointerType === 'touch';
    hand.current = {
      from: square,
      pointerId: event.pointerId,
      originX: event.clientX,
      originY: event.clientY,
      point: { x: 0, y: 0 },
      bounds,
      touch,
    };
    setPressed(square);
    follow(hand.current, event.clientX, event.clientY);
  }

  /** Фигура под указателем: только `transform` её слоя, без отрисовки React на каждый сдвиг. */
  function follow(current: Hand, clientX: number, clientY: number) {
    const { bounds, touch } = current;
    const cell = bounds.width / 8 || 1;
    // За край доски фигура не уходит: иначе она растянула бы прокрутку стола.
    const x = Math.min(8, Math.max(0, (clientX - bounds.left) / cell));
    const y = Math.min(8, Math.max(0, (clientY - bounds.top) / cell));
    current.point = { x: x - 0.5, y: y - 0.5 - (touch ? 0.6 : 0) };
    carry(held.current);
  }
  function carry(node: HTMLDivElement | null) {
    held.current = node;
    const point = hand.current?.point;
    if (node && point) node.style.transform = `translate3d(${point.x * 100}%, ${point.y * 100}%, 0)`;
  }

  function movePointer(event: PointerEvent<HTMLButtonElement>) {
    const current = hand.current;
    if (!current || current.pointerId !== event.pointerId) return;
    if (!drag && Math.hypot(event.clientX - current.originX, event.clientY - current.originY) <= 5) return;
    follow(current, event.clientX, event.clientY);
    const over = squareAtPoint(event.clientX, event.clientY, current.bounds, flipped);
    const piece = position[current.from];
    if (piece && (!drag || drag.over !== over))
      setDrag({ from: current.from, piece, touch: current.touch, over });
  }

  /** Рука отпустила фигуру: на клетку, а не вышло — плавно домой. */
  function letGo(to: string | null) {
    const current = hand.current;
    hand.current = null;
    setPressed(null);
    setDrag(null);
    if (!current || !drag) return;
    release(current.from, current.point);
    if (!to || !place(current.from, to)) giveBack(current.from, drag.piece, current.point);
  }

  function drop(event: PointerEvent<HTMLButtonElement>) {
    const current = hand.current;
    if (!current || current.pointerId !== event.pointerId) return;
    if (!drag) {
      letGo(null);
      return;
    }
    ignoreClick.current = true;
    letGo(squareAtPoint(event.clientX, event.clientY, current.bounds, flipped));
    // The click following pointerup belongs to the drag, not a second selection.
    setTimeout(() => {
      ignoreClick.current = false;
    }, 0);
  }

  function review(ply: number | null) {
    setReviewPly(ply);
    setSelected(null);
    setPromotion(null);
  }

  function downloadPgn() {
    const url = URL.createObjectURL(new Blob([table.pgn], { type: 'application/x-chess-pgn;charset=utf-8' }));
    const link = document.createElement('a');
    link.href = url;
    link.download = `cord-chess-${table.id}.pgn`;
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  const turnSide: ChessColor = table.turn === 'white' ? 'white' : 'black';
  const winner: ChessColor = table.winner === 'white' ? 'white' : 'black';
  const resultTitle = table.winner ? t(($) => $.chess.status.winner[winner]) : t(($) => $.chess.status.draw);
  const turn =
    table.turn === color ? t(($) => $.chess.status.yourTurn) : t(($) => $.chess.status.turn[turnSide]);
  // В лобби два состояния: соперника ещё ждут — или оба за доской и осталось начать партию
  // (финальный прогон 25.10: «Пригласите соперника» при двух занятых местах).
  const status =
    table.phase === 'lobby'
      ? table.white && table.black
        ? t(($) => $.chess.status.lobbyReady)
        : t(($) => $.chess.status.lobby)
      : table.phase === 'over'
        ? resultTitle
        : `${turn}${table.check ? ` · ${t(($) => $.chess.status.check)}` : ''}`;
  const topColor: ChessColor = flipped ? 'white' : 'black';
  const bottomColor: ChessColor = flipped ? 'black' : 'white';
  const moveRows = new Map<number, typeof table.moves>();
  for (const move of table.moves) {
    const number = Math.ceil(move.ply / 2);
    moveRows.set(number, [...(moveRows.get(number) ?? []), move]);
  }

  function playerBar(side: ChessColor) {
    const lead = side === 'white' ? edge : -edge;
    const player = table[side];
    const label = t(($) => $.chess.sides[side]);
    const active = table.phase === 'playing' && table.turn === side;
    return (
      <div className="chess-player" data-active={active || undefined} data-color={side}>
        <span className="chess-color-mark" aria-hidden="true" />
        <div className="chess-player-person">
          {player ? (
            <GamePeople meeting={meeting} memberIds={[player.memberId]} game="chess" />
          ) : (
            <span className="chess-empty-player">
              {label} · {t(($) => $.chess.freeSeat)}
            </span>
          )}
          <div className="chess-player-detail">
            <span className="chess-player-color" data-away={player?.away || undefined}>
              {label}
              {player?.away ? ` · ${t(($) => $.chess.away)}` : ''}
            </span>
            {captured[side].length > 0 && (
              <span
                className="chess-captured"
                aria-label={t(($) => $.chess.captured, {
                  pieces: captured[side].map((piece) => pieceLabel(t, piece)).join(', '),
                })}
              >
                {captured[side].map((piece, index) => (
                  <Figurine
                    key={index}
                    piece={piece.toLowerCase() as ChessPieceKind}
                    same={captured[side][index - 1] === piece}
                  />
                ))}
              </span>
            )}
            {lead > 0 && <span className="chess-lead">+{lead}</span>}
          </div>
        </div>
        {!player && table.phase !== 'playing' ? (
          <button
            className="button secondary chess-seat"
            disabled={pending}
            onClick={() => void send('chess.sit', undefined, { seat: side === 'white' ? 0 : 1 })}
          >
            {t(($) => $.chess.sit[side])}
          </button>
        ) : (
          <ChessClock
            meeting={meeting}
            remaining={side === 'white' ? table.whiteMs : table.blackMs}
            anchor={table.anchorAt}
            running={active}
            untimed={table.preset === 'untimed'}
            label={label}
          />
        )}
      </div>
    );
  }

  return (
    <section
      className="chess"
      aria-label={t(($) => $.chess.title)}
      data-phase={table.phase}
      data-side={side.shown ? undefined : 'hidden'}
    >
      <header className="chess-header">
        <div className="chess-heading">
          <h2>{t(($) => $.chess.title)}</h2>
          <span>{presetLabel(t, table.preset)}</span>
        </div>
        <div className="chess-header-actions">
          {/* Музыка во встрече — мини-плеером в шапке доски (R128). */}
          <IntegrationBarSlot className="chess-bar-slot" />
          {/* Людей у доски не видно вовсе — выход к ним (R121). */}
          <StageExitButton variant="bar" />
          {/* Ходы и зрители справа — по желанию; чей ход, ничья и «Сдаться» остаются у доски. */}
          <GameSideButton side={side} auto />
          <IconButton
            label={t(($) => $.chess.flip)}
            onClick={() => {
              setFlipped(!flipped);
              setSelected(null);
            }}
          >
            <ArrowLeftRight size={20} />
          </IconButton>
          <IconButton
            label={t(($) => $.chess.downloadPgn)}
            disabled={table.moves.length === 0}
            onClick={downloadPgn}
          >
            <Download size={20} />
          </IconButton>
          {host && (
            <IconButton
              label={t(($) => $.chess.close)}
              disabled={pending}
              onClick={() => setConfirmation('close')}
            >
              <X size={20} />
            </IconButton>
          )}
        </div>
      </header>
      <div className="chess-layout">
        <div className="chess-playing-area">
          {playerBar(topColor)}
          <div className="chess-board-frame">
            <div
              className="chess-board"
              ref={board}
              role="grid"
              aria-label={t(($) => $.chess.board)}
              aria-describedby="chess-status"
              data-interactive={canMove || undefined}
            >
              {Array.from({ length: 8 }, (_, row) => (
                <div role="row" className="chess-rank" key={row}>
                  {squares.slice(row * 8, row * 8 + 8).map((square, column) => {
                    const piece = position[square];
                    const check =
                      live &&
                      !unconfirmed &&
                      table.check &&
                      piece?.toLowerCase() === 'k' &&
                      pieceColor(piece) === table.turn;
                    return (
                      <button
                        type="button"
                        role="gridcell"
                        key={square}
                        data-square={square}
                        className="chess-square"
                        data-dark={
                          (FILES.indexOf(square.charAt(0)) + Number(square[1])) % 2 !== 0 || undefined
                        }
                        data-last={lastSquares.includes(square) || undefined}
                        data-selected={picked === square || undefined}
                        data-target={targets.has(square) || undefined}
                        data-occupied={!!piece || undefined}
                        data-check={check || undefined}
                        data-over={drag?.over === square || undefined}
                        aria-label={[
                          square,
                          piece ? pieceLabel(t, piece) : t(($) => $.chess.square.empty),
                          targets.has(square) && t(($) => $.chess.square.target),
                          check && t(($) => $.chess.square.check),
                        ]
                          .filter(Boolean)
                          .join(', ')}
                        aria-selected={picked === square}
                        tabIndex={focused === square ? 0 : -1}
                        onFocus={() => setFocused(square)}
                        onClick={() => {
                          if (!ignoreClick.current) choose(square);
                        }}
                        onPointerDown={(event) => lift(square, event)}
                        onPointerMove={movePointer}
                        onPointerUp={drop}
                        onPointerCancel={() => letGo(null)}
                        onLostPointerCapture={() => hand.current && letGo(null)}
                        onKeyDown={(event) => {
                          const index = squares.indexOf(square);
                          const deltas: Record<string, number> = {
                            ArrowLeft: -1,
                            ArrowRight: 1,
                            ArrowUp: -8,
                            ArrowDown: 8,
                          };
                          if (event.key in deltas) {
                            event.preventDefault();
                            const delta = deltas[event.key]!;
                            const next = index + delta;
                            if (
                              next >= 0 &&
                              next < 64 &&
                              (Math.abs(delta) === 8 || Math.floor(next / 8) === row)
                            ) {
                              setFocused(squares[next]!);
                              board.current
                                ?.querySelector<HTMLButtonElement>(`[data-square="${squares[next]}"]`)
                                ?.focus();
                            }
                          } else if (event.key === 'Escape') {
                            setSelected(null);
                            setPromotion(null);
                          } else if (event.key === 'Enter' || event.key === ' ') {
                            event.preventDefault();
                            choose(square);
                          }
                        }}
                      >
                        {piece && (
                          <img
                            className="chess-piece"
                            src={pieceImage(piece)}
                            alt=""
                            draggable={false}
                            data-hidden={movingTo.has(square) || undefined}
                            data-lifted={drag?.from === square || undefined}
                            data-returning={returning.has(square) || undefined}
                          />
                        )}
                        {column === 0 && (
                          <span className="chess-coordinate chess-rank-label" aria-hidden="true">
                            {square[1]}
                          </span>
                        )}
                        {row === 7 && (
                          <span className="chess-coordinate chess-file-label" aria-hidden="true">
                            {square[0]}
                          </span>
                        )}
                      </button>
                    );
                  })}
                </div>
              ))}
              <ChessMotionLayer motion={motion} flipped={flipped} />
              {drag && (
                <div
                  ref={carry}
                  className="chess-drag-piece"
                  data-touch={drag.touch || undefined}
                  aria-hidden="true"
                >
                  <img src={pieceImage(drag.piece)} alt="" />
                </div>
              )}
            </div>
          </div>
          {playerBar(bottomColor)}
          {!live && (
            <div className="chess-review-notice">
              <span>
                {shownPly === minimumPly
                  ? t(($) => $.chess.review.start)
                  : t(($) => $.chess.review.move, {
                      move: `${Math.ceil(shownPly / 2)}${shownPly % 2 ? '.' : '…'}`,
                    })}
              </span>
              <button type="button" onClick={() => review(null)}>
                {t(($) => $.chess.review.back)}
              </button>
            </div>
          )}
        </div>

        <aside id={side.id} className="chess-sidebar" aria-label={t(($) => $.chess.sidebar)}>
          <div className="chess-status-block">
            <span className="chess-live-dot" data-active={table.phase === 'playing' || undefined} />
            <h3 id="chess-status" role="status">
              {status}
            </h3>
          </div>
          {connection !== 'connected' && (
            <p className="chess-notice" role="status">
              {t(($) => $.chess.reconnecting)}
            </p>
          )}
          {table.phase === 'lobby' && (
            <div className="chess-lobby">
              <p>{t(($) => $.chess.lobby.intro)}</p>
              {host && (
                <button
                  className="button"
                  disabled={pending || !table.white || !table.black}
                  onClick={() => void send('chess.start')}
                >
                  <Play size={16} />
                  {t(($) => $.chess.lobby.start)}
                </button>
              )}
              {host && (!table.white || !table.black) && <small>{t(($) => $.chess.lobby.needPlayers)}</small>}
              {!host && table.white && table.black && <small>{t(($) => $.chess.lobby.hostStarts)}</small>}
            </div>
          )}
          {table.phase === 'over' && (
            <div className="chess-result">
              <strong>
                {table.winner === 'white' ? '1 — 0' : table.winner === 'black' ? '0 — 1' : '½ — ½'}
              </strong>
              <p>{resultLabel(t, table.result)}</p>
              {color && (
                <button
                  className="button"
                  disabled={pending || table.rematchRequests.includes(me) || !table.white || !table.black}
                  onClick={() => void send('chess.act', undefined, { option: 'rematch' })}
                >
                  <RotateCcw size={16} />
                  {table.rematchRequests.includes(me)
                    ? t(($) => $.chess.rematch.waiting)
                    : table.rematchRequests.length
                      ? t(($) => $.chess.rematch.accept)
                      : t(($) => $.chess.rematch.again)}
                </button>
              )}
              <small>{t(($) => $.chess.rematch.swapColors)}</small>
            </div>
          )}
          <div className="chess-notation-heading">
            <h4>{t(($) => $.chess.notation.title)}</h4>
            <span>{live ? t(($) => $.chess.notation.live) : t(($) => $.chess.notation.review)}</span>
          </div>
          <ol className="chess-notation" ref={notation} aria-label={t(($) => $.chess.notation.history)}>
            {[...moveRows].map(([number, moves]) => (
              <li key={number}>
                <span>{number}.</span>
                {[1, 0].map((parity) => {
                  const move = moves.find((candidate) => candidate.ply % 2 === parity);
                  return move ? (
                    <button
                      key={parity}
                      type="button"
                      aria-current={move.ply === shownPly ? 'step' : undefined}
                      aria-label={t(($) => $.chess.notation.move[parity ? 'white' : 'black'], {
                        number,
                        san: move.san,
                      })}
                      onClick={() => review(move.ply)}
                    >
                      {sanParts(move.san).map((part, index) =>
                        part.piece ? <Figurine key={index} piece={part.piece} /> : part.text,
                      )}
                    </button>
                  ) : (
                    <span key={parity} />
                  );
                })}
              </li>
            ))}
            {table.moves.length === 0 && (
              <li className="chess-no-moves">{t(($) => $.chess.notation.empty)}</li>
            )}
          </ol>
          <div className="chess-history-controls">
            <IconButton
              label={t(($) => $.chess.notation.start)}
              disabled={shownPly <= minimumPly}
              onClick={() => review(minimumPly)}
            >
              <ChevronsLeft size={20} />
            </IconButton>
            <IconButton
              label={t(($) => $.chess.notation.previous)}
              disabled={shownPly <= minimumPly}
              onClick={() => review(shownPly - 1)}
            >
              <ChevronLeft size={20} />
            </IconButton>
            <IconButton
              label={t(($) => $.chess.notation.next)}
              disabled={live}
              onClick={() => review(shownPly + 1 >= table.ply ? null : shownPly + 1)}
            >
              <ChevronRight size={20} />
            </IconButton>
            <IconButton label={t(($) => $.chess.notation.end)} disabled={live} onClick={() => review(null)}>
              <ChevronsRight size={20} />
            </IconButton>
            <button
              className="chess-return-live"
              type="button"
              aria-pressed={live}
              onClick={() => review(null)}
            >
              <span />
              {t(($) => $.chess.notation.liveButton)}
            </button>
          </div>

          {color && table.phase === 'playing' && (
            <div className="chess-game-actions">
              {table.drawOffer && table.drawOffer !== color ? (
                <div className="chess-draw-offer">
                  <p>{t(($) => $.chess.draw.offered)}</p>
                  <div>
                    <button
                      className="button"
                      disabled={pending}
                      onClick={() => void send('chess.act', undefined, { option: 'draw-accept' })}
                    >
                      {t(($) => $.chess.draw.accept)}
                    </button>
                    <button
                      className="button secondary"
                      disabled={pending}
                      onClick={() => void send('chess.act', undefined, { option: 'draw-decline' })}
                    >
                      {t(($) => $.chess.draw.decline)}
                    </button>
                  </div>
                </div>
              ) : (
                <button
                  type="button"
                  className="chess-text-action"
                  disabled={pending || table.drawOffer === color}
                  onClick={() => void send('chess.act', undefined, { option: 'draw-offer' })}
                >
                  <Handshake size={16} />
                  {table.drawOffer === color ? t(($) => $.chess.draw.pending) : t(($) => $.chess.draw.offer)}
                </button>
              )}
              {table.claimableDraws.length > 0 && (
                <button
                  type="button"
                  className="button secondary"
                  disabled={pending}
                  onClick={() => void send('chess.act', undefined, { option: 'draw-claim' })}
                >
                  {table.claimableDraws.includes('threefold')
                    ? t(($) => $.chess.draw.claimRepetition)
                    : t(($) => $.chess.draw.claimFiftyMoves)}
                </button>
              )}
              <button
                type="button"
                className="chess-text-action"
                disabled={pending}
                onClick={() => setConfirmation('resign')}
              >
                <Flag size={16} />
                {t(($) => $.chess.resign)}
              </button>
            </div>
          )}
          {color && table.phase !== 'playing' && (
            <button className="chess-text-action" disabled={pending} onClick={() => void send('chess.stand')}>
              {t(($) => $.chess.stand)}
            </button>
          )}
          {error && (
            <p role="alert" className="chess-error">
              {error}
            </p>
          )}
          {spectators.length > 0 && (
            <div className="chess-spectators">
              <h4>
                {t(($) => $.chess.spectators)} <span>{spectators.length}</span>
              </h4>
              <GamePeople meeting={meeting} memberIds={spectators} game="chess" />
            </div>
          )}
          <details className="chess-help">
            <summary>{t(($) => $.chess.help.title)}</summary>
            <p>{t(($) => $.chess.help.controls)}</p>
            <p>{t(($) => $.chess.help.rules)}</p>
            <p>{t(($) => $.chess.help.clock)}</p>
          </details>
        </aside>
      </div>
      <Modal
        open={!!promotion}
        onOpenChange={(open) => {
          if (!open) setPromotion(null);
        }}
        title={t(($) => $.chess.promotion.title)}
        description={t(($) => $.chess.promotion.description)}
      >
        <div className="chess-promotion">
          {PROMOTIONS.map((choice) => {
            const uci = promotion?.find((move) => move.endsWith(choice));
            const piece = (color === 'white' ? choice.toUpperCase() : choice) as ChessPiece;
            return (
              <button
                type="button"
                key={choice}
                aria-label={t(($) => $.chess.promotion.pieces[choice].action)}
                disabled={!uci || pending}
                onClick={() => uci && playMove(uci)}
              >
                <img src={pieceImage(piece)} alt="" />
                <span>{t(($) => $.chess.promotion.pieces[choice].label)}</span>
              </button>
            );
          })}
        </div>
      </Modal>
      <Modal
        open={!!claimMove}
        onOpenChange={(open) => {
          if (!open) setClaimMove(null);
        }}
        title={t(($) => $.chess.claim.title)}
        description={t(($) => $.chess.claim.description)}
      >
        <div className="chess-confirm-actions">
          <button
            className="button secondary"
            disabled={pending}
            onClick={() => {
              if (claimMove) void commit(claimMove);
              setClaimMove(null);
            }}
          >
            {t(($) => $.chess.claim.continue)}
          </button>
          <button
            className="button primary"
            disabled={pending}
            onClick={() => {
              if (claimMove) void send('chess.act', claimMove, { option: 'draw-claim' });
              setClaimMove(null);
            }}
          >
            {t(($) => $.chess.claim.claim)}
          </button>
        </div>
      </Modal>
      <Modal
        open={!!confirmation}
        onOpenChange={(open) => {
          if (!open) setConfirmation(null);
        }}
        title={
          confirmation === 'resign'
            ? t(($) => $.chess.confirm.resignTitle)
            : t(($) => $.chess.confirm.closeTitle)
        }
        description={
          confirmation === 'resign'
            ? t(($) => $.chess.confirm.resignDescription)
            : t(($) => $.chess.confirm.closeDescription)
        }
      >
        <div className="chess-confirm-actions">
          <button className="button secondary" onClick={() => setConfirmation(null)}>
            {t(($) => $.chess.confirm.cancel)}
          </button>
          <button
            className="button danger"
            disabled={pending}
            onClick={() => {
              const action = confirmation;
              setConfirmation(null);
              void send(
                action === 'resign' ? 'chess.act' : 'chess.close',
                undefined,
                action === 'resign' ? { option: 'resign' } : undefined,
              );
            }}
          >
            {confirmation === 'resign' ? t(($) => $.chess.confirm.resign) : t(($) => $.chess.confirm.close)}
          </button>
        </div>
      </Modal>
    </section>
  );
}

function ChessClock({
  meeting,
  remaining,
  anchor,
  running,
  untimed,
  label,
}: {
  meeting: Meeting;
  remaining: number;
  anchor: number;
  running: boolean;
  untimed: boolean;
  label: string;
}) {
  const { t } = useTranslation();
  const [now, setNow] = useState(() => meeting.serverNow());
  useEffect(() => {
    setNow(meeting.serverNow());
    if (!running || untimed) return;
    const timer = setInterval(() => setNow(meeting.serverNow()), 100);
    return () => clearInterval(timer);
  }, [meeting, anchor, running, untimed]);
  const left = clockRemaining(remaining, anchor, now, running);
  return (
    <div
      className="chess-clock"
      role="timer"
      aria-label={t(($) => $.chess.clock, {
        side: label,
        time: untimed ? t(($) => $.chess.untimed) : clockLabel(left),
      })}
      data-running={running || undefined}
      data-urgent={(!untimed && running && left < 30_000) || undefined}
    >
      {untimed ? <span aria-hidden="true">∞</span> : clockLabel(left)}
    </div>
  );
}

/** Силуэт фигуры цветом текста — в записи хода и среди взятых. Читалке его называет подпись вокруг. */
function Figurine({ piece, same }: { piece: ChessPieceKind; same?: boolean }) {
  const image = `url("${pieceImage(piece.toUpperCase() as ChessPiece)}")`;
  return (
    <span
      className="chess-figurine"
      aria-hidden="true"
      data-same={same || undefined}
      style={{ maskImage: image, WebkitMaskImage: image }}
    />
  );
}
