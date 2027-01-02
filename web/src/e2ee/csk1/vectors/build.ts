import { buildBeat } from '../beat';
import { type Bytes, compare, concat, label, toBase64Url, u32, u8, uuidToBytes } from '../bytes';
import { acceptCard, buildCard, buildProfile, type Card } from '../card';
import { chatMessageId, chatMessageKey } from '../chat';
import {
  boxKey,
  continuedGeneration,
  freshGeneration,
  type Generation,
  generationContext,
  histBoxKey,
  linkProofKey,
  type OwnGeneration,
  pairKey,
  prefix,
  responderRank,
} from '../derive';
import { type BoardKey, buildAsk, buildHist, type MessageKey } from '../history';
import { acceptKey, buildKey, sealBox, type SignedKey } from '../key';
import { buildNeed } from '../need';
import { sealPreview } from '../preview';
import {
  aesGcmSeal,
  type EcdhPair,
  hkdf,
  hmac,
  importTestEcdhPair,
  importTestSignPair,
  sha256,
  sign,
  type SignPair,
  verify,
} from '../prim';
import { flip, hex, patch, sequence, toHex } from '../test-kit';
import type inputsJson from './inputs.json';

/**
 * Сборка эталонных векторов CSK1 (`csk1-wire.md`, §14) из `inputs.json`. Зовёт её только `vectors.test.ts`.
 *
 * Случайности здесь нет: все ключи, секреты, `iv` и `nonce` — во входах. Подписи ECDSA случайны по построению, поэтому
 * прежняя подпись случая берётся из файла, пока она верна для тех же данных, и повторная сборка даёт тот же файл.
 *
 * Случаи отказа собраны по раскладкам, записанным здесь заново: функции модуля неверного не соберут. Каждый отличается
 * от верного сообщения одним нарушением — подпись, ключ и всё остальное в нём настоящие. Чтобы это было не обещанием,
 * рядом с каждым собирается он же с починенным правилом (`repaired`): в файл он не пишется, а тест требует его принять.
 */

export type Inputs = typeof inputsJson;
type Json = string | number | boolean | null | Json[] | { [field: string]: Json };
type Fields = Record<string, Json>;

export interface Vector {
  name: string;
  what: string;
  in: Fields;
  out: Fields;
}

/** Случай отказа или согласия: байты и всё, что нужно, чтобы их проверить. У записи ссылки байтов нет — есть строки. */
export interface Case extends Fields {
  name: string;
  what: string;
}

export interface VectorFile {
  version: 1;
  inputs: Inputs;
  vectors: Vector[];
  rejects: Case[];
  accepts: Case[];
}

/** Подписи файла по именам случаев. */
export function signaturesOf(file: VectorFile): Map<string, string> {
  const signatures = new Map<string, string>();
  for (const { name, out } of file.vectors)
    if (typeof out.signature === 'string') signatures.set(name, out.signature);
  for (const { name, signature } of [...file.rejects, ...file.accepts])
    if (typeof signature === 'string') signatures.set(name, signature);
  return signatures;
}

type PersonName = keyof Inputs['people'];

interface Party {
  name: PersonName;
  member: Bytes;
  ik: SignPair;
  ek: EcdhPair;
  card: Card;
}

/** Знаки base64url по порядку значений. */
const SIGNS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
const NOTHING: Bytes = new Uint8Array(0);
const EXTRA: Bytes = Uint8Array.of(0);
const times = <T>(count: number, make: (i: number) => T) => Array.from({ length: count }, (_, i) => make(i));
/** Строки, идущие по возрастанию: для списков на пределе длины. */
const row = (i: number) => concat(u8(i), sequence(15, 1));

/** Как `row`, но первые байты идут через весь промежуток — по обе стороны от старшего бита. */
const wide = (i: number, count: number) => concat(u8(Math.floor((i * 256) / count)), sequence(15, 1));

/** Модуль поля P-256 и порядок её группы — для чисел за пределами допустимого. */
const FIELD = 0xffffffff00000001000000000000000000000000ffffffffffffffffffffffffn;
const ORDER = 0xffffffff00000000ffffffffffffffffbce6faada7179e84f3b9cac2fc632551n;
const big = (bytes: Bytes) => BigInt(`0x${toHex(bytes)}`);
const fixed = (value: bigint) => hex(value.toString(16).padStart(64, '0'));

/** Первый и последний знак каждого промежутка, которого в имени нет (§3.1). */
const REFUSED_SIGNS = [
  ...[0x0000, 0x001f, 0x007f, 0x009f, 0x00ad, 0x061c, 0x200b, 0x200e, 0x200f],
  ...[0x2028, 0x202e, 0x2060, 0x206f, 0xfeff, 0xfff9, 0xfffb],
];
const HIGH = 0x80000000;
/** Наибольшее поколение и число, которое поколением уже не бывает (§1). */
const [LAST, NEVER] = [0xfffffffe, 0xffffffff];

export async function buildVectors(
  inputs: Inputs,
  previous: Map<string, string>,
): Promise<{ file: VectorFile; repaired: Case[] }> {
  const room = hex(inputs.room);
  const foreignRoom = hex(inputs.foreignRoom);
  const vectors: Vector[] = [];
  const rejects: Case[] = [];
  const accepts: Case[] = [];
  const repaired: Case[] = [];

  const vector = (name: string, what: string, given: Fields, out: Fields) =>
    void vectors.push({ name, what, in: given, out });
  /** `good` — те же байты с починенным правилом; `restored` — поля случая, если чинить надо их. */
  const reject = (
    name: string,
    what: string,
    bytes: Bytes,
    good: Bytes,
    fields: Fields = {},
    restored: Fields = {},
  ) => {
    rejects.push({ name, what, bytes: toHex(bytes), ...fields });
    repaired.push({ ...fields, ...restored, name, what, bytes: toHex(good) });
  };
  const accept = (name: string, what: string, bytes: Bytes, fields: Fields = {}) =>
    void accepts.push({ name, what, bytes: toHex(bytes), ...fields });

  /** Подпись случая: прежняя, пока верна, иначе новая — и дальше по сборке одна и та же. */
  const signatures = new Map(previous);
  async function signature(name: string, pair: SignPair, data: Bytes): Promise<Bytes> {
    const kept = signatures.get(name);
    if (kept && (await verify(pair.publicKey, hex(kept), data))) return hex(kept);
    const own = await sign(pair.privateKey, data);
    signatures.set(name, toHex(own));
    return own;
  }
  /** Починенный сосед в файл не попадает, и подпись его хранить незачем. */
  const signedAnew = async (data: Bytes, by: { ik: SignPair }) =>
    concat(data, await sign(by.ik.privateKey, data));

  // --- Номера, ссылка и карточки ---------------------------------------------------------------------------------

  vector('uuid-network-order', 'uuid', { uuid: inputs.uuid }, { bytes: toHex(uuidToBytes(inputs.uuid)!) });

  const k = hex(inputs.link.k);
  const lk = await linkProofKey(k, room, inputs.link.gen);
  for (const gen of [inputs.link.gen, inputs.link.otherGen])
    vector(
      `link-proof-key-gen-${gen}`,
      'link',
      { k: toHex(k), gen },
      { lk: toHex(await linkProofKey(k, room, gen)) },
    );

  const secret22 = toBase64Url(k);
  for (const [gen, kg] of [
    [0, null],
    [1, '1'],
    [255, '255'],
  ] as const)
    vector(`fragment-gen-${gen}`, 'fragment', { k: toHex(k), gen }, { k: secret22, kg });
  // Последний знак несёт четыре лишних бита: соседний знак дал бы те же 16 байт.
  const bits = secret22.slice(0, -1) + SIGNS[SIGNS.indexOf(secret22.at(-1)!) + 1]!;
  for (const [name, wrong, kg] of [
    ['fragment-21-signs', secret22.slice(0, -1), null],
    ['fragment-23-signs', `${secret22}A`, null],
    ['fragment-foreign-sign', `${secret22.slice(0, 5)}+${secret22.slice(6)}`, null],
    ['fragment-trailing-bits', bits, null],
    ['fragment-padding', `${secret22}==`, null],
    ['fragment-kg-0', secret22, '0'],
    ['fragment-kg-01', secret22, '01'],
    ['fragment-kg-256', secret22, '256'],
    ['fragment-kg-plus-1', secret22, '+1'],
    ['fragment-kg-space-before', secret22, ' 1'],
    ['fragment-kg-space-after', secret22, '1 '],
    ['fragment-kg-empty', secret22, ''],
  ] as const) {
    rejects.push({ name, what: 'fragment', k: wrong, kg });
    repaired.push({ name, what: 'fragment', k: secret22, kg: kg === null ? null : '1' });
  }

  const people = {} as Record<PersonName, Party>;
  for (const [key, person] of Object.entries(inputs.people)) {
    const name = key as PersonName;
    const [ik, ek] = [await importTestSignPair(person.ik), await importTestEcdhPair(person.ek)];
    const member = hex(person.member);
    const core = {
      room,
      member,
      ik: ik.publicRaw,
      ek: ek.publicRaw,
      name: person.name,
      avatar: hex(person.avatar),
      gen: person.proven ? inputs.link.gen : 0,
    };
    const { signed } = await buildCard(core, person.proven ? lk : null, ik.privateKey);
    const own = await signature(`card-${name}`, ik, signed);
    const card = (await acceptCard(concat(signed, own), room, member))!;
    people[name] = { name, member, ik, ek, card };
    vector(
      `card-${name}`,
      'card',
      { person: name },
      {
        bytes: toHex(card.bytes),
        proof: card.proof && toHex(card.proof),
        signature: toHex(own),
        helloId: toHex(card.helloId),
        hid: toHex(card.hid),
      },
    );
  }
  const { alice, bob, carol, dave, erin, frank, grace, heidi } = people;
  /** Порядок, который дало бы сравнение половин номера как чисел со знаком (`java.util.UUID.compareTo`). */
  const signedOrder = [grace, heidi, erin, frank];

  /** Раскладка карточки §3.1 с любыми полями. */
  const cardLayout = (
    changes: Partial<Record<'room' | 'ik' | 'ek' | 'name' | 'proof' | 'tail', Bytes>> & {
      type?: number;
      gen?: number;
      flag?: number;
    },
  ) => {
    const name = changes.name ?? new TextEncoder().encode(inputs.people.carol.name);
    return concat(
      prefix(changes.type ?? 0x01, changes.room ?? room),
      carol.member,
      changes.ik ?? carol.ik.publicRaw,
      changes.ek ?? carol.ek.publicRaw,
      u8(name.length),
      name,
      hex(inputs.people.carol.avatar),
      u8(changes.gen ?? 0),
      u8(changes.flag ?? 0),
      changes.proof ?? NOTHING,
      changes.tail ?? NOTHING,
    );
  };
  const signedCard = async (name: string, signed: Bytes, by = carol) => {
    const own = await signature(name, by.ik, signed);
    return { bytes: concat(signed, own), signature: toHex(own) };
  };
  const forCarol = { deliveredFor: toHex(carol.member) };
  const compressed = (point: Bytes) => concat(u8(0x02 | (point[64]! & 1)), point.slice(1, 33));

  const own = carol.card.bytes;
  reject('card-extra-byte', 'card', concat(own, EXTRA), own, forCarol);
  reject('card-one-byte-short', 'card', own.slice(0, -1), own, forCarol);
  reject('card-member-is-not-the-row', 'card', own, own, { deliveredFor: toHex(dave.member) }, forCarol);
  reject('card-bad-signature', 'card', flip(own, own.length * 8 - 1), own, forCarol);
  // Числа вне 1…n − 1 (§1): нули проверка без сверки пределов приняла бы под любым ключом.
  for (const [name, value] of [
    ['card-signature-r-and-s-0', 0n],
    ['card-signature-r-and-s-n', ORDER],
  ] as const)
    reject(name, 'card', concat(carol.card.signed, fixed(value), fixed(value)), own, forCarol);
  type CardChanges = Parameters<typeof cardLayout>[0];
  const point = ({ x, y }: { x: string; y: string }) => concat(u8(0x04), hex(x), hex(y));
  const [smallX, smallY] = [point(inputs.points.smallX), point(inputs.points.smallY)];
  /** Та же точка, но координата с места `at` больше на модуль поля: по модулю — то же число. */
  const aboveField = (raw: Bytes, at: number) => patch(raw, at, fixed(big(raw.slice(at, at + 32)) + FIELD));
  const hybrid = (raw: Bytes) => patch(raw, 0, [0x06 | (raw[64]! & 1)]);
  const nameOf = (text: string) => ({ name: new TextEncoder().encode(text) });
  const linkProof = { flag: 0x01, proof: await hmac(lk, carol.card.core) };
  /** Имя, правило, нарушенное в верной карточке; третьим — чем верная отличается от обычной, если отличается. */
  const malformedCards: [string, CardChanges, CardChanges?][] = [
    ['card-extra-signed-byte', { tail: EXTRA }],
    ['card-type-02', { type: 0x02 }],
    ['card-foreign-room', { room: foreignRoom }],
    ['card-flag-02', { flag: 0x02 }],
    ['card-flag-03-with-proof', { flag: 0x03 }, linkProof],
    ['card-flag-80', { flag: 0x80 }],
    ['card-flag-00-with-gen', { gen: 1 }],
    ['card-flag-00-with-proof', { flag: 0x00 }, { flag: 0x01, proof: sequence(32) }],
    ['card-flag-01-without-proof', { proof: NOTHING }, { flag: 0x01, proof: sequence(32) }],
    ['card-name-empty', { name: NOTHING }],
    [
      'card-name-121-bytes',
      { name: new Uint8Array(121).fill(0x61) },
      { name: new Uint8Array(120).fill(0x61) },
    ],
    ['card-name-bad-utf8', { name: hex('61c328') }],
    ['card-name-overlong-utf8', { name: hex('61c181') }],
    ['card-name-surrogate-in-utf8', { name: hex('61eda080') }],
    ['card-name-above-10ffff-in-utf8', { name: hex('61f4908080') }],
    ['card-name-byte-order-mark-first', nameOf('\ufeffMira'), nameOf('Mira')],
    ...REFUSED_SIGNS.map((code): [string, CardChanges, CardChanges] => [
      `card-name-u-${code.toString(16).padStart(4, '0')}`,
      nameOf(`Mi${String.fromCodePoint(code)}ra`),
      nameOf('Mira'),
    ]),
    ['card-ik-33-bytes', { ik: compressed(carol.ik.publicRaw) }],
    ['card-ek-33-bytes', { ek: compressed(carol.ek.publicRaw) }],
    ['card-ik-compressed-mark-in-65-bytes', { ik: patch(carol.ik.publicRaw, 0, [0x03]) }],
    ['card-ek-compressed-mark-in-65-bytes', { ek: patch(carol.ek.publicRaw, 0, [0x02]) }],
    ['card-ik-hybrid-07', { ik: hybrid(carol.ik.publicRaw) }],
    ['card-ek-hybrid-07', { ek: hybrid(carol.ek.publicRaw) }],
    ['card-ek-hybrid-06', { ek: hybrid(smallX) }, { ek: smallX }],
    ['card-ik-off-curve', { ik: flip(carol.ik.publicRaw, 519) }],
    ['card-ek-off-curve', { ek: flip(carol.ek.publicRaw, 519) }],
    ['card-ek-zeros-after-04', { ek: patch(new Uint8Array(65), 0, [0x04]) }],
    // Только у `EK`: личного ключа к точке с малой координатой нет ни у кого, и подписать такую карточку как `IK` нечем.
    ['card-ek-x-above-field', { ek: aboveField(smallX, 1) }, { ek: smallX }],
    ['card-ek-y-above-field', { ek: aboveField(smallY, 33) }, { ek: smallY }],
    ['card-ik-equals-ek', { ek: carol.ik.publicRaw }],
  ];
  for (const [name, changes, base = {}] of malformedCards) {
    const card = await signedCard(name, cardLayout({ ...base, ...changes }));
    const good = await signedAnew(cardLayout(base), carol);
    reject(name, 'card', card.bytes, good, { ...forCarol, signature: card.signature });
  }

  const accepted: [string, CardChanges][] = [
    ['card-name-120-bytes-of-4-byte-signs', nameOf('\u{1f600}'.repeat(30))],
    ['card-name-joiner', nameOf('\u{1f468}\u200d\u{1f469}\u200d\u{1f467}')],
    ['card-name-non-joiner', nameOf('\u0645\u06cc\u200c\u062e\u0648\u0627\u0647\u0645')],
    ['card-name-variation-selector', nameOf('\u2764\ufe0f')],
    ['card-name-emoji-tags', nameOf('\u{1f3f4}\u{e0067}\u{e0062}\u{e0065}\u{e006e}\u{e0067}\u{e007f}')],
    ['card-name-right-to-left', nameOf('\u05de\u05d9\u05e8\u05d4')],
    ['card-name-not-normalized', nameOf('e\u0301')],
    // Соседи запрещённых промежутков: перечень не шире, чем записано.
    [
      'card-name-next-to-refused-signs',
      nameOf(
        ['\u0020\u007e\u00a0\u00ac\u00ae\u061b\u061d\u200a\u200c\u200d\u2010\u2027']
          .concat('\u202f\u205f\u2070\ufefe\uff00\ufff8\ufffc')
          .join(''),
      ),
    ],
  ];
  for (const [name, changes] of accepted) {
    const card = await signedCard(name, cardLayout(changes));
    const fields = { ...forCarol, utf8Name: toHex(changes.name!), signature: card.signature };
    accept(name, 'card', card.bytes, fields);
  }

  const { otherGen } = inputs.link;
  const laterCore = cardLayout({ gen: otherGen }).slice(0, -1);
  const laterProof = await hmac(await linkProofKey(k, room, otherGen), laterCore);
  const later = await signedCard('card-proof-gen-3', concat(laterCore, u8(0x01), laterProof));
  accept('card-proof-gen-3', 'card', later.bytes, {
    ...forCarol,
    proven: true,
    gen: otherGen,
    signature: later.signature,
  });

  // Две верные подписи одних байтов: у второй `s` заменено на `n − s`. Обе приняты, `helloId` один (§1, §3.1).
  const plainCard = cardLayout(nameOf('Mira'));
  const either = await signature('card-low-s', carol.ik, plainCard);
  const [one, two] = [big(either.slice(32)), ORDER - big(either.slice(32))];
  for (const [name, half, note] of [
    [
      'card-low-s',
      one < two ? one : two,
      'low s; card-high-s has the same signed bytes and the same helloId',
    ],
    [
      'card-high-s',
      one < two ? two : one,
      'high s; card-low-s has the same signed bytes and the same helloId',
    ],
  ] as const) {
    const pairOfS = concat(either.slice(0, 32), fixed(half));
    signatures.set(name, toHex(pairOfS));
    accept(name, 'card', concat(plainCard, pairOfS), {
      ...forCarol,
      helloId: toHex(await sha256(plainCard)),
      signature: toHex(pairOfS),
      note,
    });
  }

  const acceptedCards: [string, Bytes, Party][] = [
    ['card-ek-of-another-row', cardLayout({ ek: alice.ek.publicRaw }), carol],
    ['card-ik-of-another-row', cardLayout({ ik: alice.ik.publicRaw }), alice],
    ['card-wrong-proof', cardLayout({ flag: 0x01, proof: await hmac(lk, alice.card.core) }), carol],
  ];
  for (const [name, signed, by] of acceptedCards) {
    const card = await signedCard(name, signed, by);
    accept(name, 'card', card.bytes, { ...forCarol, proven: false, signature: card.signature });
  }

  // --- Запись о картинке -----------------------------------------------------------------------------------------

  const { counter } = inputs.profile;
  const avatar = hex(inputs.profile.avatar);
  const profileBody = (changes: { room?: Bytes; member?: Bytes; counter?: number; tail?: Bytes } = {}) =>
    concat(
      prefix(0x02, changes.room ?? room),
      changes.member ?? alice.member,
      u32(changes.counter ?? counter),
      avatar,
      changes.tail ?? NOTHING,
    );
  const { bytes: record } = await buildProfile(room, alice.member, counter, avatar, alice.ik.privateKey);
  const profileSignature = await signature('profile-alice', alice.ik, record.slice(0, -64));
  const profile = concat(record.slice(0, -64), profileSignature);
  vector(
    'profile-alice',
    'profile',
    { person: 'alice', counter, avatar: toHex(avatar) },
    { bytes: toHex(profile), signature: toHex(profileSignature) },
  );
  const forAlice = { person: 'alice', lastCounter: 0 };
  reject('profile-extra-byte', 'profile', concat(profile, EXTRA), profile, forAlice);
  reject('profile-one-byte-short', 'profile', profile.slice(0, -1), profile, forAlice);
  const repeated = { person: 'alice', lastCounter: counter };
  reject('profile-counter-not-greater', 'profile', profile, profile, repeated, forAlice);
  const ofBob = { person: 'bob', lastCounter: 0 };
  reject('profile-card-of-another-row', 'profile', profile, profile, ofBob, forAlice);
  reject('profile-bad-signature', 'profile', flip(profile, profile.length * 8 - 1), profile, forAlice);
  for (const [name, changes] of [
    ['profile-extra-signed-byte', { tail: EXTRA }],
    ['profile-foreign-room', { room: foreignRoom }],
    ['profile-member-is-not-the-signer', { member: bob.member }],
    ['profile-counter-0', { counter: 0 }],
  ] as const) {
    const body = profileBody(changes);
    const own = await signature(name, alice.ik, body);
    reject(name, 'profile', concat(body, own), profile, { ...forAlice, signature: toHex(own) });
  }

  // --- Парные ключи и поколения ----------------------------------------------------------------------------------

  const shared = async (own: Party, peer: Party) => {
    const algorithm = { name: 'ECDH', public: peer.ek.publicKey };
    return toHex(new Uint8Array(await crypto.subtle.deriveBits(algorithm, own.ek.privateKey, 256)));
  };
  for (const [a, b] of [
    [alice, bob],
    [alice, carol],
    [bob, dave],
    [alice, heidi],
  ] as const)
    vector(
      `pair-${a.name}-${b.name}`,
      'pair',
      { a: a.name, b: b.name },
      { ab: await shared(a, b), ba: await shared(b, a) },
    );
  const pair = (own: Party, peer: Party) => pairKey(own.ek.privateKey, peer.ek.publicKey);

  const generations: Record<string, OwnGeneration> = {};
  const keysOf = async ({ g, run, gs, cc, bk, media, preview, beat, chat }: Generation) => ({
    ctx: toHex(await generationContext(room, alice.card.helloId, g)),
    g,
    run,
    gs: toHex(gs),
    cc: toHex(cc),
    bk: toHex(bk),
    media: toHex(media),
    preview: toHex(preview),
    beat: toHex(beat),
    chat: toHex(chat),
  });
  const generation = async (name: string, given: Fields, value: OwnGeneration) => {
    generations[name] = value;
    vector(name, 'generation', { person: 'alice', ...given }, await keysOf(value));
    return value;
  };
  const { helloId } = alice.card;
  const { first, secret, secondFirst, secondSecret } = inputs.generations;
  const fresh = (g: number, gs: string) => freshGeneration(room, helloId, g, hex(gs));
  const five = await generation('generation-5-fresh', { g: first, gs: secret }, await fresh(first, secret));
  const six = await generation(
    'generation-6-continued',
    { from: 'generation-5-fresh' },
    await continuedGeneration(five),
  );
  const seven = await generation(
    'generation-7-continued',
    { from: 'generation-6-continued' },
    await continuedGeneration(six),
  );
  await generation(
    'generation-8-continued',
    { from: 'generation-7-continued' },
    await continuedGeneration(seven),
  );
  const freshSix = await generation(
    'generation-6-fresh',
    { g: secondFirst, gs: secondSecret },
    await fresh(secondFirst, secondSecret),
  );

  const { high, highSecret, last, lastSecret } = inputs.generations;
  const highFirst = await generation(
    'generation-80000000-fresh',
    { g: high, gs: highSecret },
    await fresh(high, highSecret),
  );
  await generation(
    'generation-80000001-continued',
    { from: 'generation-80000000-fresh' },
    await continuedGeneration(highFirst),
  );
  const beforeLast = await generation(
    'generation-fffffffd-fresh',
    { g: last, gs: lastSecret },
    await fresh(last, lastSecret),
  );
  const lastOne = await generation(
    'generation-fffffffe-continued',
    { from: 'generation-fffffffd-fresh' },
    await continuedGeneration(beforeLast),
  );

  // --- Сообщение key и пакеты ------------------------------------------------------------------------------------

  const messages: Record<string, SignedKey> = {};
  const hidsOf = (list: Party[]) => list.map(({ card }) => card.hid).sort(compare);
  for (const [name, g, run, list] of [
    ['key-5-fresh', 5, 5, [bob, carol]],
    ['key-6-continued', 6, 5, [bob, carol, dave]],
    ['key-6-fresh', 6, 6, [bob, carol, dave]],
    ['key-6-other-run', 6, 4, [bob, carol, dave]],
    ['key-6-other-list', 6, 5, [bob, carol]],
    ['key-7-continued', 7, 5, [bob, carol, dave]],
    ['key-1-empty-list', 1, 1, []],
    ['key-6-seven-recipients', 6, 5, [bob, carol, dave, erin, frank, grace, heidi]],
    ['key-69-continued', 69, 5, [bob, carol, dave]],
    ['key-80000000-fresh', HIGH, HIGH, [bob, heidi]],
    ['key-fffffffe-continued', LAST, LAST - 1, [bob, heidi]],
  ] as [string, number, number, Party[]][]) {
    const built = await buildKey({ g, run, list: hidsOf(list) }, alice.card, alice.ik.privateKey);
    const own = await signature(name, alice.ik, built.body);
    messages[name] = (await acceptKey(concat(built.body, own), room, alice.card))!;
    vector(
      name,
      'key',
      { person: 'alice', g, run, list: list.map((party) => party.name) },
      {
        list: built.list.map(toHex),
        body: toHex(built.body),
        bodyHash: toHex(built.bodyHash),
        signature: toHex(own),
        bytes: toHex(messages[name].bytes),
      },
    );
  }

  /** Раскладка тела §5.1 с любыми полями. */
  interface KeyChanges {
    room?: Bytes;
    member?: Bytes;
    g?: number;
    run?: number;
    list?: Bytes[];
    count?: number;
    tail?: Bytes;
  }
  const keyBody = (changes: KeyChanges) => {
    const list = changes.list ?? hidsOf([bob, carol, dave]);
    return concat(
      prefix(0x10, changes.room ?? room),
      changes.member ?? alice.member,
      u32(changes.g ?? 6),
      u32(changes.run ?? 5),
      u8(changes.count ?? list.length),
      ...list,
      changes.tail ?? NOTHING,
    );
  };
  const message = messages['key-6-continued']!;
  const [parse, check] = [{ at: 'parse' }, { at: 'check' }];
  const fromAlice = { person: 'alice' };
  const whole = message.bytes;
  const parsedAs = { ...fromAlice, ...parse };
  reject('key-extra-byte', 'key', concat(whole, EXTRA), whole, parsedAs);
  reject('key-one-byte-short', 'key', whole.slice(0, -1), whole, parsedAs);
  const badSignature = flip(whole, whole.length * 8 - 1);
  reject('key-bad-signature', 'key', badSignature, whole, { ...fromAlice, ...check });
  const signedBytes = (hid: Bytes) => hid[0]! ^ 0x80;
  const allHids = hidsOf([bob, carol, dave, erin, frank, grace, heidi]);
  const malformedKeys: [string, KeyChanges, Fields, KeyChanges?][] = [
    ['key-extra-signed-byte', { tail: EXTRA }, parse],
    ['key-foreign-room', { room: foreignRoom }, parse],
    ['key-g-0', { g: 0, run: 0 }, { ...parse, note: 'run is wrong too: 1 <= run <= g has no other way' }],
    ['key-g-ffffffff', { g: NEVER }, parse, { g: LAST }],
    ['key-run-0', { run: 0 }, parse],
    ['key-run-above-g', { run: 7 }, parse],
    ['key-65-recipients', { list: times(65, row) }, parse, { list: times(64, row) }],
    ['key-count-above-list', { count: 4 }, parse],
    ['key-list-unsorted', { list: hidsOf([bob, carol, dave]).reverse() }, parse],
    [
      'key-list-in-signed-order',
      { list: [...allHids].sort((a, b) => signedBytes(a) - signedBytes(b)) },
      parse,
      { list: allHids },
    ],
    ['key-list-repeated', { list: hidsOf([bob, bob, carol]) }, parse, { list: hidsOf([bob, carol]) }],
    ['key-own-hid-in-list', { list: hidsOf([alice, bob]) }, check, { list: hidsOf([bob]) }],
    ['key-member-is-not-the-signer', { member: bob.member }, check],
  ];
  for (const [name, changes, at, base = {}] of malformedKeys) {
    const body = keyBody({ ...base, ...changes });
    const own = await signature(name, alice.ik, body);
    const good = await signedAnew(keyBody(base), alice);
    reject(name, 'key', concat(body, own), good, { ...fromAlice, ...at, signature: toHex(own) });
  }
  const fullList = keyBody({ list: times(64, (i) => wide(i, 64)) });
  const fullOwn = await signature('key-64-recipients', alice.ik, fullList);
  accept('key-64-recipients', 'key', concat(fullList, fullOwn), {
    ...fromAlice,
    signature: toHex(fullOwn),
  });

  const iv = hex(inputs.box.iv);
  const otherIv = hex(inputs.box.otherIv);
  const boxes: Record<string, Bytes> = {};
  for (const [name, under, of, recipient, nonce] of [
    ['box-5-fresh-to-bob', 'key-5-fresh', 'generation-5-fresh', bob, iv],
    ['box-6-continued-to-bob', 'key-6-continued', 'generation-6-continued', bob, iv],
    ['box-6-continued-to-bob-again', 'key-6-continued', 'generation-6-continued', bob, otherIv],
    ['box-6-continued-to-dave', 'key-6-continued', 'generation-6-continued', dave, iv],
    ['box-6-fresh-to-bob', 'key-6-fresh', 'generation-6-fresh', bob, iv],
    ['box-fffffffe-continued-to-heidi', 'key-fffffffe-continued', 'generation-fffffffe-continued', heidi, iv],
  ] as [string, string, string, Party, Bytes][]) {
    const announced = messages[under]!;
    const secretPair = await pair(alice, recipient);
    const box = await sealBox(secretPair, announced, recipient.card, generations[of]!, nonce);
    boxes[name] = box;
    vector(
      name,
      'box',
      { message: under, generation: of, sender: 'alice', recipient: recipient.name, iv: toHex(nonce) },
      {
        sealKey: toHex(
          await boxKey(secretPair, announced.bodyHash, alice.card.helloId, recipient.card.helloId),
        ),
        box: toHex(box),
      },
    );
  }
  const box = boxes['box-6-continued-to-bob']!;
  const toBob = { message: 'key-6-continued', sender: 'alice', recipient: 'bob' };
  /** Пакет под верным ключом с любым открытым текстом и любому получателю. */
  const boxOf = async (under: string, plain: Bytes, to = bob) => {
    const { bodyHash } = messages[under]!;
    const key = await boxKey(await pair(alice, to), bodyHash, alice.card.helloId, to.card.helloId);
    return concat(iv, await aesGcmSeal(key, iv, plain));
  };
  reject('box-extra-byte', 'box', concat(box, EXTRA), box, toBob);
  reject('box-one-byte-short', 'box', box.slice(0, -1), box, toBob);
  reject('box-corrupted-iv', 'box', flip(box), box, toBob);
  reject('box-corrupted-tag', 'box', flip(box, box.length * 8 - 1), box, toBob);
  const notSigner = 'the body is not signed by this sender: refused before the box is opened';
  for (const [name, wrong] of [
    ['box-moved-to-another-recipient', { recipient: 'dave' }],
    ['box-moved-to-another-sender', { sender: 'carol', note: notSigner }],
    ['box-reversed-direction', { sender: 'bob', recipient: 'alice', note: notSigner }],
    ['box-moved-to-another-generation', { message: 'key-7-continued' }],
    ['box-moved-to-another-run', { message: 'key-6-other-run' }],
    ['box-moved-to-another-list', { message: 'key-6-other-list' }],
  ] as [string, Fields][])
    reject(name, 'box', box, box, { ...toBob, ...wrong }, toBob);
  // Запечатан верно — парой, телом и обеими карточками: отвергает его только список тела (§5.2).
  const continuedPlain = concat(six.gs, six.cc, six.bk);
  reject(
    'box-recipient-not-in-list',
    'box',
    await boxOf('key-6-other-list', continuedPlain, dave),
    boxes['box-6-continued-to-dave']!,
    { message: 'key-6-other-list', sender: 'alice', recipient: 'dave' },
    { message: 'key-6-continued' },
  );
  const freshBox = boxes['box-6-fresh-to-bob']!;
  const underFresh = { ...toBob, message: 'key-6-fresh' };
  reject('box-fresh-under-continued-body', 'box', freshBox, freshBox, toBob, underFresh);
  const shortBox = await boxOf('key-6-continued', six.gs);
  reject('box-short-plaintext-under-continued-body', 'box', shortBox, box, toBob);
  const longBox = await boxOf('key-6-fresh', concat(freshSix.gs, freshSix.cc, freshSix.bk));
  reject('box-long-plaintext-under-fresh-body', 'box', longBox, freshBox, underFresh);

  // --- Вывод вперёд ----------------------------------------------------------------------------------------------

  // Полученный секрет и подписанное тело без пакета (§8.2, 5б). Байты случая — само тело.
  for (const [name, from, under] of [
    ['advance-1-step', 'generation-6-continued', 'key-7-continued'],
    ['advance-64-steps', 'generation-5-fresh', 'key-69-continued'],
  ] as const) {
    let at = generations[from]!;
    while (at.g < messages[under]!.g) at = await continuedGeneration(at);
    vector(
      name,
      'advance',
      { message: under, sender: 'alice', recipient: 'bob', generation: from },
      await keysOf(at),
    );
  }
  for (const [name, from, changes, base] of [
    ['advance-65-steps', 'generation-5-fresh', { g: 70 }, { g: 69 }],
    ['advance-into-another-run', 'generation-8-continued', { run: 7 }, { g: 9, run: 5 }],
    ['advance-equal-generation', 'generation-6-continued', { g: 6 }, { g: 7 }],
    ['advance-older-generation', 'generation-7-continued', { g: 6 }, { g: 8 }],
    [
      'advance-recipient-not-in-list',
      'generation-6-continued',
      { list: hidsOf([carol, dave]) },
      { g: 7, list: hidsOf([bob, carol, dave]) },
    ],
  ] as [string, string, KeyChanges, KeyChanges][]) {
    const body = keyBody({ ...base, ...changes });
    const own = await signature(name, alice.ik, body);
    const good = await signedAnew(keyBody(base), alice);
    const fields = { sender: 'alice', recipient: 'bob', generation: from, signature: toHex(own) };
    reject(name, 'advance', concat(body, own), good, fields);
  }

  // --- need ------------------------------------------------------------------------------------------------------

  const byName = (name: string) => people[name as PersonName];
  const needOf = ({ asks, vias }: Pick<Inputs['need'], 'asks' | 'vias'>) =>
    buildNeed(
      room,
      bob.member,
      asks.map(({ sender, ...have }) => ({ sender: byName(sender).member, ...have })),
      vias.map(({ voucher, g }) => ({ voucher: byName(voucher).member, g })),
    );
  const { asks, vias, bothSides } = inputs.need;
  const need = needOf({ asks, vias });
  vector('need-with-hints', 'need', { person: 'bob', asks, vias }, { bytes: toHex(need.bytes) });
  const freshAsk = [{ sender: 'alice', haveList: 6, haveKey: 0xffffffff }];
  const freshNeed = buildNeed(room, bob.member, [{ ...freshAsk[0]!, sender: alice.member }], []);
  vector(
    'need-fresh',
    'need',
    { person: 'bob', asks: freshAsk, vias: [] },
    { bytes: toHex(freshNeed.bytes) },
  );
  vector(
    'need-both-sides-of-80',
    'need',
    { person: 'bob', ...bothSides },
    { bytes: toHex(needOf(bothSides).bytes) },
  );

  const ask = (member: Bytes) => concat(member, u32(6), u32(5));
  const via = (member: Bytes, g = 7) => concat(member, u32(g));
  const needLayout = (asked: Bytes[], hinted: Bytes[], inRoom = room) =>
    concat(prefix(0x20, inRoom), bob.member, u8(asked.length), ...asked, u8(hinted.length), ...hinted);
  const [askAlice, askCarol] = [ask(alice.member), ask(carol.member)];
  const [viaCarol, viaDave] = [via(carol.member), via(dave.member)];
  const [signedRows, unsignedRows] = [
    signedOrder.map(({ member }) => member),
    [erin, frank, grace, heidi].map(({ member }) => member),
  ];
  const alone = needLayout([askAlice], []);
  const rows = (count: number) => times(count, (i) => ask(row(i)));
  const hints = (count: number) => times(count, (i) => via(row(i)));
  for (const [name, bytes, good] of [
    ['need-extra-byte', concat(need.bytes, EXTRA), need.bytes],
    ['need-one-byte-short', need.bytes.slice(0, -1), need.bytes],
    ['need-foreign-room', needLayout([askAlice], [], foreignRoom), alone],
    ['need-no-entries', needLayout([], [via(alice.member)]), needLayout([askAlice], [via(alice.member)])],
    ['need-65-entries', needLayout(rows(65), []), needLayout(rows(64), [])],
    ['need-5-hints', needLayout([askAlice], hints(5)), needLayout([askAlice], hints(4))],
    ['need-entries-unsorted', needLayout([askCarol, askAlice], []), needLayout([askAlice, askCarol], [])],
    [
      'need-entries-in-signed-order',
      needLayout(
        signedRows.map((member) => ask(member)),
        [],
      ),
      needLayout(
        unsignedRows.map((member) => ask(member)),
        [],
      ),
    ],
    ['need-entry-repeated', needLayout([askAlice, askAlice], []), alone],
    [
      'need-hints-unsorted',
      needLayout([askAlice], [viaDave, viaCarol]),
      needLayout([askAlice], [viaCarol, viaDave]),
    ],
    [
      'need-hints-in-signed-order',
      needLayout(
        [askAlice],
        signedRows.map((member) => via(member)),
      ),
      needLayout(
        [askAlice],
        unsignedRows.map((member) => via(member)),
      ),
    ],
    [
      'need-hint-repeated',
      needLayout([askAlice], [viaCarol, via(carol.member, 8)]),
      needLayout([askAlice], [viaCarol]),
    ],
    [
      'need-hint-g-0',
      needLayout([askAlice], [via(carol.member, 0)]),
      needLayout([askAlice], [via(carol.member, 1)]),
    ],
    [
      'need-hint-g-ffffffff',
      needLayout([askAlice], [via(carol.member, NEVER)]),
      needLayout([askAlice], [via(carol.member, LAST)]),
    ],
    [
      'need-have-list-ffffffff',
      needLayout([concat(alice.member, u32(NEVER), u32(0))], []),
      needLayout([concat(alice.member, u32(LAST), u32(0))], []),
    ],
  ] as [string, Bytes, Bytes][])
    reject(name, 'need', bytes, good, parse);
  const fullNeed = needLayout(
    times(64, (i) => ask(wide(i, 64))),
    times(4, (i) => via(wide(i, 4))),
  );
  accept('need-64-entries-4-hints', 'need', fullNeed);

  // --- beat ------------------------------------------------------------------------------------------------------

  const { chatSeq, noChatSeq, lastChatSeq } = inputs.beat;
  const beat = await buildBeat(room, alice.member, six.g, chatSeq, six.beat);
  vector(
    'beat-6',
    'beat',
    { person: 'alice', generation: 'generation-6-continued', chatSeq },
    { bytes: toHex(beat.bytes) },
  );
  for (const [name, of, value, chatSeq] of [
    ['beat-80000000-chat-seq-0', 'generation-80000000-fresh', highFirst, noChatSeq],
    ['beat-fffffffe-chat-seq-ffffffff', 'generation-fffffffe-continued', lastOne, lastChatSeq],
  ] as const) {
    const { bytes } = await buildBeat(room, alice.member, value.g, chatSeq, value.beat);
    vector(name, 'beat', { person: 'alice', generation: of, chatSeq }, { bytes: toHex(bytes) });
  }
  const beatLayout = async (g: number, inRoom = room) => {
    const head = concat(prefix(0x30, inRoom), alice.member, u32(g), u32(chatSeq));
    return concat(head, (await hmac(six.beat, head)).slice(0, 16));
  };
  const beatWith = { key: toHex(six.beat) };
  const parsedBeat = { ...beatWith, ...parse };
  const beatBytes = beat.bytes;
  reject('beat-extra-byte', 'beat', concat(beatBytes, EXTRA), beatBytes, parsedBeat);
  reject('beat-one-byte-short', 'beat', beatBytes.slice(0, -1), beatBytes, parsedBeat);
  reject('beat-foreign-room', 'beat', await beatLayout(six.g, foreignRoom), beatBytes, parsedBeat);
  reject('beat-g-0', 'beat', await beatLayout(0), await beatLayout(1), parsedBeat);
  reject('beat-g-ffffffff', 'beat', await beatLayout(NEVER), await beatLayout(LAST), parsedBeat);
  const checkedBeat = { ...beatWith, ...check };
  const wrongBeatKey = { key: toHex(seven.beat), ...check };
  reject('beat-key-of-another-generation', 'beat', beatBytes, beatBytes, wrongBeatKey, beatWith);
  const otherSeq = patch(beatBytes, 41, u32(chatSeq - 1));
  reject('beat-changed-chat-seq', 'beat', otherSeq, beatBytes, checkedBeat);
  reject('beat-changed-last-mac-byte', 'beat', flip(beatBytes, 61 * 8 - 1), beatBytes, checkedBeat);

  // --- Чат -------------------------------------------------------------------------------------------------------

  const { seq, kind } = inputs.chat;
  /** Конверт §10.1 с любыми полями; `name` — случай, чья в нём подпись, или `null` у того, что в файл не идёт. */
  interface ChatChanges {
    version?: number;
    g?: number;
    seq?: number;
    kind?: number;
    payload?: Bytes;
    length?: number;
    padding?: Bytes;
    by?: Party;
    nonce?: Bytes;
    /** Ключ чата поколения; из него и `nonce` — ключ сообщения. */
    key?: Bytes;
    messageKey?: Bytes;
  }
  const envelope = async (name: string | null, changes: ChatChanges = {}) => {
    const { g = six.g, by = alice, payload = hex(inputs.chat.payload) } = changes;
    const nonce = changes.nonce ?? hex(inputs.chat.nonce);
    const numbers = concat(u32(changes.seq ?? seq), u8(changes.kind ?? kind));
    const data = concat(label('csk1 chat sig'), room, alice.member, u32(g), numbers, await sha256(payload));
    const own = name === null ? await sign(by.ik.privateKey, data) : await signature(name, by.ik, data);
    const content = concat(numbers, u32(changes.length ?? payload.length), payload, own);
    const plain = concat(content, changes.padding ?? new Uint8Array((32 - (content.length % 32)) % 32));
    const aad = concat(label('csk1 chat aad'), room, alice.member, u32(g));
    const derived = await hkdf(changes.key ?? six.chat, nonce, label('csk1 chat message'));
    const sealed = await aesGcmSeal(changes.messageKey ?? derived, nonce, plain, aad);
    const bytes = concat(u8(changes.version ?? 0x01), u32(g), nonce, sealed);
    return { bytes, line: `e1:${toBase64Url(bytes)}`, plain, signature: toHex(own) };
  };
  /** Сообщения векторов: их имена и ключи называют `ask` и `hist`. */
  const chatKeys = new Map<string, MessageKey>();
  const chatOut = async (
    name: string,
    author: Party,
    key: Bytes,
    sealed: Awaited<ReturnType<typeof envelope>>,
  ) => {
    const [id, own] = [await chatMessageId(room, sealed.line), await chatMessageKey(key, sealed.line)];
    chatKeys.set(name, { id: id!, helloId: author.card.helloId, key: own! });
    const { signature: signed, plain, line } = sealed;
    return {
      signature: signed,
      plain: toHex(plain),
      messageKey: toHex(own!),
      envelope: line,
      id: toHex(id!),
    };
  };
  for (const [name, payload, nonce] of [
    ['chat-6', inputs.chat.payload, inputs.chat.nonce],
    ['chat-6-without-padding', inputs.chat.unpaddedPayload, inputs.chat.otherNonce],
  ] as const) {
    const sealed = await envelope(name, { payload: hex(payload), nonce: hex(nonce) });
    vector(
      name,
      'chat',
      { person: 'alice', generation: 'generation-6-continued', seq, kind, payload, nonce },
      await chatOut(name, alice, six.chat, sealed),
    );
  }

  const { highKind, highNonce, payload } = inputs.chat;
  const highChat = await envelope('chat-80000000-kind-ff', {
    g: HIGH,
    kind: highKind,
    payload: hex(payload),
    nonce: hex(highNonce),
    key: highFirst.chat,
  });
  const highGiven = { person: 'alice', generation: 'generation-80000000-fresh' };
  vector(
    'chat-80000000-kind-ff',
    'chat',
    { ...highGiven, seq, kind: highKind, payload, nonce: highNonce },
    await chatOut('chat-80000000-kind-ff', alice, highFirst.chat, highChat),
  );

  // Байты случая чата — ASCII строки конверта целиком, вместе с `e1:`.
  const lineBytes = (line: string): Bytes => new TextEncoder().encode(line);
  const chatWith = { person: 'alice', key: toHex(six.chat) };
  const good = await envelope('chat-6');
  const line = (bytes: Bytes) => `e1:${toBase64Url(bytes)}`;
  const spaced = await envelope('chat-6-without-padding', { payload: hex(inputs.chat.unpaddedPayload) });
  const goodLine = lineBytes(good.line);
  for (const [name, text, at] of [
    ['chat-extra-byte', line(concat(good.bytes, EXTRA)), parse],
    ['chat-one-byte-short', line(good.bytes.slice(0, -1)), parse],
    ['chat-without-mark', good.line.slice(3), parse],
    ['chat-mark-e2', `e2:${good.line.slice(3)}`, parse],
    ['chat-base64-padding', `${good.line}=`, parse],
    ['chat-base64-space-inside', `${good.line.slice(0, 40)} ${good.line.slice(40)}`, parse],
    ['chat-base64-space-at-the-end', `${good.line} `, parse],
    ['chat-base64-line-break-inside', `${good.line.slice(0, 40)}\n${good.line.slice(40)}`, parse],
    ['chat-base64-line-break-at-the-end', `${good.line}\n`, parse],
    ['chat-changed-g', line(patch(good.bytes, 1, u32(7))), check],
    ['chat-changed-nonce', line(flip(good.bytes, 5 * 8)), check],
    ['chat-changed-ciphertext', line(flip(good.bytes, 17 * 8)), check],
  ] as const)
    reject(name, 'chat', lineBytes(text), goodLine, { ...chatWith, ...at });
  // Байты 5…8 двоичного конверта — начало `nonce`: с этим в строке заведомо есть и `-`, и `_`.
  const bothSigns = await envelope('chat-base64-both-signs', { nonce: hex(inputs.chat.signsNonce) });
  if (!bothSigns.line.includes('-_-_')) throw new RangeError('vectors: the envelope must have both signs');
  const signsFields = { ...chatWith, signature: bothSigns.signature };
  const signsLine = lineBytes(bothSigns.line);
  accept('chat-base64-both-signs', 'chat', signsLine, signsFields);
  for (const [name, sign, ordinary] of [
    ['chat-base64-plus', '-', '+'],
    ['chat-base64-slash', '_', '/'],
  ] as const) {
    const text = bothSigns.line.replaceAll(sign, ordinary);
    reject(name, 'chat', lineBytes(text), signsLine, { ...signsFields, ...parse });
  }
  const byBob = { ...chatWith, person: 'bob', ...check };
  reject('chat-of-another-author', 'chat', goodLine, goodLine, byBob, chatWith);
  const wrongChatKey = { person: 'alice', key: toHex(seven.chat), ...check };
  reject('chat-key-of-another-generation', 'chat', goodLine, goodLine, wrongChatKey, chatWith);
  const gap = spaced.plain.length - (9 + 23 + 64);
  if (gap !== 0) throw new RangeError('vectors: the unpadded payload must fill the block');
  const short = new Uint8Array((32 - ((9 + 29 + 64) % 32)) % 32);
  const unpadded = { payload: hex(inputs.chat.unpaddedPayload) };
  const filled = (length: number) => ({ payload: new Uint8Array(length).fill(0x61) });
  for (const [name, changes, at, base = {}] of [
    ['chat-version-02', { version: 0x02 }, parse],
    ['chat-g-0', { g: 0 }, parse, { g: 1 }],
    ['chat-g-ffffffff', { g: NEVER }, parse, { g: LAST }],
    ['chat-over-24576-bytes', filled(24_440), parse, filled(24_439)],
    ['chat-seq-0', { seq: 0 }, check],
    ['chat-signed-by-another', { by: bob }, check],
    // Запечатано ключом чата, а не ключом сообщения: такой ключ пришлось бы отдать вместе со всем поколением.
    ['chat-sealed-by-the-chat-key', { messageKey: six.chat }, check],
    // Объявлена длина на байт больше: первый байт подписи уходит в тело, и подпись не сходится.
    ['chat-length-takes-a-byte-of-the-signature', { length: 30 }, check],
    // Тело поместилось бы, а от подписи осталось бы 63 байта.
    ['chat-length-leaves-no-room-for-the-signature', { length: good.plain.length - 9 - 63 }, check],
    ['chat-length-beyond-plaintext', { length: 0xffffffff }, check],
    ['chat-padding-not-zero', { padding: patch(short, short.length - 1, [0x01]) }, check],
    ['chat-padding-32-bytes', { padding: new Uint8Array(32) }, check, unpadded],
    ['chat-padding-a-block-longer', { padding: new Uint8Array(short.length + 32) }, check],
  ] as [string, ChatChanges, Fields, ChatChanges?][]) {
    const sealed = await envelope(name, { ...base, ...changes });
    const fields = { ...chatWith, ...at, signature: sealed.signature };
    reject(name, 'chat', lineBytes(sealed.line), lineBytes((await envelope(null, base)).line), fields);
  }
  for (const [name, changes] of [
    ['chat-payload-empty', { payload: NOTHING }],
    ['chat-payload-24439-bytes', filled(24_439)],
  ] as [string, ChatChanges][]) {
    const sealed = await envelope(name, changes);
    const length = changes.payload!.length;
    accept(name, 'chat', lineBytes(sealed.line), { ...chatWith, length, signature: sealed.signature });
  }

  // У 193 байт в последнем знаке base64url — четыре лишних бита: ненулевые дали бы тем же байтам второй вид.
  const text = hex(inputs.chat.payload);
  const tailed = await envelope('chat-base64-trailing-bits', { payload: concat(text, text) });
  const twin = tailed.line.slice(0, -1) + SIGNS[SIGNS.indexOf(tailed.line.at(-1)!) + 1]!;
  const twinFields = { ...chatWith, ...parse, signature: tailed.signature };
  reject('chat-base64-trailing-bits', 'chat', lineBytes(twin), lineBytes(tailed.line), twinFields);

  // --- Превью ----------------------------------------------------------------------------------------------------

  const { counter: shot, nonce: shotNonce, image, shortImage, lastNonce } = inputs.preview;
  const preview = await sealPreview(six.preview, room, alice.member, six.g, shot, hex(shotNonce), hex(image));
  vector(
    'preview-6',
    'preview',
    { person: 'alice', generation: 'generation-6-continued', counter: shot, nonce: shotNonce, image },
    { bytes: toHex(preview) },
  );
  const previewWith = { person: 'alice', key: toHex(six.preview) };
  const lastPreview = await sealPreview(
    lastOne.preview,
    room,
    alice.member,
    LAST,
    1,
    hex(lastNonce),
    hex(shortImage),
  );
  const lastGiven = { person: 'alice', generation: 'generation-fffffffe-continued' };
  vector(
    'preview-fffffffe',
    'preview',
    { ...lastGiven, counter: 1, nonce: lastNonce, image: shortImage },
    { bytes: toHex(lastPreview) },
  );
  /** Сообщение §10.2 с любыми числами и любой картинкой, верно запечатанное. */
  const previewLayout = async (g: number, counter: number, picture: Bytes) => {
    const head = concat(u32(g), u32(counter));
    const aad = concat(label('csk1 preview'), room, alice.member, head);
    return concat(head, hex(shotNonce), await aesGcmSeal(six.preview, hex(shotNonce), picture, aad));
  };
  const picture = hex(image);
  const largest = sequence(14_964);
  for (const [name, bytes, good, fields] of [
    ['preview-extra-byte', concat(preview, EXTRA), preview, check],
    ['preview-one-byte-short', preview.slice(0, -1), preview, check],
    ['preview-shorter-than-header-and-tag', preview.slice(0, 35), preview, parse],
    ['preview-changed-counter', patch(preview, 4, u32(shot + 1)), preview, check],
    ['preview-changed-g', patch(preview, 0, u32(7)), preview, check],
    ['preview-g-0', await previewLayout(0, shot, picture), await previewLayout(1, shot, picture), parse],
    [
      'preview-g-ffffffff',
      await previewLayout(NEVER, shot, picture),
      await previewLayout(LAST, shot, picture),
      parse,
    ],
    ['preview-counter-0', await previewLayout(6, 0, picture), await previewLayout(6, 1, picture), parse],
    [
      'preview-empty-image',
      await previewLayout(6, shot, NOTHING),
      await previewLayout(6, shot, EXTRA),
      parse,
    ],
    [
      'preview-15001-bytes',
      await previewLayout(6, shot, concat(largest, EXTRA)),
      await previewLayout(6, shot, largest),
      parse,
    ],
  ] as [string, Bytes, Bytes, Fields][])
    reject(name, 'preview', bytes, good, { ...previewWith, ...fields });
  const byBobToo = { ...previewWith, person: 'bob', ...check };
  reject('preview-of-another-row', 'preview', preview, preview, byBobToo, previewWith);
  accept('preview-15000-bytes', 'preview', await previewLayout(6, shot, largest), {
    ...previewWith,
    length: largest.length,
  });

  // --- Файлы -----------------------------------------------------------------------------------------------------

  const { file: given } = inputs;
  const fileKey = hex(given.key);
  const CHUNK = 65_536;
  const mostContent = 104_832_000;
  /** Ступени, посчитанные второй раз: таблица, а не поиск. */
  const steps = [1024];
  while (steps.at(-1)! < mostContent) steps.push(Math.ceil((steps.at(-1)! * 21) / 20));
  const contentOf = (size: number) =>
    Math.min(
      steps.find((step) => step >= size)!,
      mostContent,
    );
  const onServer = (content: number) => content + 16 * Math.ceil(content / CHUNK);
  const sizes = [0, 1024, 1025, 65_535, 65_536, 65_537, 5 * 1024 * 1024, mostContent - 1, mostContent];
  vector(
    'file-steps',
    'file-steps',
    { first: 12, sizes },
    {
      steps: steps.slice(0, 12),
      content: sizes.map(contentOf),
      sealed: sizes.map((size) => onServer(contentOf(size))),
    },
  );

  /** Кусок с любыми полями: функция модуля неверного не соберёт. */
  interface ChunkChanges {
    index?: number;
    last?: number;
    key?: Bytes;
    id?: string;
    room?: Bytes;
  }
  const fileChunk = (plain: Bytes, { index = 0, last = 1, ...of }: ChunkChanges = {}) =>
    aesGcmSeal(
      of.key ?? fileKey,
      concat(new Uint8Array(7), u32(index), u8(last)),
      plain,
      concat(label('csk1 file'), of.room ?? room, uuidToBytes(of.id ?? given.id)!),
    );
  for (const size of given.sizes) {
    const content = patch(new Uint8Array(contentOf(size)), 0, sequence(size));
    const count = Math.ceil(content.length / CHUNK);
    const chunks: Bytes[] = [];
    for (let index = 0; index < count; index++) {
      const plain = content.slice(index * CHUNK, (index + 1) * CHUNK);
      chunks.push(await fileChunk(plain, { index, last: index === count - 1 ? 1 : 0 }));
    }
    const sealed = concat(...chunks);
    vector(
      `file-${size}-bytes`,
      'file',
      // Байт файла с номером `i` — `i mod 256`.
      { file: given.id, key: given.key, size },
      {
        content: content.length,
        sealed: sealed.length,
        tags: chunks.map((chunk) => toHex(chunk.slice(-16))),
        sha256: toHex(await sha256(sealed)),
        bytes: count === 1 ? toHex(sealed) : null,
      },
    );
  }

  const small = sequence(40);
  const goodFile = await fileChunk(small);
  const fileOf = { file: given.id, key: given.key, size: 10 };
  for (const [name, bytes, fields = {}, restored = {}] of [
    ['file-last-chunk-not-marked', await fileChunk(small, { last: 0 })],
    ['file-chunk-index-1', await fileChunk(small, { index: 1 })],
    ['file-one-byte-short', goodFile.slice(0, -1)],
    ['file-extra-byte', concat(goodFile, EXTRA)],
    ['file-changed-ciphertext', flip(goodFile)],
    ['file-bare-tag', await fileChunk(NOTHING)],
    ['file-of-another-room', await fileChunk(small, { room: foreignRoom })],
    ['file-of-another-id', goodFile, { file: given.otherId }, { file: given.id }],
    ['file-of-another-key', goodFile, { key: given.otherKey }, { key: given.key }],
    ['file-shorter-than-named', goodFile, { size: 41 }, { size: 40 }],
  ] as [string, Bytes, Fields?, Fields?][])
    reject(name, 'file', bytes, goodFile, { ...fileOf, ...fields, ...check }, restored);
  accept('file-bytes-after-the-size-are-cut', 'file', goodFile, { ...fileOf, length: 10 });
  accept('file-of-one-byte', 'file', await fileChunk(small.slice(0, 1)), { ...fileOf, size: 1, length: 1 });

  const noteOf = (name: Bytes, { high = 0, size = given.sizes[2]! }: { high?: number; size?: number } = {}) =>
    concat(u8(0x01), uuidToBytes(given.id)!, fileKey, u32(high), u32(size), name);
  const fileName = new TextEncoder().encode(given.name);
  const goodNote = noteOf(fileName);
  vector(
    'file-note',
    'file-note',
    { file: given.id, key: given.key, size: given.sizes[2]!, name: given.name },
    { bytes: toHex(goodNote) },
  );
  const letters = (length: number): Bytes => new Uint8Array(length).fill(0x61);
  for (const [name, bytes, whole = goodNote] of [
    ['file-note-without-name', noteOf(NOTHING)],
    ['file-note-one-byte-short-of-size', goodNote.slice(0, 56)],
    ['file-note-name-1025-bytes', noteOf(letters(1025)), noteOf(letters(1024))],
    ['file-note-name-not-utf8', noteOf(Uint8Array.of(0x61, 0xff))],
    ['file-note-size-over-the-limit', noteOf(fileName, { size: mostContent + 1 })],
    ['file-note-size-over-32-bits', noteOf(fileName, { high: 1 })],
  ] as [string, Bytes, Bytes?][])
    reject(name, 'file-note', bytes, whole, parse);
  accept('file-note-name-1024-bytes', 'file-note', noteOf(letters(1024)));
  accept('file-note-largest-size', 'file-note', noteOf(fileName, { size: mostContent }));

  // --- ask -------------------------------------------------------------------------------------------------------

  const nonce = hex(inputs.ask.nonce);
  const between = { requester: 'dave', responder: 'alice' };
  const askHead = { room, requester: dave.member, responder: alice.member, nonce };
  const askVector = (name: string, kind: number, wants: Json[], bytes: Bytes) =>
    vector(name, 'ask', { ...between, nonce: toHex(nonce), kind, wants }, { bytes: toHex(bytes) });
  for (const [name, wants] of [
    ['ask-chat', inputs.ask.chat],
    ['ask-chat-both-sides-of-80', inputs.ask.chatBothSides],
  ] as const) {
    const ids = wants.map((want) => ('message' in want ? chatKeys.get(want.message)!.id : hex(want.id)));
    const { bytes } = buildAsk({ ...askHead, what: 1, wants: ids.sort(compare) });
    askVector(name, 1, wants, bytes);
    if (name === 'ask-chat') {
      reject('ask-extra-byte', 'ask', concat(bytes, EXTRA), bytes, parse);
      reject('ask-one-byte-short', 'ask', bytes.slice(0, -1), bytes, parse);
    }
  }
  for (const [name, wants] of [
    ['ask-board', inputs.ask.board],
    ['ask-board-both-sides-of-80', inputs.ask.boardBothSides],
  ] as const) {
    const pairs = wants.map(({ author, g }) => ({ author: byName(author).member, g }));
    askVector(name, 2, wants, buildAsk({ ...askHead, what: 2, wants: pairs }).bytes);
  }
  const askLayout = (what: number, wants: Bytes[], inRoom = room) =>
    concat(prefix(0x21, inRoom), dave.member, alice.member, nonce, u8(what), u8(wants.length), ...wants);
  // Имя сообщения — любые 16 байт: здесь им служат строки участников, лежащие по обе стороны от старшего бита.
  const singleAsk = askLayout(1, [row(1)]);
  const ids = (count: number) => times(count, row);
  const want = (member: Bytes, g: number) => concat(member, u32(g));
  const [wantAlice, wantCarol] = [want(alice.member, 6), want(carol.member, 1)];
  const singleBoardAsk = askLayout(2, [wantAlice]);
  const pairs = (count: number) => times(count, (i) => want(row(i), 1));
  const wantRows = (members: Bytes[]) => members.map((member) => want(member, 1));
  for (const [name, bytes, good] of [
    ['ask-foreign-room', askLayout(1, [row(1)], foreignRoom), singleAsk],
    ['ask-no-ids', askLayout(1, []), singleAsk],
    ['ask-129-ids', askLayout(1, ids(129)), askLayout(1, ids(128))],
    ['ask-ids-unsorted', askLayout(1, [row(2), row(1)]), askLayout(1, [row(1), row(2)])],
    ['ask-ids-in-signed-order', askLayout(1, signedRows), askLayout(1, unsignedRows)],
    ['ask-id-repeated', askLayout(1, [row(1), row(1)]), singleAsk],
    ['ask-chat-with-pairs', askLayout(1, [wantAlice]), singleBoardAsk],
    ['ask-what-00', askLayout(0, [row(1)]), singleAsk],
    ['ask-what-03', askLayout(3, [row(1)]), singleAsk],
    ['ask-board-no-pairs', askLayout(2, []), singleBoardAsk],
    ['ask-board-129-pairs', askLayout(2, pairs(129)), askLayout(2, pairs(128))],
    [
      'ask-board-authors-unsorted',
      askLayout(2, [wantCarol, wantAlice]),
      askLayout(2, [wantAlice, wantCarol]),
    ],
    [
      'ask-board-authors-in-signed-order',
      askLayout(2, wantRows(signedRows)),
      askLayout(2, wantRows(unsignedRows)),
    ],
    [
      'ask-board-generations-unsorted',
      askLayout(2, [want(alice.member, 7), wantAlice]),
      askLayout(2, [wantAlice, want(alice.member, 7)]),
    ],
    [
      'ask-board-generations-in-signed-order',
      askLayout(2, [want(alice.member, HIGH), wantAlice]),
      askLayout(2, [wantAlice, want(alice.member, HIGH)]),
    ],
    ['ask-board-pair-repeated', askLayout(2, [wantAlice, wantAlice]), singleBoardAsk],
    ['ask-board-g-0', askLayout(2, [want(alice.member, 0)]), askLayout(2, [want(alice.member, 1)])],
    [
      'ask-board-g-ffffffff',
      askLayout(2, [want(alice.member, NEVER)]),
      askLayout(2, [want(alice.member, LAST)]),
    ],
  ] as [string, Bytes, Bytes][])
    reject(name, 'ask', bytes, good, parse);
  const spread = times(128, (i) => wide(i, 128));
  accept('ask-128-ids', 'ask', askLayout(1, spread));
  accept('ask-board-128-pairs', 'ask', askLayout(2, wantRows(spread)));

  // --- hist ------------------------------------------------------------------------------------------------------

  const toDave = { responder: 'alice', requester: 'dave' };
  const histPair = await pair(alice, dave);
  const histHead = { room, responder: alice.member, requester: dave.member, nonce };
  const histIv = hex(inputs.hist.iv);
  const histVector = async (name: string, entries: Json[], hist: Awaited<ReturnType<typeof buildHist>>) => {
    const [from, to] = [alice.card.helloId, dave.card.helloId];
    const sealKey = await histBoxKey(histPair, await sha256(hist.body), from, to);
    const iv = toHex(hist.box.slice(0, 12));
    vector(
      name,
      'hist',
      { ...toDave, nonce: toHex(nonce), kind: hist.what, entries, iv },
      { sealKey: toHex(sealKey), bytes: toHex(hist.bytes) },
    );
  };
  for (const [name, entries, iv] of [
    ['hist-chat', inputs.hist.chat, histIv],
    ['hist-chat-both-sides-of-80', inputs.hist.chatBothSides, hex(inputs.hist.chatBothSidesIv)],
  ] as const) {
    const records: MessageKey[] = entries.map((given) =>
      'message' in given
        ? chatKeys.get(given.message)!
        : { id: hex(given.id), helloId: byName(given.author).card.helloId, key: hex(given.key) },
    );
    records.sort((a, b) => compare(a.id, b.id));
    const hist = await buildHist(histPair, { ...histHead, what: 1 }, alice.card, dave.card, records, iv);
    await histVector(name, entries, hist);
    if (name === 'hist-chat') {
      const { bytes } = hist;
      const [parsed, checked] = [
        { ...toDave, ...parse },
        { ...toDave, ...check },
      ];
      reject('hist-extra-byte', 'hist', concat(bytes, EXTRA), bytes, parsed);
      reject('hist-one-byte-short', 'hist', bytes.slice(0, -1), bytes, parsed);
      reject('hist-corrupted-box', 'hist', flip(bytes, bytes.length * 8 - 1), bytes, checked);
      reject('hist-moved-under-another-nonce', 'hist', flip(bytes, 53 * 8), bytes, checked);
      const elsewhere = patch(bytes, 37, bob.member);
      const toBobInstead = { ...checked, requester: 'bob' };
      reject('hist-moved-to-another-requester', 'hist', elsewhere, bytes, toBobInstead, toDave);
    }
  }
  for (const [name, entries, iv] of [
    ['hist-board', inputs.hist.board, hex(inputs.hist.boardIv)],
    ['hist-board-both-sides-of-80', inputs.hist.boardBothSides, hex(inputs.hist.boardBothSidesIv)],
  ] as const) {
    const records = entries.map(({ author, e, until, key }): BoardKey => {
      const { member, card } = byName(author);
      return { author: member, helloId: card.helloId, e, until, key: hex(key) };
    });
    const hist = await buildHist(histPair, { ...histHead, what: 2 }, alice.card, dave.card, records, iv);
    await histVector(name, entries, hist);
  }
  /** Запись чата: 80 байт. */
  const named = (id: Bytes) => concat(id, sequence(32), sequence(32, 99));
  /** Запись доски: 88 байт. */
  const entry = (member: Bytes, e: number, until = e) =>
    concat(member, sequence(32), u32(e), u32(until), sequence(32, 99));
  /** Ответ §10.4 с любыми записями, верно запечатанный. */
  const histLayout = async (
    what: number,
    entries: Bytes[],
    changes: { count?: number; room?: Bytes; iv?: Bytes } = {},
  ) => {
    const body = concat(
      prefix(0x22, changes.room ?? room),
      alice.member,
      dave.member,
      nonce,
      u8(what),
      u8(changes.count ?? entries.length),
    );
    const key = await histBoxKey(histPair, await sha256(body), alice.card.helloId, dave.card.helloId);
    const own = changes.iv ?? histIv;
    return concat(body, own, await aesGcmSeal(key, own, concat(...entries)));
  };
  const [first1, second1] = [named(row(1)), named(row(2))];
  const singleHist = await histLayout(1, [first1]);
  const bothHist = await histLayout(1, [first1, second1]);
  const [five5, carol1] = [entry(alice.member, 5), entry(carol.member, 1)];
  const singleBoard = await histLayout(2, [five5]);
  const records = (count: number) => times(count, (i) => named(row(i)));
  const boardOf = (members: Bytes[]) => members.map((member) => entry(member, 1));
  const twice = concat(row(1), sequence(32), sequence(32, 100));
  for (const [name, bytes, good, at] of [
    ['hist-foreign-room', await histLayout(1, [first1], { room: foreignRoom }), singleHist, parse],
    ['hist-129-entries', await histLayout(1, records(129)), await histLayout(1, records(128)), parse],
    ['hist-count-above-entries', await histLayout(1, [first1], { count: 2 }), singleHist, parse],
    ['hist-count-below-entries', await histLayout(1, [first1, second1], { count: 1 }), bothHist, parse],
    ['hist-what-00', await histLayout(0, [first1]), singleHist, parse],
    ['hist-what-03', await histLayout(3, [first1]), singleHist, parse],
    ['hist-chat-with-board-entries', await histLayout(1, [five5]), singleBoard, parse],
    ['hist-board-with-chat-entries', await histLayout(2, [first1]), singleHist, parse],
    ['hist-ids-unsorted', await histLayout(1, [second1, first1]), bothHist, check],
    [
      'hist-ids-in-signed-order',
      await histLayout(1, signedRows.map(named)),
      await histLayout(1, unsignedRows.map(named)),
      check,
    ],
    ['hist-id-repeated', await histLayout(1, [first1, twice]), singleHist, check],
    [
      'hist-board-authors-unsorted',
      await histLayout(2, [carol1, five5]),
      await histLayout(2, [five5, carol1]),
      check,
    ],
    [
      'hist-board-authors-in-signed-order',
      await histLayout(2, boardOf(signedRows)),
      await histLayout(2, boardOf(unsignedRows)),
      check,
    ],
    [
      'hist-board-generations-unsorted',
      await histLayout(2, [five5, entry(alice.member, 4)]),
      await histLayout(2, [entry(alice.member, 4), five5]),
      check,
    ],
    [
      'hist-board-generations-in-signed-order',
      await histLayout(2, [entry(alice.member, HIGH), five5]),
      await histLayout(2, [five5, entry(alice.member, HIGH)]),
      check,
    ],
    ['hist-board-entry-repeated', await histLayout(2, [five5, five5]), singleBoard, check],
    ['hist-board-until-above-e', await histLayout(2, [entry(alice.member, 5, 6)]), singleBoard, check],
    ['hist-board-until-below-e', await histLayout(2, [entry(alice.member, 5, 4)]), singleBoard, check],
    [
      'hist-board-e-0',
      await histLayout(2, [entry(alice.member, 0)]),
      await histLayout(2, [entry(alice.member, 1)]),
      { ...check, note: 'until is wrong too: until = e leaves it no other value' },
    ],
    [
      'hist-board-e-ffffffff',
      await histLayout(2, [entry(alice.member, NEVER)]),
      await histLayout(2, [entry(alice.member, LAST)]),
      { ...check, note: 'until is wrong too: until = e leaves it no other value' },
    ],
  ] as [string, Bytes, Bytes, Fields][])
    reject(name, 'hist', bytes, good, { ...toDave, ...at });
  const full = { ...toDave, entries: 128 };
  accept('hist-128-entries', 'hist', await histLayout(1, spread.map(named)), full);
  accept('hist-board-128-entries', 'hist', await histLayout(2, boardOf(spread)), full);
  for (const [name, what] of [
    ['hist-chat-empty', 1],
    ['hist-board-empty', 2],
  ] as const)
    accept(name, 'hist', await histLayout(what, [], { iv: hex(inputs.hist.emptyIv) }), {
      ...toDave,
      entries: 0,
    });

  for (const [name, responders] of [
    ['responder-rank', [alice, bob, carol]],
    ['responder-rank-both-sides-of-80', [alice, bob, carol, dave, erin, frank, grace, heidi]],
  ] as const) {
    const ranks = await Promise.all(responders.map(({ member }) => responderRank(nonce, member)));
    const order = responders
      .map((party, i) => ({ name: party.name, rank: ranks[i]! }))
      .sort((a, b) => compare(a.rank, b.rank));
    vector(
      name,
      'rank',
      { nonce: toHex(nonce), people: responders.map((party) => party.name) },
      {
        ranks: Object.fromEntries(responders.map((party, i) => [party.name, toHex(ranks[i]!)])),
        order: order.map((party) => party.name),
      },
    );
  }

  return { file: { version: 1, inputs, vectors, rejects, accepts }, repaired };
}
