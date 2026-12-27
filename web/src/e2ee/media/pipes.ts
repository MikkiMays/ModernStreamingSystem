import { HoldGate, opusStereo } from '../../media/receive-hold-core';
import { type Bytes } from '../cfe1/bytes';
import { layouts, type Codec } from '../cfe1/codecs/index';
import { isVideo, type Kind, type ReceiveKeys, type SendKey } from '../cfe1/core';
import { FrameOpener, FrameSealer, kidOf, type Opened } from '../cfe1/frame';

/**
 * Путь кадра одного отправителя и одного приёмника: ожидание вида дорожки, привязки и ключа, порядок, счётчики. Ни
 * потока, ни WebRTC здесь нет — кадр нужен только этой формы, и всё проверяется в Node.
 *
 * Правило обоих путей одно: наружу и в декодер идёт только результат модуля формата. Ошибка на кадре — кадр потерян;
 * «отдать как есть» здесь нет ни в одной ветке (воркер удержания продукта при ошибке так делает — ему можно).
 */

/** Форма закодированного кадра движка. */
export interface EncodedFrame {
  data: ArrayBuffer;
  /** Старое имя метки RTP; новое — `rtpTimestamp` в метаданных. */
  timestamp?: number;
  type?: string;
  getMetadata(): FrameMetadata;
}
interface FrameMetadata {
  synchronizationSource?: number;
  rtpTimestamp?: number;
  mimeType?: string;
  payloadType?: number;
}
export type Media = 'audio' | 'video';
/** `user` — человек: проходит только расшифрованное. `service` — служебный участник (музыка): открытый звук. */
export type Mode = 'user' | 'service';

/** Номер типа RED — признак там, где в метаданных ещё нет `mimeType`. */
const RED_PAYLOAD = 63;
const BY_MIME: Record<Media, Record<string, Codec>> = {
  audio: { 'audio/opus': 'opus', 'audio/red': 'red' },
  video: {
    'video/vp8': 'vp8',
    'video/vp9': 'vp9',
    'video/h264': 'h264',
    'video/h265': 'h265',
    'video/av1': 'av1',
  },
};

/** Сколько кадр ждёт вида дорожки, привязки и ключа — вместе, от своего прихода (§4 п. 3 и §6.8 формата). */
const WAIT_MS = { audio: 500, video: 1000 } as const;
const KEY_FRAME_INTERVAL_MS = 1000;
/** Очередь одного конца. Без предела память воркера занимал бы тот, кто шлёт кадры. */
const QUEUE_UNITS = 256;
const QUEUE_BYTES = 4 * 2 ** 20;
/** Все очереди приёма воркера вместе. */
const BUDGET_BYTES = 64 * 2 ** 20;

const isMedia = (media: Media, kind: Kind) => isVideo(kind) === (media === 'video');

function codecOfMeta(meta: FrameMetadata, media: Media): Codec | null {
  if (meta.mimeType) return BY_MIME[media][meta.mimeType.toLowerCase()] ?? null;
  if (media === 'video') return null;
  return meta.payloadType === RED_PAYLOAD ? 'red' : 'opus';
}
/** Кодек — из метаданных самого кадра: у одного отправителя он меняется посреди потока. `null` — не разобран. */
export const codecOf = (frame: EncodedFrame, media: Media): Codec | null =>
  codecOfMeta(frame.getMetadata(), media);

/** Буфер ровно с этими байтами: окно в большем отдало бы движку и соседние. */
const bufferOf = (data: Uint8Array): ArrayBuffer =>
  data.byteLength === data.buffer.byteLength ? (data as Bytes).buffer : data.slice().buffer;

/**
 * Заменить содержимое кадра. Движок, который молча не принял новые байты, отдал бы дальше прежние — у отправителя это
 * открытый кадр, поэтому замена проверяется.
 */
function replace(frame: EncodedFrame, data: Uint8Array) {
  frame.data = bufferOf(data);
  if (frame.data.byteLength !== data.byteLength) throw new Error('e2ee: frame data was not replaced');
}

/** Время работы шифра на кадр, мс: сумма, число, наибольшее и сколько кадров заняли больше {@link SLOW_MS}. */
export interface Timing {
  sum: number;
  count: number;
  max: number;
  slow: number;
}
const SLOW_MS = 5;
function clock(timing: Timing, ms: number) {
  timing.sum += ms;
  timing.count++;
  timing.max = Math.max(timing.max, ms);
  if (ms > SLOW_MS) timing.slow++;
}

function zeros<Name extends string>(...names: Name[]): Record<Name, number> {
  return Object.fromEntries(names.map((name) => [name, 0])) as Record<Name, number>;
}

const SEND_COUNTERS = [
  'in',
  'sealed',
  'empty',
  'malformed',
  'keyUnsendable',
  'stale',
  'keyExpired',
  'failed',
  'exhausted',
  'redMiss',
  'queueFull',
  'bytesIn',
  'bytesOut',
  'keyFrames',
  'keyFrameRequests',
] as const;
export type SendStats = Record<(typeof SEND_COUNTERS)[number], number> & { seal: Timing };

export interface SendHooks<F> {
  emit(frame: F): void;
  requestKeyFrame(): void;
  now(): number;
}

export class SendPipe<F extends EncodedFrame = EncodedFrame> {
  readonly media: Media;
  private readonly key: SendKey;
  private readonly hooks: SendHooks<F>;
  private boundKind: Kind | null = null;
  private sealer: FrameSealer | null = null;
  /** Шифраторы, чьи счётчики ещё не сложены в `count`: нынешний и прежние, у которых остались кадры в очереди. */
  private readonly sealers = new Set<FrameSealer>();
  private readonly count = zeros(...SEND_COUNTERS);
  private readonly timing: Timing = { sum: 0, count: 0, max: 0, slow: 0 };
  /** Очередь «по одному»: шифрование асинхронно, а порядок кадров — часть договора с движком. */
  private tail: Promise<void> = Promise.resolve();
  private units = 0;
  private bytes = 0;
  private unbound: (() => void) | null = null;
  /** Кадр видео потерян здесь, и шифратор о нём не знает: дельты без ключевого кадра получателю не нужны. */
  private broken = false;
  private askedAt = Number.NEGATIVE_INFINITY;
  private asking: ReturnType<typeof setTimeout> | undefined;
  private closed = false;

  constructor(media: Media, key: SendKey, hooks: SendHooks<F>) {
    this.media = media;
    this.key = key;
    this.hooks = hooks;
  }

  get kind(): Kind | null {
    return this.boundKind;
  }
  get waiting(): number {
    return this.units;
  }
  get stats(): SendStats {
    const sum = { ...this.count };
    for (const sealer of this.sealers) addSealer(sum, sealer);
    return { ...sum, seal: { ...this.timing } };
  }

  /**
   * Вид дорожки известен. До этого кадры стоят: вид входит в проверяемые данные, и угадывать его нельзя. Кадры, которые
   * пришли под прежним видом, под ним и уходят.
   */
  bind(kind: Kind): void {
    if (!isMedia(this.media, kind)) throw new RangeError('e2ee: track kind does not match the sender');
    if (this.boundKind === kind) return;
    const before = this.sealer;
    if (before)
      this.tail = this.tail.then(() => {
        this.sealers.delete(before);
        addSealer(this.count, before);
      });
    this.boundKind = kind;
    this.sealer = new FrameSealer(this.key, kind, { now: () => this.hooks.now() });
    this.sealers.add(this.sealer);
    this.unbound?.();
  }

  /** Обещание — «с этим кадром кончено»: ушёл или отброшен. */
  push(frame: F): Promise<void> {
    this.count.in++;
    if (this.closed) return Promise.resolve();
    const arrived = this.hooks.now();
    const size = frame.data.byteLength;
    if (this.units >= QUEUE_UNITS || this.bytes + size > QUEUE_BYTES) {
      this.count.queueFull++;
      this.lose();
      return Promise.resolve();
    }
    this.units++;
    this.bytes += size;
    const sealer = this.sealer;
    const done = this.tail
      .then(() => this.process(frame, sealer, arrived))
      .catch(() => {
        this.count.failed++;
        this.lose();
      })
      .then(() => {
        this.units--;
        this.bytes -= size;
      });
    this.tail = done;
    return done;
  }

  private lose() {
    this.broken ||= this.media === 'video';
  }

  private async process(frame: F, pushedUnder: FrameSealer | null, arrived: number): Promise<void> {
    if (this.closed) return;
    const data = new Uint8Array(frame.data);
    if (data.length === 0) {
      // Заполнение самого RTP: содержания не несёт — шифровать нечего.
      this.count.empty++;
      this.hooks.emit(frame);
      return;
    }
    const sealer = pushedUnder ?? this.sealer ?? (await this.bound(arrived + WAIT_MS[this.media]));
    if (this.closed) return;
    if (!sealer) {
      this.count.stale++;
      this.lose();
      return;
    }
    const meta = frame.getMetadata();
    const codec = codecOfMeta(meta, this.media);
    if (!codec) {
      this.count.malformed++;
      return;
    }
    const usable = this.key.usable;
    const started = this.hooks.now();
    const wire = await sealer.seal(codec, data, {
      rtpTimestamp: meta.rtpTimestamp ?? frame.timestamp,
      stream: meta.synchronizationSource,
      arrived,
    });
    // Ожидание ключа — не работа шифра.
    if (wire && usable) clock(this.timing, this.hooks.now() - started);
    if (this.closed) return;
    if (sealer.keyFrameWanted()) this.askKeyFrame();
    if (!wire) return;
    const { length } = data;
    const key = codec !== 'red' && layouts[codec].key(data);
    replace(frame, wire);
    this.count.bytesIn += length;
    this.count.bytesOut += wire.length;
    if (key && this.media === 'video') this.count.keyFrames++;
    this.hooks.emit(frame);
    if (!this.broken) return;
    this.broken = false;
    if (!key) this.askKeyFrame();
  }

  /** Дождаться вида дорожки — не дольше срока кадра. */
  private bound(deadline: number): Promise<FrameSealer | null> {
    return new Promise((resolve) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const settle = () => {
        clearTimeout(timer);
        this.unbound = null;
        resolve(this.sealer);
      };
      const wait = () => {
        const left = deadline - this.hooks.now();
        if (left <= 0) return settle();
        // Таймер вправе сработать чуть раньше часов.
        timer = setTimeout(wait, Math.ceil(left));
      };
      this.unbound = settle;
      wait();
    });
  }

  /**
   * Просьба ключевого кадра у кодировщика — своя и слоя ключей. Предел «раз в секунду» у них общий, а лишняя не
   * теряется: она одна на всё, что пришло за секунду, и исполняется по её истечении.
   */
  askKeyFrame(): void {
    if (this.media !== 'video' || this.closed || this.asking !== undefined) return;
    const left = this.askedAt + KEY_FRAME_INTERVAL_MS - this.hooks.now();
    if (left > 0) {
      this.asking = setTimeout(() => {
        this.asking = undefined;
        this.askKeyFrame();
      }, Math.ceil(left));
      return;
    }
    this.askedAt = this.hooks.now();
    this.count.keyFrameRequests++;
    this.hooks.requestKeyFrame();
  }

  /** Конец закрыт: стоящие кадры наружу уже не идут. */
  close(): void {
    this.closed = true;
    clearTimeout(this.asking);
    this.unbound?.();
  }
}

function addSealer(sum: Record<(typeof SEND_COUNTERS)[number], number>, { counters }: FrameSealer) {
  sum.sealed += counters.sealed;
  sum.malformed += counters.malformed;
  sum.keyUnsendable += counters['key-unsendable'];
  sum.stale += counters.stale;
  sum.keyExpired += counters['key-expired'];
  sum.failed += counters.failed;
  sum.exhausted += counters.exhausted;
  sum.redMiss += counters['red-miss'];
}

/** Общий на воркер предел байт во всех очередях приёма: один отправитель не должен занять память всех. */
export class QueueBudget {
  private left: number;
  constructor(bytes = BUDGET_BYTES) {
    this.left = bytes;
  }
  take(bytes: number): boolean {
    if (bytes > this.left) return false;
    this.left -= bytes;
    return true;
  }
  give(bytes: number): void {
    this.left += bytes;
  }
}

const RECEIVE_COUNTERS = [
  'in',
  /** Отдано декодеру — всё вместе. */
  'emitted',
  'opened',
  'sfu',
  'empty',
  'service',
  /** Видео служебного участника: они его не публикуют, поэтому оно отбрасывается. */
  'serviceVideo',
  /** Пришли до привязки. */
  'unbound',
  /** Ждали ключа: опоздавшего и такого, номера которого у отправителя не было никогда. */
  'noKey',
  'unknownKey',
  'expired',
  /** Не дождались срока: за ними уже стояла единица под ключом, который здесь есть. */
  'overtaken',
  'queueFull',
  /** Брошены отвязкой или новой привязкой. */
  'abandoned',
  'failed',
  'keyFrameRequests',
  'auth',
  'replaySeen',
  'replayOld',
  'malformed',
  'awaitKey',
  'order',
  'orderFloor',
  'late',
  'noTimestamp',
  'redKept',
  'redCut',
] as const;
export type ReceiveStats = Record<(typeof RECEIVE_COUNTERS)[number], number> & { open: Timing };

export interface ReceiveHooks<F> {
  emit(frame: F): void;
  /** Видео потеряло единицы в очереди, и до ключевого кадра декодер ничего не получит. */
  needKeyFrame(): void;
  now(): number;
  /** Первая расшифрованная единица видео этой привязки отдана декодеру. */
  firstEmit?(): void;
}
export interface Binding {
  identity: string;
  kind: Kind;
  mode: Mode;
  keys: ReceiveKeys;
}
export interface ReceiveOptions {
  order?: 'count' | 'enforce';
  holdMs?: number;
  budget?: QueueBudget;
}

/**
 * Номер ключа, которого здесь не было, старше того, который был (равны они не бывают). В единице от поколения — младший
 * байт: сравнение идёт по кругу, на полкруга назад.
 */
const olderKid = (kid: number, than: number) => ((than - kid) & 0xff) < 0x80;

interface Unit<F> {
  frame: F;
  at: number;
  size: number;
  /** Осталась в очереди: дольше срока такая не ждёт, даже если ключ потом пришёл. */
  waited: boolean;
  /** Номер ключа, которого для неё не нашлось. */
  kid: number | null;
  /** Номер, прочитанный заранее, пока ждёт голова; `undefined` — ещё не читали. */
  ahead?: number | null;
}
/** Место, где единице не хватило очереди: отметка о пропуске ждёт исхода тех, кто стоял раньше. */
const GAP = Symbol('gap');

export class ReceivePipe<F extends EncodedFrame = EncodedFrame> {
  readonly media: Media;
  private readonly hooks: ReceiveHooks<F>;
  private readonly order: 'count' | 'enforce' | undefined;
  private readonly budget: QueueBudget;
  private readonly gate: HoldGate<F>;
  private readonly count = zeros(...RECEIVE_COUNTERS);
  private readonly timing: Timing = { sum: 0, count: 0, max: 0, slow: 0 };
  private binding: Binding | null = null;
  private opener: FrameOpener | null = null;
  private queue: (Unit<F> | typeof GAP)[] = [];
  private units = 0;
  private bytes = 0;
  private running: Promise<void> = Promise.resolve();
  private draining = false;
  private woken = false;
  private expiry: ReturnType<typeof setTimeout> | undefined;
  /** Из очереди видео потеряна единица, и ключевой кадр после неё ещё не пришёл; `asked` — о нём уже просили. */
  private gap: { asked: boolean } | null = null;
  private firstEmitted = false;
  private closed = false;

  constructor(media: Media, hooks: ReceiveHooks<F>, options: ReceiveOptions = {}) {
    this.media = media;
    this.hooks = hooks;
    this.order = options.order;
    this.budget = options.budget ?? new QueueBudget();
    this.gate = new HoldGate<F>(options.holdMs ?? 0);
  }

  get bound(): Binding | null {
    return this.binding;
  }
  get waiting(): number {
    return this.units;
  }
  get stats(): ReceiveStats {
    const sum = { ...this.count };
    if (this.opener) addOpener(sum, this.opener);
    return { ...sum, open: { ...this.timing } };
  }

  /**
   * Чей это приёмник. Каждая привязка — новый расшифровщик: его нижняя граница порядка — наибольшая пара, уже отданная
   * этому виду дорожки, и новая подписка не сыграет старое после нового. Кадры, обогнавшие привязку, ждут её в очереди;
   * кадры прежнего хозяина новому не достаются.
   */
  bind(binding: Binding): Promise<void> {
    if (!isMedia(this.media, binding.kind))
      throw new RangeError('e2ee: track kind does not match the receiver');
    const before = this.binding;
    if (
      before &&
      (before.identity !== binding.identity ||
        before.kind !== binding.kind ||
        before.mode !== binding.mode ||
        before.keys !== binding.keys)
    )
      this.abandon();
    this.retire();
    this.binding = binding;
    this.opener = new FrameOpener(binding.keys, binding.kind, { order: this.order });
    if (this.gap) this.opener.missed();
    this.firstEmitted = false;
    return this.wake();
  }

  /** Приёмник свободен. С этого мига не отдаётся ничего — и то, что уже расшифровывалось. */
  unbind(): Promise<void> {
    this.abandon();
    this.retire();
    this.binding = null;
    return this.running;
  }

  close(): void {
    this.closed = true;
    void this.unbind();
  }

  private retire() {
    if (this.opener) addOpener(this.count, this.opener);
    this.opener = null;
  }

  private abandon() {
    clearTimeout(this.expiry);
    this.count.abandoned += this.units;
    this.budget.give(this.bytes);
    this.queue = [];
    this.units = 0;
    this.bytes = 0;
    this.gap = null;
    this.gate.release();
  }

  /** Что-то изменилось — пришёл или вернулся ключ: попробовать очередь ещё раз. */
  wake(): Promise<void> {
    this.woken = true;
    return this.pump();
  }

  setHold(ms: number): void {
    this.gate.setHold(ms);
  }
  releaseHold(): void {
    for (const frame of this.gate.release()) this.deliver(frame);
  }

  /** Просьба ключевого кадра у отправителя: своя и сторожа старта. */
  askKeyFrame(): void {
    this.count.keyFrameRequests++;
    this.hooks.needKeyFrame();
  }

  /** Обещание — «единица отдана, отброшена или осталась ждать». */
  push(frame: F): Promise<void> {
    this.count.in++;
    if (this.closed) return Promise.resolve();
    const size = frame.data.byteLength;
    if (this.units >= QUEUE_UNITS || this.bytes + size > QUEUE_BYTES || !this.budget.take(size)) {
      this.count.queueFull++;
      if (this.media === 'video' && this.queue.at(-1) !== GAP) this.queue.push(GAP);
      return this.pump();
    }
    if (!this.binding) this.count.unbound++;
    this.queue.push({ frame, at: this.hooks.now(), size, waited: false, kid: null });
    this.units++;
    this.bytes += size;
    return this.pump();
  }

  private pump(): Promise<void> {
    if (!this.draining) {
      this.draining = true;
      this.running = this.drain();
    }
    return this.running;
  }

  /**
   * Строго по порядку прихода: приёмник Chromium молча выбрасывает кадр, записанный после более позднего, — застрявшую
   * голову не обойти, только дождаться или выбросить: по сроку или раньше, когда ждать нечего ({@link passOvertaken}).
   * Между последним `await` и концом цикла нет ни одного разрыва: кадр, пришедший в нём, остался бы без хода.
   */
  private async drain(): Promise<void> {
    clearTimeout(this.expiry);
    while (this.queue.length > 0) {
      const head = this.queue[0]!;
      if (head === GAP) {
        this.queue.shift();
        this.missed();
        continue;
      }
      if (head.waited && this.left(head) <= 0) {
        this.expire(head);
        continue;
      }
      this.woken = false;
      const waits = await this.process(head).catch(() => {
        this.count.failed++;
        return false;
      });
      // Очередь бросили, пока единица расшифровывалась.
      if (this.queue[0] !== head) continue;
      if (!waits) this.drop(head);
      else if (!this.woken && !this.passOvertaken()) {
        this.park(head);
        break;
      }
    }
    this.draining = false;
  }

  private left(unit: Unit<F>): number {
    return unit.at + WAIT_MS[this.media] - this.hooks.now();
  }

  private drop(unit: Unit<F>) {
    this.queue.shift();
    this.units--;
    this.bytes -= unit.size;
    this.budget.give(unit.size);
    if (unit.kid === null) return;
    // Чужой номер от опоздавшего ключа отличает итог: ключ, который так и не пришёл, у отправителя не появлялся.
    this.count[this.binding?.keys.everHad(unit.kid) ? 'noKey' : 'unknownKey']++;
  }

  private expire(unit: Unit<F>) {
    this.count.expired++;
    this.drop(unit);
    if (this.media === 'video') this.missed();
  }

  /**
   * Обогнанная голова: первыми стоят единицы под номерами, которых у отправителя здесь не было никогда, а сразу за ними
   * — единица под живым ключом, и он новее их всех. Поколения отправителя только растут, и старший ключ уже здесь —
   * значит, прежнего этому устройству не дадут: впущенный получает только нынешний. Ждать нечего, и все такие отпущены
   * разом. `true` — отпущены.
   *
   * Новее живого хоть один — ждут все: его ключ ещё в пути, а живая единица за ним — отставшая старая (звук отдают в
   * порядке прихода).
   *
   * Ключ, который был и сейчас молчит, вернуться может: такая единица ждёт свой срок, как и всё, что не единица. Номера
   * читаются до сверки меток, и сервер волен их подделать — но добьётся только потери кадров, а их он теряет и так:
   * следующая единица идёт к расшифровщику обычной дорогой.
   */
  private passOvertaken(): boolean {
    const binding = this.binding;
    if (!binding) return false;
    const unseen: number[] = [];
    for (const [at, unit] of this.queue.entries()) {
      if (unit === GAP) continue;
      if (unit.ahead === undefined) unit.ahead = this.kidAhead(unit.frame, binding.kind);
      if (unit.ahead === null) return false;
      if (!binding.keys.everHad(unit.ahead)) {
        unseen.push(unit.ahead);
        continue;
      }
      const live = unit.ahead;
      if (at === 0 || binding.keys.live(live).length === 0 || !unseen.every((kid) => olderKid(kid, live)))
        return false;
      this.overtake(this.queue.slice(0, at));
      return true;
    }
    return false;
  }

  private overtake(run: typeof this.queue) {
    for (const unit of run) {
      if (unit === GAP) {
        this.queue.shift();
        continue;
      }
      this.count.overtaken++;
      unit.kid = unit.ahead ?? null;
      this.drop(unit);
    }
    if (this.media === 'video') this.missed();
  }

  /** Бросать отсюда нельзя: ошибка остановила бы очередь навсегда. Её посчитает сам кадр, когда до него дойдёт. */
  private kidAhead(frame: F, kind: Kind): number | null {
    try {
      const codec = codecOf(frame, this.media);
      return codec && kidOf(codec, kind, new Uint8Array(frame.data));
    } catch {
      return null;
    }
  }

  /** Голова ждёт ключа или привязки, остальные — её. Срок наступит и без новых кадров: память держать незачем. */
  private park(head: Unit<F>) {
    for (let i = this.queue.length - 1; i >= 0; i--) {
      const unit = this.queue[i]!;
      if (unit === GAP) continue;
      if (unit.waited) break;
      unit.waited = true;
    }
    this.expiry = setTimeout(() => void this.pump(), Math.max(1, Math.ceil(this.left(head))));
  }

  /** Единица видео потеряна до расшифровщика: дельты после неё декодеру не нужны до ключевого кадра. */
  private missed() {
    this.gap = { asked: false };
    this.opener?.missed();
  }

  /** `true` — сейчас с единицей сделать нечего, но может появиться ключ или хозяин. */
  private async process(unit: Unit<F>): Promise<boolean> {
    const { frame } = unit;
    const data = new Uint8Array(frame.data);
    if (data.length === 0) {
      this.count.empty++;
      this.output(frame);
      return false;
    }
    const { binding, opener } = this;
    if (!binding || !opener) return true;
    if (binding.mode === 'service') {
      if (this.media === 'video') {
        this.count.serviceVideo++;
        return false;
      }
      this.count.service++;
      this.output(frame);
      return false;
    }
    const meta = frame.getMetadata();
    const codec = codecOfMeta(meta, this.media);
    if (!codec) {
      this.count.malformed++;
      return false;
    }
    const about = { rtpTimestamp: meta.rtpTimestamp ?? frame.timestamp, stream: meta.synchronizationSource };
    const started = this.hooks.now();
    let opened: Opened = await opener.open(codec, data, about);
    // Слот ключа заменили, пока единица расшифровывалась: живой ключ с её номером есть, и вторая попытка — сразу.
    if (
      this.opener === opener &&
      !opened.ok &&
      opened.reason === 'no-key' &&
      opened.kid !== undefined &&
      binding.keys.live(opened.kid).length > 0
    )
      opened = await opener.open(codec, data, about);
    // Отвязали или привязали заново: результат прежней привязки никому не нужен.
    if (this.opener !== opener) return true;
    if (!opened.ok) {
      if (opened.reason === 'no-key') {
        unit.kid = opened.kid ?? null;
        return true;
      }
      if (opened.reason === 'await-key' && this.gap && !this.gap.asked) {
        // Просим не раньше, чем ключ отправителя заработал: иначе и новый ключевой кадр было бы не открыть.
        this.gap.asked = true;
        this.askKeyFrame();
      }
      return false;
    }
    if (opened.via === 'cfe1') {
      clock(this.timing, this.hooks.now() - started);
      replace(frame, opened.data);
      this.count.opened++;
      this.gap = null;
    } else this.count.sfu++;
    this.output(frame);
    if (opened.via === 'cfe1' && this.media === 'video' && !this.firstEmitted) {
      this.firstEmitted = true;
      this.hooks.firstEmit?.();
    }
    return false;
  }

  /** Удержание начала стерео-дорожки (R182) — после расшифровки: до неё байт TOC не прочитать. */
  private output(frame: F) {
    if (this.media === 'video') return this.deliver(frame);
    const meta = frame.getMetadata();
    const stamp = meta.rtpTimestamp ?? frame.timestamp;
    const red = codecOfMeta(meta, 'audio') === 'red';
    const ready = this.gate.push(frame, {
      ssrc: meta.synchronizationSource ?? 0,
      rtpTimestamp: stamp ?? 0,
      // Без метки RTP запас не сосчитать — тогда не держим вовсе.
      stereo: stamp === undefined ? null : opusStereo(new Uint8Array(frame.data), red),
      arrivalMs: this.hooks.now(),
    });
    for (const item of ready) this.deliver(item);
  }

  private deliver(frame: F) {
    this.count.emitted++;
    this.hooks.emit(frame);
  }
}

function addOpener(sum: Record<(typeof RECEIVE_COUNTERS)[number], number>, { counters }: FrameOpener) {
  sum.auth += counters.auth;
  sum.replaySeen += counters['replay-seen'];
  sum.replayOld += counters['replay-old'];
  sum.malformed += counters.malformed;
  sum.awaitKey += counters['await-key'];
  sum.order += counters.order;
  sum.orderFloor += counters['order-floor'];
  sum.late += counters.late;
  sum.noTimestamp += counters['no-timestamp'];
  sum.redKept += counters['red-kept'];
  sum.redCut += counters['red-cut'];
}
