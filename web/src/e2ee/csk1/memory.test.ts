// @vitest-environment node
import { beforeAll, describe, expect, it } from 'vitest';
import type { Bytes } from './bytes';
import { generationFromBox } from './derive';
import * as csk1 from './index';
import type { Card, ChatMessage, MessageKey, OwnGeneration, PairKey, SignedKey } from './index';
import { person, type Person, ROOM, sequence, toHex } from './test-kit';

/*
  Память вызывающего. Он вправе стереть или переписать свои массивы, как только вызвал функцию: оболочка затирает
  поколение, пока вывод следующего ещё идёт. Поэтому всё, что нужно после первого ожидания, функция копирует до него, —
  иначе ответ вышел бы верным на вид, но посчитанным от чужих байтов.
*/

let alice: Person;
let bob: Person;
let ab: PairKey;
const LINK_KEY = sequence(32, 0x21);
const IV = sequence(12, 0xe0);
const NONCE = sequence(16, 0xd0);
const AVATAR = sequence(32, 0x60);
const FILE_ID = '0f1e2d3c-4b5a-4697-8877-665544332211';

let fresh: OwnGeneration;
let next: OwnGeneration;
let chain: Bytes;
/** Один на всё: подпись у каждого конверта своя, а с ней — и его имя. */
let sealed: string;

beforeAll(async () => {
  alice = await person(sequence(16, 0x20), { proofKey: LINK_KEY, gen: 3, avatar: AVATAR });
  bob = await person(sequence(16, 0x30));
  ab = await csk1.pairKey(alice.ek.privateKey, bob.ek.publicKey);
  fresh = await csk1.freshGeneration(ROOM, alice.card.helloId, 5, sequence(32, 0x80));
  next = await csk1.continuedGeneration(fresh);
  chain = Uint8Array.from([...next.gs, ...next.cc, ...next.bk]);
  sealed = await csk1.sealChat(next.chat, alice.card, 6, message(), alice.ik.privateKey, IV);
});

/** Те же значения в новой памяти; ключи WebCrypto остаются собой. */
function copied<T>(value: T): T {
  if (value instanceof Uint8Array) return Uint8Array.from(value) as T;
  if (Array.isArray(value)) return value.map(copied) as T;
  if (value === null || typeof value !== 'object' || value instanceof CryptoKey) return value;
  return Object.fromEntries(Object.entries(value).map(([name, field]) => [name, copied(field)])) as T;
}

/** Каждый байт каждого массива, до которого вызывающий может дотянуться, — другой. */
function overwrite(value: unknown): void {
  if (value instanceof Uint8Array) value.forEach((byte, i) => (value[i] = byte ^ 0xff));
  else if (value !== null && typeof value === 'object' && !(value instanceof CryptoKey))
    Object.values(value).forEach(overwrite);
}

/** Ответ для сравнения. Подпись каждый раз новая: сборка сверила её сама, здесь важны остальные байты. */
function shown(value: unknown): unknown {
  if (value instanceof Uint8Array) return toHex(value);
  if (Array.isArray(value)) return value.map(shown);
  if (value === null || typeof value !== 'object' || value instanceof CryptoKey) return value;
  return Object.fromEntries(Object.entries(value).map(([name, field]) => [name, shown(field)]));
}
const unsigned = ({ signature: _signature, bytes, ...rest }: { signature?: Bytes; bytes: Bytes }) =>
  shown({ ...rest, bytes: bytes.slice(0, -64) });

const signedKey = async (run = 5): Promise<SignedKey> =>
  csk1.buildKey({ g: 6, run, list: [bob.card.hid] }, alice.card, alice.ik.privateKey);
const boxed = async (key: SignedKey) => csk1.sealBox(ab, key, bob.card, next, IV);
const message = (): ChatMessage => ({ seq: 1, kind: 1, payload: sequence(40) });
const histHead = () => ({
  room: ROOM,
  responder: alice.member,
  requester: bob.member,
  nonce: NONCE,
  what: 1 as const,
});
const entries = (): MessageKey[] => [{ id: NONCE, helloId: alice.card.helloId, key: fresh.chat }];
const hist = () => csk1.buildHist(ab, histHead(), alice.card, bob.card, entries(), IV);

interface Case {
  /** Аргументы вызова; память их каждый раз новая. */
  args: () => unknown[] | Promise<unknown[]>;
  see?: (answer: never) => unknown;
}

const cases: Record<string, Case> = {
  linkProofKey: { args: () => [sequence(16), ROOM, 3] },
  responderRank: { args: () => [NONCE, alice.member] },
  freshGeneration: { args: () => [ROOM, alice.card.helloId, 5, fresh.gs] },
  continuedGeneration: { args: () => [fresh] },
  laterChatLink: { args: () => [{ ...fresh, e: 5 }, 6] },
  chatLinkKey: { args: () => [{ ...fresh, e: 5 }] },

  buildCard: { args: () => [alice.card, LINK_KEY, alice.ik.privateKey], see: unsigned },
  acceptCard: { args: () => [alice.card.bytes, ROOM, alice.member] },
  cardProves: { args: () => [alice.card, LINK_KEY, 3] },
  unverifiedCardIds: { args: () => [alice.card.bytes] },
  buildProfile: { args: () => [ROOM, alice.member, 1, AVATAR, alice.ik.privateKey], see: unsigned },
  acceptProfile: {
    args: async () => {
      const { bytes } = await csk1.buildProfile(ROOM, alice.member, 1, AVATAR, alice.ik.privateKey);
      return [bytes, ROOM, alice.card, 0];
    },
    see: unsigned,
  },

  buildKey: {
    args: () => [{ g: 6, run: 5, list: [bob.card.hid] }, alice.card, alice.ik.privateKey],
    see: unsigned,
  },
  parseKey: { args: async () => [(await signedKey()).bytes, ROOM], see: unsigned },
  verifyKey: {
    args: async () => [await csk1.parseKey((await signedKey()).bytes, ROOM), alice.card],
    see: unsigned,
  },
  acceptKey: { args: async () => [(await signedKey()).bytes, ROOM, alice.card], see: unsigned },
  sealBox: { args: async () => [ab, await signedKey(), bob.card, next, IV], see: (box: Bytes) => box.length },
  openBox: {
    args: async () => {
      const key = await signedKey();
      return [ab, key, bob.card, await boxed(key)];
    },
  },
  advanceGeneration: {
    args: async () => [await signedKey(), bob.card, { ...fresh, origin: 'received' }],
  },

  buildBeat: { args: () => [ROOM, alice.member, 6, 9, next.beat] },
  beatAuthentic: {
    args: async () => [await csk1.buildBeat(ROOM, alice.member, 6, 9, next.beat), next.beat],
  },
  sealChat: {
    args: () => [next.chat, alice.card, 6, message(), alice.ik.privateKey, IV],
    // Подпись внутри конверта своя у каждого вызова: сравнивается то, что прочтёт получатель.
    see: async (envelope: string) =>
      shown(await csk1.openChat((await csk1.chatMessageKey(next.chat, envelope))!, alice.card, envelope)),
  },
  chatMessageId: { args: () => [ROOM, sealed] },
  chatMessageKey: { args: () => [next.chat, sealed] },
  openChat: {
    args: async () => [await csk1.chatMessageKey(next.chat, sealed), alice.card, sealed],
  },
  sealFileChunk: { args: () => [next.gs, { room: ROOM, id: FILE_ID }, 0, true, sequence(40)] },
  sealPreview: { args: () => [next.preview, ROOM, alice.member, 6, 1, IV, sequence(100)] },
  openPreview: {
    args: async () => [
      next.preview,
      ROOM,
      alice.member,
      await csk1.sealPreview(next.preview, ROOM, alice.member, 6, 1, IV, sequence(100)),
    ],
  },
  buildHist: { args: () => [ab, histHead(), alice.card, bob.card, entries(), IV] },
  parseHist: { args: async () => [(await hist()).bytes, ROOM] },
  openHist: { args: async () => [ab, await hist(), alice.card, bob.card] },
};

/** Проверенное тело — это сам объект, а не его копия: его массивы новые у каждого вызова и так. */
const isSigned = (value: unknown) => typeof value === 'object' && value !== null && 'signer' in value;
const fresher = async ({ args }: Case) =>
  (await args()).map((value) => (isSigned(value) ? value : copied(value)));

describe('память вызывающего после вызова не читается', () => {
  const call = (name: string, args: unknown[]) =>
    (csk1 as unknown as Record<string, (...args: unknown[]) => Promise<unknown>>)[name]!(...args);

  it('сверены все асинхронные функции наружу; у остальных байтов на входе нет', () => {
    const asynchronous = Object.entries(csk1)
      .filter(([, value]) => typeof value === 'function' && value.constructor.name === 'AsyncFunction')
      .map(([name]) => name);
    const withoutBytes = ['generateEcdhPair', 'generateSignPair', 'pairKey'];
    // Байты файла приходят, пока он открывается: о его ключе и встрече — проверка ниже.
    expect(Object.keys(cases).concat(withoutBytes, 'openFile')).toEqual(expect.arrayContaining(asynchronous));
    expect(asynchronous.length).toBeGreaterThan(20);
  });

  it.each(Object.entries(cases))('%s', async (name, given) => {
    const see = (given.see ?? shown) as (answer: unknown) => unknown;
    const untouched = await call(name, await fresher(given));
    expect(untouched).toBeTruthy();
    const args = await fresher(given);
    const pending = call(name, args);
    overwrite(args);
    expect(await see(await pending)).toEqual(await see(untouched));
  });

  it('openFile: ключ и встречу можно стереть, пока файл ещё идёт', async () => {
    const sealed = await csk1.sealFileChunk(next.gs, { room: ROOM, id: FILE_ID }, 0, true, sequence(40));
    const [note, room] = [{ id: FILE_ID, key: next.gs.slice(), size: 40 }, ROOM.slice()];
    const given: Bytes[] = [];
    async function* pieces() {
      yield sealed.slice(0, 20);
      yield sealed.slice(20);
    }
    const pending = csk1.openFile(note, room, pieces(), (plain) => void given.push(plain));
    overwrite([note, room]);
    expect([await pending, given.map(toHex)]).toEqual([true, [toHex(sequence(40))]]);
  });

  it('пакет, запечатанный из стёртого на ходу поколения, открывается в то же поколение', async () => {
    const key = await signedKey();
    const given: [Card, OwnGeneration, Bytes] = [copied(bob.card), copied(next), IV.slice()];
    const pending = csk1.sealBox(ab, key, ...given);
    overwrite(given);
    expect(shown(await csk1.openBox(ab, key, bob.card, await pending))).toEqual(
      shown({ ...next, origin: 'received' }),
    );
  });

  // Не наружу: открытый текст пакета затирает `openBox`, и только дождавшись ответа.
  it('generationFromBox копирует встречу и отправителя', async () => {
    const [room, helloId] = [ROOM.slice(), alice.card.helloId.slice()];
    const pending = generationFromBox(room, helloId, 6, 5, chain);
    overwrite([room, helloId]);
    expect(shown(await pending)).toEqual(shown({ ...next, origin: 'received' }));
  });
});
