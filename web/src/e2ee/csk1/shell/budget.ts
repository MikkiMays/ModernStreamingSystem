import { DERIVE_MAX, type Member, type Ms } from '../state';
import type { PacketKind } from './entrance';

type Name = PacketKind | 'derive' | 'all';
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
 */
const LIMITS: Record<Name, Limit> = {
  key: { burst: 60, perMinute: 240 },
  need: { burst: 30, perMinute: 120 },
  beat: { burst: 10, perMinute: 40 },
  derive: { burst: 2 * DERIVE_MAX, perMinute: 2 * DERIVE_MAX },
  all: { burst: 4000, perMinute: 16_000 },
};
/** Как часто искать полные вёдра. */
const SWEEP_MS: Ms = 60_000;

/** Ведро: сколько осталось и на какой миг. */
interface Bucket {
  limit: Limit;
  left: number;
  at: Ms;
}

/** Пределы работы: сообщений — по строке и виду и общий на всех, вывода вперёд — по строке. */
export class Budget {
  private readonly limits: Record<Name, Limit>;
  private readonly all: Bucket;
  private readonly buckets = new Map<string, Bucket>();
  private sweptAt: Ms = -Infinity;

  constructor(limits: Partial<Record<Name, Limit>> = {}) {
    this.limits = { ...LIMITS, ...limits };
    this.all = full(this.limits.all, -Infinity);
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

  /** Сколько вёдер помнится. */
  get size(): number {
    return this.buckets.size;
  }

  /** Ведро помнится, только если из него взято. */
  private spend(from: Member, name: Name, amount: number, at: Ms): boolean {
    this.sweep(at);
    const id = `${name} ${from}`;
    const own = this.buckets.get(id) ?? full(this.limits[name], at);
    refill(own, at);
    if (own.left < amount) return false;
    own.left -= amount;
    this.buckets.set(id, own);
    return true;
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

const full = (limit: Limit, at: Ms): Bucket => ({ limit, left: limit.burst, at });

function refill(bucket: Bucket, at: Ms): void {
  const { limit, left } = bucket;
  if (at > bucket.at)
    bucket.left = Math.min(limit.burst, left + ((at - bucket.at) * limit.perMinute) / 60_000);
  bucket.at = Math.max(bucket.at, at);
}
