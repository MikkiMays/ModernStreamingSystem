import { describe, expect, it } from 'vitest';
import type { Admission } from '../api/types';
import { encrypted } from './meeting-encryption';

/** Пропуск, у которого в снимке ядра режим шифрования ровно такой. Что пришло мимо контракта — тоже случай. */
const admission = (snapshot: object) => ({ snapshot }) as unknown as Pick<Admission, 'snapshot'>;

describe('шифрованная ли встреча — по снимку пропуска', () => {
  it.each([
    ['число — шифрованная', { e2ee: 1 }, true],
    ['ноль — тоже число: режим назван', { e2ee: 0 }, true],
    ['поля нет — открытая', {}, false],
    ['null — открытая', { e2ee: null }, false],
    ['строка — не слово ядра о режиме', { e2ee: '1' }, false],
  ])('%s', (_, snapshot, expected) => {
    expect(encrypted(admission(snapshot))).toBe(expected);
  });
});
