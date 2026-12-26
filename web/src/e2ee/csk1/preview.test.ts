// @vitest-environment node
import { createCipheriv } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { type Bytes, concat, label, u32 } from './bytes';
import { openPreview, readPreview, sealPreview } from './preview';
import { aesGcmSeal } from './prim';
import { flip, hex, patch, property, ROOM, sequence, toHex } from './test-kit';

const MEMBER = sequence(16, 0x20);
const KEY = sequence(32, 0x80);
const NONCE = sequence(12, 0xe0);
const IMAGE = sequence(100, 3);

const seal = () => sealPreview(KEY, ROOM, MEMBER, 6, 9, NONCE, IMAGE);
const open = (bytes: Parameters<typeof openPreview>[3], key = KEY, room = ROOM, member = MEMBER) =>
  openPreview(key, room, member, bytes);

// Упавшая проверка не оставляет перехват WebCrypto следующим.
afterEach(() => vi.restoreAllMocks());

describe('превью показа экрана (§10.2)', () => {
  it('раскладка: g, counter, nonce, шифртекст с меткой', async () => {
    const cipher = createCipheriv('aes-256-gcm', KEY, NONCE);
    cipher.setAAD(concat(label('csk1 preview'), ROOM, MEMBER, u32(6), u32(9)));
    const sealed = Buffer.concat([cipher.update(IMAGE), cipher.final(), cipher.getAuthTag()]);
    expect(toHex(await seal())).toBe(toHex(concat(u32(6), u32(9), NONCE, Uint8Array.from(sealed))));
  });

  it('затёртым ключом не запечатать — RangeError, и ничего не зашифровано', async () => {
    const imported = vi.spyOn(crypto.subtle, 'importKey');
    await expect(sealPreview(new Uint8Array(32), ROOM, MEMBER, 6, 9, NONCE, IMAGE)).rejects.toThrow(
      new RangeError('csk1: key is wiped'),
    );
    expect(imported).not.toHaveBeenCalled();
  });

  it('без ключа видны поколение и счётчик; с ключом — картинка', async () => {
    const bytes = await seal();
    expect(readPreview(bytes)).toEqual({ g: 6, counter: 9 });
    expect(toHex((await open(bytes))!)).toBe(toHex(IMAGE));
  });

  it('другой counter, g, nonce, строка, встреча и ключ — null', async () => {
    const bytes = await seal();
    expect(await open(patch(bytes, 4, u32(10)))).toBeNull();
    expect(await open(patch(bytes, 0, u32(7)))).toBeNull();
    expect(await open(flip(bytes, 64))).toBeNull();
    expect(await open(bytes, KEY, ROOM, flip(MEMBER))).toBeNull();
    expect(await open(bytes, KEY, flip(ROOM))).toBeNull();
    expect(await open(bytes, flip(KEY))).toBeNull();
  });

  it('лишний байт, на байт короче, испорченный шифртекст — null', async () => {
    const bytes = await seal();
    expect(await open(concat(bytes, hex('00')))).toBeNull();
    expect(await open(bytes.slice(0, -1))).toBeNull();
    expect(await open(flip(bytes, 20 * 8))).toBeNull();
    expect(await open(flip(bytes, bytes.length * 8 - 1))).toBeNull();
  });

  /** Сообщение §10.2 с любыми числами и любой картинкой, верно запечатанное: отвергнуть его может только предел. */
  const layout = async (g: number, counter: number, image: Bytes) => {
    const head = concat(u32(g), u32(counter));
    return concat(
      head,
      NONCE,
      await aesGcmSeal(KEY, NONCE, image, concat(label('csk1 preview'), ROOM, MEMBER, head)),
    );
  };

  it('пределы: counter с 1, картинка от 1 байта, сообщение не больше 15 000 байт', async () => {
    for (const [counter, length] of [
      [1, 1],
      [0xffffffff, 1],
      [1, 14_964],
    ] as const) {
      const image = sequence(length, 9);
      const bytes = await sealPreview(KEY, ROOM, MEMBER, 0xfffffffe, counter, NONCE, image);
      expect(bytes).toHaveLength(36 + length);
      expect(toHex(bytes)).toBe(toHex(await layout(0xfffffffe, counter, image)));
      expect(toHex((await open(bytes))!)).toBe(toHex(image));
    }
  });

  it.each<[string, number, number, number]>([
    ['поколение 0', 0, 1, 1],
    ['поколение 0xFFFFFFFF', 0xffffffff, 1, 1],
    ['counter = 0', 6, 0, 1],
    ['пустая картинка', 6, 1, 0],
    ['сообщение в 15 001 байт', 6, 1, 14_965],
  ])('отказ до расшифровки: %s — и RangeError у сборки', async (_, g, counter, length) => {
    const image = sequence(length, 9);
    const bytes = await layout(g, counter, image);
    const decrypt = vi.spyOn(crypto.subtle, 'decrypt');
    expect(readPreview(bytes)).toBeNull();
    expect(await open(bytes)).toBeNull();
    expect(decrypt).not.toHaveBeenCalled();
    decrypt.mockRestore();
    await expect(sealPreview(KEY, ROOM, MEMBER, g, counter, NONCE, image)).rejects.toThrow(RangeError);
  });

  it('короче заголовка с меткой и поколение 0 — null у обоих', async () => {
    const bytes = await seal();
    for (let length = 0; length < 37; length++) {
      expect(readPreview(bytes.slice(0, length))).toBeNull();
      expect(await open(bytes.slice(0, length))).toBeNull();
    }
    expect(readPreview(patch(bytes, 0, u32(0)))).toBeNull();
    expect(await open(patch(bytes, 0, u32(0)))).toBeNull();
  });

  it('неверный вход сборки — RangeError', async () => {
    await expect(sealPreview(KEY, ROOM, MEMBER, 1, 1, NONCE, IMAGE)).resolves.toHaveLength(136);
    await expect(sealPreview(KEY, sequence(15), MEMBER, 1, 1, NONCE, IMAGE)).rejects.toThrow(RangeError);
    await expect(sealPreview(KEY, ROOM, sequence(15), 1, 1, NONCE, IMAGE)).rejects.toThrow(RangeError);
    await expect(sealPreview(KEY, ROOM, MEMBER, 0, 1, NONCE, IMAGE)).rejects.toThrow(RangeError);
    await expect(sealPreview(KEY, ROOM, MEMBER, 0xffffffff, 1, NONCE, IMAGE)).rejects.toThrow(RangeError);
    await expect(sealPreview(KEY, ROOM, MEMBER, 1, 2 ** 32, NONCE, IMAGE)).rejects.toThrow(RangeError);
    await expect(sealPreview(KEY, ROOM, MEMBER, 1, 1, sequence(16), IMAGE)).rejects.toThrow(RangeError);
    await expect(sealPreview(sequence(16), ROOM, MEMBER, 1, 1, NONCE, IMAGE)).rejects.toThrow(RangeError);
  });

  it('открывается то, что запечатано; испорченный бит — отказ', () =>
    property(30, async (random) => {
      const [g, counter] = [random.int(1, 0xfffffffe), random.int(1, 0xffffffff)];
      const image = random.bytes(random.int(1, 300));
      const bytes = await sealPreview(KEY, ROOM, MEMBER, g, counter, random.bytes(12), image);
      expect(readPreview(bytes)).toEqual({ g, counter });
      expect(toHex((await open(bytes))!)).toBe(toHex(image));
      expect(await open(flip(bytes, random.int(0, bytes.length * 8 - 1)))).toBeNull();
    }));
});
