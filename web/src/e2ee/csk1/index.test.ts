// @vitest-environment node
import { describe, expect, it } from 'vitest';
import * as csk1 from './index';
import * as prim from './prim';

describe('экспорт модуля', () => {
  it('тестовых импортов ключей наружу нет, хотя в prim.ts они есть', () => {
    const forTests = Object.keys(prim).filter((name) => name.startsWith('importTest'));
    expect(forTests.sort()).toEqual(['importTestEcdhPair', 'importTestSignPair']);
    for (const name of forTests) expect(csk1).not.toHaveProperty(name);
  });

  it('наружу — ровно этот перечень: новое имя в нём — решение, а не случайность', () => {
    expect(Object.keys(csk1).sort()).toEqual(
      [
        ...['bytesToUuid', 'compare', 'equal', 'fromBase64Url', 'toBase64Url', 'uuidToBytes'],
        ...['generateEcdhPair', 'generateSignPair'],
        ...['linkProofKey', 'pairKey', 'responderRank', 'freshGeneration', 'continuedGeneration'],
        ...['laterChatLink', 'chatLinkKey'],
        ...['readLinkSecret', 'writeLinkSecret'],
        ...['acceptCard', 'acceptProfile', 'buildCard', 'buildProfile', 'cardName', 'cardProves'],
        ...['unverifiedCardIds'],
        ...['acceptKey', 'advanceGeneration', 'buildKey', 'openBox', 'parseKey', 'sealBox', 'verifyKey'],
        ...['BOX_CONTINUED_BYTES', 'BOX_FRESH_BYTES', 'LIST_MAX'],
        ...['buildNeed', 'FRESH', 'parseNeed'],
        ...['beatAuthentic', 'buildBeat', 'parseBeat'],
        ...['ENVELOPE_MAX_BYTES', 'PAYLOAD_MAX_BYTES', 'openChat', 'readEnvelope', 'sealChat'],
        ...['chatMessageId', 'chatMessageKey'],
        ...['buildFileNote', 'readFileNote', 'contentSize', 'sealedSize', 'sealFileChunk', 'openFile'],
        ...['FILE_CHUNK_BYTES', 'FILE_MAX_BYTES'],
        ...['openPreview', 'readPreview', 'sealPreview'],
        ...['buildAsk', 'buildHist', 'openHist', 'parseAsk', 'parseHist', 'WHAT_BOARD', 'WHAT_CHAT'],
      ].sort(),
    );
  });
});
