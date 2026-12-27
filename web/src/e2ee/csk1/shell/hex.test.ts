// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { fromHex, toHex } from './hex';

describe('шестнадцатеричная запись', () => {
  it('туда и обратно — те же байты и та же строка', () => {
    const all = Uint8Array.from({ length: 256 }, (_, i) => i);
    const text = toHex(all);
    expect(text).toHaveLength(512);
    expect(text.slice(0, 8)).toBe('00010203');
    expect(text.slice(-4)).toBe('feff');
    expect(fromHex(text)).toEqual(all);
    expect(toHex(fromHex('00a0ff7f')!)).toBe('00a0ff7f');
    expect(fromHex('')).toEqual(new Uint8Array(0));
  });

  it.each(['0', 'abc', 'AB', 'aB', '0g', ' 00', '00 ', '0x00', '00\n', '٠٠'])(
    'не запись: %j — null',
    (text) => {
      expect(fromHex(text)).toBeNull();
    },
  );
});
