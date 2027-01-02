import { ApiError } from '../../api/client';
import type { Command, Snapshot } from '../../api/types';
import type { E2eePacket, Wire, WireSignal } from '../../core/e2ee-wire';
import { type Bytes, fromBase64Url, toBase64Url } from '../csk1';
import type { PostCommand, PostKind, PostResult, Transport, TransportEvent } from '../csk1/shell';

/** Строк в одном чтении карточек — столько отдаёт ядро за запрос (`csk1-wire.md` §11). */
const CARDS_AT_ONCE = 64;
/** Длиннее команда не бывает и во встрече из полусотни человек: такая — ошибка сборки, а не сети. */
const COMMAND_MAX_BYTES = 40_000;
/** Паузы повторного чтения снимка; последняя повторяется. */
const RETRY_MS = [1000, 2000, 4000, 5000];
/** Отказ, который повтор не исправит. */
const HOPELESS = [400, 409, 413];
/** Встречи или места в ней больше нет: закончит её собственный путь, прочитав снимок. */
const GONE = [403, 404, 410];
/** Во встрече: на связи, входит или переподключается. */
const INSIDE: readonly string[] = ['JOINING', 'CONNECTED', 'RECOVERING'];

/**
 * На что отвечает само ядро, и тем же запросом: такая команда уходит и без сокета. Те, у кого сокет жив, ждут ключа
 * сейчас, а не когда вернётся сокет отправителя (Р-198). Так же и `hist`: его ждёт просящий. Отметка подождёт: её
 * сменит следующая.
 */
const WITHOUT_SOCKET: readonly PostKind[] = ['key', 'card', 'hist'];
/**
 * На что отвечает участник, а его ответ приносит только сокет: в обход мёртвого сокета такая команда лишь потратила бы
 * предел повторных выдач у того, кого просят, — и просящий остался бы глухим, когда сокет вернулся (Р-198).
 */
const SOCKET_ONLY: readonly PostKind[] = ['need', 'ask'];
/** Кому — названо в самой команде; у прочих поля `to` нет. */
const ADDRESSED: readonly PostKind[] = ['need', 'ask', 'hist'];

type Packet = Extract<TransportEvent, { type: 'packet' }>;
type Cards = Awaited<ReturnType<Transport['readCards']>>;
const KINDS: readonly string[] = ['key', 'need', 'beat', 'ask', 'hist'] satisfies Packet['kind'][];

/** Канал встречи без переписки: чат читает её сам, мимо сеанса ключей. */
export type KeysWire = Omit<Wire, 'messages' | 'files'>;

export interface WireTransport extends Transport {
  /** Числа для служебной панели и отчёта клиента: по виду и исходу, без содержимого и без строк участников. */
  stats(): Readonly<Record<string, number>>;
  close(): void;
}

/**
 * Порт `Transport` сеанса ключей поверх канала встречи (Р-192): команды — дорогой команд встречи, байты — base64url,
 * снимок — строками. Договор — в `ports.ts`; здесь решается только, какой ответ ядра чем считать. Что в сообщениях,
 * адаптер не знает.
 */
export function createTransport(
  wire: KeysWire,
  options: { timer?: (fire: () => void, ms: number) => unknown } = {},
): WireTransport {
  return new Adapter(wire, options.timer ?? ((fire, ms) => setTimeout(fire, ms)));
}

class Adapter implements WireTransport {
  private readonly counts = new Map<string, number>();
  private readonly listeners = new Set<(event: TransportEvent) => void>();
  /** Ждущие ответа ядра: при закрытии им отвечают сразу. */
  private readonly waiting = new Set<() => void>();
  private readonly unsubscribe: () => void;
  private closed = false;
  private connected = false;
  private latest: Snapshot | null = null;
  /** Номер соединения: просьба о снимке живёт, пока жив сокет, при котором она пришла. */
  private epoch = 0;
  /** Есть просьба, на которую не отвечает ни прочитанное, ни читаемое. */
  private wanted = false;
  private reading = false;
  /** Назначенный повтор; `null` — повтора нет. Прежний, сработав, увидит чужой номер и ничего не сделает. */
  private retry: symbol | null = null;
  private failures = 0;
  private checking = false;

  constructor(
    private readonly wire: KeysWire,
    private readonly timer: (fire: () => void, ms: number) => unknown,
  ) {
    this.unsubscribe = wire.subscribe((signal) => this.receive(signal));
  }

  // --- команды ---------------------------------------------------------------------------------------------------

  async post(command: PostCommand): Promise<PostResult> {
    const result = await this.sent(command).catch((): PostResult => 'lost');
    this.count(`post_${command.kind}_${result}`);
    return result;
  }

  private async sent({ kind, data, boxes, only, to }: PostCommand): Promise<PostResult> {
    if (this.closed) return 'lost';
    // Сокета команда здесь не ждёт: повтор назначит модуль состояния, а отложенная ушла бы второй раз.
    if (!this.connected && !WITHOUT_SOCKET.includes(kind)) return 'lost';
    const command: Command = {
      commandId: crypto.randomUUID(),
      type: 'e2ee.post',
      option: kind,
      data: encoded(data),
      ...(kind === 'key' && boxes
        ? { boxes: Object.fromEntries([...boxes].map(([member, box]) => [member, encoded(box)])) }
        : {}),
      ...(kind === 'key' && only ? { only } : {}),
      ...(ADDRESSED.includes(kind) && to ? { to: [...to] } : {}),
    };
    if (new TextEncoder().encode(JSON.stringify(command)).length > COMMAND_MAX_BYTES) {
      this.count(`post_${kind}_oversize`);
      return hopeless(kind);
    }
    return this.unlessClosed(
      this.wire.send(command, { socketOnly: SOCKET_ONLY.includes(kind) }).then(
        (): PostResult => 'ok',
        (error: unknown) => this.refused(kind, error),
      ),
      'lost',
    );
  }

  private refused(kind: PostKind, error: unknown): PostResult {
    if (!(error instanceof ApiError)) return 'lost';
    const { status, code } = error;
    // У своей карточки `rejected` значит одно: место строки занято другой, и вернуться можно только новой строкой.
    if (code === 'E2EE_CARD_TAKEN') return 'rejected';
    // Слово кода — на случай, когда ядро, отказав по сокету, статуса не назвало.
    if (status === 429 || code === 'RATE_LIMITED') return 'rate';
    if (HOPELESS.includes(status)) {
      // Ответ — `lost`, и сеанс повторяет: пусть в числах это не сойдёт за плохую связь.
      if (kind === 'card') this.count('post_card_hopeless');
      return hopeless(kind);
    }
    if (GONE.includes(status)) this.check();
    return 'lost';
  }

  /** Встреча перечитывает снимок — и, если она кончилась, узнаёт об этом. Сеанс его не просил. */
  private check(): void {
    if (this.checking) return;
    this.checking = true;
    const done = () => void (this.checking = false);
    this.wire.reread().then(done, done);
  }

  // --- карточки --------------------------------------------------------------------------------------------------

  readCards(members: readonly string[]): Promise<Cards> {
    if (this.closed) return Promise.resolve(null);
    return this.unlessClosed(this.cards([...members]), null);
  }

  private async cards(members: string[]): Promise<Cards> {
    const cards: NonNullable<Cards> = [];
    for (let at = 0; at < members.length && !this.closed; at += CARDS_AT_ONCE) {
      const asked = members.slice(at, at + CARDS_AT_ONCE);
      try {
        for (const entry of await this.wire.cards(asked))
          if (asked.includes(entry?.member))
            cards.push({ member: entry.member, card: this.card(entry.card) });
          else this.count('card_unasked');
      } catch {
        this.count('cards_failed');
        return null;
      }
    }
    return cards;
  }

  /** Негодная карточка — пустые байты у своей строки: одна строка не вправе отнять чтение у остальных. */
  private card(text: string): Bytes {
    const card = fromBase64Url(text);
    if (!card) this.count('card_bad');
    return card ?? new Uint8Array(0);
  }

  // --- снимок ----------------------------------------------------------------------------------------------------

  readSnapshot(): void {
    if (this.closed || !this.connected) return;
    this.wanted = true;
    // Назначенный повтор начнётся после этой просьбы — и ответит на неё.
    if (!this.reading && !this.retry) void this.read();
  }

  private async read(): Promise<void> {
    this.reading = true;
    while (this.wanted && !this.closed) {
      this.wanted = false;
      const { epoch } = this;
      const snapshot = await this.wire.reread().catch(() => null);
      if (this.closed) return;
      if (!snapshot) this.count('snapshot_failed');
      // Сокет сменился — прежние просьбы сняты, а новая, если была, уже стоит в `wanted`.
      if (epoch !== this.epoch) continue;
      if (snapshot) {
        this.failures = 0;
        this.emit(listed(snapshot));
        continue;
      }
      this.wanted = true;
      this.again();
      break;
    }
    this.reading = false;
  }

  private again(): void {
    const retry = Symbol('retry');
    this.retry = retry;
    this.timer(
      () => {
        if (this.retry !== retry) return;
        this.retry = null;
        void this.read();
      },
      RETRY_MS[Math.min(this.failures++, RETRY_MS.length - 1)]!,
    );
  }

  private forget(): void {
    this.epoch++;
    this.wanted = false;
    this.retry = null;
    this.failures = 0;
  }

  // --- события ---------------------------------------------------------------------------------------------------

  subscribe(listener: (event: TransportEvent) => void): () => void {
    if (this.closed) return () => {};
    this.listeners.add(listener);
    this.tell(listener, { type: 'socket', connected: this.connected });
    if (this.latest) this.tell(listener, listed(this.latest));
    return () => void this.listeners.delete(listener);
  }

  private receive(signal: WireSignal): void {
    switch (signal.type) {
      case 'socket':
        this.connected = signal.connected;
        if (!signal.connected) this.forget();
        return this.emit({ type: 'socket', connected: signal.connected });
      case 'gap':
        return this.emit({ type: 'gap' });
      case 'snapshot':
        this.latest = signal.snapshot;
        return this.emit(listed(signal.snapshot));
      case 'card':
        return this.emit({ type: 'card', member: signal.member, card: this.card(signal.data) });
      case 'packet':
        return this.packet(signal.packet);
    }
  }

  private packet({ kind, from, data: text, box: sealed }: E2eePacket): void {
    if (!isKind(kind)) return this.count('packet_kind');
    const data = fromBase64Url(text);
    const box = sealed === null ? null : fromBase64Url(sealed);
    if (!data || (sealed !== null && !box)) return this.count('packet_bad');
    this.emit({ type: 'packet', kind, from, data, box });
  }

  private emit(event: TransportEvent): void {
    for (const listener of [...this.listeners]) this.tell(listener, event);
  }

  private tell(listener: (event: TransportEvent) => void, event: TransportEvent): void {
    try {
      listener(event);
    } catch {
      this.count('listener_error');
    }
  }

  // --- счёт и конец ----------------------------------------------------------------------------------------------

  stats(): Readonly<Record<string, number>> {
    return Object.fromEntries(this.counts);
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.unsubscribe();
    this.forget();
    this.listeners.clear();
    for (const cut of [...this.waiting]) cut();
  }

  private count(name: string): void {
    this.counts.set(name, (this.counts.get(name) ?? 0) + 1);
  }

  /** Ответ работы — или `lost`, если адаптер закрыли раньше. */
  private unlessClosed<T, L>(work: Promise<T>, lost: L): Promise<T | L> {
    return new Promise((resolve) => {
      const end = (value: T | L) => {
        this.waiting.delete(cut);
        resolve(value);
      };
      const cut = () => end(lost);
      this.waiting.add(cut);
      work.then(end, cut);
    });
  }
}

const isKind = (kind: string): kind is Packet['kind'] => KINDS.includes(kind);
/** Отказ, который повтор не исправит; у карточки таким словом назван другой случай ({@link Adapter.refused}). */
const hopeless = (kind: PostKind): PostResult => (kind === 'card' ? 'lost' : 'rejected');
const encoded = (bytes: Uint8Array) => toBase64Url(new Uint8Array(bytes));

/** Снимок встречи словами сеанса. Встреч бесед среди шифрованных нет: `false` доверия никому не прибавляет. */
function listed({ sequence, participants }: Snapshot): TransportEvent {
  const rows = participants.map(({ id, status, service }) => ({
    member: id,
    inside: !service && INSIDE.includes(status),
  }));
  return { type: 'snapshot', seq: sequence, rows, telegram: false };
}
