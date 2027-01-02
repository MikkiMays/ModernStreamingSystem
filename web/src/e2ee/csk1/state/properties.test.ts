// @vitest-environment node
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import * as api from './index';
import {
  configOf,
  type Fact,
  type Harness,
  harness,
  helloOf,
  hidOf,
  ME,
  metrics,
  MY_HID,
  range,
  row,
  snapshotOf,
} from './testing';
import type { Config, Effect, Hid, Input, Machine, Member, Ms, View } from './types';

/** Генератор с зерном: упавшая последовательность повторяется по номеру. */
function mulberry32(seed: number): () => number {
  let state = seed;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32;
  };
}

/**
 * Поток входов. Обычный — правдоподобная встреча с потерями; враждебный — чужие строки, повторы, перестановки, негодные
 * поля и время скачками.
 */
class Stream {
  private readonly random: () => number;
  private readonly heads = new Map<number, { g: number; run: number }>();
  private readonly sent: Fact[] = [];
  private readonly steps = new Map<number, string[]>();
  private seq = 0;
  private inside: number[] = [];
  private lastId = 0;
  private request = 0;
  private built = 0;
  at: Ms;

  constructor(
    seed: number,
    private readonly hostile: boolean,
    private readonly rows: number,
    start: Ms,
    /** Страница получает время урывками: между входами то и дело проходят секунды. */
    private readonly drowsy = false,
    /** Списки растут на незнакомую запись за тело: у каждой записи свой срок, и приходят они подряд. */
    private readonly stairs = false,
  ) {
    this.random = mulberry32(seed);
    this.at = start;
  }

  /** Поток видит то же, что оболочка: номера команд и чтений. */
  observe(effects: Effect[]): void {
    for (const effect of effects) {
      if (effect.type === 'post.key') [this.lastId, this.built] = [effect.id, effect.g];
      if (effect.type === 'read.cards') this.request = effect.request;
    }
  }

  next(): Fact {
    const jump = this.chance(this.drowsy ? 0.3 : this.hostile ? 0.05 : 0.01);
    this.at += jump ? this.below(this.drowsy ? 4000 : 20_000) : this.below(this.chance(0.5) ? 40 : 600);
    if (this.hostile && this.chance(0.03)) this.at -= this.below(5000);
    if (this.hostile && this.sent.length && this.chance(0.15)) return this.pick(this.sent);
    const fact = this.fact();
    this.sent.push(fact);
    if (this.sent.length > 50) this.sent.shift();
    return fact;
  }

  private fact(): Fact {
    const roll = this.random();
    const n = this.row();
    if (this.seq === 0 || roll < 0.16) return this.snapshot();
    if (roll < 0.3) return this.card(n);
    if (roll < 0.33) return { type: 'cards', request: this.request, ok: this.chance(0.9) };
    if (roll < 0.36) return { type: 'armed' };
    if (roll < 0.4) return { type: 'approve', member: row(n) };
    if (roll < 0.42) return { type: 'held', from: row(n), id: this.below(1000) };
    if (roll < 0.66) return this.key(n);
    if (roll < 0.72)
      return {
        type: 'need',
        from: row(n),
        haveList: this.below(this.built + 1),
        haveKey: this.chance(0.1) ? api.FRESH_REQUEST : this.below(this.built + 1),
        vias: this.chance(0.5) ? [{ member: row(this.row()), g: this.below(9) }] : [],
      };
    if (roll < 0.74) return { type: 'ahead', from: row(n), g: this.below(12) };
    if (roll < 0.86)
      return {
        type: 'posted',
        id: this.chance(0.9) ? this.lastId : this.below(this.lastId + 2),
        result: this.chance(0.85) ? 'ok' : this.pick(['rate', 'rejected'] as const),
      };
    if (roll < 0.89) return { type: 'socket', connected: this.chance(0.7) };
    if (roll < 0.9) return { type: 'gap' };
    if (roll < 0.97) return this.worker(n);
    return { type: 'tick' };
  }

  private snapshot(): Fact {
    for (const n of range(1, this.rows)) {
      const at = this.inside.indexOf(n);
      if (at < 0 ? this.chance(0.25) : this.chance(0.12)) {
        if (at < 0) this.inside.push(n);
        else this.inside.splice(at, 1);
      }
    }
    const door = range(1, this.rows).filter((n) => !this.inside.includes(n) && this.chance(0.2));
    this.seq += this.hostile && this.chance(0.1) ? -this.below(3) : 1;
    const self = this.seq > 3 && this.chance(0.004) ? 'absent' : 'inside';
    const twice = this.hostile && this.chance(0.1) ? [this.row()] : [];
    return snapshotOf(Math.max(1, this.seq), [...this.inside, ...twice], {
      door: [...door, ...twice],
      self,
      telegram: this.chance(0.2),
    });
  }

  private card(n: number): Fact {
    const other = this.hostile && this.chance(0.2) ? this.row() : n;
    const member = this.hostile && this.chance(0.02) ? ME : row(n);
    const hid = this.hostile && this.chance(0.02) ? MY_HID : hidOf(other);
    const card = { member, helloId: helloOf(other), hid, linked: n % 3 !== 0, name: `name-${n}` };
    return { type: 'card', card };
  }

  private key(n: number): Fact {
    const head = this.heads.get(n) ?? { g: 0, run: 0 };
    const g = Math.max(0, head.g + (this.chance(0.85) ? 1 + this.below(2) : -this.below(3)));
    const run = this.chance(0.5) && head.run ? head.run : g;
    if (g > head.g) this.heads.set(n, { g, run });
    const others = range(1, this.rows).filter((one) => one !== n && this.chance(0.4));
    const strangers = this.strangers(n);
    const list = [...others.map(hidOf), ...strangers, ...(this.chance(0.9) ? [MY_HID] : [])].sort();
    if (this.hostile && this.chance(0.05)) list.reverse();
    return {
      type: 'key',
      from: this.hostile && this.chance(0.02) ? ME : row(n),
      helloId: helloOf(this.hostile && this.chance(0.05) ? this.row() : n),
      g,
      run: this.hostile && this.chance(0.05) ? this.below(g + 3) : Math.min(run, g),
      list,
      hash: `${n}-${g}-${this.hostile ? this.below(2) : 0}`,
      box: this.chance(0.75) ? 'opened' : this.pick(['failed', 'absent'] as const),
    };
  }

  /** Незнакомые записи списка: изредка одна — или лестница, где новая прибавляется к прежним. */
  private strangers(n: number): string[] {
    if (!this.stairs && !this.chance(0.1)) return [];
    const next = `hid-x${this.below(100_000)}`;
    if (!this.stairs) return [next];
    const steps = this.steps.get(n) ?? [];
    this.steps.set(n, steps.length < 30 && !steps.includes(next) ? [...steps, next] : steps);
    return this.steps.get(n)!;
  }

  private worker(n: number): Fact {
    const from = row(n);
    const g = this.below((this.heads.get(n)?.g ?? 0) + 2);
    return {
      type: 'worker',
      event: this.pick([
        { kind: 'started' },
        { kind: 'counter', g: this.built },
        { kind: 'no-key', from, kid: g % 256 },
        { kind: 'first-open', from, g, openedAt: this.at - this.below(3000) },
        { kind: 'first-open', from, g, openedAt: this.at + this.below(3000) },
        { kind: 'exhausted', from, g },
      ] as const),
    };
  }

  private row(): number {
    return 1 + this.below(this.rows + (this.hostile ? 3 : 0));
  }
  private below(limit: number): number {
    return Math.floor(this.random() * limit);
  }
  private chance(share: number): boolean {
    return this.random() < share;
  }
  private pick<T>(items: readonly T[]): T {
    return items[this.below(items.length)]!;
  }
}

/** Наблюдатель: кто ушёл и внутри ли своя строка — посчитано заново, только по снимкам и времени. */
class Observer {
  private seq = -Infinity;
  private now: Ms = -Infinity;
  private selfInside = false;
  private readonly absent = new Map<Member, Ms | null>();
  readonly gone = new Set<Member>();
  private readonly hids = new Map<Member, Hid>();
  private readonly barred = new Set<Hid>();

  /** До `feed`: чья секунда истекла к его мигу — того ни одно поколение этого же `feed` уже не называет. */
  before(at: Ms): void {
    this.now = Math.max(this.now, at);
    for (const [member, since] of this.absent)
      if (since !== null && since + 1000 <= this.now) this.gone.add(member);
    for (const member of this.gone) {
      const hid = this.hids.get(member);
      if (hid) this.barred.add(hid);
    }
  }

  after(h: Harness, input: Fact, effects: Effect[], at: Ms): string[] {
    const wrong: string[] = [];
    const view = h.machine.view();
    if (input.type === 'snapshot' && input.seq >= this.seq && view.phase !== 'ended') {
      this.seq = input.seq;
      const inside = new Set(input.rows.filter((one) => one.inside).map(({ member }) => member));
      for (const one of input.rows) if (!one.inside) inside.delete(one.member);
      this.selfInside = inside.has(ME);
      inside.delete(ME);
      for (const member of inside) this.absent.set(member, null);
      for (const [member, since] of this.absent)
        if (!inside.has(member) && since === null) this.absent.set(member, this.now);
    }
    for (const effect of effects) {
      if (effect.type === 'card.pin' && input.type === 'card') this.hids.set(effect.member, input.card.hid);
      if (effect.type === 'post.key') {
        const back = effect.list.filter((hid) => this.barred.has(hid));
        if (back.length) wrong.push(`departed ${back.join()} in the list of ${effect.g}`);
      }
      if (effect.type === 'publish' && effect.allowed && !this.selfInside)
        wrong.push('publishing while the own row is not inside');
    }
    for (const member of view.rcp) {
      const since = this.absent.get(member);
      if (this.gone.has(member)) wrong.push(`departed ${member} is a recipient`);
      if (since === undefined || (since !== null && since + 1000 <= this.now))
        wrong.push(`recipient ${member} is not inside`);
    }
    const deadline = h.machine.deadline();
    if (deadline !== null && deadline < Math.max(at, this.now)) wrong.push(`deadline ${deadline} has passed`);
    return wrong;
  }
}

/** Кого должно ждать сообщение — посчитано заново, только по действиям и виду (§7.4, «Чат»; Р-212). */
class Readers {
  /** Когда кто стал получателем и кого называет какое поколение. */
  private readonly since = new Map<Member, Ms>();
  private readonly lists = new Map<number, ReadonlySet<Hid>>();
  private readonly hids = new Map<Member, Hid>();
  /** Сколько раз вошедшего только что ждать было уже не надо и сколько раз — надо. */
  named = 0;
  left = 0;

  after({ machine }: Harness, input: Fact, effects: Effect[], at: Ms): string[] {
    const { rcp, send, readers, phase } = machine.view();
    for (const effect of effects) {
      if (effect.type === 'card.pin' && input.type === 'card') this.hids.set(effect.member, input.card.hid);
      if (effect.type === 'post.key') this.lists.set(effect.g, new Set(effect.list));
    }
    for (const member of this.since.keys()) if (!rcp.includes(member)) this.since.delete(member);
    for (const member of rcp) if (!this.since.has(member)) this.since.set(member, at);
    if (phase !== 'running' || !send) return [];
    const list = this.lists.get(send.active)!;
    const wrong: string[] = [];
    for (const member of rcp) {
      const since = this.since.get(member)!;
      if (at - since >= api.CHAT_JOIN_HOLD_MS) continue;
      if (list.has(this.hids.get(member)!)) this.named++;
      else if (readers !== null && readers <= since) this.left++;
      else wrong.push(`${send.active} does not name ${member}, and nobody waits for it`);
    }
    return wrong;
  }
}

const EFFECTS = [
  ...['post.key', 'post.again', 'post.reissue', 'post.need', 'read.cards', 'read.snapshot'],
  ...['card.pin', 'card.unpin', 'held.release', 'held.drop', 'publish', 'send.use', 'send.expire'],
  ...['secret.keep', 'secret.derive', 'secret.drop', 'receive.set', 'receive.remove', 'rejoin', 'view'],
];
/** Без метрик переполнения и остановки: до них короткий поток не доходит, у них свои тесты. */
const METRICS = [
  ...['bad_input', 'box_fail', 'card_conflict', 'card_gone', 'clock_back', 'equivocation', 'gone_shown'],
  ...['held_expired', 'list_unclean', 'need_budget', 'no_base', 'post_rejected', 'reissue_cap', 'sig_card'],
  'stale',
];

/** Уборка ограничена самим состоянием и в предел действий на вход не входит. */
const SWEEP = ['receive.set', 'receive.remove', 'secret.drop', 'card.unpin'];

interface Sizes {
  timers: { live: number; stored: number };
  roster: { memory: number };
  cards: { pinned: number; approved: string[]; clicks: number; held: number };
  grants: { rcp: string[] };
  receiver: { senders: number; secrets: number; terms: { pairs: number } };
  sender: { limits: number; switches: number; lists: number; replies: number };
  heal: { patients: number; kids: number };
}
function overgrown(h: Harness): string[] {
  const size = h.machine.debug() as Sizes;
  const limits: [string, number, number][] = [
    ['timers', size.timers.stored, 4 * size.timers.live + 1024],
    ['memory', size.roster.memory, api.MEMORY_MAX],
    ['pinned', size.cards.pinned, api.PINNED_MAX],
    ['approved', size.cards.approved.length, api.APPROVED_MAX],
    ['clicks', size.cards.clicks, api.APPROVED_MAX],
    ['held', size.cards.held, api.HELD_TOTAL_MAX],
    ['rcp', size.grants.rcp.length, api.RCP_MAX],
    ['senders', size.receiver.senders, api.PINNED_MAX],
    ['secrets', size.receiver.secrets, api.SECRETS_MAX * size.receiver.senders],
    ['terms', size.receiver.terms.pairs, api.TERMS_TOTAL_MAX],
    ['limits', size.sender.limits, api.SWITCH_QUEUE_MAX],
    ['switches', size.sender.switches, api.SWITCH_QUEUE_MAX],
    ['lists', size.sender.lists, api.SWITCH_QUEUE_MAX + 3],
    ['replies', size.sender.replies, api.RCP_MAX],
    ['patients', size.heal.patients, api.RCP_MAX],
    ['kids', size.heal.kids, 256 * api.RCP_MAX],
  ];
  return limits.flatMap(([name, now, max]) => (now > max ? [`${name}: ${now} > ${max}`] : []));
}

/** Внутренности машины, которые сверка трогает: больше ни одному тесту они не нужны. */
interface Inner {
  settle(): void;
  receiver: { all: boolean };
  heal: { all: boolean };
  sender: object;
}
/** Чем кончился вызов. Метрики — без порядка: два срока одного мига вправе объявить своё в любой очерёдности. */
function outcome(machine: Machine, effects: Effect[]): string {
  const counted = metrics(effects).sort();
  const rest = effects.filter(({ type }) => type !== 'metric');
  return JSON.stringify([rest, counted, machine.deadline(), machine.view()]);
}
/** Та же машина, но после каждого события пересчитывающая всё, а не только то, что помечено переменившимся. */
function thorough(config: Config): Machine {
  const machine = api.createMachine(config);
  const inner = machine as unknown as Inner;
  const settle = inner.settle.bind(machine);
  inner.settle = () => {
    inner.receiver.all = inner.heal.all = true;
    settle();
  };
  return machine;
}

/** Та же машина, чей чат читателей не ждёт: всё, что она делает, обязана делать и настоящая. */
function impatient(config: Config): Machine {
  const machine = api.createMachine(config);
  Object.defineProperty((machine as unknown as Inner).sender, 'readers', { value: null });
  return machine;
}
/** Чем отличаются два ответа на один вход — кроме самого ожидания: `readers`, его срока и слова «вид изменился». */
function beyondReaders(
  was: View,
  machine: Machine,
  effects: Effect[],
  plain: Machine,
  expected: Effect[],
): string[] {
  const wrong: string[] = [];
  const acts = (all: Effect[]) => JSON.stringify(all.filter(({ type }) => type !== 'view'));
  const told = (all: Effect[]) => all.some(({ type }) => type === 'view');
  if (acts(effects) !== acts(expected)) wrong.push('the chat changes the actions');
  const [view, without] = [machine.view(), plain.view()];
  if (JSON.stringify({ ...view, readers: null }) !== JSON.stringify(without))
    wrong.push('the chat changes the view');
  if (told(effects) !== (told(expected) || view.readers !== was.readers))
    wrong.push('the view is told in vain or not');
  const [due, other] = [machine.deadline() ?? Infinity, plain.deadline() ?? Infinity];
  if (due > other || (due < other && view.readers === null))
    wrong.push(`deadline ${due} instead of ${other}`);
  return wrong;
}

/** Прогнать поток до конца работы машины; первая же беда — исключение с зерном и номером входа. */
function run(
  seed: number,
  hostile: boolean,
  count: number,
  rows: number,
  { seen = new Set<string>(), drowsy = false, stairs = false, compared = false } = {},
): number {
  const h = harness({ hasLink: seed % 2 === 0 });
  const twin = compared ? thorough(configOf({ hasLink: seed % 2 === 0 })) : null;
  const stream = new Stream(seed, hostile, rows, h.now(), drowsy, stairs);
  const observer = new Observer();
  for (let index = 0; index < count; index++) {
    const input = stream.next();
    let wrong: string[];
    try {
      observer.before(stream.at);
      const effects = h.feed(input, stream.at);
      stream.observe(effects);
      for (const effect of effects)
        seen.add(effect.type === 'metric' ? `metric ${effect.name}` : effect.type);
      wrong = observer.after(h, input, effects, stream.at);
      if (twin) {
        const full = twin.feed({ ...input, at: stream.at } as Input);
        if (outcome(twin, full) !== outcome(h.machine, effects))
          wrong.push('differs from the full recomputation');
      }
      const count = effects.filter(({ type }) => !SWEEP.includes(type)).length;
      if (count > api.EFFECTS_MAX) wrong.push(`${count} effects`);
      if (index % 40 === 0) wrong.push(...overgrown(h));
      // Своих неудач (`fault`) в потоке нет, а ничему чужому машину не остановить.
      if (h.machine.view().phase === 'failed') wrong.push('stopped by an ordinary input');
    } catch (error) {
      wrong = [String(error)];
    }
    if (wrong.length)
      throw new Error(`seed ${seed}, input ${index} ${JSON.stringify(input)}: ${wrong.join('; ')}`);
    if (h.machine.view().phase === 'ended') return index + 1;
    // Журнал помощника здесь не нужен, а растёт он вместе с потоком.
    h.log.length = h.timed.length = 0;
  }
  return count;
}

describe('свойства на случайных входах', { timeout: 60_000 }, () => {
  it('триста последовательностей по четыреста входов, треть — враждебные', () => {
    const seen = new Set<string>();
    for (const seed of range(1, 300)) run(seed, seed % 3 === 0, 400, 3 + (seed % 8), { seen });
    // Поток доходит до дела: вышло каждое действие договора и каждая метрика, до которой он способен дойти.
    expect([...seen].sort()).toEqual([...EFFECTS, ...METRICS.map((name) => `metric ${name}`)].sort());
  });

  it('[Р1] страница спит урывками: ни одно поколение не называет того, чья секунда истекла к мигу вызова', () => {
    for (const seed of range(1, 200)) run(seed, seed % 3 === 0, 250, 3 + (seed % 6), { drowsy: true });
  });

  it('пересчёт только переменившегося неотличим от полного: те же действия, сроки и вид', () => {
    for (const seed of range(1, 120))
      run(seed, seed % 3 === 0, 300, 3 + (seed % 8), { compared: true, drowsy: seed % 4 === 0 });
    for (const seed of range(1, 60))
      run(seed, seed % 3 === 0, 300, 3 + (seed % 5), { compared: true, drowsy: true, stairs: true });
  });

  it('[Р3] двадцать тысяч враждебных входов большой встречи — быстрее пяти секунд', () => {
    const from = performance.now();
    // Своя строка в потоке иногда заканчивается: добираем новыми встречами, пока вход не станет двадцатитысячным.
    let left = 20_000;
    for (let seed = 3; left > 0; seed += 3) left -= run(seed, true, left, 90);
    expect(performance.now() - from).toBeLessThan(5000);
  });
});

describe('чат ждёт своих читателей (Р-212) — на случайных входах', { timeout: 60_000 }, () => {
  /** Настоящая машина и та, что читателей не ждёт, — на одном потоке; сроки ожидания подаются только настоящей. */
  function both(seed: number, rows: number, drowsy: boolean): { named: number; left: number; alone: number } {
    const config = { hasLink: seed % 2 === 0 };
    const h = harness(config);
    const plain = impatient(configOf(config));
    const stream = new Stream(seed, seed % 3 === 0, rows, h.now(), drowsy);
    const readers = new Readers();
    let alone = 0;
    for (let index = 0; index < 400 && h.machine.view().phase !== 'ended'; index++) {
      const input = stream.next();
      const wrong: string[] = [];
      for (;;) {
        const due = h.machine.deadline() ?? Infinity;
        if (due >= stream.at || due >= (plain.deadline() ?? Infinity)) break;
        alone++;
        const { readers: before } = h.machine.view();
        const extra = h.feed({ type: 'tick' }, due);
        if (extra.some(({ type }) => type !== 'view'))
          wrong.push(`the extra tick does ${JSON.stringify(extra)}`);
        // Причина кончилась сама, что бы ни молчало: дальше ждут уже другой, начавшейся позже, — или никого.
        const { readers: after } = h.machine.view();
        if (before === null || (after !== null && after <= before))
          wrong.push('the extra tick ends no reason');
        wrong.push(...readers.after(h, { type: 'tick' }, extra, due));
      }
      const was = h.machine.view();
      const effects = h.feed(input, stream.at);
      stream.observe(effects);
      const expected = plain.feed({ ...input, at: stream.at } as Input);
      wrong.push(...beyondReaders(was, h.machine, effects, plain, expected));
      wrong.push(...readers.after(h, input, effects, h.now()));
      if (wrong.length)
        throw new Error(`seed ${seed}, input ${index} ${JSON.stringify(input)}: ${wrong.join('; ')}`);
      h.log.length = h.timed.length = 0;
    }
    return { named: readers.named, left: readers.left, alone };
  }

  it('кто вошёл только что, того действующее поколение называет — или его ждут; действия модуля прежние', () => {
    const sum = { named: 0, left: 0, alone: 0 };
    for (const seed of range(1, 300)) {
      const one = both(seed, 3 + (seed % 8), seed % 4 === 0);
      for (const key of ['named', 'left', 'alone'] as const) sum[key] += one[key];
    }
    // Поток доходит до дела: и ждут, и дожидаются, и перестают ждать сами.
    expect(Math.min(sum.named, sum.left, sum.alone)).toBeGreaterThan(50);
  });
});

describe('чистота модуля', () => {
  const directory = import.meta.dirname;
  const sources = readdirSync(directory)
    .filter((name) => name.endsWith('.ts') && !name.endsWith('.test.ts') && name !== 'testing.ts')
    .map((name) => ({ name, text: readFileSync(join(directory, name), 'utf8') }));
  /** Код без комментариев. */
  const code = (text: string) => text.replaceAll(/\/\*[\s\S]*?\*\//g, '').replaceAll(/\/\/.*$/gm, '');

  it('ни часов, ни случайности, ни криптографии, ни асинхронности, ни вывода', () => {
    expect(sources.length).toBeGreaterThan(8);
    const banned =
      /\b(Date|performance|setTimeout|setInterval|queueMicrotask|crypto|async|await|Promise|console)\b|Math\.random/;
    for (const { name, text } of sources) expect(code(text).match(banned)?.[0], name).toBeUndefined();
  });

  it('импортирует только себя', () => {
    for (const { name, text } of sources) {
      const from = [...code(text).matchAll(/from '([^']+)'|import\('([^']+)'\)|import '([^']+)'/g)];
      for (const [, path] of from) expect(path, name).toMatch(/^\.\/[a-z0-9]+$/);
    }
  });

  it('наружу — машина, проверка договора, типы и константы', () => {
    expect(api.createMachine).toBeTypeOf('function');
    expect(api.ContractChecker).toBeTypeOf('function');
    expect(api).toMatchObject({ RCP_MAX: 64, LEAVE_MS: 1000, FRESH_REQUEST: 0xffff_ffff });
  });
});
