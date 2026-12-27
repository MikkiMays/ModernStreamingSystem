// @vitest-environment node
import { beforeEach, expect, it, vi } from 'vitest';
import { hex } from '../cfe1/bytes';
import { remember, resetMarks } from './marks';
import { sha256 } from './sha256';

vi.mock('./sha256', { spy: true });
beforeEach(resetMarks);

it('в хеш идёт соль страницы вместе с ключом; после — ни того ни другого', () => {
  const seen: string[] = [];
  const inputs: Uint8Array[] = [];
  vi.mocked(sha256).mockImplementation((input) => {
    seen.push(hex(input));
    inputs.push(input);
    return new Uint8Array(32).fill(seen.length);
  });
  const key = new Uint8Array(32).fill(7);
  for (let i = 0; i < 2; i++) expect(remember(key)).toBe(true);
  resetMarks();
  remember(key);
  const salts = seen.map((one) => {
    expect(one.slice(64)).toBe(hex(key));
    return one.slice(0, 64);
  });
  expect(salts[1]).toBe(salts[0]);
  expect(salts[2]).not.toBe(salts[0]);
  for (const input of inputs) expect(hex(input)).toMatch(/^0+$/);
  expect(key[0]).toBe(7);
});

it('метка — не один байт: ключи, чьи хеши разошлись только потом, — разные', () => {
  const hashes = [0, 1, 0].map((last) => {
    const hash = new Uint8Array(32);
    hash[15] = last;
    return hash;
  });
  vi.mocked(sha256).mockImplementation(() => hashes.shift()!);
  expect([1, 2, 3].map((fill) => remember(new Uint8Array(32).fill(fill)))).toEqual([true, true, false]);
});
