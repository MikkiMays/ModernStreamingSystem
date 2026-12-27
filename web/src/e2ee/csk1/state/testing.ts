import { ContractChecker } from './contract';
import { createMachine } from './machine';
import type { CardFact, Config, Effect, HelloId, Hid, Input, Machine, Member, Ms } from './types';

/** Только для тестов: хозяин машины на виртуальных часах. */

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;
/** Вход без мига: миг ставит помощник. */
export type Fact = DistributiveOmit<Input, 'at'>;

export interface Harness {
  machine: Machine;
  now(): Ms;
  /** Подать вход в текущий миг (или в миг `at`); действия копятся в `log`, нарушение договора роняет тест. */
  feed(input: Fact, at?: Ms): Effect[];
  /** Идеальный хозяин: `tick` в каждый `deadline()` до мига `now() + ms` включительно. */
  advance(ms: number): Effect[];
  log: Effect[];
  /** Все действия с начала — с мигом `feed`, который их вернул; `take` их не забирает. */
  timed: { at: Ms; effect: Effect }[];
  /** Забрать накопленные действия вида. */
  take<T extends Effect['type']>(type: T): Extract<Effect, { type: T }>[];
}

export const ME = 'row-me';
export const MY_HID = 'hid-me';
export const START: Ms = 1_000_000;

export const configOf = (changes: Partial<Config> = {}): Config => ({
  me: ME,
  hid: MY_HID,
  helloId: 'hello-me',
  hasLink: true,
  rejoins: { count: 0, lastAt: null },
  ...changes,
});

export function harness(config: Partial<Config> = {}): Harness {
  const full = configOf(config);
  const machine = createMachine(full);
  const checker = new ContractChecker(full);
  const log: Effect[] = [];
  const timed: Harness['timed'] = [];
  let now = START;

  const feed = (input: Fact, at: Ms = now): Effect[] => {
    now = Math.max(now, at);
    const whole = { ...input, at } as Input;
    const effects = machine.feed(whole);
    const broken = checker.step(whole, effects, machine.view());
    if (broken.length)
      throw new Error(`contract: ${broken.map(({ rule, detail }) => `${rule} ${detail}`).join('; ')}`);
    // Закрытая остановка без просьбы — ошибка модуля, а не исход: тест обязан её назвать.
    if (
      input.type !== 'fault' &&
      effects.some((effect) => effect.type === 'metric' && effect.name === 'fault')
    )
      throw new Error(`machine failed: ${JSON.stringify(machine.debug())}`);
    log.push(...effects);
    for (const effect of effects) timed.push({ at: now, effect });
    return effects;
  };

  return {
    machine,
    now: () => now,
    feed,
    log,
    timed,
    advance(ms) {
      const until = now + ms;
      const effects: Effect[] = [];
      for (let due = machine.deadline(); due !== null && due <= until; due = machine.deadline()) {
        effects.push(...feed({ type: 'tick' }, due));
        const next = machine.deadline();
        if (next !== null && next <= due) throw new Error(`deadline ${next} did not move after ${due}`);
      }
      now = until;
      return effects;
    },
    take(type) {
      const taken = log.filter((effect) => effect.type === type);
      const left = log.filter((effect) => effect.type !== type);
      log.splice(0, log.length, ...left);
      return taken as never;
    },
  };
}

/** Строка, её `hid` и `helloId` по номеру: порядок строк и записей совпадает с порядком номеров. */
export const row = (n: number): Member => `row-${String(n).padStart(5, '0')}`;
export const hidOf = (n: number): Hid => `hid-${String(n).padStart(5, '0')}`;
export const helloOf = (n: number): HelloId => `hello-${String(n).padStart(5, '0')}`;

export function cardOf(n: number, changes: Partial<CardFact> = {}): Fact {
  return {
    type: 'card',
    card: { member: row(n), helloId: helloOf(n), hid: hidOf(n), linked: true, name: `name-${n}`, ...changes },
  };
}

/** Снимок: строки `inside` внутри, `door` — у двери; своя строка внутри, если не сказано иное. */
export function snapshotOf(
  seq: number,
  inside: number[],
  { door = [], self = 'inside', telegram = false }: SnapshotOptions = {},
): Fact {
  const rows = [
    ...inside.map((n) => ({ member: row(n), inside: true })),
    ...door.map((n) => ({ member: row(n), inside: false })),
  ];
  if (self !== 'absent') rows.push({ member: ME, inside: self === 'inside' });
  return { type: 'snapshot', seq, rows, telegram };
}
export interface SnapshotOptions {
  door?: number[];
  self?: 'inside' | 'door' | 'absent';
  telegram?: boolean;
}

/** Метрики по именам, в порядке выхода; причина — через двоеточие. */
export const metrics = (effects: Effect[]): string[] =>
  effects.flatMap((effect) =>
    effect.type === 'metric' ? [effect.reason ? `${effect.name}:${effect.reason}` : effect.name] : [],
  );

/** Когда выходили действия вида: миллисекунды от начала. */
export const timesOf = (h: Harness, type: Effect['type'], from: Ms = START): Ms[] =>
  h.timed.filter(({ effect }) => effect.type === type).map(({ at }) => at - from);

export const range = (from: number, count: number): number[] =>
  Array.from({ length: count }, (_, index) => from + index);

/** Сообщение `key` от строки `n`: список — строки `to` и, если не сказано иное, я; мой пакет открылся. */
export function keyOf(
  n: number,
  g: number,
  {
    run = g,
    to = [],
    mine = true,
    box = mine ? 'opened' : 'absent',
    hash = `hash-${n}-${g}`,
    ...rest
  }: KeyOptions = {},
): Fact {
  const list = [...to.map(hidOf), ...(mine ? [MY_HID] : [])].sort();
  return { type: 'key', from: row(n), helloId: helloOf(n), g, run, list, hash, box, ...rest };
}
export interface KeyOptions extends Partial<Omit<Extract<Input, { type: 'key' }>, 'type' | 'at'>> {
  to?: number[];
  mine?: boolean;
}

/** Довести машину до старта: внутри я и строки `inside`, карточки `cards` закреплены, сокет подключён. */
export function started(
  inside: number[] = [],
  {
    config = {},
    cards = inside,
    linked = true,
    telegram = false,
  }: { config?: Partial<Config>; cards?: number[]; linked?: boolean; telegram?: boolean } = {},
): Harness {
  const h = harness(config);
  h.feed({ type: 'socket', connected: true });
  h.feed(snapshotOf(1, inside, { telegram }));
  for (const n of cards) h.feed(cardOf(n, { linked }));
  h.feed({ type: 'cards', request: 1, ok: true });
  h.feed({ type: 'armed' });
  return h;
}
