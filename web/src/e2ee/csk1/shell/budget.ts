import { DERIVE_MAX, type Member, type Ms } from '../state';
import type { PacketKind } from './entrance';

type Name = PacketKind | 'derive' | 'all' | 'reply' | 'replies' | 'answers' | 'asked' | 'asks';
interface Limit {
  /** Сколько подряд: сообщений, а у `derive` — поколений. */
  burst: number;
  perMinute: number;
}

/**
 * Вдвое выше пределов ядра (`csk1-wire.md` §11): честный поток не режется никогда, а лишний не занимает процессор
 * проверкой подписей. Запас ведра — четверть минутного предела.
 *
 * `derive` — предел работы по слову одной строки; его мера — поколения, выведенные вперёд. Честному отправителю его
 * хватает, а кому отказано, тот попросит ключ и получит пакетом.
 *
 * Остальные — о своих сообщениях чата (§10.4). `reply` и `replies` — ответы одному просящему: раз в секунду и не больше
 * двенадцати за любую минуту, иначе он один занял бы отвечающего собой. `asked` — свои просьбы одному: на одну меньше,
 * чем он ответит, чтобы просьба, дошедшая раньше срока, не пропала. `answers` и `asks` — ответы всем и просьбы всем:
 * вместе с запасом — ровно предел ядра, шестьдесят за любую минуту.
 */
const LIMITS: Record<Name, Limit> = {
  key: { burst: 60, perMinute: 240 },
  need: { burst: 30, perMinute: 120 },
  beat: { burst: 10, perMinute: 40 },
  derive: { burst: 2 * DERIVE_MAX, perMinute: 2 * DERIVE_MAX },
  all: { burst: 4000, perMinute: 16_000 },
  ask: { burst: 30, perMinute: 120 },
  hist: { burst: 30, perMinute: 120 },
  reply: { burst: 1, perMinute: 60 },
  replies: { burst: 6, perMinute: 6 },
  answers: { burst: 15, perMinute: 45 },
  asked: { burst: 5, perMinute: 6 },
  asks: { burst: 15, perMinute: 45 },
};
/** Как часто искать полные вёдра. */
const SWEEP_MS: Ms = 60_000;

/** Ведро: сколько осталось и на какой миг. */
interface Bucket {
  limit: Limit;
  left: number;
  at: Ms;
}

/** Пределы работы: сообщений — по строке и виду и общий на всех, вывода вперёд — по строке, своих — по строке и общий. */
export class Budget {
  private readonly limits: Record<Name, Limit>;
  private readonly all: Bucket;
  private readonly answers: Bucket;
  private readonly asks: Bucket;
  private readonly buckets = new Map<string, Bucket>();
  private sweptAt: Ms = -Infinity;

  constructor(limits: Partial<Record<Name, Limit>> = {}) {
    this.limits = { ...LIMITS, ...limits };
    this.all = full(this.limits.all, -Infinity);
    this.answers = full(this.limits.answers, -Infinity);
    this.asks = full(this.limits.asks, -Infinity);
  }

  /** Принять ли сообщение. Отказ по одному из пределов другого не тратит. */
  take(from: Member, kind: PacketKind, at: Ms): boolean {
    refill(this.all, at);
    if (this.all.left < 1 || !this.spend(from, kind, 1, at)) return false;
    this.all.left--;
    return true;
  }

  /** Вывести ли вперёд на `steps` поколений; отказ запаса не тратит. */
  derive(from: Member, steps: number, at: Ms): boolean {
    return this.spend(from, 'derive', steps, at);
  }

  /** Ответить ли просящему сейчас. Отказ по одному из пределов других не тратит. */
  answer(to: Member, at: Ms): boolean {
    return this.sending(this.answers, to, ['reply', 'replies'], at);
  }

  /** Просить ли самому его сейчас. */
  ask(to: Member, at: Ms): boolean {
    return this.sending(this.asks, to, ['asked'], at);
  }

  /** Когда его можно будет спросить: `at` — уже можно. */
  askAt(to: Member, at: Ms): Ms {
    return at + Math.max(...[this.asks, this.bucket(to, 'asked', at)].map((it) => untilOne(it, at)));
  }

  private sending(all: Bucket, to: Member, names: readonly Name[], at: Ms): boolean {
    refill(all, at);
    if (all.left < 1 || names.some((name) => this.bucket(to, name, at).left < 1)) return false;
    all.left--;
    return names.every((name) => this.spend(to, name, 1, at));
  }

  /** Сколько вёдер помнится. */
  get size(): number {
    return this.buckets.size;
  }

  /** Ведро помнится, только если из него взято. */
  private spend(from: Member, name: Name, amount: number, at: Ms): boolean {
    this.sweep(at);
    const own = this.bucket(from, name, at);
    if (own.left < amount) return false;
    own.left -= amount;
    this.buckets.set(idOf(from, name), own);
    return true;
  }

  private bucket(from: Member, name: Name, at: Ms): Bucket {
    const own = this.buckets.get(idOf(from, name)) ?? full(this.limits[name], at);
    refill(own, at);
    return own;
  }

  /** Полное ведро ничего не помнит: забытое, оно будет таким же. Строки называет ядро, и память от них не растёт. */
  private sweep(at: Ms): void {
    if (at < this.sweptAt + SWEEP_MS) return;
    this.sweptAt = at;
    for (const [id, bucket] of this.buckets) {
      refill(bucket, at);
      if (bucket.left >= bucket.limit.burst) this.buckets.delete(id);
    }
  }
}

const idOf = (from: Member, name: Name) => `${name} ${from}`;
const full = (limit: Limit, at: Ms): Bucket => ({ limit, left: limit.burst, at });

function refill(bucket: Bucket, at: Ms): void {
  const { limit, left } = bucket;
  if (at > bucket.at)
    bucket.left = Math.min(limit.burst, left + ((at - bucket.at) * limit.perMinute) / 60_000);
  bucket.at = Math.max(bucket.at, at);
}

/** Сколько ждать, пока в ведре наберётся на одно. */
function untilOne(bucket: Bucket, at: Ms): Ms {
  refill(bucket, at);
  return Math.ceil((Math.max(0, 1 - bucket.left) * 60_000) / bucket.limit.perMinute);
}
