import { hidOf, row } from '../testing';
import type { Hid, Member, Ms, SnapshotRow } from '../types';
import { Core, type KeyMessage, type Label } from './core';
import { Device, type Traits } from './device';
import { World } from './world';

const LEAVE_MS: Ms = 1000;
const SEND_LIMIT_MS: Ms = 3000;
const UNCLEAN_MS: Ms = 5000;
/** Списки отправителя сверяются не на каждом кадре. */
const LIST_CHECK_MS: Ms = 1000;

/** Что видело одно устройство — посчитано заново, только по дошедшим до него снимкам и телам. */
class Witness {
  seq = -1;
  selfInside = false;
  inside = new Set<Member>();
  /** Строка, бывшая внутри: с какого мига её нет; `null` — она внутри. */
  readonly absent = new Map<Member, Ms | null>();
  /** Чьи карточки устройство видело: чья запись в списке, оно знает только о них. */
  readonly cards = new Set<Hid>();
  /** Список последнего дошедшего тела отрезка. */
  readonly lists = new Map<string, { g: number; list: Hid[] }>();
  /** Когда список отрезка сверен последний раз. */
  readonly checkedAt = new Map<string, Ms>();
  /** Когда запись замечена нечистой. */
  readonly unclean = new Map<string, Ms>();

  departedAt(member: Member, now: Ms): Ms | null {
    const since = this.absent.get(member) ?? null;
    return since !== null && since + LEAVE_MS <= now ? since + LEAVE_MS : null;
  }
}

/** Проверки по ходу прогона: кто какой секрет знает и что из этого следует (§13, инварианты 4, 6, 7, 16, 17). */
export class Checks {
  readonly faults: string[] = [];
  private readonly witnesses = new Map<Member, Witness>();
  /** Отрезок отправителя → строка → наименьшее поколение, секрет которого ей запечатан; дальше она выводит сама. */
  private readonly known = new Map<string, Map<Member, number>>();

  constructor(private readonly world: World) {}

  fail(device: Device, detail: string): void {
    if (this.faults.length < 20)
      this.faults.push(`${device.row} at ${Math.round(this.world.now - 1_000_000)}: ${detail}`);
  }

  onSnapshot(device: Device, seq: number, rows: SnapshotRow[]): void {
    const witness = this.witness(device);
    if (seq < witness.seq) return;
    witness.seq = seq;
    witness.inside = new Set(rows.filter((one) => one.inside).map(({ member }) => member));
    witness.selfInside = witness.inside.delete(device.row);
    // Вышедшему ядро показывает только его самого: о чужих уходах такой снимок не говорит.
    if (!witness.selfInside) return;
    const { now } = this.world;
    for (const member of witness.inside)
      if (witness.departedAt(member, now) === null) witness.absent.set(member, null);
    for (const [member, since] of witness.absent)
      if (since === null && !witness.inside.has(member)) witness.absent.set(member, now);
  }

  onCard(device: Device, hid: Hid): void {
    this.witness(device).cards.add(hid);
  }

  onBody(device: Device, { from, run, g, list }: KeyMessage): void {
    const { lists } = this.witness(device);
    const slot = `${from} ${run}`;
    if ((lists.get(slot)?.g ?? 0) <= g) lists.set(slot, { g, list });
  }

  /**
   * Инвариант 6: ничто, рождённое после увиденного ухода, ушедшему не известно. Уход увиден, когда истекла секунда, —
   * даже если страница спала и до него только что дошла очередь: миг здесь — миг самого вызова.
   */
  onBuilt(device: Device, label: Label): void {
    for (const member of this.whoKnows(label))
      if (this.witness(device).departedAt(member, this.world.now) !== null)
        this.fail(device, `departed ${member} knows the new generation ${label.g}`);
  }

  /** Инвариант 7: пакет — только стоящему в подписанном списке. */
  onSealed(device: Device, { run, g, list, to }: { run: number; g: number; list: Hid[]; to: Member }): void {
    if (!list.includes(hidOfRow(to))) this.fail(device, `box of ${g} for ${to}, who is not in the list`);
    if (this.witness(device).departedAt(to, this.world.now) !== null)
      this.fail(device, `box of ${g} for departed ${to}`);
    const slot = `${device.row} ${run}`;
    const known = this.known.get(slot) ?? new Map<Member, number>();
    this.known.set(slot, known.set(to, Math.min(known.get(to) ?? Infinity, g)));
  }

  /** Инварианты 4, 6 и 17 — на каждом кадре. */
  onFrameSent(device: Device, label: Label): void {
    const witness = this.witness(device);
    if (label.from !== device.row) this.fail(device, `encrypts with a secret of ${label.from}`);
    if (!witness.selfInside) this.fail(device, 'publishes while its row is not inside');
    for (const member of this.whoKnows(label)) {
      const at = witness.departedAt(member, this.world.now);
      if (at !== null && this.world.now > at + SEND_LIMIT_MS)
        this.fail(device, `departed ${member} knows the frame key ${label.g}`);
    }
  }

  /**
   * Инвариант 16: каждая запись списка отрезка чиста или нечиста не дольше 5 с. У ушедшего срок идёт с ухода, а у записи,
   * чьей карточки устройство не видело, — с первого взгляда на неё: чья она, ему знать неоткуда (`types.ts`, обещание 9).
   */
  onFrameOpened(device: Device, { from, run, g }: Label): void {
    const { now } = this.world;
    const witness = this.witness(device);
    const list = `${from} ${run}`;
    if ((witness.checkedAt.get(list) ?? -Infinity) + LIST_CHECK_MS > now) return;
    witness.checkedAt.set(list, now);
    for (const hid of witness.lists.get(list)?.list ?? []) {
      if (hid === device.hid) continue;
      const member = rowOfHid(hid);
      const slot = `${from} ${hid}`;
      const departedAt = witness.cards.has(hid) ? witness.departedAt(member, now) : null;
      if (departedAt === null && witness.inside.has(member)) {
        witness.unclean.delete(slot);
        continue;
      }
      if (departedAt === null && !witness.unclean.has(slot)) witness.unclean.set(slot, now);
      const since = departedAt ?? witness.unclean.get(slot)!;
      if (now > since + UNCLEAN_MS)
        this.fail(device, `opened ${from} ${g}: ${hid} is unclean since ${since}`);
    }
  }

  /** Знает ли строка метку: ей запечатан этот или более ранний секрет того же отрезка. */
  knows(member: Member, { from, run, g }: Label): boolean {
    return (this.known.get(`${from} ${run}`)?.get(member) ?? Infinity) <= g;
  }

  private whoKnows(label: Label): Member[] {
    const known = this.known.get(`${label.from} ${label.run}`);
    return known ? [...known.keys()].filter((member) => this.knows(member, label)) : [];
  }

  private witness(device: Device): Witness {
    const witness = this.witnesses.get(device.row) ?? new Witness();
    this.witnesses.set(device.row, witness);
    return witness;
  }
}

const hidOfRow = (member: Member): Hid => `hid-${member.slice(4)}`;
const rowOfHid = (hid: Hid): Member => `row-${hid.slice(4)}`;

export interface MeetingOptions {
  telegram?: boolean;
  /** Период кадров; в большой встрече — реже, иначе прогон состоит из одних кадров. */
  frameMs?: Ms;
  /** Наибольшая задержка пути до ядра; у каждого устройства — своя. */
  latencyMs?: Ms;
  /** Доля команд и чтений, на которые ядро отвечает ошибкой. */
  flaky?: number;
}

/** Встреча: часы, ядро, устройства и проверки вместе. */
export class Meeting {
  readonly world: World;
  readonly core: Core;
  readonly checks: Checks;
  private readonly devices: Device[] = [];
  private readonly frameMs: Ms;
  private readonly latencyMs: Ms;

  constructor(seed: number, { telegram = false, frameMs = 50, latencyMs = 130, flaky = 0 }: MeetingOptions) {
    this.world = new World(seed);
    this.core = new Core(this.world, telegram, flaky);
    this.checks = new Checks(this.world);
    this.frameMs = frameMs;
    this.latencyMs = latencyMs;
  }

  join(traits: Traits): Device {
    const n = this.devices.length + 1;
    const { world, core, checks, frameMs, latencyMs } = this;
    const latency = 5 + world.below(latencyMs - 5);
    const device = new Device(row(n), hidOf(n), { ...traits, latency }, world, core, checks, frameMs);
    this.devices.push(device);
    this.core.enter(device);
    device.start();
    return device;
  }

  run(duration: Ms): void {
    this.world.run(duration);
  }

  inside(): Device[] {
    return this.core.inside();
  }

  faults(): string[] {
    return this.checks.faults;
  }

  /** Знает ли строка то, чем устройство шифрует сейчас. */
  knows(member: Member, device: Device): boolean {
    const label = device.activeLabel();
    return label !== null && this.checks.knows(member, label);
  }

  /** У каждой пары есть работающий ключ поколения, которым отправитель шифрует сейчас. */
  expectAllHear(devices: Device[]): void {
    for (const receiver of devices)
      for (const sender of devices)
        if (receiver !== sender && !receiver.hears(sender))
          this.checks.fail(receiver, `does not hear ${sender.row}: ${JSON.stringify(sender.view().send)}`);
  }

  /**
   * Пары, где оба числят друг друга получателями: слышит ли каждый каждого. Глухая пара среди них — поломка: выдать
   * ключ обе стороны согласны. Двое со ссылкой обязаны числить друг друга всегда.
   */
  expectMutualHear(): { pairs: number; stuck: number } {
    const inside = this.inside();
    let pairs = 0;
    let stuck = 0;
    for (const receiver of inside) {
      for (const sender of inside) {
        if (receiver === sender) continue;
        const mutual = sender.gives(receiver) && receiver.gives(sender);
        if (!mutual && !(sender.linked && receiver.linked)) continue;
        pairs++;
        if (mutual && receiver.hears(sender)) continue;
        stuck++;
        this.checks.fail(receiver, `does not hear ${sender.row}: ${JSON.stringify(sender.view().send)}`);
      }
    }
    return { pairs, stuck };
  }

  /** Мерить тишину каждой пары с этого мига. */
  timePauses(): void {
    for (const device of this.devices) device.timePauses();
  }

  /** Сколько раз просящему отказали по пределу повторных выдач. */
  capped(): number {
    return this.devices.reduce((sum, { capped }) => sum + capped, 0);
  }

  /** Просьб `need` на устройство в минуту — за последние `span`. */
  needRate(span: Ms): number {
    const inside = this.inside();
    const recent = inside.flatMap(({ needs }) => needs.filter((at) => at > this.world.now - span));
    return (recent.length * 60_000) / span / Math.max(1, inside.length);
  }

  /** Перечитываний снимка на один уход, дошедший до устройства. */
  readsPerDeparture(): number {
    const reads = this.devices.reduce((sum, { snapshotReads }) => sum + snapshotReads, 0);
    return reads / Math.max(1, this.core.departures);
  }

  /** Доля кадров получателей, ключа к которым не нашлось. */
  unheardShare(): number {
    const heard = this.devices.reduce((sum, { framesHeard }) => sum + framesHeard, 0);
    const lost = this.devices.reduce((sum, { framesLost }) => sum + framesLost, 0);
    return lost / Math.max(1, heard + lost);
  }
}
