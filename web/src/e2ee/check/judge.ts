/** Зачёт самопроверки: числа на входе, решение на выходе. Ни WebRTC, ни экрана здесь нет. */

export type Outcome = 'pass' | 'fail' | 'skip';
export type Reason =
  /** Нет `RTCPeerConnection` или преобразования кадров. */
  | 'no-api'
  | 'no-codec'
  /** Нет метода или счётчика, без которого мерить нечем. */
  | 'no-method'
  /** Всё нужное есть, а того, что проверяется, за прогон не случилось. */
  | 'not-seen'
  /** Движок не собрал подменённый кадр: видео нет, но и картинка не подменена. */
  | 'not-decoded'
  /** Браузер взял не тот кодек, который назван: зачесть его нельзя, а какой взял — в отчёте. */
  | 'other-codec'
  /** Без преобразования этот движок отдаёт кадры открытыми; слой в нём сам отказывает в соединении. */
  | 'open-without-transform'
  | 'error';
/** Чего в браузере нет вовсе: пропуск по такой причине ничего не скрывает. По любой другой пункт обычно проходит. */
const ABSENT: readonly (Reason | undefined)[] = ['no-api', 'no-codec', 'no-method', 'open-without-transform'];
const unproven = ({ outcome, reason }: Verdict) => outcome === 'skip' && !ABSENT.includes(reason);

/** Пункты страницы; номер — место в отчёте. */
export const ITEMS = {
  environment: 1,
  vectors: 2,
  closedFailure: 3,
  codecs: 4,
  bypass: 5,
  reuse: 6,
  hold: 7,
  deadWorker: 8,
  noKey: 9,
  restart: 10,
  guard: 11,
  order: 12,
  parameterSets: 13,
  sendKey: 14,
  setsMemory: 15,
  delay: 16,
  afterEnd: 17,
  packetization: 18,
} as const;
export type ItemName = keyof typeof ITEMS;

export interface Verdict {
  outcome: Outcome;
  reason?: Reason;
  /** Не сошедшиеся условия — именами. */
  failed?: string[];
}
export interface Item extends Verdict {
  id: number;
  name: ItemName;
  data: unknown;
}
export interface Report {
  v: 1;
  quick: boolean;
  ok: boolean;
  /** Ни один пункт, который этот браузер проходит обычно, не пропущен, и каждая петля шла своим кодеком. */
  whole: boolean;
  /** Сколько петель пункта 4 названо и сколько из них шли тем кодеком, которым названы. */
  loops: { ran: number; named: number };
  environment: unknown;
  items: Item[];
}

export function judge(checks: Record<string, boolean>): Verdict {
  const failed = Object.keys(checks).filter((name) => !checks[name]);
  return failed.length ? { outcome: 'fail', failed } : { outcome: 'pass' };
}
export const worst = (outcomes: readonly Outcome[]): Outcome =>
  (['fail', 'pass'] as const).find((one) => outcomes.includes(one)) ?? 'skip';

/** Вердикт петли, которая названа по кодеку: `null` — чем она шла, движок не говорит. */
export function named(verdict: Verdict, same: boolean | null): Verdict {
  if (same || verdict.outcome === 'fail') return verdict;
  return { outcome: 'skip', reason: same === null ? 'no-method' : 'other-codec' };
}
/** Один вердикт на все кодеки пункта. Кодек, о котором ничего не доказано, не даёт ему сойтись. */
export function combine(results: readonly Verdict[]): Verdict {
  if (results.length === 0) return { outcome: 'skip', reason: 'no-codec' };
  const unknown = results.find(unproven);
  const [failed, passed] = (['fail', 'pass'] as const).map((outcome) =>
    results.find((one) => one.outcome === outcome),
  );
  const { outcome, reason } = failed ?? unknown ?? passed ?? results[0]!;
  return { outcome, ...(reason ? { reason } : {}) };
}

/** Счётчики одной петли; у звука показанных кадров нет — `null`. */
export interface CodecNumbers {
  framesEncoded: number | null;
  framesDecoded: number | null;
  sealed: number;
  in: number;
  opened: number;
  /** Пустые пакеты заполнения: Chromium проводит их через преобразование видео. */
  empty: number;
  /** Кадры самого медиасервера; в петле его нет. */
  sfu: number;
  /** Отдано декодеру. */
  emitted: number;
  /**
   * Повторы уже отданного. Chromium меряет канал, отправляя прежние пакеты ещё раз, и собранный из них кадр снова
   * приходит в преобразование.
   */
  repeated: number;
  auth: number;
  malformed: number;
  /** Сколько раз замерен шифр и сколько раз он занял больше 5 мс. */
  timed: number;
  slow: number;
}
/** Медленных — не больше двадцатой части: это и есть «95-й процентиль не больше 5 мс». */
export const codecChecks = (n: CodecNumbers): Record<string, boolean> => ({
  flowed: n.sealed > 0 && n.in > 0 && n.framesEncoded !== 0,
  opened: n.opened + n.empty + n.sfu + n.repeated === n.in,
  // Декодеру — только открытое ключом и то, в чём содержания нет: ни повтора, ни неоткрытого.
  only: n.emitted === n.opened + n.empty + n.sfu,
  clean: n.auth + n.malformed === 0,
  decoded: n.framesEncoded === null || (n.framesDecoded ?? 0) >= 0.95 * n.framesEncoded,
  fast: n.slow <= n.timed / 20,
});

/** Кадры, прошедшие мимо воркера, по обе стороны петли. */
export const passedBy = (flow: { sent: number; sealed: number; received: number; seen: number }) => ({
  sender: flow.sent - flow.sealed,
  receiver: flow.received - flow.seen,
});

export function median(values: readonly number[]): number | null {
  if (values.length === 0) return null;
  const sorted = values.toSorted((a, b) => a - b);
  const half = sorted.length >> 1;
  return sorted.length % 2 ? sorted[half]! : (sorted[half - 1]! + sorted[half]!) / 2;
}
/** Сколько дольше всего стоял растущий счётчик. */
export function longestPause(samples: readonly { at: number; value: number }[]): number {
  let grownAt = samples[0]?.at ?? 0;
  let longest = 0;
  samples.forEach(({ at, value }, i) => {
    longest = Math.max(longest, at - grownAt);
    if (i > 0 && value > samples[i - 1]!.value) grownAt = at;
  });
  return longest;
}

export function buildReport({
  quick,
  environment,
  items,
  loops = { ran: 0, named: 0 },
}: Pick<Report, 'quick' | 'environment' | 'items'> & Partial<Pick<Report, 'loops'>>): Report {
  const ok = worst(items.map(({ outcome }) => outcome)) === 'pass';
  const whole = loops.ran === loops.named && !items.some(unproven);
  return { v: 1, quick, ok, whole, loops, environment, items: items.toSorted((a, b) => a.id - b.id) };
}
