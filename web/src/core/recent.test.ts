import { beforeEach, expect, it, vi } from 'vitest';
import type { Admission } from '../api/types';
import { getRecent, noteRow, ownRows, recentMeetings, rememberMeeting, removeRecent } from './recent';
beforeEach(() => {
  sessionStorage.clear();
  vi.restoreAllMocks();
});
it('stores only the five most recently visited rooms and never retains chat bodies', () => {
  for (let i = 0; i < 8; i++) {
    vi.spyOn(Date, 'now').mockReturnValue(1000 + i);
    rememberMeeting({
      roomId: `room-${i}`,
      credential: 'credential',
      snapshot: {
        createdAt: 500,
        messages: [{ text: 'private' }],
        gartic: { secret: 'secret-drawing-prompt' },
        chess: { moves: ['large-game-history'] },
      },
    } as unknown as Admission);
  }
  expect(recentMeetings().map((r) => r.roomId)).toEqual(['room-7', 'room-6', 'room-5', 'room-4', 'room-3']);
  expect(Object.keys(sessionStorage).filter((k) => k.startsWith('cord:session:'))).toHaveLength(5);
  expect(JSON.stringify(sessionStorage)).not.toContain('private');
  expect(JSON.stringify(sessionStorage)).not.toContain('secret-drawing-prompt');
  expect(JSON.stringify(sessionStorage)).not.toContain('large-game-history');
  vi.spyOn(Date, 'now').mockReturnValue(2000);
  rememberMeeting(getRecent('room-3')!);
  expect(recentMeetings()[0]?.roomId).toBe('room-3');
});

const row = (n: number) => `${String(n).padStart(8, '0')}-0000-4000-8000-000000000000`;
const own = (n: number, card = n) => ({ id: row(n), hello: String(card).padStart(64, '0') });

it('свои строки вкладки: у каждой встречи свои, с карточкой, от старых к новым, шестнадцать последних; уходят вместе с пропуском', () => {
  expect(ownRows('room', row(0))).toEqual([]);
  noteRow('room', own(1));
  noteRow('other', own(2));
  noteRow('room', own(3));
  expect([ownRows('room', row(0)), ownRows('other', row(0))]).toEqual([[own(1), own(3)], [own(2)]]);
  expect(ownRows('room', row(3))).toEqual([own(1)]);
  // Та же строка под новой карточкой — последняя, и карточка у неё последняя.
  noteRow('room', own(1, 7));
  expect(ownRows('room', row(0))).toEqual([own(3), own(1, 7)]);
  for (let n = 10; n < 41; n++) noteRow('room', own(n));
  expect(ownRows('room', row(0))).toEqual(Array.from({ length: 16 }, (_, at) => own(25 + at)));
  removeRecent('room');
  expect([ownRows('room', row(0)), ownRows('other', row(0))]).toEqual([[], [own(2)]]);
});

it.each([
  ['не JSON', '[', []],
  ['не список', '{"0":"x"}', []],
  [
    'чужое среди своих',
    JSON.stringify([
      ...[7, null, 'x', row(1), [row(2)], { id: row(3) }, { hello: own(3).hello }],
      ...[{ ...own(4), id: `${row(4)} ` }, { ...own(5), hello: 'x' }, own(6), own(6)],
    ]),
    [own(6)],
  ],
])('записанное испорчено (%s) — берётся только то, что похоже на строку и карточку', (_, kept, former) => {
  noteRow('room', own(9));
  sessionStorage.setItem(Object.keys(sessionStorage)[0]!, kept);
  expect(ownRows('room', row(0))).toEqual(former);
  noteRow('room', own(10));
  expect(ownRows('room', row(0))).toEqual([...former, own(10)]);
});

it('хранилища нет или оно полно — чат живёт без прежних строк', () => {
  noteRow('room', own(1));
  const full = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
    throw new DOMException('full', 'QuotaExceededError');
  });
  noteRow('room', own(2));
  expect(ownRows('room', row(0))).toEqual([own(1)]);
  full.mockRestore();
  vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
    throw new DOMException('denied', 'SecurityError');
  });
  expect(ownRows('room', row(0))).toEqual([]);
});
