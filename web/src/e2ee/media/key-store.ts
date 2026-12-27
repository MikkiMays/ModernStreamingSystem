import { equal, own, type Bytes } from '../cfe1/bytes';
import { comparePairs, type Kind, type Pair } from '../cfe1/core';
import type { FromWorker, KeyTerm, KeyTimes, OrderFloor, ToWorker } from './messages';

/**
 * Что страница помнит о ключах приёма ради нового воркера. Прежний умирает вместе с окнами повтора, и всё, что могло
 * быть сыграно до его смерти, второй раз играть нельзя: границы здесь только растут.
 *
 * Байты ключей — свои копии; ключ, который больше не нужен, затирается, а не забывается.
 */

/** Сколько снятых поколений отправителя помнят свою вершину — столько же, сколько в модуле формата. */
const REMOVED_MEMORY = 64;

interface Stored {
  /** Нет — о ключе известны только пометки: они вправе прийти раньше него. */
  key: Bytes | null;
  /** Наибольшее из границы, с которой ключ ставили, и всех известных вершин его окна. */
  floor: number;
  silent: boolean;
  times: KeyTimes;
}
interface Sender {
  keys: Map<number, Stored>;
  /** Снятые поколения → вершины их окон. */
  removed: Map<number, number>;
  /** Наибольшее забытое из снятых. */
  forgotten: number;
  /** Ключи, у которых кончился счёт отказов: заново они не ставятся. */
  exhausted: Set<number>;
  floors: Map<Kind, Pair>;
}
type ReceiveKeyMessage = Extract<ToWorker, { t: 'receive-key' }>;

export class KeyStore {
  private readonly senders = new Map<string, Sender>();

  private sender(identity: string): Sender {
    let sender = this.senders.get(identity);
    if (!sender) {
      sender = {
        keys: new Map(),
        removed: new Map(),
        forgotten: -1,
        exhausted: new Set(),
        floors: new Map(),
      };
      this.senders.set(identity, sender);
    }
    return sender;
  }

  private stored(identity: string, generation: number): Stored {
    const { keys } = this.sender(identity);
    let stored = keys.get(generation);
    if (!stored) {
      stored = { key: null, floor: -1, silent: false, times: { silentAt: null, dropAt: null } };
      keys.set(generation, stored);
    }
    return stored;
  }

  /** Сообщение воркеру; `null` — ставить нельзя: ключ отключён, забыт среди снятых или под поколением стоит другой. */
  add(identity: string, generation: number, key: Uint8Array): ReceiveKeyMessage | null {
    const { removed, exhausted, forgotten } = this.sender(identity);
    if (exhausted.has(generation) || generation <= forgotten) return null;
    const stored = this.stored(identity, generation);
    if (stored.key && !equal(stored.key, key)) return null;
    stored.key ??= own(key);
    stored.floor = Math.max(stored.floor, removed.get(generation) ?? -1);
    removed.delete(generation);
    return message(identity, generation, stored, stored.key);
  }

  silence(identity: string, generation: number, silent: boolean): void {
    this.stored(identity, generation).silent = silent;
  }
  schedule(identity: string, generation: number, times: KeyTimes): void {
    this.stored(identity, generation).times = times;
  }

  /** Ключ снят: байты затёрты, вершина помнится. */
  remove(identity: string, generation: number): void {
    const sender = this.senders.get(identity);
    const stored = sender?.keys.get(generation);
    if (!sender || !stored) return;
    this.drop(identity, generation);
    if (!stored.key) return;
    sender.removed.set(generation, stored.floor);
    if (sender.removed.size <= REMOVED_MEMORY) return;
    const smallest = Math.min(...sender.removed.keys());
    sender.removed.delete(smallest);
    sender.forgotten = Math.max(sender.forgotten, smallest);
  }

  /** Ключ затёрт и забыт; вершины после него нет — он и не действовал. */
  drop(identity: string, generation: number): void {
    const keys = this.senders.get(identity)?.keys;
    keys?.get(generation)?.key?.fill(0);
    keys?.delete(generation);
  }

  exhaust(identity: string, generation: number): void {
    this.drop(identity, generation);
    this.sender(identity).exhausted.add(generation);
  }

  /** Вершины и границы от воркера. Меньше известного — не новость. */
  raise({ tops, floors }: Pick<Extract<FromWorker, { t: 'tops' }>, 'tops' | 'floors'>): void {
    for (const { identity, generation, top } of tops) {
      const { keys, removed } = this.sender(identity);
      const stored = keys.get(generation);
      if (stored) stored.floor = Math.max(stored.floor, top);
      else if (removed.has(generation)) removed.set(generation, Math.max(removed.get(generation)!, top));
    }
    for (const { identity, kind, generation, counter } of floors) {
      const pairs = this.sender(identity).floors;
      const known = pairs.get(kind);
      const pair = { generation, counter };
      if (!known || comparePairs(pair, known) > 0) pairs.set(kind, pair);
    }
  }

  /** Срок снятия исполняет воркер; страница по тем же часам затирает свою копию. */
  prune(now: number): void {
    for (const [identity, { keys }] of this.senders)
      for (const [generation, { times }] of [...keys])
        if (times.dropAt !== null && !(now < times.dropAt)) this.remove(identity, generation);
  }

  forget(identity: string): void {
    const generations = [...(this.senders.get(identity)?.keys.keys() ?? [])];
    for (const generation of generations) this.drop(identity, generation);
    this.senders.delete(identity);
  }
  clear(): void {
    for (const identity of [...this.senders.keys()]) this.forget(identity);
  }

  floors(): OrderFloor[] {
    return [...this.senders].flatMap(([identity, { floors }]) =>
      [...floors].map(([kind, pair]) => ({ identity, kind, ...pair })),
    );
  }
  /** Сроки ключей — по часам страницы. */
  terms(): KeyTerm[] {
    return [...this.senders].flatMap(([identity, { keys }]) =>
      [...keys].flatMap(([generation, { times }]) =>
        times.silentAt !== null || times.dropAt !== null ? [{ identity, generation, ...times }] : [],
      ),
    );
  }
  /** Ключи новому воркеру; сроки придут к нему отдельно и раньше, чем он откроет первый кадр. */
  replay(): ToWorker[] {
    const messages: ToWorker[] = [];
    for (const [identity, { keys }] of this.senders)
      for (const [generation, stored] of keys)
        if (stored.key) messages.push(message(identity, generation, stored, stored.key));
        else if (stored.silent) messages.push({ t: 'silence-key', identity, generation, silent: true });
    return messages;
  }
}

const message = (
  identity: string,
  generation: number,
  { floor, silent }: Stored,
  key: Bytes,
): ReceiveKeyMessage => ({
  t: 'receive-key',
  identity,
  generation,
  key,
  ...(floor >= 0 && { floor }),
  ...(silent && { silent }),
});
