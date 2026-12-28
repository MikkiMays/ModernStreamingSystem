// @vitest-environment node
import { createHash } from 'node:crypto';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { type Bytes, compare, concat, Reader, u32, u8 } from './bytes';
import { buildCard } from './card';
import { boxKey, histBoxKey, pairKey, type PairKey } from './derive';
import {
  type BoardKey,
  buildAsk,
  buildHist,
  type Hist,
  type MessageKey,
  openHist,
  parseAsk,
  parseHist,
  WHAT_BOARD,
  WHAT_CHAT,
} from './history';
import { aesGcmSeal } from './prim';
import { flip, hex, person, type Person, property, ROOM, sequence, toHex, unwiped } from './test-kit';

const NONCE = sequence(16, 0xd0);
const IV = sequence(12, 0xe0);
const REQUESTER = sequence(16, 0x20);
const RESPONDER = sequence(16, 0x30);

/** Авторы и имена сообщений по возрастанию: первые два байта — номер. */
const author = (i: number) => concat(u8(i >> 8), u8(i & 0xff), sequence(14));
const id = author;
const times = <T>(count: number, make: (i: number) => T) => Array.from({ length: count }, (_, i) => make(i));

// Упавшая проверка не оставляет перехват WebCrypto следующим.
afterEach(() => vi.restoreAllMocks());

describe('запрос `ask` (§10.4)', () => {
  const want = (i: number, g = 1) => ({ author: author(i), g });
  type Pair = ReturnType<typeof want>;
  type Changes = Partial<{
    type: number;
    room: Bytes;
    requester: Bytes;
    responder: Bytes;
    nonce: Bytes;
    what: number;
    count: number;
    wants: (Bytes | Pair)[];
    tail: Bytes;
  }>;
  const written = (it: Bytes | Pair) => (it instanceof Uint8Array ? it : concat(it.author, u32(it.g)));

  /** Раскладка §10.4, записанная второй раз. */
  function layout(changes: Changes = {}): Bytes {
    const field = {
      type: 0x21,
      room: ROOM,
      requester: REQUESTER,
      responder: RESPONDER,
      nonce: NONCE,
      what: 1,
      wants: [id(1), id(2)] as (Bytes | Pair)[],
      tail: hex(''),
      ...changes,
    };
    return concat(
      hex('63736b31'),
      u8(field.type),
      field.room,
      field.requester,
      field.responder,
      field.nonce,
      u8(field.what),
      u8(field.count ?? field.wants.length),
      ...field.wants.map(written),
      field.tail,
    );
  }
  const build = (changes: Changes = {}) =>
    buildAsk({
      ...{ room: ROOM, requester: REQUESTER, responder: RESPONDER, nonce: NONCE },
      ...changes,
      what: (changes.what ?? WHAT_CHAT) as 1,
      wants: (changes.wants ?? [id(1), id(2)]) as Bytes[],
    });
  const board = (wants: Pair[]): Changes => ({ what: WHAT_BOARD, wants });

  it('раскладка: сначала просящий, потом отвечающий; разобранное — то же, что собранное', () => {
    for (const changes of [{}, board([want(1, 3), want(2, 5)])]) {
      const ask = build(changes);
      expect(toHex(ask.bytes)).toBe(toHex(layout(changes)));
      expect(parseAsk(ask.bytes, ROOM)).toEqual(ask);
    }
    expect([WHAT_CHAT, WHAT_BOARD]).toEqual([1, 2]);
  });

  it('128 имён и 128 пар приняты: 16 и 20 байт на каждое', () => {
    for (const [size, changes] of [
      [16, { wants: times(128, (i) => id(i)) }],
      [20, board(times(128, (i) => want(i)))],
    ] as const) {
      const ask = build(changes);
      expect(ask.bytes).toHaveLength(71 + 128 * size);
      expect(parseAsk(ask.bytes, ROOM)).toEqual(ask);
    }
  });

  it('порядок — как у байтов без знака: имена, авторы и поколения по обе стороны от старшего бита', () => {
    const [low, high] = [hex(`7f${'11'.repeat(15)}`), hex(`80${'11'.repeat(15)}`)];
    const wants = [
      { author: low, g: 1 },
      { author: low, g: 0x80000000 },
      { author: high, g: 0xfffffffe },
    ];
    expect(parseAsk(build(board(wants)).bytes, ROOM)!.wants).toEqual(wants);
    expect(parseAsk(build({ wants: [low, high] }).bytes, ROOM)!.wants).toEqual([low, high]);
    // Так их расставило бы сравнение чисел со знаком.
    for (const signed of [
      board([wants[2]!, wants[0]!]),
      board([wants[1]!, wants[0]!]),
      { wants: [high, low] },
    ]) {
      expect(parseAsk(layout(signed), ROOM)).toBeNull();
      expect(() => build(signed)).toThrow(RangeError);
    }
  });

  it('один автор с поколениями 3 и 5 — не повтор', () => {
    expect(parseAsk(build(board([want(1, 3), want(1, 5)])).bytes, ROOM)!.wants).toHaveLength(2);
  });

  it.each<[string, Changes]>([
    ['ни одного имени', { wants: [] }],
    ['129 имён', { wants: times(129, (i) => id(i)) }],
    ['имена не по возрастанию', { wants: [id(2), id(1)] }],
    ['повтор имени', { wants: [id(1), id(1)] }],
    ['ни одной пары', board([])],
    ['129 пар', board(times(129, (i) => want(i)))],
    ['авторы не по возрастанию', board([want(2, 1), want(1, 1)])],
    ['поколения одного автора в обратном порядке', board([want(1, 5), want(1, 3)])],
    ['повтор пары', board([want(1, 3), want(1, 3)])],
    ['поколение 0', board([want(1, 0)])],
    ['поколение 0xFFFFFFFF', board([want(1, 0xffffffff)])],
    ['what = 0', { what: 0 }],
    ['what = 3', { what: 3 }],
    ['what = 0x81', { what: 0x81 }],
  ])('отказ: %s — и RangeError у сборки', (_, changes) => {
    expect(parseAsk(layout(changes), ROOM)).toBeNull();
    expect(() => build(changes)).toThrow(RangeError);
  });

  it.each<[string, Changes]>([
    ['чужой тип', { type: 0x22 }],
    ['чужой ROOM', { room: flip(ROOM) }],
    ['счётчик больше', { count: 3 }],
    ['счётчик меньше', { count: 1 }],
    ['лишний байт', { tail: hex('00') }],
    ['имена под видом пар', { what: WHAT_BOARD }],
    ['пары под видом имён', { what: WHAT_CHAT, wants: [want(1, 3), want(2, 5)] }],
  ])('отказ: %s', (_, changes) => {
    expect(parseAsk(layout(changes), ROOM)).toBeNull();
  });

  it('отказ при любой неполной длине', () => {
    for (const { bytes } of [build(), build(board([want(1, 3), want(2, 5)]))])
      for (let length = 0; length < bytes.length; length++)
        expect(parseAsk(bytes.slice(0, length), ROOM)).toBeNull();
  });

  it('неверный вход сборки — RangeError', () => {
    for (const changes of [
      { room: sequence(15) },
      { requester: sequence(15) },
      { responder: sequence(17) },
      { nonce: sequence(12) },
      { wants: [sequence(15)] },
      board([{ author: sequence(15), g: 1 }]),
      board([want(1, 2 ** 32)]),
    ])
      expect(() => build(changes)).toThrow(RangeError);
  });

  it('имена — копии: чужой массив на собранном и разобранном не виден', () => {
    const [own, bytes] = [id(1), layout()];
    const ask = build({ wants: [own, id(2)] });
    const parsed = parseAsk(bytes, ROOM)!;
    own.fill(0xee);
    bytes.fill(0xee);
    for (const { wants } of [ask, parsed]) expect(wants).toEqual([id(1), id(2)]);
  });

  it('кодирование однозначно: parse(build(x)) = x, build(parse(b)) = b', () =>
    property(60, (random) => {
      const count = random.int(1, 128);
      const names = times(count, () => random.bytes(16)).sort(compare);
      const pairs = names.map((name) => ({ author: name, g: random.int(1, 0xfffffffe) }));
      const value = {
        room: ROOM,
        requester: random.bytes(16),
        responder: random.bytes(16),
        nonce: random.bytes(16),
        ...random.pick([
          { what: WHAT_CHAT, wants: names },
          { what: WHAT_BOARD, wants: pairs },
        ] as const),
      };
      const built = build(value);
      const { bytes, ...parsed } = parseAsk(built.bytes, ROOM)!;
      expect(parsed).toEqual(value);
      expect(toHex(bytes)).toBe(toHex(built.bytes));
      const noisy = flip(built.bytes, random.int(0, built.bytes.length * 8 - 1));
      const other = parseAsk(noisy, ROOM);
      if (other) expect(toHex(build(other).bytes)).toBe(toHex(noisy));
    }));

  it('случайные байты разбор не роняют', () =>
    property(200, (random) => {
      const start = concat(hex('63736b3121'), ROOM, random.bytes(random.int(0, 120)));
      expect(() => parseAsk(start, ROOM)).not.toThrow();
    }));
});

describe('ответ `hist` (§10.4)', () => {
  let requester: Person;
  let responder: Person;
  let stranger: Person;
  let pair: PairKey;

  beforeAll(async () => {
    [requester, responder, stranger] = [
      await person(REQUESTER),
      await person(RESPONDER),
      await person(sequence(16, 0x40)),
    ];
    pair = await pairKey(responder.ek.privateKey, requester.ek.publicKey);
  });

  const entry = (i: number): MessageKey => ({
    id: id(i),
    helloId: sequence(32, i),
    key: sequence(32, 0x80 + i),
  });
  const boardEntry = (i: number, e = 3, until = e): BoardKey => ({
    author: author(i),
    helloId: sequence(32, i),
    e,
    until,
    key: sequence(32, 0x80 + i),
  });
  type Entry = MessageKey | BoardKey;
  const two = () => [entry(1), entry(2)];
  type Changes = Partial<{
    type: number;
    room: Bytes;
    requester: Bytes;
    responder: Bytes;
    nonce: Bytes;
    what: number;
    count: number;
    entries: Entry[];
    plain: Bytes;
    tail: Bytes;
  }>;

  const body = (changes: Changes = {}): Bytes => {
    const field = {
      type: 0x22,
      room: ROOM,
      requester: REQUESTER,
      responder: RESPONDER,
      nonce: NONCE,
      what: 1,
      entries: two() as Entry[],
      ...changes,
    };
    return concat(
      hex('63736b31'),
      u8(field.type),
      field.room,
      field.responder,
      field.requester,
      field.nonce,
      u8(field.what),
      u8(field.count ?? field.entries.length),
    );
  };
  const written = (it: Entry) =>
    'id' in it
      ? concat(it.id, it.helloId, it.key)
      : concat(it.author, it.helloId, u32(it.e), u32(it.until), it.key);
  const board = (...entries: BoardKey[]): Changes => ({ what: WHAT_BOARD, entries });

  /** Ответ §10.4, записанный второй раз и верно запечатанный: проверяется формат, а не ключ. */
  async function layout(changes: Changes = {}): Promise<Bytes> {
    const head = body(changes);
    const hash = Uint8Array.from(createHash('sha256').update(head).digest());
    const key = await histBoxKey(pair, hash, responder.card.helloId, requester.card.helloId);
    const plain = changes.plain ?? concat(...(changes.entries ?? two()).map(written));
    return concat(head, IV, await aesGcmSeal(key, IV, plain), changes.tail ?? hex(''));
  }
  const build = ({ entries = two(), ...changes }: Changes = {}) =>
    buildHist(
      pair,
      {
        room: ROOM,
        requester: REQUESTER,
        responder: RESPONDER,
        nonce: NONCE,
        ...changes,
        what: (changes.what ?? WHAT_CHAT) as 1,
      },
      responder.card,
      requester.card,
      entries as MessageKey[],
      IV,
    );
  const open = async (hist: Hist<1> | Hist<2>, from = responder.card, me = requester.card, key?: PairKey) =>
    openHist(
      key ?? (await pairKey(requester.ek.privateKey, responder.ek.publicKey)),
      hist as Hist<1>,
      from,
      me,
    );
  const parseAndOpen = async (bytes: Bytes) => {
    const hist = await parseHist(bytes, ROOM);
    return hist && open(hist);
  };

  it('раскладка: сначала отвечающий, потом просящий; разобранное — то же, что собранное', async () => {
    const hist = await build();
    expect(toHex(hist.body)).toBe(toHex(body()));
    expect(toHex(hist.bytes)).toBe(toHex(await layout()));
    expect(await parseHist(hist.bytes, ROOM)).toEqual(hist);
  });

  it('открывается у просящего теми же записями — чат и доска', async () => {
    expect(await parseAndOpen((await build()).bytes)).toEqual(two());
    const keys = [boardEntry(1, 3), boardEntry(1, 5), boardEntry(2, 1)];
    expect(await parseAndOpen((await build(board(...keys))).bytes)).toEqual(keys);
  });

  it('затёртый ключ не отдают — RangeError, в какой бы записи ни стоял, и ничего не зашифровано', async () => {
    const spies = [vi.spyOn(crypto.subtle, 'deriveBits'), vi.spyOn(crypto.subtle, 'encrypt')];
    for (const at of [0, 1]) {
      const entries = two();
      entries[at]!.key.fill(0);
      await expect(build({ entries })).rejects.toThrow(new RangeError('csk1: key is wiped'));
    }
    for (const spy of spies) expect(spy).not.toHaveBeenCalled();
  });

  it('128 записей обоих видов: 80 байт на сообщение, 88 — на ключ доски', async () => {
    for (const [size, what, entries] of [
      [80, WHAT_CHAT, times(128, (i) => entry(i))],
      [88, WHAT_BOARD, times(128, (i) => boardEntry(i, i + 1))],
    ] as const) {
      const hist = await build({ what, entries: [...entries] });
      expect(hist.bytes).toHaveLength(71 + 28 + size * 128);
      expect(await parseAndOpen(hist.bytes)).toEqual(entries);
    }
  });

  it('count = 0 — верный ответ «у меня этого нет»: пакет в 28 байт, пустой список', async () => {
    for (const what of [WHAT_CHAT, WHAT_BOARD]) {
      const hist = await build({ what, entries: [] });
      expect(hist.count).toBe(0);
      expect(hist.box).toHaveLength(28);
      expect(await parseAndOpen(hist.bytes)).toEqual([]);
    }
  });

  it.each<[string, Changes]>([
    ['записи не по возрастанию имён', { entries: [entry(2), entry(1)] }],
    ['повтор имени', { entries: [entry(1), { ...entry(2), id: id(1) }] }],
    ['доска: записи не по возрастанию авторов', board(boardEntry(2), boardEntry(1))],
    ['доска: записи одного автора в обратном порядке', board(boardEntry(1, 5), boardEntry(1, 3))],
    ['доска: повтор записи', board(boardEntry(1, 3), boardEntry(1, 3))],
    ['доска: until > e', board(boardEntry(1, 3, 4))],
    ['доска: until < e', board(boardEntry(1, 3, 2))],
    ['доска: e = 0', board(boardEntry(1, 0))],
    ['доска: e = 0xFFFFFFFF', board(boardEntry(1, 0xffffffff))],
  ])('записи под верным ключом: %s — null у openHist и RangeError у сборки', async (_, changes) => {
    const hist = (await parseHist(await layout(changes), ROOM))!;
    expect(hist).not.toBeNull();
    expect(await open(hist)).toBeNull();
    await expect(build(changes)).rejects.toThrow(RangeError);
  });

  it.each<[string, Changes]>([
    ['129 записей', { entries: times(129, (i) => entry(i)) }],
    ['what = 0', { what: 0 }],
    ['what = 3', { what: 3 }],
  ])('отказ разбора: %s — и RangeError у сборки', async (_, changes) => {
    expect(await parseHist(await layout(changes), ROOM)).toBeNull();
    await expect(build(changes)).rejects.toThrow(RangeError);
  });

  it.each<[string, Changes]>([
    ['чужой тип', { type: 0x21 }],
    ['чужой ROOM', { room: flip(ROOM) }],
    ['счётчик больше числа записей', { count: 3 }],
    ['счётчик меньше числа записей', { count: 1 }],
    ['счётчик 0 при непустом пакете', { count: 0 }],
    ['пакет длиннее на байт', { plain: sequence(2 * 80 + 1) }],
    ['пакет короче на байт', { plain: sequence(2 * 80 - 1) }],
    ['записи чата под видом доски', { what: WHAT_BOARD }],
    ['записи доски под видом чата', { entries: [boardEntry(1), boardEntry(2)] }],
    ['лишний байт в конце', { tail: hex('00') }],
  ])('отказ разбора: %s', async (_, changes) => {
    expect(await parseHist(await layout(changes), ROOM)).toBeNull();
  });

  it('отказ при любой неполной длине', async () => {
    const { bytes } = await build({ entries: [entry(1)] });
    for (let length = 0; length < bytes.length; length++)
      expect(await parseHist(bytes.slice(0, length), ROOM)).toBeNull();
  });

  it('перенесённый другому просящему, под другой nonce, вид или к другому отвечающему — не открывается', async () => {
    const { box } = await build();
    const moved = async (changes: Changes) => (await parseHist(concat(body(changes), box), ROOM))!;
    expect(await open(await moved({}))).not.toBeNull();
    expect(await open(await moved({ nonce: flip(NONCE) }))).toBeNull();
    // Записи другого вида — другой длины: под чужим видом ответ не проходит и разбора.
    expect(await parseHist(concat(body({ what: 2 }), box), ROOM)).toBeNull();
    const { box: empty } = await build({ entries: [] });
    const none = (what: number) => parseHist(concat(body({ what, entries: [] }), empty), ROOM);
    expect(await open((await none(1))!)).toEqual([]);
    expect(await open((await none(2))!)).toBeNull();
    const own = await pairKey(stranger.ek.privateKey, responder.ek.publicKey);
    expect(await open(await moved({}), responder.card, stranger.card, own)).toBeNull();
    expect(
      await open(await moved({ requester: stranger.member }), responder.card, stranger.card, own),
    ).toBeNull();
    expect(await open(await moved({ responder: stranger.member }))).toBeNull();
  });

  it('карточка другой строки, другая карточка той же строки, обратное направление — null', async () => {
    const hist = await build();
    const renamed = (who: Person) => buildCard({ ...who.card, name: 'Other' }, null, who.ik.privateKey);
    expect(await open(hist, stranger.card)).toBeNull();
    expect(await open(hist, await renamed(responder))).toBeNull();
    expect(await open(hist, responder.card, await renamed(requester))).toBeNull();
    expect(await open(hist, requester.card, responder.card)).toBeNull();
  });

  it('строки тела — не строки карточек: null, даже если пакет запечатан под этим телом', async () => {
    for (const changes of [{ requester: stranger.member }, { responder: stranger.member }]) {
      const hist = (await parseHist(await layout(changes), ROOM))!;
      expect(hist).not.toBeNull();
      expect(await open(hist)).toBeNull();
    }
  });

  it('карточка другой встречи на любой из сторон — null у openHist и RangeError у сборки', async () => {
    const foreign = (who: Person) => buildCard({ ...who.card, room: flip(ROOM) }, null, who.ik.privateKey);
    const [other, mine] = [await foreign(responder), await foreign(requester)];
    const { body: head } = await build();
    const hash = Uint8Array.from(createHash('sha256').update(head).digest());
    for (const [from, me] of [
      [other, requester.card],
      [responder.card, mine],
    ] as const) {
      // Запечатано верно и именно этим карточкам: отказать может только встреча.
      const key = await histBoxKey(pair, hash, from.helloId, me.helloId);
      const plain = concat(...two().map(written));
      const hist = (await parseHist(concat(head, IV, await aesGcmSeal(key, IV, plain)), ROOM))!;
      expect(hist).not.toBeNull();
      expect(await open(hist, from, me)).toBeNull();
      const asked = {
        room: ROOM,
        requester: REQUESTER,
        responder: RESPONDER,
        nonce: NONCE,
        what: 1,
      } as const;
      await expect(buildHist(pair, asked, from, me, [entry(1)], IV)).rejects.toThrow(RangeError);
    }
  });

  it('после ответа в памяти не остаётся ни ключа, ни открытого текста; чужое цело', async () => {
    const own = await pairKey(requester.ek.privateKey, responder.ek.publicKey);
    const entries = two();
    const head = { room: ROOM, requester: REQUESTER, responder: RESPONDER, nonce: NONCE, what: 1 } as const;
    const built = await unwiped(
      () => buildHist(pair, head, responder.card, requester.card, entries, IV),
      () => [],
    );
    expect(built.seen).toBeGreaterThanOrEqual(3);
    expect(built.left).toEqual([]);
    expect(entries).toEqual(two());
    const opened = await unwiped(
      () => openHist(own, built.result, responder.card, requester.card),
      () => [],
    );
    // Отданные ключи — копии: открытый текст затёрт, а они целы.
    expect(opened.result).toEqual(entries);
    expect(opened.seen).toBeGreaterThanOrEqual(3);
    expect(opened.left).toEqual([]);
    const wrong = (await parseHist(await layout({ entries: [entry(2), entry(1)] }), ROOM))!;
    const refused = await unwiped(
      () => openHist(own, wrong, responder.card, requester.card),
      () => [],
    );
    expect(refused.result).toBeNull();
    expect(refused.left).toEqual([]);
  });

  it('ключи отвергнутого ответа, уже прочитанные из открытого текста, тоже затёрты', async () => {
    const wrong = (await parseHist(await layout({ entries: [entry(2), entry(1)] }), ROOM))!;
    const take = vi.spyOn(Reader.prototype, 'take');
    expect(await open(wrong)).toBeNull();
    const read = take.mock.results.map(({ value }) => value as Bytes | null);
    take.mockRestore();
    // На запись — три чтения: имя, `helloId`, ключ.
    expect(read).toHaveLength(2 * 3);
    expect([read[2], read[5]]).toEqual([new Uint8Array(32), new Uint8Array(32)]);
  });

  it('ключ пакета `key` к ответу не подходит', async () => {
    const head = body({ entries: [entry(1)] });
    const hash = Uint8Array.from(createHash('sha256').update(head).digest());
    const key = await boxKey(pair, hash, responder.card.helloId, requester.card.helloId);
    const bytes = concat(head, IV, await aesGcmSeal(key, IV, written(entry(1))));
    const hist = (await parseHist(bytes, ROOM))!;
    expect(hist).not.toBeNull();
    expect(await open(hist)).toBeNull();
  });

  it('испорченный байт пакета — null', async () => {
    const { bytes } = await build({ entries: [entry(1)] });
    for (let byte = 71; byte < bytes.length; byte++)
      expect(await parseAndOpen(flip(bytes, byte * 8))).toBeNull();
  });

  it('неверный вход сборки — RangeError', async () => {
    for (const changes of [
      { room: sequence(15) },
      { nonce: sequence(12) },
      { requester: stranger.member },
      { responder: stranger.member },
      { entries: [{ ...entry(1), id: sequence(15) }] },
      board({ ...boardEntry(1), author: sequence(15) }),
      { entries: [{ ...entry(1), helloId: sequence(16) }] },
      { entries: [{ ...entry(1), key: sequence(31) }] },
      board(boardEntry(1, 1, 2 ** 32)),
    ])
      await expect(build(changes)).rejects.toThrow(RangeError);
  });

  it('кодирование однозначно: открывается то, что запечатано; собирается в те же байты', () =>
    property(30, async (random) => {
      const what = random.pick([1, 2] as const);
      const entries = times(random.pick([0, 1, 7, 128]), () => random.bytes(16))
        .sort(compare)
        .map((name): Entry => {
          const rest = { helloId: random.bytes(32), key: random.bytes(32) };
          const e = random.int(1, 0xfffffffe);
          return what === 1 ? { id: name, ...rest } : { author: name, e, until: e, ...rest };
        });
      const built = await build({ what, entries, nonce: random.bytes(16) });
      const parsed = (await parseHist(built.bytes, ROOM))!;
      const opened = (await open(parsed))!;
      expect(opened).toEqual(entries);
      const again = await build({ what: parsed.what, entries: opened, nonce: parsed.nonce });
      expect(toHex(again.bytes)).toBe(toHex(built.bytes));
      expect(await parseAndOpen(flip(built.bytes, random.int(0, built.bytes.length * 8 - 1)))).toBeNull();
    }));
});
