import { describe, expect, it } from 'vitest';
import type { SavedRoom } from './favorite-groups';
import type { AccountPlace, AccountRoom } from './telegram-account';
import { destinationOf, mergeShelves } from './account-shelf';

/*
  Общая полка вошедшего (решение 23): встречи устройства (избранное на профиле) и аккаунта (служба) одним списком без
  повторов. Встреча на обеих — одна строка и вход аккаунтом, кроме «на устройстве создатель, в аккаунте нет» — тогда
  устройством. Порядок — закреплённые, затем по последнему входу.
*/
const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const device = (n: number, extra: Partial<SavedRoom> = {}): SavedRoom => ({
  roomId: id(n),
  title: `Устройство ${n}`,
  code: '111222333',
  savedAt: n * 1000,
  closed: false,
  canJoin: true,
  owner: false,
  pinned: false,
  groupId: null,
  alias: null,
  ...extra,
});
const account = (n: number, extra: Partial<AccountRoom> = {}): AccountRoom => ({
  roomId: id(n),
  title: `Аккаунт ${n}`,
  code: '444555666',
  state: 'open',
  people: 0,
  owner: false,
  bound: false,
  pinned: false,
  alias: null,
  savedAt: new Date(n * 1000).toISOString(),
  enteredAt: new Date(n * 1000).toISOString(),
  ...extra,
});
const place = (placeId: string, roomId?: string): AccountPlace => ({
  id: placeId,
  chatTitle: 'Семья',
  topicName: null,
  topic: false,
  color: null,
  meeting: true,
  openedAt: null,
  ...(roomId ? { roomId } : {}),
});

describe('общая полка', () => {
  it('только устройство — строки устройства, вход устройством', () => {
    const [entry] = mergeShelves([device(1)], [], []);
    expect(entry).toMatchObject({ roomId: id(1), title: 'Устройство 1', source: 'device', by: 'device' });
    expect(destinationOf(entry!)).toEqual({ kind: 'favorite', favorite: device(1) });
  });

  it('только аккаунт — строки аккаунта, вход аккаунтом с целью room', () => {
    const [entry] = mergeShelves([], [account(2, { state: null })], []);
    expect(entry).toMatchObject({
      roomId: id(2),
      title: 'Аккаунт 2',
      source: 'account',
      by: 'account',
      state: null,
    });
    expect(destinationOf(entry!)).toEqual({ kind: 'account', target: { room: id(2) }, title: 'Аккаунт 2' });
  });

  it('встреча на обеих полках — одна строка, вход аккаунтом', () => {
    const entries = mergeShelves([device(3)], [account(3)], []);
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({ source: 'both', by: 'account' });
    expect(destinationOf(entries[0]!).kind).toBe('account');
  });

  it('на устройстве создатель, в аккаунте нет — вход устройством; создатель и в аккаунте — аккаунтом', () => {
    const [byDevice] = mergeShelves([device(4, { owner: true })], [account(4)], []);
    expect(byDevice).toMatchObject({ source: 'both', by: 'device', owner: true });
    expect(destinationOf(byDevice!).kind).toBe('favorite');
    const [byAccount] = mergeShelves([device(4, { owner: true })], [account(4, { owner: true })], []);
    expect(byAccount!.by).toBe('account');
  });

  it('встреча полки, показанная беседой, не повторяется', () => {
    const entries = mergeShelves(
      [device(5), device(6)],
      [account(7, { bound: true }), account(8)],
      [place('pAAAA', id(5)), place('pBBBB', id(7)), place('pCCCC')],
    );
    expect(entries.map((entry) => entry.roomId).sort()).toEqual([id(6), id(8)]);
  });

  it('создатель встречи, показанной беседой, сохраняет свою запись избранного — вход ведущим (решение 23)', () => {
    const entries = mergeShelves(
      [device(5, { owner: true })],
      [account(5, { owner: true, bound: true })],
      [place('pAAAA', id(5))],
    );
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({ roomId: id(5), source: 'device', by: 'device', account: null });
    expect(destinationOf(entries[0]!).kind).toBe('favorite');
  });

  it('порядок — закреплённые, затем по последнему входу', () => {
    const entries = mergeShelves(
      [device(1), device(9, { pinned: true }), device(3)],
      [account(2), account(5, { enteredAt: new Date(50_000).toISOString() }), account(4, { pinned: true })],
      [],
    );
    expect(entries.map((entry) => entry.roomId)).toEqual([id(9), id(4), id(5), id(3), id(2), id(1)]);
  });

  it('своё название — из той полки, где оно есть', () => {
    const [entry] = mergeShelves([device(1, { alias: 'Дом' })], [account(1)], []);
    expect(entry).toMatchObject({ title: 'Аккаунт 1', alias: 'Дом' });
  });
});
