import type { Translate } from '../i18n';

/** Presentation only. Move legality, clocks and results belong to the server. */
export type ChessColor = 'white' | 'black';
export type ChessPieceKind = 'p' | 'n' | 'b' | 'r' | 'q' | 'k';
export type ChessPiece = ChessPieceKind | 'P' | 'N' | 'B' | 'R' | 'Q' | 'K';
export type ChessPosition = Record<string, ChessPiece>;
export const FILES = 'abcdefgh';

export function positionFromFen(fen: string): ChessPosition {
  const position: ChessPosition = {};
  const ranks = fen.split(' ')[0]?.split('/') ?? [];
  if (ranks.length !== 8) return position;
  for (let row = 0; row < 8; row++) {
    let file = 0;
    for (const token of ranks[row]!) {
      if (/^[1-8]$/.test(token)) file += Number(token);
      else if (/^[pnbrqkPNBRQK]$/.test(token) && file < 8)
        position[`${FILES[file++]}${8 - row}`] = token as ChessPiece;
      else return {};
    }
    if (file !== 8) return {};
  }
  return position;
}

export function pieceColor(piece: ChessPiece): ChessColor {
  return piece === piece.toUpperCase() ? 'white' : 'black';
}

export function pieceLabel(t: Translate, piece: ChessPiece): string {
  return t(($) => $.chess.pieces[piece.toLowerCase() as ChessPieceKind][pieceColor(piece)]);
}

export function pieceImage(piece: ChessPiece): string {
  return `/games/chess-${pieceColor(piece)}-${piece.toLowerCase()}.svg`;
}

export function boardSquares(flipped: boolean): string[] {
  const squares = Array.from({ length: 64 }, (_, i) => `${FILES[i % 8]}${8 - Math.floor(i / 8)}`);
  return flipped ? squares.reverse() : squares;
}

export function squarePoint(square: string, flipped: boolean): { x: number; y: number } {
  const x = FILES.indexOf(square.charAt(0));
  const y = 8 - Number(square.charAt(1));
  return flipped ? { x: 7 - x, y: 7 - y } : { x, y };
}

export function squareAtPoint(
  x: number,
  y: number,
  bounds: Pick<DOMRect, 'left' | 'top' | 'width' | 'height'>,
  flipped: boolean,
): string | null {
  if (!bounds.width || !bounds.height) return null;
  const col = Math.floor(((x - bounds.left) / bounds.width) * 8);
  const row = Math.floor(((y - bounds.top) / bounds.height) * 8);
  if (col < 0 || col > 7 || row < 0 || row > 7) return null;
  return boardSquares(flipped)[row * 8 + col] ?? null;
}

export interface PieceTravel {
  from: string;
  to: string;
  piece: ChessPiece;
  /** Во что фигура превращается, приехав; `from === to` — пешку подменили на месте. */
  promoted: ChessPiece | null;
}
export interface PlacedPiece {
  square: string;
  piece: ChessPiece;
}
export interface PositionChange {
  travels: PieceTravel[];
  /** Снятые с доски: взятая, в том числе на проходе. */
  gone: PlacedPiece[];
  /** Вернувшиеся: взятая при перемотке назад. */
  back: PlacedPiece[];
}

function distance(from: string, to: string): number {
  return Math.hypot(from.charCodeAt(0) - to.charCodeAt(0), Number(from[1]) - Number(to[1]));
}

/**
 * Что сдвинулось между двумя позициями — без записи хода, поэтому одинаково годится ходу соперника, своему,
 * перемотке истории в обе стороны и прыжку через десять ходов. Рокировка — два пути, взятие — путь и снятая.
 */
export function positionChange(before: ChessPosition, after: ChessPosition): PositionChange {
  const left = Object.keys(before).filter((square) => before[square] !== after[square]);
  const came = Object.keys(after).filter((square) => before[square] !== after[square]);
  const travels: PieceTravel[] = [];
  /** Свести ушедших с пришедшими, ближних раньше: конь не поедет через доску вместо соседа. */
  const pair = (
    fits: (from: string, to: string) => boolean,
    promoted: (to: string) => ChessPiece | null = () => null,
  ) => {
    const pairs = left
      .flatMap((from) => came.filter((to) => fits(from, to)).map((to) => ({ from, to })))
      .sort((one, two) => distance(one.from, one.to) - distance(two.from, two.to));
    for (const { from, to } of pairs) {
      if (!left.includes(from) || !came.includes(to)) continue;
      left.splice(left.indexOf(from), 1);
      came.splice(came.indexOf(to), 1);
      travels.push({ from, to, piece: before[from]!, promoted: promoted(to) });
    }
  };
  pair((from, to) => before[from] === after[to]);
  // Превращение (и его отмена при перемотке): пешка у края и другая фигура того же цвета рядом.
  pair(
    (from, to) => {
      const [was, now] = [before[from]!, after[to]!];
      const pawns = [was, now].filter((piece) => piece.toLowerCase() === 'p').length;
      return (
        pawns === 1 &&
        pieceColor(was) === pieceColor(now) &&
        Math.abs(from.charCodeAt(0) - to.charCodeAt(0)) <= 1 &&
        Math.abs(Number(from[1]) - Number(to[1])) <= 1 &&
        [from[1], to[1]].some((rank) => rank === '1' || rank === '8')
      );
    },
    (to) => after[to]!,
  );
  return {
    travels,
    gone: left.map((square) => ({ square, piece: before[square]! })),
    back: came.map((square) => ({ square, piece: after[square]! })),
  };
}

/**
 * Доска сразу после своего хода, не дожидаясь ответа ядра, — только картинка: законность хода уже подтвердил
 * список `legalMoves`, а откажет ядро — вернётся прежняя позиция. Рокировка двигает и ладью, взятие на проходе
 * снимает пешку.
 */
export function positionAfter(position: ChessPosition, uci: string): ChessPosition {
  const from = uci.slice(0, 2);
  const to = uci.slice(2, 4);
  const piece = position[from];
  if (!piece) return position;
  const next = { ...position };
  delete next[from];
  const kind = piece.toLowerCase();
  if (kind === 'p' && from[0] !== to[0] && !position[to]) delete next[`${to[0]}${from[1]}`];
  if (kind === 'k' && Math.abs(from.charCodeAt(0) - to.charCodeAt(0)) === 2) {
    const rookFrom = `${to[0] === 'g' ? 'h' : 'a'}${from[1]}`;
    const rook = position[rookFrom];
    if (rook) {
      delete next[rookFrom];
      next[`${to[0] === 'g' ? 'f' : 'd'}${from[1]}`] = rook;
    }
  }
  const promoted = uci[4];
  next[to] = promoted
    ? ((pieceColor(piece) === 'white' ? promoted.toUpperCase() : promoted) as ChessPiece)
    : piece;
  return next;
}

const WORTH: Record<ChessPieceKind, number> = { p: 1, n: 3, b: 3, r: 5, q: 9, k: 0 };

/** Перевес белых в пешках: больше нуля — у белых, меньше — у чёрных. Считается по доске, с превращениями. */
export function materialEdge(position: ChessPosition): number {
  return Object.values(position).reduce(
    (sum, piece) =>
      sum + WORTH[piece.toLowerCase() as ChessPieceKind] * (pieceColor(piece) === 'white' ? 1 : -1),
    0,
  );
}

/** Запись хода по частям: буква фигуры — значком (`Nf3` → конь и `f3`, `e8=Q+` → `e8=`, ферзь и `+`). */
export function sanParts(san: string): { text: string; piece: ChessPieceKind | null }[] {
  return (san.match(/[KQRBN]|[^KQRBN]+/g) ?? []).map((part) =>
    /^[KQRBN]$/.test(part)
      ? { text: part, piece: part.toLowerCase() as ChessPieceKind }
      : { text: part, piece: null },
  );
}

/** Count actual disappeared opponents, including en passant and captured promotions. */
export function capturedPieces(
  initialFen: string,
  moves: readonly { uci: string; fen: string }[],
): Record<ChessColor, ChessPiece[]> {
  const captured: Record<ChessColor, ChessPiece[]> = { white: [], black: [] };
  let before = positionFromFen(initialFen);
  for (const move of moves) {
    const after = positionFromFen(move.fen);
    const moved = before[move.uci.slice(0, 2)];
    if (moved) {
      const color = pieceColor(moved);
      for (const [square, piece] of Object.entries(before)) {
        if (pieceColor(piece) !== color && after[square] !== piece) captured[color].push(piece);
      }
    }
    before = after;
  }
  const order = 'qrbnpk';
  for (const pieces of Object.values(captured))
    pieces.sort((a, b) => order.indexOf(a.toLowerCase()) - order.indexOf(b.toLowerCase()));
  return captured;
}

export function clockRemaining(remaining: number, anchor: number, now: number, running: boolean): number {
  return Math.max(0, remaining - (running ? Math.max(0, now - anchor) : 0));
}

export function clockLabel(milliseconds: number): string {
  const bounded = Math.max(0, milliseconds);
  if (bounded < 10_000) return (Math.ceil(bounded / 100) / 10).toFixed(1);
  const seconds = Math.ceil(bounded / 1000);
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;
}

const PRESETS = ['untimed', '3-2', '5-0', '10-5', '15-10'] as const;
export type ChessPreset = (typeof PRESETS)[number];

/** Контроль времени словами; незнакомый сервером присланный — как есть. */
export function presetLabel(t: Translate, preset: string): string {
  return PRESETS.some((known) => known === preset)
    ? t(($) => $.chess.presets[preset as ChessPreset])
    : preset;
}

const RESULTS = [
  'checkmate',
  'stalemate',
  'insufficient-material',
  'resignation',
  'resignation-insufficient-material',
  'agreement',
  'timeout',
  'timeout-insufficient-material',
  'threefold',
  'fivefold',
  'fifty-move',
  'seventy-five-move',
] as const;
export type ChessResult = (typeof RESULTS)[number];

/** Чем кончилась партия; причина, которой клиент не знает, — просто «Партия завершена». */
export function resultLabel(t: Translate, result: string | null | undefined): string {
  const known = RESULTS.find((candidate) => candidate === result);
  return known ? t(($) => $.chess.results[known]) : t(($) => $.chess.results.unknown);
}
