import { setImmediate } from 'node:timers/promises';
import type { Member, Ms } from '../state';
import type { Env, MediaEvent, MediaPort, PostCommand, PostResult, Transport, TransportEvent } from './ports';

/**
 * Только для тестов: подставные порты сеанса и часы, которые идут по слову теста.
 *
 * Настоящего времени здесь нет нигде: криптография занимает его сколько занимает, а часы стоят, пока она не кончится.
 */

interface Timer {
  at: Ms;
  cancelled: boolean;
  fire: () => void;
}

/** Кого часы ждут, прежде чем идти дальше: очередь сеанса, работа порта. */
export interface Worker {
  readonly busy: boolean;
  idle(): Promise<void>;
}

export class FakeClock {
  now: Ms = 1_000_000;
  private readonly timers: Timer[] = [];
  private readonly workers = new Set<Worker>();

  timer(at: Ms, fire: () => void): () => void {
    const timer = { at: Math.max(at, this.now), cancelled: false, fire };
    let [low, high] = [0, this.timers.length];
    while (low < high) {
      const middle = (low + high) >> 1;
      if (this.timers[middle]!.at <= timer.at) low = middle + 1;
      else high = middle;
    }
    this.timers.splice(low, 0, timer);
    return () => {
      timer.cancelled = true;
      const index = this.timers.indexOf(timer);
      if (index >= 0) this.timers.splice(index, 1);
    };
  }

  /** Сроки взведённых таймеров, по возрастанию. */
  get pending(): Ms[] {
    return this.timers.map(({ at }) => at);
  }

  watch(worker: Worker): () => void {
    this.workers.add(worker);
    return () => this.workers.delete(worker);
  }

  /** Дождаться, пока все, за кем следят часы, кончат работу, — и работу, которую они дали друг другу. */
  async settle(): Promise<void> {
    for (;;) {
      // Ответы портов — обещания: их продолжения ставят задания в очередь микрозадачами.
      await setImmediate();
      const busy = [...this.workers].filter((worker) => worker.busy);
      if (!busy.length) return;
      await Promise.all(busy.map((worker) => worker.idle()));
    }
  }

  /**
   * Прожить `ms`: таймеры — по порядку сроков, и прежде чем время пойдёт дальше, все работы доделаны до конца. Таймеры
   * одного мига срабатывают подряд: работа, которую они дали, в этот миг и идёт.
   */
  async advance(ms: Ms): Promise<void> {
    const until = this.now + ms;
    await this.settle();
    while (this.timers[0] && this.timers[0].at <= until) {
      this.now = Math.max(this.now, this.timers[0].at);
      const later = this.timers.findIndex(({ at }) => at > this.now);
      const due = this.timers.splice(0, later < 0 ? this.timers.length : later);
      for (const timer of due) {
        // Снятый соседом по мигу уже не срабатывает.
        if (!timer.cancelled) timer.fire();
      }
      await this.settle();
    }
    // Тест вправе двигать часы и сам, посреди работы: назад они не идут.
    this.now = Math.max(this.now, until);
  }
}

/** Блокировки одного «браузера»: сеансы с общим набором делят их, как вкладки. */
export type Locks = Set<string>;

export class FakeEnv implements Env {
  /** Что просили у порта случайности: копии, по порядку. */
  readonly drawn: Uint8Array[] = [];
  private state: number;

  constructor(
    seed = 1,
    readonly clock = new FakeClock(),
    readonly locks: Locks | null = new Set<string>(),
  ) {
    this.state = seed >>> 0;
  }

  now(): Ms {
    return this.clock.now;
  }

  /** mulberry32: один и тот же поток на одно и то же зерно. */
  random(length: number): Uint8Array {
    const bytes = Uint8Array.from({ length }, () => {
      this.state = (this.state + 0x6d2b79f5) >>> 0;
      let t = this.state;
      t = Math.imul(t ^ (t >>> 15), t | 1);
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
      return (t ^ (t >>> 14)) & 0xff;
    });
    this.drawn.push(bytes.slice());
    return bytes;
  }

  timer(at: Ms, fire: () => void): () => void {
    return this.clock.timer(at, fire);
  }

  async lock(name: string): Promise<(() => void) | null | 'unsupported'> {
    const { locks } = this;
    if (!locks) return 'unsupported';
    if (locks.has(name)) return null;
    locks.add(name);
    return () => void locks.delete(name);
  }

  advance(ms: Ms): Promise<void> {
    return this.clock.advance(ms);
  }
}

/** Транспорт под рукой теста: команды и чтения записаны, ответы даёт тест, события — тоже. */
export class FakeTransport implements Transport {
  readonly posted: { command: PostCommand; answer(result: PostResult): void }[] = [];
  readonly reads: {
    members: readonly Member[];
    answer(cards: { member: Member; card: Uint8Array }[] | null): void;
  }[] = [];
  snapshotReads = 0;
  /** Чем отвечать сразу; `null` — ждать слова теста. */
  auto: ((command: PostCommand) => PostResult) | null = null;
  /** Что отдать при подписке. */
  greeting: TransportEvent[] = [];
  private readonly listeners = new Set<(event: TransportEvent) => void>();

  post(command: PostCommand): Promise<PostResult> {
    if (this.auto) {
      this.posted.push({ command, answer: () => {} });
      return Promise.resolve(this.auto(command));
    }
    return new Promise((answer) => this.posted.push({ command, answer }));
  }

  readCards(members: readonly Member[]): Promise<{ member: Member; card: Uint8Array }[] | null> {
    return new Promise((answer) => this.reads.push({ members, answer }));
  }

  readSnapshot(): void {
    this.snapshotReads++;
  }

  subscribe(listener: (event: TransportEvent) => void): () => void {
    this.listeners.add(listener);
    for (const event of this.greeting) listener(event);
    return () => void this.listeners.delete(listener);
  }

  get subscribed(): number {
    return this.listeners.size;
  }

  emit(event: TransportEvent): void {
    for (const listener of [...this.listeners]) listener(event);
  }

  /** Команды вида, по порядку. */
  commands(kind: PostCommand['kind']): PostCommand[] {
    return this.posted.filter(({ command }) => command.kind === kind).map(({ command }) => command);
  }
}

type MediaCall = [name: Exclude<keyof MediaPort, 'subscribe'>, ...args: unknown[]];

/**
 * Слой медиа под рукой теста. Ведёт себя как настоящий в том, на что оболочка опирается: берёт копию ключа в миг
 * вызова, ключ из одних нулей не принимает, поколение не больше отданного и прежние байты — отказ.
 */
export class FakeMedia implements MediaPort {
  /** Вызовы по порядку, без самих ключей. */
  readonly calls: MediaCall[] = [];
  /** Копии отданных ключей: `send g`, `member g`. */
  readonly keys = new Map<string, Uint8Array>();
  private readonly listeners = new Set<(event: MediaEvent) => void>();
  private readonly broken = new Set<MediaCall[0]>();
  private newest = 0;
  private answer: ReturnType<MediaPort['setSendKey']> | null = null;

  /** Что ответит следующий `setSendKey`. */
  answerSendKey(result: ReturnType<MediaPort['setSendKey']>): void {
    this.answer = result;
  }

  /** Метод с этого мига бросает. */
  breakDown(name: MediaCall[0]): void {
    this.broken.add(name);
  }

  setSendKey(generation: number, key: Uint8Array): ReturnType<MediaPort['setSendKey']> {
    this.record(['setSendKey', generation]);
    const copy = copied(key);
    const { answer } = this;
    this.answer = null;
    if (answer === 'off') return 'off';
    if (answer === 'old' || generation <= this.newest) return 'old';
    const used = [...this.keys].some(([slot, bytes]) => slot.startsWith('send ') && same(bytes, copy));
    if (answer === 'reused' || used) return 'reused';
    this.newest = generation;
    this.keys.set(`send ${generation}`, copy);
    return 'sent';
  }

  expireSendKeys(upTo: number, at: Ms): void {
    this.record(['expireSendKeys', upTo, at]);
  }

  requestKeyFrame(): void {
    this.record(['requestKeyFrame']);
  }

  setPublish(allowed: boolean): void {
    this.record(['setPublish', allowed]);
  }

  addReceiveKey(member: Member, generation: number, key: Uint8Array): void {
    this.record(['addReceiveKey', member, generation]);
    this.keys.set(`${member} ${generation}`, copied(key));
  }

  setReceiveKeyTimes(
    member: Member,
    generation: number,
    times: { silentAt: Ms | null; dropAt: Ms | null },
  ): void {
    this.record(['setReceiveKeyTimes', member, generation, times]);
  }

  removeReceiveKey(member: Member, generation: number): void {
    this.record(['removeReceiveKey', member, generation]);
  }

  forget(member: Member): void {
    this.record(['forget', member]);
  }

  subscribe(listener: (event: MediaEvent) => void): () => void {
    this.listeners.add(listener);
    return () => void this.listeners.delete(listener);
  }

  get subscribed(): number {
    return this.listeners.size;
  }

  emit(event: MediaEvent): void {
    for (const listener of [...this.listeners]) listener(event);
  }

  /** Вызовы метода, по порядку. */
  of(name: MediaCall[0]): unknown[][] {
    return this.calls.filter(([called]) => called === name).map(([, ...args]) => args);
  }

  private record(call: MediaCall): void {
    this.calls.push(call);
    if (this.broken.has(call[0])) throw new Error(`media: ${call[0]} is broken`);
  }
}

function copied(key: Uint8Array): Uint8Array {
  if (key.length !== 32 || key.every((byte) => byte === 0)) throw new RangeError('media: wiped key');
  return key.slice();
}

const same = (a: Uint8Array, b: Uint8Array) => a.length === b.length && a.every((byte, i) => byte === b[i]);
