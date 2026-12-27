// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { cardOf, type Harness, harness, keyOf, range, row, snapshotOf, started } from './testing';
import type { Config, Ms, WorkerEvent } from './types';

const FRESH = 0xffff_ffff;
const worker = (event: WorkerEvent) => ({ type: 'worker' as const, event });
const noKey = (n: number, kid: number) => worker({ kind: 'no-key', from: row(n), kid });
const exhausted = (n: number, g: number) => worker({ kind: 'exhausted', from: row(n), g });
const ahead = (n: number, g: number) => ({ type: 'ahead' as const, from: row(n), g });
const socket = (connected: boolean) => ({ type: 'socket' as const, connected });
const failed = (n: number, g: number, run = g) => keyOf(n, g, { run, box: 'failed' });

interface Asked {
  at: Ms;
  asks: [number, number, number][];
  vias: [number, number][];
}
const number = (member: string) => Number(member.slice(4));
/** Все запросы от мига `from`: кого, с каким списком и секретом. */
const asked = (h: Harness, from: Ms): Asked[] =>
  h.timed.flatMap(({ at, effect }) =>
    effect.type === 'post.need' && at >= from
      ? [
          {
            at: at - from,
            asks: effect.asks.map((one) => [number(one.member), one.haveList, one.haveKey]),
            vias: effect.vias.map((one) => [number(one.member), one.g]),
          },
        ]
      : [],
  );
const times = (h: Harness, from: Ms) => asked(h, from).map(({ at }) => at);

/** Встреча, где от каждого из `inside` принято поколение 1 и просить нечего; прошло 10 с. */
function calm(inside: number[], options: Parameters<typeof started>[1] = {}): Harness {
  const h = started(inside, options);
  for (const n of inside) h.feed(keyOf(n, 1, { to: inside.filter((other) => other !== n) }));
  h.advance(10_000);
  return h;
}
/** Запрос уходит через 250 мс после того, как назрел; повторы — через 1,5 с, ещё 4 с, дальше раз в 10 с. */
const LADDER = [250, 1750, 5750, 15_750, 25_750];

describe('запросы: поводы (§9.3)', () => {
  it('нет опоры от получателя: через 1,5 с после старта; принята — конец', () => {
    const h = started([1]);
    const at = h.now();
    h.advance(28_000);
    expect(times(h, at)).toEqual(LADDER.map((time) => time + 1500));
    expect(asked(h, at)[0]!.asks).toEqual([[1, 0, 0]]);
    h.feed(keyOf(1, 1));
    const after = h.now();
    h.advance(60_000);
    expect(times(h, after)).toEqual([]);
  });

  it('нет опоры от вошедшего позже: через 1,5 с после входа в Rcp', () => {
    const h = calm([1]);
    h.feed(snapshotOf(2, [1, 2]));
    h.advance(700);
    h.feed(cardOf(2));
    const at = h.now();
    h.advance(2000);
    expect(asked(h, at)).toEqual([{ at: 1750, asks: [[2, 0, 0]], vias: [[1, 1]] }]);
  });

  it('кадры без ключа: через 300 мс; работающий ключ с этим номером — конец', () => {
    const h = calm([1]);
    const at = h.now();
    // Ключ с номером 1 работает: просить нечего.
    h.feed(noKey(1, 1));
    h.advance(1000);
    expect(times(h, at)).toEqual([]);
    h.feed(noKey(1, 2));
    h.advance(200);
    h.feed(noKey(1, 2));
    h.advance(6000);
    expect(times(h, at + 1000)).toEqual([550, 2050, 6050]);
    h.feed(keyOf(1, 258, { run: 1 }));
    const after = h.now();
    h.advance(60_000);
    expect(times(h, after)).toEqual([]);
  });

  it('номер прежнего поколения — не повод: до 64 вперёд от последнего тела просят, дальше и назад — нет', () => {
    const reason = (sg: number, kid: number) => {
      const h = started([1]);
      if (sg) h.feed(keyOf(1, sg));
      h.advance(sg ? 10_000 : 1000);
      const at = h.now();
      h.feed(noKey(1, kid));
      h.advance(600);
      return times(h, at).length > 0;
    };
    const cases: [sg: number, kid: number, asks: boolean][] = [
      [5, 6, true],
      [5, 69, true],
      [5, 70, false],
      [5, 4, false],
      // Через край байта — туда и обратно.
      [250, 260 % 256, true],
      [255, 256 % 256, true],
      [260, 255, false],
      [260, 261 % 256, true],
      // Ни одного тела ещё не принято: чей это номер, не узнать.
      [0, 7, true],
      [0, 200, true],
    ];
    for (const [sg, kid, asks] of cases) expect(reason(sg, kid), `${sg} ${kid}`).toBe(asks);
  });

  it('ключа с номером последнего тела нет — повод: это ещё не прошлое', () => {
    const h = calm([1]);
    h.feed(worker({ kind: 'exhausted', from: row(1), g: 1 }));
    h.feed(keyOf(1, 2, { mine: false }));
    h.advance(10_000);
    const reasons = () => (h.machine.debug() as { heal: { kids: number } }).heal.kids;
    h.feed(noKey(1, 2));
    expect(reasons()).toBe(1);
    h.feed(noKey(1, 1));
    expect(reasons()).toBe(1);
  });

  it('новичок слышит последние кадры поколения, построенного до него: просить нечего, сколько бы они ни шли', () => {
    const h = started([1]);
    h.feed(noKey(1, 4));
    const at = h.now();
    h.advance(200);
    h.feed(keyOf(1, 5, { run: 4 }));
    for (let i = 0; i < 100; i++) {
      h.advance(250);
      h.feed(noKey(1, 4));
    }
    expect(times(h, at)).toEqual([]);
  });

  it('принятое тело ушло дальше номера — повод исчезает, хотя ключа с этим номером так и нет', () => {
    const h = calm([1]);
    const at = h.now();
    h.feed(noKey(1, 10));
    h.advance(2000);
    expect(times(h, at)).toEqual([550]);
    h.feed(keyOf(1, 20));
    const after = h.now();
    h.feed(noKey(1, 10));
    h.advance(60_000);
    expect(times(h, after)).toEqual([]);
  });

  it('кончившийся повод сам не возвращается, когда номера пошли по кругу: нужен новый кадр', () => {
    const h = calm([1]);
    h.feed(noKey(1, 10));
    h.feed(keyOf(1, 20));
    h.feed(keyOf(1, 250));
    const at = h.now();
    // Номер 10 теперь значит поколение 266 — его и просят, но только услышав.
    h.advance(60_000);
    expect(times(h, at)).toEqual([]);
    h.feed(noKey(1, 10));
    h.advance(1000);
    expect(times(h, at)).toHaveLength(1);
  });

  it('ключ пришёл раньше 300 мс — запроса нет', () => {
    const h = calm([1]);
    const at = h.now();
    h.feed(noKey(1, 2));
    h.advance(299);
    h.feed(keyOf(1, 2));
    h.advance(60_000);
    expect(times(h, at)).toEqual([]);
  });

  it('пакет не открылся: сразу; секрет этого или более нового поколения — конец', () => {
    const h = calm([1]);
    const at = h.now();
    h.feed(failed(1, 3));
    h.advance(28_000);
    expect(times(h, at)).toEqual(LADDER);
    expect(asked(h, at)[0]).toEqual({ at: 250, asks: [[1, 3, 1]], vias: [] });
    h.feed(keyOf(1, 4));
    h.advance(60_000);
    expect(times(h, at)).toEqual(LADDER);
  });

  it('пакет не открылся в повторе того же тела — это новый повод, и ждать следующего события он не заставляет', () => {
    const h = calm([1]);
    const at = h.now();
    h.feed(keyOf(1, 2, { mine: false }));
    h.advance(8000);
    h.feed(failed(1, 2));
    h.advance(1000);
    expect(times(h, at)).toEqual([250, 1750, 5750, 8250]);
  });

  it('секрет не выводится: сразу; тот же вывод удался — просить нечего', () => {
    const h = calm([1]);
    const at = h.now();
    h.feed(keyOf(1, 2, { run: 1, box: 'absent' }));
    h.advance(1000);
    expect(times(h, at)).toEqual([]);
    h.feed(keyOf(1, 4, { run: 3, box: 'absent' }));
    h.advance(1000);
    expect(asked(h, at)).toEqual([{ at: 1250, asks: [[1, 4, 2]], vias: [] }]);
    h.feed(keyOf(1, 4, { run: 3 }));
    h.advance(60_000);
    expect(times(h, at)).toHaveLength(1);
  });

  it('меня нет в списке: сразу и по расписанию; тело, где я есть, — конец', () => {
    // Ключ второго жив — значит, сбой не общий, и просят дальше, а не возвращаются новой строкой.
    const h = calm([1, 2]);
    const at = h.now();
    h.feed(keyOf(1, 2, { mine: false }));
    h.advance(28_000);
    expect(times(h, at)).toEqual(LADDER);
    // Секреты уже умерли.
    expect(asked(h, at).at(-1)!.asks).toEqual([[1, 2, 0]]);
    h.feed(keyOf(1, 3));
    h.advance(60_000);
    expect(times(h, at)).toEqual(LADDER);
  });

  it('ключи умолкли: сразу в миг молчания; снова открывают — конец', () => {
    const h = calm([1, 2]);
    h.feed(snapshotOf(2, [1]));
    const at = h.now();
    h.advance(6000);
    expect(times(h, at)).toEqual([]);
    h.advance(2000);
    expect(asked(h, at)).toEqual([
      { at: 6250, asks: [[1, 1, 1]], vias: [] },
      { at: 7750, asks: [[1, 1, 1]], vias: [] },
    ]);
    h.feed(keyOf(1, 2, { run: 1 }));
    h.advance(60_000);
    expect(times(h, at)).toHaveLength(2);
  });

  it('умолк прежний отрезок, а новый открывает — просить нечего', () => {
    const h = calm([1]);
    h.feed(keyOf(1, 2, { to: [9] }));
    h.advance(1000);
    h.feed(keyOf(1, 3));
    const at = h.now();
    h.advance(60_000);
    expect(times(h, at)).toEqual([]);
  });

  it('отметка beat с поколением новее принятого: сразу; тело не младше названного — конец', () => {
    const h = calm([1]);
    const at = h.now();
    h.feed(ahead(1, 1));
    h.advance(1000);
    expect(times(h, at)).toEqual([]);
    h.feed(ahead(1, 5));
    h.advance(100);
    h.feed(ahead(1, 4));
    h.advance(3000);
    expect(times(h, at)).toEqual([1250, 2750]);
    h.feed(keyOf(1, 4));
    h.advance(4000);
    expect(times(h, at)).toEqual([1250, 2750, 6750]);
    h.feed(keyOf(1, 5));
    h.advance(60_000);
    expect(times(h, at)).toHaveLength(3);
  });

  it('ключ отключён воркером: просьба о свежем поколении; секрет новее отключённого — конец', () => {
    const h = calm([1]);
    const at = h.now();
    h.feed(exhausted(1, 1));
    h.advance(2000);
    expect(asked(h, at).map(({ asks }) => asks)).toEqual([[[1, 1, FRESH]], [[1, 1, FRESH]]]);
    h.feed(keyOf(1, 2));
    h.advance(60_000);
    expect(times(h, at)).toHaveLength(2);
    // О ключе, которого нет, и о прежнем — ничего.
    h.feed(exhausted(1, 7));
    h.feed(keyOf(1, 3));
    h.feed(exhausted(1, 2));
    h.advance(1000);
    expect(times(h, at)).toHaveLength(2);
  });

  it('отправитель ушёл — исчезают все поводы; о строке вне Rcp не просят', () => {
    const h = calm([1]);
    h.feed(snapshotOf(2, [1, 2]));
    h.feed(cardOf(2, { linked: false }));
    h.feed(keyOf(2, 1));
    const at = h.now();
    h.feed(failed(2, 2));
    h.feed(noKey(2, 9));
    h.feed(ahead(2, 9));
    h.advance(10_000);
    expect(times(h, at)).toEqual([]);
    h.feed(failed(1, 2));
    h.feed(snapshotOf(3, [2]));
    h.advance(60_000);
    // Один — в секунду ухода; дальше просить не у кого.
    expect(times(h, at)).toEqual([10_250]);
  });

  it('ушёл тот, от кого так ничего и не пришло, — просить его больше не о чем', () => {
    const h = calm([1]);
    h.feed(snapshotOf(2, [1, 2]));
    h.feed(cardOf(2));
    h.advance(3000);
    h.feed(snapshotOf(3, [1]));
    h.advance(1000);
    const at = h.now();
    h.advance(60_000);
    expect(times(h, at)).toEqual([]);
  });

  it('не чаще раза в секунду на отправителя; новый повод начинает расписание сначала', () => {
    const h = calm([1]);
    const at = h.now();
    h.feed(failed(1, 2));
    h.advance(300);
    h.feed(failed(1, 3));
    h.advance(100);
    h.feed(failed(1, 4));
    h.advance(10_000);
    // Первый — 250; следующий назревает через секунду после него.
    expect(times(h, at)).toEqual([250, 1500, 3000, 7000]);
  });
});

describe('запросы: сборка сообщения (§9.1, §9.3)', () => {
  it('назревшие за 200 мс — одним сообщением, по возрастанию', () => {
    const h = calm(range(1, 6));
    const at = h.now();
    for (const n of [4, 2, 6, 1, 3, 5]) {
      h.feed(failed(n, 2));
      h.advance(40);
    }
    h.advance(1000);
    expect(asked(h, at)).toEqual([{ at: 250, asks: range(1, 6).map((n) => [n, 2, 1]), vias: [] }]);
  });

  it('[Р3] у многих отправителей вразнобой: восемь сообщений подряд, дальше одно в 1,5 с', () => {
    const h = calm(range(1, 64));
    const at = h.now();
    for (const n of range(1, 64)) {
      h.feed(noKey(n, 33));
      h.advance(400);
    }
    h.advance(60_000);
    const sent = times(h, at);
    for (let i = 8; i < sent.length; i++)
      expect(sent[i]! - sent[i - 8]!, `${i}`).toBeGreaterThanOrEqual(1500);
    const within = (span: number) =>
      Math.max(...sent.map((t) => sent.filter((u) => u >= t && u < t + span).length));
    expect(within(3000)).toBeLessThanOrEqual(8);
    expect(within(30_000)).toBeLessThanOrEqual(28);
    // Назревшие не потеряны: спрошены все.
    const names = new Set(asked(h, at).flatMap(({ asks }) => asks.map(([n]) => n)));
    expect(names.size).toBe(64);
    const budget = h.timed.flatMap(({ at: time, effect }) =>
      effect.type === 'metric' && effect.name === 'need_budget' ? [time] : [],
    );
    expect(budget.length).toBeGreaterThan(0);
    budget.slice(1).forEach((time, i) => expect(time - budget[i]!).toBeGreaterThanOrEqual(10_000));
  });

  it('vias — только при записи без опоры: до четырёх поручителей с опорой, у которых я в списке', () => {
    const h = started(range(1, 8), { cards: [] });
    for (const n of range(1, 8)) h.feed(cardOf(n, { linked: ![1, 2].includes(n) }));
    for (const n of [1, 2]) h.feed({ type: 'approve', member: row(n) });
    // Опоры нет у 8; 3 меня больше не числит.
    for (const n of range(1, 7)) h.feed(keyOf(n, n));
    h.feed(keyOf(3, 9, { mine: false }));
    const at = h.now();
    h.advance(2000);
    const [first, second] = asked(h, at);
    expect(first).toEqual({ at: 250, asks: [[3, 9, 3]], vias: [] });
    // Проверенные ссылкой — раньше впущенных кликом.
    expect(second).toEqual({
      at: 1750,
      asks: [
        [3, 9, 3],
        [8, 0, 0],
      ],
      vias: [
        [4, 4],
        [5, 5],
        [6, 6],
        [7, 7],
      ],
    });
  });

  it('подсказка поручителя: прошу его список, не чаще раза в 2 с и только у допустимого', () => {
    const h = calm([1, 2]);
    h.feed(snapshotOf(2, [1, 2, 3]));
    h.feed(cardOf(3, { linked: false }));
    const at = h.now();
    const plea = (n: number, vias: [number, number][]) => ({
      type: 'need' as const,
      from: row(n),
      haveList: 0,
      haveKey: 0,
      vias: vias.map(([v, g]) => ({ member: row(v), g })),
    });
    // Поколение не новее принятого; не получатель; без подсказок; просящий без карточки.
    h.feed(plea(3, [[1, 1]]));
    h.feed(plea(3, [[3, 9]]));
    h.feed(plea(3, []));
    h.feed(plea(7, [[1, 9]]));
    h.advance(1000);
    expect(times(h, at)).toEqual([]);
    h.feed(plea(3, [[1, 2]]));
    h.advance(1500);
    h.feed(plea(3, [[2, 2]]));
    h.advance(500);
    h.feed(plea(3, [[2, 2]]));
    h.advance(60_000);
    expect(asked(h, at)).toEqual([
      { at: 1250, asks: [[1, 1, 1]], vias: [] },
      { at: 3250, asks: [[2, 1, 1]], vias: [] },
    ]);
  });

  it('подсказка устройству со ссылкой: впущенный кликом поручителем не бывает, без ссылки — бывает', () => {
    for (const [hasLink, count] of [
      [true, 0],
      [false, 1],
    ] as const) {
      const h = started([1], { config: { hasLink }, linked: false });
      h.feed({ type: 'approve', member: row(1) });
      h.feed(keyOf(1, 1));
      h.feed(snapshotOf(2, [1, 3]));
      h.feed(cardOf(3, { linked: false }));
      const at = h.now();
      h.feed({
        type: 'need',
        from: row(3),
        haveList: 0,
        haveKey: 0,
        vias: [{ member: row(1), g: 2 }],
      });
      h.advance(1000);
      expect(times(h, at)).toHaveLength(count);
    }
  });
});

describe('запросы: переподключение и пропуск событий (§9.3)', () => {
  it('ровно три: сразу, через 1,5 с и ещё через 4 с; принятое между ними их не отменяет', () => {
    for (const again of [[socket(false), socket(true)], [{ type: 'gap' as const }]]) {
      const h = calm([1, 2]);
      const at = h.now();
      for (const input of again) h.feed(input);
      h.advance(1000);
      h.feed(keyOf(1, 1, { to: [2] }));
      h.feed(keyOf(2, 2, { to: [1] }));
      h.advance(60_000);
      expect(asked(h, at)).toEqual([
        {
          at: 0,
          asks: [
            [1, 1, 1],
            [2, 1, 1],
          ],
          vias: [],
        },
        {
          at: 1500,
          asks: [
            [1, 1, 1],
            [2, 2, 2],
          ],
          vias: [],
        },
        {
          at: 5500,
          asks: [
            [1, 1, 1],
            [2, 2, 2],
          ],
          vias: [],
        },
      ]);
    }
  });

  it('ушедший из запросов выпадает', () => {
    const h = calm([1, 2]);
    h.feed(snapshotOf(2, [1]));
    h.advance(500);
    const at = h.now();
    h.feed({ type: 'gap' });
    h.advance(5500);
    expect(asked(h, at).map(({ asks }) => asks.map(([n]) => n))).toEqual([[1, 2], [1], [1]]);
  });

  it('тем же мигом читаются карточки строк снимка, которых нет, — и у двери тоже', () => {
    const h = calm([1]);
    h.feed(snapshotOf(2, [1], { door: [9] }));
    h.feed(socket(false));
    expect(h.take('read.cards').flatMap(({ members }) => members)).not.toContain(row(9));
    expect(h.feed(socket(true))).toContainEqual(
      expect.objectContaining({ type: 'read.cards', members: [row(9)] }),
    );
  });

  it('устройство без ссылки и без единой опоры спрашивает всех, кто внутри, — до 64', () => {
    const h = started(range(1, 70), { config: { hasLink: false }, linked: false });
    h.advance(10_000);
    const at = h.now();
    h.feed({ type: 'gap' });
    h.advance(10_000);
    expect(asked(h, at).map(({ asks }) => asks.map(([n]) => n))).toEqual(Array(3).fill(range(1, 64)));
    // Принята опора — дальше только получатели.
    h.feed(keyOf(66, 1));
    const after = h.now();
    h.feed({ type: 'gap' });
    expect(asked(h, after).map(({ asks }) => asks)).toEqual([[[66, 1, 1]]]);
  });

  it('оборванный сокет — запросов нет; до старта шифратора — тоже', () => {
    const h = calm([1]);
    h.feed(socket(false));
    const at = h.now();
    h.feed(failed(1, 2));
    h.feed({ type: 'gap' });
    h.advance(60_000);
    expect(times(h, at)).toEqual([]);
    h.feed(socket(true));
    expect(times(h, at)).toEqual([60_000]);

    const idle = harness();
    idle.feed(snapshotOf(1, [1]));
    idle.feed(cardOf(1));
    idle.feed(socket(true));
    idle.advance(60_000);
    expect(idle.take('post.need')).toEqual([]);
  });

  it('пропуски подряд запаса не обходят', () => {
    const h = calm([1]);
    const at = h.now();
    for (let i = 0; i < 100; i++) {
      h.feed({ type: 'gap' });
      h.advance(100);
    }
    expect(times(h, at).length).toBeLessThanOrEqual(8 + 7);
  });
});

describe('лестница: плитки (§9.4, шаг 3)', () => {
  const tile = (h: Harness, n: number) =>
    h.machine.view().tiles.find(({ member }) => member === row(n))?.tile;

  it('о перемене каждой плитки сказано в её срок, хотя между сроками ничего не случилось', () => {
    const h = calm([1, 2, 3]);
    const from = h.now();
    h.feed(exhausted(1, 1));
    h.advance(700);
    h.feed(exhausted(2, 1));
    h.advance(7299);
    const seen = () => range(1, 3).map((n) => tile(h, n));
    expect(seen()).toEqual(['ok', 'ok', 'ok']);
    h.advance(1);
    expect(seen()).toEqual(['no-key', 'ok', 'ok']);
    h.advance(10_000);
    expect(seen()).toEqual(['no-key', 'no-key', 'ok']);
    const told = h.timed.filter(({ at, effect }) => effect.type === 'view' && at > from + 700);
    expect(told.map(({ at }) => at - from)).toEqual([8000, 8700]);
  });

  it('8 с без работающего ключа: «нет ключа» у проверенного ссылкой или с опорой, иначе — «ждёт»', () => {
    const h = started([1, 2]);
    h.feed(snapshotOf(2, [1, 2, 3, 4]));
    for (const n of [3, 4]) h.feed(cardOf(n, { linked: false }));
    h.feed({ type: 'approve', member: row(3) });
    h.advance(7999);
    expect(range(1, 4).map((n) => tile(h, n))).toEqual(['ok', 'ok', 'ok', 'waiting']);
    expect(h.advance(1)).toContainEqual({ type: 'view' });
    expect(range(1, 4).map((n) => tile(h, n))).toEqual(['no-key', 'no-key', 'waiting', 'waiting']);
    h.feed(keyOf(1, 1));
    expect(tile(h, 1)).toBe('ok');
    // Опора была, ключей больше нет.
    h.feed(keyOf(3, 1));
    h.feed(keyOf(3, 2, { mine: false }));
    h.advance(6000 + 7999);
    expect(tile(h, 3)).toBe('ok');
    h.advance(1);
    expect(tile(h, 3)).toBe('no-key');
  });

  it('умолкший и отключённый ключи не работают', () => {
    const h = calm([1, 2, 3]);
    h.feed(exhausted(1, 1));
    h.feed(keyOf(2, 2, { run: 1, to: [1, 3, 9] }));
    h.advance(7999);
    expect(range(1, 3).map((n) => tile(h, n))).toEqual(['ok', 'ok', 'ok']);
    h.advance(1);
    expect(tile(h, 1)).toBe('no-key');
    h.advance(5000);
    expect(tile(h, 2)).toBe('no-key');
    expect(tile(h, 3)).toBe('ok');
  });

  it('ушедшая, показанная снова, — «переподключиться»', () => {
    const h = calm([1]);
    h.feed(snapshotOf(2, []));
    h.advance(1000);
    h.feed(snapshotOf(3, [1]));
    expect(tile(h, 1)).toBe('reconnect');
  });

  it('устройство без ссылки, пока не приняло ни одной опоры, — всё «ждёт», и ничего не чинит', () => {
    const h = started([1, 2], { config: { hasLink: false }, linked: false });
    h.feed({ type: 'approve', member: row(1) });
    h.advance(60_000);
    expect(h.machine.view()).toMatchObject({
      overall: 'waiting',
      tiles: [{ tile: 'waiting' }, { tile: 'waiting' }],
    });
    expect(h.take('rejoin')).toEqual([]);
    h.feed(keyOf(1, 1));
    expect(h.machine.view().overall).toBe('ok');
    expect(tile(h, 1)).toBe('ok');
  });
});

describe('лестница: общий сбой (§9.4, шаги 4 и 5)', () => {
  const unlisted = (h: Harness, inside: number[]) => {
    for (const n of inside) h.feed(keyOf(n, 2, { mine: false }));
    h.advance(6000);
    return h.now();
  };
  const rejoins = (h: Harness, from: Ms) =>
    h.timed.flatMap(({ at, effect }) => (effect.type === 'rejoin' ? [at - from] : []));
  const visit = (count: number, lastAt: Ms | null): { config: Partial<Config> } => ({
    config: { rejoins: { count, lastAt } },
  });

  it('6 с ни одного живого ключа — вернуться новой строкой, и прежняя машина на этом закончена', () => {
    const h = calm([1, 2]);
    // Приём прежнего поколения у воркера ещё стоит, когда приходит срок возврата: он снимается самой остановкой.
    const at = unlisted(h, [1, 2]);
    h.advance(5999);
    expect(rejoins(h, at)).toEqual([]);
    expect(h.advance(1)).toEqual([
      { type: 'rejoin' },
      { type: 'publish', allowed: false },
      { type: 'send.expire', upTo: 1, at: at + 6000 },
      { type: 'view' },
    ]);
    expect(h.machine.view()).toMatchObject({ phase: 'ended', publish: false, rcp: [], overall: 'ok' });
    expect(h.machine.deadline()).toBeNull();
    for (const input of [keyOf(1, 3), snapshotOf(2, [1]), socket(false), worker({ kind: 'started' })])
      expect(h.feed(input)).toEqual([]);
  });

  it('[Р1] страница проспала срок возврата: вход, с которым она проснулась, уже ничего не меняет', () => {
    const h = calm([1]);
    const at = unlisted(h, [1]);
    const effects = h.feed(keyOf(1, 3), at + 60_000);
    expect(effects.at(-4)).toEqual({ type: 'rejoin' });
    expect(h.machine.view().phase).toBe('ended');
    expect(effects.filter(({ type }) => type === 'secret.keep' || type === 'post.need')).toEqual([]);
  });

  it('возвратов больше не положено — через 8 с «нет ключа», а ключ пришёл — снова всё хорошо', () => {
    const h = calm([1, 2], visit(3, null));
    unlisted(h, [1, 2]);
    h.advance(7999);
    expect(h.machine.view().overall).toBe('ok');
    h.advance(1);
    expect(h.machine.view().overall).toBe('no-key');
    h.feed(keyOf(1, 3));
    expect(h.machine.view().overall).toBe('ok');
  });

  it('жив ключ хотя бы одного — сбой не общий', () => {
    const h = calm([1, 2]);
    const at = unlisted(h, [1]);
    h.advance(60_000);
    expect(rejoins(h, at)).toEqual([]);
    expect(h.machine.view().overall).toBe('ok');
  });

  it('опоры не было ни от кого — возврата нет, но проверенных ссылкой не слышно: «нет ключа»', () => {
    const h = started([1]);
    const at = h.now();
    h.advance(7999);
    expect(h.machine.view().overall).toBe('ok');
    h.advance(60_000);
    expect(rejoins(h, at)).toEqual([]);
    expect(h.machine.view().overall).toBe('no-key');
  });

  it('умолкший ключ жив: возврата нет, плитка и общее состояние — «нет ключа»', () => {
    const h = calm([1]);
    h.feed(keyOf(1, 2, { run: 1, to: [9] }));
    const at = h.now();
    h.advance(13_000);
    expect(h.machine.view()).toMatchObject({ overall: 'no-key', tiles: [{ tile: 'no-key' }] });
    h.advance(60_000);
    expect(rejoins(h, at)).toEqual([]);
  });

  it('обрыв сокета начинает шесть секунд заново; при оборванном «нет ключа» не показывают', () => {
    const h = calm([1]);
    const at = unlisted(h, [1]);
    h.advance(5000);
    h.feed(socket(false));
    h.advance(20_000);
    expect(h.machine.view().overall).toBe('ok');
    h.feed(socket(true));
    h.advance(10_000);
    expect(rejoins(h, at)).toEqual([31_000]);
  });

  it('сокет вернулся — «нет ключа» не раньше, чем через восемь секунд после него: ключ уже в пути', () => {
    const h = calm([1], visit(3, null));
    unlisted(h, [1]);
    h.feed(socket(false));
    h.advance(20_000);
    h.feed(socket(true));
    expect(h.machine.view().overall).toBe('ok');
    h.advance(7999);
    expect(h.machine.view().overall).toBe('ok');
    h.advance(1);
    expect(h.machine.view().overall).toBe('no-key');
  });

  it('три возврата за посещение — больше нет, а «нет ключа» показано', () => {
    const h = calm([1], visit(3, null));
    const at = unlisted(h, [1]);
    h.advance(60_000);
    expect(rejoins(h, at)).toEqual([]);
    expect(h.machine.view().overall).toBe('no-key');
  });

  it('прошлый возврат был недавно — следующий не раньше 30 с от него', () => {
    const last = harness().now() + 2000;
    const h = calm([1], visit(1, last));
    unlisted(h, [1]);
    h.advance(60_000);
    expect(rejoins(h, last)).toEqual([30_000]);
  });

  it('все получатели ушли — чинить нечего', () => {
    const h = calm([1]);
    const at = unlisted(h, [1]);
    h.feed(snapshotOf(2, []));
    h.advance(60_000);
    expect(rejoins(h, at)).toEqual([]);
    expect(h.machine.view().overall).toBe('ok');
  });
});
