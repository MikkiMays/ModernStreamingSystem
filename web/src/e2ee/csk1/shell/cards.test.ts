// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest';
import * as csk1 from '..';
import { createMachine, type Machine, type Member } from '../state';
import { flip, sequence } from '../test-kit';
import { Cards } from './cards';
import { toHex } from './hex';
import { createIdentity, type Identity } from './identity';

vi.mock('..', { spy: true });

const ROOM = '10111213-1415-1617-1819-1a1b1c1d1e1f';
const [ANNA, BORIS, VERA] = ['1', '2', '3'].map(
  (digit) => `${digit.repeat(8)}-0000-4000-8000-000000000000`,
) as [Member, Member, Member];
const link = (from = 0x40, gen = 0) => ({ k: sequence(16, from), gen });
const row = (
  member: Member,
  options: Partial<Parameters<typeof createIdentity>[0]> = {},
): Promise<Identity> =>
  createIdentity({ room: ROOM, member, name: member.slice(0, 1), avatar: null, link: link(), ...options });

/** Приёмная строки: модуль состояния отвечает `pin`, если не сказано иное. */
async function reception(options: { me?: Identity; verdict?: ReturnType<Machine['verdict']> } = {}) {
  const me = options.me ?? (await row(ANNA));
  const metrics: string[] = [];
  const verdict = vi.fn((): ReturnType<Machine['verdict']> => options.verdict ?? 'pin');
  const cards = new Cards(me, { verdict } as unknown as Machine, (name) => metrics.push(name));
  return { me, metrics, verdict, cards };
}

beforeEach(() => void vi.clearAllMocks());

describe('приём карточки [О2]', () => {
  it('честная карточка — факт: отпечатки, имя и своя проверка ссылки', async () => {
    const { cards, metrics, verdict } = await reception();
    const boris = await row(BORIS);
    const admitted = await cards.admit(BORIS, boris.card.bytes);
    const [helloId, hid] = [toHex(boris.card.helloId), toHex(boris.card.hid)];
    expect(admitted!.fact).toEqual({ member: BORIS, helloId, hid, linked: true, name: '2' });
    expect(admitted!.card.bytes).toEqual(boris.card.bytes);
    expect(verdict).toHaveBeenCalledExactlyOnceWith(BORIS, helloId, hid);
    expect(metrics).toEqual([]);
  });

  it('linked — только своей проверкой: без секрета у себя, без доказательства, с другим секретом — false', async () => {
    const without = await reception({ me: await row(ANNA, { link: null }) });
    const boris = await row(BORIS);
    expect((await without.cards.admit(BORIS, boris.card.bytes))!.fact.linked).toBe(false);
    const { cards } = await reception();
    for (const other of [link(0x41), link(0x40, 1), null]) {
      const card = (await row(BORIS, { link: other })).card.bytes;
      expect((await cards.admit(BORIS, card))!.fact.linked).toBe(false);
    }
  });

  it('доказательство — только для своего поколения ссылки: карточка, назвавшая другое, не проверена', async () => {
    const [boris, avatar] = [await row(BORIS), new Uint8Array(32)];
    // Подпись верна и ключ доказательства тот самый, а поколение ссылки в карточке — чужое.
    const core = { room: boris.room, member: boris.member, ik: boris.ik.publicRaw, ek: boris.ek.publicRaw };
    const cardOf = (gen: number) =>
      csk1.buildCard({ ...core, name: 'B', avatar, gen }, boris.linkProofKey, boris.ik.privateKey);
    for (const [gen, linked] of [
      [0, true],
      [1, false],
    ] as const) {
      const { cards } = await reception();
      expect((await cards.admit(BORIS, (await cardOf(gen)).bytes))!.fact.linked).toBe(linked);
    }
  });

  it('изменённый байт имени, ключа, доказательства или подписи — не карточка', async () => {
    const { cards, metrics } = await reception();
    const { bytes } = (await row(BORIS)).card;
    // PREFIX 21, MEMBER 16, IK 65, EK 65, длина имени 1, имя 1; подпись — последние 64.
    const spoiled = [21 + 3, 37 + 10, 102 + 10, 168, bytes.length - 70, bytes.length - 1];
    for (const at of spoiled) expect(await cards.admit(BORIS, flip(bytes, at * 8 + 7))).toBeNull();
    expect(metrics).toEqual(spoiled.map(() => 'card_bad'));
  });

  it('карточка одной строки, отданная ядром за другую, — не карточка', async () => {
    const { cards, metrics } = await reception();
    expect(await cards.admit(VERA, (await row(BORIS)).card.bytes)).toBeNull();
    expect(await cards.admit('not a row', (await row(BORIS)).card.bytes)).toBeNull();
    expect(metrics).toEqual(['card_bad', 'card_bad']);
  });

  it('карточка другой встречи — не карточка', async () => {
    const { cards, metrics } = await reception();
    const other = await row(BORIS, { room: ROOM.replace('1011', '2011') });
    expect(await cards.admit(BORIS, other.card.bytes)).toBeNull();
    expect(metrics).toEqual(['card_bad']);
  });

  it.each([
    ['conflict', ['card_conflict']],
    ['gone', ['card_gone']],
    ['full', ['card_limit']],
    ['same', []],
    ['self', []],
  ] as const)('заведомый отказ %s: подпись не проверяется', async (verdict, expected) => {
    const { cards, metrics } = await reception({ verdict });
    const { bytes } = (await row(BORIS)).card;
    vi.mocked(csk1.acceptCard).mockClear();
    expect(await cards.admit(BORIS, bytes)).toBeNull();
    expect(csk1.acceptCard).not.toHaveBeenCalled();
    expect(metrics).toEqual(expected);
  });

  it('спрошен настоящий модуль: вторая карточка закреплённой строки — conflict, прежняя — same', async () => {
    const me = await row(ANNA);
    const machine = createMachine({
      me: ANNA,
      hid: toHex(me.card.hid),
      helloId: toHex(me.card.helloId),
      hasLink: true,
      rejoins: { count: 0, lastAt: null },
    });
    const metrics: string[] = [];
    const cards = new Cards(me, machine, (name) => metrics.push(name));
    const [first, second] = [await row(BORIS), await row(BORIS)];
    const admitted = (await cards.admit(BORIS, first.card.bytes))!;
    machine.feed({ type: 'card', at: 1, card: admitted.fact });
    expect(await cards.admit(BORIS, first.card.bytes)).toBeNull();
    expect(metrics).toEqual([]);
    expect(await cards.admit(BORIS, second.card.bytes)).toBeNull();
    expect(await cards.admit(ANNA, me.card.bytes)).toBeNull();
    expect(metrics).toEqual(['card_conflict']);
  });

  it('мусор и пустые байты — null без исключения', async () => {
    const { cards, metrics } = await reception();
    const garbage = [
      new Uint8Array(0),
      sequence(1),
      sequence(266),
      sequence(300),
      sequence(419),
      sequence(100_000),
    ];
    for (const bytes of garbage) expect(await cards.admit(BORIS, bytes)).toBeNull();
    expect(metrics).toEqual(garbage.map(() => 'card_bad'));
  });

  it('проверено и сохранено одно и то же: буфер, изменённый на ходу, карточку не меняет', async () => {
    const { cards } = await reception();
    const { bytes, helloId } = (await row(BORIS)).card;
    const buffer = bytes.slice();
    const admitting = cards.admit(BORIS, buffer);
    buffer.fill(0);
    expect((await admitting)!.card.helloId).toEqual(helloId);
  });
});

describe('закреплённые карточки', () => {
  it('закрепляет не приём, а действие; открепление забывает', async () => {
    const { cards } = await reception();
    const { card } = (await cards.admit(BORIS, (await row(BORIS)).card.bytes))!;
    expect(cards.get(BORIS)).toBeNull();
    cards.pin(BORIS, card);
    expect(cards.get(BORIS)).toBe(card);
    expect(cards.isLinked(BORIS)).toBe(true);
    expect(cards.members()).toEqual([BORIS]);
    cards.unpin(BORIS);
    expect(cards.get(BORIS)).toBeNull();
    expect(cards.isLinked(BORIS)).toBe(false);
    expect(cards.members()).toEqual([]);
  });

  it('карточка, чья ссылка не доказана, и закреплённая — не проверена', async () => {
    const { cards } = await reception();
    const { card } = (await cards.admit(BORIS, (await row(BORIS, { link: null })).card.bytes))!;
    cards.pin(BORIS, card);
    expect(cards.isLinked(BORIS)).toBe(false);
  });

  it('парный ключ считается один раз на закрепление и одинаков у обеих сторон', async () => {
    const [anna, boris] = [await row(ANNA), await row(BORIS)];
    const [mine, his] = [await reception({ me: anna }), await reception({ me: boris })];
    mine.cards.pin(BORIS, boris.card);
    his.cards.pin(ANNA, anna.card);
    vi.mocked(csk1.pairKey).mockClear();
    const pairs = await Promise.all([mine.cards.pair(BORIS), mine.cards.pair(BORIS)]);
    expect(pairs[0]).toBe(pairs[1]);
    expect(await mine.cards.pair(BORIS)).toBe(pairs[0]);
    expect(csk1.pairKey).toHaveBeenCalledTimes(1);

    // Ключ неизвлекаем, поэтому сверяется делом: запечатанное одной стороной открывает другая.
    const generation = await csk1.freshGeneration(anna.room, anna.card.helloId, 1, sequence(32, 7));
    const body = await csk1.buildKey({ g: 1, run: 1, list: [boris.card.hid] }, anna.card, anna.ik.privateKey);
    const box = await csk1.sealBox(pairs[0]!, body, boris.card, generation, sequence(12));
    const opened = await csk1.openBox(await his.cards.pair(ANNA), body, boris.card, box);
    expect(opened!.gs).toEqual(generation.gs);

    mine.cards.unpin(BORIS);
    await expect(mine.cards.pair(BORIS)).rejects.toThrow('no pinned card');
    mine.cards.pin(BORIS, boris.card);
    vi.mocked(csk1.pairKey).mockClear();
    await mine.cards.pair(BORIS);
    expect(csk1.pairKey).toHaveBeenCalledTimes(1);
  });

  it('неудавшееся согласование не помнится: следующая просьба считает заново', async () => {
    const mine = await reception();
    const boris = await row(BORIS);
    mine.cards.pin(BORIS, boris.card);
    vi.mocked(csk1.pairKey).mockClear();
    vi.mocked(csk1.pairKey).mockRejectedValueOnce(new Error('refused'));
    const both = await Promise.allSettled([mine.cards.pair(BORIS), mine.cards.pair(BORIS)]);
    expect(both.map(({ status }) => status)).toEqual(['rejected', 'rejected']);
    expect(csk1.pairKey).toHaveBeenCalledTimes(1);
    expect((await mine.cards.pair(BORIS)).type).toBe('secret');
    expect(csk1.pairKey).toHaveBeenCalledTimes(2);
  });

  it('опоздавшая неудача прежней карточки не трогает согласованного с новой', async () => {
    const mine = await reception();
    const [first, second] = [await row(BORIS), await row(BORIS)];
    mine.cards.pin(BORIS, first.card);
    let refuse = (_: Error) => {};
    vi.mocked(csk1.pairKey).mockImplementationOnce(() => new Promise((_, reject) => (refuse = reject)));
    const late = mine.cards.pair(BORIS);
    mine.cards.pin(BORIS, second.card);
    const pair = await mine.cards.pair(BORIS);
    refuse(new Error('refused'));
    await expect(late).rejects.toThrow('refused');
    expect(await mine.cards.pair(BORIS)).toBe(pair);
  });
});
