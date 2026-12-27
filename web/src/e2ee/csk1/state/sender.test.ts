// @vitest-environment node
import { describe, expect, it } from 'vitest';
import {
  cardOf,
  type Harness,
  harness,
  hidOf,
  ME,
  metrics,
  range,
  row,
  snapshotOf,
  START,
  started,
  timesOf,
} from './testing';
import type { Effect } from './types';

type Post = Extract<Effect, { type: 'post.key' }>;

const FRESH = 0xffff_ffff;
const posted = (id: number, result: 'ok' | 'rate' | 'rejected' = 'ok') => ({
  type: 'posted' as const,
  id,
  result,
});
const need = (n: number, haveList = 0, haveKey = 0) => ({
  type: 'need' as const,
  from: row(n),
  haveList,
  haveKey,
  vias: [],
});
const socket = (connected: boolean) => ({ type: 'socket' as const, connected });
const worker = (kind: 'started') => ({ type: 'worker' as const, event: { kind } });
const counter = (g: number) => ({ type: 'worker' as const, event: { kind: 'counter' as const, g } });

/** Все построенные поколения с мигом постройки — от начала (или от `from`). */
const built = (h: Harness, from = START) =>
  h.timed.flatMap(({ at, effect }) =>
    effect.type === 'post.key' ? [{ at: at - from, g: effect.g, run: effect.run, list: effect.list }] : [],
  );
const last = (h: Harness): Post => h.timed.map(({ effect }) => effect).findLast(isPost)!;
const isPost = (effect: Effect): effect is Post => effect.type === 'post.key';
const uses = (h: Harness, from = START) =>
  h.timed.flatMap(({ at, effect }) => (effect.type === 'send.use' ? [[at - from, effect.g]] : []));
const hids = (...numbers: number[]) => numbers.map(hidOf);
const rows = (...numbers: number[]) => numbers.map(row);

/** Встреча, где всё подтверждено: поколение 1 разослано строкам `inside`, с его постройки прошло 10 с. */
function settled(inside: number[]): Harness {
  const h = started(inside);
  h.feed(posted(last(h).id));
  h.advance(10_000);
  return h;
}
/** Строка вошла и стала получателем. */
function join(h: Harness, seq: number, inside: number[], n: number): void {
  h.feed(snapshotOf(seq, inside));
  h.feed(cardOf(n));
}
/** Строк не стало в снимке; возвращает миг, когда их уход будет увиден. */
function leave(h: Harness, seq: number, inside: number[]): number {
  h.feed(snapshotOf(seq, inside));
  return h.now() + 1000;
}

describe('отправитель: старт (§7.1)', () => {
  it('ждёт карточку строки у ядра, себя внутри и ответ на чтение карточек', () => {
    const phase = ({ machine }: Harness) => machine.view().phase;
    const h = harness();
    h.feed(snapshotOf(1, [1], { self: 'door' }));
    h.feed({ type: 'armed' });
    expect(phase(h)).toBe('idle');
    h.feed(snapshotOf(2, [1]));
    expect(phase(h)).toBe('idle');
    expect(h.machine.view()).toMatchObject({ publish: false, send: null });
    h.feed({ type: 'cards', request: 1, ok: false });
    expect(phase(h)).toBe('idle');
    // Карточки строки 1 в ответе не оказалось — её не ждут.
    h.feed({ type: 'cards', request: 1, ok: true });
    expect(phase(h)).toBe('running');

    const unarmed = harness();
    unarmed.feed(snapshotOf(1, []));
    unarmed.advance(60_000);
    expect(phase(unarmed)).toBe('idle');
    unarmed.feed({ type: 'armed' });
    expect(phase(unarmed)).toBe('running');
  });

  it('карточки всех, кто внутри, уже закреплены — чтения не ждёт', () => {
    const h = harness();
    h.feed(cardOf(1));
    h.feed({ type: 'armed' });
    h.feed(snapshotOf(1, [1]));
    expect(h.machine.view()).toMatchObject({ phase: 'running', rcp: rows(1) });
  });

  it('порядок действий: поколение 1 всем получателям, шифратор на нём сразу, публикация', () => {
    const h = harness();
    for (const n of [1, 2]) h.feed(cardOf(n));
    h.feed(snapshotOf(1, [1, 2]));
    expect(h.feed({ type: 'armed' })).toEqual([
      { type: 'post.key', id: 1, g: 1, run: 1, list: hids(1, 2), boxes: rows(1, 2) },
      { type: 'send.use', g: 1, keyFrame: false },
      { type: 'publish', allowed: true },
      { type: 'view' },
    ]);
    expect(h.machine.view()).toMatchObject({
      publish: true,
      send: { built: 1, active: 1, run: 1 },
      hold: false,
    });
  });

  it('пустой Rcp: поколение только создано, повторов нет; первый получатель — продолженное с run = 1', () => {
    const h = started();
    expect(last(h)).toMatchObject({ g: 1, run: 1, list: [], boxes: [] });
    h.advance(60_000);
    expect(h.take('post.again')).toEqual([]);
    join(h, 2, [1], 1);
    h.advance(100);
    expect(last(h)).toMatchObject({ g: 2, run: 1, list: hids(1), boxes: rows(1) });
  });
});

describe('отправитель: приём нового получателя (§7.2, §7.4)', () => {
  it('продолженное через 100 мс, пакет — только новому, переход — через 150 мс после подтверждения', () => {
    const h = settled([1]);
    const at = h.now();
    join(h, 2, [1, 2], 2);
    h.advance(99);
    expect(last(h).g).toBe(1);
    h.advance(1);
    expect(last(h)).toMatchObject({ g: 2, run: 1, list: hids(1, 2), boxes: rows(2) });
    h.advance(40);
    h.feed(posted(last(h).id));
    h.advance(10_000);
    expect(uses(h, at).slice(1)).toEqual([[290, 2]]);
    expect(h.take('send.use').at(-1)).toEqual({ type: 'send.use', g: 2, keyFrame: true });
    expect(h.machine.view().send).toEqual({ built: 2, active: 2, run: 1 });
  });

  it('без подтверждения перехода нет и через минуту', () => {
    const h = settled([1]);
    join(h, 2, [1, 2], 2);
    h.advance(60_000);
    expect(uses(h)).toEqual([[0, 1]]);
    expect(h.take('send.expire')).toEqual([]);
  });

  it('за последние 2 с поколение уже менялось — ждёт 500 мс; трое за 80 мс — одно поколение', () => {
    const h = settled([1]);
    const at = h.now();
    join(h, 2, [1, 2], 2);
    h.advance(100);
    h.feed(posted(last(h).id));
    h.advance(900);
    join(h, 3, [1, 2, 3], 3);
    h.advance(1000);
    h.feed(posted(last(h).id));
    h.advance(3000);
    for (const n of [4, 5, 6]) {
      join(h, n, [1, 2, 3, 4, 5, 6], n);
      h.advance(40);
    }
    h.advance(1000);
    expect(built(h, at).slice(1)).toEqual([
      { at: 100, g: 2, run: 1, list: hids(1, 2) },
      { at: 1500, g: 3, run: 1, list: hids(1, 2, 3) },
      { at: 5100, g: 4, run: 1, list: hids(1, 2, 3, 4, 5, 6) },
    ]);
    expect(last(h).boxes).toEqual(rows(4, 5, 6));
  });

  it('первое поколение — тоже постройка: вошедший сразу после старта ждёт 500 мс', () => {
    const h = started([1]);
    h.feed(posted(last(h).id));
    h.advance(1000);
    join(h, 2, [1, 2], 2);
    h.advance(5000);
    expect(built(h).map(({ at }) => at)).toEqual([0, 1500]);
  });

  it('пока прежняя смена не подтверждена, приём ждёт — и строится в миг подтверждения', () => {
    const h = settled([1]);
    const at = h.now();
    join(h, 2, [1, 2], 2);
    h.advance(100);
    const { id } = last(h);
    h.advance(3000);
    join(h, 3, [1, 2, 3], 3);
    join(h, 4, [1, 2, 3, 4], 4);
    h.advance(5000);
    expect(last(h).g).toBe(2);
    h.feed(posted(id));
    expect(last(h)).toMatchObject({ g: 3, run: 1, list: hids(1, 2, 3, 4), boxes: rows(3, 4) });
    // Назначенный переход на поколение 2 следующая постройка не отменила.
    h.advance(150);
    expect(uses(h, at).slice(1)).toEqual([[8250, 2]]);
  });

  it('ключевой кадр — только ради новых в списке и не чаще раза в секунду', () => {
    const h = settled([1]);
    const seen: boolean[] = [];
    const confirm = () => {
      h.feed(posted(last(h).id));
      h.advance(150);
      seen.push(h.take('send.use').at(-1)!.keyFrame);
    };
    join(h, 2, [1, 2], 2);
    h.advance(100);
    confirm();
    join(h, 3, [1, 2, 3], 3);
    h.advance(500);
    confirm();
    h.advance(5000);
    h.feed(worker('started'));
    confirm();
    join(h, 4, [1, 2, 3, 4], 4);
    h.advance(500);
    confirm();
    // Второй переход — через 650 мс после первого запроса кадра.
    expect(seen).toEqual([true, false, false, true]);
  });
});

describe('отправитель: уход получателя (§7.3, §7.4)', () => {
  it('свежее через 100 мс, пакеты всем оставшимся, срок старых ключей — со снимком и в миг ухода', () => {
    const h = settled([1, 2, 3]);
    const at = leave(h, 2, [2, 3]);
    h.advance(999);
    expect(h.take('send.expire')).toEqual([{ type: 'send.expire', upTo: 1, at: at + 3000 }]);
    expect(h.machine.view().hold).toBe(false);
    h.advance(1);
    expect(h.take('send.expire')).toEqual([{ type: 'send.expire', upTo: 1, at: at + 3000 }]);
    expect(h.machine.view()).toMatchObject({ rcp: rows(2, 3), hold: true });
    h.advance(100);
    expect(last(h)).toMatchObject({ g: 2, run: 2, list: hids(2, 3), boxes: rows(2, 3) });
    h.feed(posted(last(h).id));
    h.advance(149);
    expect(h.machine.view().hold).toBe(true);
    h.advance(1);
    expect(h.machine.view()).toMatchObject({ hold: false, send: { built: 2, active: 2, run: 2 } });
    // Ушедшего нет и дальше.
    join(h, 3, [2, 3, 4], 4);
    h.advance(1000);
    expect(last(h)).toMatchObject({ g: 3, run: 2, list: hids(2, 3, 4), boxes: rows(4) });
  });

  it('[Р1] хозяин опоздал на 2 с — срок старых ключей и предел перехода те же', () => {
    const h = settled([1, 2]);
    const at = leave(h, 2, [2]);
    h.take('send.expire');
    h.feed({ type: 'tick' }, at + 2000);
    expect(h.take('send.expire')).toEqual([{ type: 'send.expire', upTo: 1, at: at + 3000 }]);
    expect(last(h)).toMatchObject({ g: 2, run: 2, list: hids(2) });
    h.advance(1000);
    expect(uses(h, at)).toEqual([
      [START - at, 1],
      [3000, 2],
    ]);
  });

  it('ядро молчит — переход по пределу ровно через 3 с после увиденного ухода; позднее «да» назад не ведёт', () => {
    const h = settled([1, 2]);
    const at = leave(h, 2, [2]);
    h.advance(10_000);
    expect(uses(h, at).slice(1)).toEqual([[3000, 2]]);
    h.feed(posted(last(h).id));
    h.advance(1000);
    expect(uses(h, at).slice(1)).toEqual([[3000, 2]]);
  });

  it('[Р5] два ухода через 250 мс — одно свежее через 300 мс после первого', () => {
    const h = settled([1, 2, 3]);
    const at = leave(h, 2, [2, 3]);
    h.advance(250);
    leave(h, 3, [3]);
    h.advance(10_000);
    expect(built(h, at).slice(1)).toEqual([{ at: 300, g: 2, run: 2, list: hids(3) }]);
    expect(uses(h, at).slice(1)).toEqual([[3000, 2]]);
    // Каждый предел — дважды: со снимком и в миг ухода.
    const expire = (ms: number) => ({ type: 'send.expire', upTo: 1, at: ms });
    expect(h.take('send.expire')).toEqual([at + 3000, at + 3250, at + 3000, at + 3250].map(expire));
  });

  it('[Р5] ожидаемый уход не случился: строка вернулась — свежее сразу, одно за оба', () => {
    const h = settled([1, 2, 3]);
    const at = leave(h, 2, [2, 3]);
    h.advance(250);
    leave(h, 3, [3]);
    h.advance(900);
    h.feed(snapshotOf(4, [2, 3]));
    h.advance(10_000);
    expect(built(h, at).slice(1)).toEqual([{ at: 150, g: 2, run: 2, list: hids(2, 3) }]);
    expect(uses(h, at).slice(1)).toEqual([[3000, 2]]);
  });

  it('[Р5] два ухода через 350 мс — два свежих, по пределу первого шифратор сразу на втором', () => {
    const h = settled([1, 2, 3]);
    const at = leave(h, 2, [2, 3]);
    h.advance(350);
    leave(h, 3, [3]);
    h.advance(10_000);
    expect(built(h, at).slice(1)).toEqual([
      { at: 100, g: 2, run: 2, list: hids(2, 3) },
      { at: 450, g: 3, run: 3, list: hids(3) },
    ]);
    expect(uses(h, at).slice(1)).toEqual([[3000, 3]]);
  });

  it('[Р5] уход при неподтверждённом приёме: свежее заменяет, новичок получает пакет, старое «да» — ничто', () => {
    const h = settled([1, 2]);
    h.feed(snapshotOf(2, [2, 3]));
    h.advance(500);
    h.feed(cardOf(3));
    h.advance(100);
    const { id } = last(h);
    expect(last(h)).toMatchObject({ g: 2, run: 1, boxes: rows(3) });
    h.advance(500);
    expect(last(h)).toMatchObject({ g: 3, run: 3, list: hids(2, 3), boxes: rows(2, 3) });
    h.take('post.again');
    expect(h.feed(posted(id))).toEqual([]);
    expect(h.feed(posted(id, 'rejected'))).toEqual([]);
    h.advance(1000);
    expect(uses(h)).toEqual([[0, 1]]);
    // Повторяется только свежая команда.
    expect(new Set(h.take('post.again').map((again) => again.id))).toEqual(new Set([last(h).id]));
  });

  it('[Р5] уход и приём в один миг — одно свежее с новичком', () => {
    const h = settled([1, 2]);
    const at = leave(h, 2, [2, 3]);
    h.advance(900);
    // Срок приёма истекает в тот же миг, что и секунда ухода.
    h.feed(cardOf(3));
    h.advance(10_000);
    expect(built(h, at).slice(1)).toEqual([{ at: 100, g: 2, run: 2, list: hids(2, 3) }]);
    expect(last(h).boxes).toEqual(rows(2, 3));
  });

  it('[Р5] уход через 50 мс после подтверждения приёма: сперва продолженное, потом свежее', () => {
    const h = settled([1, 2]);
    const at = leave(h, 2, [2, 3]);
    h.advance(800);
    h.feed(cardOf(3));
    h.advance(150);
    h.feed(posted(last(h).id));
    h.advance(150);
    expect(built(h, at).slice(1)).toEqual([
      { at: -100, g: 2, run: 1, list: hids(1, 2, 3) },
      { at: 100, g: 3, run: 3, list: hids(2, 3) },
    ]);
    h.advance(50);
    h.feed(posted(last(h).id));
    h.advance(5000);
    expect(uses(h, at).slice(1)).toEqual([
      [100, 2],
      [300, 3],
    ]);
  });

  it('[Р1] страница проспала две секунды ухода — одно свежее, без обоих ушедших', () => {
    const h = settled([1, 2, 3]);
    const at = leave(h, 2, [1, 3]);
    h.advance(600);
    h.feed(snapshotOf(3, [1]));
    h.feed({ type: 'tick' }, at + 3000);
    expect(built(h, at).slice(1)).toEqual([{ at: 3000, g: 2, run: 2, list: hids(1) }]);
    // Предел перехода — от первого ухода, хотя построено позже.
    expect(uses(h, at).slice(1)).toEqual([[3000, 2]]);
  });

  it('[Р1] новичок пробыл внутри 50 мс, а страница проспала и приём, и его уход — ни одного пакета ему', () => {
    const h = settled([1]);
    join(h, 2, [1, 2], 2);
    const at = leave(h, 3, [1]) + 0;
    h.feed({ type: 'tick' }, at + 950);
    expect(built(h, at).slice(1)).toEqual([{ at: 950, g: 2, run: 2, list: hids(1) }]);
  });

  it('[Р1] отказ ядра, а страница проспала и свежее по отказу, и уход — ушедший не назван', () => {
    const h = settled([1, 2]);
    h.feed(worker('started'));
    h.feed(posted(last(h).id, 'rejected'));
    h.advance(1500);
    const at = leave(h, 2, [1]);
    h.feed({ type: 'tick' }, at + 500);
    expect(built(h, at).slice(2)).toEqual([{ at: 500, g: 3, run: 3, list: hids(1) }]);
  });

  it('[Р1] срок свежего по отказу и конец секунды ухода — в один миг: ушедший не назван и вовремя пришедшей страницей', () => {
    const h = settled([1, 2]);
    h.feed(worker('started'));
    h.feed(posted(last(h).id, 'rejected'));
    // Свежее по отказу назначено раньше ухода, поэтому при равных сроках и сработало бы раньше.
    h.advance(1000);
    const at = leave(h, 2, [1]);
    h.advance(1000);
    expect(built(h, at).slice(2)).toEqual([]);
    h.advance(100);
    expect(built(h, at).slice(2)).toEqual([{ at: 100, g: 3, run: 3, list: hids(1) }]);
  });

  it('последний получатель ушёл — поколение без сообщения и переход сразу, повторов нет', () => {
    const h = settled([1]);
    const at = leave(h, 2, []);
    h.advance(10_000);
    expect(last(h)).toMatchObject({ g: 2, run: 2, list: [], boxes: [] });
    expect(uses(h, at).slice(1)).toEqual([[100, 2]]);
    expect(h.take('post.again')).toEqual([]);
    expect(h.machine.view().hold).toBe(false);
  });

  it('уход строки не из Rcp поколения не меняет', () => {
    const h = settled([1]);
    h.feed(snapshotOf(2, [1, 2]));
    h.feed(cardOf(2, { linked: false }));
    leave(h, 3, [1]);
    h.advance(10_000);
    expect(built(h)).toHaveLength(1);
    expect(h.take('send.expire')).toEqual([]);
  });

  it('вошедший, пока копятся уходы, входит в то же свежее, и отдельного приёма после него нет', () => {
    const h = settled([1, 2]);
    const at = leave(h, 2, [2, 3]);
    h.advance(1050);
    h.feed(cardOf(3));
    h.advance(50);
    h.feed(posted(last(h).id));
    h.advance(5000);
    expect(built(h, at).slice(1)).toEqual([{ at: 100, g: 2, run: 2, list: hids(2, 3) }]);
  });
});

describe('отправитель: предел уходит воркеру со снимком (§12)', () => {
  const expires = (effects: Effect[]) => effects.filter(({ type }) => type === 'send.expire');

  it('получателей нет в снимке — предел прежних поколений сразу, один на снимок', () => {
    const h = settled([1, 2, 3]);
    h.feed(snapshotOf(2, [3, 4]));
    expect(expires(h.feed(snapshotOf(3, [3])))).toEqual([]);
    expect(h.take('send.expire')).toEqual([{ type: 'send.expire', upTo: 1, at: h.now() + 4000 }]);
    // Секунда уже идёт: повтор снимка её не сдвигает.
    h.advance(500);
    expect(expires(h.feed(snapshotOf(4, [3])))).toEqual([]);
    // Оба ушли в один миг — и в миг ухода предел тоже один.
    h.advance(500);
    expect(h.take('send.expire')).toEqual([{ type: 'send.expire', upTo: 1, at: h.now() + 3000 }]);
  });

  it('пропал тот, кто не получатель, — предела нет', () => {
    const h = settled([1]);
    h.feed(snapshotOf(2, [1, 2]));
    h.feed(snapshotOf(3, [1]));
    h.advance(2000);
    expect(h.take('send.expire')).toEqual([]);
  });

  it('поколение, построенное, пока у кого-то из списка идёт секунда, выходит сразу с пределом — по ранней из секунд', () => {
    const h = settled([1, 2, 3]);
    h.feed(snapshotOf(2, [2, 3]));
    h.advance(300);
    h.feed(snapshotOf(3, [3, 4]));
    h.advance(100);
    h.feed(cardOf(4));
    h.take('send.expire');
    h.advance(99);
    expect(built(h)).toHaveLength(1);
    h.advance(1);
    const effects = h.timed.slice(-3).map(({ effect }) => effect);
    expect(effects.slice(0, 2)).toEqual([
      expect.objectContaining({ type: 'post.key', g: 2, run: 1, list: hids(1, 2, 3, 4) }),
      { type: 'send.expire', upTo: 2, at: h.now() + 500 + 3000 },
    ]);
  });

  it('строка вернулась в пределах секунды — свежее сразу: предел прежнего не отзывается', () => {
    const h = settled([1, 2, 3]);
    h.feed(snapshotOf(2, [3]));
    const from = h.now();
    h.advance(900);
    h.feed(snapshotOf(3, [1, 2, 3]));
    expect(built(h, from).slice(1)).toEqual([{ at: 900, g: 2, run: 2, list: hids(1, 2, 3) }]);
    expect(h.machine.view().hold).toBe(false);
    // Ядро молчит: переход по обычному пределу свежего — раньше, чем умрёт прежнее.
    h.advance(10_000);
    expect(uses(h, from).slice(1)).toEqual([[3900, 2]]);
    expect(built(h, from)).toHaveLength(2);
    expect(h.take('send.expire')).toEqual([{ type: 'send.expire', upTo: 1, at: from + 4000 }]);
  });

  it('один вернулся, у другого секунда идёт: свежее — с его пределом, а вернётся и он — ещё одно', () => {
    const h = settled([1, 2, 3]);
    h.feed(snapshotOf(2, [2, 3]));
    h.advance(500);
    h.feed(snapshotOf(3, [1, 3]));
    const at = h.now() + 4000;
    expect(last(h)).toMatchObject({ g: 2, run: 2, list: hids(1, 2, 3) });
    expect(h.take('send.expire').slice(-1)).toEqual([{ type: 'send.expire', upTo: 2, at }]);
    h.advance(500);
    h.feed(snapshotOf(4, [1, 2, 3]));
    expect(last(h)).toMatchObject({ g: 3, run: 3, list: hids(1, 2, 3) });
    expect(h.take('send.expire')).toEqual([]);
  });

  it('вернулась та, что получателем не была, — нового поколения нет', () => {
    const h = settled([1]);
    h.feed(snapshotOf(2, [1, 2]));
    h.feed(snapshotOf(3, [1]));
    h.advance(300);
    h.feed(snapshotOf(4, [1, 2]));
    h.advance(3000);
    expect(built(h)).toHaveLength(1);
  });
});

describe('отправитель: подтверждение и повторы (§7.4)', () => {
  it('ядро молчит: первый повтор через 1,5 круга, потом 1 с, 2 с и дальше раз в 2 с — теми же байтами', () => {
    const h = started([1]);
    h.advance(8000);
    expect(timesOf(h, 'post.again')).toEqual([450, 1450, 3450, 5450, 7450]);
    expect(new Set(h.take('post.again').map(({ id }) => id))).toEqual(new Set([last(h).id]));
    // Отказ по частоте — то же, что отсутствие ответа.
    h.feed(posted(last(h).id, 'rate'));
    h.advance(2000);
    expect(h.take('post.again')).toHaveLength(1);
    h.feed(posted(last(h).id));
    h.advance(10_000);
    expect(h.take('post.again')).toEqual([]);
  });

  it('круг сглажен; меньше 300 мс первый повтор не бывает; замер — только у команды без повтора', () => {
    let round = 300;
    const learn = (sample: number) => (round = (7 * round) / 8 + sample / 8);
    const h = started([1]);
    h.advance(10);
    h.feed(posted(last(h).id));
    learn(10);
    const next = () => {
      h.advance(5000);
      h.feed(worker('started'));
      return h.now();
    };
    const firstRepeat = (at: number) => {
      h.advance(20_000);
      const [first] = timesOf(h, 'post.again', at).filter((time) => time > 0);
      h.feed(posted(last(h).id));
      return first;
    };
    // Команда ушла дважды: на какую отправку ответ — не узнать, круг прежний.
    expect(firstRepeat(next())).toBeCloseTo(1.5 * round);
    expect(firstRepeat(next())).toBeCloseTo(1.5 * round);
    for (let step = 0; step < 40; step++) {
      next();
      h.advance(20);
      h.feed(posted(last(h).id));
      learn(20);
    }
    expect(round).toBeLessThan(200);
    expect(firstRepeat(next())).toBe(300);
    while (round < 800) {
      next();
      const sample = Math.floor(Math.max(300, 1.5 * round)) - 1;
      h.advance(sample);
      h.feed(posted(last(h).id));
      learn(sample);
    }
    expect(firstRepeat(next())).toBeCloseTo(1.5 * round);
  });

  it('сокет оборван — повторы идут по тому же расписанию: команду довезёт запрос (Р-198)', () => {
    const repeats = (cut: boolean) => {
      const h = settled([1]);
      join(h, 2, [1, 2], 2);
      h.advance(100);
      const at = h.now();
      if (cut) h.feed(socket(false));
      h.advance(9000);
      return timesOf(h, 'post.again', at);
    };
    // Подтверждение поколения 1 пришло тем же мигом: круг — 262,5 мс.
    expect(repeats(true)).toEqual([393.75, 1393.75, 3393.75, 5393.75, 7393.75]);
    expect(repeats(true)).toEqual(repeats(false));
  });

  it('без сокета команда подтверждена — повторы кончились, переход — через 150 мс, как всегда', () => {
    const h = settled([1, 2]);
    h.feed(socket(false));
    const at = leave(h, 2, [2]);
    h.advance(1100);
    h.feed(posted(last(h).id));
    h.advance(10_000);
    expect(h.take('post.again')).toEqual([]);
    expect(uses(h, at).slice(1)).toEqual([[250, 2]]);
  });

  it('подключился — повтор сразу, расписание заново, круг прежний', () => {
    const h = settled([1]);
    join(h, 2, [1, 2], 2);
    h.advance(100);
    h.feed(socket(false));
    h.advance(30_000);
    const at = h.now();
    const effects = h.feed(socket(true));
    expect(effects).toContainEqual({ type: 'post.again', id: last(h).id });
    h.advance(4000);
    const repeats = timesOf(h, 'post.again', at).filter((time) => time >= 0);
    expect(repeats).toEqual([0, 393.75, 1393.75, 3393.75]);
    // Повторное «подключён» — не переподключение.
    expect(h.feed(socket(true))).toEqual([]);
  });

  it('[Р1] хозяин проспал много повторов — в одном feed он один, а отправленное сейчас не повторяется', () => {
    const h = settled([1]);
    join(h, 2, [1, 2], 2);
    h.feed({ type: 'tick' }, h.now() + 20_000);
    expect(last(h).g).toBe(2);
    expect(h.take('post.again')).toEqual([]);
    h.feed({ type: 'tick' }, h.now() + 20_000);
    expect(h.take('post.again')).toHaveLength(1);
  });

  it('[Р2] второе подтверждение той же команды ничего не меняет', () => {
    const h = settled([1]);
    join(h, 2, [1, 2], 2);
    h.advance(100);
    const { id } = last(h);
    h.feed(posted(id));
    h.advance(100);
    expect(h.feed(posted(id))).toEqual([]);
    expect(h.feed(posted(id, 'rejected'))).toEqual([]);
    expect(h.feed(posted(id + 1))).toEqual([]);
    h.advance(10_000);
    expect(uses(h).slice(1)).toEqual([[10_250, 2]]);
  });

  it('[Р5] отказ ядра: повторов нет, через 2 с свежее; второй отказ — свежее через минуту после первого', () => {
    const h = settled([1]);
    join(h, 2, [1, 2], 2);
    h.advance(100);
    const at = h.now();
    expect(metrics(h.feed(posted(last(h).id, 'rejected')))).toEqual(['post_rejected']);
    h.advance(1999);
    expect(h.take('post.again')).toEqual([]);
    expect(last(h).g).toBe(2);
    h.advance(1);
    expect(last(h)).toMatchObject({ g: 3, run: 3, list: hids(1, 2), boxes: rows(1, 2) });
    h.advance(100);
    h.feed(posted(last(h).id, 'rejected'));
    h.advance(70_000);
    expect(
      built(h, at)
        .slice(2)
        .map((one) => one.at),
    ).toEqual([2000, 62_000]);
  });

  it('[Р5] отказ, а следом уход: свежее по уходу, отложенного второго нет', () => {
    const h = settled([1, 2]);
    h.feed(snapshotOf(2, [1, 2, 3]));
    h.feed(cardOf(3));
    h.advance(100);
    h.feed(posted(last(h).id, 'rejected'));
    const at = leave(h, 3, [2, 3]);
    h.advance(1100);
    h.feed(posted(last(h).id));
    h.advance(100_000);
    expect(built(h, at).slice(2)).toEqual([{ at: 100, g: 3, run: 3, list: hids(2, 3) }]);
  });

  it('после отказа приём ждёт свежего поколения, а «да» на ту же команду уже ничего не значит', () => {
    const h = settled([1]);
    join(h, 2, [1, 2], 2);
    h.advance(100);
    h.feed(posted(last(h).id, 'rejected'));
    expect(h.feed(posted(last(h).id))).toEqual([]);
    join(h, 3, [1, 2, 3], 3);
    h.advance(1999);
    expect(last(h).g).toBe(2);
    h.advance(1);
    expect(last(h)).toMatchObject({ g: 3, run: 3, boxes: rows(1, 2, 3) });
  });
});

describe('отправитель: свежее поколение без ухода (§7.5)', () => {
  it('воркер перезапущен: свежее сразу, без подтверждения — переход через 3 с; до старта — ничего', () => {
    const idle = harness();
    expect(idle.feed(worker('started'))).toEqual([]);
    const h = settled([1]);
    const at = h.now();
    h.feed(worker('started'));
    expect(last(h)).toMatchObject({ g: 2, run: 2, list: hids(1), boxes: rows(1) });
    expect(h.machine.view()).toMatchObject({ hold: false, publish: true });
    h.advance(10_000);
    expect(uses(h, at).slice(1)).toEqual([[3000, 2]]);
    expect(h.take('send.expire')).toEqual([]);
  });

  it('счётчик кадров исчерпан: один раз на поколение и только о том, которым шифруют', () => {
    const h = settled([1]);
    expect(h.feed(counter(7))).toEqual([]);
    h.feed(counter(1));
    expect(last(h)).toMatchObject({ g: 2, run: 2 });
    expect(h.feed(counter(1))).toEqual([]);
    expect(h.feed(counter(2))).toEqual([]);
    h.feed(posted(last(h).id));
    h.advance(150);
    expect(h.feed(counter(1))).toEqual([]);
    h.feed(counter(2));
    expect(last(h).g).toBe(3);
  });

  it('[Р5] перезапуск воркера при неподтверждённой смене: свежее её заменяет, новичок — в нём', () => {
    const h = settled([1]);
    join(h, 2, [1, 2], 2);
    h.advance(100);
    const { id } = last(h);
    h.advance(50);
    h.feed(worker('started'));
    expect(last(h)).toMatchObject({ g: 3, run: 3, list: hids(1, 2), boxes: rows(1, 2) });
    expect(h.feed(posted(id))).toEqual([]);
    h.feed(posted(last(h).id));
    h.advance(10_000);
    expect(built(h)).toHaveLength(3);
    expect(uses(h).slice(1)).toEqual([[10_300, 3]]);
  });

  it('[Р5] перезапуск воркера, пока копятся уходы: поколение одно, предел — от ухода', () => {
    const h = settled([1, 2]);
    const at = leave(h, 2, [2]);
    h.advance(1050);
    h.feed(worker('started'));
    h.advance(10_000);
    expect(built(h, at).slice(1)).toEqual([{ at: 50, g: 2, run: 2, list: hids(2) }]);
    expect(uses(h, at).slice(1)).toEqual([[3000, 2]]);
  });

  it('[Р5] перезапуск воркера между подтверждением и переходом: прежнее поколение новому воркеру не отдаётся', () => {
    const h = settled([1]);
    join(h, 2, [1, 2], 2);
    h.advance(100);
    h.feed(posted(last(h).id));
    h.advance(10);
    const at = h.now();
    h.feed(worker('started'));
    expect(last(h)).toMatchObject({ g: 3, run: 3, list: hids(1, 2) });
    // Назначенный переход отменён, а не пропущен: будить страницу к его сроку незачем.
    expect(h.machine.deadline()).toBeGreaterThan(at + 140);
    h.advance(10_000);
    expect(uses(h, at).slice(1)).toEqual([[3000, 3]]);
  });

  it('[Р5] то же после ухода: и по пределу — только построенное после перезапуска', () => {
    const h = settled([1, 2]);
    const at = leave(h, 2, [2]);
    h.advance(1100);
    h.feed(posted(last(h).id));
    h.advance(10);
    h.feed(worker('started'));
    expect(built(h, at).slice(1)).toMatchObject([{ g: 2 }, { at: 110, g: 3, run: 3, list: hids(2) }]);
    h.advance(10_000);
    // Предел — от ухода, а не от перезапуска.
    expect(uses(h, at).slice(1)).toEqual([[3000, 3]]);
  });

  it('[Р1] страница проспала и переход, и предел, а потом узнала о перезапуске — прежних поколений в ответе нет', () => {
    const h = settled([1, 2]);
    const at = leave(h, 2, [2]);
    h.advance(1100);
    h.feed(posted(last(h).id));
    h.feed(worker('started'), at + 5000);
    expect(uses(h, at).slice(1)).toEqual([[5000, 3]]);
  });

  it('[Р5] сокет переподключился при неподтверждённой смене по уходу — повтор сразу, предел прежний', () => {
    const h = settled([1, 2]);
    const at = leave(h, 2, [2]);
    h.advance(1200);
    h.feed(socket(false));
    h.advance(1000);
    expect(h.feed(socket(true))).toContainEqual({ type: 'post.again', id: last(h).id });
    h.advance(10_000);
    expect(uses(h, at).slice(1)).toEqual([[3000, 2]]);
  });
});

describe('отправитель: границы сроков', () => {
  it('подключение в тот же миг, что и постройка, но следующим входом, повторяет команду сразу', () => {
    const h = settled([1]);
    h.feed(socket(false));
    h.feed(worker('started'));
    expect(h.feed(socket(true))).toContainEqual({ type: 'post.again', id: last(h).id });
  });

  it('предел подтверждённого свежего к заменившему неподтверждённый приём не переходит', () => {
    const h = settled([1]);
    h.feed(snapshotOf(2, [1, 2]));
    const at = h.now();
    h.feed(worker('started'));
    h.feed(cardOf(2));
    h.advance(2000);
    // Подтверждено свежее 2 — тут же построено продолженное 3, а его заменило свежее 4.
    h.feed(posted(last(h).id));
    expect(last(h)).toMatchObject({ g: 3, run: 2 });
    h.feed(counter(1));
    expect(last(h)).toMatchObject({ g: 4, run: 4 });
    h.advance(10_000);
    // На 2 перешли по подтверждению; предел 4 — от его постройки, а не от постройки 2.
    expect(uses(h, at).slice(1)).toEqual([
      [2150, 2],
      [5000, 4],
    ]);
    expect(h.machine.debug()).toMatchObject({ sender: { limits: 0 } });
  });

  it('[Р3] шквал перезапусков воркера с подтверждениями: сроков не больше предела, переход вовремя', () => {
    const h = settled([1]);
    const at = h.now();
    for (let i = 0; i < 200; i++) {
      h.feed(worker('started'));
      if (i % 2) h.feed(posted(last(h).id));
    }
    const { sender } = h.machine.debug() as {
      sender: { limits: number; switches: number; lists: number };
    };
    expect(sender.limits).toBeLessThanOrEqual(16);
    expect(sender.switches).toBeLessThanOrEqual(16);
    expect(sender.lists).toBeLessThanOrEqual(19);
    h.advance(3000);
    expect(uses(h, at).at(-1)![1]).toBe(201);
  });
});

describe('отправитель: ответ на need (§9.2)', () => {
  const reissue = (n: number, g: number) => ({ type: 'post.reissue', g, to: row(n) });

  it('получателю из списка, который отстал, — то же поколение', () => {
    const h = settled([1, 2]);
    expect(h.feed(need(1))).toEqual([reissue(1, 1)]);
    // Отстаёт либо список, либо секрет: сравнивается меньшее.
    expect(h.feed(need(2, 1, 0))).toEqual([reissue(2, 1)]);
  });

  it('каждое условие, нарушенное в одиночку, оставляет просьбу без ответа', () => {
    const h = settled([1, 2]);
    // Не отстал.
    expect(h.feed(need(1, 1, 1))).toEqual([]);
    expect(h.feed(need(1, 5, 1))).toEqual([]);
    // Не получатель: гость без основания.
    h.feed(snapshotOf(2, [1, 2, 3]));
    h.feed(cardOf(3, { linked: false }));
    expect(h.feed(need(3))).toEqual([]);
    // Ответили меньше секунды назад.
    h.feed(need(1));
    h.take('post.reissue');
    h.advance(999);
    expect(h.feed(need(1))).toEqual([]);
    h.advance(1);
    expect(h.feed(need(1))).toEqual([reissue(1, 1)]);
  });

  it('новичок, принятый, но ещё не объявленный, не получает ничего; объявлен — получает', () => {
    const h = settled([1]);
    join(h, 2, [1, 2], 2);
    h.advance(100);
    const { id } = last(h);
    join(h, 3, [1, 2, 3], 3);
    expect(h.machine.view().rcp).toEqual(rows(1, 2, 3));
    for (let i = 0; i < 10; i++) {
      h.feed(need(3));
      h.advance(1000);
    }
    expect(h.take('post.reissue')).toEqual([]);
    h.feed(posted(id));
    expect(last(h)).toMatchObject({ g: 3, boxes: rows(3) });
    h.feed(need(3));
    expect(h.take('post.reissue')).toEqual([reissue(3, 3)]);
  });

  it('одно поколение одному просящему — трижды в минуту; новое поколение и новая минута считаются заново', () => {
    const h = settled([1, 2]);
    for (let i = 0; i < 3; i++) {
      expect(h.feed(need(1))).toEqual([reissue(1, 1)]);
      h.advance(1000);
    }
    expect(h.feed(need(1))).toEqual([{ type: 'metric', name: 'reissue_cap' }]);
    // Другому просящему это не мешает.
    expect(h.feed(need(2))).toEqual([reissue(2, 1)]);
    h.advance(56_999);
    expect(metrics(h.feed(need(1)))).toEqual(['reissue_cap']);
    h.advance(1);
    expect(h.feed(need(1))).toEqual([reissue(1, 1)]);
    h.feed(worker('started'));
    h.advance(1000);
    expect(h.feed(need(1, 1, 1))).toEqual([reissue(1, 2)]);
  });

  it('просьба о свежем поколении — раз в минуту на всех; отставшему внутри минуты — повторная выдача', () => {
    const h = settled([1, 2]);
    const at = h.now();
    h.feed(need(1, 1, FRESH));
    expect(last(h)).toMatchObject({ g: 2, run: 2, boxes: rows(1, 2) });
    h.take('post.key');
    h.feed(posted(last(h).id));
    h.advance(5000);
    // Меньшее из двух — haveList: ключ просящего отключён, а не отстал.
    expect(h.feed(need(2, 1, FRESH))).toEqual([reissue(2, 2)]);
    expect(h.feed(need(1, 2, FRESH))).toEqual([]);
    h.advance(54_999);
    expect(h.feed(need(1, 2, FRESH))).toEqual([]);
    h.advance(1);
    h.feed(need(1, 2, FRESH));
    expect(built(h, at).slice(1)).toMatchObject([
      { at: 0, g: 2 },
      { at: 60_000, g: 3, run: 3 },
    ]);
  });

  it('[Р2] need от себя, от ушедшего, от строки без карточки и до старта — ничего', () => {
    const h = settled([1, 2]);
    expect(h.feed({ ...need(1), from: ME })).toEqual([]);
    expect(h.feed(need(9))).toEqual([]);
    leave(h, 2, [2]);
    h.advance(1000);
    expect(h.feed(need(1))).toEqual([]);
    const idle = harness();
    idle.feed(snapshotOf(1, [1]));
    idle.feed(cardOf(1));
    expect(idle.feed(need(1, 0, FRESH))).toEqual([]);
  });

  it('последнее поколение без получателей — повторять и выдавать нечего', () => {
    const h = settled([1]);
    leave(h, 2, []);
    h.advance(2000);
    join(h, 3, [2], 2);
    expect(h.feed(need(2))).toEqual([]);
  });
});

describe('отправитель: конец', () => {
  it('[Р4] своя строка перестала быть внутри посреди неподтверждённой смены', () => {
    const h = settled([1]);
    join(h, 2, [1, 2], 2);
    h.advance(100);
    const effects = h.feed(snapshotOf(3, [1, 2], { self: 'absent' }));
    expect(effects.slice(0, 2)).toEqual([
      { type: 'publish', allowed: false },
      { type: 'send.expire', upTo: 2, at: h.now() },
    ]);
    h.log.length = 0;
    h.advance(60_000);
    expect(h.log).toEqual([]);
    expect(h.machine.view()).toMatchObject({ phase: 'ended', publish: false });
  });

  it('[Р3] 64 получателя уходят и приходят волнами — список не длиннее 64, поколения подряд', () => {
    const h = started(range(1, 64));
    let seq = 2;
    for (let wave = 0; wave < 5; wave++) {
      const inside = range(1 + 10 * (wave + 1), 64);
      h.feed(snapshotOf(seq++, inside));
      for (const n of inside.slice(-10)) h.feed(cardOf(n));
      h.advance(2000);
      h.feed(posted(last(h).id));
    }
    expect(last(h).list).toEqual(range(51, 64).map(hidOf));
  });
});
