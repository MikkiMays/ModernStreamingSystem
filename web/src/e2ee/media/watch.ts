import type { Media } from './pipes';
import type { Row } from './reports';

/**
 * Сторожа медиа-слоя: чистые правила над снимками счётчиков. Таймеров, соединений и воркера здесь нет — снимки снимает
 * `host.ts`.
 */

/** Прошло через конец по счётчикам движка. Счётчика, которого движок не ведёт, здесь нет. */
export interface Flow {
  frames?: number;
  packets?: number;
  bytes?: number;
}
/** Что насчитал воркер: кадров увидел — и отдал движку непустых. Конца у него нет — `seen` меньше нуля. */
export interface Counts {
  seen: number;
  handed: number;
}

/** Столько ещё не тревога: движок считает кадр раньше, чем тот доходит до воркера. */
const LIMIT = { frames: 3, packets: 20 } as const;

/**
 * На сколько выросли разом все счётчики: повторы и заполнение растят пакеты, но не кадры и не байты. Упавший, пропавший и
 * только что появившийся счётчик — уже другой поток: `null`, счёт заново.
 */
function growth(from: Flow, to: Flow): number | null {
  const names = Object.keys({ ...from, ...to }) as (keyof Flow)[];
  if (names.length === 0) return 0;
  const grown = Math.min(...names.map((name) => (to[name] ?? -1) - (from[name] ?? Infinity)));
  return grown < 0 ? null : grown;
}

/**
 * Не идёт ли медиа одного конца мимо воркера. Судят по сумме, а не по интервалу: сколько бы ни длилось и как бы медленно
 * ни шло, счёт начинается там, где воркер насчитал своё последнее, и сам не сбрасывается.
 *
 * Правил два. Общее: конец работает, а воркер с тех пор не видел ни кадра. Точное — у приёмника видео, где движок считает
 * кадры уже после преобразования: вошедших в декодер не больше, чем воркер отдал. Оно видит и чужое вперемешку со
 * своим. У отправителей точного нет: кадры видео движок считает до преобразования, а пакеты звука — вместе с
 * заполнением.
 */
export class FlowWatch {
  /** Наибольшее расхождение за всё время; у честного конца это запас до тревоги. */
  largest = 0;
  private readonly exact: boolean;
  /** Снимок, с которого воркер молчит. */
  private still: { flow: Flow; seen: number } | null = null;
  /** Начало точного счёта. Преобразование стоит раньше первого кадра, поэтому у нового конца это ноль. */
  private base: { frames: number; handed: number } | null = { frames: 0, handed: 0 };
  private frames = 0;

  constructor(exact: boolean) {
    this.exact = exact;
  }

  /** Новый воркер или новая привязка: с прежними числами сравнивать нечего. */
  reset(): void {
    this.still = this.base = null;
  }

  /**
   * Снимок: воркер спрошен до движка и после. Начало счёта — по первому ответу, приговор — по второму: кадр, прошедший
   * между вопросами, обязан быть засчитан — иначе честного человека снимут с публикации.
   */
  judge(flow: Flow, before: Counts, after: Counts): number {
    const missed = Math.max(
      this.silent(flow, before, after),
      this.exact ? this.extra(flow, before, after) : 0,
    );
    this.largest = Math.max(this.largest, missed);
    return missed > (flow.frames === undefined ? LIMIT.packets : LIMIT.frames) ? missed : 0;
  }

  private silent(flow: Flow, before: Counts, after: Counts): number {
    const missed = this.still?.seen === after.seen ? growth(this.still.flow, flow) : null;
    if (missed === null) this.still = { flow, seen: before.seen };
    return missed ?? 0;
  }

  private extra({ frames }: Flow, before: Counts, after: Counts): number {
    if ((frames ?? 0) < this.frames) this.base = null;
    this.frames = frames ?? 0;
    if (frames === undefined) return 0;
    this.base ??= { frames, handed: before.handed };
    return frames - this.base.frames - (after.handed - this.base.handed);
  }
}

const number = (value: unknown) => Number(value) || 0;

/**
 * Что прошло через конец. У приёмника видео — кадры, вошедшие в буфер декодера: их движок считает после преобразования,
 * и запас буфера в этом счёте уже учтён. У звука такого счётчика нет: буфер выдаёт сэмплы и без пакетов.
 */
export function flowOf(role: 'send' | 'receive', media: Media, rows: readonly Row[]): Flow {
  const flow: Flow = {};
  const sum = (name: keyof Flow, counter: string, repeated?: string) => {
    if (!rows.some((row) => counter in row)) return;
    flow[name] = rows.reduce((all, row) => all + number(row[counter]) - number(repeated && row[repeated]), 0);
  };
  if (role === 'send') {
    sum('packets', 'packetsSent', 'retransmittedPacketsSent');
    sum('bytes', 'bytesSent', 'retransmittedBytesSent');
    if (media === 'video') sum('frames', 'framesEncoded');
  } else if (media === 'audio') {
    sum('packets', 'packetsReceived');
    sum('bytes', 'bytesReceived');
  } else sum('frames', rows.some((row) => 'framesReceived' in row) ? 'framesReceived' : 'framesDecoded');
  return flow;
}

/** Показано декодером. */
export const decodedOf = (rows: readonly Row[]) =>
  rows.reduce((all, { framesDecoded }) => all + number(framesDecoded), 0);

export interface StartOptions {
  stallMs?: number;
  repeatMs?: number;
  limit?: number;
  windowMs?: number;
}
/** Рост в стольких снимках подряд — видео пошло. */
const STREAK = 3;

/**
 * Старт одной привязки видеоприёмника: единицы декодеру идут, а показанное стоит (`cfe1-wire.md` §6.9). Движок, получив
 * от медиасервера заполнение раньше, чем первый ключевой кадр вышел из преобразования, перестаёт принимать дельты за
 * ним — помогает только новый ключевой кадр, и просить его надо самим.
 */
export class StartWatch {
  private readonly stallMs: number;
  private readonly repeatMs: number;
  private readonly limit: number;
  private readonly windowMs: number;
  private startedAt: number | null = null;
  private decoded = 0;
  /** Последний рост показанного и сколько к тому снимку было отдано декодеру. */
  private grownAt = 0;
  private emittedThen = 0;
  /** Отдано декодеру к прошлому снимку: единице, отданной только что, на показ нужно время. */
  private emittedBefore = 0;
  private streak = 0;
  private stalled = false;
  private askedAt = 0;
  private asked = 0;
  private stallCount = 0;

  constructor({ stallMs = 1000, repeatMs = 2000, limit = 3, windowMs = 10_000 }: StartOptions = {}) {
    this.stallMs = stallMs;
    this.repeatMs = repeatMs;
    this.limit = limit;
    this.windowMs = windowMs;
  }

  get requests(): number {
    return this.asked;
  }
  /** Сколько раз видео вставало. */
  get stalls(): number {
    return this.stallCount;
  }

  /** Снимок: `emitted` — единиц отдано декодеру, `decoded` — показано; декодер опрошен позже воркера. */
  sample(at: number, emitted: number, decoded: number): 'wait' | 'request' | 'done' {
    const before = this.emittedBefore;
    this.emittedBefore = emitted;
    if (this.startedAt === null) {
      this.startedAt = at;
      this.grown(at, emitted, decoded);
      return 'wait';
    }
    if (decoded !== this.decoded) {
      this.grown(at, emitted, decoded);
      if (++this.streak >= STREAK) return 'done';
    } else this.streak = 0;
    if (at - this.startedAt >= this.windowMs) return 'done';

    const rested = at - this.askedAt >= this.repeatMs;
    if (this.asked >= this.limit) return rested ? 'done' : 'wait';
    const stalled = at - this.grownAt >= this.stallMs && before > this.emittedThen;
    if (stalled && !this.stalled) this.stallCount++;
    this.stalled = stalled;
    if (!stalled || (this.asked > 0 && !rested)) return 'wait';
    this.askedAt = at;
    this.asked++;
    return 'request';
  }

  /** Счётчик упал — началась новая секция: это тоже рост, с нового числа. */
  private grown(at: number, emitted: number, decoded: number) {
    this.decoded = decoded;
    this.grownAt = at;
    this.emittedThen = emitted;
  }
}
