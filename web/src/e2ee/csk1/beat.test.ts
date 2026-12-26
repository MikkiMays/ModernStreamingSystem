// @vitest-environment node
import { createHmac } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { beatAuthentic, buildBeat, parseBeat } from './beat';
import { type Bytes, concat, u32, u8 } from './bytes';
import { flip, hex, property, ROOM, sequence, toHex } from './test-kit';

const MEMBER = sequence(16, 0x20);
const KEY = sequence(32, 0x80);

/** Раскладка §10.5, записанная второй раз; метка — первые 16 байт HMAC. */
function layout(changes: Partial<{ type: number; room: Bytes; g: number; chatSeq: number }> = {}): Bytes {
  const field = { type: 0x30, room: ROOM, g: 6, chatSeq: 41, ...changes };
  const head = concat(hex('63736b31'), u8(field.type), field.room, MEMBER, u32(field.g), u32(field.chatSeq));
  return concat(head, Uint8Array.from(createHmac('sha256', KEY).update(head).digest().subarray(0, 16)));
}

// Упавшая проверка не оставляет перехват WebCrypto следующим.
afterEach(() => vi.restoreAllMocks());

describe('отметка `beat` (§10.5)', () => {
  it('раскладка — 61 байт; разобранное — то же, что собранное; подлинна', async () => {
    const beat = await buildBeat(ROOM, MEMBER, 6, 41, KEY);
    expect(beat.bytes).toHaveLength(61);
    expect(toHex(beat.bytes)).toBe(toHex(layout()));
    expect(parseBeat(beat.bytes, ROOM)).toEqual(beat);
    expect(await beatAuthentic(beat, KEY)).toBe(true);
  });

  it('затёртым ключом отметку не собрать — RangeError, и метка не посчитана', async () => {
    const imported = vi.spyOn(crypto.subtle, 'importKey');
    await expect(buildBeat(ROOM, MEMBER, 6, 41, new Uint8Array(32))).rejects.toThrow(
      new RangeError('csk1: key is wiped'),
    );
    expect(imported).not.toHaveBeenCalled();
  });

  it('chatSeq = 0 — автор ещё ничего не писал', async () => {
    const beat = parseBeat((await buildBeat(ROOM, MEMBER, 1, 0, KEY)).bytes, ROOM)!;
    expect(beat.chatSeq).toBe(0);
    expect(await beatAuthentic(beat, KEY)).toBe(true);
  });

  it('чужой ключ, изменённый chatSeq, поколение, строка и метка — не подлинна', async () => {
    const { bytes } = await buildBeat(ROOM, MEMBER, 6, 41, KEY);
    const beat = parseBeat(bytes, ROOM)!;
    expect(await beatAuthentic(beat, flip(KEY, 255))).toBe(false);
    // Строка — с байта 21, поколение — с 37, chatSeq — с 41, метка — с 45 по 60.
    for (const byte of [21, 36, 37, 40, 41, 44, 45, 60]) {
      const forged = parseBeat(flip(bytes, byte * 8 + 6), ROOM)!;
      expect(forged).not.toBeNull();
      expect(await beatAuthentic(forged, KEY)).toBe(false);
    }
  });

  it('поколение — от 1 до 0xFFFFFFFE: наибольшее принято, 0xFFFFFFFF — null, а у сборки RangeError', async () => {
    const last = await buildBeat(ROOM, MEMBER, 0xfffffffe, 41, KEY);
    expect(parseBeat(last.bytes, ROOM)).toEqual(last);
    expect(parseBeat(layout({ g: 0xffffffff }), ROOM)).toBeNull();
    await expect(buildBeat(ROOM, MEMBER, 0xffffffff, 41, KEY)).rejects.toThrow(RangeError);
  });

  it('отказ: чужой тип и ROOM, поколение 0, лишний байт, любая неполная длина', () => {
    expect(parseBeat(layout(), ROOM)).not.toBeNull();
    expect(parseBeat(layout({ type: 0x31 }), ROOM)).toBeNull();
    expect(parseBeat(layout({ room: flip(ROOM) }), ROOM)).toBeNull();
    expect(parseBeat(layout({ g: 0 }), ROOM)).toBeNull();
    expect(parseBeat(concat(layout(), hex('00')), ROOM)).toBeNull();
    for (let length = 0; length < 61; length++) expect(parseBeat(layout().slice(0, length), ROOM)).toBeNull();
  });

  it('неверный вход сборки — RangeError', async () => {
    await expect(buildBeat(sequence(15), MEMBER, 1, 0, KEY)).rejects.toThrow(RangeError);
    await expect(buildBeat(ROOM, sequence(15), 1, 0, KEY)).rejects.toThrow(RangeError);
    await expect(buildBeat(ROOM, MEMBER, 0, 0, KEY)).rejects.toThrow(RangeError);
    await expect(buildBeat(ROOM, MEMBER, 1, 2 ** 32, KEY)).rejects.toThrow(RangeError);
    await expect(buildBeat(ROOM, MEMBER, 1, 0, sequence(16))).rejects.toThrow(RangeError);
  });

  it('кодирование однозначно: parse(build(x)) = x, build(parse(b)) = b', () =>
    property(40, async (random) => {
      const value = {
        member: random.bytes(16),
        g: random.int(1, 0xfffffffe),
        chatSeq: random.int(0, 0xffffffff),
      };
      const built = await buildBeat(ROOM, value.member, value.g, value.chatSeq, KEY);
      const { member, g, chatSeq } = parseBeat(built.bytes, ROOM)!;
      expect({ member, g, chatSeq }).toEqual(value);
      expect(toHex((await buildBeat(ROOM, member, g, chatSeq, KEY)).bytes)).toBe(toHex(built.bytes));
    }));
});
