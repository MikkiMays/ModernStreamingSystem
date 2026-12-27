import { onClose, type End, type Role } from './guard';
import { deadline } from './timers';

/**
 * Счётчики движка по концам — одним отчётом на соединение: отчёт конца движок собирает из отчёта всего соединения, и на
 * большой встрече опрос каждого стоил бы квадрата от числа участников.
 *
 * Ответить движок не обязан. Поэтому у каждого отчёта свой срок, ждут его не дольше, чем живёт соединение, а ответ,
 * который опоздал, — уже ничей: сравнивать его не с чем.
 */

/** Столько ждут один отчёт. */
export const REPORT_MS = 2000;

export type Row = Record<string, unknown> & { type?: string };
export interface Report {
  /** Строки потоков этого конца. */
  rows: Row[];
  /** Всё, на что они ссылаются, — по номеру. */
  all: ReadonlyMap<string, Row>;
}
interface Asked {
  end: End;
  role: Role;
}

const STREAMS: Record<Role, string> = { send: 'outbound-rtp', receive: 'inbound-rtp' };
const rowsOf = (all: Rows, role: Role) => [...all.values()].filter(({ type }) => type === STREAMS[role]);

type Rows = ReadonlyMap<string, Row>;
/** Один отчёт; `refused` — движок в нём отказал, `late` — не ответил в срок или соединение закрыли. */
const ask = (one: End | RTCPeerConnection, pc: RTCPeerConnection) =>
  new Promise<Rows | 'refused' | 'late'>((resolve) => {
    const end = (answer: Rows | 'refused' | 'late') => {
      stop();
      forget();
      resolve(answer);
    };
    const stop = deadline(REPORT_MS, () => end('late'));
    const forget = onClose(pc, () => end('late'));
    // Исключение вместо ответа — тот же отказ.
    new Promise<RTCStatsReport>((answer) => answer(one.getStats()))
      .then((report) => new Map(report as unknown as Iterable<[string, Row]>))
      .then(end, () => end('refused'));
  });

/** Отчёт на каждый конец соединения; о ком движок не ответил, того в ответе нет. */
export async function reports<T extends Asked>(
  pc: RTCPeerConnection,
  ends: readonly T[],
): Promise<Map<T, Report>> {
  const found = new Map<T, Report>();
  const all = await ask(pc, pc);
  if (all === 'late') return found;
  await Promise.all(
    ends.map(async (one) => {
      const rows = all === 'refused' ? null : match(all, pc, one);
      if (rows && all !== 'refused') return void found.set(one, { rows, all });
      const own = await ask(one.end, pc);
      if (typeof own !== 'string') found.set(one, { rows: rowsOf(own, one.role), all: own });
    }),
  );
  return found;
}

/** Строки конца в отчёте соединения: по секции, а без неё — по дорожке. Не сходится однозначно — `null`, не догадка. */
function match(all: Rows, pc: RTCPeerConnection, { end, role }: Asked): Row[] | null {
  const rows = rowsOf(all, role);
  if (rows.length === 0) return rows;
  const sections = pc.getTransceivers();
  const endOf = ({ sender, receiver }: RTCRtpTransceiver) => (role === 'send' ? sender : receiver);
  const mid = sections.find((section) => endOf(section) === end)?.mid;
  if (!mid) return null;
  if (rows.every((row) => typeof row.mid === 'string')) return rows.filter((row) => row.mid === mid);

  const track = end.track?.id;
  const trackOf = (row: Row) =>
    row.trackIdentifier ?? all.get(String(row.mediaSourceId))?.trackIdentifier ?? null;
  const single = sections.filter((section) => endOf(section).track?.id === track).length === 1;
  if (!track || !single || rows.some((row) => trackOf(row) === null)) return null;
  return rows.filter((row) => trackOf(row) === track);
}
