import type { Ms } from '../types';

interface Event {
  at: Ms;
  order: number;
  action: () => void;
}

/**
 * Виртуальные часы и очередь событий с зерном. Равные миги исполняются в порядке постановки, поэтому прогон целиком
 * определён своим зерном.
 */
export class World {
  now: Ms = 1_000_000;
  private order = 0;
  /** Двоичная куча: сверху — самое раннее. */
  private readonly heap: Event[] = [];
  private state: number;

  constructor(seed: number) {
    this.state = seed * 7919;
  }

  /** mulberry32. */
  random(): number {
    this.state = (this.state + 0x6d2b79f5) | 0;
    let t = Math.imul(this.state ^ (this.state >>> 15), 1 | this.state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32;
  }

  below(limit: number): number {
    return this.random() * limit;
  }

  after(delay: Ms, action: () => void): void {
    this.at(this.now + delay, action);
  }

  at(at: Ms, action: () => void): void {
    const event = { at: Math.max(at, this.now), order: this.order++, action };
    let index = this.heap.push(event) - 1;
    while (index > 0) {
      const parent = (index - 1) >> 1;
      if (!earlier(event, this.heap[parent]!)) break;
      this.heap[index] = this.heap[parent]!;
      index = parent;
    }
    this.heap[index] = event;
  }

  run(duration: Ms): void {
    const until = this.now + duration;
    while (this.heap[0] && this.heap[0].at <= until) {
      const event = this.pop();
      this.now = event.at;
      event.action();
    }
    this.now = until;
  }

  private pop(): Event {
    const top = this.heap[0]!;
    const last = this.heap.pop()!;
    if (!this.heap.length) return top;
    let index = 0;
    for (;;) {
      let child = 2 * index + 1;
      if (child >= this.heap.length) break;
      if (child + 1 < this.heap.length && earlier(this.heap[child + 1]!, this.heap[child]!)) child++;
      if (!earlier(this.heap[child]!, last)) break;
      this.heap[index] = this.heap[child]!;
      index = child;
    }
    this.heap[index] = last;
    return top;
  }
}

function earlier(a: Event, b: Event): boolean {
  return a.at < b.at || (a.at === b.at && a.order < b.order);
}
