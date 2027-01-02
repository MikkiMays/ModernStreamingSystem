import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiError, publicApi } from '../../api/client';
import { setChannelFactory, type Channel } from '../../core/active-meeting';
import { chatAutoJoin } from '../../core/chat-shelf';
import { favoriteApi, type Favorite } from '../../core/favorites';
import { favoriteGroupApi } from '../../core/favorite-groups';
import { markSeen, replayOnboarding } from '../../core/onboarding';
import {
  accountApi,
  markAccountEntry,
  setSignedHint,
  type AccountHome,
  type AccountMe,
  type AccountPlace,
  type AccountRoom,
} from '../../core/telegram-account';
import * as link from '../../core/telegram-link';
import type { HubFace, HubFriend, HubLive } from '../../telegram/api';
import { Home } from '../Home';
import { forgetPanelWidths } from '../kit';

/*
  Главная вошедшего через Telegram (шаг 6, задача 11, выбор владельца П2). Сцена — «Сейчас идут» (карточки, лица в
  кольце «идёт», «Войти») и «Друзья во встречах» («Зайти»); панель — «Беседы» над «Избранным», а «Избранное» —
  встречи устройства и аккаунта одним списком без повторов (`mergeShelves`). Не вошёл — главная прежняя до точки.
  Служба — подменой `accountApi`; ответ `web/home` рисуется как есть («Невидимок» служба уже убрала).
*/
vi.mock('../Settings', () => ({ Settings: () => null }));
vi.mock('../../core/download', () => ({ windowsRelease: async () => null }));

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const me: AccountMe = {
  name: 'Ника Сорокина',
  username: 'nika',
  avatar: null,
  avatarOwn: false,
  cordNo: '#CORD-1',
  invisible: false,
};
const device = (n: number, title: string, extra: Partial<Favorite> = {}): Favorite => ({
  roomId: id(n),
  title,
  code: `11122233${n}`,
  savedAt: n,
  closed: false,
  canJoin: true,
  owner: false,
  pinned: false,
  ...extra,
});
const shelfRoom = (n: number, title: string, extra: Partial<AccountRoom> = {}): AccountRoom => ({
  roomId: id(n),
  title,
  code: `44455566${n}`,
  state: 'open',
  people: 0,
  owner: false,
  bound: false,
  pinned: false,
  alias: null,
  savedAt: '2026-12-19T10:00:00Z',
  enteredAt: `2026-12-19T1${n}:00:00Z`,
  ...extra,
});
const place = (placeId: string, extra: Partial<AccountPlace> = {}): AccountPlace => ({
  id: placeId,
  chatTitle: 'Игры по вечерам',
  topicName: null,
  topic: false,
  picture: null,
  emoji: null,
  color: null,
  meeting: true,
  openedAt: '2026-12-19T10:00:00Z',
  ...extra,
});
const face = (name: string): HubFace => ({ name, avatar: null });
const live = (placeId: string, people: number, faces: HubFace[] = []): HubLive => ({
  place: placeId,
  people,
  faces,
});
const friend = (n: number, name: string, at: string | null): HubFriend => ({
  id: `friend${String(n).padStart(10, '0')}`,
  name,
  avatar: null,
  place: at,
});
const answer = (extra: Partial<AccountHome> = {}): AccountHome => ({
  me: { name: me.name, avatar: null },
  live: [],
  places: [],
  friends: [],
  shelf: [],
  ...extra,
});

const clients: QueryClient[] = [];
function home() {
  const onJoin = vi.fn();
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  clients.push(client);
  const view = render(
    <QueryClientProvider client={client}>
      <Home onCreate={vi.fn()} onJoin={onJoin} theme="light" setTheme={vi.fn()} />
    </QueryClientProvider>,
  );
  return { ...view, onJoin, client };
}
function signedIn(data: AccountHome) {
  setSignedHint(true);
  vi.spyOn(accountApi, 'me').mockResolvedValue(me);
  return vi.spyOn(accountApi, 'home').mockResolvedValue(data);
}
const panel = () => screen.getByRole('complementary', { name: 'Боковая панель' });
const favoritesNav = () => within(panel()).getByRole('navigation', { name: 'Избранное' });
const chatsNav = () => within(panel()).getByRole('navigation', { name: 'Беседы' });
/** Строки «Избранного» по порядку — названия встреч. */
const favoriteNames = () =>
  [...favoritesNav().querySelectorAll('.home-room__name')].map((name) => name.textContent);

beforeEach(() => {
  localStorage.clear();
  sessionStorage.clear();
  forgetPanelWidths();
  // Знакомство уже пройдено: его подсказка ложилась бы поверх главной.
  markSeen('tour');
  const silent: Channel = { postMessage() {}, addEventListener() {}, removeEventListener() {}, close() {} };
  setChannelFactory(() => silent);
  vi.stubGlobal(
    'matchMedia',
    (query: string) =>
      ({
        matches: query.includes('min-width'),
        media: query,
        addEventListener() {},
        removeEventListener() {},
      }) as unknown as MediaQueryList,
  );
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => new Response(null, { status: 204 })),
  );
  vi.spyOn(publicApi, 'capabilities').mockResolvedValue({ favoritesMax: 10 } as never);
  vi.spyOn(favoriteApi, 'list').mockResolvedValue([]);
  vi.spyOn(favoriteGroupApi, 'list').mockResolvedValue([]);
  vi.spyOn(link, 'telegramCatalog').mockResolvedValue({
    username: 'cord_online_bot',
    ready: true,
    login: true,
  });
});
afterEach(() => {
  cleanup();
  clients.splice(0).forEach((client) => client.clear());
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const P = { dota: 'pDota', north: 'pNorth', south: 'pSouth', book: 'pBook', work: 'pWork', dacha: 'pDacha' };
const richHome = () =>
  answer({
    live: [
      live(P.north, 2, [face('Лена'), face('Вика')]),
      live(P.dota, 7, [face('Маша'), face('Олег'), face('Аня'), face('Пётр'), face('Ира')]),
    ],
    places: [
      place(P.dota, { topicName: 'DOTA', topic: true, openedAt: '2026-12-19T12:00:00Z', roomId: id(90) }),
      place(P.north, { chatTitle: 'Северный клуб', topicName: 'Север', topic: true, openedAt: null }),
      place(P.dacha, { chatTitle: 'Дача', meeting: false, openedAt: '2026-12-18T09:00:00Z' }),
    ],
    friends: [friend(1, 'Маша', P.dota), friend(2, 'Олег', null), friend(3, 'Лена', P.north)],
  });

describe('не вошёл — главная прежняя', () => {
  it('ни «Сейчас идут», ни «Друзей во встречах», ни «Бесед»; служба о главной не спрошена; подвал прежний', async () => {
    const ask = vi.spyOn(accountApi, 'home').mockResolvedValue(richHome());
    home();
    await within(panel()).findByRole('button', { name: 'Войти через Telegram' });
    await act(async () => {});
    expect(ask).not.toHaveBeenCalled();
    expect(screen.queryByRole('region', { name: 'Сейчас идут' })).toBeNull();
    expect(screen.queryByRole('region', { name: 'Друзья во встречах' })).toBeNull();
    expect(within(panel()).queryByRole('navigation', { name: 'Беседы' })).toBeNull();
    expect(screen.getByText('Без аккаунта. Встречи не записываются.')).toBeInTheDocument();
  });
});

describe('сцена вошедшего', () => {
  it('«Сейчас идут» — карточки по убыванию людей: место, беседа, лица в кольце, число; «Войти» — экран входа с целью place', async () => {
    signedIn(richHome());
    const { onJoin } = home();
    const region = await screen.findByRole('region', { name: 'Сейчас идут' });
    const cards = within(region).getAllByRole('article');
    expect(cards.map((card) => within(card).getByRole('heading').textContent)).toEqual(['DOTA', 'Север']);
    const dota = cards[0]!;
    expect(dota).toHaveTextContent('Игры по вечерам');
    expect(within(dota).getByRole('img', { name: '7 человек во встрече' })).toBeInTheDocument();
    // Четыре лица и «+3» — списком для читалки.
    expect(within(dota).getAllByRole('listitem')).toHaveLength(5);
    expect(within(dota).getByRole('listitem', { name: 'ещё 3' })).toBeInTheDocument();
    fireEvent.click(within(dota).getByRole('button', { name: 'Войти: DOTA' }));
    expect(onJoin).toHaveBeenCalledWith({ kind: 'account', target: { place: P.dota }, title: 'DOTA' });
  });

  it('больше четырёх идущих — четыре карточки и «Ещё N», нажатие показывает остальные', async () => {
    const places = ['A', 'B', 'C', 'D', 'E', 'F'].map((letter) =>
      place(`p${letter}`, { chatTitle: `Беседа ${letter}` }),
    );
    signedIn(answer({ places, live: places.map((item, index) => live(item.id, 10 - index)) }));
    home();
    const region = await screen.findByRole('region', { name: 'Сейчас идут' });
    expect(within(region).getAllByRole('article')).toHaveLength(4);
    const more = within(region).getByRole('button', { name: 'Ещё 2' });
    expect(more).toHaveAttribute('aria-expanded', 'false');
    fireEvent.click(more);
    expect(within(region).getAllByRole('article')).toHaveLength(6);
    expect(within(region).getByRole('button', { name: 'Свернуть' })).toHaveAttribute('aria-expanded', 'true');
  });

  it('«Друзья во встречах» — только друзья с местом: «Невидимку» служба шлёт без места, её нет; «Зайти» — цель place', async () => {
    signedIn(richHome());
    const { onJoin } = home();
    const region = await screen.findByRole('region', { name: 'Друзья во встречах' });
    const rows = within(region).getAllByRole('listitem');
    expect(rows.map((row) => row.querySelector('.home-friend__name')?.textContent)).toEqual(['Маша', 'Лена']);
    expect(region).not.toHaveTextContent('Олег');
    expect(rows[0]).toHaveTextContent('в DOTA · Игры по вечерам');
    expect(rows[1]).toHaveTextContent('в Север · Северный клуб');
    fireEvent.click(within(region).getByRole('button', { name: 'Зайти к Маша' }));
    expect(onJoin).toHaveBeenCalledWith({ kind: 'account', target: { place: P.dota }, title: 'DOTA' });
  });

  it('ничего не идёт и друзей во встречах нет — на сцене только вход, как без входа', async () => {
    signedIn(answer({ places: [place(P.dacha)], friends: [friend(2, 'Олег', null)] }));
    home();
    await within(panel()).findByRole('navigation', { name: 'Беседы' });
    expect(screen.queryByRole('region', { name: 'Сейчас идут' })).toBeNull();
    expect(screen.queryByRole('region', { name: 'Друзья во встречах' })).toBeNull();
  });

  it('подвал вошедшего — без «Без аккаунта»', async () => {
    signedIn(answer());
    home();
    expect(await screen.findByText('Встречи не записываются.')).toBeInTheDocument();
    expect(screen.queryByText('Без аккаунта. Встречи не записываются.')).toBeNull();
  });
});

describe('панель вошедшего: «Беседы» и общее «Избранное»', () => {
  it('«Беседы» над «Избранным»: места, где открывали Cord, свежие сверху; тема крупно, беседа мелко; «Встречи пока нет»', async () => {
    signedIn(richHome());
    home();
    const chats = await within(panel()).findByRole('navigation', { name: 'Беседы' });
    // «Беседы» — выше «Избранного».
    expect(chats.compareDocumentPosition(favoritesNav()) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    const rows = within(chats).getAllByRole('listitem');
    // «Север» идёт, но его не открывали — в беседах его нет.
    expect(rows).toHaveLength(2);
    expect(rows[0]).toHaveTextContent('DOTA');
    expect(rows[0]).toHaveTextContent('Игры по вечерам');
    expect(within(rows[0]!).getByRole('img', { name: '7 человек во встрече' })).toBeInTheDocument();
    expect(rows[1]).toHaveTextContent('Дача');
    expect(rows[1]).toHaveTextContent('Встречи пока нет');
  });

  it('нажатие беседы — экран входа с целью place; у беседы без встречи входа нет', async () => {
    signedIn(richHome());
    const { onJoin } = home();
    const chats = await within(panel()).findByRole('navigation', { name: 'Беседы' });
    fireEvent.click(within(chats).getByRole('button', { name: /^DOTA/ }));
    expect(onJoin).toHaveBeenCalledWith({ kind: 'account', target: { place: P.dota }, title: 'DOTA' });
    onJoin.mockClear();
    const dacha = within(chats).getByRole('button', { name: /^Дача/ });
    expect(dacha).toHaveAttribute('aria-disabled', 'true');
    fireEvent.click(dacha);
    expect(onJoin).not.toHaveBeenCalled();
  });

  it('бесед нет — как сюда попасть', async () => {
    signedIn(answer());
    home();
    const chats = await within(panel()).findByRole('navigation', { name: 'Беседы' });
    expect(chats).toHaveTextContent('Нажмите «Открыть Cord» в беседе Telegram');
  });

  it('три источника без повторов: беседа не повторяется в «Избранном», встреча обеих полок — одной строкой', async () => {
    vi.mocked(favoriteApi.list).mockResolvedValue([
      device(1, 'Только здесь'),
      device(2, 'Обе полки'),
      // Встреча беседы «DOTA» (место называет её встречу) — в «Беседах», здесь её нет.
      device(90, 'DOTA на устройстве'),
    ]);
    signedIn(
      answer({
        places: [place(P.dota, { topicName: 'DOTA', topic: true, roomId: id(90) })],
        shelf: [shelfRoom(2, 'Обе полки'), shelfRoom(4, 'Только в аккаунте')],
      }),
    );
    const { onJoin } = home();
    await within(panel()).findByRole('navigation', { name: 'Беседы' });
    await waitFor(() => expect(favoriteNames()).toHaveLength(3));
    expect(favoriteNames()).toEqual(['Только здесь', 'Обе полки', 'Только в аккаунте']);
    const list = favoritesNav();
    // Встреча аккаунта — вход аккаунтом с целью room; обеих полок — тоже аккаунтом; устройства — избранным.
    fireEvent.click(within(list).getByRole('button', { name: /^Только в аккаунте/ }));
    expect(onJoin).toHaveBeenLastCalledWith({
      kind: 'account',
      target: { room: id(4) },
      title: 'Только в аккаунте',
    });
    fireEvent.click(within(list).getByRole('button', { name: /^Обе полки/ }));
    expect(onJoin).toHaveBeenLastCalledWith({ kind: 'account', target: { room: id(2) }, title: 'Обе полки' });
    fireEvent.click(within(list).getByRole('button', { name: /^Только здесь/ }));
    expect(onJoin).toHaveBeenLastCalledWith(
      expect.objectContaining({ kind: 'favorite', favorite: expect.objectContaining({ roomId: id(1) }) }),
    );
    // Счётчика «N из 10» у общего списка нет: звезда вошедшего кладёт в аккаунт, без предела.
    expect(within(list).queryByText(/из 10/)).toBeNull();
  });

  it('встреча только этого устройства — тихий знак и «Добавить встречи устройства в аккаунт…»: вопрос о том, что правда добавится', async () => {
    vi.mocked(favoriteApi.list).mockResolvedValue([
      device(1, 'Только здесь'),
      device(2, 'Обе полки'),
      // Встреча беседы её создателя (путь ведущего) и встреча, забывшая участника, — перенос их не берёт.
      device(90, 'DOTA создателя', { owner: true }),
      device(3, 'Забыла меня', { canJoin: false }),
    ]);
    signedIn(
      answer({
        places: [place(P.dota, { topicName: 'DOTA', topic: true, roomId: id(90) })],
        shelf: [shelfRoom(2, 'Обе полки')],
      }),
    );
    const importDevice = vi.spyOn(accountApi, 'importDevice').mockResolvedValue({ added: 1, rooms: [] });
    home();
    await waitFor(() => expect(favoriteNames()).toHaveLength(4));
    const only = favoritesNav().querySelector(`[data-room-id="${id(1)}"]`) as HTMLElement;
    const both = favoritesNav().querySelector(`[data-room-id="${id(2)}"]`) as HTMLElement;
    // Знак — когда пришёл ответ службы: до него неизвестно, какие встречи и в аккаунте.
    expect(await within(only).findByText('Только на этом устройстве')).toBeInTheDocument();
    expect(within(both).queryByText('Только на этом устройстве')).toBeNull();
    fireEvent.click(within(only).getByRole('button', { name: 'Действия с «Только здесь»' }));
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Добавить встречи устройства в аккаунт…' }));
    const dialog = await screen.findByRole('dialog', { name: 'Избранное этого устройства' });
    // Добавится одна: «Обе полки» уже в аккаунте, встречу беседы и забывшую участника перенос не берёт.
    expect(dialog).toHaveTextContent('1 встреча этого устройства ещё не в аккаунте. Добавить её?');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Добавить' }));
    await waitFor(() => expect(importDevice).toHaveBeenCalledOnce());
  });

  it('встреча обеих полок — в меню и «Убрать из аккаунта»; встреча только аккаунта — меню аккаунта', async () => {
    vi.mocked(favoriteApi.list).mockResolvedValue([device(2, 'Обе полки')]);
    signedIn(answer({ shelf: [shelfRoom(2, 'Обе полки'), shelfRoom(4, 'Только в аккаунте')] }));
    home();
    await waitFor(() => expect(favoriteNames()).toHaveLength(2));
    fireEvent.click(within(favoritesNav()).getByRole('button', { name: 'Действия с «Обе полки»' }));
    let menu = await screen.findByRole('menu');
    expect(within(menu).getByRole('menuitem', { name: 'Убрать из аккаунта' })).toBeInTheDocument();
    expect(within(menu).getByRole('menuitem', { name: /^Убрать из избранного/ })).toBeInTheDocument();
    expect(
      within(menu).queryByRole('menuitem', { name: 'Добавить встречи устройства в аккаунт…' }),
    ).toBeNull();
    fireEvent.keyDown(menu, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByRole('menu')).toBeNull());

    fireEvent.click(within(favoritesNav()).getByRole('button', { name: 'Действия с «Только в аккаунте»' }));
    menu = await screen.findByRole('menu');
    const items = within(menu)
      .getAllByRole('menuitem')
      .map((item) => item.textContent);
    expect(items).toEqual([
      expect.stringContaining('Открыть'),
      expect.stringContaining('Переименовать у себя'),
      expect.stringContaining('Закрепить'),
      expect.stringContaining('Скопировать код'),
      expect.stringContaining('Убрать из аккаунта'),
    ]);
  });

  it('встреча аккаунта: «Закрепить» и своё название — правкой полки аккаунта; «Убрать из аккаунта» — после вопроса', async () => {
    signedIn(answer({ shelf: [shelfRoom(4, 'Только в аккаунте')] }));
    const edit = vi.spyOn(accountApi, 'edit').mockImplementation(async (roomId, patch) => ({
      ...shelfRoom(4, 'Только в аккаунте'),
      pinned: patch.pinned ?? false,
      alias: patch.alias || null,
      roomId,
    }));
    const remove = vi.spyOn(accountApi, 'remove').mockResolvedValue(undefined);
    home();
    const row = await waitFor(() => {
      const found = favoritesNav().querySelector(`[data-account-room-id="${id(4)}"]`);
      expect(found).not.toBeNull();
      return found as HTMLElement;
    });
    fireEvent.click(within(row).getByRole('button', { name: 'Закрепить «Только в аккаунте»' }));
    await waitFor(() => expect(edit).toHaveBeenCalledWith(id(4), { pinned: true }));
    await waitFor(() =>
      expect(within(favoritesNav()).getByRole('heading', { name: 'Закреплено' })).toBeInTheDocument(),
    );

    // F2 — своё название, как у встреч устройства.
    fireEvent.keyDown(within(favoritesNav()).getByRole('button', { name: /^Только в аккаунте/ }), {
      key: 'F2',
    });
    const field = within(favoritesNav()).getByRole('textbox', { name: 'Своё имя для «Только в аккаунте»' });
    fireEvent.change(field, { target: { value: 'Наша планёрка' } });
    fireEvent.keyDown(field, { key: 'Enter' });
    await waitFor(() => expect(edit).toHaveBeenLastCalledWith(id(4), { alias: 'Наша планёрка' }));
    await waitFor(() => expect(favoriteNames()).toEqual(['Наша планёрка']));

    // Delete — вопрос; «Оставить» под фокусом не убирает.
    fireEvent.keyDown(within(favoritesNav()).getByRole('button', { name: /^Наша планёрка/ }), {
      key: 'Delete',
    });
    const dialog = await screen.findByRole('dialog', { name: 'Убрать «Наша планёрка» из аккаунта?' });
    expect(dialog).toHaveTextContent('Встреча пропадёт из аккаунта на всех ваших устройствах.');
    await waitFor(() =>
      expect(document.activeElement).toBe(within(dialog).getByRole('button', { name: 'Оставить' })),
    );
    fireEvent.click(within(dialog).getByRole('button', { name: 'Убрать' }));
    await waitFor(() => expect(remove).toHaveBeenCalledWith(id(4)));
    await waitFor(() => expect(favoriteNames()).toEqual([]));
  });

  it('«Убрать из избранного» у встречи обеих полок — вопрос и уход с обеих полок (меню); строкой аккаунта она не возвращается', async () => {
    vi.mocked(favoriteApi.list).mockResolvedValue([device(2, 'Обе полки')]);
    signedIn(answer({ shelf: [shelfRoom(2, 'Обе полки')] }));
    const removeAccount = vi.spyOn(accountApi, 'remove').mockResolvedValue(undefined);
    const removeDevice = vi.spyOn(favoriteApi, 'remove').mockResolvedValue(undefined);
    home();
    // Полка аккаунта пришла (панель вошедшего — с «Беседами»): до неё встреча — только устройства.
    await within(panel()).findByRole('navigation', { name: 'Беседы' });
    await waitFor(() => expect(favoriteNames()).toEqual(['Обе полки']));
    fireEvent.click(within(favoritesNav()).getByRole('button', { name: 'Действия с «Обе полки»' }));
    fireEvent.click(await screen.findByRole('menuitem', { name: /^Убрать из избранного/ }));
    const dialog = await screen.findByRole('dialog', { name: 'Убрать «Обе полки» из избранного?' });
    expect(dialog).toHaveTextContent(
      'Встреча пропадёт и из избранного здесь, и из аккаунта — на всех ваших устройствах.',
    );
    fireEvent.click(within(dialog).getByRole('button', { name: 'Убрать' }));
    await waitFor(() => expect(removeAccount).toHaveBeenCalledWith(id(2)));
    expect(removeDevice).toHaveBeenCalledWith(id(2));
    vi.mocked(favoriteApi.list).mockResolvedValue([]);
    await waitFor(() => expect(favoriteNames()).toEqual([]));
    expect(favoritesNav().querySelector(`[data-account-room-id="${id(2)}"]`)).toBeNull();
  });

  it('M2: «Убрать» с обеих полок по очереди — аккаунт отказал, и избранное устройства цело (отказ виден)', async () => {
    vi.mocked(favoriteApi.list).mockResolvedValue([device(2, 'Обе полки')]);
    signedIn(answer({ shelf: [shelfRoom(2, 'Обе полки')] }));
    const removeAccount = vi
      .spyOn(accountApi, 'remove')
      .mockRejectedValue(
        new ApiError(503, 'TG_OFF', 'Cord в Telegram сейчас недоступен', { code: 'TG_OFF' }),
      );
    const removeDevice = vi.spyOn(favoriteApi, 'remove').mockResolvedValue(undefined);
    home();
    await within(panel()).findByRole('navigation', { name: 'Беседы' });
    await waitFor(() => expect(favoriteNames()).toEqual(['Обе полки']));
    fireEvent.click(within(favoritesNav()).getByRole('button', { name: 'Действия с «Обе полки»' }));
    fireEvent.click(await screen.findByRole('menuitem', { name: /^Убрать из избранного/ }));
    const dialog = await screen.findByRole('dialog', { name: 'Убрать «Обе полки» из избранного?' });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Убрать' }));
    await waitFor(() => expect(removeAccount).toHaveBeenCalledWith(id(2)));
    expect(await screen.findByText('Cord в Telegram сейчас недоступен')).toBeInTheDocument();
    expect(removeDevice).not.toHaveBeenCalled();
    expect(favoriteNames()).toEqual(['Обе полки']);
  });

  it('Delete у встречи обеих полок — тот же вопрос; вкладка входила в неё из аккаунта — последствие I1 и «Убрать и выйти»', async () => {
    vi.mocked(favoriteApi.list).mockResolvedValue([device(2, 'Обе полки')]);
    signedIn(answer({ shelf: [shelfRoom(2, 'Обе полки')] }));
    const removeAccount = vi.spyOn(accountApi, 'remove').mockResolvedValue(undefined);
    const removeDevice = vi.spyOn(favoriteApi, 'remove').mockResolvedValue(undefined);
    markAccountEntry(id(2), { room: id(2) });
    home();
    // Полка аккаунта пришла (панель вошедшего — с «Беседами»): до неё встреча — только устройства.
    await within(panel()).findByRole('navigation', { name: 'Беседы' });
    await waitFor(() => expect(favoriteNames()).toEqual(['Обе полки']));
    fireEvent.keyDown(within(favoritesNav()).getByRole('button', { name: /^Обе полки/ }), { key: 'Delete' });
    const dialog = await screen.findByRole('dialog', { name: 'Убрать «Обе полки» из избранного?' });
    expect(dialog).toHaveTextContent(
      'Вы вошли в эту встречу из аккаунта Telegram — если убрать её, вы сразу из неё выйдете.',
    );
    fireEvent.click(within(dialog).getByRole('button', { name: 'Убрать и выйти' }));
    await waitFor(() => expect(removeAccount).toHaveBeenCalledWith(id(2)));
    expect(removeDevice).toHaveBeenCalledWith(id(2));
  });

  it('запись избранного создателя встречи беседы — без знака «только здесь» и без «Добавить…»: перенос её не берёт', async () => {
    vi.mocked(favoriteApi.list).mockResolvedValue([device(90, 'DOTA создателя', { owner: true })]);
    signedIn(answer({ places: [place(P.dota, { topicName: 'DOTA', topic: true, roomId: id(90) })] }));
    home();
    await within(panel()).findByRole('navigation', { name: 'Беседы' });
    await waitFor(() => expect(favoriteNames()).toEqual(['DOTA создателя']));
    const row = favoritesNav().querySelector(`[data-room-id="${id(90)}"]`) as HTMLElement;
    expect(within(row).queryByText('Только на этом устройстве')).toBeNull();
    fireEvent.click(within(row).getByRole('button', { name: 'Действия с «DOTA создателя»' }));
    const menu = await screen.findByRole('menu');
    expect(
      within(menu).queryByRole('menuitem', { name: 'Добавить встречи устройства в аккаунт…' }),
    ).toBeNull();
    expect(within(menu).queryByRole('menuitem', { name: 'Убрать из аккаунта' })).toBeNull();
  });

  it('порядок полки устройства (Alt+↓) — без строк аккаунта: в запрос порядка они не идут', async () => {
    vi.mocked(favoriteApi.list).mockResolvedValue([device(1, 'Первая'), device(2, 'Вторая')]);
    signedIn(answer({ shelf: [shelfRoom(4, 'Только в аккаунте')] }));
    const reorder = vi.spyOn(favoriteApi, 'reorder').mockResolvedValue(undefined);
    home();
    await waitFor(() => expect(favoriteNames()).toHaveLength(3));
    fireEvent.keyDown(within(favoritesNav()).getByRole('button', { name: /^Первая/ }), {
      key: 'ArrowDown',
      altKey: true,
    });
    await waitFor(() => expect(reorder).toHaveBeenCalledWith([id(2), id(1)]));
  });

  it('неудачный опрос не стирает список; строку `gone` служба не шлёт — она уходит', async () => {
    const ask = signedIn(
      answer({
        places: [place(P.dacha, { chatTitle: 'Дача' })],
        shelf: [shelfRoom(4, 'Планёрка'), shelfRoom(5, 'Ретро')],
      }),
    );
    const { client } = home();
    await waitFor(() => expect(favoriteNames()).toEqual(['Ретро', 'Планёрка']));
    ask.mockRejectedValueOnce(
      new ApiError(503, 'TG_OFF', 'Cord в Telegram сейчас недоступен', { code: 'TG_OFF' }),
    );
    await act(() => client.refetchQueries({ queryKey: ['telegram-account', 'home'] }));
    expect(favoriteNames()).toEqual(['Ретро', 'Планёрка']);
    expect(within(chatsNav()).getByText('Дача')).toBeInTheDocument();
    ask.mockResolvedValueOnce(answer({ places: [], shelf: [shelfRoom(4, 'Планёрка')] }));
    await act(() => client.refetchQueries({ queryKey: ['telegram-account', 'home'] }));
    await waitFor(() => expect(favoriteNames()).toEqual(['Планёрка']));
  });

  it('клавиатура: порядок Tab — беседы, затем «Избранное», у строки аккаунта — она, «Закрепить», «…»; меню — с клавиатуры своей кнопкой', async () => {
    vi.mocked(favoriteApi.list).mockResolvedValue([device(1, 'Только здесь')]);
    signedIn({ ...richHome(), shelf: [shelfRoom(4, 'Только в аккаунте')] });
    home();
    const chats = await within(panel()).findByRole('navigation', { name: 'Беседы' });
    await waitFor(() => expect(favoriteNames()).toHaveLength(2));
    // Что достаётся Tab, по порядку документа: кнопки, не выключенные и не вынутые из обхода.
    const order = [...panel().querySelectorAll<HTMLElement>('button, a[href], input, [tabindex]')].filter(
      (element) => element.tabIndex >= 0 && !element.hasAttribute('disabled'),
    );
    const at = (element: HTMLElement) => order.indexOf(element);
    const chatRows = [...chats.querySelectorAll<HTMLElement>('.home-room__open')];
    expect(chatRows.map((row) => row.textContent)).toEqual([
      expect.stringContaining('DOTA'),
      expect.stringContaining('Дача'),
    ]);
    // Беседы — подряд и раньше «Избранного»; у каждой — «Закрепить» и «…», как у встречи.
    expect(at(chatRows[1]!)).toBe(at(chatRows[0]!) + 3);
    const list = favoritesNav();
    const open = within(list).getByRole('button', { name: /^Только в аккаунте/ });
    const pin = within(list).getByRole('button', { name: 'Закрепить «Только в аккаунте»' });
    const more = within(list).getByRole('button', { name: 'Действия с «Только в аккаунте»' });
    expect(at(chatRows[1]!)).toBeLessThan(at(open));
    expect([at(pin), at(more)]).toEqual([at(open) + 1, at(open) + 2]);
    // Меню строки — с клавиатуры, кнопкой «…»: стрелка вниз открывает его на первом пункте.
    more.focus();
    fireEvent.keyDown(more, { key: 'ArrowDown' });
    const menu = await screen.findByRole('menu');
    await waitFor(() => expect(document.activeElement).toBe(within(menu).getAllByRole('menuitem')[0]));
    expect(document.activeElement).toHaveTextContent('Открыть');
  });

  it('беседа — ПКМ, как у встречи: автоподключение включено само, закрепить, убрать из списка; под названием лица', async () => {
    vi.mocked(favoriteApi.list).mockResolvedValue([]);
    signedIn(richHome());
    home();
    const chats = await within(panel()).findByRole('navigation', { name: 'Беседы' });
    const row = (name: RegExp) => within(chats).getByRole('button', { name }).closest('li')!;
    expect(row(/^DOTA/).querySelectorAll('.people-faces .avatar').length).toBeGreaterThan(0);
    expect(row(/^Дача/).querySelector('.people-faces')).toBeNull();
    fireEvent.contextMenu(row(/^Дача/));
    const menu = await screen.findByRole('menu');
    const auto = within(menu).getByRole('menuitemcheckbox', { name: /Автоподключение/ });
    expect(auto).toBeChecked();
    fireEvent.click(auto);
    expect(chatAutoJoin(richHome().places.find((place) => /Дача/.test(JSON.stringify(place)))!.id)).toBe(
      false,
    );
    fireEvent.click(within(menu).getByRole('menuitem', { name: /Закрепить/ }));
    await waitFor(() => expect(chats.querySelector('.home-room__name')).toHaveTextContent('Дача'));
    fireEvent.keyDown(within(chats).getByRole('button', { name: /^Дача/ }), { key: 'Delete' });
    await waitFor(() => expect(within(chats).queryByRole('button', { name: /^Дача/ })).toBeNull());
  });

  it('свёрнутая панель — значок «Беседы» разворачивает её', async () => {
    signedIn(richHome());
    home();
    await within(panel()).findByRole('navigation', { name: 'Беседы' });
    fireEvent.click(within(panel()).getByRole('button', { name: 'Свернуть боковую панель' }));
    expect(within(panel()).queryByRole('navigation', { name: 'Беседы' })).toBeNull();
    fireEvent.click(within(panel()).getByRole('button', { name: 'Беседы' }));
    expect(await within(panel()).findByRole('navigation', { name: 'Беседы' })).toBeInTheDocument();
  });
});

describe('узкий экран: «Беседы» и на сцене (Ruling 33.4)', () => {
  /** Узко: панель — выдвижная под бургером (`HOME_NAV_DOCKED` не совпадает). */
  const narrow = () =>
    vi.stubGlobal(
      'matchMedia',
      (query: string) =>
        ({
          matches: false,
          media: query,
          addEventListener() {},
          removeEventListener() {},
        }) as unknown as MediaQueryList,
    );

  it('вошёл, беседы есть — раздел «Беседы» на сцене, после «Сейчас идут»; нажатие — вход с целью place', async () => {
    narrow();
    signedIn(richHome());
    const { onJoin } = home();
    const region = await screen.findByRole('region', { name: 'Беседы' });
    const live = screen.getByRole('region', { name: 'Сейчас идут' });
    expect(live.compareDocumentPosition(region) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    const rows = within(region).getAllByRole('listitem');
    expect(rows.map((row) => row.querySelector('.home-room__name')?.textContent)).toEqual(['DOTA', 'Дача']);
    expect(rows[1]).toHaveTextContent('Встречи пока нет');
    fireEvent.click(within(region).getByRole('button', { name: /^DOTA/ }));
    expect(onJoin).toHaveBeenCalledWith({ kind: 'account', target: { place: P.dota }, title: 'DOTA' });
  });

  it('вошёл, бесед нет — на сцене раздела нет (как сюда попасть, говорит панель)', async () => {
    narrow();
    signedIn(answer({ live: [live(P.dota, 2)], places: [place(P.dota, { openedAt: null })] }));
    home();
    await screen.findByRole('region', { name: 'Сейчас идут' });
    expect(screen.queryByRole('region', { name: 'Беседы' })).toBeNull();
  });

  it('широкий экран — «Беседы» только в панели', async () => {
    signedIn(richHome());
    home();
    await within(panel()).findByRole('navigation', { name: 'Беседы' });
    await screen.findByRole('region', { name: 'Сейчас идут' });
    expect(screen.queryByRole('region', { name: 'Беседы' })).toBeNull();
  });

  it('не вошёл на узком экране — главная прежняя: «Бесед» на сцене нет', async () => {
    narrow();
    const ask = vi.spyOn(accountApi, 'home').mockResolvedValue(richHome());
    home();
    await screen.findByRole('button', { name: 'Открыть меню' });
    await act(async () => {});
    expect(ask).not.toHaveBeenCalled();
    expect(screen.queryByRole('region', { name: 'Беседы' })).toBeNull();
  });
});

describe('знакомство и подсказка входа не ложатся друг на друга', () => {
  it('первый заход: подсказка «Войти через Telegram» ждёт конца знакомства', async () => {
    replayOnboarding();
    home();
    await within(panel()).findByRole('button', { name: 'Войти через Telegram' });
    await act(async () => {});
    expect(screen.queryByRole('region', { name: 'Встречи и беседы — на всех ваших устройствах' })).toBeNull();
    act(() => markSeen('tour'));
    expect(
      await screen.findByRole('region', { name: 'Встречи и беседы — на всех ваших устройствах' }),
    ).toBeInTheDocument();
  });

  /*
    Нажатие мимо закрывает знакомство раньше, чем палец отпустил кнопку. Подсказка, встав в этот миг, подвигала
    страницу, и «Присоединиться» нажатия не получала (02.01.2027; в настоящем браузере — `e2e/first-press.spec.ts`).
  */
  describe('чем кончилось знакомство', () => {
    const card = () => screen.queryByRole('region', { name: 'Встречи и беседы — на всех ваших устройствах' });
    const tour = () => screen.findByRole('dialog', { name: 'Новая встреча' }, { timeout: 3000 });
    /** Дать странице сказать всё, что она собиралась: «подсказки нет» — не «ещё нет». */
    const settle = () => act(() => new Promise((resolve) => setTimeout(resolve, 100)));
    async function firstVisit() {
      replayOnboarding();
      const view = home();
      await within(panel()).findByRole('button', { name: 'Войти через Telegram' });
      await tour();
      return view;
    }
    beforeEach(() => {
      // jsdom не раскладывает страницу, а знакомство ищет кнопки, которые занимают место.
      vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element) {
        return this.hasAttribute('data-tour') ? new DOMRect(0, 0, 120, 40) : new DOMRect();
      });
    });

    it.each([
      [
        'нажатие мимо',
        () => {
          const target = screen.getByRole('button', { name: 'Присоединиться' });
          fireEvent.pointerDown(target, { button: 0 });
          fireEvent.mouseDown(target, { button: 0 });
          act(() => target.focus());
        },
      ],
      ['Esc', () => fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Escape' })],
    ])('%s — подсказка ждёт следующего открытия главной', async (_, close) => {
      const view = await firstVisit();
      close();
      await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
      await settle();
      expect(card()).toBeNull();

      view.unmount();
      home();
      await waitFor(() => expect(card()).toBeInTheDocument());
    });

    it('человек уже набирает код — ни знакомства, ни подсказки: страница под руками не движется', async () => {
      replayOnboarding();
      home();
      act(() => screen.getByLabelText('Код встречи или ссылка').focus());
      await within(panel()).findByRole('button', { name: 'Войти через Telegram' });
      await act(() => new Promise((resolve) => setTimeout(resolve, 800)));
      expect(screen.queryByRole('dialog')).toBeNull();
      expect(card()).toBeNull();
    });

    it('«Пропустить» — подсказка встаёт сразу', async () => {
      await firstVisit();
      fireEvent.click(screen.getByRole('button', { name: 'Пропустить' }));
      await waitFor(() => expect(card()).toBeInTheDocument());
    });

    it('«Готово» — тоже сразу, даже если прежнее знакомство закрыли мимо', async () => {
      await firstVisit();
      fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Escape' });
      await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
      act(() => replayOnboarding());
      await tour();
      while (!screen.queryByRole('button', { name: 'Готово' }))
        fireEvent.click(await screen.findByRole('button', { name: 'Далее' }));
      fireEvent.click(screen.getByRole('button', { name: 'Готово' }));
      await waitFor(() => expect(card()).toBeInTheDocument());
    });
  });
});
