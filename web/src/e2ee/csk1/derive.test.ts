// @vitest-environment node
import { createECDH, createHash, createHmac, hkdfSync } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { type Bytes, label } from './bytes';
import {
  beatKey,
  boardKey,
  boxKey,
  chatChainNext,
  chatChainStart,
  chatKey,
  continuedGeneration,
  forward,
  freshGeneration,
  type Generation,
  generationContext,
  generationFromBox,
  histBoxKey,
  LABELS,
  linkProofKey,
  mediaKey,
  nextSecret,
  type OwnGeneration,
  pairKey,
  type PairKey,
  prefix,
  previewKey,
  responderRank,
} from './derive';
import { generateEcdhPair, importTestEcdhPair } from './prim';
import { flip, secretsOf, sequence, toHex, unwiped } from './test-kit';

/*
  Вторая запись формул — на `node:crypto` и прямо по тексту спецификации, без функций модуля: ошибка, сделанная в
  модуле, здесь не повторится сама собой.
*/
const z = (text: string) => Buffer.from(`${text}\0`, 'latin1');
const be32 = (value: number) => {
  const buffer = Buffer.alloc(4);
  buffer.writeUInt32BE(value);
  return buffer;
};
const nodeHkdf = (ikm: Uint8Array, salt: Uint8Array, info: Uint8Array) =>
  Buffer.from(hkdfSync('sha256', ikm, salt, info, 32)).toString('hex');
const nodeHash = (...parts: Uint8Array[]) => createHash('sha256').update(Buffer.concat(parts)).digest('hex');

const room = sequence(16, 0x10);
const helloId = sequence(32, 0x40);
const secret = sequence(32, 0x80);
const ctx = sequence(32, 0xc0);

/** Те же ключи, чьими бы поколения ни были. */
const same = (a: Generation, b: Generation) =>
  expect({ ...show(a), origin: null }).toEqual({ ...show(b), origin: null });
const show = (generation: Generation) =>
  Object.fromEntries(
    Object.entries(generation).map(([name, value]) => [
      name,
      value instanceof Uint8Array ? toHex(value) : value,
    ]),
  );

afterEach(() => vi.restoreAllMocks());

async function pairs(): Promise<{ ab: PairKey; ba: PairKey; ac: PairKey }> {
  const [a, b, c] = [await generateEcdhPair(), await generateEcdhPair(), await generateEcdhPair()];
  return {
    ab: await pairKey(a.privateKey, b.publicKey),
    ba: await pairKey(b.privateKey, a.publicKey),
    ac: await pairKey(a.privateKey, c.publicKey),
  };
}

describe('метки (§1)', () => {
  it('в модуле — ровно метки спецификации', () => {
    expect([...LABELS].sort()).toEqual(
      [
        'csk1 link proof',
        'csk1 ctx',
        'csk1 next',
        'csk1 media',
        'csk1 preview',
        'csk1 beat',
        'csk1 chat',
        'csk1 chat next',
        'csk1 chat key',
        'csk1 board',
        'csk1 box',
        'csk1 chat aad',
        'csk1 chat sig',
        'csk1 chat message',
        'csk1 chat id',
        'csk1 file',
        'csk1 hist box',
        'csk1 responder',
      ].sort(),
    );
  });

  it('ни одна не является началом другой, и все различны', () => {
    const bytes = LABELS.map((text) => toHex(label(text)));
    for (const [i, a] of bytes.entries())
      for (const [j, b] of bytes.entries()) if (i !== j) expect(b.startsWith(a)).toBe(false);
  });

  it('область CFE1 не тронута', () => {
    for (const text of LABELS) expect(text.startsWith('cord-e2ee/')).toBe(false);
  });

  it('других меток в коде модуля нет: все записаны в derive.ts', () => {
    const sources = import.meta.glob<string>(['./*.ts', '!./*.test.ts', '!./test-kit.ts'], {
      query: '?raw',
      import: 'default',
      eager: true,
    });
    expect(Object.keys(sources)).toContain('./derive.ts');
    for (const [file, text] of Object.entries(sources)) {
      const found = [...text.matchAll(/['"`](csk1 [^'"`:]*)['"`]/g)].map((match) => match[1]!);
      if (file === './derive.ts') expect(new Set(found)).toEqual(new Set(LABELS));
      else expect(found, file).toEqual([]);
    }
  });
});

describe('PREFIX (§1)', () => {
  it('«csk1», тип и номер встречи — 21 байт', () => {
    expect(toHex(prefix(0x10, room))).toBe(`63736b3110${toHex(room)}`);
    expect(prefix(0x10, room)).toHaveLength(21);
  });

  it('тип вне байта и номер встречи не в 16 байт — RangeError', () => {
    expect(() => prefix(0x100, room)).toThrow(RangeError);
    expect(() => prefix(1, sequence(15))).toThrow(RangeError);
    expect(() => prefix(1, sequence(17))).toThrow(RangeError);
  });
});

describe('формулы сходятся с независимым расчётом', () => {
  it('LK, §2', async () => {
    const k = sequence(16, 0xa0);
    expect(toHex(await linkProofKey(k, room, 0))).toBe(
      nodeHkdf(k, room, Buffer.concat([z('csk1 link proof'), Buffer.of(0)])),
    );
    expect(toHex(await linkProofKey(k, room, 7))).toBe(
      nodeHkdf(k, room, Buffer.concat([z('csk1 link proof'), Buffer.of(7)])),
    );
  });

  it('ctx, §4', async () => {
    for (const g of [1, 258, 0x80000000, 0xfffffffe])
      expect(toHex(await generationContext(room, helloId, g))).toBe(
        nodeHash(z('csk1 ctx'), room, helloId, be32(g)),
      );
  });

  it.each([
    ['GS[g]', nextSecret, 'csk1 next'],
    ['K_send[g]', mediaKey, 'csk1 media'],
    ['K_prev[g]', previewKey, 'csk1 preview'],
    ['K_beat[g]', beatKey, 'csk1 beat'],
    ['CC[g] начала отрезка', chatChainStart, 'csk1 chat'],
    ['CC[g] продолжения', chatChainNext, 'csk1 chat next'],
    ['CK[g]', chatKey, 'csk1 chat key'],
    ['BK[r]', boardKey, 'csk1 board'],
  ] as const)('%s, §4', async (_, derive, text) => {
    expect(toHex(await derive(secret, ctx))).toBe(nodeHkdf(secret, ctx, z(text)));
  });

  it('ранг отвечающего, §10.4', async () => {
    const nonce = sequence(16, 1);
    const member = sequence(16, 0x55);
    expect(toHex(await responderRank(nonce, member))).toBe(nodeHash(z('csk1 responder'), nonce, member));
  });

  it('P(a, b) и ключи пакетов, §2, §5.2, §10.4', async () => {
    const jwk = (ecdh: ReturnType<typeof createECDH>) => ({
      kty: 'EC',
      crv: 'P-256',
      d: ecdh.getPrivateKey().toString('base64url'),
      x: ecdh.getPublicKey().subarray(1, 33).toString('base64url'),
      y: ecdh.getPublicKey().subarray(33).toString('base64url'),
    });
    const [nodeA, nodeB] = [createECDH('prime256v1'), createECDH('prime256v1')];
    nodeA.setPrivateKey(sequence(32, 1));
    nodeB.setPrivateKey(sequence(32, 2));
    const [a, b] = [await importTestEcdhPair(jwk(nodeA)), await importTestEcdhPair(jwk(nodeB))];
    const shared = nodeA.computeSecret(nodeB.getPublicKey());
    const pair = await pairKey(a.privateKey, b.publicKey);
    const [bodyHash, from, to] = [sequence(32, 3), sequence(32, 4), sequence(32, 5)];
    expect(toHex(await boxKey(pair, bodyHash, from, to))).toBe(
      nodeHkdf(shared, bodyHash, Buffer.concat([z('csk1 box'), from, to])),
    );
    expect(toHex(await histBoxKey(pair, bodyHash, from, to))).toBe(
      nodeHkdf(shared, bodyHash, Buffer.concat([z('csk1 hist box'), from, to])),
    );
  });
});

describe('каждый вход влияет на ответ', () => {
  const nonce = sequence(16, 1);
  const cases: [string, (...inputs: Bytes[]) => Promise<Bytes>, Bytes[]][] = [
    ['linkProofKey', (k, r) => linkProofKey(k!, r!, 0), [sequence(16, 0xa0), room]],
    ['generationContext', (r, id) => generationContext(r!, id!, 5), [room, helloId]],
    ['nextSecret', (gs, c) => nextSecret(gs!, c!), [secret, ctx]],
    ['mediaKey', (gs, c) => mediaKey(gs!, c!), [secret, ctx]],
    ['previewKey', (gs, c) => previewKey(gs!, c!), [secret, ctx]],
    ['beatKey', (gs, c) => beatKey(gs!, c!), [secret, ctx]],
    ['chatChainStart', (gs, c) => chatChainStart(gs!, c!), [secret, ctx]],
    ['chatChainNext', (cc, c) => chatChainNext(cc!, c!), [secret, ctx]],
    ['chatKey', (cc, c) => chatKey(cc!, c!), [secret, ctx]],
    ['boardKey', (gs, c) => boardKey(gs!, c!), [secret, ctx]],
    ['responderRank', (n, m) => responderRank(n!, m!), [nonce, sequence(16, 0x55)]],
  ];

  it.each(cases)(
    '%s: 32 байта; любой изменённый байт любого входа меняет ответ',
    async (_, derive, inputs) => {
      const base = await derive(...inputs);
      expect(base).toHaveLength(32);
      const seen = new Set([toHex(base)]);
      let count = 1;
      for (const [i, input] of inputs.entries())
        for (let byte = 0; byte < input.length; byte++) {
          const changed = inputs.map((bytes, j) => (i === j ? flip(bytes, byte * 8 + (byte % 8)) : bytes));
          seen.add(toHex(await derive(...changed)));
          count++;
        }
      expect(seen.size).toBe(count);
    },
  );

  it('поколение влияет на LK и ctx в каждом байте', async () => {
    const proofs = await Promise.all([0, 1, 128].map((gen) => linkProofKey(sequence(16), room, gen)));
    expect(new Set(proofs.map(toHex)).size).toBe(3);
    const contexts = await Promise.all(
      [1, 2, 0x101, 0x10001, 0x1000001].map((g) => generationContext(room, helloId, g)),
    );
    expect(new Set(contexts.map(toHex)).size).toBe(5);
  });

  it('ключи пакетов: пара, тело и обе карточки; два вида пакетов не пересекаются', async () => {
    const { ab, ac } = await pairs();
    const inputs = [sequence(32, 1), sequence(32, 2), sequence(32, 3)] as const;
    const seen = new Set<string>();
    let count = 0;
    for (const derive of [boxKey, histBoxKey])
      for (const pair of [ab, ac]) {
        seen.add(toHex(await derive(pair, ...inputs)));
        count++;
        for (const i of [0, 1, 2] as const)
          for (const bit of [0, 100, 255]) {
            const changed = inputs.map((bytes, j) => (i === j ? flip(bytes, bit) : bytes));
            seen.add(toHex(await derive(pair, changed[0]!, changed[1]!, changed[2]!)));
            count++;
          }
      }
    expect(seen.size).toBe(count);
  });
});

describe('длины входов: неверная — RangeError', () => {
  const short = (bytes: Bytes) => bytes.slice(1);

  it('встреча, секрет ссылки, карточка, секреты, хэши', async () => {
    const { ab } = await pairs();
    const wrong: (() => Promise<unknown>)[] = [
      () => linkProofKey(sequence(15), room, 0),
      () => linkProofKey(sequence(32), room, 0),
      () => linkProofKey(sequence(16), short(room), 0),
      () => linkProofKey(sequence(16), room, 256),
      () => generationContext(short(room), helloId, 1),
      () => generationContext(room, short(helloId), 1),
      () => generationContext(room, helloId, 0),
      () => generationContext(room, helloId, 0xffffffff),
      () => generationContext(room, helloId, 2 ** 32),
      () => boxKey(ab, short(ctx), helloId, helloId),
      () => boxKey(ab, ctx, short(helloId), helloId),
      () => boxKey(ab, ctx, helloId, short(helloId)),
      () => histBoxKey(ab, ctx, helloId, short(helloId)),
      () => responderRank(sequence(15), room),
      () => responderRank(sequence(16), sequence(17)),
      () => freshGeneration(room, helloId, 1, short(secret)),
      () => freshGeneration(room, helloId, 0, secret),
      () => generationFromBox(short(room), helloId, 1, 1, secret),
    ];
    for (const derive of [
      nextSecret,
      mediaKey,
      previewKey,
      beatKey,
      chatChainStart,
      chatChainNext,
      chatKey,
      boardKey,
    ])
      wrong.push(
        () => derive(short(secret), ctx),
        () => derive(secret, short(ctx)),
      );
    for (const [i, call] of wrong.entries()) await expect(call(), `случай ${i}`).rejects.toThrow(RangeError);
  });
});

describe('парный ключ (§2)', () => {
  it('у двух сторон один; при переставленных карточках ключ пакета другой', async () => {
    const { ab, ba } = await pairs();
    const [one, two] = [sequence(32, 1), sequence(32, 2)];
    expect(toHex(await boxKey(ab, ctx, one, two))).toBe(toHex(await boxKey(ba, ctx, one, two)));
    expect(toHex(await boxKey(ab, ctx, one, two))).not.toBe(toHex(await boxKey(ba, ctx, two, one)));
  });

  it('неизвлекаемый ключ HKDF, годный только для вывода битов', async () => {
    const { ab } = await pairs();
    expect(ab.extractable).toBe(false);
    expect(ab.algorithm.name).toBe('HKDF');
    expect(ab.usages).toEqual(['deriveBits']);
  });
});

describe('поколения отправителя (§4)', () => {
  it('свежее: отрезок начинается с него, цепочка чата и ключ доски — из его секрета', async () => {
    const fresh = await freshGeneration(room, helloId, 7, secret);
    const at = await generationContext(room, helloId, 7);
    expect(show(fresh)).toEqual({
      origin: 'own',
      room: toHex(room),
      sender: toHex(helloId),
      g: 7,
      run: 7,
      gs: toHex(secret),
      cc: toHex(await chatChainStart(secret, at)),
      bk: toHex(await boardKey(secret, at)),
      media: toHex(await mediaKey(secret, at)),
      preview: toHex(await previewKey(secret, at)),
      beat: toHex(await beatKey(secret, at)),
      chat: toHex(await chatKey(await chatChainStart(secret, at), at)),
    });
  });

  it('продолженное: номер следующий, отрезок и ключ доски прежние', async () => {
    const fresh = await freshGeneration(room, helloId, 7, secret);
    const next = await continuedGeneration(fresh);
    const at = await generationContext(room, helloId, 8);
    const gs = await nextSecret(secret, at);
    const cc = await chatChainNext(fresh.cc, at);
    expect(show(next)).toEqual({
      origin: 'own',
      room: toHex(room),
      sender: toHex(helloId),
      g: 8,
      run: 7,
      gs: toHex(gs),
      cc: toHex(cc),
      bk: toHex(fresh.bk),
      media: toHex(await mediaKey(gs, at)),
      preview: toHex(await previewKey(gs, at)),
      beat: toHex(await beatKey(gs, at)),
      chat: toHex(await chatKey(cc, at)),
    });
  });

  it('все ключи одного поколения различны', async () => {
    const keys = secretsOf(await freshGeneration(room, helloId, 1, secret)).map(toHex);
    expect(keys).toHaveLength(7);
    expect(new Set(keys).size).toBe(7);
  });

  it('поколение не делит память с входом', async () => {
    const gs = sequence(32, 0x80);
    const fresh = await freshGeneration(room, helloId, 1, gs);
    const next = await continuedGeneration(fresh);
    const before = show(next);
    gs.fill(0);
    fresh.bk.fill(0);
    expect(toHex(fresh.gs)).toBe(toHex(secret));
    expect(show(next)).toEqual(before);
  });

  it('после последнего поколения, 0xFFFFFFFE, продолжить нельзя', async () => {
    const last = await freshGeneration(room, helloId, 0xfffffffe, secret);
    await expect(continuedGeneration(last)).rejects.toThrow(RangeError);
  });
});

describe('поколение из пакета (§5.2)', () => {
  it('32 байта при run = g: то же свежее поколение', async () => {
    same(
      (await generationFromBox(room, helloId, 5, 5, secret))!,
      await freshGeneration(room, helloId, 5, secret),
    );
  });

  it('96 байт при run < g: цепочка чата и ключ доски — из пакета', async () => {
    const third = await continuedGeneration(await freshGeneration(room, helloId, 5, secret));
    const plain = Uint8Array.from([...third.gs, ...third.cc, ...third.bk]);
    same((await generationFromBox(room, helloId, 6, 5, plain))!, third);
  });

  it('длина не своего вида — null', async () => {
    const long = sequence(96);
    expect(await generationFromBox(room, helloId, 6, 5, secret)).toBeNull();
    expect(await generationFromBox(room, helloId, 6, 6, long)).toBeNull();
    for (const length of [0, 31, 33, 95, 97]) {
      expect(await generationFromBox(room, helloId, 6, 6, sequence(length))).toBeNull();
      expect(await generationFromBox(room, helloId, 6, 5, sequence(length))).toBeNull();
    }
  });

  it('run вне 1…g — null', async () => {
    expect(await generationFromBox(room, helloId, 5, 6, sequence(96))).toBeNull();
    expect(await generationFromBox(room, helloId, 5, 0, sequence(96))).toBeNull();
    expect(await generationFromBox(room, helloId, 0, 0, secret)).toBeNull();
  });
});

describe('чьё поколение (§4, §5.2)', () => {
  it('своё — `own`; продолжить можно только своё: `TypeError`', async () => {
    const own = await freshGeneration(room, helloId, 5, secret);
    expect(own.origin).toBe('own');
    expect((await continuedGeneration(own)).origin).toBe('own');
    const received = (await generationFromBox(room, helloId, 5, 5, secret))!;
    expect(received.origin).toBe('received');
    const continued = (await generationFromBox(room, helloId, 6, 5, sequence(96)))!;
    expect(continued.origin).toBe('received');
    for (const wrong of [received, continued, { ...own, origin: undefined }])
      await expect(continuedGeneration(wrong as never)).rejects.toThrow(TypeError);
  });
});

describe('поколение помнит свою встречу и отправителя (§4)', () => {
  const whose = ({ room: at, sender }: Generation) => [toHex(at), toHex(sender)];
  const alices = [toHex(room), toHex(helloId)];

  it('свежее и полученное: встреча и `helloId`, от которых выведены ключи', async () => {
    expect(whose(await freshGeneration(room, helloId, 5, secret))).toEqual(alices);
    expect(whose((await generationFromBox(room, helloId, 5, 5, secret))!)).toEqual(alices);
    expect(whose((await generationFromBox(room, helloId, 6, 5, sequence(96)))!)).toEqual(alices);
  });

  it('продолжению встречу и отправителя не называют: они — от прежнего поколения', async () => {
    const next = await continuedGeneration(await freshGeneration(room, helloId, 5, secret));
    expect(whose(next)).toEqual(alices);
    expect(toHex(next.gs)).toBe(toHex(await nextSecret(secret, await generationContext(room, helloId, 6))));
  });

  it('это свои копии: перемена массивов вызывающего до них не доходит, даже пока ключи выводятся', async () => {
    const [ownRoom, ownHello] = [room.slice(), helloId.slice()];
    const expected = show(await freshGeneration(room, helloId, 5, secret));
    const pending = freshGeneration(ownRoom, ownHello, 5, secret);
    ownRoom.fill(0);
    ownHello.fill(0);
    const fresh = await pending;
    expect(show(fresh)).toEqual(expected);

    const further = show(await forward(fresh, 8));
    const later = forward(fresh, 8);
    fresh.room.fill(0);
    fresh.sender.fill(0);
    expect(show(await later)).toEqual(further);
    expect([further.room, further.sender]).toEqual(alices);

    const [boxRoom, boxHello] = [room.slice(), helloId.slice()];
    const opening = generationFromBox(boxRoom, boxHello, 6, 5, sequence(96));
    boxRoom.fill(0);
    boxHello.fill(0);
    expect(whose((await opening)!)).toEqual(alices);
  });
});

describe('затёртое поколение', () => {
  /** Так затирает и модуль, и оболочка: нулями, оставляя сам объект. */
  const wiped = (generation: OwnGeneration): OwnGeneration => ({
    ...generation,
    ...{ gs: new Uint8Array(32), cc: new Uint8Array(32), bk: new Uint8Array(32) },
  });
  const zeros = new Uint8Array(32);
  const isWiped = new RangeError('csk1: generation secret is wiped');

  it('стёртое сразу после вызова: продолжение то же, что от целого, — и секреты, и чьё оно', async () => {
    const prev = await freshGeneration(room, helloId, 5, secret);
    const expected = show(await continuedGeneration(await freshGeneration(room, helloId, 5, secret)));
    const pending = continuedGeneration(prev);
    for (const bytes of [prev.gs, prev.cc, prev.bk, prev.room, prev.sender]) bytes.fill(0);
    expect(show(await pending)).toEqual(expected);
  });

  it('стёртое до вызова не начать и не продолжить — RangeError, и ни один ключ не выводится', async () => {
    const prev = await freshGeneration(room, helloId, 5, secret);
    const imported = vi.spyOn(crypto.subtle, 'importKey');
    await expect(freshGeneration(room, helloId, 5, zeros)).rejects.toThrow(isWiped);
    // Довольно и одного стёртого секрета из трёх: из каждого выводится свой ключ.
    for (const wrong of [wiped(prev), { ...prev, gs: zeros }, { ...prev, cc: zeros }, { ...prev, bk: zeros }])
      await expect(continuedGeneration(wrong)).rejects.toThrow(isWiped);
    expect(imported).not.toHaveBeenCalled();
  });

  it('одного ненулевого байта секрета довольно', async () => {
    for (const at of [0, 31]) {
      const gs = new Uint8Array(32);
      gs[at] = 1;
      expect((await continuedGeneration(await freshGeneration(room, helloId, 5, gs))).g).toBe(6);
    }
  });

  it('нулевой секрет из сети не входит: хоть один из трёх — null, и ни один ключ не выводится', async () => {
    const imported = vi.spyOn(crypto.subtle, 'importKey');
    expect(await generationFromBox(room, helloId, 5, 5, zeros)).toBeNull();
    for (const at of [0, 32, 64]) {
      const plain = sequence(96, 1);
      plain.fill(0, at, at + 32);
      expect(await generationFromBox(room, helloId, 6, 5, plain), `секрет с байта ${at}`).toBeNull();
    }
    expect(imported).not.toHaveBeenCalled();
    // Одного ненулевого байта довольно и здесь.
    const [fresh, continued] = [new Uint8Array(32), new Uint8Array(96)];
    fresh[31] = 1;
    for (const at of [0, 63, 64]) continued[at] = 1;
    expect((await generationFromBox(room, helloId, 5, 5, fresh))!.g).toBe(5);
    expect((await generationFromBox(room, helloId, 6, 5, continued))!.g).toBe(6);
  });
});

describe('секреты в памяти не остаются', () => {
  it('общий секрет ECDH затёрт, когда парный ключ готов', async () => {
    const [a, b] = [await generateEcdhPair(), await generateEcdhPair()];
    const { seen, left } = await unwiped(
      () => pairKey(a.privateKey, b.publicKey),
      () => [],
    );
    expect(seen).toBe(2);
    expect(left).toEqual([]);
  });

  it('свежее и продолженное поколение: затёрто всё, кроме входа и ответа', async () => {
    const gs = secret.slice();
    const fresh = await unwiped(() => freshGeneration(room, helloId, 5, gs), secretsOf);
    expect(fresh.seen).toBeGreaterThan(8);
    expect(fresh.left).toEqual([]);
    expect(toHex(gs)).toBe(toHex(secret));
    const before = show(fresh.result);
    const next = await unwiped(() => continuedGeneration(fresh.result), secretsOf);
    expect(next.seen).toBeGreaterThan(8);
    expect(next.left).toEqual([]);
    expect(show(fresh.result)).toEqual(before);
  });

  it('вывод на 64 шага: ни одного промежуточного секрета', async () => {
    const from = await freshGeneration(room, helloId, 5, secret);
    const before = show(from);
    const { result, seen, left } = await unwiped(() => forward(from, 69), secretsOf);
    expect(result.g).toBe(69);
    expect(seen).toBeGreaterThan(64 * 4);
    expect(left).toEqual([]);
    expect(show(from)).toEqual(before);
  });

  it('свои копии исходных секретов — тоже: в WebCrypto ключ доски не попадает, и перехват его не видит', async () => {
    const from = await freshGeneration(room, helloId, 5, secret);
    const copies = [from.gs, from.cc, from.bk].map((bytes) => vi.spyOn(bytes, 'slice'));
    const next = await continuedGeneration(from);
    for (const { mock } of copies)
      expect(mock.results.map(({ value }) => toHex(value as Bytes))).toEqual([toHex(new Uint8Array(32))]);
    expect(toHex(next.bk)).toBe(toHex(from.bk));
  });

  it('и тогда, когда вывод прервался: последнее поколение продолжить нельзя', async () => {
    const last = await freshGeneration(room, helloId, 0xfffffffc, secret);
    const failed = () => forward(last, 0xffffffff).catch((error: unknown) => error);
    const { result, seen, left } = await unwiped(failed, () => []);
    expect(result).toBeInstanceOf(RangeError);
    expect(seen).toBeGreaterThan(0);
    expect(left).toEqual([]);
  });
});

describe('один вывод не удался — вышедшие рядом с ним затёрты', () => {
  const after = async (work: Promise<unknown>) => {
    const answer = await work.catch((error: unknown) => error);
    // Соседние выводы кончаются позже ошибки: дать им время появиться в памяти.
    await new Promise((resolve) => setTimeout(resolve, 20));
    return answer;
  };

  const start = freshGeneration(room, helloId, 5, secret);

  // Свежее поколение — два вывода и ещё четыре; продолженное на два шага — дважды по два и четыре.
  it.each([
    ['свежее', 6, () => freshGeneration(room, helloId, 5, secret.slice())],
    ['вперёд на два шага', 8, async () => forward(await start, 7)],
  ])('%s', async (_, count, run) => {
    await start;
    for (let broken = 0; broken < count; broken++) {
      const { result, left } = await unwiped(
        () => after(run()),
        () => [],
        broken,
      );
      expect(result, `вывод ${broken}`).toEqual(new Error('test-kit: refused'));
      expect(left, `вывод ${broken}`).toEqual([]);
    }
  });
});

// HMAC из `node:crypto` здесь не нужен формулам — он сверяет сам `hkdfSync`: RFC 5869 в две строки.
it('независимый расчёт HKDF сходится с определением RFC 5869', () => {
  const prk = createHmac('sha256', ctx).update(secret).digest();
  const okm = createHmac('sha256', prk).update(z('csk1 next')).update(Buffer.of(1)).digest('hex');
  expect(nodeHkdf(secret, ctx, z('csk1 next'))).toBe(okm);
});
