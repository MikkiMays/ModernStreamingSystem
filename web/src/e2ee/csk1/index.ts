/**
 * CSK1 — ключи отправителей сквозного шифрования (`csk1-wire.md`, редакция 6): примитивы, форматы сообщений и выводы
 * ключей.
 *
 * Модуль — чистые функции от байтов к байтам: без сети, без DOM, без таймеров и без состояния встречи. Кому выдавать
 * ключ, сколько он живёт и когда просить новый (§6–§9) — не здесь. Случайность (`iv`, `nonce`, секрет поколения)
 * приходит параметром, поэтому ответы закреплены эталонными векторами (`vectors/csk1-v1.json`, §14); случайны сами
 * только подписи и новые пары ключей.
 *
 * Память вызывающего остаётся его: модуль её не затирает и после первого ожидания не читает — всё нужное дальше
 * скопировано до него. Стереть поколение можно сразу после вызова, не дожидаясь ответа (`memory.test.ts`).
 */
export { type Bytes, bytesToUuid, compare, equal, fromBase64Url, toBase64Url, uuidToBytes } from './bytes';
export { type EcdhPair, generateEcdhPair, generateSignPair, type SignPair } from './prim';
export {
  continuedGeneration,
  freshGeneration,
  type Generation,
  linkProofKey,
  type OwnGeneration,
  pairKey,
  type PairKey,
  type ReceivedGeneration,
  responderRank,
} from './derive';
export { readLinkSecret, writeLinkSecret } from './link';
export {
  acceptCard,
  acceptProfile,
  buildCard,
  buildProfile,
  type Card,
  type CardCore,
  cardName,
  cardProves,
  type Profile,
  unverifiedCardIds,
} from './card';
export {
  acceptKey,
  advanceGeneration,
  BOX_CONTINUED_BYTES,
  BOX_FRESH_BYTES,
  buildKey,
  type KeyMessage,
  LIST_MAX,
  openBox,
  parseKey,
  sealBox,
  type SignedKey,
  verifyKey,
} from './key';
export { buildNeed, FRESH, type Need, parseNeed } from './need';
export { type Beat, beatAuthentic, buildBeat, parseBeat } from './beat';
export {
  type ChatMessage,
  chatMessageId,
  chatMessageKey,
  ENVELOPE_MAX_BYTES,
  openChat,
  PAYLOAD_MAX_BYTES,
  readEnvelope,
  sealChat,
} from './chat';
export {
  buildFileNote,
  contentSize,
  FILE_CHUNK_BYTES,
  FILE_MAX_BYTES,
  type FileNote,
  type FilePlace,
  openFile,
  readFileNote,
  sealedSize,
  sealFileChunk,
} from './file';
export { type ChatLink, chatLinkKey, laterChatLink } from './chat-link';
export { openPreview, readPreview, sealPreview } from './preview';
export {
  type Ask,
  type BoardKey,
  type BoardWant,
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
