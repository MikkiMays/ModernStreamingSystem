// @vitest-environment node
import { createHash } from 'node:crypto';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { type Bytes, compare, concat, u32, u8 } from './bytes';
import { acceptCard, buildCard, type Card } from './card';
import {
  boxKey,
  continuedGeneration,
  freshGeneration,
  type OwnGeneration,
  pairKey,
  type PairKey,
  type ReceivedGeneration,
} from './derive';
import {
  acceptKey,
  advanceGeneration,
  BOX_CONTINUED_BYTES,
  BOX_FRESH_BYTES,
  buildKey,
  type KeyMessage,
  openBox,
  parseKey,
  sealBox,
  type SignedKey,
  verifyKey,
} from './key';
import { aesGcmSeal, sign } from './prim';
import {
  flip,
  hex,
  person,
  type Person,
  property,
  type Random,
  ROOM,
  secretsOf,
  sequence,
  toHex,
  unwiped,
} from './test-kit';

let alice: Person;
let bob: Person;
let carol: Person;
let dave: Person;
let ab: PairKey;

const IV = sequence(12, 0xe0);
const sorted = (...list: Bytes[]) => list.sort(compare);

beforeAll(async () => {
  [alice, bob, carol, dave] = (await Promise.all(
    [0x20, 0x30, 0x40, 0x50].map((from) => person(sequence(16, from))),
  )) as [Person, Person, Person, Person];
  ab = await pairKey(alice.ek.privateKey, bob.ek.publicKey);
});
// Упавшая проверка не оставляет перехват WebCrypto следующим.
afterEach(() => vi.restoreAllMocks());

interface Body {
  room: Bytes;
  member: Bytes;
  g: number;
  run: number;
  list: Bytes[];
}
const body = (changes: Partial<Body> = {}): Body => ({
  room: ROOM,
  member: alice.member,
  g: 6,
  run: 5,
  list: sorted(bob.card.hid, carol.card.hid),
  ...changes,
});
/** Встреча и строка — из карточки отправителя; остальное — как в `body`. */
const build = ({ g = 6, run = 5, list = body().list }: Partial<Pick<Body, 'g' | 'run' | 'list'>> = {}) =>
  buildKey({ g, run, list }, alice.card, alice.ik.privateKey);
/** Карточка той же строки в другой встрече: подпись её верна, но там. */
const elsewhere = (who: Person) => buildCard({ ...who.card, room: flip(ROOM) }, null, who.ik.privateKey);

/** Раскладка §5.1, записанная второй раз: любые поля, в том числе неверные. */
function layout(changes: Partial<Body & { type: number; count: number; tail: Bytes }> = {}): Bytes {
  const field = { type: 0x10, tail: new Uint8Array(0), ...body(), ...changes };
  return concat(
    hex('63736b31'),
    u8(field.type),
    field.room,
    field.member,
    u32(field.g),
    u32(field.run),
    u8(field.count ?? field.list.length),
    ...field.list,
    field.tail,
  );
}
const signed = async (bytes: Bytes, who = alice) => concat(bytes, await sign(who.ik.privateKey, bytes));

/** Затёртое поколение: все три секрета сразу и каждый по одному. */
const wipedParts = (() => {
  const zero = new Uint8Array(32);
  return [{ gs: zero, cc: zero, bk: zero }, { gs: zero }, { cc: zero }, { bk: zero }];
})();

const listOf = (count: number) => Array.from({ length: count }, (_, i) => concat(u8(i), sequence(15)));

describe('сообщение `key` (§5.1)', () => {
  it('раскладка, хэш тела — без подписи', async () => {
    const message = await build();
    expect(toHex(message.body)).toBe(toHex(layout()));
    expect(toHex(message.bytes)).toBe(toHex(concat(message.body, message.signature)));
    expect(toHex(message.bodyHash)).toBe(createHash('sha256').update(layout()).digest('hex'));
  });

  it('размеры: тело 46 + 16·count; на 33 получателя сообщение — 638 байт', async () => {
    for (const count of [0, 1, 33, 64])
      expect((await build({ list: listOf(count) })).body).toHaveLength(46 + 16 * count);
    expect((await build({ list: listOf(33) })).bytes).toHaveLength(638);
  });

  it('разобранное — то же, что собранное; подпись сходится', async () => {
    const message = await build();
    const { signer, ...rest } = message;
    expect(await parseKey(message.bytes, ROOM)).toEqual(rest);
    expect(toHex(signer)).toBe(toHex(alice.card.helloId));
    expect(await acceptKey(message.bytes, ROOM, alice.card)).toEqual(message);
  });

  it('пустой список принимается', async () => {
    const { bytes } = await build({ list: [] });
    expect((await acceptKey(bytes, ROOM, alice.card))!.list).toEqual([]);
  });

  it('крайние значения: g = run = 1, наибольшие u32, 64 записи', async () => {
    for (const changes of [
      { g: 1, run: 1 },
      { g: 0xfffffffe, run: 0xfffffffe },
      { g: 0xfffffffe, run: 1 },
      { list: listOf(64) },
    ])
      expect(await parseKey((await build(changes)).bytes, ROOM)).not.toBeNull();
  });

  const wrong: [string, () => Parameters<typeof layout>[0]][] = [
    ['g = 0', () => ({ g: 0, run: 0 })],
    ['g = 0xFFFFFFFF', () => ({ g: 0xffffffff })],
    ['run = 0', () => ({ run: 0 })],
    ['run > g', () => ({ run: 7 })],
    ['65 записей', () => ({ list: listOf(65) })],
    ['список не по возрастанию', () => ({ list: listOf(3).reverse() })],
    ['повтор в списке', () => ({ list: [listOf(1)[0]!, listOf(1)[0]!] })],
  ];

  it.each(wrong)('отказ: %s — и RangeError у сборки', async (_, changes) => {
    expect(await parseKey(await signed(layout(changes())), ROOM)).toBeNull();
    await expect(build(changes() as Partial<Body>)).rejects.toThrow(RangeError);
  });

  it.each<[string, () => Parameters<typeof layout>[0]]>([
    ['чужой тип', () => ({ type: 0x20 })],
    ['чужой ROOM', () => ({ room: flip(ROOM) })],
    ['счётчик больше списка', () => ({ count: 3 })],
    ['счётчик меньше списка', () => ({ count: 1 })],
    ['счётчик 255', () => ({ count: 255 })],
    ['лишний байт под подписью', () => ({ tail: hex('00') })],
    ['лишняя запись под подписью', () => ({ tail: sequence(16) })],
  ])('отказ: %s', async (_, changes) => {
    expect(await parseKey(await signed(layout(changes())), ROOM)).toBeNull();
  });

  it('отказ: лишний байт в конце, на байт короче, любая неполная длина', async () => {
    const { bytes } = await build();
    expect(await parseKey(concat(bytes, hex('00')), ROOM)).toBeNull();
    for (let length = 0; length < bytes.length; length++)
      expect(await parseKey(bytes.slice(0, length), ROOM)).toBeNull();
    expect(await parseKey(bytes, flip(ROOM))).toBeNull();
  });

  it('неверный вход сборки — RangeError', async () => {
    for (const changes of [{ g: 2 ** 32 }, { list: [sequence(15)] }, { list: [sequence(17)] }])
      await expect(build(changes)).rejects.toThrow(RangeError);
  });

  it('сборка не отдаёт того, что не принял бы получатель: свой hid в списке, чужой ключ подписи', async () => {
    const own = sorted(alice.card.hid, bob.card.hid);
    await expect(build({ list: own })).rejects.toThrow(RangeError);
    await expect(build({ list: [alice.card.hid] })).rejects.toThrow(RangeError);
    const [{ g, run, list }, foreign] = [body(), bob.ik.privateKey];
    await expect(buildKey({ g, run, list }, alice.card, foreign)).rejects.toThrow(RangeError);
  });
});

describe('подпись сообщения', () => {
  /** Обе дороги проверки обязаны отвечать одинаково. */
  const check = async (bytes: Bytes, sender: Card, room = ROOM) => {
    const message = (await parseKey(bytes, room))!;
    expect(message).not.toBeNull();
    const [verified, accepted] = [await verifyKey(message, sender), await acceptKey(bytes, room, sender)];
    expect(verified).toEqual(accepted);
    return verified;
  };

  it('верна — тело отдано с отпечатком карточки, чьим ключом проверено', async () => {
    const { bytes } = await build();
    const key = (await check(bytes, alice.card))!;
    expect(toHex(key.bytes)).toBe(toHex(bytes));
    expect(toHex(key.signer)).toBe(toHex(alice.card.helloId));
  });

  it('чужой ключ, испорченная подпись, испорченное тело — null', async () => {
    const { bytes } = await build();
    expect(await check(await signed(layout(), bob), alice.card)).toBeNull();
    expect(await check(flip(bytes, bytes.length * 8 - 1), alice.card)).toBeNull();
    const badGeneration = flip(bytes, (21 + 16) * 8);
    expect((await parseKey(badGeneration, ROOM))!.g).toBe(0x80000006);
    expect(await check(badGeneration, alice.card)).toBeNull();
  });

  it('MEMBER тела — другая строка: null, чьей бы подписью ни было', async () => {
    const bytes = await signed(layout({ member: bob.member }));
    expect(await check(bytes, alice.card)).toBeNull();
    expect(await check(bytes, bob.card)).toBeNull();
  });

  it('свой hid в списке — null', async () => {
    const bytes = await signed(layout({ list: sorted(alice.card.hid, bob.card.hid) }));
    expect(await check(bytes, alice.card)).toBeNull();
    // И тогда, когда карточку стёрли сразу после вызова: приёмка мягче от этого не становится.
    const message = (await parseKey(bytes, ROOM))!;
    for (const ask of [
      (card: Card) => verifyKey(message, card),
      (card: Card) => acceptKey(bytes, ROOM, card),
    ]) {
      const card = { ...alice.card, hid: alice.card.hid.slice() };
      const answer = ask(card);
      card.hid.fill(0);
      expect(await answer).toBeNull();
    }
  });

  it('карточка другой встречи — null, хотя строка и ключ подписи те же', async () => {
    const foreign = await elsewhere(alice);
    expect(await check((await build()).bytes, foreign)).toBeNull();
    // И наоборот: тело той, другой, встречи верно подписано, но принято может быть только в ней.
    const other = await signed(layout({ room: flip(ROOM) }));
    expect(await check(other, alice.card, flip(ROOM))).toBeNull();
    expect(await check(other, foreign, flip(ROOM))).not.toBeNull();
    expect(await acceptKey(other, ROOM, foreign)).toBeNull();
  });

  it('не разобралось — null', async () => {
    expect(await acceptKey((await build()).bytes.slice(1), ROOM, alice.card)).toBeNull();
  });
});

describe('проверенное тело — единственный вход к секрету (§5.2, §8.4)', () => {
  let key: SignedKey;
  let fresh: OwnGeneration;
  let received: ReceivedGeneration;
  let box: Bytes;

  beforeAll(async () => {
    fresh = await freshGeneration(ROOM, alice.card.helloId, 5, sequence(32, 0x80));
    const list = body().list;
    const start = await build({ g: 5, run: 5, list });
    received = (await openBox(ab, start, bob.card, await sealBox(ab, start, bob.card, fresh, IV)))!;
    key = await build({ list });
    box = await sealBox(ab, key, bob.card, await continuedGeneration(fresh), IV);
  });

  const notVerified = new TypeError('csk1: the signature of this key message was not verified');

  /** Всё, что выглядит как проверенное тело, но получено не одной из трёх функций. */
  const lookalikes = async (): Promise<[string, SignedKey][]> => [
    ['разобранное, но не проверенное', (await parseKey(key.bytes, ROOM)) as SignedKey],
    ['то же с приписанным signer', { ...(await parseKey(key.bytes, ROOM))!, signer: key.signer }],
    ['копия проверенного', { ...key }],
    ['замороженная копия', Object.freeze({ ...key })],
    ['переехавшее через structuredClone', structuredClone(key)],
    ['наследник проверенного', Object.create(key) as SignedKey],
  ];

  it('неподписанному телу секрета не дают: TypeError у запечатывания, открытия и вывода вперёд', async () => {
    const own = await continuedGeneration(fresh);
    for (const [name, wrong] of await lookalikes()) {
      for (const refused of [
        sealBox(ab, wrong, bob.card, own, IV),
        openBox(ab, wrong, bob.card, box),
        advanceGeneration(wrong, bob.card, received),
      ])
        // Именно отказ перечня проверенных: иной `TypeError` дало бы и само отсутствие `signer`.
        await expect(refused, name).rejects.toThrow(notVerified);
    }
    expect(await openBox(ab, key, bob.card, box)).not.toBeNull();
    expect(await advanceGeneration(key, bob.card, received)).not.toBeNull();
  });

  it('годятся все три дороги: своё собранное, проверенное, принятое', async () => {
    const parsed = (await parseKey(key.bytes, ROOM))!;
    for (const good of [
      key,
      (await verifyKey(parsed, alice.card))!,
      (await acceptKey(key.bytes, ROOM, alice.card))!,
    ])
      expect((await openBox(ab, good, bob.card, box))!.g).toBe(6);
  });

  it('проверенное заморожено и памяти с разобранным не делит', async () => {
    const parsed = (await parseKey(key.bytes, ROOM))!;
    const verified = (await verifyKey(parsed, alice.card))!;
    expect(Object.isFrozen(verified) && Object.isFrozen(verified.list)).toBe(true);
    expect(() => verified.list.push(dave.card.hid)).toThrow(TypeError);
    for (const field of [parsed.room, parsed.member, parsed.body, parsed.bodyHash, parsed.signature])
      field.fill(0);
    parsed.bytes.fill(0);
    parsed.list.forEach((hid) => hid.fill(0));
    parsed.list.length = 0;
    Object.assign(parsed, { g: 1, run: 1 });
    expect(verified).toEqual(key);
    expect(toHex(verified.signer)).toBe(toHex(alice.card.helloId));
    expect(verified.signer.buffer).not.toBe(alice.card.helloId.buffer);
  });

  it('поля берутся из подписанных байтов, а не из переданного объекта', async () => {
    const parsed = (await parseKey(key.bytes, ROOM))!;
    const altered = { ...parsed, g: 7, run: 7, list: sorted(dave.card.hid), member: bob.member };
    expect(await verifyKey(altered, alice.card)).toEqual(key);
  });
});

describe('пакет получателю (§5.2)', () => {
  let fresh: OwnGeneration;
  let continued: OwnGeneration;
  let freshKey: SignedKey;
  let key: SignedKey;

  beforeAll(async () => {
    fresh = await freshGeneration(ROOM, alice.card.helloId, 5, sequence(32, 0x80));
    continued = await continuedGeneration(fresh);
    freshKey = await build({ g: 5, run: 5 });
    key = await build();
  });

  const seal = (generation = continued, under = key, iv = IV, to = bob.card) =>
    sealBox(ab, under, to, generation, iv);
  const open = async (box: Bytes, under = key, me = bob.card, pair?: PairKey) =>
    openBox(pair ?? (await pairKey(bob.ek.privateKey, alice.ek.publicKey)), under, me, box);
  /** Тело, подписанное и проверенное ключом `who`: чужим отправителям тоже нужны настоящие. */
  const keyOf = async (who: Person, changes: Partial<Body> = {}) =>
    (await acceptKey(await signed(layout({ member: who.member, ...changes }), who), ROOM, who.card))!;
  const asReceived = (generation: OwnGeneration) => ({ ...generation, origin: 'received' });

  it('60 байт у свежего, 124 у продолженного; начинается с iv', async () => {
    expect([BOX_FRESH_BYTES, BOX_CONTINUED_BYTES]).toEqual([60, 124]);
    const boxes = [await seal(fresh, freshKey), await seal()] as const;
    expect(boxes[0]).toHaveLength(60);
    expect(boxes[1]).toHaveLength(124);
    for (const box of boxes) expect(toHex(box.slice(0, 12))).toBe(toHex(IV));
  });

  it('получатель получает то же поколение — все поля; отмечено оно как полученное', async () => {
    expect(await open(await seal(fresh, freshKey), freshKey)).toEqual(asReceived(fresh));
    const opened = await open(await seal());
    expect(opened).toEqual(asReceived(continued));
    expect(Object.keys(opened!)).toHaveLength(9 + 3);
  });

  it('запечатать можно только строке из списка тела и своей встречи — RangeError', async () => {
    await expect(seal(continued, key, IV, dave.card)).rejects.toThrow(RangeError);
    await expect(seal(continued, await build({ list: [carol.card.hid] }))).rejects.toThrow(RangeError);
    await expect(seal(continued, await build({ list: [] }))).rejects.toThrow(RangeError);
    // `hid` в списке — именно той карточки, но карточка из другой встречи.
    const foreign = await elsewhere(bob);
    const under = await build({ list: [foreign.hid] });
    await expect(seal(continued, under, IV, foreign)).rejects.toThrow(RangeError);
  });

  it('получателю не из списка верно запечатанный пакет не открывается, и до ключа дело не доходит', async () => {
    const sealed = async (under: SignedKey, to: Person) => {
      const pair = await pairKey(alice.ek.privateKey, to.ek.publicKey);
      const sealKey = await boxKey(pair, under.bodyHash, alice.card.helloId, to.card.helloId);
      return concat(IV, await aesGcmSeal(sealKey, IV, concat(continued.gs, continued.cc, continued.bk)));
    };
    const toDave = await pairKey(dave.ek.privateKey, alice.ek.publicKey);
    const box = await sealed(key, dave);
    const derive = vi.spyOn(crypto.subtle, 'deriveBits');
    expect(await open(box, key, dave.card, toDave)).toBeNull();
    // Отказ списка — раньше отказа длины: и он ничего не выводит.
    expect(await open(box.slice(0, 60), key, dave.card, toDave)).toBeNull();
    expect(derive).not.toHaveBeenCalled();
    derive.mockRestore();
    // Тот же пакет под телом, где его `hid` есть, открылся бы: отвергает именно список.
    const listed = await build({ list: sorted(bob.card.hid, dave.card.hid) });
    expect(await open(await sealed(listed, dave), listed, dave.card, toDave)).toEqual(asReceived(continued));
  });

  it('моя карточка из другой встречи — null, хотя её `hid` в списке', async () => {
    const foreign = await elsewhere(bob);
    const under = await build({ list: [foreign.hid] });
    const sealKey = await boxKey(ab, under.bodyHash, alice.card.helloId, foreign.helloId);
    const box = concat(IV, await aesGcmSeal(sealKey, IV, concat(continued.gs, continued.cc, continued.bk)));
    expect(await open(box, under, foreign)).toBeNull();
  });

  it('два пакета одному получателю с разными iv различны, и оба открываются', async () => {
    const [one, two] = [await seal(), await seal(continued, key, flip(IV))];
    expect(toHex(one.slice(12))).not.toBe(toHex(two.slice(12)));
    expect(await open(one)).toEqual(asReceived(continued));
    expect(await open(two)).toEqual(asReceived(continued));
  });

  it('другой парный ключ — null', async () => {
    const wrong = await pairKey(carol.ek.privateKey, alice.ek.publicKey);
    expect(await open(await seal(), key, bob.card, wrong)).toBeNull();
    // И целиком чужой пакет: карточка и ключ другого получателя из того же списка.
    expect(await open(await seal(), key, carol.card, wrong)).toBeNull();
  });

  it('другое тело — другое поколение, отрезок или список, каждое по отдельности — null', async () => {
    const box = await seal();
    expect(await open(box, await build({ g: 7 }))).toBeNull();
    expect(await open(box, await build({ run: 4 }))).toBeNull();
    expect(await open(box, await build({ list: [bob.card.hid] }))).toBeNull();
    expect(await open(box, await build({ list: sorted(bob.card.hid, dave.card.hid) }))).toBeNull();
    expect(await open(box, await build())).toEqual(asReceived(continued));
  });

  it('пакет, отправленный обратно под телом получателя, — null', async () => {
    // Тело боба называет алису получателем и во всём остальном такое же; направление самого ключа — в derive.test.ts.
    const back = await keyOf(bob, { list: sorted(alice.card.hid, carol.card.hid) });
    expect(await open(await seal(), back, alice.card, ab)).toBeNull();
  });

  it('тело другого отправителя или другая карточка той же строки на любой из сторон — null', async () => {
    const box = await seal();
    const renamed = (who: Person) => buildCard({ ...who.card, name: 'Other' }, null, who.ik.privateKey);
    expect(await open(box, await keyOf(carol, { list: [bob.card.hid] }))).toBeNull();
    // То же тело, проверенное другой карточкой алисы: ключ пакета привязан к `helloId`, а не к строке.
    const other = (await acceptKey(key.bytes, ROOM, await renamed(alice)))!;
    expect(toHex(other.signer)).not.toBe(toHex(key.signer));
    expect(await open(box, other)).toBeNull();
    const mine = await renamed(bob);
    expect(await open(box, await build({ list: sorted(bob.card.hid, mine.hid) }), mine)).toBeNull();
  });

  it('испорченный байт в любом месте — null', async () => {
    const box = await seal(fresh, freshKey);
    for (let byte = 0; byte < box.length; byte++)
      expect(await open(flip(box, byte * 8 + (byte % 8)), freshKey)).toBeNull();
  });

  it('не та длина пакета — null', async () => {
    const box = await seal();
    const pair = await pairKey(bob.ek.privateKey, alice.ek.publicKey);
    const derive = vi.spyOn(crypto.subtle, 'deriveBits');
    for (const wrong of [
      box.slice(0, -1),
      concat(box, hex('00')),
      box.slice(0, 60),
      box.slice(0, 27),
      hex(''),
    ])
      expect(await open(wrong, key, bob.card, pair)).toBeNull();
    // Длина видна без ключа: до вывода дело не доходит.
    expect(derive).not.toHaveBeenCalled();
    derive.mockRestore();
  });

  it('открытый текст не того вида под верным ключом — null', async () => {
    // Так запечатал бы неисправный отправитель: ключ, iv и тело верны, неверна только длина открытого текста.
    const sealed = async (under: KeyMessage, plain: Bytes) => {
      const sealKey = await boxKey(ab, under.bodyHash, alice.card.helloId, bob.card.helloId);
      return concat(IV, await aesGcmSeal(sealKey, IV, plain));
    };
    expect(await open(await sealed(key, fresh.gs))).toBeNull();
    expect(await open(await sealed(key, sequence(95)))).toBeNull();
    expect(await open(await sealed(key, sequence(97)))).toBeNull();
    expect(await open(await sealed(freshKey, sequence(96)), freshKey)).toBeNull();
    expect(await open(await sealed(freshKey, sequence(33)), freshKey)).toBeNull();
    expect(await open(await sealed(key, sequence(96)))).not.toBeNull();
  });

  it('пакет свежего поколения, подложенный к телу продолженного того же номера, — null', async () => {
    const freshSix = await freshGeneration(ROOM, alice.card.helloId, 6, sequence(32, 0x90));
    const box = await seal(freshSix, await build({ g: 6, run: 6 }));
    expect(await open(box, key)).toBeNull();
    expect(await open(await seal(), await build({ g: 6, run: 6 }))).toBeNull();
  });

  it('поколение не от этого тела, iv не 12 байт — RangeError', async () => {
    await expect(seal(fresh)).rejects.toThrow(RangeError);
    await expect(seal({ ...continued, run: 6 })).rejects.toThrow(RangeError);
    await expect(seal({ ...continued, g: 7 })).rejects.toThrow(RangeError);
    await expect(seal(continued, key, sequence(16))).rejects.toThrow(RangeError);
  });

  it.each([
    ['другого отправителя', () => freshGeneration(ROOM, carol.card.helloId, 5, fresh.gs)],
    ['другой встречи', () => freshGeneration(flip(ROOM), alice.card.helloId, 5, fresh.gs)],
  ])('поколение %s под этим телом не раздают — RangeError, и до ключа дело не доходит', async (_, make) => {
    const wrong = await make();
    const spies = [vi.spyOn(crypto.subtle, 'deriveBits'), vi.spyOn(crypto.subtle, 'encrypt')];
    await expect(seal(wrong, freshKey)).rejects.toThrow(RangeError);
    for (const spy of spies) expect(spy).not.toHaveBeenCalled();
  });

  it('открытое поколение помнит встречу тела и того, чьей карточкой оно проверено', async () => {
    for (const [generation, under] of [
      [fresh, freshKey],
      [continued, key],
    ] as const) {
      const { room, sender } = (await open(await seal(generation, under), under))!;
      expect([toHex(room), toHex(sender)]).toEqual([toHex(under.room), toHex(under.signer)]);
      expect(room.buffer).not.toBe(under.room.buffer);
      expect(sender.buffer).not.toBe(under.signer.buffer);
    }
  });

  it('затёртое поколение не раздают — RangeError, и до ключа дело не доходит', async () => {
    const spies = [vi.spyOn(crypto.subtle, 'deriveBits'), vi.spyOn(crypto.subtle, 'encrypt')];
    for (const [generation, under] of [
      [fresh, freshKey],
      [continued, key],
    ] as const)
      for (const zeros of wipedParts)
        await expect(seal({ ...generation, ...zeros }, under)).rejects.toThrow(
          new RangeError('csk1: generation secret is wiped'),
        );
    for (const spy of spies) expect(spy).not.toHaveBeenCalled();
  });

  /** Пакет от участника, который запечатал верно, но не секреты, а нули: у себя такого не соберёт `sealBox`. */
  const zeroBoxes = async (): Promise<[string, Bytes, SignedKey][]> => {
    const sealed = async (under: SignedKey, ...plain: Bytes[]) => {
      const sealKey = await boxKey(ab, under.bodyHash, alice.card.helloId, bob.card.helloId);
      return concat(IV, await aesGcmSeal(sealKey, IV, concat(...plain)));
    };
    const { gs, cc, bk } = continued;
    const zero = new Uint8Array(32);
    return [
      ['свежий, GS', await sealed(freshKey, zero), freshKey],
      ['продолженный, GS', await sealed(key, zero, cc, bk), key],
      ['продолженный, CC', await sealed(key, gs, zero, bk), key],
      ['продолженный, BK', await sealed(key, gs, cc, zero), key],
    ];
  };

  it('нулевой секрет в пакете — null, где бы из трёх он ни стоял', async () => {
    for (const [name, box, under] of await zeroBoxes()) expect(await open(box, under), name).toBeNull();
  });

  it('сообщения участника до `RangeError` вывода вперёд не доводят: от нулевого пакета выводить нечего', async () => {
    const later = await build({ g: 7 });
    for (const [name, box, under] of await zeroBoxes()) {
      const received = await open(box, under);
      const advanced = received && advanceGeneration(later, bob.card, received);
      await expect(Promise.resolve(advanced), name).resolves.toBeNull();
    }
    // Та же дорога с настоящим пакетом: тело годится, дело было в нулях.
    expect((await advanceGeneration(later, bob.card, (await open(await seal()))!))!.g).toBe(7);
  });

  it('раздают только своё поколение: полученное — TypeError', async () => {
    const received = (await open(await seal()))!;
    for (const wrong of [received, { ...continued, origin: undefined }])
      await expect(seal(wrong as never)).rejects.toThrow(TypeError);
  });

  it('другая верная подпись того же тела: хэш тела, ключи и пакет не меняются', async () => {
    const again = (await acceptKey(await signed(key.body), ROOM, alice.card))!;
    expect(toHex(again.signature)).not.toBe(toHex(key.signature));
    expect(toHex(again.bodyHash)).toBe(toHex(key.bodyHash));
    expect(toHex(await seal(continued, again))).toBe(toHex(await seal()));
    expect(await open(await seal(), again)).toEqual(asReceived(continued));
  });

  it('другая верная подпись карточки: пакет открывается', async () => {
    const { signed: data } = alice.card;
    const again = (await acceptCard(await signed(data), ROOM, alice.member))!;
    expect(toHex(again.signature)).not.toBe(toHex(alice.card.signature));
    const under = (await acceptKey(key.bytes, ROOM, again))!;
    expect(await open(await seal(), under)).toEqual(asReceived(continued));
  });

  it('после пакета в памяти не остаётся ни ключа, ни открытого текста; чужое цело', async () => {
    const pair = await pairKey(bob.ek.privateKey, alice.ek.publicKey);
    const before = secretsOf(continued).map(toHex);
    for (const [generation, under] of [
      [fresh, freshKey],
      [continued, key],
    ] as const) {
      const sealed = await unwiped(
        () => sealBox(ab, under, bob.card, generation, IV),
        () => [],
      );
      expect(sealed.seen).toBeGreaterThanOrEqual(3);
      expect(sealed.left).toEqual([]);
      const opened = await unwiped(
        () => openBox(pair, under, bob.card, sealed.result),
        (it) => secretsOf(it!),
      );
      expect(opened.result).toEqual(asReceived(generation));
      expect(opened.seen).toBeGreaterThan(8);
      expect(opened.left).toEqual([]);
      // Отказ после расшифровки затирает так же.
      const broken = await unwiped(
        () => openBox(pair, under, bob.card, flip(sealed.result, 200)),
        () => [],
      );
      expect(broken.result).toBeNull();
      expect(broken.left).toEqual([]);
    }
    expect(secretsOf(continued).map(toHex)).toEqual(before);
  });
});

describe('вывод вперёд по подписанному телу (§8.2, 5б)', () => {
  let from: ReceivedGeneration;
  let steps: OwnGeneration[];
  const helloId = () => alice.card.helloId;

  /** Поколение, полученное бобом пакетом: отрезок начинается с 3. */
  beforeAll(async () => {
    const fresh = await freshGeneration(ROOM, helloId(), 3, sequence(32, 0x80));
    steps = [fresh];
    while (steps.length < 6) steps.push(await continuedGeneration(steps.at(-1)!));
    from = await receivedAt(3);
  });
  const own = (g: number) => steps[g - 3]!;
  const receivedAt = async (g: number) => {
    const key = await build({ g, run: 3 });
    return (await openBox(ab, key, bob.card, await sealBox(ab, key, bob.card, own(g), IV)))!;
  };
  const advance = async (g: number, run: number, start = from, me = bob.card) =>
    advanceGeneration(await build({ g, run }), me, start);

  it('три шага разом — то же, что три продолжения подряд; ответ — полученное поколение', async () => {
    const expected = { ...own(6), origin: 'received' };
    expect(await advance(6, 3)).toEqual(expected);
    expect(await advance(6, 3, await receivedAt(4))).toEqual(expected);
    expect(await advance(6, 3, (await advance(5, 3))!)).toEqual(expected);
  });

  it('не дальше 64 поколений', async () => {
    expect((await advance(67, 3))!.g).toBe(67);
    expect(await advance(68, 3)).toBeNull();
    expect(await advance(0xfffffffe, 3)).toBeNull();
  });

  it('в чужой отрезок — null, даже если номер секрета не меньше его начала', async () => {
    const late = await receivedAt(8);
    expect(late.run).toBe(3);
    for (const run of [2, 7, 8, 9]) expect(await advance(9, run, late)).toBeNull();
    expect((await advance(9, 3, late))!.g).toBe(9);
  });

  it('назад и на месте — null', async () => {
    const late = await receivedAt(4);
    expect(await advance(4, 3, late)).toBeNull();
    expect(await advance(3, 3, late)).toBeNull();
  });

  it('моего `hid` в списке нет — null: секрет поколения только тем, кто в его списке', async () => {
    expect(await advance(4, 3, from, dave.card)).toBeNull();
    const without = await build({ g: 4, run: 3, list: [carol.card.hid] });
    expect(await advanceGeneration(without, bob.card, from)).toBeNull();
    expect(await advanceGeneration(await build({ g: 4, run: 3, list: [] }), bob.card, from)).toBeNull();
  });

  /** Отказ, при котором ни один ключ не выводится. */
  const refused = async (key: SignedKey, me: Card, start: ReceivedGeneration) => {
    const derive = vi.spyOn(crypto.subtle, 'deriveBits');
    expect(await advanceGeneration(key, me, start)).toBeNull();
    expect(derive).not.toHaveBeenCalled();
    derive.mockRestore();
  };

  it('секрет другого отправителя — null, хотя отрезок и номер подходят', async () => {
    const carols = async (g: number) => {
      const list = sorted(alice.card.hid, bob.card.hid);
      return buildKey({ g, run: 3, list }, carol.card, carol.ik.privateKey);
    };
    const pair = await pairKey(carol.ek.privateKey, bob.ek.publicKey);
    const fresh = await freshGeneration(ROOM, carol.card.helloId, 3, sequence(32, 0x80));
    const third = await carols(3);
    const theirs = (await openBox(pair, third, bob.card, await sealBox(pair, third, bob.card, fresh, IV)))!;
    await refused(await build({ g: 4, run: 3 }), bob.card, theirs);
    expect((await advanceGeneration(await carols(4), bob.card, theirs))!.g).toBe(4);
  });

  it('секрет из другой встречи — null', async () => {
    const there = await freshGeneration(flip(ROOM), helloId(), 3, sequence(32, 0x80));
    await refused(await build({ g: 4, run: 3 }), bob.card, { ...there, origin: 'received' });
  });

  it('моя карточка из другой встречи — null, хотя её `hid` в списке', async () => {
    const foreign = await elsewhere(bob);
    await refused(await build({ g: 4, run: 3, list: [foreign.hid] }), foreign, from);
  });

  it('секрет, стёртый сразу после вызова: ответ тот же, что от целого', async () => {
    const key = await build({ g: 5, run: 3 });
    const mine = await receivedAt(4);
    const pending = advanceGeneration(key, bob.card, mine);
    for (const bytes of [mine.gs, mine.cc, mine.bk, mine.room, mine.sender]) bytes.fill(0);
    expect(await pending).toEqual({ ...own(5), origin: 'received' });
  });

  it('секрет, стёртый до вызова, вперёд не выводят — RangeError, и ни один ключ не выводится', async () => {
    const key = await build({ g: 5, run: 3 });
    const derive = vi.spyOn(crypto.subtle, 'deriveBits');
    for (const zeros of wipedParts)
      await expect(advanceGeneration(key, bob.card, { ...from, ...zeros })).rejects.toThrow(
        new RangeError('csk1: generation secret is wiped'),
      );
    expect(derive).not.toHaveBeenCalled();
  });

  it('ответ помнит встречу и отправителя — своими копиями', async () => {
    const key = await build({ g: 4, run: 3 });
    const { room, sender } = (await advanceGeneration(key, bob.card, from))!;
    expect([toHex(room), toHex(sender)]).toEqual([toHex(ROOM), toHex(helloId())]);
    for (const memory of [from.room, from.sender, key.room, key.signer])
      expect([room.buffer, sender.buffer]).not.toContain(memory.buffer);
  });

  it('своё поколение вперёд по чужому телу не выводят — TypeError', async () => {
    const key = await build({ g: 6, run: 3 });
    for (const wrong of [own(3), { ...own(3), room: flip(ROOM) }, { ...from, origin: undefined }])
      await expect(advanceGeneration(key, bob.card, wrong as never)).rejects.toThrow(TypeError);
  });

  it('другая карточка той же строки — другой отправитель: null, а её секрет даёт другие ключи', async () => {
    const renamed = await buildCard({ ...alice.card, name: 'Other' }, null, alice.ik.privateKey);
    const key = await build({ g: 4, run: 3 });
    const other = (await acceptKey(key.bytes, ROOM, renamed))!;
    await refused(other, bob.card, from);
    const [one, two] = [
      (await advanceGeneration(key, bob.card, from))!,
      (await advanceGeneration(other, bob.card, { ...from, sender: renamed.helloId }))!,
    ];
    expect(toHex(one.gs)).not.toBe(toHex(two.gs));
  });
});

describe('кодирование однозначно', () => {
  const some = (random: Random) => {
    const g = random.int(1, random.pick([3, 300, 0xfffffffe]));
    const list = new Map(
      Array.from({ length: random.pick([0, 1, 5, 64]) }, () => random.bytes(16)).map((hid) => [
        toHex(hid),
        hid,
      ]),
    );
    return { g, run: random.int(1, g), list: sorted(...list.values()) };
  };

  it('parse(build(x)) = x и build(parse(b)) = b', () =>
    property(40, async (random) => {
      const value = some(random);
      const built = await build(value);
      const parsed = (await parseKey(built.bytes, ROOM))!;
      const { room, member, g, run, list } = parsed;
      expect({ room, member, g, run, list }).toEqual({ room: ROOM, member: alice.member, ...value });
      const again = await build(parsed);
      expect(toHex(concat(again.body, parsed.signature))).toBe(toHex(built.bytes));
    }));

  it('испорченное тело либо не разбирается, либо не подписано; что разобралось — собирается в те же байты', () =>
    property(80, async (random) => {
      const { bytes } = await build({ list: listOf(4) });
      const noisy = flip(bytes, random.int(0, bytes.length * 8 - 1));
      const parsed = await parseKey(noisy, ROOM);
      if (!parsed) return;
      expect(await verifyKey(parsed, alice.card)).toBeNull();
      expect(toHex(concat(layout(parsed), parsed.signature))).toBe(toHex(noisy));
    }));

  it('случайные байты разбор не роняют', () =>
    property(200, async (random) => {
      const start = concat(hex('63736b3110'), ROOM, random.bytes(random.int(0, 120)));
      await expect(parseKey(start, ROOM)).resolves.toSatisfy(
        (it: unknown) => it === null || typeof it === 'object',
      );
      expect(await parseKey(random.bytes(random.int(0, 200)), ROOM)).toBeNull();
    }));
});
