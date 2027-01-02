// @vitest-environment node
import { describe, expect, it } from 'vitest';
import {
  cardOf,
  type Harness,
  harness,
  helloOf,
  hidOf,
  keyOf,
  metrics,
  range,
  row,
  snapshotOf,
  started,
} from './testing';
import type { Effect, Ms } from './types';

/** Обещания договора оболочке (`types.ts`, пункты 1–11) — те, у которых проверка не стоит рядом с самим правилом. */

type Post = Extract<Effect, { type: 'post.key' }>;
const posts = (effects: Effect[]) => effects.filter((effect): effect is Post => effect.type === 'post.key');
const only = (effects: Effect[], ...types: Effect['type'][]) =>
  effects.filter(({ type }) => types.includes(type));
const socket = (connected: boolean) => ({ type: 'socket' as const, connected });
const tick = { type: 'tick' as const };
const restarted = { type: 'worker' as const, event: { kind: 'started' as const } };
const ok = (id: number) => ({ type: 'posted' as const, id, result: 'ok' as const });

/** Встреча, где поколение 1 подтверждено и всё успокоилось. */
function settled(inside: number[]): Harness {
  const h = started(inside);
  h.feed(ok(posts(h.log).at(-1)!.id));
  for (const n of inside) h.feed(keyOf(n, 1, { to: inside.filter((other) => other !== n) }));
  h.advance(10_000);
  h.log.length = h.timed.length = 0;
  return h;
}

describe('договор: свои секреты (1)', () => {
  it('шифратор переходит на поколение старше последнего построенного; выдают и продолжают — последнее', () => {
    const h = settled([1]);
    h.feed(snapshotOf(2, [1, 2]));
    h.feed(cardOf(2));
    h.advance(100);
    const [second] = posts(h.log);
    h.feed(ok(second!.id));
    h.feed(snapshotOf(3, [1, 2, 3]));
    h.feed(cardOf(3));
    // Переход на второе назначен, а построено уже третье — свежее, по просьбе.
    h.feed({ type: 'need', from: row(1), haveList: 2, haveKey: 0xffff_ffff, vias: [] });
    h.advance(150);
    expect(only(h.log, 'post.key', 'send.use')).toMatchObject([
      { type: 'post.key', g: 2, run: 1 },
      { type: 'post.key', g: 3 },
      { type: 'send.use', g: 2 },
    ]);
    h.take('post.key');
    h.feed({ type: 'need', from: row(1), haveList: 0, haveKey: 0, vias: [] });
    expect(h.take('post.reissue')).toEqual([{ type: 'post.reissue', g: 3, to: row(1) }]);
  });
});

describe('договор: view() и pinned() — на конец feed (2)', () => {
  it('придержанное отдано, а карточка строки с тех пор снята: pinned() это видит', () => {
    const h = settled([1]);
    h.feed(snapshotOf(2, [1, 2]));
    h.feed({ type: 'held', from: row(2), id: 7 });
    expect(h.feed(cardOf(2))).toContainEqual({ type: 'held.release', ids: [7] });
    expect(h.machine.pinned(row(2))).toEqual({ helloId: helloOf(2), hid: hidOf(2) });
    // Оболочка ещё проверяет подпись, а строки нет в снимках уже минуту: карточка откреплена (§3.1).
    h.feed(snapshotOf(3, [1]));
    h.advance(60_000);
    expect(h.machine.pinned(row(2))).toBeNull();
    // Кто не переспросил и проверил прежней карточкой, ничего этим не добился.
    expect(h.feed(keyOf(2, 1))).toEqual([]);
  });

  it('за один feed — уход и приём: действия по порядку, а view() — только итог', () => {
    const h = settled([1, 2]);
    h.feed(snapshotOf(2, [1, 2, 3]));
    h.feed(snapshotOf(3, [2, 3]));
    const effects = h.feed(cardOf(3), h.now() + 5000);
    expect(posts(effects).flatMap(({ list }) => list)).not.toContain(hidOf(1));
    expect(h.machine.view().rcp).toEqual([row(2), row(3)]);
    expect(only(effects, 'view')).toHaveLength(1);
    expect(effects.at(-1)).toEqual({ type: 'view' });
  });
});

describe('договор: снимок и сокет после обрыва (3)', () => {
  it('в любом порядке — тот же вид, те же сроки и те же поколения', () => {
    const ends = [
      [socket(true), snapshotOf(2, [2, 3])],
      [snapshotOf(2, [2, 3]), socket(true)],
    ].map((inputs) => {
      const h = settled([1, 2]);
      h.feed(socket(false));
      h.advance(3000);
      for (const input of inputs) h.feed(input);
      h.feed(cardOf(3));
      h.advance(5000);
      return { view: h.machine.view(), deadline: h.machine.deadline(), posts: posts(h.log) };
    });
    expect(ends[0]).toEqual(ends[1]);
    expect(ends[0]!.view.rcp).toEqual([row(2), row(3)]);
  });
});

describe('договор: возврат новой строкой (4)', () => {
  /** Через сколько после `last` машина вернулась новой строкой: ключей нет ни от кого, просят её об этом тут же. */
  const returned = (count: number, pause: Ms): Ms[] => {
    const last = harness().now() - pause;
    const h = started([1], { config: { rejoins: { count, lastAt: last } } });
    h.feed(keyOf(1, 1));
    h.feed(keyOf(1, 2, { mine: false }));
    h.advance(120_000);
    return h.timed.flatMap(({ at, effect }) => (effect.type === 'rejoin' ? [at - last] : []));
  };

  it('возврат по воле человека: счёт прежний, а пауза идёт от него', () => {
    expect(returned(0, 1000)).toEqual([30_000]);
    expect(returned(2, 1000)).toEqual([30_000]);
    expect(returned(3, 1000)).toEqual([]);
  });

  it('пауза давно прошла — ждать её не нужно', () => {
    const [after] = returned(0, 60_000);
    expect(after).toBeGreaterThan(60_000);
    expect(after).toBeLessThan(80_000);
  });
});

describe('договор: чат ждёт (5)', () => {
  it('hold верен только после tick: сам по себе вид о прошедшей секунде не узнаёт', () => {
    const h = settled([1, 2]);
    h.feed(snapshotOf(2, [2]));
    expect(h.machine.view().hold).toBe(false);
    // Миг ухода прошёл, а страницу никто не звал.
    const late = h.now() + 1040;
    expect(h.machine.view().hold).toBe(false);
    h.feed(tick, late);
    expect(h.machine.view().hold).toBe(true);
  });

  it('ядро молчит — ждать всё равно не дольше 3 с', () => {
    const h = settled([1, 2]);
    h.feed(snapshotOf(2, [2]));
    h.advance(1000);
    expect(h.machine.view().hold).toBe(true);
    h.advance(2999);
    expect(h.machine.view().hold).toBe(true);
    h.advance(1);
    expect(h.machine.view().hold).toBe(false);
  });
});

describe('договор: ответ ядра (6)', () => {
  it('поколение, построенное при оборванном сокете, модуль повторяет сам — и без сокета, и сразу после входа', () => {
    const h = settled([1]);
    h.feed(socket(false));
    const [fresh] = posts(h.feed(restarted));
    expect(fresh).toMatchObject({ g: 2, run: 2 });
    h.advance(20_000);
    const again = { type: 'post.again', id: fresh!.id };
    expect(h.take('post.again')[0]).toEqual(again);
    expect(h.feed(socket(true))).toContainEqual(again);
  });

  it('ответ о команде, которой не было или которую сменила новая, ничего не меняет', () => {
    const h = settled([1]);
    h.feed(restarted);
    const [fresh] = posts(h.log);
    for (const id of [fresh!.id - 1, fresh!.id + 1, 1000]) expect(h.feed(ok(id))).toEqual([]);
    expect(h.take('send.use')).toEqual([]);
  });
});

describe('договор: чужие байты машину не останавливают (7)', () => {
  it('негодное от участника, ядра и воркера — обычный вход: ни одного сбоя', () => {
    const h = settled([1, 2]);
    const far = range(1000, 1024).map(hidOf);
    const inputs: Parameters<Harness['feed']>[0][] = [
      keyOf(1, 2, { box: 'failed' }),
      keyOf(1, 3, { box: 'absent' }),
      keyOf(1, 0xffff_fffe, { run: 1, box: 'failed' }),
      keyOf(2, 9, { list: [...far, hidOf(9999)].sort() }),
      keyOf(9, 1),
      {
        type: 'need',
        from: row(2),
        haveList: 0xffff_fffe,
        haveKey: 0xffff_fffe,
        vias: [{ member: row(9), g: 7 }],
      },
      { type: 'ahead', from: row(1), g: 0xffff_fffe },
      { type: 'held', from: row(77), id: 1 },
      { type: 'cards', request: 99, ok: false },
      { type: 'posted', id: 99, result: 'rejected' },
      { type: 'card', card: { member: row(1), helloId: helloOf(8), hid: hidOf(8), linked: true, name: '' } },
      { type: 'approve', member: row(88) },
      { type: 'gap' },
      { type: 'worker', event: { kind: 'first-open', from: row(9), g: 9, openedAt: h.now() + 1e6 } },
      { type: 'worker', event: { kind: 'exhausted', from: row(9), g: 9 } },
      { type: 'worker', event: { kind: 'no-key', from: row(9), kid: 255 } },
      { type: 'worker', event: { kind: 'counter', g: 77 } },
    ];
    for (const input of inputs) h.feed(input);
    h.advance(1000);
    expect(h.machine.view()).toMatchObject({ phase: 'running', publish: true, rcp: [row(1), row(2)] });
    expect(metrics(h.log).filter((name) => name.startsWith('fault'))).toEqual([]);
  });
});

describe('договор: время (8)', () => {
  it('скачок вперёд назад не берётся: сроки стоят, пока настоящее время его не догонит', () => {
    const h = settled([1, 2]);
    const real = h.now();
    h.feed(tick, real + 3_600_000);
    h.log.length = 0;
    expect(metrics(h.feed(snapshotOf(2, [2]), real + 100))).toEqual(['clock_back']);
    h.feed(tick, real + 60_000);
    expect(h.machine.view().rcp).toEqual([row(1), row(2)]);
    expect(posts(h.log)).toEqual([]);
    h.feed(tick, real + 3_601_000);
    expect(h.machine.view().rcp).toEqual([row(2)]);
  });
});

describe('договор: незнакомая запись (9)', () => {
  it('пять секунд — от первого взгляда на запись; новое тело их не начинает заново', () => {
    const h = settled([1]);
    const from = h.now();
    h.feed(keyOf(1, 2, { run: 1, to: [9] }));
    h.advance(3000);
    h.feed(keyOf(1, 3, { run: 1, to: [9] }));
    const silent = h.take('receive.set').map(({ g, silentAt }) => [g, silentAt! - from]);
    expect(silent.length).toBeGreaterThan(1);
    expect(new Set(silent.filter(([g]) => g! > 1).map(([, after]) => after))).toEqual(new Set([5000]));
    h.advance(1999);
    expect(h.machine.view().warnings).toEqual([]);
    h.advance(1);
    expect(h.machine.view().warnings).toMatchObject([{ sender: row(1), hid: hidOf(9), reason: 'unknown' }]);
  });

  it('строка вошла и ушла на глазах: карточку видели — срок её записи идёт с ухода, не видели — с первого взгляда', () => {
    for (const [known, left] of [
      [true, 0],
      [false, 5000],
    ] as const) {
      const h = settled([1]);
      h.feed(snapshotOf(2, [1, 9]));
      if (known) h.feed(cardOf(9));
      h.feed(snapshotOf(3, [1]));
      // Секунда ухода — и ещё пять: у известной записи срок вышел раньше, чем её назвали.
      h.advance(6000);
      h.take('receive.set');
      const from = h.now();
      h.feed(keyOf(1, 2, { run: 1, to: [9] }));
      const silent = h.take('receive.set').find(({ g }) => g === 2)!;
      expect(silent.silentAt! - from, `known: ${known}`).toBe(left);
    }
  });
});

describe('договор: ключевой кадр (10)', () => {
  it('просьба, попавшая в паузу, пропала, а не отложена', () => {
    const h = settled([1]);
    for (const [seq, n] of [
      [2, 2],
      [3, 3],
    ] as const) {
      h.feed(snapshotOf(seq, range(1, n)));
      h.feed(cardOf(n));
      h.advance(500);
      h.feed(ok(posts(h.log).at(-1)!.id));
      h.advance(150);
    }
    h.advance(10_000);
    expect(h.take('send.use')).toEqual([
      { type: 'send.use', g: 2, keyFrame: true },
      { type: 'send.use', g: 3, keyFrame: false },
    ]);
  });
});
