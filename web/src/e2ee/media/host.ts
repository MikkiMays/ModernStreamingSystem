import { own } from '../cfe1/bytes';
import { isVideo, type Kind } from '../cfe1/core';
import { WorkerClock } from './clock';
import * as guard from './guard';
import type { End, Keeper, Role } from './guard';
import { KeyStore } from './key-store';
import { isGeneration, withLimit } from './limits';
import { remember } from './marks';
import type {
  CipherStats,
  FromWorker,
  KeyLimit,
  KeyTimes,
  Order,
  PipeOptions,
  PipeStats,
  ToWorker,
} from './messages';
import type { Media, Mode } from './pipes';
import { cipherSupport, type CipherSupport } from './support';
import { reports, type Report } from './reports';
import { singleNal } from './sdp';
import { deadline, every } from './timers';
import { decodedOf, flowOf, FlowWatch, StartWatch, type Counts } from './watch';

/**
 * Главный поток шифрования: ставит преобразования, рассказывает воркеру, чьи они, и держит всё, что нужно следующему
 * воркеру, если этот умрёт. SDK о шифровании не знает; о SDK здесь не знает никто (`livekit.ts`).
 *
 * Правило одно: у каждого отправителя и приёмника преобразование стоит с того же синхронного отрезка, в котором он
 * появился. Чей это поток, выясняется потом — воркер до этого ничего не пропускает. Перехваты и память о взятых
 * соединениях — у страницы, а не здесь (`guard.ts`).
 */

export type Breach =
  /** На конце нет нашего преобразования: он остановлен — или принадлежит другому экземпляру (`InvalidAccessError`). */
  | { type: 'uncovered'; end: End; role: Role; media: Media; error: string }
  /** Медиа шло мимо воркера и остановлено: дорожка отправителя снята, приёмника — выключена. */
  | { type: 'bypass'; end: End; role: Role; media: Media; missed: number }
  /**
   * Воркера больше нет, и нового не будет: шифровать и расшифровывать нечем. Для вызывающего это конец сеанса: `uncovered`,
   * которые придут следом от попыток комнаты переподключиться, — не новые происшествия.
   */
  | { type: 'worker-lost' }
  /** Воркер не применил сообщение отправки и больше ничего не отправляет; `about` — только вид сообщения. */
  | { type: 'control'; about: string };

export type SendKeyAnswer =
  /** Ушёл воркеру. */
  | 'sent'
  /** Поколение не больше уже отданного этим экземпляром. */
  | 'old'
  /** Эти байты на странице уже были ключом отправки: нужен другой ключ. */
  | 'reused'
  /** Воркера нет или он ещё не поднялся: шифровать нечем. Ключ не израсходован. */
  | 'off';

export interface CipherEvents {
  /** Счётчик ключа отправки подходит к концу: пора менять поколение. */
  rotate(generation: number): void;
  /** Новый воркер поднялся и работает: нужен свежий ключ отправки. */
  restarted(): void;
  /** `at` — миг ({@link MediaCipher.clock}), когда метка впервые сошлась на ключе. После перезапуска воркера — повторно. */
  firstOpen(identity: string, generation: number, at: number): void;
  /** Счёт отказов ключа кончился, он отключён. */
  exhausted(identity: string, generation: number): void;
  /** Для единицы нет работающего ключа. */
  noKey(identity: string, kid: number): void;
  /** Ключ приёма не поставлен; повторять незачем. */
  keyRefused(identity: string, generation: number): void;
  /**
   * Этому отправителю нужен ключевой кадр, а из воркера его не добиться: метода у преобразования нет (Chromium, Edge) или
   * кодировщик отказал. Не чаще раза в секунду на отправителя.
   */
  keyFrame(sender: RTCRtpSender): void;
  /**
   * Отправитель кодирует тем, с чем шифр не работает, — H.264 без нарезки на пакеты. Согласовать его слой не даёт
   * (`sdp.ts`), и это вторая черта. Наружу открытым не уходит ничего, но и у получателей ничего не собирается. Один раз
   * на отправителя и кодек.
   */
  unsupportedCodec(sender: RTCRtpSender, codec: { mimeType: string; fmtp: string }): void;
  /**
   * Об открытом соединении движок не отвечает уже десять секунд: не идёт ли на нём медиа мимо воркера, сказать некому.
   * Это не обход: преобразования на месте, и слой ничего не останавливает. Один раз на молчание: ответило — и замолчало
   * снова — ещё раз.
   */
  unwatched(pc: RTCPeerConnection): void;
  breach(what: Breach): void;
}
export interface CipherOptions {
  createWorker(): Worker;
  events: CipherEvents;
  /** Удержание начала стерео-дорожки, мс (R182). */
  holdMs?: number;
  order?: Order;
  /** Как часто сверять, не идёт ли медиа мимо воркера. */
  watchMs?: number;
}
/** Счётчики воркера и сторожа старта по концам. */
export interface HostStats extends CipherStats {
  /** Привязки и отвязки, назвавшие поток, которого у приёмника уже — или ещё — нет: они не действуют. */
  staleBindings: number;
  /** `excess` — наибольшее, что сторож насчитал мимо воркера ({@link FlowWatch.largest}). */
  pipes: (PipeStats & { startStalls: number; startRequests: number; excess: number })[];
}

/** За столько воркер обязан подняться; дольше — либо не загрузился, либо умер при рождении. */
const READY_MS = 10_000;
const REPLY_MS = 3000;
const WATCH_MS = 500;
const START_POLL_MS = 500;
const KEY_FRAME_INTERVAL_MS = 1000;
/** За столько кадр, который движок уже посчитал, доходит до воркера: судят всегда по двум снимкам подряд. */
const SETTLE_MS = 250;
/** Столько открытое соединение вправе не отвечать, прежде чем слой об этом скажет. */
const UNWATCHED_MS = 10_000;
/** Паузы перед попытками за минуту: воркеру, который не поднимается, сразу второй раз пробовать незачем. */
const RESTARTS_MS = [0, 1000, 3000];
const RESTARTS_WINDOW_MS = 60_000;

/** Миг, который не число, — уже наступивший: для любого сравнения он раньше всех. */
const instant = (at: number) => (typeof at === 'number' && !Number.isNaN(at) ? at : Number.NEGATIVE_INFINITY);

/** Ключ из одних нулей — затёртая память: выведенное из неё посчитает всякий, а кадры выглядели бы зашифрованными. */
function checkKey(generation: number, key: Uint8Array) {
  if (!isGeneration(generation)) throw new RangeError('e2ee: generation must be u32');
  if (key.length !== 32) throw new RangeError('e2ee: key must be 32 bytes');
  if (key.every((byte) => byte === 0)) throw new RangeError('e2ee: key is wiped');
}
const errorName = (error: unknown) => (error instanceof Error ? error.name : 'Error');

/** Счётчики воркера по концам. Конца у него нет — это тоже ответ: появится — изменится. */
function countsOf({ pipes }: CipherStats): (id: number) => Counts {
  const counts = new Map(
    pipes.map(({ id, send, receive }) => [
      id,
      { seen: (send ?? receive)?.in ?? 0, handed: receive ? receive.emitted - receive.empty : 0 },
    ]),
  );
  return (id) => counts.get(id) ?? { seen: -1, handed: 0 };
}

interface Binding {
  /** Поток, ради которого приёмник привязан; у отправителя его нет. */
  stream: string | null;
  message: Extract<ToWorker, { t: 'bind-sender' | 'bind-receiver' }>;
}
interface EndRecord {
  end: WeakRef<End>;
  pc: WeakRef<RTCPeerConnection>;
  options: PipeOptions;
  /** Преобразования нет, и конец ждёт нового воркера ({@link MediaCipher.cover}) — или остановлен совсем: его не вернут. */
  bare: 'waiting' | 'stopped' | null;
  binding: Binding | null;
  /** Потоки, под которые приёмник отдан сейчас; `null` — события `track` о нём ещё не было. */
  streams: ReadonlySet<string> | null;
  /** Привязка к потоку, о котором события ещё не было: действует с ним, а до него — нет. */
  pending: Binding | null;
  hold: number | null;
  flow: FlowWatch;
  /** Приёмник выключен сторожем; вернёт его только новое преобразование ({@link MediaCipher.renew}). */
  tripped: boolean;
  /** Когда о ключевом кадре этого отправителя сказано в последний раз — и отложенный повтор. */
  keyFrameAt: number;
  keyFrameLater: ReturnType<typeof setTimeout> | undefined;
  /** Негодные кодеки, о которых уже сказано. */
  refusedCodecs: Set<string>;
  start: StartWatch | null;
  startStalls: number;
  startRequests: number;
}
interface Request {
  /** Начать отсчёт срока ответа. */
  arm(): void;
  settle(stats: CipherStats | null): void;
}

export class MediaCipher {
  readonly support: CipherSupport;
  /** Чья это дорожка — когда отправитель только появился; `null` — узнается позже. */
  resolveSender: ((sender: RTCRtpSender, track: MediaStreamTrack) => Kind | null) | null = null;
  private readonly options: CipherOptions;
  private holdMs: number;

  private worker: Worker | null = null;
  /** Умерший, пока нового нет. */
  private corpse: Worker | null = null;
  /** Воркер поднялся и знает сроки: миги ему можно слать сразу. */
  private ready = false;
  private workerClock = new WorkerClock();
  private stopWaiting: (() => void) | null = null;
  private restarts: number[] = [];
  /** Прежний воркер умер, а новый ещё не поднялся. */
  private restarting = false;
  /** Воркера нет, и новый — после паузы. */
  private paused: { over: Promise<void>; end(): void } | null = null;
  /** О несработавшем управлении отправкой этого воркера уже сказано. */
  private controlLost = false;

  /** Чем этот экземпляр отвечает охране за соединения, которые взял. */
  private readonly keeper: Keeper & { gone: boolean } = {
    gone: false,
    claimed: () => this.prune(),
    cover: (end, pc, role, media) => this.cover(end, pc, role, media),
    uncovered: (end, role, media, error) => this.report(end, role, media, error),
    given: (receiver, streams) => this.given(receiver, streams),
    pause: () => this.paused?.over ?? null,
    resolve: (sender, track) => this.resolve(sender, track),
    foreign: () => void this.foreign++,
  };
  private readonly ids = new WeakMap<End, number>();
  private readonly ends = new Map<number, EndRecord>();
  /** Концы других экземпляров, о которых уже сказано. */
  private readonly others = new WeakSet<End>();
  private nextId = 1;
  private foreign = 0;
  private stale = 0;

  private readonly keys = new KeyStore();
  /** Наибольшее поколение ключа отправки, отданное воркеру этим экземпляром. */
  private newest = -1;
  /** Пределы перехода; ни один не покрывает другого. */
  private limits: KeyLimit[] = [];
  /** Первый ключ нового воркера: кадры прежнего пропали, и дельты без ключевого кадра никому не нужны. */
  private refresh = false;
  /** Устройства, о снятии которых воркер ещё не ответил: всё, что он говорит об этих строках, — о прежних. */
  private readonly forgetting = new Map<string, number>();

  private readonly requests = new Map<number, Request>();
  private nextRequest = 1;
  private readonly stopGuard: () => void;
  private stopStarts: (() => void) | null = null;
  /** Соединения, которые сторож сейчас спрашивает: следующий опрос — только после ответа или срока. */
  private readonly asking = {
    flow: new WeakSet<RTCPeerConnection>(),
    start: new WeakSet<RTCPeerConnection>(),
  };
  /** С какого мига движок не отвечает о соединении; `null` — об этом уже сказано. */
  private readonly unanswered = new WeakMap<RTCPeerConnection, number | null>();

  constructor(options: CipherOptions) {
    this.options = options;
    this.holdMs = options.holdMs ?? 0;
    this.support = cipherSupport();
    this.start();
    this.stopGuard = every(options.watchMs ?? WATCH_MS, () => this.guardEnds());
  }

  /** Часы слоя: по ним — каждый миг, который ему называют и который называет он. Перевод настенных их не сдвигает. */
  static clock(): number {
    return performance.now();
  }

  /**
   * Сколько раз кто-то, кроме нас, пробовал сменить или снять преобразование покрытого конца. Не тревога: SDK и сам
   * сбрасывает его на видеоподписках, а слой этого не даёт.
   */
  get foreignTransforms(): number {
    return this.foreign;
  }

  // --- Воркер ---

  private start() {
    const worker = this.options.createWorker();
    this.worker = worker;
    this.corpse = null;
    this.workerClock = new WorkerClock();
    this.controlLost = false;
    worker.onmessage = ({ data }: MessageEvent<FromWorker>) => this.hear(data);
    worker.onerror = worker.onmessageerror = () => this.died();
    this.stopWaiting = deadline(READY_MS, () => this.died());
    this.post({
      t: 'init',
      holdMs: this.holdMs,
      order: this.options.order ?? { audio: 'count', video: 'count' },
      floors: this.keys.floors(),
    });
  }

  /** Воркер поднялся, и его часы известны: теперь сроки есть чем перевести. До этого он ничего не шифрует и не открывает. */
  private arm() {
    this.ready = true;
    this.keys.prune(MediaCipher.clock());
    this.post({
      t: 'arm',
      expires: this.limits.map(({ upTo, at }) => ({ upTo, at: this.workerClock.toWorker(at) })),
      terms: this.keys.terms().map((term) => ({ ...term, ...this.times(term) })),
    });
  }
  /** Сроки ключа — часами воркера. */
  private times({ silentAt, dropAt }: KeyTimes): KeyTimes {
    const at = (page: number | null) => (page === null ? null : this.workerClock.toWorker(page));
    return { silentAt: at(silentAt), dropAt: at(dropAt) };
  }

  private post(message: ToWorker, transfer: Transferable[] = []) {
    this.worker?.postMessage(message, transfer);
  }

  private hear(message: FromWorker) {
    if ('now' in message) this.workerClock.heard(message.now, MediaCipher.clock());
    switch (message.t) {
      case 'ready':
        this.arm();
        this.stopWaiting?.();
        for (const request of this.requests.values()) request.arm();
        if (this.restarting) {
          this.restarting = false;
          this.emit('restarted');
        }
        return;
      case 'stats':
        return this.requests.get(message.request)?.settle(message.stats);
      case 'rotate':
        return this.emit('rotate', message.generation);
      case 'send-key-set':
        // Отменённый следующим — не беда; не включился последний — отправка идёт не тем ключом, который назначили.
        if (!message.ok && message.generation === this.newest) this.control('send-key');
        return;
      case 'failed':
        if (['init', 'arm', 'send-key', 'send-expire', 'unknown'].includes(message.about))
          this.control(message.about);
        return;
      case 'tops':
        return this.keys.raise({
          tops: message.tops.filter(({ identity }) => !this.forgetting.has(identity)),
          floors: message.floors.filter(({ identity }) => !this.forgetting.has(identity)),
        });
      case 'forgotten': {
        const left = (this.forgetting.get(message.identity) ?? 1) - 1;
        if (left > 0) this.forgetting.set(message.identity, left);
        else this.forgetting.delete(message.identity);
        return;
      }
      case 'first-emit':
        return this.watchStart(message.id);
      case 'key-frame-unmet':
        return this.wantKeyFrame(message.id);
    }
    const { identity } = message;
    if (this.forgetting.has(identity)) return;
    switch (message.t) {
      case 'first-open':
        return this.emit(
          'firstOpen',
          identity,
          message.generation,
          this.workerClock.toPage(message.at, MediaCipher.clock()),
        );
      case 'no-key':
        return this.emit('noKey', identity, message.kid);
      case 'exhausted':
        this.keys.exhaust(identity, message.generation);
        return this.emit('exhausted', identity, message.generation);
      case 'receive-key-set':
        if (message.ok) return;
        this.keys.drop(identity, message.generation);
        return this.emit('keyRefused', identity, message.generation);
    }
  }

  private control(about: string) {
    if (this.controlLost) return;
    this.controlLost = true;
    this.emit('breach', { type: 'control', about });
  }

  /** Ошибка в обработчике вызывающего — его ошибка: слой от неё не останавливается. */
  private emit<Name extends keyof CipherEvents>(name: Name, ...args: Parameters<CipherEvents[Name]>) {
    if (this.keeper.gone) return;
    try {
      (this.options.events[name] as (...args: unknown[]) => void)(...args);
    } catch (error) {
      reportError(error);
    }
  }

  /** Прежний воркер больше ничего не скажет, и ждать от него нечего. */
  private stop() {
    this.stopWaiting?.();
    const { worker } = this;
    this.worker = null;
    this.ready = false;
    if (worker) {
      this.corpse = worker;
      worker.onmessage = worker.onerror = worker.onmessageerror = null;
      worker.terminate();
    }
    this.forgetting.clear();
    for (const request of [...this.requests.values()]) request.settle(null);
  }

  /** Воркер умер — или так и не поднялся: это тоже потраченная попытка, и говорить о ней нечего. */
  private died() {
    this.stop();
    const now = MediaCipher.clock();
    this.restarts = this.restarts.filter((at) => now - at < RESTARTS_WINDOW_MS);
    const wait = RESTARTS_MS[this.restarts.length];
    // Старый путь второй раз не поднять: потоки конца отдаются один раз.
    if (this.support.api !== 'script' || wait === undefined) return this.lost();
    this.restarts.push(now);
    this.restarting = true;
    if (wait === 0) return this.restart();
    let end!: () => void;
    const over = new Promise<void>((resolve) => (end = resolve));
    const timer = setTimeout(() => this.restart(), wait);
    this.stopWaiting = () => clearTimeout(timer);
    this.paused = { over, end };
  }

  /**
   * Новый воркер вместо умершего. Всё, что знал прежний, рассказывается заново — кроме ключа отправки: его счётчик умер
   * вместе с воркером, а начать под тем же ключом заново нельзя.
   */
  private restart() {
    this.prune();
    try {
      this.start();
    } catch {
      this.stop();
      return this.lost();
    }
    this.refresh = true;
    for (const message of this.keys.replay()) this.post(message);
    for (const [id, record] of this.ends) {
      const { end, pc, options, binding, hold } = record;
      // Счётчики нового воркера — с нуля, а первая единица его привязки ещё впереди.
      record.start = null;
      record.flow.reset();
      const [alive, connection] = [end.deref(), pc.deref()];
      if (!alive || !connection) continue;
      if (!this.transform(alive, connection, options)) {
        this.halt(record);
        continue;
      }
      if (record.bare === 'waiting') {
        if (options.role === 'receive') guard.resume(alive as RTCRtpReceiver);
        record.bare = null;
      }
      if (hold !== null) this.post({ t: 'hold', ms: hold, id });
      if (!binding) continue;
      this.post(binding.message);
      if (options.role === 'receive' && options.media === 'video') this.post({ t: 'key-frame', id });
    }
    this.resume();
  }
  /** Ждать больше нечего: воркер есть — или его не будет. */
  private resume() {
    this.paused?.end();
    this.paused = null;
  }
  /** Остановить конец совсем. Закрытого соединения не трогаем: из него ничего не уйдёт, а выключилась бы камера человека. */
  private halt(record: EndRecord) {
    const [end, pc] = [record.end.deref(), record.pc.deref()];
    record.bare = 'stopped';
    if (end && pc && pc.connectionState !== 'closed') guard.stop(end, record.options.role, pc);
  }

  /** Нового воркера не будет: останавливаются все, как в конце сеанса. */
  private lost() {
    for (const record of this.ends.values()) {
      const [end, pc] = [record.end.deref(), record.pc.deref()];
      if (record.bare === 'waiting' && end && pc) this.uncover(end, pc, record.options, 'InvalidStateError');
      this.halt(record);
    }
    this.corpse = null;
    this.resume();
    this.emit('breach', { type: 'worker-lost' });
  }

  async stats(): Promise<HostStats> {
    const { pipes, ...rest } = await this.ask();
    return {
      ...rest,
      staleBindings: this.stale,
      pipes: pipes.map((pipe) => {
        const { startStalls = 0, startRequests = 0, flow } = this.ends.get(pipe.id) ?? {};
        return { ...pipe, startStalls, startRequests, excess: flow?.largest ?? 0 };
      }),
    };
  }
  /** Счётчики воркера; молчание дольше срока — его смерть. */
  private ask(): Promise<CipherStats> {
    if (!this.worker) return Promise.reject(new Error('e2ee: no worker'));
    return new Promise((resolve, reject) => {
      const id = this.nextRequest++;
      let stop: (() => void) | null = null;
      const request: Request = {
        arm: () => {
          stop ??= deadline(REPLY_MS, () => this.died());
        },
        settle: (stats) => {
          stop?.();
          this.requests.delete(id);
          if (stats) resolve(stats);
          else reject(new Error('e2ee: worker has gone'));
        },
      };
      this.requests.set(id, request);
      if (this.ready) request.arm();
      this.post({ t: 'stats', request: id });
    });
  }

  // --- Ключи ---

  /**
   * Что стало с ключом отправки, говорит {@link SendKeyAnswer}. Поколения растут у каждого экземпляра свои, а байты —
   * одни на страницу (`marks.ts`): ключ помечен до того, как ушёл, и второй раз не уйдёт никому.
   */
  setSendKey(generation: number, key: Uint8Array): SendKeyAnswer {
    checkKey(generation, key);
    if (!this.worker || this.restarting) return 'off';
    if (generation <= this.newest) return 'old';
    const mine = own(key);
    try {
      if (!remember(mine)) return 'reused';
      this.newest = generation;
      this.post({ t: 'send-key', generation, key: mine });
    } finally {
      mine.fill(0);
    }
    if (this.refresh) this.requestKeyFrame();
    this.refresh = false;
    return 'sent';
  }

  /** Поколениями не больше `upTo` после мига `at` ({@link clock}) воркер не шифрует. Пределы копятся; отменить нельзя. */
  expireSendKeys(upTo: number, at: number): void {
    if (!isGeneration(upTo)) throw new RangeError('e2ee: generation must be u32');
    if (this.keeper.gone) return;
    const limit = { upTo, at: instant(at) };
    this.limits = withLimit(this.limits, limit, MediaCipher.clock());
    if (this.ready) this.post({ t: 'send-expire', upTo, at: this.workerClock.toWorker(limit.at) });
  }

  /**
   * Просить ключевой кадр у каждого отправителя видео; чаще раза в секунду на отправителя — откладывается, а не теряется.
   *
   * Добиться его воркер умеет не везде: в Chromium и Edge у преобразования отправителя такого метода нет. Тогда слой
   * говорит о нём событием {@link CipherEvents.keyFrame} и больше ничего не делает — параметры отправителя он не меняет
   * никогда: между `getParameters()` и `setParameters()` SDK это сломало бы вызов SDK. `livekit.ts` события пока не
   * слушает: свои правки параметров SDK проводит под собственным замком, и как встать в ту же очередь, решит шаг
   * встраивания. До него в этих движках картину возвращают просьбы принимающих.
   */
  requestKeyFrame(): void {
    this.post({ t: 'send-key-frame' });
  }
  private wantKeyFrame(id: number) {
    const record = this.ends.get(id);
    if (!record || record.keyFrameLater !== undefined) return;
    const left = record.keyFrameAt + KEY_FRAME_INTERVAL_MS - MediaCipher.clock();
    if (left > 0) {
      record.keyFrameLater = setTimeout(() => {
        record.keyFrameLater = undefined;
        this.wantKeyFrame(id);
      }, Math.ceil(left));
      return;
    }
    const sender = record.end.deref();
    if (!sender || record.pc.deref()?.connectionState === 'closed') return;
    record.keyFrameAt = MediaCipher.clock();
    this.emit('keyFrame', sender as RTCRtpSender);
  }

  addReceiveKey(identity: string, generation: number, key: Uint8Array): void {
    checkKey(generation, key);
    if (this.keeper.gone) return;
    this.keys.prune(MediaCipher.clock());
    const message = this.keys.add(identity, generation, key);
    if (message) this.post(message);
    else this.emit('keyRefused', identity, generation);
  }
  silenceReceiveKey(identity: string, generation: number, silent: boolean): void {
    if (this.keeper.gone) return;
    this.keys.silence(identity, generation, silent);
    this.post({ t: 'silence-key', identity, generation, silent });
  }
  removeReceiveKey(identity: string, generation: number): void {
    if (this.keeper.gone) return;
    this.keys.remove(identity, generation);
    this.post({ t: 'drop-key', identity, generation });
  }
  /** Сроки ключа приёма по {@link clock}: с `silentAt` молчит, с `dropAt` его нет. */
  setReceiveKeyTimes(identity: string, generation: number, { silentAt, dropAt }: KeyTimes): void {
    if (this.keeper.gone) return;
    this.keys.prune(MediaCipher.clock());
    const known = (at: number | null) => (at === null ? null : instant(at));
    const times = { silentAt: known(silentAt), dropAt: known(dropAt) };
    this.keys.schedule(identity, generation, times);
    if (this.ready) this.post({ t: 'key-times', identity, generation, ...this.times(times) });
  }
  /** Устройство отправителя ушло или сменилось — звать до первого ключа нового. */
  forget(identity: string): void {
    if (this.keeper.gone) return;
    this.keys.forget(identity);
    if (!this.worker) return;
    this.forgetting.set(identity, (this.forgetting.get(identity) ?? 0) + 1);
    this.post({ t: 'forget', identity });
  }

  // --- Перехваты ---

  rtcConfig(base: RTCConfiguration = {}): RTCConfiguration {
    return { ...base, encodedInsertableStreams: true } as RTCConfiguration;
  }

  /**
   * Брать под шифрование новые соединения страницы; звать до первого. Возвращённое снимает заявку, и только оно: после
   * {@link dispose} она стоит, и любому новому соединению — в том числе с одними данными — отказано.
   *
   * Правила вызывающего:
   * - Порядок конца: закрыть комнату → {@link dispose} → снять заявку. Снятая возвращает страницу обычным соединениям, и
   *   переподключение ещё живой комнаты — такое же обычное, поэтому во время разговора её не снимают никогда.
   * - Соединения, открытые до `install()`, закрыть до начала зашифрованной встречи: старших слой не видит, пока на них не
   *   вызовут то, что он перехватывает. То же с собственным соединением страницы, которому шифрование не нужно: открыть
   *   его до заявки и закрыть — или открыть, когда она снята.
   * - Конструктор из другого окна (iframe) слою этой страницы не подвластен: соединений таким не открывать.
   */
  install(): () => void {
    return guard.claim(this.keeper);
  }

  /**
   * Преобразование — в том же отрезке, в котором конец появился: поставленное позже движок вправе не заметить, даже если
   * свойство его показывает. Воркера в паузе нет — годится умерший: такой конец молчит, а новый воркер его заберёт. Движок,
   * который умершего не берёт, позднее преобразование слушается; до него приёмник выключен, а описание ждёт (`guard.ts`).
   */
  private cover(end: End, pc: RTCPeerConnection, role: Role, media: Media): boolean {
    const options = { id: this.nextId++, role, media };
    const bare = this.paused && !this.silenced(end, options) ? 'waiting' : null;
    if (!this.paused && !this.transform(end, pc, options)) return false;
    if (bare && role === 'receive') guard.stop(end, role, pc);
    this.ids.set(end, options.id);
    this.ends.set(options.id, {
      end: new WeakRef(end),
      pc: new WeakRef(pc),
      options,
      bare,
      binding: null,
      streams: null,
      pending: null,
      hold: null,
      flow: new FlowWatch(role === 'receive' && media === 'video'),
      tripped: false,
      keyFrameAt: Number.NEGATIVE_INFINITY,
      keyFrameLater: undefined,
      refusedCodecs: new Set(),
      start: null,
      startStalls: 0,
      startRequests: 0,
    });
    return true;
  }

  private silenced(end: End, options: PipeOptions): boolean {
    try {
      this.script(end, options);
      return true;
    } catch {
      return false;
    }
  }
  private transform(end: End, pc: RTCPeerConnection, options: PipeOptions): boolean {
    try {
      if (!this.worker) throw new DOMException('e2ee: no worker', 'InvalidStateError');
      if (this.support.api === 'script') this.script(end, options);
      else if (this.support.api === 'streams') this.streams(end, options);
      else throw new DOMException('e2ee: no transform API', 'NotSupportedError');
      return true;
    } catch (error) {
      this.uncover(end, pc, options, errorName(error));
      return false;
    }
  }
  private uncover(end: End, pc: RTCPeerConnection, { role, media }: PipeOptions, error: string) {
    if (!this.silent(pc)) guard.refuse(pc);
    this.report(end, role, media, error);
  }
  private script(end: End, options: PipeOptions) {
    const transform: unknown = new RTCRtpScriptTransform((this.worker ?? this.corpse)!, options);
    guard.setTransform(end, options.role, transform);
    if ((end as unknown as { transform: unknown }).transform !== transform)
      throw new DOMException('e2ee: transform was not set', 'InvalidStateError');
  }
  private streams(end: End, options: PipeOptions) {
    const { readable, writable } = guard.encodedStreams(end, options.role);
    this.post({ t: 'streams', ...options, readable, writable }, [
      readable,
      writable,
    ] as unknown as Transferable[]);
  }
  /** Конец этого соединения без преобразования молчит сам. Признак мог до соединения и не дойти — спрашиваем его. */
  private silent(pc: RTCPeerConnection): boolean {
    const config = pc.getConfiguration() as { encodedInsertableStreams?: boolean };
    return this.support.closedFailure && config.encodedInsertableStreams === true;
  }
  private report(end: End, role: Role, media: Media, error: string) {
    this.emit('breach', { type: 'uncovered', end, role, media, error });
  }

  /** Концы закрытых и собранных соединений: движок их потоки сам не закрывает. */
  private prune() {
    for (const [id, { end, pc }] of this.ends) {
      const connection = pc.deref();
      if (end.deref() && connection && connection.connectionState !== 'closed') continue;
      this.ends.delete(id);
      this.post({ t: 'end', id });
    }
    this.keys.prune(MediaCipher.clock());
  }

  // --- Привязки ---

  private resolve(sender: RTCRtpSender, track: MediaStreamTrack) {
    let kind: Kind | null = null;
    try {
      kind = this.resolveSender?.(sender, track) ?? null;
    } catch (error) {
      reportError(error);
    }
    if (kind !== null) this.bindSender(sender, kind);
  }

  private record(end: End): EndRecord | null {
    return (guard.keeperOf(end) === this.keeper && this.ends.get(this.ids.get(end)!)) || null;
  }
  /** Конец, который вызывающий привязывает. Чужой и неизвестный — `null`: неизвестный остановлен, о чужом сказано. */
  private mine(end: End, role: Role, kind: Kind): EndRecord | null {
    if (this.keeper.gone) return null;
    const owner = guard.keeperOf(end);
    if (owner === this.keeper) return this.record(end);
    const media = isVideo(kind) ? 'video' : 'audio';
    if (!owner || owner.gone) {
      if (guard.stray(end, role)) this.report(end, role, media, 'NotFoundError');
    } else if (!this.others.has(end)) {
      this.others.add(end);
      this.report(end, role, media, 'InvalidAccessError');
    }
    return null;
  }
  private bind(record: EndRecord, binding: Binding) {
    record.binding = binding;
    record.start = null;
    record.flow.reset();
    this.post(binding.message);
  }
  bindSender(sender: RTCRtpSender, kind: Kind): void {
    const record = this.mine(sender, 'send', kind);
    if (record)
      this.bind(record, { stream: null, message: { t: 'bind-sender', id: record.options.id, kind } });
  }

  /**
   * Чей поток `stream` в этом приёмнике. Приёмник сервер отдаёт под разные потоки, а SDK о конце прежнего говорит когда
   * придётся, поэтому привязка принадлежит потоку: ушёл поток — её нет, и о потоке, которого у приёмника нет, слушать
   * незачем. Новый поток SDK вправе назвать раньше, чем до события `track` дошла очередь у нас: такая привязка ждёт его.
   */
  bindReceiver(receiver: RTCRtpReceiver, identity: string, kind: Kind, mode: Mode, stream: string): void {
    const record = this.mine(receiver, 'receive', kind);
    if (!record) return;
    const { id } = record.options;
    const binding: Binding = { stream, message: { t: 'bind-receiver', id, identity, kind, mode } };
    if (!record.streams || record.streams.has(stream)) return this.bindTo(receiver, record, binding);
    record.pending = binding;
    this.stale++;
  }
  /** Приёмник снова нужен. Снятый сторожем — только с новым преобразованием, остановленный совсем — уже никогда. */
  private bindTo(receiver: RTCRtpReceiver, record: EndRecord, { stream, message }: Binding) {
    if (record.tripped && !record.bare) this.renew(receiver, record);
    this.bind(record, { stream, message: { ...message, id: record.options.id } });
  }
  /**
   * Приёмник, у которого медиа шло мимо воркера: прежнего преобразования на нём могло уже и не быть. Включают его, когда
   * новое поставлено и читается с конца; не встало — остановлен совсем, а воркера пока нет — включит {@link restart}.
   * Номер у нового свой: привязка, обогнавшая его по дороге к воркеру, досталась бы прежней трубе.
   */
  private renew(receiver: RTCRtpReceiver, record: EndRecord) {
    if (this.paused) {
      record.bare = 'waiting';
      record.tripped = false;
      return;
    }
    const pc = record.pc.deref();
    const { options, hold } = record;
    const next = { ...options, id: this.nextId++ };
    if (!pc || !this.transform(receiver, pc, next)) return this.halt(record);
    this.ends.delete(options.id);
    this.post({ t: 'end', id: options.id });
    record.options = next;
    record.tripped = false;
    this.ids.set(receiver, next.id);
    this.ends.set(next.id, record);
    if (hold !== null) this.post({ t: 'hold', ms: hold, id: next.id });
    if (next.media === 'video') this.post({ t: 'key-frame', id: next.id });
    guard.resume(receiver);
  }
  unbindReceiver(receiver: RTCRtpReceiver, stream: string): void {
    const record = this.record(receiver);
    if (!record) return;
    if (record.pending?.stream === stream) record.pending = null;
    if (record.binding?.stream === stream) this.unbind(record);
    else if (!record.streams?.has(stream)) this.stale++;
  }
  private unbind(record: EndRecord) {
    record.binding = record.start = null;
    this.post({ t: 'unbind-receiver', id: record.options.id });
  }

  /** Событие `track`: прежние потоки у приёмника кончились, и вместе с ними — всё, что было привязано ради них. */
  private given(receiver: RTCRtpReceiver, streams: string[]) {
    const record = this.record(receiver);
    if (!record) return;
    const { binding, pending } = record;
    record.streams = new Set(streams);
    record.pending = null;
    if (binding && !record.streams.has(binding.stream!)) this.unbind(record);
    if (!pending || !record.streams.has(pending.stream!)) return;
    this.stale--;
    this.bindTo(receiver, record, pending);
  }

  /** Без `receiver` — всем нынешним и будущим приёмникам звука. */
  setHold(ms: number, receiver?: RTCRtpReceiver): void {
    if (this.keeper.gone) return;
    if (!receiver) {
      this.holdMs = ms;
      for (const record of this.ends.values()) record.hold = null;
      this.post({ t: 'hold', ms });
      return;
    }
    const record = this.record(receiver);
    if (!record) return;
    record.hold = ms;
    this.post({ t: 'hold', ms, id: record.options.id });
  }
  releaseHold(receiver: RTCRtpReceiver): void {
    const record = this.record(receiver);
    if (record) this.post({ t: 'release', id: record.options.id });
  }

  // --- Сторожа (`watch.ts`) ---

  /** У каждого соединения опрос свой: молчание одного не держит и не замедляет остальных. Ошибка — пропущенный снимок. */
  private each(
    asking: WeakSet<RTCPeerConnection>,
    records: EndRecord[],
    look: (pc: RTCPeerConnection, records: EndRecord[]) => Promise<void>,
  ) {
    const groups = new Map<RTCPeerConnection, EndRecord[]>();
    for (const record of records) {
      const pc = record.pc.deref();
      if (pc && !asking.has(pc)) groups.set(pc, [...(groups.get(pc) ?? []), record]);
    }
    for (const [pc, group] of groups) {
      const done = () => void asking.delete(pc);
      asking.add(pc);
      look(pc, group).then(done, done);
    }
  }

  /** Не идёт ли медиа мимо воркера. Дорожку снимают с первого раза, поэтому подозрение обязан подтвердить второй снимок. */
  private guardEnds() {
    this.prune();
    const watched = [...this.ends.values()].filter(({ tripped }) => !tripped);
    this.each(this.asking.flow, watched, async (pc, records) => {
      const suspects = await this.missed(pc, records);
      if (suspects.size === 0) return;
      await new Promise((resolve) => setTimeout(resolve, SETTLE_MS));
      for (const [record, missed] of await this.missed(pc, [...suspects.keys()])) this.bypass(record, missed);
    });
  }
  /** Снимок концов и приговор по каждому (`watch.ts`): у кого медиа шло мимо и сколько. */
  private async missed(pc: RTCPeerConnection, records: EndRecord[]): Promise<Map<EndRecord, number>> {
    const suspects = new Map<EndRecord, number>();
    const { worker } = this;
    const before = countsOf(await this.ask());
    const found = await this.reports(pc, records);
    const after = countsOf(await this.ask());
    // Ответы двух разных воркеров не сравнивают.
    if (worker !== this.worker) return suspects;
    for (const [{ record, end }, report] of found) {
      const { rows } = report;
      const { id, role, media } = record.options;
      if (role === 'send') this.checkCodec(record, end as RTCRtpSender, report);
      const missed = record.flow.judge(flowOf(role, media, rows), before(id), after(id));
      if (missed > 0) suspects.set(record, missed);
    }
    return suspects;
  }
  private checkCodec({ refusedCodecs }: EndRecord, sender: RTCRtpSender, { rows, all }: Report) {
    for (const { codecId } of rows) {
      const { mimeType, sdpFmtpLine } = all.get(String(codecId)) ?? {};
      if (!singleNal(mimeType, sdpFmtpLine)) continue;
      const codec = { mimeType: String(mimeType), fmtp: String(sdpFmtpLine ?? '') };
      const name = `${codec.mimeType} ${codec.fmtp}`;
      if (refusedCodecs.has(name)) continue;
      refusedCodecs.add(name);
      this.emit('unsupportedCodec', sender, codec);
    }
  }
  /** Счётчики движка — у тех концов соединения, что ещё живы. */
  private async reports(pc: RTCPeerConnection, records: EndRecord[]) {
    const wanted = records.flatMap((record) => {
      const end = record.end.deref();
      return end ? [{ record, end, role: record.options.role }] : [];
    });
    const found = await reports(pc, wanted);
    this.answered(pc, found.size === wanted.length);
    return found;
  }
  /** Молчание считают от первого срока, который вышел без ответа: проспанное страницей в него не входит. */
  private answered(pc: RTCPeerConnection, all: boolean) {
    if (pc.connectionState === 'closed') return;
    if (all) return void this.unanswered.delete(pc);
    const known = this.unanswered.get(pc);
    if (known === null) return;
    const now = MediaCipher.clock();
    const from = known ?? now;
    const said = now - from >= UNWATCHED_MS;
    this.unanswered.set(pc, said ? null : from);
    if (said) this.emit('unwatched', pc);
  }

  private bypass(record: EndRecord, missed: number) {
    const { role, media } = record.options;
    const end = record.end.deref();
    if (!end) return;
    record.tripped = role === 'receive';
    record.flow.reset();
    guard.stop(end, role, record.pc.deref());
    this.emit('breach', { type: 'bypass', end, role, media, missed });
  }

  /** Первая единица видео привязки отдана декодеру: пойдёт ли оно дальше. */
  private watchStart(id: number) {
    const record = this.ends.get(id);
    if (!record?.binding) return;
    record.start = new StartWatch();
    this.stopStarts ??= every(START_POLL_MS, () => this.pollStarts());
  }

  private pollStarts() {
    const active = [...this.ends.values()].filter(({ start }) => start);
    if (active.length === 0) {
      this.stopStarts?.();
      this.stopStarts = null;
      return;
    }
    this.each(this.asking.start, active, (pc, records) => this.started(pc, records));
  }
  private async started(pc: RTCPeerConnection, records: EndRecord[]): Promise<void> {
    const watches = new Map(records.map((record) => [record, record.start]));
    const { pipes } = await this.ask();
    for (const [{ record }, report] of await this.reports(pc, records)) {
      const { start: watch, options } = record;
      const emitted = pipes.find(({ id }) => id === options.id)?.receive?.emitted;
      // Пока спрашивали движок, конец могли привязать заново.
      if (!watch || watch !== watches.get(record) || emitted === undefined) continue;
      const { stalls } = watch;
      const answer = watch.sample(MediaCipher.clock(), emitted, decodedOf(report.rows));
      record.startStalls += watch.stalls - stalls;
      if (answer === 'done') record.start = null;
      if (answer !== 'request') continue;
      record.startRequests++;
      this.post({ t: 'key-frame', id: options.id });
    }
  }

  /**
   * Конец сеанса ключей; следующий — новый экземпляр. Сначала замолкают концы соединений, которые ещё открыты: мёртвое
   * преобразование — вторая черта, а не первая. Соединения остаются под охраной (`guard.ts`), согласования у них больше нет — и у
   * новых тоже, пока заявку не снимет тот, кто её ставил ({@link install}).
   */
  dispose(): void {
    if (this.keeper.gone) return;
    this.keeper.gone = true;
    for (const record of this.ends.values()) {
      clearTimeout(record.keyFrameLater);
      this.halt(record);
    }
    this.stopGuard();
    this.stopStarts?.();
    this.stop();
    this.corpse = null;
    this.resume();
    this.keys.clear();
    this.ends.clear();
  }
}
