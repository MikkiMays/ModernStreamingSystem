// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { readLinkSecret, writeLinkSecret } from './link';
import { hex, property, sequence, toHex } from './test-kit';

const K = 'TGluay1zZWNyZXQtay0xNg';
const SECRET = hex('4c696e6b2d7365637265742d6b2d3136');

describe('секрет ссылки в адресе (§2)', () => {
  it('22 знака — 16 байт; без `kg` поколение 0, с ним — 1…255', () => {
    expect(readLinkSecret(K, null)).toEqual({ k: SECRET, gen: 0 });
    expect(readLinkSecret(K, '1')).toEqual({ k: SECRET, gen: 1 });
    expect(readLinkSecret(K, '10')).toEqual({ k: SECRET, gen: 10 });
    expect(readLinkSecret(K, '255')).toEqual({ k: SECRET, gen: 255 });
  });

  it('запись — та же, что прочтётся; поколение 0 не пишется', () => {
    expect(writeLinkSecret(SECRET, 0)).toEqual({ k: K, kg: null });
    expect(writeLinkSecret(SECRET, 255)).toEqual({ k: K, kg: '255' });
  });

  it.each([
    ['21 знак', K.slice(0, -1)],
    ['23 знака', `${K}A`],
    ['24 знака — 18 байт', `${K}AA`],
    ['ненулевые лишние биты последнего знака', `${K.slice(0, -1)}h`],
    ['знак `+`', `+${K.slice(1)}`],
    ['знак `/`', `/${K.slice(1)}`],
    ['дополнение', `${K}==`],
    ['пробел внутри', `${K.slice(0, 10)} ${K.slice(11)}`],
    ['перевод строки в конце', `${K}\n`],
    ['пусто', ''],
  ])('`k` — null: %s', (_, k) => {
    expect(readLinkSecret(k, null)).toBeNull();
    expect(readLinkSecret(k, '1')).toBeNull();
  });

  it.each([
    ...['0', '00', '01', '001', '256', '999', '1000', '-1', '+1', ' 1', '1 ', '1\n', ''],
    ...['1.0', '1e1', '0x1', 'a', '\u0661', '\uff11'],
  ])('`kg` = %j — null: у поколения одна запись', (kg) => {
    expect(readLinkSecret(K, kg)).toBeNull();
  });

  it('не строка — null, а не исключение', () => {
    for (const wrong of [5, undefined, null, {}, [K]] as unknown as string[])
      expect(readLinkSecret(wrong, null)).toBeNull();
    for (const wrong of [1, undefined, {}, ['1']] as unknown as string[])
      expect(readLinkSecret(K, wrong)).toBeNull();
  });

  it('неверный вход записи — RangeError', () => {
    for (const [k, gen] of [
      [sequence(15), 0],
      [sequence(17), 0],
      [SECRET, 256],
      [SECRET, -1],
      [SECRET, 1.5],
    ] as const)
      expect(() => writeLinkSecret(k, gen)).toThrow(RangeError);
  });

  it('туда и обратно; любая другая строка той же длины — либо отказ, либо другой секрет', () =>
    property(300, (random) => {
      const [k, gen] = [random.bytes(16), random.int(0, 255)];
      const written = writeLinkSecret(k, gen);
      expect(written.k).toMatch(/^[A-Za-z0-9_-]{22}$/);
      expect(readLinkSecret(written.k, written.kg)).toEqual({ k, gen });
      const at = random.int(0, 21);
      const sign = random.pick([...'ABCabc019-_+/= \n']);
      const other = written.k.slice(0, at) + sign + written.k.slice(at + 1);
      const read = readLinkSecret(other, written.kg);
      if (other !== written.k && read) expect(toHex(read.k)).not.toBe(toHex(k));
    }));
});
