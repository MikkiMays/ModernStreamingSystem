import type { ChatRow } from '../../core/chat-view';

/** Строка чата на экране: строка переписки либо непрочитанные подряд — одной. */
export type Line = { kind: 'row'; row: ChatRow } | { kind: 'lost'; id: string; count: number };

const unread = (row: ChatRow) => row.kind === 'message' && row.body.state === 'unreadable';

/** Строки экрана, начиная с `from`-й строки переписки. */
export function linesOf(rows: readonly ChatRow[], from: number): Line[] {
  const lines: Line[] = [];
  for (const row of from ? rows.slice(from) : rows) {
    const last = lines.at(-1);
    if (!unread(row)) lines.push({ kind: 'row', row });
    else if (last?.kind === 'lost') last.count++;
    else lines.push({ kind: 'lost', id: row.id, count: 1 });
  }
  return lines;
}

/**
 * С какой строки переписка на экране. Обычно это последние `limit`: разом нарисованная тысяча заняла бы страницу надолго.
 * Человек поднялся выше — с той, до которой дошёл (`top` — её время): новые снизу и прежние сверху её не сдвигают.
 */
export function startOf(rows: readonly ChatRow[], top: number | null, limit: number): number {
  const reached = top === null ? -1 : rows.findIndex(({ at }) => at >= top);
  return reached < 0 ? Math.max(0, rows.length - limit) : reached;
}
