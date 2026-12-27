import type { Ms } from './types';

interface Entry {
  key: string;
  at: Ms;
  order: number;
}

/**
 * Таблица внутренних сроков. Будильников у модуля нет: сроки исполняются при следующем входе, по одному и по порядку,
 * каждый — в свой миг (§12, «Производный срок считается от мига, когда событие должно было наступить»).
 *
 * Внутри — двоичная куча с ленивым снятием: заменённый и снятый срок остаётся в куче мёртвой записью, пока не
 * всплывёт или пока мёртвых не станет больше живых.
 */
export class Timers {
  private readonly live = new Map<string, Entry>();
  private heap: Entry[] = [];
  private order = 0;

  /** Поставить срок ключа; прежний срок того же ключа заменяется. */
  set(key: string, at: Ms): void {
    const entry = { key, at, order: this.order++ };
    this.live.set(key, entry);
    if (this.heap.length > 2 * this.live.size + 64) {
      this.heap = [...this.live.values()].sort((a, b) => (before(a, b) ? -1 : 1));
      return;
    }
    this.push(entry);
  }

  clear(key: string): void {
    this.live.delete(key);
  }

  /** Снять все сроки: машина остановлена. */
  reset(): void {
    this.live.clear();
    this.heap = [];
  }

  at(key: string): Ms | null {
    return this.live.get(key)?.at ?? null;
  }

  /** Ближайший срок. */
  next(): Ms | null {
    return this.top()?.at ?? null;
  }

  /** Снять самый ранний срок не позже `upTo`; при равенстве — поставленный раньше. */
  pop(upTo: Ms): { key: string; at: Ms } | null {
    const first = this.top();
    if (!first || first.at > upTo) return null;
    this.shift();
    this.live.delete(first.key);
    return { key: first.key, at: first.at };
  }

  /** Живых сроков и записей в куче — для проверки, что память не растёт. */
  get size(): { live: number; stored: number } {
    return { live: this.live.size, stored: this.heap.length };
  }

  private top(): Entry | null {
    for (let first = this.heap[0]; first; first = this.heap[0]) {
      if (this.live.get(first.key) === first) return first;
      this.shift();
    }
    return null;
  }

  private push(entry: Entry): void {
    const { heap } = this;
    let at = heap.length;
    heap.push(entry);
    while (at > 0) {
      const parent = (at - 1) >> 1;
      if (!before(entry, heap[parent]!)) break;
      heap[at] = heap[parent]!;
      at = parent;
    }
    heap[at] = entry;
  }

  private shift(): void {
    const { heap } = this;
    const last = heap.pop();
    if (!last || !heap.length) return;
    let at = 0;
    for (;;) {
      let child = 2 * at + 1;
      if (child >= heap.length) break;
      if (child + 1 < heap.length && before(heap[child + 1]!, heap[child]!)) child++;
      if (!before(heap[child]!, last)) break;
      heap[at] = heap[child]!;
      at = child;
    }
    heap[at] = last;
  }
}

function before(a: Entry, b: Entry): boolean {
  return a.at < b.at || (a.at === b.at && a.order < b.order);
}
