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

const noLink = { config: { hasLink: false }, linked: false };
const rcp = ({ machine }: Harness) => machine.view().rcp;
const ask = ({ machine }: Harness) => machine.view().ask;
const rows = (...numbers: number[]) => numbers.map(row);
const approve = (n: number) => ({ type: 'approve' as const, member: row(n) });

/** Все наборы из `count` признаков. */
const flags = (count: number): boolean[][] =>
  Array.from({ length: 2 ** count }, (_, bits) =>
    Array.from({ length: count }, (_, index) => ((bits >> index) & 1) === 1),
  );

const V = 1;
const X = 200;
const FILL = range(2, 63);
const CROWD = range(10_000, 4100);

interface Case {
  hasLink: boolean;
  linkedX: boolean;
  clickX: boolean;
  /** Поручитель: проверен ссылкой, впущен кликом, прислал ключ, числит `X`. */
  linkedV: boolean;
  clickV: boolean;
  keyV: boolean;
  listedX: boolean;
  /** Якорь: был внутри до меня, прислал ключ. */
  hereX: boolean;
  keyX: boolean;
  telegram: boolean;
  /** Условия кандидата. */
  inside: boolean;
  card: boolean;
  gone: boolean;
  room: boolean;
  early: boolean;
}

/** Сложить встречу до старта — до него ключ не выдаётся никому, поэтому порядок событий на итог не влияет. */
function play(one: Case): Harness {
  const h = harness({ hasLink: one.hasLink });
  const base = [V, ...(one.room ? [] : FILL)];
  const telegram = one.telegram;
  let seq = 1;
  h.feed({ type: 'socket', connected: true });
  // Первый снимок, где внутри моя строка: `was_here` — по нему.
  h.feed(snapshotOf(seq++, [...base, ...(one.hereX ? [X] : []), ...(one.early ? [] : CROWD)], { telegram }));
  h.feed(snapshotOf(seq++, [...base, X], { telegram }));
  h.feed(cardOf(V, { linked: one.linkedV }));
  if (one.clickV) h.feed(approve(V));
  for (const n of base.slice(1)) {
    h.feed(cardOf(n, { linked: true }));
    if (!one.hasLink) h.feed(approve(n));
  }
  if (one.card) h.feed(cardOf(X, { linked: one.linkedX }));
  if (one.clickX) h.feed(approve(X));
  if (one.keyV) h.feed(keyOf(V, 1, { to: one.listedX ? [X] : [] }));
  if (one.keyX) h.feed(keyOf(X, 1));
  if (one.gone) {
    h.feed(snapshotOf(seq++, base, { telegram }));
    h.advance(1000);
  }
  h.feed(snapshotOf(seq++, one.inside ? [...base, X] : base, { telegram, door: one.inside ? [] : [X] }));
  h.feed({ type: 'cards', request: 1, ok: true });
  expect(rcp(h)).toEqual([]);
  h.feed({ type: 'armed' });
  return h;
}

/** Основания §6, записанные второй раз и без оглядки на код: сначала решается `V`, потом `X`. */
function expected(one: Case): { given: boolean; asked: boolean } {
  const seen = one.early;
  const anchorV = !one.hasLink && one.keyV;
  const inV = (one.hasLink && one.linkedV) || one.clickV || (!one.hasLink && (anchorV || one.telegram));
  const anyone = inV || !one.room;
  const vouched = inV && one.keyV && one.listedX && (one.hasLink ? one.linkedV : true);
  const basis = one.hasLink
    ? one.linkedX || one.clickX || vouched
    : one.clickX || (!anyone && one.hereX && one.keyX && one.card) || vouched || one.telegram;
  const candidate = one.inside && one.card && !one.gone && one.room && seen;
  return { given: candidate && basis, asked: candidate && !basis };
}

function check(one: Case): void {
  const h = play(one);
  const got = { given: rcp(h).includes(row(X)), asked: ask(h).includes(row(X)) };
  expect(got, JSON.stringify(one)).toEqual(expected(one));
}

/** Перебор тысяч встреч: на занятой машине он дольше обычных пяти секунд. */
const EXHAUSTIVE = { timeout: 60_000 };

describe('основания выдачи: таблица истинности', EXHAUSTIVE, () => {
  const always = { inside: true, card: true, gone: false, room: true, early: true };

  it('устройство со ссылкой: L, C, V — на всех сочетаниях условий основания и кандидата', () => {
    for (const [linkedX, clickX, linkedV, clickV, keyV, listedX, inside, card, gone, room] of flags(10)) {
      check({
        hasLink: true,
        ...{ linkedX: linkedX!, clickX: clickX!, linkedV: linkedV!, clickV: clickV!, keyV: keyV! },
        ...{ listedX: listedX!, hereX: true, keyX: true, telegram: true, early: true },
        // Полный `Rcp` собирается вместе с поручителем: без него в нём 63 строки.
        ...{ inside: inside!, card: card!, gone: gone!, room: room! || !(linkedV || clickV) },
      });
    }
  });

  it('устройство без ссылки: C, A, V′, O — на всех сочетаниях', () => {
    for (const bits of flags(11)) {
      const [clickX, clickV, keyV, listedX, hereX, keyX, telegram, inside, card, gone, room] = bits;
      const inV = clickV! || keyV! || telegram!;
      check({
        hasLink: false,
        ...{ linkedX: true, clickX: clickX!, linkedV: true, clickV: clickV!, keyV: keyV! },
        ...{ listedX: listedX!, hereX: hereX!, keyX: keyX!, telegram: telegram!, early: true },
        ...{ inside: inside!, card: card!, gone: gone!, room: room! || !inV },
      });
    }
  });

  it('строка, впервые увиденная после переполнения памяти, ключа не получает ни по одному основанию', () => {
    for (const [linkedX, clickX, listedX] of flags(3)) {
      const one = { linkedX: linkedX!, clickX: clickX!, listedX: listedX!, hereX: false, keyX: true };
      const voucher = { linkedV: true, clickV: false, keyV: true };
      check({ hasLink: true, ...one, ...voucher, telegram: false, ...always, early: false });
      check({ hasLink: false, ...one, ...voucher, telegram: true, ...always, early: false });
    }
  });
});

describe('основания выдачи: по одному', () => {
  it('до старта ключа не получает никто: виден только вопрос человеку', () => {
    const h = harness();
    h.feed(snapshotOf(1, [1, 2]));
    h.feed(cardOf(1));
    h.feed(cardOf(2, { linked: false }));
    expect(rcp(h)).toEqual([]);
    expect(ask(h)).toEqual(rows(2));
  });

  it('O: устройство со ссылкой «беседу Telegram» основанием не считает никогда', () => {
    const h = started([1], { linked: false, telegram: true });
    h.feed(snapshotOf(2, [1, 2], { telegram: true }));
    h.feed(cardOf(2, { linked: false }));
    h.advance(60_000);
    expect(rcp(h)).toEqual([]);
    expect(ask(h)).toEqual(rows(1, 2));
  });

  it('V: впущенный кликом гостя к устройству со ссылкой не приведёт, к устройству без ссылки — приведёт', () => {
    for (const [config, given] of [
      [{ hasLink: true }, rows(1)],
      [{ hasLink: false }, rows(1, 2)],
    ] as const) {
      const h = started([1, 2], { config, linked: false });
      h.feed(approve(1));
      h.feed(keyOf(1, 1, { to: [2] }));
      expect(rcp(h)).toEqual(given);
    }
  });

  it('цепочка: L → V, но приведённый по V сам не поручитель; без ссылки цепочка идёт дальше', () => {
    const linked = started([1, 2, 3], { cards: [] });
    linked.feed(cardOf(1));
    linked.feed(cardOf(2, { linked: false }));
    linked.feed(cardOf(3, { linked: false }));
    linked.feed(keyOf(1, 1, { to: [2] }));
    linked.feed(keyOf(2, 1, { to: [3] }));
    expect(rcp(linked)).toEqual(rows(1, 2));
    expect(ask(linked)).toEqual(rows(3));

    const free = started([1, 2, 3], noLink);
    // Списки уже приняты; один клик — и приходят все трое, тем же проходом.
    free.feed(keyOf(3, 1, { to: [2] }));
    expect(rcp(free)).toEqual(rows(2, 3));
    free.feed(keyOf(2, 1, { to: [1] }));
    expect(rcp(free)).toEqual(rows(1, 2, 3));
  });

  it('пересчёт — до неподвижной точки: поручитель с большим номером приводит меньшие тем же входом', () => {
    const h = started([1, 2, 3], noLink);
    h.feed(snapshotOf(2, [1, 2, 3, 9]));
    h.feed(cardOf(9, { linked: false }));
    h.feed(keyOf(9, 1, { to: [3] }));
    expect(rcp(h)).toEqual([]);
    h.feed(approve(9));
    expect(rcp(h)).toEqual(rows(3, 9));
  });

  it('выдача липкая: поручитель ушёл — приведённый остался', () => {
    const h = started([1, 2], { cards: [] });
    h.feed(cardOf(1));
    h.feed(cardOf(2, { linked: false }));
    h.feed(keyOf(1, 1, { to: [2] }));
    h.feed(snapshotOf(2, [2]));
    h.advance(60_000);
    expect(rcp(h)).toEqual(rows(2));
  });

  it('ушедший не возвращается ни по одному основанию', () => {
    const h = started([1, 2]);
    h.feed(keyOf(2, 1, { to: [1] }));
    h.feed(snapshotOf(2, [2]));
    h.advance(999);
    expect(rcp(h)).toEqual(rows(1, 2));
    h.advance(1);
    expect(rcp(h)).toEqual(rows(2));
    h.feed(snapshotOf(3, [1, 2], { telegram: true }));
    h.feed(approve(1));
    h.feed(keyOf(2, 2, { to: [1] }));
    h.advance(60_000);
    expect(rcp(h)).toEqual(rows(2));
    expect(ask(h)).toEqual([]);
  });

  it('65-й ждёт, пока кто-нибудь уйдёт', () => {
    const h = started(range(1, 65));
    expect(rcp(h)).toEqual(range(1, 64).map(row));
    expect(ask(h)).toEqual([]);
    h.feed(snapshotOf(2, range(2, 64)));
    h.advance(1000);
    expect(rcp(h)).toEqual(range(2, 64).map(row));
  });

  it('A: только бывший внутри до меня, только с его ключом, только один и только раз в жизни строки', () => {
    const h = started([1, 2, 3], noLink);
    h.feed(snapshotOf(2, [1, 2, 3, 4]));
    h.feed(cardOf(4, { linked: false }));
    // Пришёл позже меня — не якорь.
    h.feed(keyOf(4, 1));
    expect(rcp(h)).toEqual([]);
    // Ключ без моей записи опорой не становится.
    expect(metrics(h.feed(keyOf(2, 1, { mine: false })))).toEqual(['no_base']);
    expect(rcp(h)).toEqual([]);
    h.feed(keyOf(2, 2));
    expect(rcp(h)).toEqual(rows(2));
    h.feed(keyOf(3, 1));
    expect(rcp(h)).toEqual(rows(2));
    // Якорь ушёл: получателей снова нет, но основание израсходовано.
    h.feed(snapshotOf(3, [1, 3, 4]));
    h.advance(1000);
    expect(rcp(h)).toEqual([]);
    h.feed(keyOf(1, 1));
    expect(rcp(h)).toEqual([]);
    expect(ask(h)).toEqual(rows(1, 3, 4));
  });

  it('A: двое подходящих в одном проходе — входит один', () => {
    const h = harness({ hasLink: false });
    h.feed(snapshotOf(1, [1, 2]));
    for (const n of [1, 2]) h.feed(cardOf(n, { linked: false }));
    for (const n of [1, 2]) h.feed(keyOf(n, 1));
    h.feed({ type: 'armed' });
    expect(rcp(h)).toEqual(rows(1));
  });

  it('C: клик по карточке другую карточку той же строки не впускает', () => {
    const h = started([1], { linked: false });
    h.feed(snapshotOf(2, [1], { door: [2] }));
    h.feed(cardOf(2, { linked: false }));
    h.feed(approve(2));
    h.feed(snapshotOf(3, [1]));
    h.advance(60_000);
    h.feed(snapshotOf(4, [1, 2]));
    h.feed(cardOf(2, { linked: false, helloId: 'hello-other', hid: 'hid-other' }));
    expect(rcp(h)).toEqual([]);
    expect(ask(h)).toEqual(rows(1, 2));
  });

  it('C: клик до карточки впускает первую закреплённую', () => {
    const h = started([1, 2], { cards: [1], linked: false });
    h.feed(approve(2));
    h.feed(cardOf(2, { linked: false }));
    expect(rcp(h)).toEqual(rows(2));
  });

  it('после переполнения памяти: виденная раньше строка становится получателем, новая — нет', () => {
    const h = harness();
    h.feed(snapshotOf(1, [1, 2]));
    h.feed(cardOf(1));
    h.feed({ type: 'cards', request: 1, ok: true });
    h.feed({ type: 'armed' });
    h.feed(snapshotOf(2, [1, 2, 3, ...CROWD]));
    expect(h.machine.view().overflow).toBe(true);
    h.feed(snapshotOf(3, [1, 2, 3, 4]));
    for (const n of [2, 3, 4]) h.feed(cardOf(n));
    h.feed(approve(4));
    h.advance(1000);
    expect(rcp(h)).toEqual(rows(1, 2, 3));
    expect(h.machine.view().tiles.find(({ member }) => member === row(4))?.tile).toBe('waiting');
    // Забытая ушедшая, показанная снова, — тоже «впервые после переполнения».
    h.feed(snapshotOf(4, [1, 2, 3, 4, ...range(20_000, 10)]));
    h.feed(snapshotOf(5, [1, 2, 3, 10_000]));
    h.feed(cardOf(10_000));
    expect(rcp(h)).toEqual(rows(1, 2, 3));
  });
});

describe('получатель и карточки (§3.1)', () => {
  it('[Р3] карточка получателя в секунду его ухода не вытесняется, хотя в снимке его уже нет', () => {
    const h = started([1]);
    h.feed(snapshotOf(2, [], { door: range(1000, 511) }));
    for (const n of range(1000, 511)) h.feed(cardOf(n));
    expect(rcp(h)).toEqual(rows(1));
    expect(metrics(h.feed(cardOf(1600)))).toEqual(['card_limit']);
    // Ушёл — и стал обычной отсутствующей строкой.
    h.advance(1000);
    expect(h.feed(cardOf(1600))).toContainEqual({ type: 'card.unpin', member: row(1), helloId: helloOf(1) });
  });

  it('получатель открепиться не может: он уходит на 59 секунд раньше', () => {
    const h = started([1]);
    h.feed(snapshotOf(2, []));
    h.advance(1000);
    expect(rcp(h)).toEqual([]);
    expect(h.take('card.unpin')).toEqual([]);
    h.advance(59_000);
    expect(h.take('card.unpin')).toEqual([{ type: 'card.unpin', member: row(1), helloId: helloOf(1) }]);
    expect(h.machine.verdict(row(9), helloOf(9), hidOf(1))).toBe('conflict');
  });
});
