import { describe, expect, it } from 'vitest';
import type { Admission } from '../api/types';
import { noteName } from './meeting-mode';
import { cleanName, nameFor } from './participant-name';

describe('имя, каким его увидят другие (cleanName) — по правилам ядра (`Names.clean`)', () => {
  it.each([
    ['пробелы по краям и подряд', '  Анна   Мария ', 'Анна Мария'],
    ['перевёрнутый текст', 'счёт\u202efdp', 'счётfdp'],
    ['невидимые внутри', 'А\u200bн\u00adн\u2060а\ufeff', 'Анна'],
    ['управляющие', 'Ан\u0007на\n', 'Анна'],
    ['составные знаки — одной записью', 'Андрей'.normalize('NFD'), 'Андрей'],
    ['половина эмодзи', 'Анна\ud83d', 'Анна'],
    ['ровно сорок', 'я'.repeat(40), 'я'.repeat(40)],
    ['длиннее сорока', 'я'.repeat(41), 'я'.repeat(40)],
    ['эмодзи на границе не рвётся', 'я'.repeat(39) + '😀', 'я'.repeat(39)],
    ['обрезано по пробелу', 'я'.repeat(39) + ' яя', 'я'.repeat(39)],
  ])('%s', (_, typed, clean) => expect(cleanName(typed)).toBe(clean));

  it.each([
    ['пустое', ''],
    ['пробелы', ' \u00a0 '],
    ['невидимое', '\u200b\u2060'],
  ])('%s — запасное, как на экране входа', (_, typed) => expect(cleanName(typed)).toBe('Участник'));
});

describe('своё имя во встрече (nameFor)', () => {
  const pass = (roomId: string, name: string | null) =>
    ({
      ...{ roomId, participantId: 'me' },
      snapshot: {
        participants: [{ id: 'other', name: 'Борис' }, ...(name === null ? [] : [{ id: 'me', name }])],
      },
    }) as unknown as Admission;

  it('набранное человеком — и когда сервер назвал строку иначе', () => {
    noteName('typed', ' Анна ');
    expect(nameFor(pass('typed', 'Борис (директор)'))).toBe('Анна');
  });

  it('имя дала служба Telegram — оно: прежнее набранное забыто', () => {
    noteName('told', 'Анна');
    noteName('told', null);
    expect(nameFor(pass('told', 'Анна из беседы'))).toBe('Анна из беседы');
  });

  it('о встрече ничего не известно — имя строки, а без строки — запасное', () => {
    expect(nameFor(pass('unknown', 'Анна'))).toBe('Анна');
    expect(nameFor(pass('unknown', null))).toBe('Участник');
  });
});
