// @vitest-environment node
import { createHash, createHmac } from 'node:crypto';
import { beforeAll, describe, expect, it, onTestFinished, vi } from 'vitest';
import { type Bytes, concat, u32, u8 } from './bytes';
import {
  acceptCard,
  acceptProfile,
  buildCard,
  buildProfile,
  type Card,
  type CardCore,
  cardName,
  cardProves,
  readName,
  unverifiedCardIds,
} from './card';
import { linkProofKey } from './derive';
import { type EcdhPair, generateEcdhPair, generateSignPair, sign, type SignPair } from './prim';
import { flip, hex, patch, person, type Person, property, ROOM, sequence, toHex } from './test-kit';

const MEMBER = sequence(16, 0x20);
const NO_AVATAR = new Uint8Array(32);
const utf8 = (text: string) => new TextEncoder().encode(text);

/** Раскладка карточки, записанная второй раз — по §3.1, а не через код модуля. Любое поле можно испортить. */
interface Layout {
  magic: Bytes;
  type: number;
  room: Bytes;
  member: Bytes;
  ik: Bytes;
  ek: Bytes;
  nameLength: number;
  name: Bytes;
  avatar: Bytes;
  gen: number;
  flag: number;
  proof: Bytes;
  tail: Bytes;
}

let ik: SignPair;
let ek: EcdhPair;
let proofKey: Bytes;

beforeAll(async () => {
  [ik, ek] = [await generateSignPair(), await generateEcdhPair()];
  proofKey = await linkProofKey(sequence(16, 0xa0), ROOM, 0);
});

function layout(changes: Partial<Layout> = {}): Bytes {
  const field: Layout = {
    magic: hex('63736b31'),
    type: 0x01,
    room: ROOM,
    member: MEMBER,
    ik: ik.publicRaw,
    ek: ek.publicRaw,
    name: utf8('Mira'),
    nameLength: changes.name?.length ?? 4,
    avatar: NO_AVATAR,
    gen: 0,
    flag: 0,
    proof: new Uint8Array(0),
    tail: new Uint8Array(0),
    ...changes,
  };
  return concat(
    field.magic,
    u8(field.type),
    field.room,
    field.member,
    field.ik,
    field.ek,
    u8(field.nameLength),
    field.name,
    field.avatar,
    u8(field.gen),
    u8(field.flag),
    field.proof,
    field.tail,
  );
}

/** Карточка из любых байтов, верно подписанная: проверяется формат, а не подпись. */
const signed = async (body: Bytes, key = ik.privateKey) => concat(body, await sign(key, body));
const accept = (bytes: Bytes) => acceptCard(bytes, ROOM, MEMBER);
const core = (changes: Partial<CardCore> = {}): CardCore => ({
  room: ROOM,
  member: MEMBER,
  ik: ik.publicRaw,
  ek: ek.publicRaw,
  name: 'Mira',
  avatar: NO_AVATAR,
  gen: 0,
  ...changes,
});

describe('сборка карточки (§3.1)', () => {
  it('раскладка без доказательства: flag = 0x00, gen = 0; helloId и hid — от signed', async () => {
    const card = await buildCard(core(), null, ik.privateKey);
    expect(toHex(card.signed)).toBe(toHex(layout()));
    expect(toHex(card.core)).toBe(toHex(layout().slice(0, -1)));
    expect(toHex(card.bytes)).toBe(toHex(concat(card.signed, card.signature)));
    expect(card.proof).toBeNull();
    expect(card.gen).toBe(0);
    expect(toHex(card.helloId)).toBe(createHash('sha256').update(layout()).digest('hex'));
    expect(toHex(card.hid)).toBe(toHex(card.helloId).slice(0, 32));
  });

  it('раскладка с доказательством: flag = 0x01, proof = HMAC(LK, core)', async () => {
    const card = await buildCard(core({ gen: 3 }), proofKey, ik.privateKey);
    const plain = layout({ gen: 3 }).slice(0, -1);
    const proof = Uint8Array.from(createHmac('sha256', proofKey).update(plain).digest());
    expect(toHex(card.proof!)).toBe(toHex(proof));
    expect(toHex(card.signed)).toBe(toHex(layout({ gen: 3, flag: 1, proof })));
  });

  it('размеры: 266 и 298 байт плюс имя', async () => {
    for (const length of [1, 120]) {
      const named = core({ name: 'n'.repeat(length) });
      expect((await buildCard(named, null, ik.privateKey)).bytes).toHaveLength(266 + length);
      expect((await buildCard(named, proofKey, ik.privateKey)).bytes).toHaveLength(298 + length);
    }
  });

  it('неверный вход — RangeError', async () => {
    const other = await generateSignPair();
    const wrong: [string, CardCore, Bytes | null, CryptoKey][] = [
      ['поколение ссылки без доказательства', core({ gen: 1 }), null, ik.privateKey],
      ['пустое имя', core({ name: '' }), null, ik.privateKey],
      ['имя в 121 байт', core({ name: 'n'.repeat(121) }), null, ik.privateKey],
      ['имя с непарным суррогатом', core({ name: 'a\ud800' }), null, ik.privateKey],
      ['номер встречи не 16 байт', core({ room: sequence(15) }), null, ik.privateKey],
      ['номер строки не 16 байт', core({ member: sequence(17) }), null, ik.privateKey],
      ['отпечаток картинки не 32 байта', core({ avatar: sequence(31) }), null, ik.privateKey],
      ['поколение ссылки вне байта', core({ gen: 256 }), proofKey, ik.privateKey],
      ['ключ доказательства не 32 байта', core(), sequence(31), ik.privateKey],
      ['IK не точка', core({ ik: concat(hex('04'), sequence(64, 1)) }), null, ik.privateKey],
      ['EK сжат', core({ ek: ek.publicRaw.slice(0, 33) }), null, ik.privateKey],
      ['IK = EK', core({ ek: ik.publicRaw }), null, ik.privateKey],
      ['личный ключ — не от этого IK', core(), null, other.privateKey],
    ];
    for (const [name, value, key, privateKey] of wrong)
      await expect(buildCard(value, key, privateKey), name).rejects.toThrow(RangeError);
  });
});

describe('принятие карточки (§3.1)', () => {
  it('принятая карточка — та же, что собрана', async () => {
    for (const key of [null, proofKey]) {
      const built = await buildCard(core({ name: 'Мира', avatar: sequence(32, 7) }), key, ik.privateKey);
      const { ikKey, ekKey, ...fields } = (await accept(built.bytes))!;
      const { ikKey: _ik, ekKey: _ek, ...expected } = built;
      expect(fields).toEqual(expected);
      expect(ikKey.usages).toEqual(['verify']);
      expect(ekKey.algorithm.name).toBe('ECDH');
    }
  });

  it('образец, собранный по раскладке вручную, принимается', async () => {
    expect(await accept(await signed(layout()))).not.toBeNull();
    // Доказательство неверное — это не ошибка карточки (§3.1).
    expect(await accept(await signed(layout({ flag: 1, gen: 9, proof: sequence(32) })))).not.toBeNull();
  });

  it.each<[string, () => Partial<Layout>]>([
    ['чужое начало', () => ({ magic: hex('63736b32') })],
    ['чужой тип', () => ({ type: 0x02 })],
    ['чужой ROOM', () => ({ room: flip(ROOM) })],
    ['MEMBER — не та строка, за которую карточка отдана', () => ({ member: flip(MEMBER, 127) })],
    ['имя нулевой длины', () => ({ name: new Uint8Array(0) })],
    ['имя 121 байт', () => ({ name: utf8('n'.repeat(121)) })],
    ['имя 255 байт', () => ({ name: utf8('n'.repeat(255)) })],
    ['неверный UTF-8: одинокий байт продолжения', () => ({ name: hex('6180') })],
    ['неверный UTF-8: оборванный знак', () => ({ name: hex('61d0') })],
    ['неверный UTF-8: избыточная запись', () => ({ name: hex('c0af') })],
    ['неверный UTF-8: суррогат', () => ({ name: hex('eda080') })],
    ['неверный UTF-8: выше U+10FFFF', () => ({ name: hex('f4908080') })],
    ['длина имени больше самого имени', () => ({ nameLength: 5 })],
    ['длина имени меньше самого имени', () => ({ nameLength: 3 })],
    ['flag = 0x02', () => ({ flag: 0x02 })],
    ['flag = 0x02 с доказательством', () => ({ flag: 0x02, proof: sequence(32) })],
    ['flag = 0x03 с доказательством', () => ({ flag: 0x03, proof: sequence(32) })],
    ['flag = 0x80', () => ({ flag: 0x80 })],
    ['flag = 0x00 при gen ≠ 0', () => ({ gen: 1 })],
    ['flag = 0x00 с доказательством', () => ({ proof: sequence(32) })],
    ['flag = 0x01 без доказательства', () => ({ flag: 1 })],
    ['доказательство на байт короче', () => ({ flag: 1, proof: sequence(31) })],
    ['доказательство на байт длиннее', () => ({ flag: 1, proof: sequence(33) })],
    ['лишний байт под подписью', () => ({ tail: hex('00') })],
    ['IK сжат', () => ({ ik: concat(hex('02'), ik.publicRaw.slice(1, 33)) })],
    ['EK сжат', () => ({ ek: concat(hex('03'), ek.publicRaw.slice(1, 33)) })],
    ['IK с признаком сжатой точки в 65 байтах', () => ({ ik: patch(ik.publicRaw, 0, [0x02]) })],
    ['EK с признаком сжатой точки в 65 байтах', () => ({ ek: patch(ek.publicRaw, 0, [0x02]) })],
    ['EK не на кривой', () => ({ ek: flip(ek.publicRaw, 519) })],
    ['IK = EK', () => ({ ek: ik.publicRaw })],
  ])('отказ: %s', async (_, changes) => {
    expect(await accept(await signed(layout(changes())))).toBeNull();
  });

  it('отказ: IK не на кривой, чем бы карточка ни была подписана', async () => {
    expect(await accept(await signed(layout({ ik: flip(ik.publicRaw, 519) })))).toBeNull();
  });

  it('точку судим сами: и движок, готовый импортировать любую, негодной карточки не проведёт', async () => {
    const whole = await buildCard(core(), null, ik.privateKey);
    const { importKey } = crypto.subtle;
    // Такой движок: чем бы точка ни была, ключ из неё выходит — тот, каким карточка и подписана.
    const lenient = vi.spyOn(crypto.subtle, 'importKey').mockImplementation((...args: unknown[]) => {
      const [format, , algorithm] = args as [string, unknown, { name?: string }];
      if (format === 'raw' && algorithm.name === 'ECDSA') return Promise.resolve(whole.ikKey);
      if (format === 'raw' && algorithm.name === 'ECDH') return Promise.resolve(whole.ekKey);
      return importKey.apply(crypto.subtle, args as unknown as Parameters<typeof importKey>);
    });
    onTestFinished(() => lenient.mockRestore());
    expect(await accept(whole.bytes)).not.toBeNull();
    const zero = concat(hex('04'), new Uint8Array(64));
    for (const bad of [zero, flip(ek.publicRaw, 519), flip(ek.publicRaw, 200)]) {
      expect(await accept(await signed(layout({ ek: bad })))).toBeNull();
      expect(await accept(await signed(layout({ ik: bad })))).toBeNull();
    }
  });

  it('отказ: лишний байт в конце, на байт короче, пусто', async () => {
    const { bytes } = await buildCard(core(), null, ik.privateKey);
    expect(await accept(bytes)).not.toBeNull();
    expect(await accept(concat(bytes, hex('00')))).toBeNull();
    expect(await accept(bytes.slice(0, -1))).toBeNull();
    expect(await accept(new Uint8Array(0))).toBeNull();
  });

  it('отказ при любой длине от нуля до полной', async () => {
    const { bytes } = await buildCard(core(), proofKey, ik.privateKey);
    for (let length = 0; length < bytes.length; length++)
      expect(await accept(bytes.slice(0, length))).toBeNull();
  });

  it('отказ: подпись другим ключом и подпись других данных', async () => {
    const other = await generateSignPair();
    expect(await accept(await signed(layout(), other.privateKey))).toBeNull();
    expect(await accept(concat(layout(), await sign(ik.privateKey, layout({ gen: 1 }))))).toBeNull();
  });

  it('чужая встреча и чужая строка — отказ и у целой карточки', async () => {
    const { bytes } = await buildCard(core(), null, ik.privateKey);
    expect(await acceptCard(bytes, flip(ROOM), MEMBER)).toBeNull();
    expect(await acceptCard(bytes, ROOM, flip(MEMBER))).toBeNull();
  });

  it('карточка с ключами карточки другой строки принимается: запрета нет', async () => {
    const other = await person(sequence(16, 0x70));
    const sameEk = await signed(layout({ ek: other.ek.publicRaw }));
    expect(await accept(sameEk)).not.toBeNull();
    const sameIk = await signed(layout({ ik: other.ik.publicRaw }), other.ik.privateKey);
    expect(await accept(sameIk)).not.toBeNull();
  });

  it('правка исходных байтов после вызова принятого не меняет', async () => {
    const { bytes, helloId } = await buildCard(core(), null, ik.privateKey);
    const input = bytes.slice();
    const pending = accept(input);
    input.fill(0);
    const card = (await pending)!;
    expect(toHex(card.bytes)).toBe(toHex(bytes));
    expect(toHex(card.helloId)).toBe(toHex(helloId));
  });
});

describe('имя', () => {
  it('трёхбайтные знаки ровно в 120 байт приняты, 121 байт — нет', async () => {
    const name = '語'.repeat(40);
    const { bytes } = await buildCard(core({ name }), null, ik.privateKey);
    expect((await accept(bytes))!.name).toBe(name);
    await expect(buildCard(core({ name: `${name}a` }), null, ik.privateKey)).rejects.toThrow(RangeError);
    expect(await accept(await signed(layout({ name: utf8(`${name}a`) })))).toBeNull();
  });

  /** Промежутки §3.1, записанные второй раз: первый и последний знак. */
  const REFUSED: [number, number][] = [
    [0x0000, 0x001f],
    [0x007f, 0x009f],
    [0x00ad, 0x00ad],
    [0x061c, 0x061c],
    [0x200b, 0x200b],
    [0x200e, 0x200f],
    [0x2028, 0x202e],
    [0x2060, 0x206f],
    [0xfeff, 0xfeff],
    [0xfff9, 0xfffb],
  ];
  const ends = [...new Set(REFUSED.flat())];
  const shown = (point: number) => `U+${point.toString(16).toUpperCase().padStart(4, '0')}`;

  it.each(ends.map((point) => [shown(point), String.fromCodePoint(point)]))(
    '%s — отказ, где бы в имени ни стоял, и RangeError у сборки',
    async (_, sign) => {
      for (const name of [`${sign}Mira`, `Mi${sign}ra`, `Mira${sign}`]) {
        expect(await accept(await signed(layout({ name: utf8(name) })))).toBeNull();
        await expect(buildCard(core({ name }), null, ik.privateKey)).rejects.toThrow(RangeError);
      }
    },
  );

  it('запрещены ровно эти знаки: каждый из U+0000…U+FFFF сверен с перечнем', () => {
    const listed = (point: number) => REFUSED.some(([first, last]) => point >= first && point <= last);
    const wrong = Array.from({ length: 0x10000 }, (_, point) => point)
      .filter((point) => point < 0xd800 || point > 0xdfff)
      .filter((point) => (readName(utf8(`a${String.fromCodePoint(point)}`)) === null) !== listed(point));
    expect(wrong.map(shown)).toEqual([]);
  });

  it('нужное письменностям и эмодзи допустимо: U+200C, U+200D, селекторы, метки, иврит', async () => {
    for (const name of [
      '\u0645\u06cc\u200c\u062e\u0648\u0627\u0647\u0645',
      '\u{1f468}\u200d\u{1f469}\u200d\u{1f467}',
      '\u2764\ufe0f',
      '\u{1f3f4}\u{e0067}\u{e0062}\u{e0065}\u{e006e}\u{e0067}\u{e007f}',
      '\u05de\u05d9\u05e8\u05d4',
      '   ',
    ]) {
      const { bytes } = await buildCard(core({ name }), null, ik.privateKey);
      expect((await accept(bytes))!.name).toBe(name);
    }
  });

  it('нормализацию приёмник не проверяет: разложенное имя остаётся как есть', async () => {
    const name = 'e\u0301';
    const { bytes } = await buildCard(core({ name }), null, ik.privateKey);
    expect((await accept(bytes))!.name).toBe(name);
  });
});

describe('`cardName`: имя для своей карточки (§3.1)', () => {
  const size = (name: string) => utf8(name).length;

  it('убирает запрещённые знаки и непарные суррогаты, приводит к NFC, срезает пробелы по краям', () => {
    expect(cardName('Mira')).toBe('Mira');
    expect(cardName('\ufeff\u202eMi\u0000ra\u200b')).toBe('Mira');
    expect(cardName('Mi\ud800ra\udc00')).toBe('Mira');
    expect(cardName('e\u0301')).toBe('\u00e9');
    expect(cardName(' \u00a0\u3000Mira Lee\u2003 ')).toBe('Mira Lee');
    expect(cardName('\u202e  Mira  \u202c')).toBe('Mira');
  });

  it('половины знака, между которыми стоял запрещённый, в знак не срастаются', () => {
    expect(cardName('a\ud83d\u200b\ude00b')).toBe('ab');
  });

  it('знаки, которые после NFC длиннее, не лишают человека имени: 40 × U+0958', async () => {
    const raw = '\u0958'.repeat(40);
    expect(size(raw.normalize('NFC'))).toBe(240);
    const name = cardName(raw);
    expect(size(name)).toBeLessThanOrEqual(120);
    expect(size(name)).toBeGreaterThan(114);
    const { bytes } = await buildCard(core({ name }), null, ik.privateKey);
    expect((await accept(bytes))!.name).toBe(name);
  });

  it('обрезка — до 120 байт и по границе знака; пробел, оказавшийся последним, срезан', () => {
    expect(cardName('n'.repeat(121))).toBe('n'.repeat(120));
    expect(cardName('\u{1f600}'.repeat(31))).toBe('\u{1f600}'.repeat(30));
    expect(cardName(`ab${'\u{1f600}'.repeat(30)}`)).toBe(`ab${'\u{1f600}'.repeat(29)}`);
    expect(cardName(`${'n'.repeat(119)} n`)).toBe('n'.repeat(119));
  });

  it('ничего не осталось — пустая строка: запасное имя подставит вызывающий', () => {
    for (const raw of ['', '   ', '\u202e\u200b \u00ad\ufeff', '\ud800']) expect(cardName(raw)).toBe('');
  });

  it('что бы человек ни ввёл, результат пуст или проходит проверку имени — 20 000 случайных строк', () =>
    property(200, (random) => {
      const odd = [
        ' ',
        '\u00a0',
        '\u0958',
        '\u0301',
        '\u{1f600}',
        '\u200d',
        '\ufe0f',
        '\ud83d',
        '\ude00',
        'n',
      ];
      const sign = () =>
        random.pick([
          () => random.pick(odd),
          () => String.fromCodePoint(random.pick(REFUSED_ENDS)),
          () => String.fromCharCode(random.int(0, 0xffff)),
          () => String.fromCodePoint(random.int(0, 0x10ffff)),
        ])();
      for (let i = 0; i < 100; i++) {
        const name = cardName(Array.from({ length: random.int(0, 80) }, sign).join(''));
        if (name === '') continue;
        expect(readName(utf8(name))).toBe(name);
        expect(name).toBe(name.trim());
        expect(cardName(name)).toBe(name);
      }
    }));

  it('результат принимают и сборка, и приёмник', () =>
    property(30, async (random) => {
      const raw = Array.from({ length: random.int(1, 60) }, () => String.fromCharCode(random.int(0, 0xffff)));
      const name = cardName(`n${raw.join('')}`);
      const { bytes } = await buildCard(core({ name }), null, ik.privateKey);
      expect((await accept(bytes))!.name).toBe(name);
    }));
});

const REFUSED_ENDS = [
  0, 0x1f, 0x7f, 0x9f, 0xad, 0x61c, 0x200b, 0x200e, 0x202e, 0x2060, 0x206f, 0xfeff, 0xfffb,
];

describe('`unverifiedCardIds`: отпечатки без проверки', () => {
  it('те же, что у принятой карточки, с доказательством и без', async () => {
    for (const key of [null, proofKey])
      for (const name of ['n', 'n'.repeat(120)]) {
        const { bytes, helloId, hid } = await buildCard(core({ name }), key, ik.privateKey);
        const ids = (await unverifiedCardIds(bytes))!;
        expect([toHex(ids.helloId), toHex(ids.hid)]).toEqual([toHex(helloId), toHex(hid)]);
      }
  });

  it('подпись не проверяется и в отпечаток не входит', async () => {
    const { bytes, helloId } = await buildCard(core(), null, ik.privateKey);
    const broken = flip(bytes, bytes.length * 8 - 1);
    expect(await accept(broken)).toBeNull();
    expect(toHex((await unverifiedCardIds(broken))!.helloId)).toBe(toHex(helloId));
  });

  it('длина не карточки — null: вне 267…418 байт', async () => {
    for (const length of [0, 63, 64, 266, 419, 1024])
      expect(await unverifiedCardIds(new Uint8Array(length))).toBeNull();
    for (const length of [267, 418]) expect(await unverifiedCardIds(new Uint8Array(length))).not.toBeNull();
  });
});

describe('кодирование карточки однозначно', () => {
  it('parse(build(x)) = x и build(parse(b)) = b', () =>
    property(25, async (random) => {
      const name = Array.from({ length: random.int(1, 30) }, () =>
        random.pick(['a', 'Ж', '語', '😀', ' ', '\u200d', '\u0301']),
      ).join('');
      const proven = random.int(0, 1) === 1;
      const value = core({
        member: random.bytes(16),
        name,
        avatar: random.bytes(32),
        gen: proven ? random.int(0, 255) : 0,
      });
      const built = await buildCard(value, proven ? proofKey : null, ik.privateKey);
      const parsed = (await acceptCard(built.bytes, ROOM, value.member))!;
      const { room, member, ik: ikRaw, ek: ekRaw, avatar, gen } = parsed;
      expect({ room, member, ik: ikRaw, ek: ekRaw, name: parsed.name, avatar, gen }).toEqual(value);
      const again = await buildCard(parsed, proven ? proofKey : null, ik.privateKey);
      expect(toHex(concat(again.signed, parsed.signature))).toBe(toHex(built.bytes));
    }));

  it('перевёрнутый бит в любом месте — отказ', () =>
    property(60, async (random) => {
      const { bytes } = await buildCard(core(), proofKey, ik.privateKey);
      expect(await accept(flip(bytes, random.int(0, bytes.length * 8 - 1)))).toBeNull();
    }));

  it('случайные байты разбор не роняют', () =>
    property(200, async (random) => {
      const { bytes } = await signedOnce();
      const at = random.int(0, bytes.length - 1);
      const noise = patch(bytes, at, random.bytes(random.int(0, bytes.length - at)));
      const cut = noise.slice(0, random.int(0, noise.length));
      expect(await accept(cut.length === bytes.length ? cut.slice(1) : cut)).toBeNull();
    }));
});

let once: Card | null = null;
const signedOnce = async () => (once ??= await buildCard(core(), proofKey, ik.privateKey));

describe('подпись вне хэшей', () => {
  it('другая верная подпись тех же данных: байты другие, а helloId, hid и доказательство те же', async () => {
    const first = await buildCard(core(), proofKey, ik.privateKey);
    const second = (await accept(await signed(first.signed)))!;
    expect(toHex(second.signature)).not.toBe(toHex(first.signature));
    expect(toHex(second.helloId)).toBe(toHex(first.helloId));
    expect(toHex(second.hid)).toBe(toHex(first.hid));
    expect(toHex(second.core)).toBe(toHex(first.core));
    expect(await cardProves(second, proofKey, 0)).toBe(true);
  });
});

describe('доказательство ссылки (§3.1)', () => {
  it('сходится со своим ключом и поколением', async () => {
    const card = (await accept((await buildCard(core(), proofKey, ik.privateKey)).bytes))!;
    expect(await cardProves(card, proofKey, 0)).toBe(true);
  });

  it('другое поколение, другой секрет ссылки, карточка без доказательства — нет', async () => {
    const proven = await buildCard(core(), proofKey, ik.privateKey);
    expect(await cardProves(proven, proofKey, 1)).toBe(false);
    expect(await cardProves(proven, await linkProofKey(sequence(16, 0xa1), ROOM, 0), 0)).toBe(false);
    expect(await cardProves(await buildCard(core(), null, ik.privateKey), proofKey, 0)).toBe(false);
  });

  it('поколение карточки — под доказательством: ключ тот же, номер другой — нет', async () => {
    const card = await buildCard(core({ gen: 1 }), proofKey, ik.privateKey);
    expect(await cardProves(card, proofKey, 1)).toBe(true);
    expect(await cardProves(card, proofKey, 0)).toBe(false);
  });

  it('испорченное доказательство: карточка принимается, участник не проверен', async () => {
    const good = await buildCard(core(), proofKey, ik.privateKey);
    const bad = (await accept(await signed(layout({ flag: 1, proof: flip(good.proof!) }))))!;
    expect(bad).not.toBeNull();
    expect(await cardProves(bad, proofKey, 0)).toBe(false);
  });

  it('чужое доказательство, перенесённое в свою карточку, — нет', async () => {
    const owner = await person(sequence(16, 0x70), { proofKey });
    const copy = (await accept(await signed(layout({ flag: 1, proof: owner.card.proof! }))))!;
    expect(await cardProves(owner.card, proofKey, 0)).toBe(true);
    expect(await cardProves(copy, proofKey, 0)).toBe(false);
  });
});

describe('запись о картинке `profile` (§3.2)', () => {
  let owner: Person;
  let other: Person;
  const avatar = sequence(32, 0x90);

  beforeAll(async () => {
    owner = await person(MEMBER);
    other = await person(sequence(16, 0x70));
  });

  const body = (changes: Partial<{ type: number; room: Bytes; member: Bytes; counter: number }> = {}) => {
    const field = { type: 0x02, room: ROOM, member: MEMBER, counter: 5, ...changes };
    return concat(hex('63736b31'), u8(field.type), field.room, field.member, u32(field.counter), avatar);
  };
  const signedBy = async (data: Bytes, who = owner) => concat(data, await sign(who.ik.privateKey, data));

  it('раскладка и размер — 137 байт', async () => {
    const record = await buildProfile(ROOM, MEMBER, 5, avatar, owner.ik.privateKey);
    expect(record.bytes).toHaveLength(137);
    expect(toHex(record.bytes.slice(0, 73))).toBe(toHex(body()));
    const accepted = (await acceptProfile(record.bytes, ROOM, owner.card, 4))!;
    expect(accepted).toEqual(record);
    expect(accepted.counter).toBe(5);
    expect(toHex(accepted.avatar)).toBe(toHex(avatar));
  });

  it('счётчик обязан расти; у карточки он 0', async () => {
    const { bytes } = await buildProfile(ROOM, MEMBER, 1, avatar, owner.ik.privateKey);
    expect(await acceptProfile(bytes, ROOM, owner.card, 0)).not.toBeNull();
    expect(await acceptProfile(bytes, ROOM, owner.card, 1)).toBeNull();
    expect(await acceptProfile(bytes, ROOM, owner.card, 2)).toBeNull();
    expect(await acceptProfile(await signedBy(body({ counter: 0 })), ROOM, owner.card, 0)).toBeNull();
  });

  it('отказ: запись другой строки, чужой подписи, чужой встречи, чужого типа', async () => {
    const theirs = await buildProfile(ROOM, other.member, 5, avatar, other.ik.privateKey);
    expect(await acceptProfile(theirs.bytes, ROOM, other.card, 0)).not.toBeNull();
    expect(await acceptProfile(theirs.bytes, ROOM, owner.card, 0)).toBeNull();
    expect(await acceptProfile(await signedBy(body(), other), ROOM, owner.card, 0)).toBeNull();
    expect(
      await acceptProfile(await signedBy(body({ member: other.member })), ROOM, owner.card, 0),
    ).toBeNull();
    expect(await acceptProfile(await signedBy(body({ room: flip(ROOM) })), ROOM, owner.card, 0)).toBeNull();
    expect(await acceptProfile(await signedBy(body({ type: 0x01 })), ROOM, owner.card, 0)).toBeNull();
    expect(await acceptProfile(await signedBy(body()), flip(ROOM), owner.card, 0)).toBeNull();
  });

  it('отказ: лишний байт (и под подписью), на байт короче', async () => {
    const { bytes } = await buildProfile(ROOM, MEMBER, 5, avatar, owner.ik.privateKey);
    expect(await acceptProfile(concat(bytes, hex('00')), ROOM, owner.card, 0)).toBeNull();
    expect(await acceptProfile(await signedBy(concat(body(), hex('00'))), ROOM, owner.card, 0)).toBeNull();
    expect(await acceptProfile(bytes.slice(0, -1), ROOM, owner.card, 0)).toBeNull();
    expect(await acceptProfile(await signedBy(body().slice(0, -1)), ROOM, owner.card, 0)).toBeNull();
    expect(await acceptProfile(new Uint8Array(0), ROOM, owner.card, 0)).toBeNull();
  });

  it('неверный вход сборки — RangeError', async () => {
    const key = owner.ik.privateKey;
    await expect(buildProfile(sequence(15), MEMBER, 1, avatar, key)).rejects.toThrow(RangeError);
    await expect(buildProfile(ROOM, sequence(15), 1, avatar, key)).rejects.toThrow(RangeError);
    await expect(buildProfile(ROOM, MEMBER, 0, avatar, key)).rejects.toThrow(RangeError);
    await expect(buildProfile(ROOM, MEMBER, 2 ** 32, avatar, key)).rejects.toThrow(RangeError);
    await expect(buildProfile(ROOM, MEMBER, 1, sequence(33), key)).rejects.toThrow(RangeError);
  });

  it('parse(build(x)) = x и build(parse(b)) = b; испорченный бит — отказ', () =>
    property(25, async (random) => {
      const value = { counter: random.int(1, 0xffffffff), avatar: random.bytes(32) };
      const built = await buildProfile(ROOM, MEMBER, value.counter, value.avatar, owner.ik.privateKey);
      const parsed = (await acceptProfile(built.bytes, ROOM, owner.card, value.counter - 1))!;
      expect({ counter: parsed.counter, avatar: parsed.avatar }).toEqual(value);
      const again = await buildProfile(
        ROOM,
        parsed.member,
        parsed.counter,
        parsed.avatar,
        owner.ik.privateKey,
      );
      expect(toHex(again.bytes.slice(0, 73))).toBe(toHex(built.bytes.slice(0, 73)));
      const broken = flip(built.bytes, random.int(0, built.bytes.length * 8 - 1));
      expect(await acceptProfile(broken, ROOM, owner.card, 0)).toBeNull();
    }));
});
