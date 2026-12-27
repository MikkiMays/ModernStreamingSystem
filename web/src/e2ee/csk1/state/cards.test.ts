// @vitest-environment node
import { describe, expect, it } from 'vitest';
import {
  cardOf,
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
  START,
  started,
  timesOf,
} from './testing';

const HOUR = 3_600_000;
const pin = (n: number, helloId = helloOf(n)) => ({ type: 'card.pin', member: row(n), helloId });
const unpin = (n: number) => ({ type: 'card.unpin', member: row(n), helloId: helloOf(n) });
const reads = (h: Harness) => h.take('read.cards').map(({ members }) => members);
const rowsOf = (numbers: number[]) => numbers.map(row);

/** Размеры ограниченных структур: их пределы больше нигде не видны. */
interface CardsDebug {
  cards: { pinned: number; approved: string[]; clicks: number; held: number; wanted: number };
}
const debugOf = ({ machine }: Harness) => (machine.debug() as CardsDebug).cards;

describe('карточки: закрепление', () => {
  it('закрепляется первая; та же — ничего, другая той же строки — card_conflict', () => {
    const h = harness();
    expect(h.feed(cardOf(1))).toEqual([pin(1)]);
    expect(h.machine.pinned(row(1))).toEqual({ helloId: helloOf(1), hid: hidOf(1) });
    expect(h.machine.pinned(row(2))).toBeNull();
    expect(h.feed(cardOf(1))).toEqual([]);
    expect(metrics(h.feed(cardOf(1, { helloId: 'hello-other', hid: 'hid-other' })))).toEqual([
      'card_conflict',
    ]);
    expect(h.machine.pinned(row(1))).toEqual({ helloId: helloOf(1), hid: hidOf(1) });
  });

  it('своя карточка и карточка с моим hid не закрепляются', () => {
    const h = harness();
    expect(h.feed(cardOf(1, { member: ME }))).toEqual([]);
    expect(h.machine.pinned(ME)).toBeNull();
    expect(metrics(h.feed(cardOf(1, { hid: MY_HID })))).toEqual(['card_conflict']);
  });

  it('hid другой закреплённой строки и hid ушедшей из памяти — card_conflict', () => {
    const h = harness();
    h.feed(snapshotOf(1, [1, 2]));
    h.feed(cardOf(1));
    expect(metrics(h.feed(cardOf(2, { hid: hidOf(1) })))).toEqual(['card_conflict']);
    h.feed(snapshotOf(2, [2]));
    h.advance(HOUR);
    expect(h.machine.pinned(row(1))).toBeNull();
    expect(metrics(h.feed(cardOf(2, { hid: hidOf(1) })))).toEqual(['card_conflict']);
    expect(h.feed(cardOf(2))).toContainEqual(pin(2));
  });

  it('ушедшая и откреплённая строка: ни другая карточка через час, ни та же; новая строка человека — да', () => {
    const h = harness();
    h.feed(snapshotOf(1, [1]));
    h.feed(cardOf(1));
    h.feed(snapshotOf(2, []));
    h.advance(1000);
    expect(metrics(h.feed(cardOf(1, { helloId: 'hello-other', hid: 'hid-other' })))).toEqual(['card_gone']);
    h.advance(HOUR);
    expect(h.take('card.unpin')).toEqual([unpin(1)]);
    expect(metrics(h.feed(cardOf(1, { helloId: 'hello-other', hid: 'hid-other' })))).toEqual(['card_gone']);
    expect(metrics(h.feed(cardOf(1)))).toEqual(['card_gone']);
    expect(h.feed(cardOf(7, { name: 'name-1' }))).toEqual([pin(7)]);
  });

  it('виденная внутри, но забытая без ухода строка принимает только прежнюю карточку', () => {
    const h = harness();
    // Строка 1 внутри с карточкой; её карточку вытеснил предел, пока шла секунда ухода.
    h.feed(snapshotOf(1, [1]));
    h.feed(cardOf(1));
    h.feed(snapshotOf(2, [], { door: range(1000, 511) }));
    for (const n of range(1000, 511)) h.feed(cardOf(n));
    h.take('card.unpin');
    h.feed(cardOf(3000));
    expect(h.take('card.unpin')).toEqual([unpin(1)]);
    h.feed(snapshotOf(3, [1], { door: range(1000, 511) }));
    expect(metrics(h.feed(cardOf(1, { helloId: 'hello-other', hid: 'hid-other' })))).toEqual([
      'card_conflict',
    ]);
    expect(h.feed(cardOf(1))).toContainEqual(pin(1));
  });
});

describe('карточки: открепление', () => {
  it('строка у двери есть в последнем снимке — карточка живёт, сколько бы ни молчали входы', () => {
    const h = harness();
    h.feed(snapshotOf(1, [], { door: [1] }));
    h.feed(cardOf(1));
    h.advance(HOUR);
    expect(h.machine.pinned(row(1))).not.toBeNull();
    // Отсчёт — от первого снимка без строки, а не от последнего со строкой.
    h.feed(snapshotOf(2, []));
    h.advance(59_900);
    expect(h.machine.pinned(row(1))).not.toBeNull();
    h.advance(100);
    expect(h.take('card.unpin')).toEqual([unpin(1)]);
    expect(h.machine.pinned(row(1))).toBeNull();
    // О строке, не бывшей внутри, не помнится ничего: другая карточка принимается.
    expect(h.feed(cardOf(1, { helloId: 'hello-other', hid: 'hid-other' }))).toEqual([pin(1, 'hello-other')]);
  });

  it('снимок со строкой на 59-й секунде отсчёт снимает, следующий без неё — начинает заново', () => {
    const h = harness();
    h.feed(snapshotOf(1, [], { door: [1] }));
    h.feed(cardOf(1));
    h.feed(snapshotOf(2, []));
    h.advance(59_000);
    h.feed(snapshotOf(3, [], { door: [1] }));
    h.advance(10_000);
    h.feed(snapshotOf(4, []));
    h.advance(30_000);
    h.feed(snapshotOf(5, []));
    h.advance(29_999);
    expect(h.take('card.unpin')).toEqual([]);
    h.advance(1);
    expect(h.take('card.unpin')).toEqual([unpin(1)]);
  });

  it('карточка строки, которой в снимке нет или снимков ещё не было, — 60 с от закрепления', () => {
    for (const first of [snapshotOf(1, [2]), null]) {
      const h = harness();
      if (first) h.feed(first);
      h.advance(5000);
      h.feed(cardOf(1));
      h.advance(59_999);
      expect(h.take('card.unpin')).toEqual([]);
      h.advance(1);
      expect(h.take('card.unpin')).toEqual([unpin(1)]);
    }
  });

  it('[Р1] хозяин опоздал: открепление — от своего срока, а карточка, пришедшая следом, закрепляется', () => {
    const h = harness();
    h.feed(cardOf(1));
    const effects = h.feed(cardOf(1, { helloId: 'hello-other', hid: 'hid-other' }), START + HOUR);
    expect(effects).toEqual([unpin(1), pin(1, 'hello-other')]);
  });
});

describe('[Р3] карточки: предел 512', () => {
  it('600 карточек строк не внутри: 512, вытесняется отсутствующая дольше всех, строка внутри — никогда', () => {
    const h = harness();
    h.feed(snapshotOf(1, [1], { door: range(2, 9) }));
    for (const n of range(1, 10)) h.feed(cardOf(n));
    for (const n of range(100, 590)) {
      h.advance(1);
      h.feed(cardOf(n));
    }
    expect(debugOf(h).pinned).toBe(512);
    expect(h.take('card.unpin').map(({ member }) => member)).toEqual(rowsOf(range(100, 88)));
    for (const n of range(1, 10)) expect(h.machine.pinned(row(n))).not.toBeNull();
  });

  it('нет отсутствующих: новой строке внутри уступает закреплённая раньше всех из строк не внутри', () => {
    const h = harness();
    h.feed(snapshotOf(1, range(1, 100), { door: range(1000, 500) }));
    for (const n of [...range(1, 12), ...range(1000, 500)]) h.feed(cardOf(n));
    expect(debugOf(h).pinned).toBe(512);
    // Карточка строки у двери никого не вытесняет.
    h.feed(snapshotOf(2, range(1, 100), { door: range(1000, 501) }));
    expect(h.machine.verdict(row(1500), helloOf(1500), hidOf(1500))).toBe('full');
    expect(metrics(h.feed(cardOf(1500)))).toEqual(['card_limit']);
    // Карточка строки внутри — вытесняет самую раннюю из строк не внутри.
    expect(h.feed(cardOf(50))).toEqual([unpin(1000), pin(50)]);
  });

  it('512 строк внутри: 513-я карточка не принимается, чья бы ни была', () => {
    const h = harness();
    h.feed(snapshotOf(1, range(1, 513), { door: [9000] }));
    for (const n of range(1, 512)) h.feed(cardOf(n));
    expect(metrics(h.feed(cardOf(9000)))).toEqual(['card_limit']);
    expect(metrics(h.feed(cardOf(513)))).toEqual(['card_limit']);
    expect(h.take('card.unpin')).toEqual([]);
  });
});

describe('карточки: клик «Впустить»', () => {
  const rcp = ({ machine }: Harness) => machine.view().rcp;

  it('клик у двери до карточки впускает первую закреплённую, как только строка вошла', () => {
    const h = started();
    h.feed(snapshotOf(2, [], { door: [1] }));
    h.feed({ type: 'approve', member: row(1) });
    h.feed(cardOf(1, { linked: false }));
    h.feed(snapshotOf(3, [1]));
    expect(rcp(h)).toEqual([row(1)]);
  });

  it('строка исчезла из снимка раньше карточки — клик забыт; по строке не из снимка — не запоминается', () => {
    const h = started();
    h.feed(snapshotOf(2, [], { door: [1, 3] }));
    for (const member of [row(1), row(2), row(3), ME]) h.feed({ type: 'approve', member });
    expect(debugOf(h).clicks).toBe(2);
    h.feed(snapshotOf(3, [], { door: [3] }));
    h.feed(snapshotOf(4, [1, 2, 3]));
    for (const n of [1, 2, 3]) h.feed(cardOf(n, { linked: false }));
    expect(rcp(h)).toEqual([row(3)]);
  });

  it('клик привязан к карточке: другую карточку той же строки он не впускает, прежнюю — впускает', () => {
    for (const same of [false, true]) {
      const h = started();
      h.feed(snapshotOf(2, [], { door: [1] }));
      h.feed(cardOf(1, { linked: false }));
      h.feed({ type: 'approve', member: row(1) });
      h.feed(snapshotOf(3, []));
      h.advance(60_000);
      expect(h.take('card.unpin')).toHaveLength(1);
      h.feed(snapshotOf(4, [1]));
      h.feed(cardOf(1, { linked: false, ...(same ? {} : { helloId: 'hello-other', hid: 'hid-other' }) }));
      expect(rcp(h)).toEqual(same ? [row(1)] : []);
    }
  });

  it('[Р3] одобрений не больше 1024: забывается самое давнее', () => {
    const h = harness();
    h.feed(snapshotOf(1, [], { door: range(1, 1100) }));
    for (const n of range(1, 1100)) {
      h.feed(cardOf(n, { linked: false }));
      h.feed({ type: 'approve', member: row(n) });
      if (n % 400 === 0) {
        h.feed(snapshotOf(n, [], { door: range(n + 1, 1100 - n) }));
        h.advance(60_000);
      }
    }
    const { approved } = debugOf(h);
    expect(approved).toHaveLength(1024);
    expect(approved[0]).toBe(helloOf(77));
  });
});

describe('карточки: чтение по требованию', () => {
  it('нужная карточка: 0, 1,5, 5,5, 15,5, 25,5 с — и конец, когда она пришла', () => {
    const h = harness();
    h.feed(snapshotOf(1, [1, 2]));
    h.feed(cardOf(2));
    h.advance(26_000);
    expect(timesOf(h, 'read.cards')).toEqual([0, 1500, 5500, 15_500, 25_500]);
    expect(reads(h)[0]).toEqual([row(1), row(2)]);
    h.feed(cardOf(1));
    h.advance(60_000);
    expect(reads(h)).toEqual([]);
  });

  it('пока своя строка не внутри, чтений нет; оказалась внутри — сразу', () => {
    const h = harness();
    h.feed(snapshotOf(1, [1], { self: 'door' }));
    h.feed({ type: 'held', from: row(2), id: 1 });
    h.advance(3000);
    expect(reads(h)).toEqual([]);
    h.feed(snapshotOf(2, [1]));
    expect(reads(h)).toEqual([[row(1), row(2)]]);
  });

  it('карточка нужна ещё из-за придержанного key и клика — пока повод жив', () => {
    const h = harness();
    h.feed(snapshotOf(1, [], { door: [1, 2, 3] }));
    expect(reads(h)).toEqual([]);
    h.feed({ type: 'held', from: row(1), id: 1 });
    expect(reads(h)).toEqual([[row(1)]]);
    h.advance(1000);
    h.feed({ type: 'approve', member: row(2) });
    expect(reads(h)).toEqual([[row(2)]]);
    // Придержанное истекло через 5 с — читать карточку строки 1 больше незачем.
    h.advance(3600);
    reads(h);
    h.advance(20_000);
    expect(new Set(reads(h).flat())).toEqual(new Set([row(2)]));
  });

  it('карточка ушедшей строки не нужна, хотя ядро и показывает её внутри', () => {
    const h = harness();
    h.feed(snapshotOf(1, [1]));
    h.feed(snapshotOf(2, []));
    h.advance(1000);
    expect(reads(h)).toEqual([[row(1)]]);
    h.feed(snapshotOf(3, [1]));
    h.advance(60_000);
    expect(reads(h)).toEqual([]);
  });

  it('300 строк: чтения по 128, 128 и 44 с шагом в секунду, по возрастанию номера', () => {
    const h = harness();
    h.feed(snapshotOf(1, range(1, 300)));
    const answer = () => {
      for (const members of reads(h)) {
        for (const member of members) h.feed(cardOf(Number(member.slice(4))));
      }
    };
    expect(h.log.filter(({ type }) => type === 'read.cards')).toEqual([
      { type: 'read.cards', request: 1, members: rowsOf(range(1, 128)) },
    ]);
    answer();
    h.advance(999);
    expect(h.take('read.cards')).toEqual([]);
    h.advance(1);
    expect(h.log.filter(({ type }) => type === 'read.cards')).toEqual([
      { type: 'read.cards', request: 2, members: rowsOf(range(129, 128)) },
    ]);
    answer();
    h.advance(1000);
    expect(reads(h)).toEqual([rowsOf(range(257, 44))]);
  });

  it('без ответов очередь не голодает: первыми идут те, кто ждёт дольше', () => {
    const h = harness();
    h.feed(snapshotOf(1, range(1, 300)));
    h.advance(2000);
    const [first, second, third] = reads(h);
    expect(first).toEqual(rowsOf(range(1, 128)));
    expect(second).toEqual(rowsOf(range(129, 128)));
    expect(third).toEqual(rowsOf([...range(1, 84), ...range(257, 44)]));
  });

  it('[Р2] отказ чтения не меняет расписания; ответ с неизвестным номером — ничего', () => {
    const h = harness();
    h.feed(snapshotOf(1, [1]));
    expect(h.take('read.cards')).toHaveLength(1);
    expect(h.feed({ type: 'cards', request: 1, ok: false })).toEqual([]);
    expect(h.feed({ type: 'cards', request: 99, ok: true })).toEqual([]);
    expect(h.feed({ type: 'cards', request: 0, ok: true })).toEqual([]);
    h.advance(1499);
    expect(reads(h)).toEqual([]);
    h.advance(1);
    expect(reads(h)).toEqual([[row(1)]]);
  });

  it('[Р1] хозяин проспал десять повторов — чтение одно, и следующее не раньше секунды', () => {
    const h = harness();
    h.feed(snapshotOf(1, [1]));
    h.take('read.cards');
    h.feed({ type: 'tick' }, START + 100_000);
    expect(reads(h)).toEqual([[row(1)]]);
    h.advance(999);
    expect(reads(h)).toEqual([]);
  });
});

describe('придержанные сообщения', () => {
  const held = (from: number, id: number) => ({ type: 'held' as const, from: row(from), id });

  it('карточка закреплена — отпущены все, в порядке прихода', () => {
    const h = harness();
    h.feed(snapshotOf(1, [1]));
    for (const id of [5, 3, 9]) h.feed(held(1, id));
    expect(h.feed(cardOf(1))).toEqual([pin(1), { type: 'held.release', ids: [5, 3, 9] }]);
    h.advance(10_000);
    expect(h.take('held.drop')).toEqual([]);
    // Карточка уже есть — сообщение отпускается сразу.
    expect(h.feed(held(1, 10))).toEqual([{ type: 'held.release', ids: [10] }]);
  });

  it('не дольше 5 с, каждое — от своего прихода', () => {
    const h = harness();
    h.feed(held(1, 1));
    h.advance(2000);
    h.feed(held(1, 2));
    h.advance(2999);
    expect(h.take('held.drop')).toEqual([]);
    expect(metrics(h.advance(1))).toEqual(['held_expired']);
    expect(h.take('held.drop')).toEqual([{ type: 'held.drop', ids: [1] }]);
    h.advance(2000);
    expect(h.take('held.drop')).toEqual([{ type: 'held.drop', ids: [2] }]);
    expect(h.feed(cardOf(1))).toEqual([pin(1)]);
  });

  it('[Р3] 33-е сообщение отправителя отброшено сразу, другим отправителям это не мешает', () => {
    const h = harness();
    for (const id of range(1, 32)) expect(h.feed(held(1, id))).toEqual([]);
    expect(h.feed(held(1, 33))).toEqual([
      { type: 'metric', name: 'held_overflow' },
      { type: 'held.drop', ids: [33] },
    ]);
    expect(h.feed(held(2, 34))).toEqual([]);
  });

  it('[Р3] у всех отправителей вместе — не больше предела устройства', () => {
    const h = harness();
    for (const n of range(1, 3000)) h.feed(held(n, n));
    expect(debugOf(h).held).toBe(1024);
    expect(h.take('held.drop')).toHaveLength(3000 - 1024);
  });

  it('ушедший и собственная строка — отброшены сразу', () => {
    const h = harness();
    h.feed(snapshotOf(1, [1]));
    h.feed(held(1, 1));
    h.feed(snapshotOf(2, []));
    h.advance(999);
    expect(h.take('held.drop')).toEqual([]);
    h.advance(1);
    expect(h.take('held.drop')).toEqual([{ type: 'held.drop', ids: [1] }]);
    expect(h.feed(held(1, 2))).toEqual([{ type: 'held.drop', ids: [2] }]);
    expect(h.feed({ type: 'held', from: ME, id: 3 })).toEqual([{ type: 'held.drop', ids: [3] }]);
  });
});

describe('verdict', () => {
  it('не меняет состояния и отвечает то же, что потом сделает card', () => {
    const h = harness();
    h.feed(snapshotOf(1, [1, 2, 4], { door: range(1000, 510) }));
    h.feed(cardOf(1));
    h.feed(cardOf(2));
    for (const n of range(1000, 510)) h.feed(cardOf(n));
    h.feed(snapshotOf(2, [2, 4], { door: range(1000, 511) }));
    h.advance(1000);
    const other = { helloId: 'hello-other', hid: 'hid-other' };
    const cases = [
      [cardOf(1, { member: ME }), 'self', []],
      [cardOf(2), 'same', []],
      [cardOf(2, other), 'conflict', ['card_conflict']],
      [cardOf(1, other), 'gone', ['card_gone']],
      [cardOf(4, { hid: hidOf(2) }), 'conflict', ['card_conflict']],
      [cardOf(4), 'pin', []],
      [cardOf(1510), 'full', ['card_limit']],
    ] as const;
    for (const [fact, verdict, expected] of cases) {
      const { card } = fact as Extract<typeof fact, { type: 'card' }>;
      const before = JSON.stringify(h.machine.debug());
      expect(h.machine.verdict(card.member, card.helloId, card.hid)).toBe(verdict);
      expect(h.machine.verdict(card.member, card.helloId, card.hid)).toBe(verdict);
      expect(JSON.stringify(h.machine.debug())).toBe(before);
      const effects = h.feed(fact);
      expect(metrics(effects)).toEqual(expected);
      expect(effects.some(({ type }) => type === 'card.pin')).toBe(verdict === 'pin');
    }
  });
});
