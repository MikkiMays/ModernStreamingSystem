// @vitest-environment node
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { format } from 'prettier';
import { beforeAll, describe, expect, it } from 'vitest';
import { beatAuthentic, buildBeat, parseBeat } from './beat';
import { type Bytes, bytesToUuid, compare, concat, uuidToBytes } from './bytes';
import { acceptCard, acceptProfile, buildCard, type Card, cardProves } from './card';
import { chatMessageId, chatMessageKey, openChat, readEnvelope, sealChat } from './chat';
import {
  boxKey,
  continuedGeneration,
  forward,
  freshGeneration,
  type Generation,
  generationContext,
  histBoxKey,
  linkProofKey,
  type OwnGeneration,
  pairKey,
  type PairKey,
  type ReceivedGeneration,
  responderRank,
} from './derive';
import {
  type BoardKey,
  buildAsk,
  buildHist,
  type MessageKey,
  openHist,
  parseAsk,
  parseHist,
} from './history';
import {
  acceptKey,
  advanceGeneration,
  buildKey,
  openBox,
  parseKey,
  sealBox,
  type SignedKey,
  verifyKey,
} from './key';
import { readLinkSecret, writeLinkSecret } from './link';
import {
  buildFileNote,
  contentSize,
  FILE_CHUNK_BYTES,
  openFile,
  readFileNote,
  sealedSize,
  sealFileChunk,
} from './file';
import { buildNeed, parseNeed } from './need';
import { openPreview, readPreview, sealPreview } from './preview';
import {
  aesGcmOpen,
  type EcdhPair,
  importTestEcdhPair,
  importTestSignPair,
  sha256,
  type SignPair,
} from './prim';
import { hex, sequence, toHex } from './test-kit';
import {
  buildVectors,
  type Case,
  type Inputs,
  signaturesOf,
  type Vector,
  type VectorFile,
} from './vectors/build';

/*
  Эталонные векторы CSK1 (§14). Файл `vectors/csk1-v1.json` сверен второй реализацией на другом языке; здесь каждый
  вектор пересчитывается функциями модуля и сравнивается побайтно.

  Пересобрать файл: `CSK1_VECTORS=write npx vitest run src/e2ee/csk1/vectors.test.ts`. Это не «обновить снимок»:
  изменившийся вектор значит, что изменился протокол, и клиенты двух версий друг друга не поймут. Прежние подписи
  остаются, пока сходятся, так что без перемен в протоколе пересборка даёт тот же файл.
*/
const DIR = join(import.meta.dirname, 'vectors');
const FILE = join(DIR, 'csk1-v1.json');

const read = (path: string) => readFileSync(path, 'utf8');
const written = (file: VectorFile) =>
  format(JSON.stringify(file), { parser: 'json', singleQuote: true, printWidth: 110, trailingComma: 'all' });

interface Party {
  member: Bytes;
  ik: SignPair;
  ek: EcdhPair;
  card: Card;
}

const inputs = JSON.parse(read(join(DIR, 'inputs.json'))) as Inputs;
let file: VectorFile;
const people: Record<string, Party> = {};
const room = hex(inputs.room);

/** Поле вектора: байты в hex, число или имя участника. */
const text = (value: unknown) => {
  expect(typeof value).toBe('string');
  return value as string;
};
const bytes = (value: unknown) => hex(text(value));
const number = (value: unknown) => {
  expect(typeof value).toBe('number');
  return value as number;
};
const list = (value: unknown) => value as Record<string, unknown>[];
const who = (value: unknown) => people[text(value)]!;
const out = (name: string) => file.vectors.find((vector) => vector.name === name)!.out;
const pairOf = (own: Party, peer: Party): Promise<PairKey> => pairKey(own.ek.privateKey, peer.ek.publicKey);
/** Тело из вектора, проверенное карточкой `sender`: чужой карточке — `null`. */
const messageOf = (name: unknown, sender: Party): Promise<SignedKey | null> =>
  acceptKey(bytes(out(text(name)).bytes), room, sender.card);

/** Поколение из вектора, собранное заново от своего начала. */
async function generationOf(name: unknown): Promise<OwnGeneration> {
  const { in: given } = file.vectors.find((vector) => vector.name === name)!;
  const { helloId } = who(given.person).card;
  return given.from
    ? continuedGeneration(await generationOf(given.from))
    : freshGeneration(room, helloId, number(given.g), bytes(given.gs));
}
/** То же поколение глазами получателя: ключи те же, пометка другая. */
const received = async (name: unknown): Promise<ReceivedGeneration> => ({
  ...(await generationOf(name)),
  origin: 'received',
});
/** Ключи поколения в записи файла. `origin` — пометка модуля, в протоколе её нет. */
async function keysOf({ helloId }: Card, generation: Generation): Promise<Vector['out']> {
  const { g, run, gs, cc, bk, media, preview, beat, chat } = generation;
  const secrets = Object.entries({ gs, cc, bk, media, preview, beat, chat });
  return {
    ctx: toHex(await generationContext(room, helloId, g)),
    g,
    run,
    ...Object.fromEntries(secrets.map(([field, value]) => [field, toHex(value)])),
  };
}

beforeAll(async () => {
  if (process.env.CSK1_VECTORS === 'write') {
    const previous = existsSync(FILE) ? signaturesOf(JSON.parse(read(FILE)) as VectorFile) : new Map();
    writeFileSync(FILE, await written((await buildVectors(inputs, previous)).file));
  }
  file = JSON.parse(read(FILE)) as VectorFile;
  for (const [name, person] of Object.entries(file.inputs.people)) {
    const [ik, ek] = [await importTestSignPair(person.ik), await importTestEcdhPair(person.ek)];
    const member = hex(person.member);
    const card = (await acceptCard(bytes(out(`card-${name}`).bytes), room, member))!;
    people[name] = { member, ik, ek, card };
  }
});

describe('файл векторов', () => {
  it('собирается из inputs.json в точности: ни один вектор не разошёлся', async () => {
    const { file: built } = await buildVectors(inputs, signaturesOf(file));
    expect(built).toEqual(file);
    expect(await written(built)).toBe(read(FILE));
  });

  it('несёт свои входы и версию', () => {
    expect(file.version).toBe(1);
    expect(file.inputs).toEqual(inputs);
  });

  it('имена случаев — латиницей и не повторяются', () => {
    const names = [...file.vectors, ...file.rejects, ...file.accepts].map(({ name }) => name);
    expect(new Set(names).size).toBe(names.length);
    for (const name of names) expect(name).toMatch(/^[a-z0-9-]+$/);
  });

  it('состав — не меньше обязательного (§14)', () => {
    const count = (kind: string, among: { what: string }[]) =>
      among.filter(({ what }) => what === kind).length;
    const least = {
      link: 1,
      card: 2,
      profile: 1,
      pair: 1,
      generation: 4,
      key: 2,
      box: 2,
      need: 1,
      beat: 1,
      chat: 1,
      preview: 1,
      ask: 4,
      hist: 4,
      file: 3,
      'file-steps': 1,
      'file-note': 1,
      uuid: 1,
      fragment: 3,
      advance: 2,
    };
    for (const [kind, enough] of Object.entries(least))
      expect(count(kind, file.vectors), kind).toBeGreaterThanOrEqual(enough);
    for (const kind of Object.keys(judge)) expect(count(kind, file.rejects), kind).toBeGreaterThanOrEqual(2);
    expect(file.accepts.map(({ name }) => name)).toEqual(
      expect.arrayContaining([
        ...['card-ek-of-another-row', 'card-ik-of-another-row', 'hist-chat-empty'],
        ...['card-high-s', 'card-low-s', 'card-proof-gen-3', 'card-name-120-bytes-of-4-byte-signs'],
        ...['key-64-recipients', 'need-64-entries-4-hints', 'ask-128-ids', 'hist-128-entries'],
        ...['ask-board-128-pairs', 'hist-board-128-entries'],
        ...['file-bytes-after-the-size-are-cut', 'file-note-largest-size'],
        ...['chat-payload-24439-bytes', 'chat-payload-empty', 'preview-15000-bytes'],
      ]),
    );
  });

  it('строки участников — по обе стороны от 0x80: порядок чисел со знаком дал бы другой список', () => {
    const first = Object.values(file.inputs.people).map(({ member }) => member.slice(0, 2));
    expect(first).toEqual(expect.arrayContaining(['11', '7f', '80', 'ff']));
  });

  it('у подписи с верхним и с нижним s одни подписанные байты и один helloId', async () => {
    const [low, high] = ['card-low-s', 'card-high-s'].map((name) =>
      file.accepts.find((given) => given.name === name),
    ) as [Case, Case];
    expect(text(low.bytes).slice(0, -128)).toBe(text(high.bytes).slice(0, -128));
    expect(low.helloId).toBe(high.helloId);
    const half = 0xffffffff00000000ffffffffffffffffbce6faada7179e84f3b9cac2fc632551n / 2n;
    const s = ({ signature }: Case) => BigInt(`0x${text(signature).slice(64)}`);
    expect(s(low) <= half && s(high) > half).toBe(true);
  });
});

/** Пересчёт вектора каждого вида функциями модуля. Возвращает то, что обязано совпасть с `out`. */
const recompute: Record<string, (given: Vector['in'], expected: Vector['out']) => Promise<Vector['out']>> = {
  uuid: async ({ uuid }) => {
    const own = uuidToBytes(text(uuid))!;
    expect(bytesToUuid(own)).toBe(uuid);
    return { bytes: toHex(own) };
  },

  fragment: async ({ k, gen }, expected) => {
    const read = readLinkSecret(text(expected.k), expected.kg as string | null)!;
    expect(read).toEqual({ k: bytes(k), gen });
    return { ...writeLinkSecret(bytes(k), number(gen)) };
  },

  link: async ({ k, gen }) => ({ lk: toHex(await linkProofKey(bytes(k), room, number(gen))) }),

  card: async ({ person }, expected) => {
    const { name, avatar, proven } = file.inputs.people[text(person) as keyof Inputs['people']];
    const { member, ik, ek, card } = who(person);
    const { k, gen } = file.inputs.link;
    const proofKey = proven ? await linkProofKey(hex(k), room, gen) : null;
    const core = { room, member, ik: ik.publicRaw, ek: ek.publicRaw, name, avatar: hex(avatar), gen };
    const built = await buildCard(core, proofKey, ik.privateKey);
    expect(toHex(concat(built.signed, bytes(expected.signature)))).toBe(expected.bytes);
    expect(card.name).toBe(name);
    if (proofKey) expect(await cardProves(card, proofKey, gen)).toBe(true);
    return {
      bytes: toHex(card.bytes),
      proof: card.proof && toHex(card.proof),
      signature: toHex(card.signature),
      helloId: toHex(built.helloId),
      hid: toHex(built.hid),
    };
  },

  profile: async ({ person, counter, avatar }, expected) => {
    const record = bytes(expected.bytes);
    const accepted = (await acceptProfile(record, room, who(person).card, number(counter) - 1))!;
    expect(accepted.counter).toBe(counter);
    expect(toHex(accepted.avatar)).toBe(avatar);
    return { bytes: toHex(accepted.bytes), signature: toHex(record.slice(-64)) };
  },

  pair: async ({ a, b }) => {
    const secret = async (own: Party, peer: Party) =>
      toHex(
        new Uint8Array(
          await crypto.subtle.deriveBits({ name: 'ECDH', public: peer.ek.publicKey }, own.ek.privateKey, 256),
        ),
      );
    return { ab: await secret(who(a), who(b)), ba: await secret(who(b), who(a)) };
  },

  generation: async (given, expected) => {
    const name = file.vectors.find((vector) => vector.in === given)!.name;
    const { helloId } = who(given.person).card;
    const generation = await generationOf(name);
    expect([generation.room, generation.sender]).toEqual([room, helloId]);
    if (given.from) {
      // Вывод вперёд от начала отрезка даёт то же, что шаг за шагом (§8.2, 5б).
      const { g, run } = generation;
      const first = file.vectors.find(({ what, out: { g: at } }) => what === 'generation' && at === run)!;
      expect(await forward(await generationOf(first.name), g)).toEqual(generation);
    }
    expect(Object.keys(expected)).toHaveLength(10);
    return keysOf(who(given.person).card, generation);
  },

  advance: async ({ message, sender, recipient, generation }, expected) => {
    const key = (await messageOf(message, who(sender)))!;
    const advanced = (await advanceGeneration(key, who(recipient).card, await received(generation)))!;
    expect(advanced.origin).toBe('received');
    expect(Object.keys(expected)).toHaveLength(10);
    return keysOf(who(sender).card, advanced);
  },

  key: async ({ person, g, run, list: names }, expected) => {
    const { ik, card } = who(person);
    const hids = (names as string[]).map((name) => who(name).card.hid).sort(compare);
    const built = await buildKey({ g: number(g), run: number(run), list: hids }, card, ik.privateKey);
    const parsed = (await acceptKey(bytes(expected.bytes), room, card))!;
    expect(parsed.list).toEqual(hids);
    expect(toHex(parsed.body)).toBe(toHex(built.body));
    return {
      list: hids.map(toHex),
      body: toHex(built.body),
      bodyHash: toHex(built.bodyHash),
      signature: toHex(parsed.signature),
      bytes: toHex(parsed.bytes),
    };
  },

  box: async ({ message, generation, sender, recipient, iv }, expected) => {
    const [from, to] = [who(sender), who(recipient)];
    const announced = (await messageOf(message, from))!;
    const secret = await generationOf(generation);
    const pair = await pairOf(from, to);
    const opened = await openBox(await pairOf(to, from), announced, to.card, bytes(expected.box));
    expect(opened).toEqual({ ...secret, origin: 'received' });
    return {
      sealKey: toHex(await boxKey(pair, announced.bodyHash, from.card.helloId, to.card.helloId)),
      box: toHex(await sealBox(pair, announced, to.card, secret, bytes(iv))),
    };
  },

  need: async ({ person, asks, vias }, expected) => {
    const need = buildNeed(
      room,
      who(person).member,
      list(asks).map((ask) => ({
        sender: who(ask.sender).member,
        haveList: number(ask.haveList),
        haveKey: number(ask.haveKey),
      })),
      list(vias).map((via) => ({ voucher: who(via.voucher).member, g: number(via.g) })),
    );
    expect(parseNeed(bytes(expected.bytes), room)).toEqual(need);
    return { bytes: toHex(need.bytes) };
  },

  beat: async ({ person, generation, chatSeq }, expected) => {
    const { g, beat: key } = await generationOf(generation);
    const beat = await buildBeat(room, who(person).member, g, number(chatSeq), key);
    const parsed = parseBeat(bytes(expected.bytes), room)!;
    expect(parsed).toEqual(beat);
    expect(await beatAuthentic(parsed, key)).toBe(true);
    return { bytes: toHex(beat.bytes) };
  },

  chat: async ({ person, generation, seq, kind, payload, nonce }, expected) => {
    const { ik, card } = who(person);
    const { g, chat } = await generationOf(generation);
    const message = { seq: number(seq), kind: number(kind), payload: bytes(payload) };
    const envelope = text(expected.envelope);
    expect(readEnvelope(envelope)).toEqual({ g });
    const [key, id] = [(await chatMessageKey(chat, envelope))!, (await chatMessageId(room, envelope))!];
    expect(await openChat(key, card, envelope)).toEqual({ ...message, g });
    // Своя сборка подписывает заново: сверяется всё, кроме 64 байт подписи.
    const own = await sealChat(chat, card, g, message, ik.privateKey, bytes(nonce));
    const [mine, theirs] = [await plainOf(own, key, card, g), await plainOf(envelope, key, card, g)];
    const at = 9 + message.payload.length;
    expect(toHex(mine.slice(0, at))).toBe(toHex(theirs.slice(0, at)));
    expect(toHex(mine.slice(at + 64))).toBe(toHex(theirs.slice(at + 64)));
    expect(own.slice(0, 26)).toBe(envelope.slice(0, 26));
    const signature = toHex(theirs.slice(at, at + 64));
    return { signature, plain: toHex(theirs), messageKey: toHex(key), envelope, id: toHex(id) };
  },

  preview: async ({ person, generation, counter, nonce, image }, expected) => {
    const { member } = who(person);
    const { g, preview: key } = await generationOf(generation);
    const sealed = bytes(expected.bytes);
    expect(readPreview(sealed)).toEqual({ g, counter });
    expect(toHex((await openPreview(key, room, member, sealed))!)).toBe(image);
    return {
      bytes: toHex(await sealPreview(key, room, member, g, number(counter), bytes(nonce), bytes(image))),
    };
  },

  'file-steps': async ({ first, sizes }) => {
    const steps = [contentSize(0)!];
    while (steps.length < number(first)) steps.push(contentSize(steps.at(-1)! + 1)!);
    const content = (sizes as number[]).map((size) => contentSize(size)!);
    expect(contentSize(Math.max(...(sizes as number[])) + 1)).toBeNull();
    return { steps, content, sealed: content.map(sealedSize) };
  },

  file: async ({ file: id, key, size }, expected) => {
    const content = new Uint8Array(contentSize(number(size))!);
    content.set(sequence(number(size)));
    const count = Math.ceil(content.length / FILE_CHUNK_BYTES);
    const chunks: Bytes[] = [];
    for (let index = 0; index < count; index++) {
      const plain = content.slice(index * FILE_CHUNK_BYTES, (index + 1) * FILE_CHUNK_BYTES);
      chunks.push(await sealFileChunk(bytes(key), { room, id: text(id) }, index, index === count - 1, plain));
    }
    const sealed = concat(...chunks);
    expect(toHex((await openedFile(sealed, { file: id, key, size }))!)).toBe(toHex(sequence(number(size))));
    return {
      ...{ content: content.length, sealed: sealed.length, sha256: toHex(await sha256(sealed)) },
      tags: chunks.map((chunk) => toHex(chunk.slice(-16))),
      bytes: expected.bytes === null ? null : toHex(sealed),
    };
  },

  'file-note': async ({ file: id, key, size, name }, expected) => {
    const note = { id: text(id), key: bytes(key), size: number(size), name: text(name) };
    expect(readFileNote(bytes(expected.bytes))).toEqual(note);
    return { bytes: toHex(buildFileNote(note)) };
  },

  ask: async ({ requester, responder, nonce, kind, wants }, expected) => {
    const head = {
      ...{ room, nonce: bytes(nonce) },
      ...{ requester: who(requester).member, responder: who(responder).member },
    };
    const ask =
      kind === 1
        ? buildAsk({ ...head, what: 1, wants: list(wants).map(idOf).sort(compare) })
        : buildAsk({
            ...{ ...head, what: 2 },
            wants: list(wants).map((want) => ({ author: who(want.author).member, g: number(want.g) })),
          });
    expect(parseAsk(bytes(expected.bytes), room)).toEqual(ask);
    return { bytes: toHex(ask.bytes) };
  },

  hist: async ({ requester, responder, nonce, kind, entries, iv }, expected) => {
    const [from, to] = [who(responder), who(requester)];
    const head = { room, requester: to.member, responder: from.member, nonce: bytes(nonce) };
    const [pair, back] = [await pairOf(from, to), await pairOf(to, from)];
    const parsed = (await parseHist(bytes(expected.bytes), room))!;
    const rest = [from.card, to.card] as const;
    const messages = () =>
      list(entries)
        .map(messageKeyOf)
        .sort((a, b) => compare(a.id, b.id));
    const hist =
      kind === 1
        ? await buildHist(pair, { ...head, what: 1 }, ...rest, messages(), bytes(iv))
        : await buildHist(pair, { ...head, what: 2 }, ...rest, list(entries).map(boardKeyOf), bytes(iv));
    expect(parsed).toEqual(hist);
    const opened =
      parsed.what === 1 ? await openHist(back, parsed, ...rest) : await openHist(back, parsed, ...rest);
    expect(opened).toEqual(kind === 1 ? messages() : list(entries).map(boardKeyOf));
    return {
      sealKey: toHex(await histBoxKey(pair, await sha256(hist.body), from.card.helloId, to.card.helloId)),
      bytes: toHex(hist.bytes),
    };
  },

  rank: async ({ nonce, people: names }) => {
    const ranks = await Promise.all(
      (names as string[]).map(async (name) => ({
        name,
        rank: await responderRank(bytes(nonce), who(name).member),
      })),
    );
    return {
      ranks: Object.fromEntries(ranks.map(({ name, rank }) => [name, toHex(rank)])),
      order: ranks.sort((a, b) => compare(a.rank, b.rank)).map(({ name }) => name),
    };
  },
};

/** Файл целиком; `null` — повреждён. */
async function openedFile(
  sealed: Bytes,
  { file: id, key, size }: Record<string, unknown>,
): Promise<Bytes | null> {
  const given: Bytes[] = [];
  const note = { id: text(id), key: bytes(key), size: number(size) };
  async function* pieces() {
    yield sealed;
  }
  return (await openFile(note, room, pieces(), (plain) => void given.push(plain))) ? concat(...given) : null;
}

/** Сообщение запроса или ответа: названное вектором чата — или свои байты. */
const idOf = ({ message, id }: Record<string, unknown>) => bytes(message ? out(text(message)).id : id);
const messageKeyOf = (given: Record<string, unknown>): MessageKey => {
  const { message, key } = given;
  const sealed = message ? file.vectors.find(({ name }) => name === message)! : null;
  return {
    id: idOf(given),
    helloId: who(sealed ? sealed.in.person : given.author).card.helloId,
    key: bytes(sealed ? sealed.out.messageKey : key),
  };
};
const boardKeyOf = ({ author, e, until, key }: Record<string, unknown>): BoardKey => ({
  ...{ author: who(author).member, helloId: who(author).card.helloId },
  ...{ e: number(e), until: number(until), key: bytes(key) },
});

it('ключом из ответа новичок открывает само сообщение и сверяет автора; соседнего ключа для этого мало', async () => {
  const dave = people.dave!;
  const alice = people.alice!;
  const parsed = (await parseHist(bytes(out('hist-chat').bytes), room))!;
  if (parsed.what !== 1) throw new Error('hist-chat must be about messages');
  const keys = (await openHist(await pairOf(dave, alice), parsed, alice.card, dave.card))!;
  const envelopes = file.vectors
    .filter(({ what }) => what === 'chat')
    .map((given) => text(given.out.envelope));
  expect(keys).toHaveLength(envelopes.length);
  for (const envelope of envelopes) {
    const id = (await chatMessageId(room, envelope))!;
    const opened = await Promise.all(keys.map(({ key }) => openChat(key, alice.card, envelope)));
    expect(opened.map((message) => message !== null)).toEqual(keys.map((it) => toHex(it.id) === toHex(id)));
  }
});

async function plainOf(envelope: string, key: Bytes, card: Card, g: number): Promise<Bytes> {
  const sealed = Uint8Array.from(Buffer.from(envelope.slice(3), 'base64url'));
  const aad = concat(Uint8Array.from(Buffer.from('csk1 chat aad\0')), room, card.member, sealed.slice(1, 5));
  expect(new DataView(sealed.buffer).getUint32(1)).toBe(g);
  return (await aesGcmOpen(key, sealed.slice(5, 17), sealed.slice(17), aad))!;
}

it('каждый вектор пересчитывается в те же байты', async () => {
  for (const { name, what, in: given, out: expected } of file.vectors)
    expect(await recompute[what]!(given, expected), name).toEqual(expected);
  expect(file.vectors.length).toBeGreaterThan(20);
});

/**
 * Судьба байтов: отвергнуты форматом (`parse`), отвергнуты ключом, подписью или правилом (`check`) либо приняты —
 * тогда разобранное. По `at` видно, что отказ случился там, где должен, а не раньше по другой причине.
 */
const judge: Record<string, (given: Case) => Promise<{ at: 'parse' | 'check' } | { accepted: unknown }>> = {
  card: async ({ bytes: raw, deliveredFor }) =>
    found(await acceptCard(bytes(raw), room, bytes(deliveredFor))),
  profile: async ({ bytes: raw, person, lastCounter }) =>
    found(await acceptProfile(bytes(raw), room, who(person).card, number(lastCounter))),
  advance: async ({ bytes: raw, sender, recipient, generation }) => {
    const key = await acceptKey(bytes(raw), room, who(sender).card);
    if (!key) return { at: 'parse' };
    return found(await advanceGeneration(key, who(recipient).card, await received(generation)));
  },
  fragment: async ({ k, kg }) => found(readLinkSecret(text(k), kg as string | null), 'parse'),
  key: async ({ bytes: raw, person }) => {
    const message = await parseKey(bytes(raw), room);
    if (!message) return { at: 'parse' };
    return found(await verifyKey(message, who(person).card));
  },
  box: async ({ bytes: raw, message, sender, recipient }) => {
    const [from, me] = [who(sender), who(recipient)];
    const key = await messageOf(message, from);
    // Тело, подписанное не этим отправителем, до пакета не доходит вовсе.
    return found(key && (await openBox(await pairOf(me, from), key, me.card, bytes(raw))));
  },
  need: async ({ bytes: raw }) => found(parseNeed(bytes(raw), room), 'parse'),
  beat: async ({ bytes: raw, key }) => {
    const beat = parseBeat(bytes(raw), room);
    if (!beat) return { at: 'parse' };
    return (await beatAuthentic(beat, bytes(key))) ? { accepted: beat } : { at: 'check' };
  },
  chat: async ({ bytes: raw, key, person }) => {
    const envelope = Buffer.from(text(raw), 'hex').toString('latin1');
    const own = await chatMessageKey(bytes(key), envelope);
    if (!readEnvelope(envelope)) {
      expect(own).toBeNull();
      expect(await openChat(bytes(key), who(person).card, envelope)).toBeNull();
      return { at: 'parse' };
    }
    return found(await openChat(own!, who(person).card, envelope));
  },
  preview: async ({ bytes: raw, key, person }) => {
    const image = await openPreview(bytes(key), room, who(person).member, bytes(raw));
    if (!readPreview(bytes(raw))) {
      expect(image).toBeNull();
      return { at: 'parse' };
    }
    return found(image);
  },
  file: async ({ bytes: raw, ...given }) => found(await openedFile(bytes(raw), given)),
  'file-note': async ({ bytes: raw }) => found(readFileNote(bytes(raw)), 'parse'),
  ask: async ({ bytes: raw }) => found(parseAsk(bytes(raw), room), 'parse'),
  hist: async ({ bytes: raw, responder, requester }) => {
    const hist = await parseHist(bytes(raw), room);
    if (!hist) return { at: 'parse' };
    const [from, me] = [who(responder), who(requester)];
    const pair = await pairOf(me, from);
    const cards = [from.card, me.card] as const;
    return found(
      hist.what === 1 ? await openHist(pair, hist, ...cards) : await openHist(pair, hist, ...cards),
    );
  },
};
const found = (value: unknown, at: 'parse' | 'check' = 'check') =>
  value === null ? { at } : { accepted: value };

it('каждый случай отказа отвергнут, и там, где обещано', async () => {
  for (const given of file.rejects) {
    const verdict = await judge[given.what]!(given);
    // У карточки, записи и пакета проверка одна: формат там не отделён от подписи и ключа.
    const at = given.at ?? (given.what === 'fragment' ? 'parse' : 'check');
    expect(verdict, given.name).toEqual({ at });
  }
});

it('один отказ — одно нарушенное правило: с починенным правилом каждый случай принят', async () => {
  const { repaired } = await buildVectors(inputs, signaturesOf(file));
  expect(repaired.map(({ name }) => name)).toEqual(file.rejects.map(({ name }) => name));
  for (const given of repaired)
    expect(await judge[given.what]!(given), given.name).toHaveProperty('accepted');
  // Правило, без которого не обойтись второму, названо в самом случае; прочие `note` — о том, кто отвергает.
  const doubled = file.rejects.filter(({ note }) => typeof note === 'string' && note.includes(' too: '));
  expect(doubled.map(({ name }) => name)).toEqual(['key-g-0', 'hist-board-e-0', 'hist-board-e-ffffffff']);
});

it('каждый случай согласия принят', async () => {
  for (const given of file.accepts) {
    const verdict = await judge[given.what]!(given);
    expect(verdict, given.name).toHaveProperty('accepted');
    const { accepted } = verdict as { accepted: unknown };
    if (given.entries !== undefined) expect(accepted, given.name).toHaveLength(number(given.entries));
    if (given.length !== undefined)
      expect(given.what === 'chat' ? (accepted as { payload: Bytes }).payload : accepted).toHaveLength(
        number(given.length),
      );
    if (given.what !== 'card') continue;
    const card = accepted as Card;
    if (given.helloId !== undefined) expect(toHex(card.helloId), given.name).toBe(given.helloId);
    if (given.utf8Name !== undefined)
      expect(toHex(new TextEncoder().encode(card.name)), given.name).toBe(given.utf8Name);
    if (given.proven !== undefined) {
      const gen = number(given.gen ?? file.inputs.link.gen);
      const proven = await cardProves(card, await linkProofKey(hex(file.inputs.link.k), room, gen), gen);
      expect(proven, given.name).toBe(given.proven);
    }
  }
});
