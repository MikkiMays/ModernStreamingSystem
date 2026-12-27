import { hex } from '../cfe1/bytes';
import {
  comparePairs,
  deriveFrameKeys,
  ReceiveKeys,
  SendKey,
  type FrameKeys,
  type Kind,
  type Pair,
  type ReceiveKey,
  type ReceiveKeyEvents,
  type ReceiveKeysOptions,
} from '../cfe1/core';
import { isGeneration, withLimit } from './limits';
import type { FromWorker, KeyLimit, KeyTimes, Order, PipeOptions, PipeStats, ToWorker } from './messages';
import { QueueBudget, ReceivePipe, SendPipe, type EncodedFrame } from './pipes';

/**
 * Воркер шифрования: один на страницу, единственный хозяин всех преобразований. Здесь — перенос кадров и сообщений, ключи
 * и их сроки; решения о кадре — в `pipes.ts`, байты — в модуле формата.
 *
 * Сроки ключей исполняет этот поток, а не страница: они приходят заранее, абсолютным временем, и сверяются на каждой
 * единице. Таймерам страницы такое не доверяют — в скрытой вкладке их будят раз в секунду и реже. Время — по часам самого
 * воркера: страница переводит сроки в них, и пока не перевела (`arm`), ни один конец не подключён.
 */

export interface Transformer {
  readable: ReadableStream<EncodedFrame>;
  writable: WritableStream<EncodedFrame>;
  options?: PipeOptions;
  generateKeyFrame?(): Promise<unknown>;
  sendKeyFrameRequest?(): Promise<unknown>;
}
/** Область воркера: тип назван руками — библиотека `webworker` в одном проекте с DOM спорит об именах. */
export interface WorkerScope {
  onrtctransform: ((event: { transformer: Transformer }) => void) | null;
  onmessage: ((event: { data: ToWorker }) => void) | null;
  onmessageerror: (() => void) | null;
  postMessage(message: FromWorker): void;
}
export interface EngineOptions {
  /** Часы воркера. */
  now?: () => number;
  /** Пороги — только уменьшать и только тестам. */
  thresholds?: { rotateAt?: number; failureLimit?: number; queueBytes?: number };
  /** Только страница самопроверки: кадр до шифрования и после расшифровки. */
  tap?(options: PipeOptions, frame: EncodedFrame): void;
  /** Только страница самопроверки: байты после шифрования. */
  tamper?(options: PipeOptions, data: Uint8Array): Uint8Array;
  /** Только страница самопроверки: кадр до шифрования. */
  strip?(options: PipeOptions, data: Uint8Array): Uint8Array;
}

const TOPS_INTERVAL_MS = 1000;
/** Сообщения конца обгоняют его преобразование: у них разные очереди. */
const EARLY_LIMIT = 64;
const EARLY_MS = 10_000;

type Message<T extends ToWorker['t']> = Extract<ToWorker, { t: T }>;
type DeviceMessage = Message<'receive-key' | 'silence-key' | 'drop-key' | 'key-times'>;
type EndMessage =
  | Message<'bind-sender' | 'bind-receiver' | 'unbind-receiver' | 'release' | 'key-frame' | 'end'>
  | (Message<'hold'> & { id: number });

/**
 * Что можно не применить, не останавливая отправку: приём без ключа закрыт сам, конец без привязки — тоже. Всё остальное
 * — и то, чего здесь не узнали, — могло быть пределом или ключом отправки, а «не применилось» не значит «предела нет».
 */
const HARMLESS: readonly string[] = [
  'send-key-frame',
  'receive-key',
  'silence-key',
  'drop-key',
  'key-times',
  'forget',
  'bind-sender',
  'bind-receiver',
  'unbind-receiver',
  'hold',
  'release',
  'key-frame',
  'end',
  'streams',
  'stats',
] satisfies ToWorker['t'][];
const CONTROL: readonly string[] = ['init', 'arm', 'send-key', 'send-expire'] satisfies ToWorker['t'][];

/** Срок наступил. Миг, который не число, — наступивший: непонятый срок не теряется. */
const due = (at: number | null, now: number) => at !== null && !(typeof at === 'number' && now < at);

interface TimedOptions extends ReceiveKeysOptions {
  now: () => number;
  /** Ключ снят — сообщением, по сроку или пятым под номером; `top` — последняя вершина его окна. */
  removed(generation: number, top: number): void;
  delivered(): void;
}

/** Ключи приёма одного отправителя со сроками: сверяются там же, где модуль сверяет сам ключ. */
class TimedKeys extends ReceiveKeys {
  private readonly options: TimedOptions;
  /** Поставленные ключи → их соль: равный материал даёт равную, а сам ключ не прочесть. */
  private readonly installed = new Map<number, string>();
  /** Заглушённые сообщением и сроки — по поколению, поставлен ключ или ещё нет; снятие ключа их забывает. */
  private readonly silenced = new Set<number>();
  private readonly times = new Map<number, KeyTimes>();

  constructor(events: ReceiveKeyEvents, options: TimedOptions) {
    super(events, options);
    this.options = options;
  }

  /** Тот же ключ второй раз — не ошибка и не замена; другой под тем же поколением не ставится. */
  install(keys: FrameKeys, floor?: number): boolean {
    // Срок прежнего мог уже выйти, а единиц с тех пор не было: этот ключ — новый, и чужой срок его снял бы.
    this.settle();
    const salt = hex(keys.salt);
    const before = this.installed.get(keys.generation);
    if (before !== undefined) return before === salt;
    if (this.add(keys, { floor }) !== 'installed') return false;
    this.installed.set(keys.generation, salt);
    this.settle();
    return true;
  }

  schedule(generation: number, { silentAt, dropAt }: KeyTimes): void {
    this.times.set(generation, { silentAt, dropAt });
    this.settle();
  }

  override silence(generation: number, silent: boolean): void {
    if (silent) this.silenced.add(generation);
    else this.silenced.delete(generation);
    this.settle();
  }

  override remove(generation: number): void {
    const top = this.topOf(generation);
    super.remove(generation);
    this.installed.delete(generation);
    this.silenced.delete(generation);
    this.times.delete(generation);
    if (top !== undefined) this.options.removed(generation, top);
  }

  override live(kid: number): ReceiveKey[] {
    this.settle();
    return super.live(kid);
  }

  override delivered(key: ReceiveKey, kind: Kind, counter: number) {
    this.settle();
    const result = super.delivered(key, kind, counter);
    if (result === 'ok') this.options.delivered();
    return result;
  }

  topOf(generation: number): number | undefined {
    return this.tops().find((one) => one.generation === generation)?.top;
  }

  private settle() {
    const now = this.options.now();
    for (const generation of [...this.installed.keys()]) {
      const times = this.times.get(generation);
      if (times && due(times.dropAt, now)) this.remove(generation);
      else super.silence(generation, this.silenced.has(generation) || (!!times && due(times.silentAt, now)));
    }
  }
}

/** Отправитель формата — устройство: строка участника вместе с её карточкой. Различает их слой ключей (`forget`). */
interface Device {
  identity: string;
  keys: TimedKeys;
  /** Вывод ключа асинхронен, а сообщения об одном отправителе действуют строго по порядку. */
  queue: DeviceMessage[];
  busy: boolean;
  gone: boolean;
  /** Что странице уже сообщено. */
  tops: Map<number, number>;
  floors: Map<Kind, Pair>;
}

interface Entry {
  options: PipeOptions;
  api: 'script' | 'streams';
  send: SendPipe | null;
  receive: ReceivePipe | null;
  /** Держим ссылкой: в Chromium преобразование связано с главным потоком слабо и ушло бы сборщику мусора. */
  transformer: Transformer | null;
  writeErrors: number;
  keyFrameUnavailable: number;
  close(): void;
}

class Engine {
  private readonly scope: WorkerScope;
  private readonly hooks: EngineOptions;
  readonly now: () => number;
  private readonly sendKey: SendKey;
  private readonly budget: QueueBudget;
  private readonly entries = new Map<number, Entry>();
  private readonly devices = new Map<string, Device>();
  private readonly early = new Map<number, { at: number; message: EndMessage }[]>();
  /** Концы и всё о них до `arm`, по порядку: ни вида дорожек, ни сроков ключей раньше него не знает никто. */
  private deferred: (() => void)[] | null = [];
  private order: Order = { audio: 'count', video: 'count' };
  private holdMs = 0;
  /** Границы порядка от прежнего воркера — до первого обращения к отправителю. */
  private floors = new Map<string, Message<'init'>['floors']>();
  private activating: { generation: number } | null = null;
  private limits: KeyLimit[] = [];
  private topsTimer: ReturnType<typeof setTimeout> | undefined;
  private halted = false;
  private failed = 0;
  private dropped = 0;

  constructor(scope: WorkerScope, options: EngineOptions) {
    this.scope = scope;
    this.hooks = options;
    this.now = options.now ?? (() => performance.now());
    this.budget = new QueueBudget(options.thresholds?.queueBytes);
    this.sendKey = new SendKey((generation) => scope.postMessage({ t: 'rotate', generation }), {
      now: this.now,
      rotateAt: options.thresholds?.rotateAt,
    });
  }

  // --- Сообщения ---

  receive(message: ToWorker): void {
    try {
      this.handle(message);
    } catch {
      this.fail((message as ToWorker | undefined)?.t);
    }
  }

  /** Сообщение не применилось. Если оно могло быть об отправке, до конца жизни воркера наружу не уходит ничего. */
  fail(about: string | undefined): void {
    this.failed++;
    const harmless = about !== undefined && HARMLESS.includes(about);
    if (!harmless) this.halted = true;
    const known = harmless || (about !== undefined && CONTROL.includes(about));
    this.scope.postMessage({ t: 'failed', about: known ? (about as ToWorker['t']) : 'unknown' });
  }

  private handle(message: ToWorker): void {
    switch (message.t) {
      case 'init':
        return this.init(message);
      case 'arm':
        return this.arm(message);
      case 'send-key':
        return void this.activate(message).catch(() => this.fail(message.t));
      case 'send-expire':
        return this.expire(message);
      case 'send-key-frame':
        if (this.deferred) return void this.deferred.push(() => this.receive(message));
        for (const { send } of this.entries.values()) send?.askKeyFrame();
        return;
      case 'receive-key':
      case 'silence-key':
      case 'drop-key':
      case 'key-times':
        return this.enqueue(message);
      case 'forget':
        return this.forget(message.identity);
      case 'streams':
        return this.attach(message, message.readable, message.writable, null);
      case 'hold':
        if (message.id !== undefined) return this.toEnd({ ...message, id: message.id });
        this.holdMs = message.ms;
        for (const { receive } of this.entries.values()) receive?.setHold(message.ms);
        return;
      case 'bind-sender':
      case 'bind-receiver':
      case 'unbind-receiver':
      case 'release':
      case 'key-frame':
      case 'end':
        return this.toEnd(message);
      case 'stats':
        return this.scope.postMessage({
          t: 'stats',
          request: message.request,
          stats: this.stats(),
          now: this.now(),
        });
      default:
        throw new TypeError('e2ee: unknown message');
    }
  }

  private init({ holdMs, order, floors }: Message<'init'>) {
    this.holdMs = holdMs;
    this.order = order;
    for (const floor of floors)
      this.floors.set(floor.identity, [...(this.floors.get(floor.identity) ?? []), floor]);
  }

  /**
   * Сроки известны — концы подключаются. Ключ, срок которого вышел, не служит, что бы ни ждало в очереди отправителя,
   * поэтому срок ставится дважды: сейчас — тому, что уже стоит или вот-вот встанет, и в конец очереди — снятие, которое
   * там ещё ждёт, забыло бы и его.
   */
  private arm({ expires, terms }: Message<'arm'>) {
    const deferred = this.deferred ?? [];
    this.deferred = null;
    try {
      for (const limit of expires) this.expire(limit);
      for (const term of terms) {
        this.device(term.identity).keys.schedule(term.generation, term);
        this.enqueue({ t: 'key-times', ...term });
      }
    } finally {
      for (const step of deferred) step();
    }
  }

  // --- Ключ отправки ---

  /** Предел, который покрыт прежним, ключу не нужен: список пределов живёт у него и со сменой ключей не растёт. */
  private expire({ upTo, at }: KeyLimit) {
    if (!isGeneration(upTo)) throw new RangeError('e2ee: generation must be u32');
    const limit = { upTo, at };
    this.limits = withLimit(this.limits, limit, this.now());
    if (this.limits.includes(limit)) this.sendKey.expire(upTo, at);
  }

  /**
   * Следующий ключ отменяет тот, что ещё выводится: под ним не вышло ни одной единицы. Ключ, который не включился по
   * любой другой причине, останавливает отправку: шифровать прежним — не то, что было назначено.
   */
  private async activate({ generation, key }: Message<'send-key'>): Promise<void> {
    const reply = (one: number, ok: boolean) =>
      this.scope.postMessage({ t: 'send-key-set', generation: one, ok });
    try {
      const newest = this.activating?.generation ?? this.sendKey.generation;
      if (newest !== null && generation <= newest) {
        // Поколение меньше просто обогнали; второй ключ под тем же — чей-то сбой, и каким из двух шифровать, не узнать.
        if (generation === newest) this.halted = true;
        return reply(generation, false);
      }
      const mine = { generation };
      const before = this.activating;
      this.activating = mine;
      if (before) reply(before.generation, false);
      const keys = await deriveFrameKeys(key, generation);
      if (this.activating !== mine) return;
      this.activating = null;
      const ok = !this.halted && this.sendKey.activate(keys);
      if (!ok) this.halted = true;
      reply(generation, ok);
    } finally {
      key.fill(0);
    }
  }

  // --- Ключи приёма ---

  private device(identity: string): Device {
    const known = this.devices.get(identity);
    if (known) return known;
    const floors = this.floors.get(identity) ?? [];
    const post = (message: FromWorker) => {
      if (!device.gone) this.scope.postMessage(message);
    };
    const keys = new TimedKeys(
      {
        firstOpen: (generation) => {
          const now = this.now();
          post({ t: 'first-open', identity, generation, at: now, now });
        },
        exhausted: (generation) => post({ t: 'exhausted', identity, generation }),
        noKey: (kid) => post({ t: 'no-key', identity, kid }),
      },
      {
        now: this.now,
        failureLimit: this.hooks.thresholds?.failureLimit,
        orderFloor: floors,
        // Последнюю вершину снятого ключа страница обязана узнать до того, как поставит его заново.
        removed: (generation, top) => {
          if (device.gone) return;
          device.tops.delete(generation);
          const changed = this.changes(device);
          changed.tops.push({ identity, generation, top });
          this.scope.postMessage({ t: 'tops', ...changed, now: this.now() });
        },
        delivered: () => {
          this.topsTimer ??= setTimeout(() => this.report(), TOPS_INTERVAL_MS);
        },
      },
    );
    const device: Device = {
      identity,
      keys,
      queue: [],
      busy: false,
      gone: false,
      tops: new Map(),
      floors: new Map(keys.orderFloor().map(({ kind, ...pair }) => [kind, pair])),
    };
    this.devices.set(identity, device);
    return device;
  }

  private enqueue(message: DeviceMessage) {
    const device = this.device(message.identity);
    device.queue.push(message);
    if (!device.busy) void this.drain(device);
  }

  /** До первого вывода ключа — без единого разрыва: снять или заглушить ключ, когда ждать нечего, можно сразу. */
  private async drain(device: Device): Promise<void> {
    device.busy = true;
    for (let message = device.queue.shift(); message; message = device.queue.shift()) {
      try {
        if (message.t === 'receive-key') await this.install(device, message);
        else this.applyTo(device, message);
      } catch {
        if (!device.gone) this.fail(message.t);
      }
      if (device.gone) return;
      this.wake(device);
    }
    device.busy = false;
  }

  private applyTo({ keys }: Device, message: Exclude<DeviceMessage, { t: 'receive-key' }>) {
    if (message.t === 'silence-key') keys.silence(message.generation, message.silent);
    else if (message.t === 'drop-key') keys.remove(message.generation);
    else keys.schedule(message.generation, message);
  }

  private async install(
    device: Device,
    { identity, generation, key, floor, silent }: Message<'receive-key'>,
  ): Promise<void> {
    let derived: FrameKeys;
    try {
      derived = await deriveFrameKeys(key, generation);
    } finally {
      key.fill(0);
    }
    if (device.gone) return;
    if (silent) device.keys.silence(generation, true);
    const ok = device.keys.install(derived, floor);
    const top = device.keys.topOf(generation);
    if (ok && top !== undefined && !device.tops.has(generation)) device.tops.set(generation, top);
    this.scope.postMessage({ t: 'receive-key-set', identity, generation, ok });
  }

  private wake(device: Device) {
    for (const { receive } of this.entries.values())
      if (receive?.bound?.keys === device.keys) void receive.wake();
  }

  /** Устройство ушло или сменилось: ничего из известного о нём на следующее не переходит. */
  private forget(identity: string) {
    const old = this.devices.get(identity);
    this.floors.delete(identity);
    this.devices.delete(identity);
    if (old) {
      old.gone = true;
      for (const message of old.queue) if (message.t === 'receive-key') message.key.fill(0);
      for (const { receive } of this.entries.values()) {
        const bound = receive?.bound;
        if (bound?.keys === old.keys) void receive!.bind({ ...bound, keys: this.device(identity).keys });
      }
    }
    this.scope.postMessage({ t: 'forgotten', identity });
  }

  /** Вершины и границы, изменившиеся с прошлого сообщения о них. */
  private changes(device: Device): Pick<Extract<FromWorker, { t: 'tops' }>, 'tops' | 'floors'> {
    const { identity, keys } = device;
    const tops = keys
      .tops()
      .filter(({ generation, top }) => device.tops.get(generation) !== top)
      .map((one) => ({ identity, ...one }));
    for (const { generation, top } of tops) device.tops.set(generation, top);
    const floors = keys
      .orderFloor()
      .filter(({ kind, ...pair }) => {
        const known = device.floors.get(kind);
        return !known || comparePairs(pair, known) !== 0;
      })
      .map((one) => ({ identity, ...one }));
    for (const { kind, generation, counter } of floors) device.floors.set(kind, { generation, counter });
    return { tops, floors };
  }

  private report() {
    this.topsTimer = undefined;
    const all = [...this.devices.values()].map((device) => this.changes(device));
    const tops = all.flatMap((one) => one.tops);
    const floors = all.flatMap((one) => one.floors);
    if (tops.length > 0 || floors.length > 0)
      this.scope.postMessage({ t: 'tops', tops, floors, now: this.now() });
  }

  // --- Концы ---

  attach(
    { id, role, media }: PipeOptions,
    readable: ReadableStream<EncodedFrame>,
    writable: WritableStream<EncodedFrame>,
    transformer: Transformer | null,
  ): void {
    const options: PipeOptions = { id, role, media };
    if (this.deferred) {
      this.deferred.push(() => this.attach(options, readable, writable, transformer));
      return;
    }
    this.entries.get(id)?.close();
    const reader = readable.getReader();
    const writer = writable.getWriter();
    const { tap, tamper, strip } = this.hooks;

    const ask = (method: 'generateKeyFrame' | 'sendKeyFrameRequest') => {
      const unavailable = () => {
        entry.keyFrameUnavailable++;
        if (role === 'send') this.scope.postMessage({ t: 'key-frame-unmet', id });
      };
      try {
        const call = transformer?.[method]?.();
        if (call) call.catch(unavailable);
        else unavailable();
      } catch {
        unavailable();
      }
    };
    const write = (frame: EncodedFrame) => {
      if (role === 'send') {
        if (this.halted) return;
        if (tamper) frame.data = tamper(options, new Uint8Array(frame.data)).slice().buffer as ArrayBuffer;
      } else tap?.(options, frame);
      writer.write(frame).catch(() => entry.writeErrors++);
    };
    const send =
      role === 'send'
        ? new SendPipe(media, this.sendKey, {
            emit: write,
            requestKeyFrame: () => ask('generateKeyFrame'),
            now: this.now,
          })
        : null;
    const receive =
      role === 'receive'
        ? new ReceivePipe(
            media,
            {
              emit: write,
              needKeyFrame: () => ask('sendKeyFrameRequest'),
              firstEmit: () => this.scope.postMessage({ t: 'first-emit', id }),
              now: this.now,
            },
            { order: this.order[media], holdMs: this.holdMs, budget: this.budget },
          )
        : null;
    const entry: Entry = {
      options,
      api: transformer ? 'script' : 'streams',
      send,
      receive,
      transformer,
      writeErrors: 0,
      keyFrameUnavailable: 0,
      close: () => {
        if (this.entries.get(id) !== entry) return;
        this.entries.delete(id);
        send?.close();
        receive?.close();
        void reader.cancel().catch(() => {});
        void writer.close().catch(() => {});
      },
    };
    this.entries.set(id, entry);

    // Кадры читаются сразу, своей очередью ведает труба: срок кадра считается от прихода, а лишнее посчитано.
    const read = async () => {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) return;
        if (send) {
          if (strip) value.data = strip(options, new Uint8Array(value.data)).slice().buffer as ArrayBuffer;
          tap?.(options, value);
        }
        void (send ?? receive)!.push(value);
      }
    };
    void read().then(entry.close, entry.close);
    void writer.closed.then(entry.close, entry.close);

    const early = this.early.get(id) ?? [];
    this.early.delete(id);
    for (const { at, message } of early)
      if (this.now() - at > EARLY_MS) this.dropped++;
      else this.receive(message);
  }

  /** Сообщение одному концу. Преобразование могло ещё не появиться — тогда ждёт его. */
  private toEnd(message: EndMessage) {
    if (this.deferred) return void this.deferred.push(() => this.receive(message));
    const entry = this.entries.get(message.id);
    if (!entry) return this.keep(message);
    const { send, receive } = entry;
    if (message.t === 'end') return entry.close();
    if (message.t === 'bind-sender') {
      if (!send) throw new TypeError('e2ee: not a sender');
      return send.bind(message.kind);
    }
    if (!receive) throw new TypeError('e2ee: not a receiver');
    switch (message.t) {
      case 'bind-receiver': {
        const { identity, kind, mode } = message;
        return void receive.bind({ identity, kind, mode, keys: this.device(identity).keys });
      }
      case 'unbind-receiver':
        return void receive.unbind();
      case 'hold':
        return receive.setHold(message.ms);
      case 'release':
        return receive.releaseHold();
      case 'key-frame':
        return receive.askKeyFrame();
    }
  }

  private keep(message: EndMessage) {
    const now = this.now();
    for (const [id, waiting] of this.early) {
      const fresh = waiting.filter(({ at }) => now - at <= EARLY_MS);
      this.dropped += waiting.length - fresh.length;
      if (fresh.length > 0) this.early.set(id, fresh);
      else this.early.delete(id);
    }
    const waiting = this.early.get(message.id) ?? [];
    if (waiting.length >= EARLY_LIMIT) {
      this.dropped++;
      return;
    }
    this.early.set(message.id, [...waiting, { at: now, message }]);
  }

  // --- Счётчики ---

  private stats() {
    return {
      generation: this.sendKey.generation,
      halted: this.halted,
      failed: this.failed,
      dropped: this.dropped,
      pipes: [...this.entries.values()].map((entry): PipeStats => {
        const { options, api, send, receive, writeErrors, keyFrameUnavailable } = entry;
        const pipe = (send ?? receive)!;
        return {
          ...options,
          api,
          kind: send ? send.kind : (receive?.bound?.kind ?? null),
          mode: receive?.bound?.mode ?? null,
          waiting: pipe.waiting,
          writeErrors,
          keyFrameUnavailable,
          send: send?.stats ?? null,
          receive: receive?.stats ?? null,
        };
      }),
    };
  }
}

export function startWorker(scope: WorkerScope, options: EngineOptions = {}): void {
  const engine = new Engine(scope, options);
  scope.onrtctransform = ({ transformer }) => {
    try {
      engine.attach(transformer.options!, transformer.readable, transformer.writable, transformer);
    } catch {
      engine.fail('streams');
    }
  };
  scope.onmessage = ({ data }) => engine.receive(data);
  scope.onmessageerror = () => engine.fail(undefined);
  scope.postMessage({ t: 'ready', now: engine.now() });
}
