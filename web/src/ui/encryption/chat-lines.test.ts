import { describe, expect, it } from 'vitest';
import type { ChatRow } from '../../core/chat-view';
import { linesOf, startOf } from './chat-lines';

const row = (id: number, state: 'text' | 'opening' | 'unreadable' = 'text'): ChatRow => ({
  ...{ kind: 'message', id: `m${id}`, author: 'ann', own: false, name: 'Аня', linked: true, at: id },
  body: state === 'text' ? { state, text: `${id}` } : { state },
});
const shown = (rows: readonly ChatRow[], from = 0) =>
  linesOf(rows, from).map((line) => (line.kind === 'lost' ? `${line.id}×${line.count}` : line.row.id));

describe('строки чата', () => {
  it('непрочитанные подряд — одной строкой со счётом; между ними сообщение — двумя', () => {
    const rows = [row(1), row(2, 'unreadable'), row(3, 'unreadable'), row(4), row(5, 'unreadable'), row(6)];
    expect(shown(rows)).toEqual(['m1', 'm2×2', 'm4', 'm5×1', 'm6']);
  });

  it('расшифровываемое — не непрочитанное', () => {
    expect(shown([row(1, 'opening'), row(2, 'unreadable'), row(3, 'opening')])).toEqual(['m1', 'm2×1', 'm3']);
  });

  it('строка остаётся тем же предметом, что и в переписке', () => {
    const rows = [row(1), row(2)];
    expect(linesOf(rows, 0).map((line) => line.kind === 'row' && line.row)).toEqual(rows);
    expect(linesOf(rows, 1)[0]).toMatchObject({ row: rows[1] });
  });

  it('на экран — последние, пока человек не поднялся выше', () => {
    const rows = Array.from({ length: 250 }, (_, n) => row(n));
    expect(startOf(rows, null, 100)).toBe(150);
    expect(startOf(rows.slice(0, 40), null, 100)).toBe(0);
    // Поднялся до сорокового: новые снизу и прежняя страница сверху его не сдвигают.
    expect(startOf(rows, 40, 100)).toBe(40);
    expect(startOf([...rows, row(250)], 40, 100)).toBe(40);
    expect(startOf([row(-2), row(-1), ...rows], 40, 100)).toBe(42);
    expect(startOf(rows, -Infinity, 100)).toBe(0);
  });

  it('верхней строки больше нет — показано со следующей за ней', () => {
    const rows = [row(1), row(2), row(9)];
    expect(startOf(rows, 5, 2)).toBe(2);
    expect(startOf(rows, 50, 2)).toBe(1);
  });
});
