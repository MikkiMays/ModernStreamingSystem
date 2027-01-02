// @vitest-environment node
import { describe, expect, it, vi } from 'vitest';
import { type Bytes, continuedGeneration, freshGeneration, type Generation, type OwnGeneration } from '..';
import * as csk1 from '..';
import type { Member } from '../state';
import { ROOM, sequence, toHex, unwiped } from '../test-kit';
import { ContentKeys, FORWARD_MAX, SEGMENTS_MAX, SEGMENTS_TOTAL_MAX, STRIDE } from './content';

vi.mock('..', { spy: true });

const name = (n: number): Member => `${String(n).padStart(8, '0')}-0000-4000-8000-000000000000`;
const [ANNA, BORIS] = [name(1), name(2)];
const helloOf = (n: number) => sequence(32, n);
const HELLO = helloOf(0x40);

/** Отрезок автора: поколения с `run` по `last`. */
async function segment(run: number, last: number, helloId = HELLO): Promise<OwnGeneration[]> {
  const all = [await freshGeneration(ROOM, helloId, run, sequence(32, run + 1))];
  while (all.at(-1)!.g < last) all.push(await continuedGeneration(all.at(-1)!));
  return all;
}
/** Поколение, от которого хранилищу нужны только имя, номера и звено. */
const cheap = (g: number, run = g, sender = HELLO) =>
  ({ room: ROOM, sender, g, run, cc: Uint8Array.from([1, ...sequence(31, g)]) }) as unknown as Generation;
const keyOf = async (content: ContentKeys, author: Member, g: number, helloId = HELLO) => {
  const key = await content.chatKey(author, toHex(helloId), g);
  return key && toHex(key);
};
/** Каждый массив, до которого из хранилища можно дотянуться. */
function reachable(value: unknown, seen = new Set<unknown>()): Uint8Array[] {
  if (value instanceof Uint8Array) return [value];
  if (value === null || typeof value !== 'object' || value instanceof Set || seen.has(value)) return [];
  seen.add(value);
  const inner = value instanceof Map ? [...value.values()] : Object.values(value);
  return inner.flatMap((one) => reachable(one, seen));
}
const isSecret = (bytes: Uint8Array) => toHex(bytes) !== toHex(ROOM) && toHex(bytes) !== toHex(HELLO);
const wiped = (bytes: Uint8Array) => bytes.every((byte) => byte === 0);
const covers = (content: ContentKeys, author: Member, g: number, helloId = HELLO) =>
  content.covers(author, toHex(helloId), g);
const ranges = (content: ContentKeys, author: Member, upTo = 40) =>
  Array.from({ length: upTo }, (_, i) => i + 1).filter((g) => covers(content, author, g));

describe('ключи содержимого: своё знание', () => {
  it('ключ каждого поколения отрезка от первого известного до последнего — тот же, что у автора', async () => {
    const content = new ContentKeys();
    const all = await segment(3, 9);
    for (const generation of all.slice(2)) content.learn(BORIS, generation);
    expect(ranges(content, BORIS)).toEqual([5, 6, 7, 8, 9]);
    for (const { g, chat } of all)
      expect(await keyOf(content, BORIS, g), `${g}`).toBe(g < 5 ? null : toHex(chat));
    expect(await keyOf(content, BORIS, 10)).toBeNull();
    expect(await keyOf(content, ANNA, 5)).toBeNull();
    expect(content.size).toBe(1);
  });

  it('пропущенное поколение того же отрезка выводится: отрезок один', async () => {
    const content = new ContentKeys();
    const all = await segment(3, 9);
    content.learn(BORIS, all[0]!);
    content.learn(BORIS, all[6]!);
    expect(await keyOf(content, BORIS, 6)).toBe(toHex(all[3]!.chat));
  });

  it('свежее поколение — новый отрезок: из прежнего в него не вывести, и того, что между ними, нет', async () => {
    const content = new ContentKeys();
    const [first, second] = [await segment(1, 2), await segment(5, 5)];
    for (const generation of [...first, ...second]) content.learn(BORIS, generation);
    expect(ranges(content, BORIS)).toEqual([1, 2, 5]);
    expect(await keyOf(content, BORIS, 5)).toBe(toHex(second[0]!.chat));
    expect(content.size).toBe(2);
  });

  it('сказанное раньше первого ключа автора: помнится и тогда, когда все его отрезки уступили место; чужой карточке не засчитано', () => {
    const content = new ContentKeys();
    const precedes = (author: Member, g: number, hello = HELLO) => content.precedes(author, toHex(hello), g);
    expect(precedes(BORIS, 1)).toBe(false);
    content.learn(BORIS, cheap(5, 3));
    for (const g of [9, 12]) content.learn(BORIS, cheap(g));
    expect([1, 4, 5, 7, 12].map((g) => precedes(BORIS, g))).toEqual([true, true, false, false, false]);
    for (let g = 100; g < 100 + SEGMENTS_MAX; g++) content.learn(BORIS, cheap(g));
    expect(covers(content, BORIS, 5)).toBe(false);
    expect([4, 5, 9].map((g) => precedes(BORIS, g))).toEqual([true, false, false]);
    expect([precedes(ANNA, 1), precedes(BORIS, 4, helloOf(0x41))]).toEqual([false, false]);
    content.learn(BORIS, cheap(8, 8, helloOf(0x41)));
    expect([7, 8].map((g) => precedes(BORIS, g, helloOf(0x41)))).toEqual([true, false]);
    content.wipe();
    expect(precedes(BORIS, 1, helloOf(0x41))).toBe(false);
  });

  it('хранит свою копию: поколение затёрто — ключ чата прежний', async () => {
    const content = new ContentKeys();
    const [first] = await segment(1, 1);
    const chat = toHex(first!.chat);
    content.learn(BORIS, first!);
    for (const value of Object.values(first!)) if (value instanceof Uint8Array) value.fill(0);
    expect(await keyOf(content, BORIS, 1)).toBe(chat);
  });

  it('секрета поколения и его ключей в хранилище нет — только звено цепочки чата', async () => {
    const content = new ContentKeys();
    const all = await segment(1, 3);
    for (const generation of all) content.learn(BORIS, generation);
    expect(reachable(content).filter(isSecret).map(toHex)).toEqual([toHex(all[0]!.cc)]);
  });

  it('новое ли узнали: повтор и то, что внутри отрезка, — нет', () => {
    const content = new ContentKeys();
    expect(content.learn(BORIS, cheap(5, 3))).toBe(true);
    expect(content.learn(BORIS, cheap(5, 3))).toBe(false);
    expect(content.learn(BORIS, cheap(7, 3))).toBe(true);
    expect(content.learn(BORIS, cheap(6, 3))).toBe(false);
  });

  it('вперёд — не дальше предела: за ним — своя запись, и ключ есть у обоих концов', async () => {
    const content = new ContentKeys();
    content.learn(BORIS, cheap(1));
    content.learn(BORIS, cheap(1 + FORWARD_MAX, 1));
    expect(content.size).toBe(1);
    expect(await keyOf(content, BORIS, 1 + FORWARD_MAX)).not.toBeNull();
    content.learn(BORIS, cheap(0xfffffff0, 1));
    expect(content.size).toBe(2);
    expect(await keyOf(content, BORIS, 0xfffffff0)).not.toBeNull();
    expect(covers(content, BORIS, 2 + FORWARD_MAX)).toBe(false);
  });

  it('другая карточка той же строки: прежние ключи ей не принадлежат и затёрты', async () => {
    const content = new ContentKeys();
    const [first] = await segment(1, 1);
    content.learn(BORIS, first!);
    const before = reachable(content).filter(isSecret);
    content.learn(BORIS, cheap(1, 1, helloOf(0x90)));
    expect(before.every(wiped)).toBe(true);
    expect(await keyOf(content, BORIS, 1)).toBeNull();
    expect(covers(content, BORIS, 1)).toBe(false);
    expect(await keyOf(content, BORIS, 1, helloOf(0x90))).not.toBeNull();
  });
});

describe('ключи содержимого: автор подписал несовместимое', () => {
  it('начала отрезков чередуются: пересечений нет, верно сказанное позже, вытесненное затёрто', async () => {
    const content = new ContentKeys();
    const [first, second] = [await segment(100, 104), await segment(103, 108)];
    content.learn(BORIS, first[0]!);
    content.learn(BORIS, second[0]!);
    const twin = reachable(content).filter(isSecret).at(-1)!;
    expect(ranges(content, BORIS, 120)).toEqual([100, 101, 102, 103].filter((g) => g === 100 || g === 103));
    content.learn(BORIS, first[4]!);
    expect(wiped(twin)).toBe(true);
    expect(content.size).toBe(1);
    expect(await keyOf(content, BORIS, 103)).toBe(toHex(first[3]!.chat));
    content.learn(BORIS, second[3]!);
    expect(ranges(content, BORIS, 120)).toEqual([100, 101, 102, 106]);
    expect(await keyOf(content, BORIS, 102)).toBe(toHex(first[2]!.chat));
    expect(await keyOf(content, BORIS, 106)).toBe(toHex(second[3]!.chat));
  });

  it('новый отрезок начат раньше прежнего: прежний ушёл целиком', async () => {
    const content = new ContentKeys();
    content.learn(BORIS, cheap(5));
    content.learn(BORIS, cheap(7, 3));
    expect(ranges(content, BORIS)).toEqual([7]);
    expect(content.size).toBe(1);
  });
});

describe('ключи содержимого: кого автор назвал', () => {
  const HELLO_HEX = toHex(HELLO);
  const named = (content: ContentKeys, hid: string, upTo = 12) =>
    Array.from({ length: upTo }, (_, i) => i + 1).filter((g) => content.names(BORIS, HELLO_HEX, g, hid));

  it('список — последний в отрезке; говорит о поколениях от начала отрезка до подписанного', () => {
    const content = new ContentKeys();
    content.learn(BORIS, cheap(4, 3));
    content.signed(BORIS, 4, ['aa']);
    content.learn(BORIS, cheap(6, 3));
    content.signed(BORIS, 6, ['aa', 'bb']);
    expect(named(content, 'bb')).toEqual([3, 4, 5, 6]);
    content.learn(BORIS, cheap(9));
    content.signed(BORIS, 9, ['aa', 'cc']);
    expect(named(content, 'aa')).toEqual([3, 4, 5, 6, 9]);
    expect(named(content, 'bb')).toEqual([3, 4, 5, 6]);
    expect(named(content, 'cc')).toEqual([9]);
    expect(named(content, 'dd')).toEqual([]);
  });

  it('кого числит получателем сейчас, говорит последний список — каким бы ни был отрезок сообщения', () => {
    const content = new ContentKeys();
    const now = (hid: string, hello = HELLO_HEX) => content.namesNow(BORIS, hello, hid);
    expect(now('aa')).toBe(false);
    content.learn(BORIS, cheap(4));
    content.signed(BORIS, 4, ['aa']);
    expect([now('aa'), now('bb'), now('aa', toHex(helloOf(0x90)))]).toEqual([true, false, false]);
    content.learn(BORIS, cheap(6));
    content.signed(BORIS, 6, ['bb']);
    expect([now('aa'), now('bb')]).toEqual([false, true]);
    expect(named(content, 'aa')).toEqual([4]);
    content.wipe();
    expect(now('bb')).toBe(false);
  });

  it('списка ещё нет, автор другой или карточка другая — никого', () => {
    const content = new ContentKeys();
    content.learn(BORIS, cheap(4));
    expect(named(content, 'aa')).toEqual([]);
    content.signed(BORIS, 4, ['aa']);
    content.signed(ANNA, 4, ['aa']);
    expect(content.names(ANNA, HELLO_HEX, 4, 'aa')).toBe(false);
    expect(content.names(BORIS, toHex(helloOf(0x90)), 4, 'aa')).toBe(false);
    content.wipe();
    expect(named(content, 'aa')).toEqual([]);
  });
});

describe('ключи содержимого: длинный отрезок', () => {
  /** Шагов вперёд, на которые ушла криптография. */
  const steps = () =>
    vi.mocked(csk1.laterChatLink).mock.calls.reduce((sum, [link, g]) => sum + g - link.e, 0);

  it.each([
    ['разом', (gs: number[], key: (g: number) => Promise<unknown>) => Promise.all(gs.map(key))],
    [
      'по одному, от новых к старым',
      async (gs: number[], key: (g: number) => Promise<unknown>) => {
        for (const g of gs) await key(g);
      },
    ],
  ])('пятьдесят сообщений в его конце, %s: отрезок выведен один раз', async (_, read) => {
    const content = new ContentKeys();
    content.learn(BORIS, cheap(1));
    content.learn(BORIS, cheap(1 + FORWARD_MAX, 1));
    vi.mocked(csk1.laterChatLink).mockClear();
    await read(
      Array.from({ length: 50 }, (_, i) => 1 + FORWARD_MAX - i),
      (g) => keyOf(content, BORIS, g),
    );
    expect(steps()).toBeLessThanOrEqual(FORWARD_MAX + 50 * STRIDE);
    expect(content.size).toBe(1);
  });

  it('запомненные звенья верны и уходят вместе с отрезком', async () => {
    const content = new ContentKeys();
    const all = await segment(1, 3 * STRIDE);
    content.learn(BORIS, all[0]!);
    content.learn(BORIS, all.at(-1)!);
    for (const g of [3 * STRIDE, STRIDE + 1, STRIDE, 1])
      expect(await keyOf(content, BORIS, g), `${g}`).toBe(toHex(all[g - 1]!.chat));
    const links = reachable(content).filter(isSecret);
    expect(links.map(toHex)).toEqual([0, STRIDE, 2 * STRIDE].map((at) => toHex(all[at]!.cc)));
    content.learn(BORIS, cheap(1, 1, helloOf(0x90)));
    expect(links.every(wiped)).toBe(true);
  });

  it('отрезок ушёл, пока его выводили: ключа нет, выведенное затёрто', async () => {
    const content = new ContentKeys();
    content.learn(BORIS, cheap(1));
    content.learn(BORIS, cheap(1000, 1));
    const kept = () => reachable(content) as Bytes[];
    const { result, left } = await unwiped(async () => {
      const key = content.chatKey(BORIS, toHex(HELLO), 1000);
      for (let i = 0; i < 40; i++) await Promise.resolve();
      content.wipe();
      return key;
    }, kept);
    expect([result, left]).toEqual([null, []]);
  });
});

describe('ключи содержимого: пределы', () => {
  it('у автора — не больше предела; уходят не понадобившиеся, самое новое остаётся', async () => {
    const content = new ContentKeys();
    for (let g = 1; g <= SEGMENTS_MAX; g++) content.learn(BORIS, cheap(g));
    await keyOf(content, BORIS, 1);
    await keyOf(content, BORIS, 2);
    for (let g = 1; g <= 10; g++) content.learn(BORIS, cheap(SEGMENTS_MAX + g));
    expect(content.size).toBe(SEGMENTS_MAX);
    expect(ranges(content, BORIS, 14)).toEqual([1, 2, 13, 14]);
    expect(covers(content, BORIS, SEGMENTS_MAX + 10)).toBe(true);
  });

  it('понадобились все — уходит то, что понадобилось раньше прочих', async () => {
    const content = new ContentKeys();
    const all = Array.from({ length: SEGMENTS_MAX }, (_, i) => i + 1);
    for (const g of all) content.learn(BORIS, cheap(g));
    for (const g of all.toReversed()) await keyOf(content, BORIS, g);
    content.learn(BORIS, cheap(SEGMENTS_MAX + 1));
    expect(covers(content, BORIS, SEGMENTS_MAX)).toBe(false);
    expect(covers(content, BORIS, 1)).toBe(true);
  });

  it('всего — не больше предела; нужный ключ каждого автора остаётся, ушедшее затёрто', () => {
    const content = new ContentKeys();
    const authors = Array.from({ length: 30 }, (_, i) => name(i + 1));
    const secrets: Uint8Array[] = [];
    for (let g = 1; g <= 200; g++)
      for (const author of authors) {
        content.learn(author, cheap(g));
        if (g === 1) secrets.push(...reachable(content).filter(isSecret));
      }
    expect(content.size).toBe(SEGMENTS_TOTAL_MAX);
    for (const author of authors) expect(covers(content, author, 200)).toBe(true);
    expect(authors.some((author) => covers(content, author, 1))).toBe(false);
    expect(secrets.every(wiped)).toBe(true);
  });

  it('отправителей больше предела — и новое всё равно входит', () => {
    const content = new ContentKeys();
    for (let n = 1; n <= SEGMENTS_TOTAL_MAX + 5; n++) content.learn(name(n), cheap(1));
    expect(content.size).toBe(SEGMENTS_TOTAL_MAX);
    expect(covers(content, name(SEGMENTS_TOTAL_MAX + 5), 1)).toBe(true);
    expect(covers(content, name(1), 1)).toBe(false);
  });
});

describe('ключи содержимого: конец', () => {
  it('затёрто всё, и после конца не берётся ничего', async () => {
    const content = new ContentKeys();
    const all = await segment(1, 4);
    content.learn(BORIS, all[2]!);
    content.learn(BORIS, cheap(7));
    const secrets = reachable(content).filter(isSecret);
    expect(secrets).toHaveLength(2);
    content.wipe();
    expect(secrets.every(wiped)).toBe(true);
    expect(content.size).toBe(0);
    expect(content.learn(BORIS, all[3]!)).toBe(false);
    expect(await keyOf(content, BORIS, 3)).toBeNull();
    expect(reachable(content).filter(isSecret)).toEqual([]);
  });

  it('вывод ключа не оставляет в памяти ничего, кроме запомненного', async () => {
    const content = new ContentKeys();
    const all = await segment(1, 100);
    content.learn(BORIS, all[9]!);
    content.learn(BORIS, all[99]!);
    const key = await unwiped(
      () => content.chatKey(BORIS, toHex(HELLO), 100),
      (it) => [...(reachable(content) as Bytes[]), ...(it ? [it] : [])],
    );
    expect(key.left).toEqual([]);
    expect(toHex(key.result!)).toBe(toHex(all[99]!.chat));
  });
});
