import type { Media, Timing } from '../media/pipes';

/** Зачёт самопроверки: числа на входе, решение на выходе. Ни WebRTC, ни экрана здесь нет. */

export type Outcome = 'pass' | 'fail' | 'skip';
export type Reason =
  /** Нет `RTCPeerConnection` или преобразования кадров. */
  | 'no-api'
  /** Преобразование есть, но прежнее: воркер к нему не привязан, и проверять про него нечего. */
  | 'old-api'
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
  /** Кадр пришёл без имени кодека: такой шифр не берёт, и без новой версии браузера медиа не будет. */
  | 'unnamed'
  /** Движок пропустил кадры мимо преобразования, воркер которого не работает. */
  | 'open-before-start'
  | 'error';
/** Чего в браузере нет вовсе: пропуск по такой причине ничего не скрывает. По любой другой пункт обычно проходит. */
const ABSENT: readonly (Reason | undefined)[] = [
  'no-api',
  'old-api',
  'no-codec',
  'no-method',
  'open-without-transform',
];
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
  naming: 19,
  gap: 20,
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
  /** Вторая — с ценой шифра, пунктами 19 и 20 и полным описанием устройства. */
  v: 2;
  quick: boolean;
  ok: boolean;
  /** Ни один пункт, который этот браузер проходит обычно, не пропущен, и каждая петля шла своим кодеком. */
  whole: boolean;
  /** Сколько петель пункта 4 названо и сколько из них шли тем кодеком, которым названы. */
  loops: { ran: number; named: number };
  cost: Record<Side, Record<Media, Cost>>;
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

/** Кадры одного конца петли: сколько их дал движок и сколько из них не назвали свой кодек. */
export interface Names {
  frames: number;
  unnamed: number;
}
/** Все концы петли. Безымянный кадр — провал, сколько бы ни было названных: шифр выбросит именно его. */
export function naming(ends: readonly Names[]): Verdict {
  if (ends.some(({ unnamed }) => unnamed > 0)) return { outcome: 'fail', reason: 'unnamed' };
  const seen = ends.length > 0 && ends.every(({ frames }) => frames > 0);
  return seen ? { outcome: 'pass' } : { outcome: 'skip', reason: 'not-seen' };
}

/** Что вышло за преобразование, которое обязано было не выпустить ничего: любое число здесь — утечка. */
export type Passed = Record<Media, Record<string, number>>;
/** Случай пункта 20: чей конец и что с его воркером. */
export interface GapCase {
  end: 'send' | 'receive';
  worker: 'loading' | 'dead';
  /** Сколько кадрам было куда идти, пока воркер не работал, мс; `null` — до этого не дошло. */
  roomMs: number | null;
  passed: Passed | null;
  /** Движок не дал преобразования на таком воркере — имя его ошибки. Конец остался несоединённым. */
  refused?: string;
  error?: string;
}
/** Меньше этого не судят: первые кадры могли ещё не дойти. */
const ROOM_MS = 200;
/**
 * Считают за преобразованием. Отправителя — по тому, что дошло до другой стороны: свои кадры он считает ещё до него.
 * Приёмника — по тому, что досталось декодеру: пакеты доходят и до закрытого.
 */
export function passedGap(end: GapCase['end'], { video, audio }: Record<Media, Counters>): Passed {
  return end === 'send'
    ? {
        video: { bytes: video.bytesReceived ?? 0, frames: video.framesReceived ?? 0 },
        audio: { bytes: audio.bytesReceived ?? 0, packets: audio.packetsReceived ?? 0 },
      }
    : {
        video: { frames: video.framesDecoded ?? 0 },
        audio: { samples: audio.jitterBufferEmittedCount ?? 0 },
      };
}
type Counters = Partial<Record<string, number>>;
/** `control` — то же соединение без преобразований: тишина что-то значит, только если рядом шло всё. */
export function gap(control: Record<GapCase['end'], Passed>, cases: readonly GapCase[]): Verdict {
  const numbers = ({ video, audio }: Passed) => [...Object.values(video), ...Object.values(audio)];
  if (cases.some(({ passed }) => passed && numbers(passed).some((n) => n > 0)))
    return { outcome: 'fail', reason: 'open-before-start' };
  if (cases.some(({ error }) => error !== undefined)) return { outcome: 'fail', reason: 'error' };
  const flowed = [control.send, control.receive].every((one) => numbers(one).every((n) => n > 0));
  const shown = cases.every(({ refused, roomMs }) => refused !== undefined || (roomMs ?? 0) >= ROOM_MS);
  return flowed && shown ? { outcome: 'pass' } : { outcome: 'skip', reason: 'not-seen' };
}

/** `seal` — шифрование у отправителя, `open` — расшифровка у приёмника. */
export type Side = 'seal' | 'open';
/** Во что шифр обошёлся: кадров, мс на кадр в среднем и дольше всего, и сколько заняли больше 5 мс. */
export interface Cost {
  frames: number;
  meanMs: number | null;
  maxMs: number | null;
  slow: number;
}
export type Timings = Record<Side, Record<Media, Timing[]>>;
export const noTimings = (): Timings => ({
  seal: { video: [], audio: [] },
  open: { video: [], audio: [] },
});
const thousandths = (ms: number) => Math.round(ms * 1000) / 1000;
/** Замеры нескольких петель вместе. Кадров не было — среднего нет. */
export function cost(timings: readonly Timing[]): Cost {
  const total = (name: 'sum' | 'count' | 'slow') => timings.reduce((sum, one) => sum + one[name], 0);
  const frames = total('count');
  return {
    frames,
    meanMs: frames ? thousandths(total('sum') / frames) : null,
    maxMs: frames ? thousandths(Math.max(...timings.map(({ max }) => max))) : null,
    slow: total('slow'),
  };
}

export function median(values: readonly number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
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
  timings = noTimings(),
}: Pick<Report, 'quick' | 'environment' | 'items'> &
  Partial<Pick<Report, 'loops'>> & { timings?: Timings }): Report {
  const ok = worst(items.map(({ outcome }) => outcome)) === 'pass';
  const whole = loops.ran === loops.named && !items.some(unproven);
  const of = ({ video, audio }: Timings[Side]) => ({ video: cost(video), audio: cost(audio) });
  return {
    v: 2,
    quick,
    ok,
    whole,
    loops,
    cost: { seal: of(timings.seal), open: of(timings.open) },
    environment,
    // Не `toSorted`: его нет в старых браузерах, а их отчёт нужен не меньше.
    items: [...items].sort((a, b) => a.id - b.id),
  };
}
