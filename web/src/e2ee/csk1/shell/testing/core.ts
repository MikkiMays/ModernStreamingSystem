import { bytesToUuid } from '../..';
import type { Member, Ms, SnapshotRow } from '../../state';
import type { PostCommand, PostKind, PostResult, Transport, TransportEvent } from '../ports';
import type { FakeClock } from '../testing';

/** Команд вида от строки за минуту (`csk1-wire.md` §11); карточка одна на всю жизнь строки. */
const PER_MINUTE: Record<PostKind, number> = {
  ...{ card: Infinity, key: 120, need: 60, beat: 20 },
  ...{ ask: 60, hist: 60 },
};
/** Место `MEMBER` в карточке — единственное, что ядро в ней читает. */
const CARD_MEMBER_AT = 21;

interface Row {
  member: Member;
  inside: boolean;
  card: Uint8Array | null;
}

/** «Рука сервера»: что дойдёт до строки вместо события. По умолчанию — оно само. */
export type Hand = (to: Member, event: TransportEvent) => readonly TransportEvent[];

/**
 * Только для тестов: ядро встречи в памяти на часах теста — ровно то, что обещают порт `Transport` и §11.
 *
 * Строки и снимки с растущим номером; карточка на строку одна, первая запись побеждает; остальное пересылается —
 * тем, кто во встрече и чей сокет вошёл; ничего не хранится, и то, что было в пути при обрыве, пропало. Порядок на
 * каждом сокете сохраняется, задержка своя у каждого сообщения.
 */
export class Core {
  readonly rows = new Map<Member, Row>();
  /** Карточки всех, кто был: ядро хранит их до конца встречи — ими читают сообщения ушедших. */
  readonly archive = new Map<Member, Uint8Array>();
  /** Ядро называет встречу беседой Telegram. */
  telegram = false;
  /** Отказов по частоте. */
  refused = 0;
  /** Команды, принятые от строк, по порядку: копии. */
  readonly accepted: { from: Member; command: PostCommand }[] = [];
  hand: Hand = (_to, event) => [event];
  /** Чем ядро отвечает на чтение карточек вместо правды. */
  answerCards: ((members: readonly Member[]) => { member: Member; card: Uint8Array }[]) | null = null;
  private readonly sockets = new Map<Member, CoreTransport>();
  private readonly times = new Map<string, Ms[]>();
  private seq = 0;

  constructor(
    readonly clock: FakeClock,
    private readonly random: () => number,
    private readonly latencyMs: Ms,
  ) {}

  /** Транспорт новой загрузки страницы: сокет у строки один, прежний оборван. */
  transport(member: Member): CoreTransport {
    this.sockets.get(member)?.drop();
    const transport = new CoreTransport(this, member);
    this.sockets.set(member, transport);
    return transport;
  }

  enter(member: Member, inside = true): void {
    this.rows.set(member, { member, inside, card: this.rows.get(member)?.card ?? null });
    this.publish();
  }

  /** Строка вышла: в снимках её больше нет. Ей самой показывают только то, что её нет, — если покажут. */
  remove(member: Member, told = true): void {
    if (!this.rows.delete(member)) return;
    this.publish();
    if (told) this.send(member, { type: 'snapshot', seq: this.seq, rows: [], telegram: false });
  }

  /** Событие строке — через «руку сервера» и её сокет. */
  send(to: Member, event: TransportEvent): void {
    for (const one of this.hand(to, event)) this.sockets.get(to)?.receive(one);
  }

  snapshot(): TransportEvent & { type: 'snapshot' } {
    const rows: SnapshotRow[] = [...this.rows.values()].map(({ member, inside }) => ({ member, inside }));
    return { type: 'snapshot', seq: this.seq, rows, telegram: this.telegram };
  }

  post(from: Member, command: PostCommand): PostResult {
    const row = this.rows.get(from);
    if (!row) return 'rejected';
    if (this.limited(from, command.kind)) return 'rate';
    const data = command.data.slice();
    const kept = { ...command, data };
    if (command.kind === 'card') {
      if (row.card) return same(row.card, data) ? 'ok' : 'rejected';
      if (bytesToUuid(new Uint8Array(data.slice(CARD_MEMBER_AT, CARD_MEMBER_AT + 16))) !== from)
        return 'rejected';
      row.card = data;
      this.archive.set(from, data);
      this.accepted.push({ from, command: kept });
      for (const to of this.others(from)) this.send(to, { type: 'card', member: from, card: data });
      return 'ok';
    }
    this.accepted.push({ from, command: kept });
    for (const to of this.others(from)) {
      const box = command.boxes?.get(to)?.slice() ?? null;
      if (command.only && !box) continue;
      if (command.to && !command.to.includes(to)) continue;
      this.send(to, { type: 'packet', kind: command.kind, from, data, box });
    }
    return 'ok';
  }

  cards(from: Member, members: readonly Member[]): { member: Member; card: Uint8Array }[] | null {
    if (!this.rows.has(from)) return null;
    if (this.answerCards) return this.answerCards(members);
    return [...members].sort().flatMap((member) => {
      const card = this.archive.get(member);
      return card ? [{ member, card }] : [];
    });
  }

  /** Задержка одного сообщения: целые миллисекунды, чтобы дошедшее разом и обрабатывалось разом. */
  delay(): Ms {
    return Math.ceil(this.latencyMs * (0.5 + this.random()));
  }

  private others(from: Member): Member[] {
    return [...this.rows.values()]
      .filter(({ member, inside }) => inside && member !== from)
      .map((it) => it.member);
  }

  private publish(): void {
    this.seq++;
    for (const member of this.rows.keys()) this.send(member, this.snapshot());
  }

  private limited(from: Member, kind: PostKind): boolean {
    const slot = `${kind} ${from}`;
    const recent = (this.times.get(slot) ?? []).filter((at) => at > this.clock.now - 60_000);
    this.times.set(slot, recent);
    if (recent.length >= PER_MINUTE[kind]) {
      this.refused++;
      return true;
    }
    recent.push(this.clock.now);
    return false;
  }
}

/** Сокет одной загрузки страницы — порт `Transport` сеанса. */
export class CoreTransport implements Transport {
  /** Сколько снимков просил сеанс. */
  snapshotReads = 0;
  readonly posted: PostCommand[] = [];
  private readonly listeners = new Set<(event: TransportEvent) => void>();
  private connected = false;
  /** Номер соединения: то, что было в пути на прежнем, не доходит. */
  private epoch = 0;
  private lastSnapshot: TransportEvent | null = null;
  private readonly arrives = { up: 0, down: 0 };
  /** Ждущие ответа: при обрыве им отвечают сразу — ответа не будет. */
  private readonly waiting = new Set<() => void>();

  constructor(
    private readonly core: Core,
    readonly member: Member,
  ) {}

  get open(): boolean {
    return this.connected;
  }

  /** Сокет вошёл. Пропущенного ядро не повторяет: говорит о пропуске и показывает снимок. */
  connect(): void {
    if (this.connected) return;
    this.connected = true;
    this.emit({ type: 'socket', connected: true });
    if (this.epoch > 0) this.emit({ type: 'gap' });
    if (this.core.rows.has(this.member)) this.core.send(this.member, this.core.snapshot());
  }

  drop(): void {
    if (!this.connected) return;
    this.connected = false;
    this.epoch++;
    this.emit({ type: 'socket', connected: false });
    for (const lost of [...this.waiting]) lost();
  }

  receive(event: TransportEvent): void {
    this.pass('down', () => {
      if (event.type === 'snapshot') this.lastSnapshot = event;
      this.emit(event);
    });
  }

  /** Событие мимо ядра и сокета — сеансу сейчас. */
  inject(event: TransportEvent): void {
    this.emit(event);
  }

  post(command: PostCommand): Promise<PostResult> {
    this.posted.push(command);
    return this.ask(() => this.core.post(this.member, command), 'lost');
  }

  readCards(members: readonly Member[]): Promise<{ member: Member; card: Uint8Array }[] | null> {
    return this.ask(() => this.core.cards(this.member, members), null);
  }

  readSnapshot(): void {
    this.snapshotReads++;
    this.pass('up', () => this.core.send(this.member, this.core.snapshot()));
  }

  subscribe(listener: (event: TransportEvent) => void): () => void {
    this.listeners.add(listener);
    listener({ type: 'socket', connected: this.connected });
    if (this.lastSnapshot) listener(this.lastSnapshot);
    return () => void this.listeners.delete(listener);
  }

  private emit(event: TransportEvent): void {
    for (const listener of [...this.listeners]) listener(event);
  }

  /** Команда туда, ответ обратно; оборвалось по дороге — `lost`. */
  private ask<T, L>(run: () => T, lost: L): Promise<T | L> {
    if (!this.connected) return Promise.resolve(lost);
    return new Promise((resolve) => {
      const cut = () => {
        this.waiting.delete(cut);
        resolve(lost);
      };
      this.waiting.add(cut);
      this.pass('up', () => {
        const answer = run();
        this.pass('down', () => {
          this.waiting.delete(cut);
          resolve(answer);
        });
      });
    });
  }

  /** Один сокет — одна очередь в каждую сторону. */
  private pass(way: 'up' | 'down', deliver: () => void): void {
    if (!this.connected) return;
    const { epoch, core } = this;
    const at = Math.max(this.arrives[way], core.clock.now + core.delay());
    this.arrives[way] = at;
    core.clock.timer(at, () => {
      if (this.connected && this.epoch === epoch) deliver();
    });
  }
}

const same = (a: Uint8Array, b: Uint8Array) => a.length === b.length && a.every((byte, i) => byte === b[i]);
