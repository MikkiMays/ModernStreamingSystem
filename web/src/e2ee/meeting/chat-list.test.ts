import { describe, expect, it } from 'vitest';
import type { Message } from '../../api/types';
import { ChatList, LIST_MAX, type Item, type Stretch } from './chat-list';

const message = (id: string, at: number, author = 'boris') =>
  ({ id, participantId: author, name: '?', text: `e1:${id}`, createdAt: at, expiresAt: 1e12 }) as Message;

/** Карточка: у строки она одна, но названа может быть и другая. */
const card = (hello: string) => ({ hello, name: hello, linked: true });
const BORIS = card('boris');
const here: Stretch = { older: undefined };
const filled = (
  ...said: [id: string, at: number, seq: number | null, author?: string, stretch?: Stretch, hello?: string][]
) => {
  const list = new ChatList();
  for (const [id, at, seq, author = 'boris', stretch = here, hello = author] of said) {
    const item = list.add(message(id, at, author), { live: true, now: 0, stretch })!;
    if (seq !== null) list.number(item, seq, card(hello));
  }
  return list;
};
const ids = (list: ChatList) => list.items.map(({ id }) => id);

describe('порядок и повторы', () => {
  it('порядок — времени ядра, а в один миг — номера: в каком порядке ни приди', () => {
    expect(ids(filled(['c', 30, 3], ['a', 10, 1], ['bb', 20, 2], ['ba', 20, 4]))).toEqual([
      'a',
      'ba',
      'bb',
      'c',
    ]);
  });

  it('то же сообщение второй раз не берут — и убранное тоже', () => {
    const list = filled(['a', 10, 1]);
    const again = () => list.add(message('a', 10), { live: false, now: 0, stretch: here });
    expect(again()).toBeNull();
    list.remove(list.get('a')!);
    expect([again(), list.has('a'), list.get('a'), ids(list)]).toEqual([null, true, null, []]);
  });

  it('второе сообщение с тем же номером автора — повтор: остаётся то, что стоит раньше, кто бы ни открылся первым', () => {
    const early = filled(['a', 10, 1], ['copy', 40, null]);
    expect(early.number(early.get('copy')!, 1, BORIS)).toBe(false);
    expect(ids(early)).toEqual(['a']);
    const late = filled(['a', 10, null], ['copy', 40, 1]);
    expect(late.number(late.get('a')!, 1, BORIS)).toBe(true);
    expect(ids(late)).toEqual(['a']);
    // Тот же номер у другого автора — другое сообщение.
    expect(ids(filled(['a', 10, 1], ['b', 20, 1, 'anna']))).toEqual(['a', 'b']);
  });

  it('номера — у карточки, а не у строки: в той же строке другая карточка считает свои с единицы', () => {
    const list = filled(
      ['a', 10, 1],
      ['b', 20, 1, 'boris', here, 'other'],
      ['c', 30, 3, 'boris', here, 'other'],
    );
    expect(ids(list)).toEqual(['a', 'b', 'c']);
    const claims: [string, string][] = [];
    const found = list.gaps((author, { hello }) => {
      claims.push([author, hello]);
      return hello === 'other' ? 4 : 1;
    }, here);
    expect(found.map(({ by, after, count, before }) => [by.hello, after, count, before?.id ?? null])).toEqual(
      [
        ['other', 1, 1, 'c'],
        ['other', 3, 1, null],
      ],
    );
    expect(claims).toEqual([
      ['boris', 'boris'],
      ['boris', 'other'],
    ]);
  });

  /** Открыть: содержание встаёт в строку раньше номера. */
  const opened = (list: ChatList, id: string, at: number, seq: number, text: string) => {
    const item = list.add(message(id, at), { live: true, now: 0, stretch: here })!;
    [item.state, item.text] = ['text', text];
    return list.number(item, seq, BORIS);
  };

  it('под одним номером два разных сообщения — видны оба, а повтор любого из них — повтор; и у новой строки тоже', () => {
    const list = new ChatList();
    expect([opened(list, 'a', 10, 1, 'раз'), opened(list, 'c', 30, 1, 'два')]).toEqual([true, true]);
    expect([opened(list, 'a+', 40, 1, 'раз'), opened(list, 'c+', 50, 1, 'два')]).toEqual([false, false]);
    expect(ids(list)).toEqual(['a', 'c']);
    // Раннее второе такое же сменяет позднее — и только его.
    expect(opened(list, 'b', 20, 1, 'два')).toBe(true);
    expect(ids(list)).toEqual(['a', 'b']);
    const again = new ChatList();
    again.restore(list.items, 0);
    expect([opened(again, 'a++', 60, 1, 'раз'), opened(again, 'b++', 70, 1, 'два')]).toEqual([false, false]);
    expect(opened(again, 'd', 80, 1, 'три')).toBe(true);
    expect(ids(again)).toEqual(['a', 'b', 'd']);
    // Ни одного из них уже нет — номер всё равно занят.
    for (const id of ['a', 'b', 'd']) again.remove(again.get(id)!);
    expect(opened(again, 'e', 90, 1, 'четыре')).toBe(false);
  });

  it('два сообщения незнакомого вида под одним номером — повтор: различить их этой странице нечем', () => {
    const list = filled(['a', 10, null], ['b', 20, null], ['c', 30, null]);
    for (const id of ['a', 'b']) list.get(id)!.state = 'newer';
    list.get('c')!.state = 'text';
    expect(['a', 'b', 'c'].map((id) => list.number(list.get(id)!, 1, BORIS))).toEqual([true, false, true]);
    expect(ids(list)).toEqual(['a', 'c']);
  });

  it('строка ушла по сроку, а сервер прислал её под новым номером — это всё ещё повтор', () => {
    const list = filled(['a', 10, 1], ['b', 20, 2]);
    list.remove(list.get('a')!);
    const copy = list.add(message('copy', 40), { live: true, now: 0, stretch: here })!;
    expect(list.number(copy, 1, BORIS)).toBe(false);
    expect(ids(list)).toEqual(['b']);
  });

  it('сверх того, что хранит ядро, список не растёт: уходят старейшие', () => {
    const list = filled(
      ...Array.from({ length: LIST_MAX + 5 }, (_, n): [string, number, null] => [`m${n}`, n, null]),
    );
    expect([list.items.length, list.items[0]!.id]).toEqual([LIST_MAX, 'm5']);
  });
});

describe('чего не хватает', () => {
  const gaps = (list: ChatList, claimed = 0) =>
    list
      .gaps(() => claimed, here)
      .map(({ author, after, count, before }) => [author, after, count, before?.id ?? null]);

  it('дыра между двумя строками автора — и только между ними: начало переписки не дыра', () => {
    expect(gaps(filled(['a', 10, 4], ['x', 20, 9, 'anna'], ['b', 30, 7]))).toEqual([['boris', 4, 2, 'b']]);
  });

  it('неоткрытая строка на том же месте — это она и есть, а не пропажа', () => {
    expect(gaps(filled(['a', 10, 1], ['shut', 20, null], ['b', 30, 3]))).toEqual([]);
    expect(gaps(filled(['a', 10, 1], ['shut', 20, null], ['b', 30, 4]))).toEqual([['boris', 1, 1, 'b']]);
    // Чужая неоткрытая и своя, но в стороне, дыры не закрывают.
    expect(gaps(filled(['a', 10, 1], ['shut', 20, null, 'anna'], ['b', 30, 3], ['late', 40, null]))).toEqual([
      ['boris', 1, 1, 'b'],
    ]);
  });

  it('номера идут назад — место дыры всё то же, между строками: неоткрытое там — не пропажа', () => {
    expect(gaps(filled(['b', 10, 3], ['shut', 20, null], ['a', 30, 1]))).toEqual([]);
    expect(gaps(filled(['b', 10, 3], ['a', 30, 1], ['shut', 40, null]))).toEqual([['boris', 1, 1, 'b']]);
  });

  it('под одним номером две строки — дыры считают вокруг обеих: неоткрытое рядом с любой из них — не пропажа', () => {
    const twins = (...rest: Parameters<typeof filled>) => {
      const list = filled(['a', 10, 1], ['a2', 30, null], ...rest);
      list.get('a2')!.state = 'text';
      expect(list.number(list.get('a2')!, 1, BORIS)).toBe(true);
      return list;
    };
    expect(gaps(twins(['b', 40, 2]), 2)).toEqual([]);
    expect(gaps(twins(['shut', 20, null], ['b', 40, 3]))).toEqual([]);
    expect(gaps(twins(['shut', 20, null]), 2)).toEqual([]);
    expect(gaps(twins(['b', 40, 3]), 4)).toEqual([
      ['boris', 1, 1, 'b'],
      ['boris', 3, 1, null],
    ]);
  });

  it('ушедшее по сроку раньше соседей — не пропажа: оно здесь было', () => {
    const list = filled(['a', 10, 1], ['b', 20, 2], ['c', 30, 4], ['d', 40, 5]);
    for (const id of ['b', 'd']) list.remove(list.get(id)!);
    expect(gaps(list, 6)).toEqual([
      ['boris', 1, 1, 'c'],
      ['boris', 4, 1, null],
    ]);
  });

  it('между кусками, которых страница не читала подряд, пропажи не бывает', () => {
    const past: Stretch = { older: null };
    expect(gaps(filled(['a', 10, 1, 'boris', past], ['b', 30, 9]))).toEqual([]);
  });

  it('названное автором: только когда его строка есть и тянется до «сейчас»', () => {
    expect(gaps(filled(['a', 10, 3]), 5)).toEqual([['boris', 3, 2, null]]);
    expect(gaps(filled(['a', 10, 3], ['shut', 20, null]), 5)).toEqual([['boris', 3, 1, null]]);
    expect(gaps(filled(['a', 10, 3]), 3)).toEqual([]);
    expect(gaps(filled(['shut', 20, null]), 5)).toEqual([]);
    expect(gaps(filled(['a', 10, 3, 'boris', { older: null }]), 5)).toEqual([]);
  });
});

it('строки прежней встречи берутся заново: ждать ключей им — с начала, а открытое открыто', () => {
  const old = filled(['a', 10, 1], ['b', 20, null]);
  const [a, b] = old.items as [Item, Item];
  [a.state, a.text, a.envelope, b.asked, b.hopeless, b.held] = ['text', 'привет', '', true, true, true];
  const list = new ChatList();
  list.restore(old.items, 500);
  expect(list.items).toMatchObject([
    { id: 'a', state: 'text', text: 'привет', seq: 1, live: false },
    { id: 'b', state: 'waiting', since: 500, asked: false, hopeless: false, held: false, live: false },
  ]);
  expect(list.items[1]).not.toBe(b);
});
