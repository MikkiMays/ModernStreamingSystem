// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { hex } from '../cfe1/bytes';
import { sha256 } from './sha256';

const ascii = (text: string) => new TextEncoder().encode(text);

describe('SHA-256 без WebCrypto', () => {
  // FIPS 180-4, примеры NIST: один блок, два блока, пустой ввод, миллион «a».
  it.each([
    ['', 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855'],
    ['abc', 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad'],
    [
      'abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq',
      '248d6a61d20638b8e5c026930c3e6039a33ce45964ff2167f6ecedd419db06c1',
    ],
    [
      'abcdefghbcdefghicdefghijdefghijkefghijklfghijklmghijklmnhijklmnoijklmnopjklmnopqklmnopqrlmnopqrsmnopqrstnopqrstu',
      'cf5b16a778af8380036ce59e7b0492370b249b11e8f07a51afac45037afee9d1',
    ],
    ['a'.repeat(1_000_000), 'cdc76e5c9914fb9281a1c7e284d73e67f1809a48a497200e046d39ccc7112cd0'],
  ])('вектор %#', (text, expected) => {
    expect(hex(sha256(ascii(text)))).toBe(expected);
  });

  it('совпадает с WebCrypto на случайном вводе каждой длины от 0 до 200; ввод цел', async () => {
    for (let length = 0; length <= 200; length++) {
      const data = crypto.getRandomValues(new Uint8Array(length));
      const before = hex(data);
      expect(hex(sha256(data)), String(length)).toBe(
        hex(new Uint8Array(await crypto.subtle.digest('SHA-256', data))),
      );
      expect(hex(data)).toBe(before);
    }
  });

  it('окно в чужом буфере — только своё', () => {
    const wide = ascii('xxabcxx');
    expect(hex(sha256(wide.subarray(2, 5)))).toBe(hex(sha256(ascii('abc'))));
  });
});
