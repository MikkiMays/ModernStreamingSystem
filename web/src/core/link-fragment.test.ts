// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { readLinkSecret } from '../e2ee/csk1/link';
import { property, type Random } from '../e2ee/csk1/test-kit';
import { freshLinkSecret, linkFragment } from './link-fragment';

const K = 'TGluay1zZWNyZXQtay0xNg';
const INVITE = 'a'.repeat(43);

/** Записи без `&`: `k` и `kg` — ровно то, что стоит в адресе. */
const RECORDS: [name: string, k: string, kg: string | null, valid: boolean][] = [
  ['без поколения', K, null, true],
  ['поколение 1', K, '1', true],
  ['поколение 10', K, '10', true],
  ['поколение 255', K, '255', true],
  ['`kg=0`', K, '0', false],
  ['`kg=256`', K, '256', false],
  ['`kg` с ведущим нулём', K, '01', false],
  ['`kg` из четырёх цифр', K, '1000', false],
  ['`kg` пуст', K, '', false],
  ['`kg` со знаком', K, '+1', false],
  ['`kg` не десятичный', K, '0x1', false],
  ['`kg` чужими цифрами', K, '\u0661', false],
  ['`k` — 21 знак', K.slice(0, -1), null, false],
  ['`k` — 23 знака', `${K}A`, null, false],
  ['`k` пуст', '', null, false],
  ['ненулевые хвостовые биты', `${K.slice(0, -1)}h`, null, false],
  ['знак `%` на месте', `${K.slice(0, 10)}%${K.slice(11)}`, null, false],
  ['процентная запись верного знака', `%54${K.slice(1)}`, null, false],
  ['процентная запись, 22 знака', `%54${K.slice(3)}`, null, false],
  ['знак обычного base64', `+${K.slice(1)}`, null, false],
  ['дополнение', `${K}==`, null, false],
  ['дополнение вместо последнего знака', `${K.slice(0, -1)}=`, null, false],
  ['пробел', `${K.slice(0, 10)} ${K.slice(11)}`, null, false],
];
const write = (k: string, kg: string | null) => `k=${k}${kg === null ? '' : `&kg=${kg}`}`;

describe('секрет ссылки во фрагменте адреса', () => {
  it.each(RECORDS)('%s', (_, k, kg, valid) => {
    const secret = valid ? { k, kg } : null;
    expect(linkFragment(`#invite=${INVITE}&${write(k, kg)}`)).toEqual(secret);
    expect(linkFragment(write(k, kg))).toEqual(secret);
  });

  it('порядок пар любой, незнакомые не мешают, решётка необязательна', () => {
    const secret = { k: K, kg: '7' };
    for (const hash of [
      `#invite=${INVITE}&k=${K}&kg=7`,
      `#kg=7&k=${K}&invite=${INVITE}`,
      `invite=${INVITE}&kg=7&k=${K}`,
      `#utm=x&k=${K}&K=1&ka&&=&%6B=2&kg=7&sound=%D0%B0`,
    ])
      expect(linkFragment(hash), hash).toEqual(secret);
  });

  it.each([
    ['пусто', ''],
    ['одна решётка', '#'],
    ['секрета нет', `#invite=${INVITE}`],
    ['`k` дважды, одинаковые', `#k=${K}&k=${K}`],
    ['`k` дважды, второй без значения', `#k=${K}&k`],
    ['`k` без значения', '#k'],
    ['`kg` дважды', `#k=${K}&kg=1&kg=1`],
    ['`kg` без значения', `#k=${K}&kg`],
    ['поколение без секрета', '#kg=1'],
    ['имя в процентах — чужое имя', `#%6B=${K}`],
    ['вторая решётка — часть имени', `##k=${K}`],
    ['`;` пар не делит', `#invite=${INVITE};k=${K}`],
  ])('секрета нет: %s', (_, hash) => {
    expect(linkFragment(hash)).toBeNull();
  });

  /**
   * Правило записи одно, а кода два: продукт не вправе звать модуль ключей. Разойдись они — человек вошёл бы «со
   * ссылкой», которую сеанс ключей ссылкой не считает.
   */
  it('согласие с модулем ключей: на таблице и на 2 000 случайных записей', async () => {
    const seen = { accepted: 0, refused: 0 };
    const agree = (k: string, kg: string | null) => {
      const accepted = readLinkSecret(k, kg) !== null;
      expect(linkFragment(`#${write(k, kg)}`), write(k, kg)).toEqual(accepted ? { k, kg } : null);
      seen[accepted ? 'accepted' : 'refused']++;
    };
    for (const [, k, kg, valid] of RECORDS) {
      expect(readLinkSecret(k, kg) !== null).toBe(valid);
      agree(k, kg);
    }
    const signs = [...'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_'];
    const text = ({ int, pick }: Random, from: string[], length: number) =>
      Array.from({ length }, () => (int(0, 60) ? pick(from) : pick([...'+/=% #.\n']))).join('');
    await property(2000, (random) => {
      const { int, pick } = random;
      const k =
        text(random, signs, pick([22, 22, 22, 22, 21, 23, int(0, 30)]) - 1) + pick([...'AQgwAQgwh_9']);
      const kg = pick([null, null, String(int(0, 300)), text(random, [...'0123456789'], int(0, 4))]);
      agree(k, kg);
    });
    expect(seen.accepted).toBeGreaterThan(200);
    expect(seen.refused).toBeGreaterThan(200);
  });
});

describe('новый секрет ссылки', () => {
  it('каждый раз свой, поколения 0; оба разбора читают из него одни и те же 16 байт', () => {
    const fresh = Array.from({ length: 200 }, freshLinkSecret);
    expect(new Set(fresh.map(({ k }) => k)).size).toBe(200);
    for (const secret of fresh) {
      expect(secret.kg).toBeNull();
      expect(linkFragment(`#invite=${INVITE}&k=${secret.k}`)).toEqual(secret);
      const read = readLinkSecret(secret.k, secret.kg);
      expect(read?.gen).toBe(0);
      expect(btoa(String.fromCharCode(...read!.k)).replace(/=+$/, '')).toBe(
        secret.k.replaceAll('-', '+').replaceAll('_', '/'),
      );
    }
    // Случайны все байты, а не часть: ни один знак записи не стоит на месте у всех.
    for (let i = 0; i < 22; i++) expect(new Set(fresh.map(({ k }) => k[i])).size).toBeGreaterThan(1);
  });
});
