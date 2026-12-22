import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type RefObject } from 'react';
import type { ChessTable as ChessState } from '../api/types';
import {
  pieceImage,
  positionChange,
  squarePoint,
  type ChessPiece,
  type ChessPosition,
  type PieceTravel,
  type PlacedPiece,
} from '../core/chess';
import type { Meeting } from '../core/meeting';
import { useMediaQuery, useStore } from './primitives';

/**
 * Движение фигур.
 *
 * Едет разница двух ПОКАЗАННЫХ позиций, а не «ход»: ход соперника, свой, перемотка истории, отказ ядра и подмена
 * пешки — одно и то же, и свой ход, уже нарисованный до ответа ядра, второй раз не поедет сам собой — разницы нет.
 * Кадры ведёт компоновщик (`transform` и `opacity` в CSS-анимации), React рисует начало и конец.
 */

/** Точка в клетках доски от левого верхнего угла: у клетки (0, 0) — ровно (0, 0). */
export interface BoardPoint {
  x: number;
  y: number;
}
interface Travel extends PieceTravel {
  start: BoardPoint;
  duration: number;
  /** Отпущена с руки: опускается на клетку, а не едет. */
  dropped: boolean;
}
interface Motion {
  id: number;
  travels: Travel[];
  gone: PlacedPiece[];
  back: PlacedPiece[];
}
const STILL: Motion = { id: 0, travels: [], gone: [], back: [] };

/** Соседняя клетка — 220 мс, через всю доску — 330: дальняя фигура быстрее, но не мелькает. */
function travelMs(from: BoardPoint, to: BoardPoint): number {
  return Math.round(Math.min(330, 200 + 22 * Math.hypot(from.x - to.x, from.y - to.y)));
}
/** Фигуру опустили в клетку под рукой. */
const DROP_MS = 110;

export function useChessMotion({
  meeting,
  table,
  position,
  live,
  flipped,
}: {
  meeting: Meeting;
  table: ChessState;
  /** Показанная позиция; новый объект — только когда она сменилась. */
  position: ChessPosition;
  live: boolean;
  flipped: boolean;
}) {
  const connection = useStore(meeting.control.state);
  const reduced = useMediaQuery('(prefers-reduced-motion: reduce)');
  const previous = useRef({ position, ply: table.ply, moves: table.moves, connection, flipped });
  const recovering = useRef(false);
  /** Откуда рука отпустила фигуру этого поля: ближайшее движение начнётся там, а не с клетки. */
  const released = useRef<{ from: string; point: BoardPoint } | null>(null);
  /** Когда фигура ляжет, по `performance.now()`: звук хода ждёт этого мига. */
  const landsAt = useRef(0);
  const [motion, setMotion] = useState<Motion>(STILL);

  useLayoutEffect(() => {
    const before = previous.current;
    if (connection !== 'connected' || before.connection !== 'connected') recovering.current = true;
    const played = table.ply !== before.ply;
    const last = table.moves.at(-1);
    // Пропущенные, старые и принятые после обрыва ходы — это состояние, а не новость: доска встаёт сразу.
    const missed =
      played &&
      live &&
      (recovering.current || table.ply !== before.ply + 1 || !last || meeting.serverNow() - last.at >= 1800);
    if (connection === 'connected' && recovering.current && before.moves !== table.moves)
      recovering.current = false;
    previous.current = { position, ply: table.ply, moves: table.moves, connection, flipped };
    const hand = released.current;
    released.current = null;
    if (reduced || missed || before.flipped !== flipped) {
      setMotion(STILL);
      return;
    }
    if (before.position === position) return;
    const { travels, gone, back } = positionChange(before.position, position);
    if (!travels.length && !gone.length && !back.length) return;
    const next = travels.map((travel) => {
      const dropped = hand?.from === travel.from;
      const start = dropped ? hand.point : squarePoint(travel.from, flipped);
      return {
        ...travel,
        start,
        dropped,
        duration: dropped ? DROP_MS : travelMs(start, squarePoint(travel.to, flipped)),
      };
    });
    landsAt.current = performance.now() + 0.8 * Math.max(0, ...next.map((travel) => travel.duration));
    setMotion((current) => ({ id: current.id + 1, travels: next, gone, back }));
  }, [meeting, table.ply, table.moves, position, connection, reduced, live, flipped]);

  useEffect(() => {
    if (motion === STILL) return;
    const longest = Math.max(240, ...motion.travels.map((travel) => travel.duration));
    const timer = setTimeout(() => setMotion(STILL), longest + 40);
    return () => clearTimeout(timer);
  }, [motion]);

  return {
    motion,
    landsAt: landsAt as RefObject<number>,
    /** Фигуру отпустили в точке: следующий ход этой фигуры начнётся отсюда. */
    release: (from: string, point: BoardPoint) => {
      released.current = { from, point };
    },
    /** Ход не вышел: фигура плавно возвращается из точки на свою клетку. */
    giveBack: (square: string, piece: ChessPiece, start: BoardPoint) => {
      released.current = null;
      if (reduced) return;
      const duration = travelMs(start, squarePoint(square, flipped));
      setMotion((current) => ({
        id: current.id + 1,
        travels: [{ from: square, to: square, piece, promoted: null, start, duration, dropped: false }],
        gone: [],
        back: [],
      }));
    },
  };
}

/** Едущие и снятые фигуры — поверх клеток; сами клетки на это время свою фигуру прячут. */
export function ChessMotionLayer({ motion, flipped }: { motion: Motion; flipped: boolean }) {
  const place = (square: string): CSSProperties => {
    const { x, y } = squarePoint(square, flipped);
    return { left: `${x * 12.5}%`, top: `${y * 12.5}%` };
  };
  return (
    <>
      {motion.gone.map(({ square, piece }) => (
        <img
          key={`${motion.id}-gone-${square}`}
          className="chess-taken-piece"
          src={pieceImage(piece)}
          alt=""
          aria-hidden="true"
          style={place(square)}
        />
      ))}
      {motion.travels.map((travel) => {
        const to = squarePoint(travel.to, flipped);
        return (
          <div
            key={`${motion.id}-${travel.from}`}
            className="chess-moving-piece"
            data-dropped={travel.dropped || undefined}
            aria-hidden="true"
            style={
              {
                ...place(travel.to),
                '--from-x': `${(travel.start.x - to.x) * 100}%`,
                '--from-y': `${(travel.start.y - to.y) * 100}%`,
                '--travel': `${travel.duration}ms`,
              } as CSSProperties
            }
          >
            <img
              src={pieceImage(travel.piece)}
              alt=""
              className={travel.promoted ? 'chess-promoting-pawn' : undefined}
            />
            {travel.promoted && (
              <img src={pieceImage(travel.promoted)} alt="" className="chess-promoted-piece" />
            )}
          </div>
        );
      })}
    </>
  );
}
