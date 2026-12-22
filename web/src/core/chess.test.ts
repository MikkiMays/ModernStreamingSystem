import { describe, expect, it } from 'vitest';
import {
  boardSquares,
  capturedPieces,
  clockLabel,
  clockRemaining,
  materialEdge,
  positionAfter,
  positionChange,
  positionFromFen,
  sanParts,
  squareAtPoint,
} from './chess';

describe('chess presentation without a second rules engine', () => {
  it('reads positions and refuses malformed ranks', () => {
    expect(positionFromFen('4k3/8/8/8/8/8/4P3/4K3 w - - 0 1')).toEqual({ e8: 'k', e2: 'P', e1: 'K' });
    expect(positionFromFen('4k3/8/8/8/8/8/9/4K3 w - - 0 1')).toEqual({});
    expect(positionFromFen('invalid')).toEqual({});
  });

  it('maps pointer drops using board bounds and orientation', () => {
    const bounds = { left: 100, top: 50, width: 400, height: 400 };
    expect(squareAtPoint(125, 75, bounds, false)).toBe('a8');
    expect(squareAtPoint(125, 75, bounds, true)).toBe('h1');
    expect(squareAtPoint(499, 449, bounds, false)).toBe('h1');
    expect(squareAtPoint(500, 449, bounds, false)).toBeNull();
    expect(squareAtPoint(99, 75, bounds, false)).toBeNull();
    expect(boardSquares(true)).toEqual(boardSquares(false).reverse());
  });

  const change = (before: string, after: string) =>
    positionChange(positionFromFen(`${before} w - - 0 1`), positionFromFen(`${after} w - - 0 1`));

  it('animates both pieces in either castling direction', () => {
    expect(change('4k3/8/8/8/8/8/8/4K2R', '4k3/8/8/8/8/8/8/5RK1').travels).toEqual(
      expect.arrayContaining([
        { from: 'e1', to: 'g1', piece: 'K', promoted: null },
        { from: 'h1', to: 'f1', piece: 'R', promoted: null },
      ]),
    );
    expect(change('r3k3/8/8/8/8/8/8/4K3', '2kr4/8/8/8/8/8/8/4K3').travels).toHaveLength(2);
  });

  it('keeps a pawn in motion until its chosen underpromotion arrives', () => {
    expect(change('4k3/P7/8/8/8/8/8/4K3', 'N3k3/8/8/8/8/8/8/4K3')).toEqual({
      travels: [{ from: 'a7', to: 'a8', piece: 'P', promoted: 'N' }],
      gone: [],
      back: [],
    });
    // Пешку уже донесли до края и выбирают фигуру: подмена на месте.
    expect(change('P3k3/8/8/8/8/8/8/4K3', 'Q3k3/8/8/8/8/8/8/4K3').travels).toEqual([
      { from: 'a8', to: 'a8', piece: 'P', promoted: 'Q' },
    ]);
  });

  it('separates the captured piece from the one that took it, forwards and backwards', () => {
    const before = '4k3/8/8/3p4/4P3/8/8/4K3';
    const after = '4k3/8/8/3P4/8/8/8/4K3';
    expect(change(before, after)).toEqual({
      travels: [{ from: 'e4', to: 'd5', piece: 'P', promoted: null }],
      gone: [{ square: 'd5', piece: 'p' }],
      back: [],
    });
    expect(change(after, before).back).toEqual([{ square: 'd5', piece: 'p' }]);
    // На проходе снимается не та клетка, куда пришли.
    expect(change('4k3/8/8/3pP3/8/8/8/4K3', '4k3/8/3P4/8/8/8/8/4K3').gone).toEqual([
      { square: 'd5', piece: 'p' },
    ]);
  });

  it('moves the nearest twin when several pieces look the same', () => {
    expect(change('4k3/8/8/8/8/8/8/1N2K1N1', '4k3/8/8/8/8/5N2/8/1N2K3').travels).toEqual([
      { from: 'g1', to: 'f3', piece: 'N', promoted: null },
    ]);
  });

  it('draws the own move at once exactly as the server will', () => {
    const after = (fen: string, uci: string) => positionAfter(positionFromFen(`${fen} w - - 0 1`), uci);
    expect(after('4k3/8/8/8/8/8/8/4K2R', 'e1g1')).toEqual(positionFromFen('4k3/8/8/8/8/8/8/5RK1 b - - 0 1'));
    expect(after('4k3/8/8/3pP3/8/8/8/4K3', 'e5d6')).toEqual(
      positionFromFen('4k3/8/3P4/8/8/8/8/4K3 b - - 0 1'),
    );
    expect(after('4k3/P7/8/8/8/8/8/4K3', 'a7a8n')).toEqual(positionFromFen('N3k3/8/8/8/8/8/8/4K3 b - - 0 1'));
  });

  it('counts the material edge and splits the notation into figurines', () => {
    expect(materialEdge(positionFromFen('4k3/8/8/3p4/8/8/8/Q3K3 w - - 0 1'))).toBe(8);
    expect(sanParts('Nxd6+')).toEqual([
      { text: 'N', piece: 'n' },
      { text: 'xd6+', piece: null },
    ]);
    expect(sanParts('e8=Q#').map((part) => part.piece)).toEqual([null, 'q', null]);
    expect(sanParts('O-O')).toEqual([{ text: 'O-O', piece: null }]);
  });

  it('shows actual captures including en passant and a promoted queen', () => {
    const ep = capturedPieces('4k3/8/8/3pP3/8/8/8/4K3 w - d6 0 1', [
      { uci: 'e5d6', fen: '4k3/8/3P4/8/8/8/8/4K3 b - - 0 1' },
    ]);
    expect(ep).toEqual({ white: ['p'], black: [] });
    const promoted = capturedPieces('4k3/8/8/8/8/8/q7/R3K3 w - - 0 1', [
      { uci: 'a1a2', fen: '4k3/8/8/8/8/8/R7/4K3 b - - 0 1' },
    ]);
    expect(promoted.white).toEqual(['q']);
  });

  it('derives running time from the server anchor and never subtracts from the stopped clock', () => {
    expect(clockRemaining(60_000, 10_000, 13_050, true)).toBe(56_950);
    expect(clockRemaining(60_000, 10_000, 13_050, false)).toBe(60_000);
    expect(clockRemaining(1000, 10_000, 13_050, true)).toBe(0);
    expect(clockRemaining(1000, 10_000, 9000, true)).toBe(1000);
    expect(clockLabel(59_950)).toBe('1:00');
    expect(clockLabel(9_920)).toBe('10.0');
    expect(clockLabel(-400)).toBe('0.0');
  });
});
