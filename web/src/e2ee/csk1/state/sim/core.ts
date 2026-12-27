import type { Hid, HelloId, Member, Ms, SnapshotRow } from '../types';
import type { Device } from './device';
import type { World } from './world';

/** Карточка на проводе. `proof` — её владелец знает секрет ссылки: проверить это может только тот, кто его тоже знает. */
export interface Card {
  member: Member;
  helloId: HelloId;
  hid: Hid;
  proof: boolean;
  name: string;
}
/** Секрет поколения: у кого, какого отрезка и поколения. Сам секрет модели не нужен. */
export interface Label {
  from: Member;
  run: number;
  g: number;
}
/** Подписанное тело `key`; `box` — метка для адресата, если пакет ему есть. */
export interface KeyMessage {
  from: Member;
  helloId: HelloId;
  g: number;
  run: number;
  list: Hid[];
  hash: string;
}
export interface Ask {
  member: Member;
  haveList: number;
  haveKey: number;
}
export interface Frame {
  label: Label;
}

/** Сколько команд вида принимается от строки за минуту (§11); сверх — отказ, и до получателей команда не доходит. */
const PER_MINUTE = { key: 120, need: 60, beat: 20 };
type Kind = keyof typeof PER_MINUTE;

/**
 * Честное ядро: строки, снимки с растущим номером, карточки, пересылка `key`, `need` и `beat` строкам внутри — в
 * пределах §11. Порядок на каждом сокете сохраняется, задержка — своя у каждого сообщения; то, что было в пути при
 * обрыве, пропадает.
 */
export class Core {
  /** Отказов по частоте — по виду команды. */
  readonly refused: Record<Kind, number> = { key: 0, need: 0, beat: 0 };
  /** Сколько раз чей-то уход дошёл до чьего-то устройства. */
  departures = 0;
  private readonly rows = new Map<Member, Device>();
  private readonly cards = new Map<Member, Card>();
  private readonly ignored = new Map<Member, Ms>();
  private readonly losing = new Set<string>();
  private readonly hidden = new Set<Member>();
  private readonly links = new Map<string, Ms>();
  private readonly accepted = new Map<string, Ms[]>();
  private seq = 0;

  constructor(
    private readonly world: World,
    private readonly telegram: boolean,
    /** Доля команд и чтений, на которые ядро отвечает ошибкой. */
    private readonly flaky: number,
  ) {}

  enter(device: Device): void {
    this.rows.set(device.row, device);
    this.publish();
  }

  /** Строка вышла или исключена: в снимках её больше нет, а ей самой показывают только то, что её нет. */
  remove(member: Member): void {
    const device = this.rows.get(member);
    if (!device) return;
    this.rows.delete(member);
    this.departures += this.rows.size;
    this.publish();
    this.down(device, () => device.onSnapshot(this.seq, [], this.telegram));
  }

  /** Строка на время пропала из чужих снимков, хотя никуда не уходила; ей самой её показывают внутри. */
  blink(member: Member, duration: Ms): void {
    this.hidden.add(member);
    this.publish();
    this.world.after(duration, () => {
      this.hidden.delete(member);
      this.publish();
    });
  }

  inside(): Device[] {
    return [...this.rows.values()];
  }

  /** Не отвечать строке и не пересылать её команды столько времени. */
  ignore(member: Member, duration: Ms): void {
    this.ignored.set(member, this.world.now + duration);
  }

  /** Потерять следующее сообщение `key` от строки к строке. */
  loseNextKey(from: Member, to: Member): void {
    this.losing.add(`${from} ${to}`);
  }

  /** Сокет поднялся: ядро показывает текущий снимок; пропущенных событий оно не повторяет. */
  welcome(device: Device): void {
    this.snapshot(device);
  }

  /** Команда устройства доходит по порядку; оборвался сокет — не доходит. */
  up(device: Device, command: () => void): void {
    this.pass(device, 'up', () => {
      if ((this.ignored.get(device.row) ?? 0) > this.world.now) return;
      if (this.rows.has(device.row)) command();
    });
  }

  postCard(device: Device, card: Card): void {
    this.cards.set(card.member, card);
    for (const other of this.others(device)) this.down(other, () => other.onCard(card));
    this.down(device, () => device.onArmed());
  }

  readCards(device: Device, request: number, members: Member[]): void {
    const cards = members.flatMap((member) => this.cards.get(member) ?? []);
    const ok = !this.fails();
    this.down(device, () => device.onCards(request, ok ? cards : [], ok));
  }

  snapshot(device: Device): void {
    const { seq, telegram } = this;
    const rows: SnapshotRow[] = [...this.rows.keys()].map((member) => ({
      member,
      inside: member === device.row || !this.hidden.has(member),
    }));
    this.down(device, () => device.onSnapshot(seq, rows, telegram));
  }

  /** Переслать `key`: тело — всем, кто внутри, пакет — своему адресату; `only` — только адресатам. */
  postKey(
    device: Device,
    message: KeyMessage,
    boxes: ReadonlyMap<Member, Label>,
    { only, id }: { only: boolean; id: number | null },
  ): void {
    const refusal = this.limited(device, 'key') ? 'rate' : id !== null && this.fails() ? 'rejected' : null;
    if (refusal) {
      if (id !== null) this.down(device, () => device.onPosted(id, refusal));
      return;
    }
    for (const other of this.others(device)) {
      if (only && !boxes.has(other.row)) continue;
      if (this.losing.delete(`${device.row} ${other.row}`)) continue;
      this.down(other, () => other.onKey(message, boxes.get(other.row) ?? null));
    }
    if (id !== null) this.down(device, () => device.onPosted(id, 'ok'));
  }

  postNeed(device: Device, asks: Ask[], vias: { member: Member; g: number }[]): void {
    if (this.limited(device, 'need')) return;
    for (const ask of asks) {
      const target = this.rows.get(ask.member);
      if (target) this.down(target, () => target.onNeed(device.row, ask, vias));
    }
  }

  /** Отметка с номером поколения: всем, кто внутри (§10.5). */
  postBeat(device: Device, g: number): void {
    if (this.limited(device, 'beat')) return;
    for (const other of this.others(device)) this.down(other, () => other.onAhead(device.row, g));
  }

  /** Медиасервер: кадр — всем, кто внутри, мимо сокета ядра. */
  relay(device: Device, deliver: (other: Device) => void): void {
    if (!this.rows.has(device.row)) return;
    const others = this.others(device);
    this.world.after(20 + this.world.below(130), () => {
      for (const other of others) if (this.rows.has(other.row)) deliver(other);
    });
  }

  /** Команд вида от строки за последнюю минуту уже столько, сколько можно; отвергнутая места не занимает. */
  private limited(device: Device, kind: Kind): boolean {
    const slot = `${kind} ${device.row}`;
    const times = (this.accepted.get(slot) ?? []).filter((at) => at > this.world.now - 60_000);
    this.accepted.set(slot, times);
    if (times.length >= PER_MINUTE[kind]) {
      this.refused[kind]++;
      return true;
    }
    times.push(this.world.now);
    return false;
  }

  private fails(): boolean {
    return this.flaky > 0 && this.world.random() < this.flaky;
  }

  private others(device: Device): Device[] {
    return this.inside().filter((other) => other !== device);
  }

  private publish(): void {
    this.seq++;
    for (const device of this.rows.values()) this.snapshot(device);
  }

  private down(device: Device, deliver: () => void): void {
    this.pass(device, 'down', deliver);
  }

  /** Один сокет — одна очередь в каждую сторону. */
  private pass(device: Device, way: 'up' | 'down', deliver: () => void): void {
    const { session } = device;
    if (session === null) return;
    const link = `${way} ${device.row}`;
    const at = Math.max(
      this.links.get(link) ?? 0,
      this.world.now + device.latency * (0.5 + this.world.random()),
    );
    this.links.set(link, at);
    this.world.at(at, () => {
      if (device.session !== session) return;
      if (way === 'up') deliver();
      else device.page(deliver);
    });
  }
}
