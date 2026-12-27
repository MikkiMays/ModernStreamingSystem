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
/** Сколько команда ждёт ответа сокета, прежде чем её повезёт запрос (`core/control.ts`). */
const ANSWER_MS: Ms = 2500;
/** Отдать ответ ядра — той дорогой, какой пришла команда. */
type Reply = (deliver: () => void) => void;

/**
 * Честное ядро: строки, снимки с растущим номером, карточки, пересылка `key`, `need` и `beat` строкам внутри — в
 * пределах §11. Порядок на каждом сокете сохраняется, задержка — своя у каждого сообщения; то, что было в пути при
 * обрыве, пропадает.
 *
 * Дорог к ядру две, как у страницы: сокет и запрос. Который из них жив, решает обрыв ({@link Outage}), а которым идёт
 * команда — её вид ({@link command}).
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

  /**
   * Команда — той дорогой, какой её ведёт страница (`core/control.ts`, `e2ee/meeting/transport.ts`): сокетом, а если он
   * не ответил — запросом. Без сокета запросом уходит только `key`, а `need` не уходит им никогда: ответ на него
   * приносит сокет. Карточка без сокета ждёт его в сеансе.
   */
  private command(
    device: Device,
    kind: Kind | 'card',
    run: (reply: Reply) => void,
    { answered = true } = {},
  ): void {
    const request = () =>
      this.request(device, 'up', () => {
        if (this.serves(device)) run((act) => this.request(device, 'down', act));
      });
    if (device.session === null) {
      if (kind === 'key') request();
      return;
    }
    let settled = false;
    this.pass(device, 'up', () => {
      if (!this.serves(device)) return;
      settled = !answered;
      run((act) =>
        this.down(device, () => {
          settled = true;
          act();
        }),
      );
    });
    if (kind !== 'need') this.world.after(ANSWER_MS, () => settled || request());
  }

  /** Чтение: страница ведёт его запросом; пока сокет жив, порядок ответа и событий модели важнее. */
  private read(device: Device, run: (reply: Reply) => void): void {
    if (device.session === null || device.silent)
      return this.request(device, 'up', () => run((act) => this.request(device, 'down', act)));
    this.pass(device, 'up', () => {
      if (this.serves(device)) run((act) => this.down(device, act));
    });
  }

  postCard(device: Device, card: Card): void {
    this.command(device, 'card', (reply) => {
      this.cards.set(card.member, card);
      for (const other of this.others(device)) this.down(other, () => other.onCard(card));
      reply(() => device.onArmed());
    });
  }

  readCards(device: Device, request: number, members: Member[]): void {
    this.read(device, (reply) => {
      const cards = members.flatMap((member) => this.cards.get(member) ?? []);
      const ok = !this.fails();
      reply(() => device.onCards(request, ok ? cards : [], ok));
    });
  }

  readSnapshot(device: Device): void {
    this.read(device, (reply) => reply(this.shown(device)));
  }

  /** Нынешний снимок глазами строки; вышедшей ядро показывает только то, что её нет. */
  private shown(device: Device): () => void {
    const { seq, telegram } = this;
    const rows: SnapshotRow[] = [...(this.rows.has(device.row) ? this.rows.keys() : [])].map((member) => ({
      member,
      inside: member === device.row || !this.hidden.has(member),
    }));
    return () => device.onSnapshot(seq, rows, telegram);
  }

  private snapshot(device: Device): void {
    this.down(device, this.shown(device));
  }

  /** Переслать `key`: тело — всем, кто внутри, пакет — своему адресату; `only` — только адресатам. */
  postKey(
    device: Device,
    message: KeyMessage,
    boxes: ReadonlyMap<Member, Label>,
    { only, id }: { only: boolean; id: number | null },
  ): void {
    const run = (reply: Reply) => {
      const refusal = this.limited(device, 'key') ? 'rate' : id !== null && this.fails() ? 'rejected' : null;
      if (!refusal)
        for (const other of this.others(device)) {
          if (only && !boxes.has(other.row)) continue;
          if (this.losing.delete(`${device.row} ${other.row}`)) continue;
          this.down(other, () => other.onKey(message, boxes.get(other.row) ?? null));
        }
      if (id !== null) reply(() => device.onPosted(id, refusal ?? 'ok'));
    };
    this.command(device, 'key', run, { answered: id !== null });
  }

  postNeed(device: Device, asks: Ask[], vias: { member: Member; g: number }[]): void {
    this.command(device, 'need', () => {
      if (this.limited(device, 'need')) return;
      for (const ask of asks) {
        const target = this.rows.get(ask.member);
        if (target) this.down(target, () => target.onNeed(device.row, ask, vias));
      }
    });
  }

  /** Отметка с номером поколения: всем, кто внутри (§10.5). */
  postBeat(device: Device, g: number): void {
    const run = () => {
      if (this.limited(device, 'beat')) return;
      for (const other of this.others(device)) this.down(other, () => other.onAhead(device.row, g));
    };
    this.command(device, 'beat', run, { answered: false });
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

  /** Отвечает ли ядро строке: во встрече ли она и не велено ли о ней молчать. */
  private serves(device: Device): boolean {
    return this.rows.has(device.row) && (this.ignored.get(device.row) ?? 0) <= this.world.now;
  }

  private down(device: Device, deliver: () => void): void {
    this.pass(device, 'down', deliver);
  }

  /** Запрос и ответ на него: мимо сокета, порядка между собой не держат, соединение — каждый раз новое. */
  private request(device: Device, way: 'up' | 'down', deliver: () => void): void {
    this.world.after(device.latency * (1 + this.world.random()), () => {
      if (device.offline) return;
      if (way === 'up') deliver();
      else device.page(deliver);
    });
  }

  /** Один сокет — одна очередь в каждую сторону. */
  private pass(device: Device, way: 'up' | 'down', deliver: () => void): void {
    const { session } = device;
    if (session === null || device.silent) return;
    const link = `${way} ${device.row}`;
    const at = Math.max(
      this.links.get(link) ?? 0,
      this.world.now + device.latency * (0.5 + this.world.random()),
    );
    this.links.set(link, at);
    this.world.at(at, () => {
      if (device.session !== session || device.silent) return;
      if (way === 'up') deliver();
      else device.page(deliver);
    });
  }
}
