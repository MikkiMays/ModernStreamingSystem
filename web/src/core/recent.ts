import type { Admission } from '../api/types';
import { recordVisit } from './recent-meetings';

const prefix = 'cord:session:';
const rows = 'cord:rows:';
/** Столько раз за одну встречу страницу не перезагружают: предел — для испорченного хранилища. */
const ROWS_MAX = 16;
const ROW = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const HELLO = /^[0-9a-f]{64}$/;
export type RecentMeeting = Admission & { visitedAt: number };
export function removeRecent(id: string) {
  sessionStorage.removeItem(`${prefix}${id}`);
  sessionStorage.removeItem(`cord:ended:${id}`);
  sessionStorage.removeItem(`${rows}${id}`);
}
export function recentMeetings(): RecentMeeting[] {
  const rooms: RecentMeeting[] = [];
  for (const key of Object.keys(sessionStorage).filter((k) => k.startsWith(prefix))) {
    try {
      const data = JSON.parse(sessionStorage.getItem(key)!);
      if (
        !data?.roomId ||
        !data.credential ||
        !data.snapshot ||
        (data.snapshot.closedAt && data.snapshot.closedAt + 3600000 <= Date.now())
      ) {
        removeRecent(key.slice(prefix.length));
        continue;
      }
      rooms.push({ ...data, visitedAt: data.visitedAt ?? data.snapshot.createdAt });
    } catch {
      removeRecent(key.slice(prefix.length));
    }
  }
  rooms.sort((a, b) => b.visitedAt - a.visitedAt);
  for (const room of rooms.slice(5)) removeRecent(room.roomId);
  return rooms.slice(0, 5);
}
export function rememberMeeting(admission: Admission) {
  // Видимый список главной (R148) — от тех же точек: вход, правка во встрече, выход.
  recordVisit(admission);
  sessionStorage.setItem(
    `${prefix}${admission.roomId}`,
    JSON.stringify({
      ...admission,
      snapshot: { ...admission.snapshot, messages: [], chess: null, gartic: null },
      visitedAt: Date.now(),
    }),
  );
  recentMeetings();
}
export function getRecent(id: string): RecentMeeting | undefined {
  return recentMeetings().find((r) => r.roomId === id);
}

/** Строка, которой человек был во встрече, и отпечаток карточки, под которой он в ней был (`helloId`). */
export interface OwnRow {
  id: string;
  hello: string;
}

/**
 * Прежние, кроме `now`, свои строки во встрече — от старых к новым. Перезагрузив страницу шифрованной встречи, человек входит новой
 * строкой, а сказанное прежними — всё ещё его. Чьё сообщение, решает карточка, которой оно открыто; строка — лишь пока оно
 * закрыто, поэтому запись хранит обе. Хранилища может не быть, или оно испорчено: тогда прежних просто нет.
 */
export function ownRows(roomId: string, now: string): OwnRow[] {
  try {
    const kept: unknown = JSON.parse(sessionStorage.getItem(`${rows}${roomId}`) ?? '[]');
    const known = new Map<string, OwnRow>();
    for (const one of Array.isArray(kept) ? kept : []) {
      const { id, hello } = (one ?? {}) as Record<keyof OwnRow, unknown>;
      if (typeof id !== 'string' || typeof hello !== 'string') continue;
      if (id !== now && ROW.test(id) && HELLO.test(hello)) known.set(id, { id, hello });
    }
    return [...known.values()].slice(-ROWS_MAX);
  } catch {
    return [];
  }
}

/** Записать нынешнюю строку — когда её карточку приняло ядро. */
export function noteRow(roomId: string, row: OwnRow): void {
  const all = [...ownRows(roomId, row.id), row];
  try {
    sessionStorage.setItem(`${rows}${roomId}`, JSON.stringify(all.slice(-ROWS_MAX)));
  } catch {
    // Чат обойдётся без них.
  }
}
