import { Track, type Room } from 'livekit-client';
import type { AttachedRoom, MediaEncryption, MediaTrouble } from '../../media/encryption';
import { KIND, type Kind } from '../cfe1/core';
import { MediaCipher, type CipherEvents, type HostStats, type SendKeyAnswer } from '../media/host';
import { withLimit } from '../media/limits';
import { attachRoom } from '../media/livekit';
import type { KeyLimit } from '../media/messages';
import type { Mode } from '../media/pipes';
import { deadline } from '../media/timers';

/**
 * Договор `media/encryption.ts` над слоем кадров (Р-180): единственное место, которое знает и сеанс встречи, и шифратор.
 * По одну сторону — `MediaSession`: комната, удержание, конец. По другую — порт ключей ({@link MediaKeys}): им
 * пользуется сеанс ключей, о медиа не зная ничего. Сам файл ключей не хранит и не решает, какой из них нынешний.
 *
 * Строка участника и личность в медиасервере — одно и то же: ядро кладёт в пропуск номер строки. Поэтому `member`
 * порта и `identity` шифратора здесь не переводятся.
 */

/** Что слой говорит сеансу ключей. Миги — по `performance.now()` страницы. */
export type MediaKeyEvent =
  /** Новый воркер вместо умершего: ключ отправки пропал вместе с прежним, нужен следующий. */
  | { type: 'started' }
  /** Счётчик ключа отправки подходит к концу. */
  | { type: 'counter'; generation: number }
  /** Пришёл кадр, а работающего ключа с его номером нет. */
  | { type: 'no-key'; member: string; kid: number }
  /** Первый кадр, открытый этим ключом. */
  | { type: 'first-open'; member: string; generation: number; at: number }
  /** Ключ отключён: слишком много кадров под ним не сошлось. */
  | { type: 'exhausted'; member: string; generation: number }
  /** Ключ приёма не поставлен; повторять незачем. */
  | { type: 'key-refused'; member: string; generation: number };

/** Порт ключей. Пока слой не поднят и когда он кончен, ничего не делает и не бросает. */
export interface MediaKeys {
  /** Ответ слоя; поднятого нет — `off`: шифровать нечем, ключ не израсходован. */
  setSendKey(generation: number, key: Uint8Array): SendKeyAnswer;
  /** Поколениями не больше `upTo` после мига `at` не шифровать. */
  expireSendKeys(upTo: number, at: number): void;
  requestKeyFrame(): void;
  /** Сеанс ключей запретил публикацию: сторожа не должны счесть молчание поломкой ({@link MediaEncryption.sending}). */
  setPublish(allowed: boolean): void;
  addReceiveKey(member: string, generation: number, key: Uint8Array): void;
  setReceiveKeyTimes(
    member: string,
    generation: number,
    times: { silentAt: number | null; dropAt: number | null },
  ): void;
  removeReceiveKey(member: string, generation: number): void;
  /** Устройство участника ушло или сменилось. */
  forget(member: string): void;
  /** Возвращает отписку. */
  subscribe(listener: (event: MediaKeyEvent) => void): () => void;
}

export interface EncryptedMedia extends MediaEncryption {
  readonly keys: MediaKeys;
  /**
   * Что остановить, когда комната закрыта, а шифратор ещё цел, — сеанс ключей. Слушатель один, зовётся один раз; поставлен
   * уже после конца — зовётся сразу: сеанс ключей, поднимавшийся, пока человек уходил, иначе остался бы жить.
   */
  onClosing(stop: () => void): void;
  /** Числа для служебной панели и отчёта: без личностей и без ключей. Спросить некого — пусто. */
  stats(): Promise<Readonly<Record<string, number>>>;
}

/** Сколько после «ключа нет» считать, что ключ в дороге. */
const KEY_ON_ITS_WAY_MS = 2000;
/** Сколько ждать, пока закроется комната. Дольше — заявка на соединения остаётся до конца страницы. */
const ROOM_CLOSE_MS = 5000;

/** Виды дорожек — те же, какими их привязывает слой (`e2ee/media/livekit.ts`); совпадение держит тест. */
const KINDS: Partial<Record<Track.Source, Kind>> = {
  [Track.Source.Microphone]: KIND.microphone,
  [Track.Source.ScreenShareAudio]: KIND.screenAudio,
  [Track.Source.Camera]: KIND.camera,
  [Track.Source.ScreenShare]: KIND.screen,
};

/** Чужая ошибка — в журнал ошибок страницы, а не поперёк дела. */
function safely(run: () => void) {
  try {
    run();
  } catch (error) {
    reportError(error);
  }
}

class Listeners<T> {
  private readonly all = new Set<(value: T) => void>();
  add(listener: (value: T) => void): () => void {
    // Своя обёртка: одна и та же функция, подписанная дважды, — две подписки.
    const own = (value: T) => listener(value);
    this.all.add(own);
    return () => void this.all.delete(own);
  }
  tell(value: T) {
    for (const listener of [...this.all]) safely(() => listener(value));
  }
}

/** Закрылась ли комната вовремя. Отказ закрыться — тоже ответ: соединений у неё больше нет. */
function closedInTime(room: Promise<unknown>): Promise<boolean> {
  return new Promise((resolve) => {
    const stop = deadline(ROOM_CLOSE_MS, () => resolve(false));
    const closed = () => {
      stop();
      resolve(true);
    };
    room.then(closed, closed);
  });
}

/**
 * Числа концов — суммой; у наибольшего сумма смысла не имеет. Признаки, номера и виды концов не складываются. Кадры — ещё и
 * порознь, `audio.` и `video.`: в общей сумме картинка прячет звук, прошедший мимо слоя.
 */
function totals({ pipes, generation, halted, ...rest }: HostStats): Record<string, number> {
  const sum: Record<string, number> = { ...rest, halted: Number(halted), pipes: pipes.length };
  if (generation !== null) sum.generation = generation;
  const add = (path: string, counters: object) => {
    for (const [name, value] of Object.entries(counters)) {
      const key = path + name;
      if (typeof value === 'object' && value) add(`${key}.`, value as object);
      if (typeof value !== 'number') continue;
      const known = sum[key] ?? 0;
      sum[key] = name === 'max' || name === 'excess' ? Math.max(known, value) : known + value;
    }
  };
  for (const { id: _id, role: _role, media, api: _api, kind: _kind, mode: _mode, ...counters } of pipes) {
    add('', counters);
    add(`${media}.`, { send: counters.send, receive: counters.receive });
  }
  return sum;
}

class LayeredMedia implements EncryptedMedia {
  readonly keys: MediaKeys;
  private readonly make: (events: CipherEvents) => MediaCipher;
  private cipher: MediaCipher | null = null;
  /** Снять заявку на соединения страницы. */
  private release: (() => void) | null = null;
  /** Конец начат: подняться уже нельзя. */
  private closing: Promise<boolean> | null = null;
  /** Конец пройден: шифратора больше нет. */
  private ended = false;
  private stopKeys: (() => void) | null = null;

  private readonly keyEvents = new Listeners<MediaKeyEvent>();
  private readonly troubles = new Listeners<MediaTrouble>();
  /** Воркер поднялся — или его уже не будет ({@link ready}). */
  private readonly answers = new Listeners<boolean>();
  private lost = false;
  private readonly codecs = new Set<string>();

  private publish = true;
  /** Поколение ключа отправки у нынешнего воркера. */
  private sent: number | null = null;
  private limits: KeyLimit[] = [];
  /** Служебный ли участник — по данным ядра на миг вопроса ({@link attach}). */
  private service: (identity: string) => boolean = () => false;
  /** Участники, от которых уже что-то открыли, — и до какого мига их новый ключ считается в дороге. */
  private readonly opened = new Set<string>();
  private readonly missing = new Map<string, number>();

  private keyFrameAsked = 0;
  private unwatched = 0;

  constructor(make: (events: CipherEvents) => MediaCipher) {
    this.make = make;
    this.keys = this.port();
  }

  prepare(): void {
    if (this.closing) throw new DOMException('e2ee: media is closed', 'InvalidStateError');
    if (this.cipher) return;
    const cipher = this.make(this.events());
    try {
      if (cipher.support.api === null)
        throw new DOMException('e2ee: no way to transform frames', 'NotSupportedError');
      this.release = cipher.install();
    } catch (error) {
      cipher.dispose();
      throw error;
    }
    this.cipher = cipher;
  }

  async ready(): Promise<void> {
    const cipher = this.raised();
    const answered = await new Promise<boolean>((resolve) => {
      if (this.lost || this.closing) return resolve(false);
      this.answers.add(resolve);
      // Вопрос о счётчиках — туда и обратно. Отказ здесь — ещё не ответ: на место умершего воркера встаёт новый, и о нём
      // слой скажет сам, как и о том, что нового не будет.
      cipher.stats().then(
        () => resolve(true),
        () => {},
      );
    });
    if (!answered) throw new DOMException('e2ee: the worker has not come up', 'InvalidStateError');
  }

  /** Поднятый шифратор. Нет его — отказ: настройки и подписка без слоя означали бы открытую встречу. */
  private raised(): MediaCipher {
    if (!this.cipher || this.ended)
      throw new DOMException('e2ee: media is not prepared', 'InvalidStateError');
    return this.cipher;
  }

  rtcConfig(base: RTCConfiguration = {}): RTCConfiguration {
    // Свойства переносятся как есть, а не значениями: серверы режима «только TURN» — геттер, их ещё не выдали.
    const same = Object.defineProperties({}, Object.getOwnPropertyDescriptors(base)) as RTCConfiguration;
    return Object.assign(same, this.raised().rtcConfig());
  }

  attach(room: Room, service: (identity: string) => boolean): AttachedRoom {
    const cipher = this.raised();
    const modeOf = (identity: string): Mode => (service(identity) ? 'service' : 'user');
    let attached = true;
    this.service = service;
    const off = attachRoom(cipher, room, modeOf);
    return {
      detach: () => {
        attached = false;
        off();
      },
      // Привязка с другим режимом у слоя — обычная новая привязка: очередь прежней он бросает.
      reconsider: (identity) => {
        if (!attached) return;
        const publications = room.remoteParticipants.get(identity)?.trackPublications.values() ?? [];
        for (const { source, track } of publications) {
          const { receiver, mediaStream } = track ?? {};
          const kind = KINDS[source];
          if (receiver && mediaStream && kind !== undefined)
            cipher.bindReceiver(receiver, identity, kind, modeOf(identity), mediaStream.id);
        }
      },
    };
  }

  setHold(ms: number, receiver?: RTCRtpReceiver): void {
    const value = Math.max(0, Math.round(ms));
    if (receiver) this.cipher?.setHold(value, receiver);
    else this.cipher?.setHold(value);
  }
  releaseHold(receiver: RTCRtpReceiver): void {
    this.cipher?.releaseHold(receiver);
  }

  sending(): boolean {
    const { sent } = this;
    if (sent === null || !this.publish || this.lost || this.ended) return false;
    const now = MediaCipher.clock();
    // Миг, который не число, — уже наступивший: так его понимает и слой.
    return !this.limits.some(({ upTo, at }) => upTo >= sent && !(now < at));
  }

  awaiting(identity: string): boolean {
    // Служебный идёт открытым: ключа у него нет, «первого открытого кадра» не будет никогда.
    if (this.service(identity)) return false;
    return !this.opened.has(identity) || MediaCipher.clock() < (this.missing.get(identity) ?? 0);
  }

  onTrouble(listener: (trouble: MediaTrouble) => void): () => void {
    return this.troubles.add(listener);
  }

  onClosing(stop: () => void): void {
    if (this.ended) safely(stop);
    else this.stopKeys = stop;
  }

  close(roomClosed: Promise<unknown>): Promise<boolean> {
    this.closing ??= this.finish(roomClosed);
    this.answers.tell(false);
    return this.closing;
  }
  private async finish(roomClosed: Promise<unknown>): Promise<boolean> {
    const { cipher, release } = this;
    if (!cipher) {
      this.ended = true;
      return true;
    }
    // До закрытия комнаты ключи работают: ушедшему из встречи предел отправки мог прийти и в эти мгновения.
    const closed = await closedInTime(roomClosed);
    this.ended = true;
    const { stopKeys } = this;
    this.stopKeys = null;
    if (stopKeys) safely(stopKeys);
    safely(() => cipher.dispose());
    // Комната ещё жива — её переподключение не должно стать обычным: страница без связи лучше камеры, ушедшей открытой.
    if (closed && release) safely(release);
    return closed;
  }

  async stats(): Promise<Readonly<Record<string, number>>> {
    const { cipher } = this;
    if (!cipher || this.ended) return {};
    try {
      return {
        ...totals(await cipher.stats()),
        foreignTransforms: cipher.foreignTransforms,
        keyFrameAsked: this.keyFrameAsked,
        unwatched: this.unwatched,
      };
    } catch {
      // Воркера нет или он умер, не ответив.
      return {};
    }
  }

  private events(): CipherEvents {
    const tell = (event: MediaKeyEvent) => this.keyEvents.tell(event);
    return {
      restarted: () => {
        this.sent = null;
        this.answers.tell(true);
        tell({ type: 'started' });
      },
      rotate: (generation) => tell({ type: 'counter', generation }),
      firstOpen: (member, generation, at) => {
        this.opened.add(member);
        tell({ type: 'first-open', member, generation, at });
      },
      noKey: (member, kid) => {
        this.missing.set(member, MediaCipher.clock() + KEY_ON_ITS_WAY_MS);
        tell({ type: 'no-key', member, kid });
      },
      exhausted: (member, generation) => tell({ type: 'exhausted', member, generation }),
      keyRefused: (member, generation) => tell({ type: 'key-refused', member, generation }),
      // Чем его добиться там, где воркер не умеет, решит замер; пока ключевой кадр просят принимающие.
      keyFrame: () => void this.keyFrameAsked++,
      unsupportedCodec: (_, { mimeType }) => {
        if (this.codecs.has(mimeType)) return;
        this.codecs.add(mimeType);
        this.troubles.tell({ kind: 'codec', mimeType });
      },
      unwatched: () => {
        this.unwatched++;
        this.troubles.tell({ kind: 'unwatched' });
      },
      // Видов нарушений у слоя несколько, вывод один: за это медиа он больше не ручается.
      breach: () => {
        if (this.lost) return;
        this.lost = true;
        this.answers.tell(false);
        this.troubles.tell({ kind: 'lost' });
      },
    };
  }

  private port(): MediaKeys {
    const live = () => (this.ended ? null : this.cipher);
    return {
      setSendKey: (generation, key) => {
        const answer = live()?.setSendKey(generation, key) ?? 'off';
        if (answer === 'sent') this.sent = generation;
        return answer;
      },
      expireSendKeys: (upTo, at) => {
        const cipher = live();
        if (!cipher) return;
        cipher.expireSendKeys(upTo, at);
        this.limits = withLimit(this.limits, { upTo, at }, MediaCipher.clock());
      },
      requestKeyFrame: () => live()?.requestKeyFrame(),
      setPublish: (allowed) => {
        if (live()) this.publish = allowed;
      },
      addReceiveKey: (member, generation, key) => live()?.addReceiveKey(member, generation, key),
      setReceiveKeyTimes: (member, generation, times) =>
        live()?.setReceiveKeyTimes(member, generation, times),
      removeReceiveKey: (member, generation) => live()?.removeReceiveKey(member, generation),
      forget: (member) => {
        const cipher = live();
        if (!cipher) return;
        this.opened.delete(member);
        this.missing.delete(member);
        cipher.forget(member);
      },
      subscribe: (listener) => this.keyEvents.add(listener),
    };
  }
}

/** Воркер — модуль с того же источника: `blob:` не пропустит политика страницы. */
const ownCipher = (events: CipherEvents) =>
  new MediaCipher({
    createWorker: () => new Worker(new URL('../media/worker.ts', import.meta.url), { type: 'module' }),
    events,
  });

/** `cipher` — для тестов: свой шифратор вместо настоящего. */
export function createEncryptedMedia({
  cipher = ownCipher,
}: { cipher?: (events: CipherEvents) => MediaCipher } = {}): EncryptedMedia {
  return new LayeredMedia(cipher);
}
