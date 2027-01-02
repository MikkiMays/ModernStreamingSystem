// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { ContractChecker } from './contract';
import type { Config, Effect, Input, View } from './types';

const ME = 'row-0';
const MY_HID = '00';
const config: Config = {
  me: ME,
  hid: MY_HID,
  helloId: 'hello-0',
  hasLink: true,
  rejoins: { count: 0, lastAt: null },
};
const view = (changes: Partial<View> = {}): View => ({
  phase: 'running',
  publish: true,
  send: null,
  hold: false,
  readers: null,
  rcp: [],
  ask: [],
  tiles: [],
  overall: 'ok',
  warnings: [],
  warningsMore: 0,
  overflow: false,
  ...changes,
});
const tick: Input = { type: 'tick', at: 1 };
const card = (n: number): Input => ({
  type: 'card',
  at: 1,
  card: { member: `row-${n}`, helloId: `hello-${n}`, hid: `0${n}`, linked: true, name: `n${n}` },
});
const pin = (n: number): Effect => ({ type: 'card.pin', member: `row-${n}`, helloId: `hello-${n}` });
const post = (changes: Partial<Extract<Effect, { type: 'post.key' }>> = {}): Effect => ({
  type: 'post.key',
  id: 1,
  g: 1,
  run: 1,
  list: ['01', '02'],
  boxes: ['row-1', 'row-2'],
  ...changes,
});
const key = (changes: Partial<Extract<Input, { type: 'key' }>> = {}): Input => ({
  type: 'key',
  at: 1,
  from: 'row-1',
  helloId: 'hello-1',
  g: 5,
  run: 4,
  list: [MY_HID],
  hash: 'h',
  box: 'opened',
  ...changes,
});
const rcp = ['row-1', 'row-2'];

/** Прогнать поток шагов; вернуть номера нарушенных обязательств последнего шага, прежние обязаны быть чистыми. */
function rules(...steps: [Input, Effect[], View?][]): string[] {
  const checker = new ContractChecker(config);
  let last: string[] = [];
  steps.forEach(([input, effects, after], index) => {
    const found = checker.step(input, effects, after ?? view({ rcp }));
    if (index < steps.length - 1) expect(found).toEqual([]);
    for (const one of found) expect(one.detail).toMatch(/^[\x20-\x7e]+$/);
    last = [...new Set(found.map((one) => one.rule))];
  });
  return last;
}
const pins: [Input, Effect[], View?][] = [
  [card(1), [pin(1)]],
  [card(2), [pin(2)]],
  [card(3), [pin(3)]],
];

const at = (ms: number): Input => ({ type: 'tick', at: ms });
const use = (g: number): Effect => ({ type: 'send.use', g, keyFrame: false });
const expire = (upTo: number, ms: number): Effect => ({ type: 'send.expire', upTo, at: ms });
const seen = (seq: number, ms: number, ...numbers: number[]): Input => ({
  type: 'snapshot',
  at: ms,
  seq,
  telegram: false,
  rows: numbers.map((n) => ({ member: `row-${n}`, inside: true })),
});
const inside = (seq: number, ...numbers: number[]): [Input, Effect[], View?] => [
  seen(seq, 1, ...numbers),
  [],
];
/** Первое поколение построено и им шифруют; в снимке 2 второй строки нет — её секунда кончится в 2000. */
const first: [Input, Effect[], View?] = [tick, [post(), use(1)]];
const missing: [Input, Effect[], View?] = [seen(2, 1000, 1), [expire(1, 5000)]];
const left = view({ rcp: ['row-1'] });
const fresh: [Input, Effect[], View?] = [
  at(2100),
  [post({ id: 2, g: 2, run: 2, list: ['01'], boxes: ['row-1'] })],
  left,
];

describe('проверка договора: честный поток', () => {
  it('свежее, продолженное, повтор, повторная выдача, переход и приём — без нарушений', () => {
    expect(
      rules(
        ...pins,
        [tick, [post(), { type: 'send.use', g: 1, keyFrame: false }, { type: 'post.again', id: 1 }]],
        [
          tick,
          [
            post({ id: 2, g: 2, list: ['01', '02', '03'], boxes: ['row-3'] }),
            { type: 'post.reissue', g: 2, to: 'row-1' },
            { type: 'send.use', g: 2, keyFrame: true },
            { type: 'send.expire', upTo: 2, at: 9 },
          ],
          view({ rcp: [...rcp, 'row-3'] }),
        ],
        [
          key(),
          [
            { type: 'secret.keep', from: 'row-1', g: 5, run: 4 },
            { type: 'receive.set', from: 'row-1', g: 5, silentAt: null, dropAt: null },
          ],
          view({ rcp: [...rcp, 'row-3'] }),
        ],
        [
          key({ g: 7, box: 'absent' }),
          [
            { type: 'secret.derive', from: 'row-1', base: 5, g: 7, run: 4 },
            { type: 'receive.set', from: 'row-1', g: 5, silentAt: 6, dropAt: 11 },
          ],
          view({ rcp: [...rcp, 'row-3'] }),
        ],
        [
          tick,
          [
            { type: 'receive.remove', from: 'row-1', g: 5 },
            { type: 'secret.drop', from: 'row-1', g: 5 },
          ],
          view({ rcp: [...rcp, 'row-3'] }),
        ],
        [tick, [post({ id: 3, g: 3, run: 3, list: [], boxes: [] })], view()],
      ),
    ).toEqual([]);
  });

  it('уход: предел — со снимком, поколение без ушедшего, переход до предела — без нарушений', () => {
    expect(rules(...pins, inside(1, 1, 2), first, missing, fresh, [at(5000), [use(2)], left])).toEqual([]);
  });
});

describe('проверка договора: каждое обязательство названо', () => {
  const first: [Input, Effect[], View?] = [tick, [post()]];

  it('О1: номер, отрезок и список поколения', () => {
    const cases: Effect[] = [
      post({ id: 2, g: 3 }),
      post({ id: 2, g: 2, run: 0, boxes: [] }),
      post({ id: 2, g: 2, run: 3, boxes: [] }),
      post({ id: 2, g: 2, run: 1, list: ['01'], boxes: [] }),
      post({ id: 2, g: 2, run: 2, list: ['02', '01'] }),
      post({ id: 2, g: 2, run: 2, list: ['01', '01'] }),
      post({ id: 2, g: 2, run: 2, list: [MY_HID, '01', '02'] }),
      post({ id: 2, g: 2, run: 2, list: Array.from({ length: 65 }, (_, i) => `h${100 + i}`) }),
    ];
    for (const effect of cases)
      expect(rules(...pins, first, [tick, [effect]]), JSON.stringify(effect)).toContain('O1');
    expect(rules(...pins, [tick, [post({ g: 2, run: 2 })]])).toContain('O1');
  });

  it('О2: пакет — только закреплённому получателю, который стоит в списке', () => {
    // Вне списка.
    expect(rules(...pins, [tick, [post({ list: ['01'] })]])).toEqual(['O2']);
    // Не всем из списка свежего поколения.
    expect(rules(...pins, [tick, [post({ boxes: ['row-1'] })]])).toEqual(['O2']);
    // Продолженное: пакет тому, кто уже был в прежнем списке, и новичок без пакета.
    const next = post({ id: 2, g: 2, list: ['01', '02', '03'], boxes: ['row-1'] });
    expect(rules(...pins, first, [tick, [next], view({ rcp: [...rcp, 'row-3'] })])).toEqual(['O2']);
    // Без карточки: не закреплена или откреплена.
    expect(rules(first)).toEqual(['O2']);
    const unpin: Effect = { type: 'card.unpin', member: 'row-1', helloId: 'hello-1' };
    expect(rules(...pins, first, [tick, [unpin, post({ id: 2, g: 2, run: 2 })]])).toEqual(['O2']);
    // Не получатель.
    expect(rules(...pins, [tick, [post()], view({ rcp: ['row-1'] })])).toEqual(['O2']);
    // Повторная выдача строке вне списка.
    expect(
      rules(...pins, first, [
        tick,
        [{ type: 'post.reissue', g: 1, to: 'row-3' }],
        view({ rcp: [...rcp, 'row-3'] }),
      ]),
    ).toEqual(['O2']);
  });

  it('О3: повтор и повторная выдача — только последней команды с получателями', () => {
    const second: [Input, Effect[], View?] = [tick, [post({ id: 2, g: 2, run: 2 })]];
    expect(rules(...pins, first, second, [tick, [{ type: 'post.again', id: 1 }]])).toEqual(['O3']);
    expect(rules(...pins, first, second, [tick, [{ type: 'post.reissue', g: 1, to: 'row-1' }]])).toEqual([
      'O3',
    ]);
    const empty: [Input, Effect[], View?] = [tick, [post({ list: [], boxes: [] })], view()];
    expect(rules(empty, [tick, [{ type: 'post.again', id: 1 }], view()])).toEqual(['O3']);
    expect(rules([tick, [{ type: 'post.again', id: 1 }], view()])).toEqual(['O3']);
  });

  it('О4: шифратор только растёт и не обгоняет построенное', () => {
    const second: [Input, Effect[], View?] = [tick, [use(1), post({ id: 2, g: 2, run: 2 }), use(2)]];
    expect(rules(...pins, first, second, [tick, [use(1)]])).toEqual(['O4']);
    expect(rules(...pins, first, second, [tick, [use(2)]])).toEqual(['O4']);
    expect(rules(...pins, first, [tick, [use(2)]])).toEqual(['O4']);
    expect(rules(...pins, first, [tick, [{ type: 'send.expire', upTo: 2, at: 1 }]])).toEqual(['O4']);
    // Новому воркеру — только построенное после его запуска, даже если переход назначен раньше.
    const restarted: Input = { type: 'worker', at: 1, event: { kind: 'started' } };
    const third = post({ id: 2, g: 2, run: 2 });
    expect(rules(...pins, first, [restarted, [third, use(2)]])).toEqual([]);
    expect(rules(...pins, first, [restarted, [use(1), third]])).toEqual(['O4']);
    expect(rules(...pins, first, [restarted, [third]], [tick, [use(1)]])).toEqual(['O4']);
  });

  it('О5: секрет — из своего пакета или выводом внутри отрезка', () => {
    const keep: Effect = { type: 'secret.keep', from: 'row-1', g: 5, run: 4 };
    const derive = (changes: object): Effect => ({
      type: 'secret.derive',
      from: 'row-1',
      base: 5,
      g: 7,
      run: 4,
      ...changes,
    });
    expect(rules([tick, [keep]])).toEqual(['O5']);
    expect(rules([key({ box: 'failed' }), [keep]])).toEqual(['O5']);
    expect(rules([key({ g: 6 }), [keep]])).toEqual(['O5']);
    expect(rules([key({ from: 'row-2' }), [keep]])).toEqual(['O5']);
    expect(rules([key(), [keep]], [tick, [derive({ run: 6 })]])).toEqual(['O5']);
    expect(rules([key(), [keep]], [tick, [derive({ g: 5 })]])).toEqual(['O5']);
    expect(rules([key(), [keep]], [tick, [derive({ g: 70 })]])).toEqual(['O5']);
    expect(rules([key(), [keep]], [tick, [derive({ base: 4 })]])).toEqual(['O5']);
    const drop: Effect = { type: 'secret.drop', from: 'row-1', g: 5 };
    expect(rules([key(), [keep]], [tick, [drop, derive({})]])).toEqual(['O5']);
    // Свои секреты хранит и стирает сама оболочка: модуль о них не говорит.
    const mine = { from: ME };
    expect(rules([key(mine), [{ ...keep, ...mine }]])).toEqual(['O5']);
    expect(rules([tick, [{ ...drop, ...mine }]])).toEqual(['O5']);
  });

  it('О6: ключ приёма — получателю, с секретом, срок смерти только приближается', () => {
    const keep: Effect = { type: 'secret.keep', from: 'row-1', g: 5, run: 4 };
    const set = (silentAt: number | null, dropAt: number | null, from = 'row-1'): Effect => ({
      type: 'receive.set',
      from,
      g: 5,
      silentAt,
      dropAt,
    });
    const kept: [Input, Effect[], View?] = [key(), [keep, set(3, 9)]];
    expect(rules([tick, [set(null, null)]])).toEqual(['O6']);
    expect(rules([key(), [keep, set(null, null)], view({ rcp: ['row-2'] })])).toEqual(['O6']);
    expect(rules(kept, [tick, [set(3, 9)]])).toEqual(['O6']);
    expect(rules(kept, [tick, [set(3, 10)]])).toEqual(['O6']);
    expect(rules(kept, [tick, [set(4, null)]])).toEqual(['O6']);
    expect(rules(kept, [tick, [set(null, 9)]])).toEqual([]);
    // О ключе — один раз за вызов; снят он раньше, чем забыт секрет, и только если стоял.
    const remove: Effect = { type: 'receive.remove', from: 'row-1', g: 5 };
    const drop: Effect = { type: 'secret.drop', from: 'row-1', g: 5 };
    expect(rules(kept, [tick, [set(null, 9), set(null, 8)]])).toEqual(['O6']);
    expect(rules(kept, [tick, [remove, drop]])).toEqual([]);
    expect(rules(kept, [tick, [drop, remove]])).toEqual(['O6']);
    expect(rules([key(), [keep]], [tick, [remove]])).toEqual(['O6']);
  });

  it('О10: предел у воркера заранее — всему, что знает пропавший', () => {
    const start: [Input, Effect[], View?][] = [...pins, inside(1, 1, 2), [tick, [post(), use(1)]]];
    // Строки нет в снимке, а предела нет или он позже трёх секунд после её секунды.
    expect(rules(...start, [seen(2, 1000, 1), []])).toEqual(['O10']);
    expect(rules(...start, [seen(2, 1000, 1), [expire(1, 5001)]])).toEqual(['O10']);
    // Построенное внутри её секунды она знает тоже.
    const next = post({ id: 2, g: 2, list: ['01', '02', '03'], boxes: ['row-3'] });
    const three = view({ rcp: [...rcp, 'row-3'] });
    expect(rules(...start, missing, [at(1500), [next], three])).toEqual(['O10']);
    expect(rules(...start, missing, [at(1500), [next, expire(2, 5000)], three])).toEqual([]);
    // Предел прошёл, страница работает, а шифратор на прежнем поколении.
    expect(rules(...start, missing, fresh, [at(4999), [], left])).toEqual([]);
    expect(rules(...start, missing, fresh, [at(5000), [], left])).toEqual(['O10']);
  });

  it('ушедший к мигу вызова не получает ничего, что бы ни говорил о нём модуль', () => {
    const start: [Input, Effect[], View?][] = [...pins, inside(1, 1, 2), [tick, [post(), use(1)]], missing];
    const both = post({ id: 2, g: 2, run: 2 });
    expect(rules(...start, [at(1999), [both, expire(2, 5000)]])).toEqual([]);
    expect(rules(...start, [at(2000), [both, expire(2, 5000)]])).toEqual(['O2']);
    expect(rules(...start, [at(2000), [{ type: 'post.reissue', g: 1, to: 'row-2' }]])).toEqual(['O2']);
    // Прежний снимок ничего не отменяет, повторный «внутри» в пределах секунды — отменяет.
    expect(rules(...start, [seen(1, 1500, 1, 2), []], [at(2000), [both, expire(2, 5000)]])).toEqual(['O2']);
    expect(rules(...start, [seen(3, 1500, 1, 2), []], [at(2000), [both, expire(2, 5000)]])).toEqual([]);
  });

  it('О7: после остановки — тишина, а в самой остановке — только её действия', () => {
    const ended = view({ phase: 'ended', publish: false });
    const stop: Effect[] = [
      { type: 'publish', allowed: false },
      { type: 'send.expire', upTo: 1, at: 1 },
      { type: 'view' },
    ];
    expect(rules(...pins, first, [tick, stop, ended], [tick, [], ended])).toEqual([]);
    expect(rules(...pins, first, [tick, stop, ended], [tick, [{ type: 'view' }], ended])).toEqual(['O7']);
    expect(rules(...pins, first, [tick, [...stop, { type: 'read.snapshot' }], ended])).toEqual(['O7']);
    expect(rules(...pins, first, [tick, [{ type: 'view' }], ended])).toEqual(['O7']);
    // Возврат новой строкой — первым, и прежняя машина на нём кончается.
    const back: Effect = { type: 'rejoin' };
    expect(rules(...pins, first, [tick, [back, ...stop], ended])).toEqual([]);
    expect(rules(...pins, first, [tick, [back]])).toEqual(['O7']);
    expect(rules(...pins, first, [tick, [stop[0]!, back, ...stop.slice(1)], ended])).toEqual(['O7']);
  });

  it('О8: повторяющиеся действия одного feed слиты', () => {
    const need: Effect = {
      type: 'post.need',
      asks: [{ member: 'row-1', haveList: 0, haveKey: 0 }],
      vias: [],
    };
    const read: Effect = { type: 'read.cards', request: 1, members: ['row-4'] };
    for (const effect of [need, read, { type: 'read.snapshot' }, { type: 'post.again', id: 1 }] as Effect[]) {
      expect(rules(...pins, first, [tick, [effect]])).toEqual([]);
      expect(rules(...pins, first, [tick, [effect, effect]]), effect.type).toEqual(['O8']);
    }
  });

  it('О9: чтение карточек — непустой отсортированный список чужих строк, не больше 128', () => {
    const read = (members: string[]): [Input, Effect[], View?] => [
      tick,
      [{ type: 'read.cards', request: 1, members }],
    ];
    expect(rules(read(['row-1', 'row-2']))).toEqual([]);
    expect(rules(read([]))).toEqual(['O9']);
    expect(rules(read(['row-2', 'row-1']))).toEqual(['O9']);
    expect(rules(read(['row-1', 'row-1']))).toEqual(['O9']);
    expect(rules(read([ME, 'row-1']))).toEqual(['O9']);
    expect(rules(read(Array.from({ length: 129 }, (_, i) => `row-${1000 + i}`)))).toEqual(['O9']);
  });
});
