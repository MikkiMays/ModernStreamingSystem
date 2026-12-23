import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Admission } from '../api/types';
import {
  RECENT_MAX,
  RECENT_MS,
  askable,
  clearRecent,
  fetchPresence,
  forgetRecent,
  listRecent,
  markEnded,
  recordVisit,
} from './recent-meetings';
import { rememberMeeting } from './recent';
import { markAccountEntry, unmarkAccountEntry } from './account-entries';

const admission = (roomId: string, extra: Partial<Admission['snapshot']> = {}, owner = false) =>
  ({
    roomId,
    credential: `${roomId}-member.secret`,
    participantId: `${roomId}-member`,
    inviteUrl: null,
    recoverySeconds: 30,
    snapshot: {
      id: roomId,
      title: `Встреча ${roomId}`,
      code: '123456789',
      closedAt: null,
      participants: [{ id: `${roomId}-member`, name: 'Я', owner }],
      ...extra,
    },
  }) as unknown as Admission;

describe('недавние встречи на устройстве (R148)', () => {
  beforeEach(() => localStorage.clear());
  afterEach(() => vi.useRealTimers());

  it('вход кладёт встречу наверх, повторный — поднимает её, а не дублирует', () => {
    recordVisit(admission('a'), 1000);
    recordVisit(admission('b'), 2000);
    recordVisit(admission('a', { title: 'Новое название' }), 3000);
    expect(listRecent(3000).map((entry) => [entry.roomId, entry.title])).toEqual([
      ['a', 'Новое название'],
      ['b', 'Встреча b'],
    ]);
  });

  it('создатель остаётся создателем, даже если поздний снимок этого не сказал', () => {
    recordVisit(admission('a', {}, true), 1000);
    recordVisit(admission('a'), 2000);
    expect(listRecent(2000)[0]!.creator).toBe(true);
  });

  it('за неделю помнит все встречи, а не последние пять; сотня — предохранитель', () => {
    for (let index = 1; index <= 30; index++) recordVisit(admission(`r${index}`), index * 1000);
    expect(listRecent(31_000)).toHaveLength(30);
    for (let index = 31; index <= RECENT_MAX + 1; index++) recordVisit(admission(`r${index}`), index * 1000);
    expect(listRecent(200_000)).toHaveLength(RECENT_MAX);
    expect(localStorage.getItem('cord:recent:v1')).not.toContain('"r1-member.secret"');
  });

  it('встреча живёт неделю с последнего захода — потом уходит целиком, и с диска', () => {
    expect(RECENT_MS).toBe(7 * 24 * 60 * 60 * 1000);
    recordVisit(admission('a'), 1000);
    recordVisit(admission('b'), 5000);
    expect(listRecent(1000 + RECENT_MS - 1).map((entry) => entry.roomId)).toEqual(['b', 'a']);
    expect(listRecent(1000 + RECENT_MS - 1)[1]!.credential).toBe('a-member.secret');
    expect(listRecent(1000 + RECENT_MS).map((entry) => entry.roomId)).toEqual(['b']);
    // Пропуск стёрт и в хранилище, а не только в том, что вернули.
    expect(localStorage.getItem('cord:recent:v1')).not.toContain('a-member.secret');
    expect(listRecent(5000 + RECENT_MS)).toEqual([]);
  });

  it('повторный заход продлевает неделю', () => {
    recordVisit(admission('a'), 1000);
    recordVisit(admission('a'), 1000 + RECENT_MS - 10);
    expect(listRecent(1000 + RECENT_MS + 10).map((entry) => entry.roomId)).toEqual(['a']);
  });

  it('удалённая в ядре остаётся строкой истории, но без пропуска, и о ней больше не спрашивают', async () => {
    const now = Date.now();
    recordVisit(admission('gone'), now - 2000);
    recordVisit(admission('live'), now - 1000);
    const ask = vi.spyOn(globalThis, 'fetch').mockImplementation(
      async () =>
        new Response(
          JSON.stringify([
            { roomId: 'gone', state: 'gone', people: 0, title: null, code: null },
            { roomId: 'live', state: 'live', people: 2, title: 'Идёт', code: '1' },
          ]),
          { headers: { 'Content-Type': 'application/json' } },
        ),
    );
    await fetchPresence(listRecent(now));
    expect(listRecent(now).map((entry) => [entry.roomId, !!entry.credential, !!entry.closedAt])).toEqual([
      ['live', true, false],
      ['gone', false, true],
    ]);
    expect(localStorage.getItem('cord:recent:v1')).not.toContain('gone-member.secret');
    expect(askable(listRecent(now)).map((entry) => entry.roomId)).toEqual(['live']);
    ask.mockRestore();
  });

  it('ядру — не больше двадцати за раз, самые свежие', () => {
    for (let index = 1; index <= 25; index++) recordVisit(admission(`r${index}`), index * 1000);
    const asked = askable(listRecent(26_000));
    expect(asked).toHaveLength(20);
    expect(asked[0]!.roomId).toBe('r25');
  });

  it('«уже закончилась» при попытке вернуться — строка помечается завершённой', () => {
    recordVisit(admission('a'), 1000);
    markEnded('a', 2000);
    expect(listRecent(2000)[0]).toMatchObject({ roomId: 'a', closedAt: 2000, lastAt: 1000 });
  });

  it('завершённая встреча помечена, удалённую и весь список можно убрать', () => {
    // «Убрать» пишет по часам устройства — и срок считает от них же: время здесь настоящее.
    const now = Date.now();
    recordVisit(admission('a', { closedAt: now - 2000 }), now - 1000);
    recordVisit(admission('b'), now);
    expect(listRecent(now).find((entry) => entry.roomId === 'a')!.closedAt).toBe(now - 2000);
    forgetRecent('a');
    expect(listRecent(now).map((entry) => entry.roomId)).toEqual(['b']);
    clearRecent();
    expect(listRecent(now)).toEqual([]);
  });

  /*
    Шаг 6 (решение 19, Review Focus 1): встреча, в которую вошли из аккаунта Telegram, в «Недавние» устройства не
    пишется — ни входом, ни правкой во встрече, ни выходом: её пропуск — аккаунта, и на чужом компьютере после
    «Выйти» он остался бы на диске. Допуск вкладки (`cord:session:`) — пишется: перезагрузка возвращает во встречу.
  */
  it('accountEntryStaysOutOfRecents: допуск встречи, вошедшей из аккаунта, в cord:recent:v1 не пишется', () => {
    sessionStorage.clear();
    recordVisit(admission('device'), 1000);
    markAccountEntry('account', { room: 'account' });
    recordVisit(admission('account'), 2000);
    rememberMeeting(admission('account'));
    expect(listRecent(2000).map((entry) => entry.roomId)).toEqual(['device']);
    expect(localStorage.getItem('cord:recent:v1')).not.toContain('account-member.secret');
    expect(sessionStorage.getItem('cord:session:account')).toContain('account-member.secret');
    // Та же встреча, открытая потом с устройства (отметку снял вход не из аккаунта), — снова в «Недавних».
    unmarkAccountEntry('account');
    recordVisit(admission('account'), 3000);
    expect(listRecent(3000).map((entry) => entry.roomId)).toEqual(['account', 'device']);
    sessionStorage.clear();
  });

  it('чужой профиль и битая запись — пустой список, а не ошибка', () => {
    recordVisit(admission('a'), 1000);
    const saved = JSON.parse(localStorage.getItem('cord:recent:v1')!);
    localStorage.setItem('cord:recent:v1', JSON.stringify({ ...saved, profile: 'чужой' }));
    expect(listRecent(1000)).toEqual([]);
    localStorage.setItem('cord:recent:v1', '{не json');
    expect(listRecent(1000)).toEqual([]);
  });
});
