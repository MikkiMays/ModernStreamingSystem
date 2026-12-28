// @vitest-environment node
import { createCipheriv, createHash, hkdfSync } from 'node:crypto';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { type Bytes, concat, fromBase64Url, label, toBase64Url, u32, u8 } from './bytes';
import { acceptCard, buildCard } from './card';
import {
  chatMessageId,
  chatMessageKey,
  type ChatMessage,
  ENVELOPE_MAX_BYTES,
  PAYLOAD_MAX_BYTES,
  openChat,
  readEnvelope,
  sealChat,
} from './chat';
import { aesGcmOpen, aesGcmSeal, sign } from './prim';
import { flip, hex, patch, person, type Person, property, ROOM, sequence, toHex, unwiped } from './test-kit';

const KEY = sequence(32, 0x80);
const NONCE = sequence(12, 0xe0);
const G = 6;

let alice: Person;
let bob: Person;

beforeAll(async () => {
  [alice, bob] = [await person(sequence(16, 0x20)), await person(sequence(16, 0x30))];
});

const text = (length: number): ChatMessage => ({ seq: 3, kind: 1, payload: sequence(length, 0x61) });
const seal = (message = text(5), g = G) => sealChat(KEY, alice.card, g, message, alice.ik.privateKey, NONCE);
/** Ключ сообщения §10.1, выведенный второй раз — средствами Node. */
const messageKey = (chatKey = KEY, nonce = NONCE) =>
  new Uint8Array(hkdfSync('sha256', chatKey, nonce, label('csk1 chat message'), 32));
/** Открыть, имея ключ чата автора: ключ сообщения выводит сам модуль, а чего не вывести, то ключом `KEY`. */
const open = async (envelope: string, key = KEY, author = alice.card) =>
  openChat((await chatMessageKey(key, envelope)) ?? KEY, author, envelope);

const binary = (envelope: string) => fromBase64Url(envelope.slice(3))!;
const written = (bytes: Bytes) => `e1:${toBase64Url(bytes)}`;
const plainOf = async (envelope: string, g = G) => {
  const bytes = binary(envelope);
  return (await aesGcmOpen(messageKey(), bytes.slice(5, 17), bytes.slice(17), aad(g)))!;
};

/*
  Конверт §10.1, записанный второй раз: собрать можно любой, в том числе такой, какого клиент не соберёт.
*/
const aad = (g: number, member = alice.member, room = ROOM) =>
  concat(label('csk1 chat aad'), room, member, u32(g));

interface Layout {
  version: number;
  g: number;
  seq: number;
  kind: number;
  payload: Bytes;
  length: number;
  padding: Bytes;
  signer: Person;
  signedText: string;
  signedMember: Bytes;
  signedG: number;
}

async function layout(changes: Partial<Layout> = {}): Promise<string> {
  const payload = changes.payload ?? sequence(5, 0x61);
  const field: Layout = {
    version: 0x01,
    g: G,
    seq: 3,
    kind: 1,
    payload,
    length: payload.length,
    padding: new Uint8Array((32 - ((73 + payload.length) % 32)) % 32),
    signer: alice,
    signedText: 'csk1 chat sig',
    signedMember: alice.member,
    signedG: changes.g ?? G,
    ...changes,
  };
  const hash = Uint8Array.from(createHash('sha256').update(payload).digest());
  const signature = await sign(
    field.signer.ik.privateKey,
    concat(
      label(field.signedText),
      ROOM,
      field.signedMember,
      u32(field.signedG),
      u32(field.seq),
      u8(field.kind),
      hash,
    ),
  );
  const plain = concat(u32(field.seq), u8(field.kind), u32(field.length), payload, signature, field.padding);
  const sealed = await aesGcmSeal(messageKey(), NONCE, plain, aad(field.g));
  return written(concat(u8(field.version), u32(field.g), NONCE, sealed));
}

// Упавшая проверка не оставляет перехват WebCrypto следующим.
afterEach(() => vi.restoreAllMocks());

describe('конверт чата (§10.1)', () => {
  it('начинается с `e1:`; дальше 0x01, поколение, nonce, шифртекст', async () => {
    const envelope = await seal();
    expect(envelope.startsWith('e1:')).toBe(true);
    const bytes = binary(envelope);
    expect(toHex(bytes.slice(0, 17))).toBe(`0100000006${toHex(NONCE)}`);
  });

  it('открытый текст: seq, kind, длина, тело, подпись, нули до кратного 32', async () => {
    const plain = await plainOf(await seal());
    expect(plain).toHaveLength(96);
    expect(toHex(plain.slice(0, 14))).toBe('0000000301000000056162636465');
    expect(toHex(plain.slice(78))).toBe('00'.repeat(18));
  });

  it('шифртекст сходится с независимым расчётом', async () => {
    const envelope = await seal();
    const plain = await plainOf(envelope);
    const cipher = createCipheriv('aes-256-gcm', messageKey(), NONCE);
    cipher.setAAD(aad(G));
    const sealed = Buffer.concat([cipher.update(plain), cipher.final(), cipher.getAuthTag()]);
    expect(toHex(binary(envelope).slice(17))).toBe(sealed.toString('hex'));
  });

  it('открывается: те же seq, kind и тело, и поколение конверта', async () => {
    expect(await open(await seal())).toEqual({ ...text(5), g: G });
    expect(await open(await layout())).toEqual({ ...text(5), g: G });
  });

  it('без ключа видно только поколение', async () => {
    expect(readEnvelope(await seal())).toEqual({ g: G });
  });

  it('длина выдаёт тело лишь с точностью до 32 байт', async () => {
    const size = async (length: number) => (await seal(text(length))).length;
    expect(await size(1)).toBe(await size(23));
    expect(await size(24)).toBe(await size(55));
    expect(await size(24)).toBeGreaterThan(await size(23));
  });

  it('до кратного 32 не хватает 0 байт — дополнения нет', async () => {
    const envelope = await seal(text(23));
    expect(await plainOf(envelope)).toHaveLength(96);
    expect((await open(envelope))!.payload).toHaveLength(23);
  });

  it('пустое тело — верное сообщение: открытый текст в 96 байт', async () => {
    const envelope = await seal(text(0));
    expect(await plainOf(envelope)).toHaveLength(96);
    expect((await open(envelope))!.payload).toHaveLength(0);
  });

  it('kind не толкуется: любой байт', async () => {
    for (const kind of [0, 255]) expect((await open(await seal({ ...text(5), kind })))!.kind).toBe(kind);
  });
});

it('затёртым ключом не запечатать — RangeError, и ничего не подписано и не зашифровано', async () => {
  const spies = (['sign', 'encrypt', 'importKey'] as const).map((name) => vi.spyOn(crypto.subtle, name));
  await expect(
    sealChat(new Uint8Array(32), alice.card, G, text(5), alice.ik.privateKey, NONCE),
  ).rejects.toThrow(new RangeError('csk1: key is wiped'));
  for (const spy of spies) expect(spy).not.toHaveBeenCalled();
});

it('своей копии ключа после запечатывания в памяти нет, ключ вызывающего цел', async () => {
  const key = KEY.slice();
  const { result, left } = await unwiped(
    () => sealChat(key, alice.card, G, text(5), alice.ik.privateKey, NONCE),
    () => [key],
  );
  // Осталось одно — открытый текст, отданный шифру: это содержимое, а не ключ. Ключа сообщения в памяти тоже нет.
  expect(left).toEqual(['encrypt']);
  expect(toHex(key)).toBe(toHex(KEY));
  expect(await open(result)).not.toBeNull();
});

describe('ключ сообщения (§10.1)', () => {
  it('выведен из ключа чата и `nonce` конверта: у каждого сообщения свой', async () => {
    const envelope = await seal();
    expect(toHex((await chatMessageKey(KEY, envelope))!)).toBe(toHex(messageKey()));
    const other = sequence(12, 0x10);
    const next = await sealChat(KEY, alice.card, G, text(5), alice.ik.privateKey, other);
    expect(toHex((await chatMessageKey(KEY, next))!)).toBe(toHex(messageKey(KEY, other)));
    expect(toHex(messageKey(KEY, other))).not.toBe(toHex(messageKey()));
  });

  it('открывает своё сообщение без ключа чата, соседнего под тем же ключом чата — нет', async () => {
    const [one, two] = [
      await seal(),
      await sealChat(KEY, alice.card, G, text(6), alice.ik.privateKey, sequence(12, 0x10)),
    ];
    const key = (await chatMessageKey(KEY, one))!;
    expect(await openChat(key, alice.card, one)).toEqual({ ...text(5), g: G });
    expect(await openChat(key, alice.card, two)).toBeNull();
    // Сам ключ чата сообщения не открывает: им ничего не зашифровано.
    expect(await openChat(KEY, alice.card, one)).toBeNull();
  });

  it('не конверт — ключа нет; затёртый ключ чата — RangeError', async () => {
    expect(await chatMessageKey(KEY, 'e1:nonsense')).toBeNull();
    await expect(chatMessageKey(new Uint8Array(32), await seal())).rejects.toThrow(
      new RangeError('csk1: key is wiped'),
    );
    await expect(chatMessageKey(sequence(16), await seal())).rejects.toThrow(RangeError);
  });
});

describe('имя сообщения `id_msg` (§10.1)', () => {
  it('первые 16 байт SHA-256 метки, встречи и двоичного вида конверта', async () => {
    const envelope = await seal();
    const whole = createHash('sha256').update(label('csk1 chat id')).update(ROOM).update(binary(envelope));
    expect(toHex((await chatMessageId(ROOM, envelope))!)).toBe(whole.digest('hex').slice(0, 32));
  });

  it('у другого конверта и в другой встрече — другое', async () => {
    const envelope = await seal();
    const twin = await sealChat(KEY, alice.card, G, text(5), alice.ik.privateKey, sequence(12, 0x10));
    const ids = await Promise.all([
      chatMessageId(ROOM, envelope),
      chatMessageId(ROOM, twin),
      chatMessageId(flip(ROOM), envelope),
    ]);
    expect(new Set(ids.map((id) => toHex(id!))).size).toBe(3);
  });

  it('не конверт — имени нет; встреча не той длины — RangeError', async () => {
    expect(await chatMessageId(ROOM, 'e1:nonsense')).toBeNull();
    expect(await chatMessageId(ROOM, 5 as unknown as string)).toBeNull();
    await expect(chatMessageId(sequence(15), await seal())).rejects.toThrow(RangeError);
  });
});

describe('подмена в конверте — null', () => {
  it('поколение, nonce, шифртекст, версия', async () => {
    const envelope = await seal();
    const bytes = binary(envelope);
    expect(await open(written(patch(bytes, 1, u32(7))))).toBeNull();
    expect(await open(written(flip(bytes, 5 * 8)))).toBeNull();
    for (let byte = 17; byte < bytes.length; byte++)
      expect(await open(written(flip(bytes, byte * 8)))).toBeNull();
    expect(await open(written(patch(bytes, 0, [0x02])))).toBeNull();
    expect(await open(await layout({ version: 0x00 }))).toBeNull();
  });

  it('другой автор, другая встреча, другой ключ', async () => {
    const envelope = await seal();
    expect(await open(envelope, KEY, bob.card)).toBeNull();
    const elsewhere = await buildCard({ ...alice.card, room: flip(ROOM) }, null, alice.ik.privateKey);
    expect(await open(envelope, KEY, elsewhere)).toBeNull();
    expect(await open(envelope, flip(KEY))).toBeNull();
  });

  it('верный ключ чата, а подпись другого участника', async () => {
    expect(await open(await layout({ signer: bob }))).toBeNull();
  });

  it('подпись других данных: чужая метка, строка, поколение', async () => {
    expect(await open(await layout({ signedText: 'csk1 chat aad' }))).toBeNull();
    expect(await open(await layout({ signedMember: bob.member }))).toBeNull();
    expect(await open(await layout({ signedG: G + 1 }))).toBeNull();
  });

  it('подпись, перенесённая под другой seq, kind или тело', async () => {
    const plain = await plainOf(await seal());
    const resealed = async (changed: Bytes) =>
      written(concat(u8(1), u32(G), NONCE, await aesGcmSeal(messageKey(), NONCE, changed, aad(G))));
    expect(await open(await resealed(plain))).not.toBeNull();
    expect(await open(await resealed(patch(plain, 0, u32(4))))).toBeNull();
    expect(await open(await resealed(patch(plain, 4, [2])))).toBeNull();
    expect(await open(await resealed(flip(plain, 9 * 8)))).toBeNull();
  });
});

describe('строгость разбора', () => {
  it('ненулевой байт в дополнении — null, где бы он ни стоял', async () => {
    const zeros = new Uint8Array(18);
    expect(await open(await layout({ padding: zeros }))).not.toBeNull();
    for (const at of [0, 9, 17])
      expect(await open(await layout({ padding: patch(zeros, at, [1]) }))).toBeNull();
  });

  it('дополнение в 32 байта и больше — null', async () => {
    expect(await open(await layout({ payload: sequence(23), padding: new Uint8Array(0) }))).not.toBeNull();
    expect(await open(await layout({ payload: sequence(23), padding: new Uint8Array(32) }))).toBeNull();
    expect(await open(await layout({ padding: new Uint8Array(18 + 32) }))).toBeNull();
  });

  it('дополнение не до кратного 32 — null и без ключа', async () => {
    for (const length of [0, 17, 19]) {
      const envelope = await layout({ padding: new Uint8Array(length) });
      expect(await open(envelope)).toBeNull();
      expect(readEnvelope(envelope)).toBeNull();
    }
  });

  it('seq = 0 — null, а у сборки RangeError', async () => {
    expect(await open(await layout({ seq: 0 }))).toBeNull();
    await expect(seal({ ...text(5), seq: 0 })).rejects.toThrow(RangeError);
  });

  it('поколение 0 — null, а у сборки RangeError', async () => {
    const envelope = await layout({ g: 0 });
    expect(await open(envelope)).toBeNull();
    expect(readEnvelope(envelope)).toBeNull();
    await expect(seal(text(5), 0)).rejects.toThrow(RangeError);
  });

  it('поколение — от 1 до 0xFFFFFFFE: наибольшее открывается, 0xFFFFFFFF — null, а у сборки RangeError', async () => {
    expect((await open(await seal(text(5), 0xfffffffe)))!.g).toBe(0xfffffffe);
    const envelope = await layout({ g: 0xffffffff });
    expect(await open(envelope)).toBeNull();
    expect(readEnvelope(envelope)).toBeNull();
    await expect(seal(text(5), 0xffffffff)).rejects.toThrow(RangeError);
  });

  it('из JSON пришла не строка — null, а не исключение', async () => {
    for (const wrong of [5, null, undefined, {}, [], ['e1:'], true] as unknown as string[]) {
      expect(readEnvelope(wrong)).toBeNull();
      expect(await open(wrong)).toBeNull();
    }
  });

  it('вид шифртекста сверяется до расшифровки: не то поколение, версия или длина до ключа не доходят', async () => {
    const decrypt = vi.spyOn(crypto.subtle, 'decrypt');
    const bytes = binary(await seal());
    for (const wrong of [
      patch(bytes, 0, [0x02]),
      patch(bytes, 1, u32(0)),
      patch(bytes, 1, u32(0xffffffff)),
      bytes.slice(0, 97),
      bytes.slice(0, -1),
      concat(bytes, hex('00')),
    ])
      expect(await open(written(wrong))).toBeNull();
    expect(decrypt).not.toHaveBeenCalled();
    expect(await open(written(bytes))).not.toBeNull();
    expect(decrypt).toHaveBeenCalledOnce();
    decrypt.mockRestore();
  });

  it('длина тела не та — null', async () => {
    for (const length of [0, 4, 6, 24, 0xffffffff]) expect(await open(await layout({ length }))).toBeNull();
  });

  it('не конверт — null', async () => {
    const envelope = await seal();
    const bytes = binary(envelope);
    for (const wrong of [
      '',
      'e1:',
      'e1',
      envelope.slice(3),
      `E1:${envelope.slice(3)}`,
      `e2:${envelope.slice(3)}`,
      ` ${envelope}`,
      `${envelope}=`,
      `${envelope}\n`,
      `${envelope}A`,
      written(bytes.slice(0, -1)),
      written(concat(bytes, hex('00'))),
      written(bytes.slice(0, 97)),
      written(patch(bytes, 0, [0x02])),
    ]) {
      expect(readEnvelope(wrong), wrong.slice(0, 8)).toBeNull();
      expect(await open(wrong), wrong.slice(0, 8)).toBeNull();
    }
  });

  it('второй вид тех же байтов (ненулевые хвостовые биты base64url) — null', async () => {
    // 129 байт — длина 3k, хвостовых битов нет; у 161 байта (3k + 2) они есть.
    const envelope = await seal(text(24));
    expect(binary(envelope)).toHaveLength(161);
    const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
    const last = alphabet.indexOf(envelope.at(-1)!);
    const twin = envelope.slice(0, -1) + alphabet[last | 1];
    expect(twin).not.toBe(envelope);
    expect(await open(envelope)).not.toBeNull();
    expect(await open(twin)).toBeNull();
    expect(readEnvelope(twin)).toBeNull();
  });
});

describe('предел размера', () => {
  // Двоичный вид — 33 байта и кратное 32: наибольший целый — 24 545 байт, следующий — 24 577, на байт больше предела.
  const LARGEST = 24_439;

  it('наибольший конверт принят; строка — не длиннее 32 771 знака', async () => {
    expect(ENVELOPE_MAX_BYTES).toBe(24_576);
    expect(PAYLOAD_MAX_BYTES).toBe(LARGEST);
    const envelope = await seal(text(LARGEST));
    expect(binary(envelope)).toHaveLength(24_545);
    expect(envelope.length).toBeLessThanOrEqual(32_771);
    expect((await open(envelope))!.payload).toHaveLength(LARGEST);
  });

  it('на байт тела больше — RangeError у сборки и null у разбора', async () => {
    await expect(seal(text(LARGEST + 1))).rejects.toThrow(RangeError);
    const envelope = await layout({ payload: sequence(LARGEST + 1, 0x61) });
    expect(binary(envelope)).toHaveLength(24_577);
    expect(await open(envelope)).toBeNull();
    expect(readEnvelope(envelope)).toBeNull();
  });
});

it('неверный вход сборки — RangeError', async () => {
  const key = alice.ik.privateKey;
  await expect(sealChat(sequence(16), alice.card, G, text(1), key, NONCE)).rejects.toThrow(RangeError);
  await expect(sealChat(KEY, alice.card, G, text(1), key, sequence(16))).rejects.toThrow(RangeError);
  await expect(seal({ ...text(1), seq: 2 ** 32 })).rejects.toThrow(RangeError);
  await expect(seal({ ...text(1), kind: 256 })).rejects.toThrow(RangeError);
  await expect(seal(text(1), 2 ** 32)).rejects.toThrow(RangeError);
});

it('другая верная подпись карточки автора: сообщение открывается', async () => {
  const { signed } = alice.card;
  const again = (await acceptCard(
    concat(signed, await sign(alice.ik.privateKey, signed)),
    ROOM,
    alice.member,
  ))!;
  expect(await open(await seal(), KEY, again)).not.toBeNull();
});

it('открывается то, что запечатано; испорченный бит — отказ', () =>
  property(40, async (random) => {
    const message = {
      seq: random.int(1, 0xffffffff),
      kind: random.int(0, 255),
      payload: random.bytes(random.int(0, 200)),
    };
    const g = random.int(1, 0xfffffffe);
    const envelope = await sealChat(KEY, alice.card, g, message, alice.ik.privateKey, random.bytes(12));
    expect(readEnvelope(envelope)).toEqual({ g });
    expect(await open(envelope)).toEqual({ ...message, g });
    const bytes = binary(envelope);
    expect(await open(written(flip(bytes, random.int(0, bytes.length * 8 - 1))))).toBeNull();
  }));
