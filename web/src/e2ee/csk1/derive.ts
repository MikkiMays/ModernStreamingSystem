import { type Bytes, concat, equal, label, type Reader, u32, u8 } from './bytes';
import { hkdf, hkdfFrom, sha256 } from './prim';

/**
 * Выводы ключей CSK1 (`csk1-wire.md`, §1, §2, §4, §5.2, §10.4). Одна функция — одна формула спецификации.
 *
 * Области разведены метками: у каждого вывода своя, и ни одна не начало другой. Подпись не входит ни в один вывод:
 * её байты случайны, и ключ зависел бы от того, какую из верных подписей увидел получатель.
 */

/** Все метки протокола — только здесь: новая, записанная мимо списка, не прошла бы проверку на пересечение. */
export const LABEL = {
  linkProof: 'csk1 link proof',
  context: 'csk1 ctx',
  next: 'csk1 next',
  media: 'csk1 media',
  preview: 'csk1 preview',
  beat: 'csk1 beat',
  chat: 'csk1 chat',
  chatNext: 'csk1 chat next',
  chatKey: 'csk1 chat key',
  chatAad: 'csk1 chat aad',
  chatSignature: 'csk1 chat sig',
  chatMessage: 'csk1 chat message',
  chatId: 'csk1 chat id',
  file: 'csk1 file',
  board: 'csk1 board',
  box: 'csk1 box',
  histBox: 'csk1 hist box',
  responder: 'csk1 responder',
} as const;

export const LABELS: readonly string[] = Object.values(LABEL);

export const ROOM_BYTES = 16;
export const MEMBER_BYTES = 16;
export const HELLO_ID_BYTES = 32;
export const HID_BYTES = 16;
export const SECRET_BYTES = 32;
export const NONCE_BYTES = 16;
const HASH_BYTES = 32;
export const LINK_SECRET_BYTES = 16;

/**
 * Поле известной длины. Склейка перед хэшем однозначна, только пока у каждой части длина своя и постоянная, поэтому
 * сборка сверяет её всегда. Имя поля в ошибке есть, значения — нет.
 */
export function sized(bytes: Bytes, length: number, field: string): Bytes {
  if (bytes.length !== length) throw new RangeError(`csk1: ${field} must be ${length} bytes`);
  return bytes;
}

/** `0xFFFFFFFF` поколением не бывает: в поле `haveKey` запроса `need` это просьба о свежем (§1, §9.1). */
export const GENERATION_MAX = 0xfffffffe;

/** Поколение — от 1 до `0xFFFFFFFE`, в каком бы сообщении ни стояло (§1). `null` — разбору не хватило байтов. */
export function isGeneration(g: number | null): g is number {
  return g !== null && g >= 1 && g <= GENERATION_MAX;
}

/** Номер поколения в сообщении, которое собираем мы. */
export function generationNumber(g: number): Bytes {
  if (!isGeneration(g)) throw new RangeError('csk1: generation must be within 1 and 0xFFFFFFFE');
  return u32(g);
}

/** `PREFIX(t)` — «csk1», тип, номер встречи: 21 байт, начало каждого тела (§1). */
export function prefix(type: number, room: Bytes): Bytes {
  return concat(Uint8Array.of(0x63, 0x73, 0x6b, 0x31), u8(type), sized(room, ROOM_BYTES, 'room'));
}

/** Начинается ли тело с `PREFIX` этого типа и этой встречи (§1). Читатель остаётся сразу за ним. */
export function hasPrefix(reader: Reader, type: number, room: Bytes): boolean {
  const expected = prefix(type, room);
  const head = reader.take(expected.length);
  return head !== null && equal(head, expected);
}

/** `LK_γ` — ключ доказательства ссылки в карточке (§2); `k` — 16 байт секрета ссылки. */
export async function linkProofKey(k: Bytes, room: Bytes, gen: number): Promise<Bytes> {
  sized(k, LINK_SECRET_BYTES, 'link secret');
  return hkdf(k, sized(room, ROOM_BYTES, 'room').slice(), concat(label(LABEL.linkProof), u8(gen)));
}

/** Парный секрет `P(a, b)` (§2): неизвлекаемый ключ HKDF. */
export type PairKey = CryptoKey;

/**
 * `P(a, b)` — координата X точки ECDH, у обеих сторон одна (§2). Считается раз на пару и дальше живёт только
 * неизвлекаемым ключом: байты затираются сразу после импорта.
 */
export async function pairKey(ownEkPrivate: CryptoKey, peerEkPublic: CryptoKey): Promise<PairKey> {
  const { subtle } = globalThis.crypto;
  const shared = new Uint8Array(
    await subtle.deriveBits({ name: 'ECDH', public: peerEkPublic }, ownEkPrivate, 256),
  );
  try {
    return await subtle.importKey('raw', shared, 'HKDF', false, ['deriveBits']);
  } finally {
    wipe(shared);
  }
}

/** `ctx(A, g)` — соль всех выводов поколения: встреча, карточка отправителя, номер (§4). */
export async function generationContext(room: Bytes, helloId: Bytes, g: number): Promise<Bytes> {
  return sha256(
    concat(
      label(LABEL.context),
      sized(room, ROOM_BYTES, 'room'),
      sized(helloId, HELLO_ID_BYTES, 'helloId'),
      generationNumber(g),
    ),
  );
}

async function derive(secret: Bytes, ctx: Bytes, text: string): Promise<Bytes> {
  return hkdf(sized(secret, SECRET_BYTES, 'secret'), sized(ctx, HASH_BYTES, 'ctx'), label(text));
}

/**
 * `GS[g]` продолженного поколения из `GS[g−1]` (§4); `ctx` — нового поколения. Только вперёд: HKDF необратима, и
 * получивший `GS[g]` прежних секретов не узнаёт. На этом стоит правило «новичок не читает прошлого»; тестом
 * необратимость не доказать, поэтому любая правка этой формулы — вопрос к спецификации, а не к тестам.
 */
export function nextSecret(gsPrev: Bytes, ctx: Bytes): Promise<Bytes> {
  return derive(gsPrev, ctx, LABEL.next);
}

/** `K_send[g]` — ключ шифратора кадров CFE1 (§4, §12). */
export function mediaKey(gs: Bytes, ctx: Bytes): Promise<Bytes> {
  return derive(gs, ctx, LABEL.media);
}

/** `K_prev[g]` — превью показа экрана (§4, §10.2). */
export function previewKey(gs: Bytes, ctx: Bytes): Promise<Bytes> {
  return derive(gs, ctx, LABEL.preview);
}

/** `K_beat[g]` — отметка `beat` (§4, §10.5). */
export function beatKey(gs: Bytes, ctx: Bytes): Promise<Bytes> {
  return derive(gs, ctx, LABEL.beat);
}

/** `CC[g]` начала отрезка, `run(g) = g` (§4). */
export function chatChainStart(gs: Bytes, ctx: Bytes): Promise<Bytes> {
  return derive(gs, ctx, LABEL.chat);
}

/**
 * `CC[g]` продолжения, `run(g) < g` (§4): из прежнего звена цепочки, а не из `GS`. Поэтому историю чата можно отдать,
 * не отдавая прошлый звук и картинку.
 */
export function chatChainNext(ccPrev: Bytes, ctx: Bytes): Promise<Bytes> {
  return derive(ccPrev, ctx, LABEL.chatNext);
}

/** `CK[g]` — ключ сообщений чата автора (§4, §10.1). */
export function chatKey(cc: Bytes, ctx: Bytes): Promise<Bytes> {
  return derive(cc, ctx, LABEL.chatKey);
}

/** `BK[r]` — ключ доски отрезка: из секрета и `ctx` его первого поколения (§4, §10.3). */
export function boardKey(gsRun: Bytes, ctxRun: Bytes): Promise<Bytes> {
  return derive(gsRun, ctxRun, LABEL.board);
}

async function packetKey(
  pair: PairKey,
  text: string,
  bodyHash: Bytes,
  from: Bytes,
  to: Bytes,
): Promise<Bytes> {
  const info = concat(
    label(text),
    sized(from, HELLO_ID_BYTES, 'helloId'),
    sized(to, HELLO_ID_BYTES, 'helloId'),
  );
  return hkdfFrom(pair, sized(bodyHash, HASH_BYTES, 'body hash'), info);
}

/** `sealKey` пакета `key` (§5.2): одноразовый — своё тело, обе карточки и направление «отправитель → получатель». */
export function boxKey(pair: PairKey, bodyHash: Bytes, helloIdFrom: Bytes, helloIdTo: Bytes): Promise<Bytes> {
  return packetKey(pair, LABEL.box, bodyHash, helloIdFrom, helloIdTo);
}

/** `sealKey` ответа `hist` (§10.4): `Q` — отвечающий, `R` — просящий. */
export function histBoxKey(pair: PairKey, bodyHash: Bytes, helloIdQ: Bytes, helloIdR: Bytes): Promise<Bytes> {
  return packetKey(pair, LABEL.histBox, bodyHash, helloIdQ, helloIdR);
}

/** Место строки в очереди отвечающих на `ask`: просящий идёт по возрастанию этого хэша (§10.4). */
export async function responderRank(nonce: Bytes, member: Bytes): Promise<Bytes> {
  return sha256(
    concat(label(LABEL.responder), sized(nonce, NONCE_BYTES, 'nonce'), sized(member, MEMBER_BYTES, 'member')),
  );
}

/** Все ключи одного поколения отправителя (§4). Затирает их владелец: ответ модуля принадлежит вызывающему. */
export interface Generation {
  /** Встреча и `helloId` карточки отправителя, чьи это ключи: от них выведен `ctx` каждого ключа (§4). Не секрет. */
  readonly room: Bytes;
  readonly sender: Bytes;
  g: number;
  /** Номер первого поколения отрезка. */
  run: number;
  /** Секрет поколения `GS[g]`. */
  gs: Bytes;
  /** Звено цепочки чата `CC[g]`. */
  cc: Bytes;
  /** Ключ доски отрезка `BK[run]`. */
  bk: Bytes;
  media: Bytes;
  preview: Bytes;
  beat: Bytes;
  chat: Bytes;
}

/** Своё поколение: им шифруют, его продолжают и раздают. `origin` — пометка от ошибки, а не секрет. */
export interface OwnGeneration extends Generation {
  readonly origin: 'own';
}

/** Чужое поколение, полученное пакетом или выводом вперёд: им только открывают. */
export interface ReceivedGeneration extends Generation {
  readonly origin: 'received';
}

type Origin = 'own' | 'received';
type Chain = Pick<Generation, 'room' | 'sender' | 'g' | 'run' | 'gs' | 'cc' | 'bk'>;

/** Стереть секреты, которые дальше не нужны: свои копии и промежуточные выводы, но не память вызывающего. */
export function wipe(...secrets: Bytes[]): void {
  for (const secret of secrets) secret.fill(0);
}

/**
 * Одни нули — так выглядит затёртый секрет, и другого смысла у них в поколении нет: пакет с нулевым секретом не
 * принимается (`generationFromBox`). Ключ из нулей посчитал бы всякий, кто знает встречу, карточку и номер, а с виду он
 * был бы обычным.
 */
const isZero = (secret: Bytes) => equal(secret, new Uint8Array(secret.length));

/**
 * Секреты вызывающего ещё целы. Правило одно у функций, которые из секрета поколения выводят, запечатывают им или его
 * ключом либо отдают их: затёртый — ошибка вызывающего, `RangeError` до первого ожидания. У открывающих такой проверки
 * нет: они не бросают, какие бы байты ни пришли.
 */
function refuseWiped(what: 'generation secret' | 'key', ...secrets: Bytes[]): void {
  if (secrets.some(isZero)) throw new RangeError(`csk1: ${what} is wiped`);
}

/** Все три секрета поколения: из каждого выводится свой ключ, и пакет продолженного несёт их все. */
export function assertUnwiped({ gs, cc, bk }: Pick<Generation, 'gs' | 'cc' | 'bk'>): void {
  refuseWiped('generation secret', gs, cc, bk);
}

/** То же об отдельном ключе: чата, превью, отметки, содержимого. */
export function assertUnwipedKey(key: Bytes): void {
  refuseWiped('key', key);
}

/**
 * Несколько выводов разом. Не удался один — вышедшие рядом с ним затираются, и бросается первая ошибка: иначе они
 * остались бы в памяти, а стереть их было бы некому.
 */
async function together<T extends Promise<Bytes>[]>(...work: [...T]): Promise<{ [K in keyof T]: Bytes }> {
  const settled: PromiseSettledResult<Bytes>[] = await Promise.allSettled(work);
  const ready = settled.flatMap((it) => (it.status === 'fulfilled' ? [it.value] : []));
  const failed = settled.find((it) => it.status === 'rejected');
  if (!failed) return ready as { [K in keyof T]: Bytes };
  wipe(...ready);
  throw failed.reason;
}

/**
 * Ключи поколения из его секретов. Секреты копируются: затереть один объект — не испортить соседний. `room` и `sender`
 * приходят уже своими копиями, снятыми до первого ожидания: перемена чужого массива на ходу дала бы поколению имя, от
 * которого его ключи не выведены.
 */
async function complete<O extends Origin>(
  { room, sender, g, run, gs, cc, bk }: Chain,
  ctx: Bytes,
  origin: O,
): Promise<Generation & { readonly origin: O }> {
  const [media, preview, beat, chat] = await together(
    mediaKey(gs, ctx),
    previewKey(gs, ctx),
    beatKey(gs, ctx),
    chatKey(cc, ctx),
  );
  const secrets = { gs: gs.slice(), cc: cc.slice(), bk: bk.slice() };
  return { origin, room, sender, g, run, ...secrets, media, preview, beat, chat };
}

async function start<O extends Origin>(room: Bytes, helloId: Bytes, g: number, secret: Bytes, origin: O) {
  const own = { room: room.slice(), sender: helloId.slice() };
  const gs = secret.slice();
  const derived: Bytes[] = [];
  try {
    const ctx = await generationContext(own.room, own.sender, g);
    const [cc, bk] = await together(chatChainStart(gs, ctx), boardKey(gs, ctx));
    derived.push(cc, bk);
    return await complete({ ...own, g, run: g, gs, cc, bk }, ctx, origin);
  } finally {
    wipe(gs, ...derived);
  }
}

/**
 * Свежее поколение, с него начинается отрезок (§4): `run = g`; `gs` — 32 случайных байта, приходят параметром. Одни
 * нули — `RangeError`: это затёртый секрет, а не случайный.
 */
export async function freshGeneration(
  room: Bytes,
  helloId: Bytes,
  g: number,
  gs: Bytes,
): Promise<OwnGeneration> {
  refuseWiped('generation secret', gs);
  return start(room, helloId, g, gs, 'own');
}

/**
 * Вперёд по отрезку до поколения `g`; ключи промежуточных поколений не считаются — их никто не спрашивал. Чьё
 * поколение и вправе ли вызывающий его выводить, решают `continuedGeneration` и `advanceGeneration`.
 */
export async function forward<O extends Origin>(
  from: Generation & { readonly origin: O },
  g: number,
): Promise<Generation & { readonly origin: O }> {
  const { run, origin } = from;
  const own = { room: from.room.slice(), sender: from.sender.slice() };
  // Копии: `from` остаётся вызывающему, и стереть его он вправе, не дожидаясь ответа; каждое пройденное звено
  // затирается.
  let [gs, cc] = [from.gs.slice(), from.cc.slice()];
  const bk = from.bk.slice();
  try {
    let ctx: Bytes | null = null;
    for (let at = from.g + 1; at <= g; at++) {
      ctx = await generationContext(own.room, own.sender, at);
      const next = await together(nextSecret(gs, ctx), chatChainNext(cc, ctx));
      wipe(gs, cc);
      [gs, cc] = next;
    }
    if (!ctx) throw new RangeError('csk1: generations only grow');
    return await complete({ ...own, g, run, gs, cc, bk }, ctx, origin);
  } finally {
    wipe(gs, cc, bk);
  }
}

/**
 * Продолженное поколение (§4): номер следующий; встреча, отправитель, отрезок и ключ доски прежние. Продолжает
 * отправитель только своё: чужое — ошибка вызывающего, `TypeError`; затёртое — тоже, `RangeError`.
 */
export async function continuedGeneration(prev: OwnGeneration): Promise<OwnGeneration> {
  if (prev.origin !== 'own') throw new TypeError('csk1: only an own generation is continued');
  assertUnwiped(prev);
  return forward(prev, prev.g + 1);
}

/**
 * Поколение из открытого пакета (§5.2): `GS` в 32 байта при `run = g`, `GS ‖ CC ‖ BK` в 96 — при `run < g`. Длина не
 * своего вида — `null`: иначе пакет свежего поколения сошёл бы за продолженное с чужими ключами чата и доски.
 *
 * `null` и тогда, когда хоть один секрет — одни нули. Ключи из нулей посчитал бы всякий, кто знает встречу, карточку и
 * номер, а поколение казалось бы обычным. Честный отправитель такого не пришлёт: его не соберёт `sealBox`. Зато нули
 * внутри модуля значат одно — «затёрто».
 *
 * `plain` остаётся вызывающему, он его и затирает.
 */
export async function generationFromBox(
  room: Bytes,
  helloId: Bytes,
  g: number,
  run: number,
  plain: Bytes,
): Promise<ReceivedGeneration | null> {
  if (run < 1 || run > g) return null;
  if (run === g) {
    if (plain.length !== SECRET_BYTES || isZero(plain)) return null;
    return start(room, helloId, g, plain, 'received');
  }
  if (plain.length !== 3 * SECRET_BYTES) return null;
  const part = (i: number) => plain.subarray(i * SECRET_BYTES, (i + 1) * SECRET_BYTES);
  const [gs, cc, bk] = [part(0), part(1), part(2)];
  if ([gs, cc, bk].some(isZero)) return null;
  const own = { room: room.slice(), sender: helloId.slice() };
  const chain = { ...own, g, run, gs, cc, bk };
  return complete(chain, await generationContext(own.room, own.sender, g), 'received');
}
