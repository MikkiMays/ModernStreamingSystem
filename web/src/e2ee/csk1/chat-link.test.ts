// @vitest-environment node
import { afterEach, describe, expect, it, vi } from 'vitest';
import { chatLinkKey, laterChatLink } from './chat-link';
import { continuedGeneration, freshGeneration, type Generation } from './derive';
import { ROOM, sequence, toHex, unwiped } from './test-kit';

const helloId = sequence(32, 0x40);
afterEach(() => void vi.restoreAllMocks());

describe('цепочка чата отрезка (§4)', () => {
  const linkOf = ({ room, sender, g, cc }: Generation) => ({ room, sender, e: g, cc });
  /** Поколения отрезка с третьего по `last`. */
  const segment = async (last: number) => {
    const all = [await freshGeneration(ROOM, helloId, 3, sequence(32, 7))];
    while (all.at(-1)!.g < last) all.push(await continuedGeneration(all.at(-1)!));
    return all;
  };

  it('из звена `e` — звено и ключ каждого следующего поколения отрезка, те же, что у автора', async () => {
    const all = await segment(8);
    for (const from of all)
      for (const to of all.filter(({ g }) => g >= from.g)) {
        const link = await laterChatLink(linkOf(from), to.g);
        expect(link).toEqual({ room: ROOM, sender: helloId, e: to.g, cc: to.cc });
        expect(toHex(await chatLinkKey(link))).toBe(toHex(to.chat));
      }
  });

  it('назад не выводится: RangeError', async () => {
    const [, second] = await segment(4);
    await expect(laterChatLink(linkOf(second!), 3)).rejects.toThrow(RangeError);
  });

  it('ответ — своя память, даже когда выводить нечего; звено вызывающего цело', async () => {
    const [first] = await segment(3);
    const link = linkOf(first!);
    const copy = await laterChatLink(link, 3);
    copy.cc.fill(0);
    expect(toHex(link.cc)).toBe(toHex(first!.cc));
    expect(first!.cc.some((byte) => byte !== 0)).toBe(true);
  });

  it('затёртое звено — RangeError, и ни один ключ не выводится', async () => {
    const link = { room: ROOM, sender: helloId, e: 3, cc: new Uint8Array(32) };
    const derived = vi.spyOn(crypto.subtle, 'deriveBits');
    await expect(laterChatLink(link, 4)).rejects.toThrow(RangeError);
    await expect(chatLinkKey(link)).rejects.toThrow(RangeError);
    expect(derived).not.toHaveBeenCalled();
  });

  it('промежуточных звеньев в памяти не остаётся — и когда вывод прервался', async () => {
    const [first] = await segment(3);
    const link = linkOf(first!);
    const far = await unwiped(
      () => laterChatLink(link, 40),
      (it) => [link.cc, it.cc],
    );
    expect(far.seen).toBeGreaterThan(36);
    expect(far.left).toEqual([]);
    const cut = await unwiped(
      () => laterChatLink(link, 40).catch(() => null),
      () => [link.cc],
      20,
    );
    expect(cut.left).toEqual([]);
  });
});
