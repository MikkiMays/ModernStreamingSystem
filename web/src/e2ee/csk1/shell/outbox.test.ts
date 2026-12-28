// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest';
import * as csk1 from '..';
import type { Bytes, SignedKey } from '..';
import type { Effect, Machine, Member } from '../state';
import { Cards } from './cards';
import { toHex } from './hex';
import { createIdentity, type Identity } from './identity';
import { Outbox } from './outbox';
import { FakeEnv, FakeTransport } from './testing';
import { Vault } from './vault';

vi.mock('..', { spy: true });

const ROOM = '10111213-1415-1617-1819-1a1b1c1d1e1f';
const [ANNA, BORIS, VERA, GLEB] = ['1', '2', '3', '4'].map(
  (digit) => `${digit.repeat(8)}-0000-4000-8000-000000000000`,
) as [Member, Member, Member, Member];
const row = (member: Member): Promise<Identity> =>
  createIdentity({ room: ROOM, member, name: member.slice(0, 1), avatar: null, link: null });
type KeyEffect = Extract<Effect, { type: 'post.key' }>;

/** Отправляющая сторона Анны; Борис и Вера закреплены, Глеб — нет. */
async function sending() {
  const [me, boris, vera, gleb] = (await Promise.all([ANNA, BORIS, VERA, GLEB].map(row))) as [
    Identity,
    Identity,
    Identity,
    Identity,
  ];
  const cards = new Cards(me, {} as Machine, () => {});
  cards.pin(BORIS, boris.card);
  cards.pin(VERA, vera.card);
  const [vault, transport, env] = [new Vault(), new FakeTransport(), new FakeEnv(5)];
  const answers: [number, string][] = [];
  const outbox = new Outbox(me, cards, vault, transport, env, (id, result) => answers.push([id, result]));
  const hids = (...to: Identity[]) => to.map(({ card }) => toHex(card.hid)).sort();
  const effect = (over: Partial<KeyEffect> = {}): KeyEffect => ({
    ...{ type: 'post.key', id: 1, g: 1, run: 1, list: hids(boris, vera), boxes: [BORIS, VERA] },
    ...over,
  });
  /** Что получит `to` из команды: проверенное тело и поколение из пакета. */
  const receive = async (to: Identity, index = -1) => {
    const { data, boxes } = transport.commands('key').at(index)!;
    const body = (await csk1.acceptKey(data as Bytes, me.room, me.card))!;
    const box = boxes!.get(csk1.bytesToUuid(to.member));
    const pair = await csk1.pairKey(to.ek.privateKey, me.card.ekKey);
    return { body, opened: box ? await csk1.openBox(pair, body, to.card, box as Bytes) : null };
  };
  return { me, boris, vera, gleb, cards, vault, transport, env, answers, outbox, hids, effect, receive };
}

const answered = () => new Promise<void>((resolve) => queueMicrotask(() => queueMicrotask(resolve)));

beforeEach(() => void vi.clearAllMocks());

describe('post.key [О4]', () => {
  it('свежее поколение — ровно 32 байта порта случайности, и они же — секрет в хранилище', async () => {
    const { env, me, outbox, vault, effect } = await sending();
    await outbox.key(effect());
    expect(env.drawn.map(({ length }) => length)).toEqual([32, 12, 12]);
    const own = vault.own(1)!;
    expect(own.gs).toEqual(env.drawn[0]);
    expect(own).toMatchObject({ origin: 'own', g: 1, run: 1, sender: me.card.helloId, room: me.room });
  });

  it('взятое у порта случайности после вывода затёрто [О3]', async () => {
    const { env, outbox, effect } = await sending();
    const taken: Uint8Array[] = [];
    const random = env.random.bind(env);
    vi.spyOn(env, 'random').mockImplementation((length) => {
      taken.push(random(length));
      return taken.at(-1)!;
    });
    await outbox.key(effect());
    expect(taken[0]).toEqual(new Uint8Array(32));
  });

  it('продолженное — вывод из своего предыдущего, случайности на него не тратится', async () => {
    const { env, outbox, vault, effect } = await sending();
    await outbox.key(effect());
    const expected = await csk1.continuedGeneration(vault.own(1)!);
    env.drawn.length = 0;
    await outbox.key(effect({ id: 2, g: 2 }));
    expect(vault.own(2)!.gs).toEqual(expected.gs);
    expect(vault.own(2)!.run).toBe(1);
    expect(env.drawn.map(({ length }) => length)).toEqual([12, 12]);
  });

  it('каждому — пакет, который открывает только он; команда — обычная, не повторная выдача', async () => {
    const { boris, vera, gleb, outbox, receive, transport, vault, effect } = await sending();
    await outbox.key(effect());
    const [command] = transport.commands('key');
    expect(command).toMatchObject({ kind: 'key', only: false });
    expect([...command!.boxes!.keys()]).toEqual([BORIS, VERA]);
    for (const to of [boris, vera]) expect((await receive(to)).opened!.gs).toEqual(vault.own(1)!.gs);
    const { body } = await receive(gleb);
    const pair = await csk1.pairKey(gleb.ek.privateKey, (await sending()).me.card.ekKey);
    for (const box of command!.boxes!.values())
      expect(await csk1.openBox(pair, body, boris.card, box as Bytes)).toBeNull();
  });

  it('поколение лежит в хранилище раньше любой отправки', async () => {
    const { outbox, transport, vault, effect } = await sending();
    const kept: boolean[] = [];
    vi.spyOn(transport, 'post').mockImplementation(async () => (kept.push(vault.own(1) !== null), 'ok'));
    await outbox.key(effect());
    expect(kept).toEqual([true]);
  });

  it('пустой список — поколение создано, команды нет', async () => {
    const { outbox, transport, vault, effect } = await sending();
    await outbox.key(effect({ list: [], boxes: [] }));
    expect(vault.own(1)).not.toBeNull();
    expect(transport.posted).toEqual([]);
    expect(csk1.buildKey).not.toHaveBeenCalled();
  });

  it('продолженное без предыдущего — исключение: случайным его не заменяют', async () => {
    const { env, outbox, transport, vault, effect } = await sending();
    await expect(outbox.key(effect({ g: 3 }))).rejects.toThrow('no own generation');
    expect([vault.own(3), transport.posted, env.drawn]).toEqual([null, [], []]);
  });

  it('пакет строке без закреплённой карточки — исключение, и ничего не отправлено', async () => {
    const { boris, gleb, hids, outbox, transport, effect } = await sending();
    const wrong = effect({ list: hids(boris, gleb), boxes: [BORIS, GLEB] });
    await expect(outbox.key(wrong)).rejects.toThrow('no pinned card');
    expect(transport.posted).toEqual([]);
  });

  it('пакет строке не из списка тела — исключение раньше любого запечатывания', async () => {
    const { boris, hids, outbox, transport, effect } = await sending();
    await expect(outbox.key(effect({ list: hids(boris) }))).rejects.toThrow('not in the signed list');
    expect(csk1.sealBox).not.toHaveBeenCalled();
    expect(transport.posted).toEqual([]);
  });
});

describe('ответ ядра', () => {
  it.each(['ok', 'rate', 'rejected'] as const)('%s доходит с номером команды', async (result) => {
    const { answers, outbox, transport, effect } = await sending();
    await outbox.key(effect({ id: 7 }));
    transport.posted[0]!.answer(result);
    await answered();
    expect(answers).toEqual([[7, result]]);
  });

  it('lost — тишина: повтор назначит модуль', async () => {
    const { answers, outbox, transport, effect } = await sending();
    await outbox.key(effect());
    transport.posted[0]!.answer('lost');
    await answered();
    expect(answers).toEqual([]);
  });

  it('отправку не ждут: действие исполнено, когда команда отдана порту', async () => {
    const { answers, outbox, transport, effect } = await sending();
    await outbox.key(effect());
    expect(transport.posted).toHaveLength(1);
    expect(answers).toEqual([]);
  });
});

describe('post.again и post.reissue', () => {
  it('повтор — побайтно та же команда, ответ — с тем же номером', async () => {
    const { answers, outbox, transport, env, effect } = await sending();
    await outbox.key(effect({ id: 4 }));
    env.drawn.length = 0;
    outbox.again(4);
    const [first, second] = transport.commands('key');
    expect(second).toEqual(first);
    expect(env.drawn).toEqual([]);
    transport.posted[1]!.answer('ok');
    await answered();
    expect(answers).toEqual([[4, 'ok']]);
  });

  it('повторить можно только последнюю команду', async () => {
    const { outbox, effect } = await sending();
    expect(() => outbox.again(1)).toThrow('last');
    await outbox.key(effect({ id: 1 }));
    await outbox.key(effect({ id: 2, g: 2 }));
    expect(() => outbox.again(1)).toThrow('last');
    outbox.again(2);
    // Поколение без команды сменило последнюю: повторять больше нечего.
    await outbox.key(effect({ id: 3, g: 3, list: [], boxes: [] }));
    expect(() => outbox.again(2)).toThrow('last');
    expect(() => outbox.again(3)).toThrow('last');
  });

  it('повторная выдача — то же тело, новый пакет одному и only; каждый раз — новый iv', async () => {
    const { boris, outbox, receive, transport, vault, answers, effect } = await sending();
    await outbox.key(effect());
    await outbox.reissue(1, BORIS);
    await outbox.reissue(1, BORIS);
    const [first, second, third] = transport.commands('key');
    for (const command of [second!, third!]) {
      expect(command).toMatchObject({ kind: 'key', only: true, data: first!.data });
      expect([...command.boxes!.keys()]).toEqual([BORIS]);
    }
    const ivs = [first!, second!, third!].map(({ boxes }) => toHex(boxes!.get(BORIS)!.slice(0, 12)));
    expect(new Set(ivs).size).toBe(3);
    for (const index of [1, 2]) expect((await receive(boris, index)).opened!.gs).toEqual(vault.own(1)!.gs);
    // Об отказе в повторной выдаче модулю не сообщают: получатель попросит снова.
    transport.posted[1]!.answer('rejected');
    await answered();
    expect(answers).toEqual([]);
  });

  it('повторная выдача не последнего поколения, строке без карточки или не из списка — исключение', async () => {
    const { boris, hids, outbox, transport, effect } = await sending();
    await expect(outbox.reissue(1, BORIS)).rejects.toThrow('last');
    await outbox.key(effect({ list: hids(boris), boxes: [BORIS] }));
    vi.mocked(csk1.sealBox).mockClear();
    await expect(outbox.reissue(2, BORIS)).rejects.toThrow('last');
    await expect(outbox.reissue(1, VERA)).rejects.toThrow('not in the signed list');
    await expect(outbox.reissue(1, GLEB)).rejects.toThrow('no pinned card');
    expect(csk1.sealBox).not.toHaveBeenCalled();
    expect(transport.posted).toHaveLength(1);
  });
});

describe('карточка, need и beat', () => {
  it('своя карточка уходит теми же байтами каждый раз, ответ — вызывающему', async () => {
    const { me, outbox, transport } = await sending();
    const [first, second] = [outbox.postCard(), outbox.postCard()];
    expect(transport.commands('card')).toEqual([
      { kind: 'card', data: me.card.bytes },
      { kind: 'card', data: me.card.bytes },
    ]);
    transport.posted[0]!.answer('rate');
    transport.posted[1]!.answer('ok');
    expect(await Promise.all([first, second])).toEqual(['rate', 'ok']);
  });

  it('need: записи и подсказки по порядку байтов, получатели — строки записей', async () => {
    const { me, outbox, transport } = await sending();
    outbox.need({
      type: 'post.need',
      asks: [
        { member: VERA, haveList: 5, haveKey: 0xffffffff },
        { member: BORIS, haveList: 0, haveKey: 0 },
      ],
      vias: [
        { member: GLEB, g: 9 },
        { member: BORIS, g: 2 },
      ],
    });
    const [command] = transport.commands('need');
    expect(command).toMatchObject({ kind: 'need', to: [BORIS, VERA] });
    const need = csk1.parseNeed(command!.data as Bytes, me.room)!;
    expect(csk1.bytesToUuid(need.member)).toBe(ANNA);
    expect(need.asks.map((ask) => ({ ...ask, sender: csk1.bytesToUuid(ask.sender) }))).toEqual([
      { sender: BORIS, haveList: 0, haveKey: 0 },
      { sender: VERA, haveList: 5, haveKey: 0xffffffff },
    ]);
    expect(need.vias.map(({ voucher, g }) => [csk1.bytesToUuid(voucher), g])).toEqual([
      [BORIS, 2],
      [GLEB, 9],
    ]);
  });

  it('beat подписан ключом отметки своего поколения, номер последнего сообщения чата — какой назван', async () => {
    const { me, outbox, transport, vault, effect } = await sending();
    await outbox.key(effect());
    await outbox.beat(1, 41);
    const [command] = transport.commands('beat');
    const beat = csk1.parseBeat(command!.data as Bytes, me.room)!;
    expect(beat).toMatchObject({ g: 1, chatSeq: 41 });
    expect(await csk1.beatAuthentic(beat, vault.own(1)!.beat)).toBe(true);
    await expect(outbox.beat(2, 41)).rejects.toThrow('no own generation');
  });
});

describe('тело и поколение', () => {
  it('секрет запечатан тем поколением, что лежит в хранилище, под телом, что подписано', async () => {
    const { outbox, vault, effect } = await sending();
    await outbox.key(effect());
    for (const [, body, , generation] of vi.mocked(csk1.sealBox).mock.calls) {
      expect((body as SignedKey).g).toBe(1);
      expect(generation).toBe(vault.own(1));
    }
  });
});
