import { be32, concat, hex, own, readBe32, type Bytes } from './bytes';

/**
 * CFE1, ядро: вывод ключа и соли, nonce, единица, счётчик отправки, окно повтора и ключи приёма. О кодеках, кадрах и
 * WebRTC здесь не известно ничего (`frame.ts`).
 *
 * Формат закреплён спецификацией CFE1 (редакция 6) и эталонными векторами (`vectors/`): другая реализация обязана дать
 * те же байты, поэтому числа здесь не меняются без новой редакции формата.
 */

const SUITE = 1;
const MAGIC = new Uint8Array([0x43, 0x46, 0x45, 0x31]); // «CFE1»
/** Хвост единицы: счётчик (4 байта) и номер ключа (1). */
export const TRAILER = 5;
/** Здесь пора менять поколение. Запас до предела — чтобы смена не была срочной. */
const COUNTER_ROTATE = 2 ** 31;
/** Счётчик — 32 бита: дальше nonce пошли бы по кругу, поэтому не шифруется ничего. */
const COUNTER_LIMIT = 2 ** 32;
export const WINDOW_SIZE = 4096;
/** Поколения `g` и `g + 256` делят номер. Больше четырёх живых сразу слой ключей не держит. */
const KEYS_PER_KID = 4;
/** Сколько снятых поколений отправителя помнят свою вершину окна. */
const REMOVED_MEMORY = 64;
const FAILURE_LIMIT = 2 ** 16;
const NO_KEY_INTERVAL_MS = 250;

/** Вид дорожки — в проверяемых данных: сервер не может выдать показ экрана за камеру или звук показа за голос. */
export const KIND = { microphone: 0, screenAudio: 1, camera: 2, screen: 3 } as const;
export type Kind = (typeof KIND)[keyof typeof KIND];
export const isVideo = (kind: Kind) => kind === KIND.camera || kind === KIND.screen;

/** Кодек — там же: тип нагрузки приёмнику называет сервер, и кадр одного кодека не должен сойти за другой. */
export const CODEC = { opus: 1, vp8: 2, vp9: 3, h264: 4, h265: 5, av1: 6 } as const;
export type CodecId = (typeof CODEC)[keyof typeof CODEC];

/** Длина метки в байтах. Её назначает вид дорожки (§3), и параметра для неё нет. */
export const tagBytesOf = (kind: Kind) => (isVideo(kind) ? 16 : 8);

export interface FrameKeys {
  generation: number;
  /** Номер ключа в хвосте единицы — младший байт поколения. */
  kid: number;
  aead: CryptoKey;
  salt: Uint8Array;
}

const hkdf = (info: string) => ({
  name: 'HKDF',
  hash: 'SHA-256',
  salt: new Uint8Array(0),
  info: new TextEncoder().encode(info),
});

/**
 * Материал отправителя `K_send[g]` (32 байта) → ключ AES-256-GCM и соль nonce. На входе байты, а не `CryptoKey`: на iOS
 * с заблокированным экраном передача ключа между потоками бросает `DataCloneError`. Своя копия байтов затирается;
 * массив вызывающего остаётся за ним.
 */
export async function deriveFrameKeys(material: Uint8Array, generation: number): Promise<FrameKeys> {
  if (material.length !== 32) throw new RangeError('cfe1: key material must be 32 bytes');
  if (!Number.isInteger(generation) || generation < 0 || generation >= 2 ** 32)
    throw new RangeError('cfe1: generation must be u32');
  const copy = own(material);
  try {
    const base = await crypto.subtle.importKey('raw', copy, 'HKDF', false, ['deriveKey', 'deriveBits']);
    const [aead, salt] = await Promise.all([
      crypto.subtle.deriveKey(hkdf('cord-e2ee/1 frame key'), base, { name: 'AES-GCM', length: 256 }, false, [
        'encrypt',
        'decrypt',
      ]),
      crypto.subtle.deriveBits(hkdf('cord-e2ee/1 frame salt'), base, 96),
    ]);
    return { generation, kid: generation & 0xff, aead, salt: new Uint8Array(salt) };
  } finally {
    copy.fill(0);
  }
}

export function nonceFor(salt: Uint8Array, counter: number): Bytes {
  const nonce = own(salt);
  be32(counter).forEach((byte, i) => (nonce[8 + i]! ^= byte));
  return nonce;
}

/** Проверяемые данные единицы (§3). `open` — открытые байты кадра, которые дала раскладка кодека. */
export function aadFor(
  kind: Kind,
  codec: CodecId,
  generation: number,
  counter: number,
  open: Uint8Array,
): Bytes {
  return concat([MAGIC, new Uint8Array([SUITE, kind, codec]), be32(generation), be32(counter), open]);
}

const gcm = (keys: FrameKeys, counter: number, kind: Kind, codec: CodecId, open: Uint8Array) => ({
  name: 'AES-GCM',
  iv: nonceFor(keys.salt, counter),
  additionalData: aadFor(kind, codec, keys.generation, counter, open),
  tagLength: tagBytesOf(kind) * 8,
});

/**
 * Открытый текст → единица: шифртекст ‖ метка ‖ счётчик ‖ номер ключа.
 *
 * Счётчик здесь задаёт вызывающий — и только здесь: это дорога векторов и тестов. Кадры берут пару «ключ, счётчик» у
 * {@link SendKey}, где повторить её нельзя.
 */
export async function seal(
  keys: FrameKeys,
  counter: number,
  kind: Kind,
  codec: CodecId,
  open: Uint8Array,
  plain: Uint8Array,
): Promise<Bytes> {
  if (!Number.isInteger(counter) || counter < 0 || counter >= COUNTER_LIMIT)
    throw new RangeError('cfe1: counter must be u32');
  const sealed = await crypto.subtle.encrypt(
    gcm(keys, counter, kind, codec, open),
    keys.aead,
    plain as Bytes,
  );
  return concat([new Uint8Array(sealed), be32(counter), new Uint8Array([keys.kid])]);
}

/** Что написано в последних пяти байтах единицы. Верить этому можно только после сошедшейся метки. */
export function readTrailer(unit: Uint8Array): { counter: number; kid: number } {
  return { counter: readBe32(unit, unit.length - TRAILER), kid: unit[unit.length - 1]! };
}

/** Единица → открытый текст; `null` — метка не сошлась. */
export async function unseal(
  keys: FrameKeys,
  counter: number,
  kind: Kind,
  codec: CodecId,
  open: Uint8Array,
  unit: Uint8Array,
): Promise<Uint8Array | null> {
  if (unit.length < tagBytesOf(kind) + TRAILER) return null;
  try {
    const plain = await crypto.subtle.decrypt(
      gcm(keys, counter, kind, codec, open),
      keys.aead,
      unit.subarray(0, unit.length - TRAILER) as Bytes,
    );
    return new Uint8Array(plain);
  } catch {
    return null;
  }
}

/** Место единицы в порядке отправки (§6.7): меньшее поколение раньше, в одном поколении — меньший счётчик. */
export interface Pair {
  generation: number;
  counter: number;
}
export function comparePairs(a: Pair, b: Pair): number {
  return a.generation - b.generation || a.counter - b.counter;
}
/** Пара и вид дорожки, к которому она относится. */
export interface KindPair extends Pair {
  kind: Kind;
}

/**
 * Пороги счётчика — только уменьшать и только тестам.
 *
 * Часы (`now`) — одни на всё: по ним вызывающий считает и срок единицы (`take`), и миг предела (`expire`). По умолчанию
 * — `performance.now`; у страницы и воркера она идёт от разных начал, поэтому пределы, назначенные страницей, требуют
 * общих часов: `performance.timeOrigin + performance.now()`.
 */
export interface SendKeyOptions {
  rotateAt?: number;
  limit?: number;
  now?: () => number;
}

export interface Taken {
  keys: FrameKeys;
  counter: number;
}

/**
 * Почему единица осталась без пары: `stale` — ключа не было, `key-expired` — он был, но за пределом перехода,
 * `exhausted` — кончился его счётчик.
 */
export type Untaken = 'stale' | 'key-expired' | 'exhausted';

interface Waiter {
  deadline: number;
  settle(outcome: Taken | Untaken): void;
  timer?: ReturnType<typeof setTimeout>;
}

/**
 * Ключ отправки и его счётчик — одной парой; один на воркер отправителя, общий для всех его дорожек (§4 п. 1–3).
 *
 * Повтор пары «ключ, счётчик» раскрывает содержимое, поэтому начать счётчик не с нуля или заново нельзя ничем:
 * параметра для этого нет, а поколение, однажды включённое, второй раз не включается.
 */
export class SendKey {
  private readonly onRotate: (generation: number) => void;
  private readonly rotateAt: number;
  private readonly limit: number;
  private readonly now: () => number;
  private keys: FrameKeys | null = null;
  private next = 0;
  private readonly waiting = new Set<Waiter>();
  /** Соли всех включавшихся ключей: равный `K` даёт равную соль, а сам ключ не прочесть. */
  private readonly salts = new Set<string>();
  /** Пределы перехода; те, что нынешнего и следующих поколений уже не касаются, забыты. */
  private limits: { upTo: number; at: number }[] = [];

  /** `onRotate` — «пора менять поколение»: раз на ключ, на счётчике `rotateAt`. */
  constructor(onRotate: (generation: number) => void, options: SendKeyOptions = {}) {
    this.onRotate = onRotate;
    this.rotateAt = options.rotateAt ?? COUNTER_ROTATE;
    this.limit = options.limit ?? COUNTER_LIMIT;
    this.now = options.now ?? (() => performance.now());
    // Сравнения записаны так, чтобы NaN тоже не прошёл.
    if (!(this.rotateAt <= COUNTER_ROTATE) || !(this.limit <= COUNTER_LIMIT))
      throw new RangeError('cfe1: counter thresholds can only be lowered');
  }

  /** Включённое поколение. */
  get generation(): number | null {
    return this.keys?.generation ?? null;
  }

  /** Включённый ключ есть, и предел перехода его ещё не остановил. */
  get usable(): boolean {
    return this.issuing(this.now()) !== null;
  }

  /** Ключ, которым в этот миг можно шифровать. Сравнение записано так, чтобы сомнение решалось против выдачи. */
  private issuing(now: number): FrameKeys | null {
    const keys = this.keys;
    if (!keys || this.limits.some(({ upTo, at }) => upTo >= keys.generation && !(now < at))) return null;
    return keys;
  }

  /**
   * Предел перехода (§4 п. 7): с мига `at` ключи поколений не больше `upTo` единицам не выдаются. Пределы копятся и не
   * отменяются; у поколения действует наименьший миг среди пределов, чей `upTo` не меньше его. Таймера здесь нет: срок
   * сверяется тем же синхронным куском, которым выдаётся пара.
   *
   * Миг, который не число, — уже наступивший: предел, который нельзя понять, не теряется. Негодное поколение —
   * исключение: предела не поставить, и вызывающий обязан перестать отправлять вовсе.
   */
  expire(upTo: number, at: number): void {
    if (!Number.isInteger(upTo) || upTo < 0 || upTo >= 2 ** 32)
      throw new RangeError('cfe1: malformed key limit');
    // Предел приходит из другого потока, и тип там никто не держит: строку сравнение прочло бы числом. NaN же
    // останавливает само сравнение (`issuing`).
    this.limits.push({ upTo, at: typeof at === 'number' ? at : Number.NEGATIVE_INFINITY });
  }

  /**
   * Включить ключ поколения. `false` (`stale-key`) — поколение не больше уже включавшегося здесь или байты этого ключа
   * уже включались под другим номером: вывод ключа кадра от номера не зависит, и счётчик с нуля повторил бы пары.
   * Тогда не меняется ничего. Поколения только растут, поэтому наибольшее из включавшихся — нынешнее.
   *
   * Ключ за своим пределом перехода включается, но пар не выдаёт: ждущие ждут дальше.
   */
  activate(keys: FrameKeys): boolean {
    const salt = hex(keys.salt);
    if ((this.keys && keys.generation <= this.keys.generation) || this.salts.has(salt)) return false;
    const now = this.now();
    const unserved = this.unserved();
    this.salts.add(salt);
    this.keys = keys;
    this.next = 0;
    this.limits = this.limits.filter(({ upTo }) => upTo >= keys.generation);
    const issuing = this.issuing(now);
    for (const waiter of [...this.waiting]) {
      // Таймер мог опоздать (воркер был занят): срок решают часы, а не то, кто успел первым.
      const late = now >= waiter.deadline;
      if (!late && !issuing) continue;
      this.waiting.delete(waiter);
      clearTimeout(waiter.timer);
      waiter.settle(late || !issuing ? unserved : this.issue(issuing));
    }
    return true;
  }

  /** Чего не хватило единице, которая до сих пор ждёт: ключа — или ключа, не дошедшего до предела. */
  private unserved(): Untaken {
    return this.keys ? 'key-expired' : 'stale';
  }

  /**
   * Пара для одной единицы — синхронно, если включён ключ, которым можно шифровать. Нет такого — ждёт его, пока часы не
   * дойдут до `deadline`.
   */
  take(deadline: number): Promise<Taken | Untaken> {
    const now = this.now();
    const issuing = this.issuing(now);
    if (issuing) return Promise.resolve(this.issue(issuing));
    if (now >= deadline) return Promise.resolve(this.unserved());
    return new Promise((settle) => {
      const waiter: Waiter = { deadline, settle };
      this.waiting.add(waiter);
      this.arm(waiter);
    });
  }

  private arm(waiter: Waiter) {
    waiter.timer = setTimeout(
      () => {
        // Таймер вправе сработать чуть раньше часов.
        if (this.now() < waiter.deadline) return this.arm(waiter);
        this.waiting.delete(waiter);
        waiter.settle(this.unserved());
      },
      Math.ceil(waiter.deadline - this.now()),
    );
  }

  private issue(keys: FrameKeys): Taken | 'exhausted' {
    if (this.next >= this.limit) return 'exhausted';
    const counter = this.next++;
    if (counter === this.rotateAt) this.onRotate(keys.generation);
    return { keys, counter };
  }
}

/**
 * Окно повтора одного ключа приёма — общее на все дорожки отправителя: счётчик у него один, и номера одной дорожки идут
 * с пропусками. Помнит 4096 последних значений.
 */
export class ReplayWindow {
  private readonly floor: number;
  private readonly seen = new Float64Array(WINDOW_SIZE).fill(-1);
  /**
   * Наибольший принятый счётчик, но не меньше нижней границы; −1 — границы нет и ничего не принято. Вершину одного окна
   * ставят границей следующего: будь она ниже границы, два перезапуска подряд при молчащем отправителе границу бы сняли.
   */
  top: number;

  /** `floor` — ключ поставлен после перезапуска воркера: всё, что могло быть сыграно до него, — `old` (§6.3). */
  constructor(floor = -1) {
    this.floor = floor;
    this.top = floor;
  }

  check(counter: number): 'fresh' | 'seen' | 'old' {
    if (counter <= this.floor || counter <= this.top - WINDOW_SIZE) return 'old';
    return this.seen[counter % WINDOW_SIZE] === counter ? 'seen' : 'fresh';
  }

  /** Звать только после сошедшейся метки: иначе поддельная единица с большим счётчиком закрыла бы окно настоящим. */
  accept(counter: number): void {
    // Счётчик старше окна лёг бы на место живого и стёр бы отметку о нём.
    if (this.check(counter) === 'old') return;
    this.seen[counter % WINDOW_SIZE] = counter;
    if (counter > this.top) this.top = counter;
  }
}

export interface ReceiveKey {
  readonly keys: FrameKeys;
  readonly window: ReplayWindow;
  /** Метка хоть раз сошлась на этом ключе. */
  readonly opened: boolean;
  /** Счёт отказов проверки метки. */
  readonly failures: number;
}

export interface ReceiveKeyEvents {
  /** Метка впервые сошлась на ключе (один раз на ключ): отсюда слой ключей отсчитывает жизнь прежних. */
  firstOpen(generation: number): void;
  /** Счёт отказов дошёл до предела, ключ отключён. */
  exhausted(generation: number): void;
  /** Для единицы нет работающего ключа (§6.2); не чаще раза в 250 мс на номер. */
  noKey(kid: number): void;
}

export interface ReceiveKeysOptions {
  failureLimit?: number;
  now?: () => number;
  /** Нижняя граница порядка, которую сообщил прежний воркер ({@link ReceiveKeys.orderFloor}). */
  orderFloor?: readonly KindPair[];
}

/**
 * Чем кончилась установка ключа. `retired` — поколение не больше забытого из снятых: с какого счётчика его окно
 * продолжать, уже не известно. `oldest` — под этим номером стоят четыре ключа, и все новее.
 */
export type Added = 'installed' | 'retired' | 'oldest';

interface Slot extends ReceiveKey {
  opened: boolean;
  failures: number;
  silent: boolean;
  disabled: boolean;
}

/**
 * Живые ключи приёма одного отправителя: до четырёх под одним номером, у каждого своё окно и свой счёт отказов.
 *
 * Отправитель — это устройство (§6): строка участника вместе с её карточкой. Всё, что о нём помнится, — ключи с окнами,
 * нижняя граница порядка, вершины снятых ключей — лежит в этом объекте и больше нигде в модуле. Сменилась карточка —
 * объект выбрасывают целиком и заводят новый: поколения нового устройства идут с единицы, и граница прежнего закрыла бы
 * ему всё.
 */
export class ReceiveKeys {
  private readonly events: ReceiveKeyEvents;
  private readonly failureLimit: number;
  private readonly now: () => number;
  private readonly slots = new Map<number, Slot>();
  private readonly known = new Set<number>();
  private readonly asked = new Map<number, number>();
  private readonly delivery = new Map<Kind, Pair>();
  /** Снятые поколения → вершины их окон. */
  private readonly removed = new Map<number, number>();
  /** Наибольшее забытое из снятых поколений. */
  private forgotten = -1;

  constructor(events: ReceiveKeyEvents, options: ReceiveKeysOptions = {}) {
    this.events = events;
    this.failureLimit = options.failureLimit ?? FAILURE_LIMIT;
    this.now = options.now ?? (() => performance.now());
    for (const { kind, generation, counter } of options.orderFloor ?? [])
      this.raise(kind, { generation, counter });
  }

  /** Граница порядка только растёт. */
  private raise(kind: Kind, pair: Pair) {
    const highest = this.delivery.get(kind);
    if (!highest || comparePairs(pair, highest) > 0) this.delivery.set(kind, pair);
  }

  private under(kid: number): Slot[] {
    return [...this.slots.values()]
      .filter((slot) => slot.keys.kid === kid)
      .sort((a, b) => b.keys.generation - a.keys.generation);
  }

  /**
   * Поставить ключ. Поколение уже стоит — исключение: это ошибка вызывающего, а замена молча обнулила бы окно повтора.
   * По той же причине снятый и поставленный заново ключ продолжает прежнее окно: `floor` ниже запомненной вершины не
   * действует. Пятый под номером вытесняет наименьшее поколение из пяти — или не ставится, если наименьшее у него.
   */
  add(keys: FrameKeys, options: { floor?: number } = {}): Added {
    const { generation, kid } = keys;
    if (this.slots.has(generation)) throw new Error('cfe1: generation is already installed');
    if (generation <= this.forgotten) return 'retired';
    const same = this.under(kid);
    if (same.length >= KEYS_PER_KID) {
      const oldest = same.at(-1)!.keys.generation;
      if (generation < oldest) return 'oldest';
      this.remove(oldest);
    }
    const floor = Math.max(options.floor ?? -1, this.removed.get(generation) ?? -1);
    this.removed.delete(generation);
    this.slots.set(generation, {
      keys,
      window: new ReplayWindow(floor),
      opened: false,
      failures: 0,
      silent: false,
      disabled: false,
    });
    this.known.add(kid);
    return 'installed';
  }

  /** Заглушённый ключ для приёма не существует, пока его не вернут; окно и счёт отказов целы. */
  silence(generation: number, silent: boolean): void {
    const slot = this.slots.get(generation);
    if (slot) slot.silent = silent;
  }

  /** Снять ключ. Вершина его окна остаётся в памяти: снятый ключ не молодеет. */
  remove(generation: number): void {
    const slot = this.slots.get(generation);
    if (!slot) return;
    this.slots.delete(generation);
    this.removed.set(generation, slot.window.top);
    if (this.removed.size <= REMOVED_MEMORY) return;
    const smallest = Math.min(...this.removed.keys());
    this.removed.delete(smallest);
    this.forgotten = Math.max(this.forgotten, smallest);
  }

  /** От старшего поколения к младшему; без отключённых и заглушённых. */
  live(kid: number): ReceiveKey[] {
    return this.under(kid).filter((slot) => !slot.silent && !slot.disabled);
  }

  /** Метка сошлась. Значит «отправитель шифрует этим ключом», а не «кадр показан»: порядок проверяется после. */
  verified(key: ReceiveKey): void {
    const slot = key as Slot;
    if (slot.opened) return;
    slot.opened = true;
    this.events.firstOpen(slot.keys.generation);
  }

  /** Метка не сошлась: счёт ключа растёт; на пределе — отключение и событие. */
  failed(key: ReceiveKey): void {
    const slot = key as Slot;
    slot.failures++;
    if (slot.disabled || slot.failures < this.failureLimit) return;
    slot.disabled = true;
    this.events.exhausted(slot.keys.generation);
  }

  /**
   * Единица отдаётся декодеру: повторная сверка ключа и окна и отметка — одним синхронным куском. Расшифровка
   * асинхронна: за это время ключ могли снять (или поставить заново — с другим окном), заглушить или отключить, а ту же
   * единицу мог принять другой приёмник того же отправителя.
   */
  delivered(key: ReceiveKey, kind: Kind, counter: number): 'ok' | 'no-key' | 'replay-seen' {
    const { generation, kid } = key.keys;
    const slot = this.slots.get(generation);
    if (slot !== key || slot.silent || slot.disabled) {
      if (this.live(kid).length === 0) this.missing(kid);
      return 'no-key';
    }
    if (slot.window.check(counter) !== 'fresh') return 'replay-seen';
    slot.window.accept(counter);
    this.raise(kind, { generation, counter });
    return 'ok';
  }

  /** Живого незаглушённого ключа с этим номером нет. */
  missing(kid: number): void {
    const now = this.now();
    const last = this.asked.get(kid);
    if (last !== undefined && now - last < NO_KEY_INTERVAL_MS) return;
    this.asked.set(kid, now);
    this.events.noKey(kid);
  }

  /** Наибольшая отданная пара вида дорожки по всем ключам — нижняя граница новой привязки (§6.7, правило 3). */
  highest(kind: Kind): Pair | null {
    return this.delivery.get(kind) ?? null;
  }

  /**
   * Наибольшие отданные пары всех видов — вместе с {@link tops} управляющему потоку: с ними новый воркер продолжает
   * порядок с того же места. Ничего не отдано — сообщается та граница, с которой объект создан.
   */
  orderFloor(): KindPair[] {
    return [...this.delivery].map(([kind, pair]) => ({ kind, ...pair }));
  }

  /** Был ли у отправителя когда-либо ключ с этим номером: опоздавший ключ и чужой номер считаются порознь (§6.8). */
  everHad(kid: number): boolean {
    return this.known.has(kid);
  }

  /** Вершины окон — для сверки с управляющим потоком (§6.3): с ними ключи ставят заново после перезапуска воркера. */
  tops(): { generation: number; top: number }[] {
    return [...this.slots.values()].map(({ keys, window }) => ({
      generation: keys.generation,
      top: window.top,
    }));
  }
}
