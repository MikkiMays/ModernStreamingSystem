import { act, cleanup, fireEvent, render, waitFor, within } from '@testing-library/react';
import { secretFor } from '../core/meeting-mode';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { publicApi } from '../api/client';
import type { Admission } from '../api/types';
import { autoJoinEnabled, favoriteApi, type Favorite } from '../core/favorites';
import { favoriteGroupApi } from '../core/favorite-groups';
import { announceMeeting, setChannelFactory, type Channel } from '../core/active-meeting';
import { recordVisit } from '../core/recent-meetings';
import { Home } from './Home';
import { DesktopHome } from './DesktopHome';
import { appVersion } from '../core/version';
import { forgetPanelWidths } from './kit';
import { HelpHost } from './support/HelpHost';
import { closeHelp } from './support/help';
import entryCss from '../home-entry.css?raw';

// Device settings are outside this screen; their media discovery is tested separately.
vi.mock('./Settings', () => ({ Settings: () => null }));
vi.mock('../core/download', () => ({ windowsRelease: async () => null }));

const room: Favorite = {
  roomId: '00000000-0000-4000-8000-000000000001',
  title: 'Вечерний разговор',
  code: '333444555',
  savedAt: 1,
  closed: false,
  canJoin: true,
  owner: false,
  pinned: false,
};
const daily = {
  ...room,
  roomId: '00000000-0000-4000-8000-000000000002',
  title: 'Дейли',
  code: '111222333',
  groupId: 'work',
  pinned: false,
  alias: null,
} as Favorite;
const capabilities = {
  admissionOpen: true,
  fileMaxBytes: 1000000,
  frameRates: [30, 60],
  maxParticipants: 20,
  maxScreens: 2,
  name: 'Cord',
  passwordRequired: false,
  quality: {
    default: { resolution: 720, fps: 30 },
    ceiling: { resolution: 1080, fps: 60 },
    settleMs: 4000,
    cameraYieldsToScreen: false,
    cameraLayers: ['chromium'],
  },
  recoverySeconds: 20,
  region: 'local',
  resolutions: [720, 1080],
  roomMaxBytes: 10000000,
  favoritesMax: 10,
  nodes: [],
};
const clients: QueryClient[] = [];

/** Шина «вкладок» в одном процессе — как `BroadcastChannel`, без доставки самому себе. */
function tabs() {
  const channels = new Set<FakeChannel>();
  class FakeChannel implements Channel {
    listeners = new Set<(event: MessageEvent) => void>();
    constructor() {
      channels.add(this);
    }
    postMessage(data: unknown) {
      for (const channel of channels)
        if (channel !== this)
          for (const listener of channel.listeners) listener({ data: structuredClone(data) } as MessageEvent);
    }
    addEventListener(_: 'message', listener: (event: MessageEvent) => void) {
      this.listeners.add(listener);
    }
    removeEventListener(_: 'message', listener: (event: MessageEvent) => void) {
      this.listeners.delete(listener);
    }
    close() {
      channels.delete(this);
    }
  }
  return () => new FakeChannel();
}

beforeEach(() => {
  localStorage.clear();
  forgetPanelWidths();
  setChannelFactory(tabs());
  // Широкий экран: боковая панель — своя колонка, а не меню под бургером.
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
  vi.spyOn(publicApi, 'capabilities').mockResolvedValue(capabilities);
  vi.spyOn(favoriteApi, 'list').mockResolvedValue([room]);
  vi.spyOn(favoriteGroupApi, 'list').mockResolvedValue([]);
});
afterEach(() => {
  cleanup();
  clients.splice(0).forEach((client) => client.clear());
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function show(desktop = false, onResume = vi.fn()) {
  const onJoin = vi.fn();
  const onCreate = vi.fn();
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  clients.push(client);
  const view = render(
    <QueryClientProvider client={client}>
      {desktop ? (
        <DesktopHome onCreate={onCreate} onJoin={onJoin} onSettings={() => {}} />
      ) : (
        <Home onCreate={onCreate} onJoin={onJoin} onResume={onResume} theme="light" setTheme={() => {}} />
      )}
    </QueryClientProvider>,
  );
  return { ...view, onJoin, onCreate, onResume };
}

it('associates an invalid invitation with the field and clears the error when it is corrected', async () => {
  const view = show(true);
  const field = view.getByLabelText('Код встречи или ссылка');
  fireEvent.change(field, { target: { value: 'wrong' } });
  fireEvent.click(view.getByRole('button', { name: 'Присоединиться' }));
  expect(view.onJoin).not.toHaveBeenCalled();
  expect(field).toHaveAttribute('aria-invalid', 'true');
  expect(field).toHaveAccessibleDescription(/Введите 9 цифр/);
  fireEvent.change(field, { target: { value: '333444555' } });
  expect(field).toHaveValue('333-444-555');
  expect(field).not.toHaveAttribute('aria-invalid', 'true');
  expect(view.queryByRole('alert')).not.toBeInTheDocument();
  fireEvent.submit(field.closest('form')!);
  expect(view.onJoin).toHaveBeenCalledWith({ kind: 'code', code: '333444555' });
  await waitFor(() => expect(publicApi.capabilities).toHaveBeenCalled());
});

it('вставленная ссылка шифрованной встречи: секрет едет с нею на экран входа, а страница его ещё не помнит', async () => {
  const room = '10111213-1415-1617-1819-1a1b1c1d1e1f';
  const url = `https://cord.test/join/${room}#invite=${'a'.repeat(43)}`;
  const view = show();
  const known: unknown[] = [];
  view.onJoin.mockImplementation(({ secret }: { secret: unknown }) => known.push(secret, secretFor(room)));
  const field = view.getByLabelText('Код встречи или ссылка');
  fireEvent.change(field, { target: { value: `${url}&k=QEFCQ0RFRkdISUpLTE1OTw&kg=2` } });
  fireEvent.submit(field.closest('form')!);
  expect(known).toEqual([{ k: 'QEFCQ0RFRkdISUpLTE1OTw', kg: '2' }, null]);
  await waitFor(() => expect(publicApi.capabilities).toHaveBeenCalled());
});

it('главная — две карточки: слева плита «Новая встреча», справа «Войти по коду» (R65)', async () => {
  const view = show();
  // Имя плиты — ровно «Новая встреча» (e2e ищут его с exact): ни марки, ни подзаголовка в нём.
  const create = view.getByRole('button', { name: 'Новая встреча' });
  expect(create).toHaveAttribute('data-tour', 'create');
  const join = view.getByRole('form', { name: 'Войти по коду' });
  expect(join).toHaveAttribute('data-tour', 'join');
  expect(within(join).getByLabelText('Код встречи или ссылка')).toHaveAttribute('placeholder', '123-456-789');
  expect(within(join).getByRole('button', { name: 'Присоединиться' })).toHaveAttribute('type', 'submit');
  expect(create.compareDocumentPosition(join) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  // Наполнителей больше нет: ни «Начнём разговор.», ни «или» между входом и созданием.
  expect(view.queryByText('Начнём разговор.')).toBeNull();
  expect(view.queryByText('или')).toBeNull();
  fireEvent.click(create);
  expect(view.onCreate).toHaveBeenCalledOnce();
  await waitFor(() => expect(publicApi.capabilities).toHaveBeenCalled());
});

it('раскладку входа решает его собственная ширина: узко — столбиком (R65)', () => {
  expect(entryCss).toMatch(/grid-template-columns: minmax\(0, 1\.25fr\) minmax\(300px, 1fr\)/);
  expect(entryCss).toMatch(
    /@container home-entry \(max-width: 640px\) \{\s*\.home-entry__hero \{\s*grid-template-columns: minmax\(0, 1fr\);/,
  );
});

it('keeps saved rooms in the sidebar and opens one from there, with the count of the limit', async () => {
  const view = show();
  expect(within(view.getByRole('main')).queryByText(room.title)).not.toBeInTheDocument();
  const nav = view.getByRole('navigation', { name: 'Избранное' });
  fireEvent.click(await within(nav).findByRole('button', { name: /^Вечерний разговор/ }));
  expect(view.onJoin).toHaveBeenCalledWith({
    kind: 'favorite',
    favorite: expect.objectContaining({ roomId: room.roomId }),
  });
  expect(within(nav).getByText('1 из 10')).toBeInTheDocument();
  // Тема — в настройках (T41): на главной её переключателя нет.
  expect(view.queryByRole('button', { name: /Тема/ })).not.toBeInTheDocument();
});

it('shows groups with their rooms and folds them on this device', async () => {
  vi.mocked(favoriteApi.list).mockResolvedValue([room, daily]);
  vi.mocked(favoriteGroupApi.list).mockResolvedValue([{ id: 'work', title: 'Работа' }]);
  const view = show();
  const nav = view.getByRole('navigation', { name: 'Избранное' });
  const toggle = await within(nav).findByRole('button', { name: /^Работа/ });
  expect(toggle).toHaveAttribute('aria-expanded', 'true');
  expect(within(nav).getByRole('button', { name: /^Дейли/ })).toBeInTheDocument();
  expect(within(nav).getByText('Без группы')).toBeInTheDocument();
  fireEvent.click(toggle);
  expect(toggle).toHaveAttribute('aria-expanded', 'false');
  expect(within(nav).queryByRole('button', { name: /^Дейли/ })).not.toBeInTheDocument();
  expect(localStorage.getItem('cord:favorite-groups:collapsed:v1')).toBe('["work"]');
});

it('creates a group from the small button in the heading', async () => {
  const save = vi.spyOn(favoriteGroupApi, 'save').mockResolvedValue();
  const view = show();
  const nav = view.getByRole('navigation', { name: 'Избранное' });
  fireEvent.click(within(nav).getByRole('button', { name: 'Создать группу' }));
  const field = within(nav).getByRole('textbox', { name: 'Название новой группы' });
  fireEvent.change(field, { target: { value: 'Друзья' } });
  fireEvent.keyDown(field, { key: 'Enter' });
  await waitFor(() => expect(save).toHaveBeenCalledWith(expect.objectContaining({ title: 'Друзья' })));
  expect(await within(nav).findByRole('button', { name: /^Друзья/ })).toBeInTheDocument();
});

/*
  Поле новой группы стоит над встречами. Пропади оно в миг нажатия — встречи поднялись бы под указателем, и щелчок
  достался бы соседу (02.01.2027; в настоящем браузере — `e2e/first-press.spec.ts`).
*/
it.each([
  ['empty', ''],
  ['named', 'Друзья'],
])('keeps the %s group field in place until the press that leaves it is over', async (_, title) => {
  const save = vi.spyOn(favoriteGroupApi, 'save').mockResolvedValue();
  const view = show();
  const nav = view.getByRole('navigation', { name: 'Избранное' });
  const room = await within(nav).findByRole('button', { name: /^Вечерний разговор/ });
  fireEvent.click(within(nav).getByRole('button', { name: 'Создать группу' }));
  const field = within(nav).getByRole('textbox', { name: 'Название новой группы' });
  fireEvent.change(field, { target: { value: title } });

  fireEvent.mouseDown(room);
  act(() => room.focus());
  expect(field, 'кнопка мыши ещё нажата').toBeInTheDocument();
  expect(save).not.toHaveBeenCalled();

  fireEvent.mouseUp(room);
  expect(field).not.toBeInTheDocument();
  if (title) await waitFor(() => expect(save).toHaveBeenCalledWith(expect.objectContaining({ title })));
  else expect(save).not.toHaveBeenCalled();
});

it.each([
  ['after a finished press', (field: HTMLElement) => fireEvent.mouseUp(field)],
  // Правая кнопка в поле: отпускание забрало меню браузера.
  [
    'after a press the browser menu took over',
    (field: HTMLElement) => fireEvent.keyDown(field, { key: 'Tab' }),
  ],
])('closes the group field at once when the focus leaves it from the keyboard, %s', async (_, release) => {
  const view = show();
  const nav = view.getByRole('navigation', { name: 'Избранное' });
  const room = await within(nav).findByRole('button', { name: /^Вечерний разговор/ });
  fireEvent.click(within(nav).getByRole('button', { name: 'Создать группу' }));
  const field = within(nav).getByRole('textbox', { name: 'Название новой группы' });
  fireEvent.mouseDown(field);
  release(field);
  act(() => room.focus());
  expect(field).not.toBeInTheDocument();
});

it('manages a room from its menu: rename for oneself without leaving the list', async () => {
  const settings = vi.spyOn(favoriteGroupApi, 'settings').mockResolvedValue();
  const view = show();
  const nav = view.getByRole('navigation', { name: 'Избранное' });
  fireEvent.click(await within(nav).findByRole('button', { name: 'Действия с «Вечерний разговор»' }));
  fireEvent.click(await view.findByRole('menuitem', { name: /Переименовать у себя/ }));
  const field = await within(nav).findByRole('textbox', { name: 'Своё имя для «Вечерний разговор»' });
  fireEvent.change(field, { target: { value: 'Вечер с друзьями' } });
  fireEvent.keyDown(field, { key: 'Enter' });
  await waitFor(() =>
    expect(settings).toHaveBeenCalledWith(room.roomId, {
      groupId: null,
      pinned: false,
      alias: 'Вечер с друзьями',
    }),
  );
  expect(await within(nav).findByRole('button', { name: /^Вечер с друзьями/ })).toBeInTheDocument();
});

it('marks the meeting running in another tab and brings it here on «Вернуться»', async () => {
  const admission = { roomId: room.roomId, participantId: 'p', credential: 'c' } as Admission;
  const handedOver = vi.fn();
  announceMeeting(
    { roomId: room.roomId, title: room.title, code: room.code },
    { admission: () => admission, onHandedOver: handedOver },
    'other-tab',
  );
  const view = show();
  const notice = await view.findByRole('region', { name: 'Вы во встрече в другой вкладке' });
  const nav = view.getByRole('navigation', { name: 'Избранное' });
  expect(await within(nav).findByText('вы здесь')).toBeInTheDocument();
  await act(async () => {
    fireEvent.click(within(notice).getByRole('button', { name: /Вернуться во встречу/ }));
  });
  await waitFor(() => expect(view.onResume).toHaveBeenCalledWith(admission));
  expect(handedOver).toHaveBeenCalledOnce();
});

it('leaves desktop favorites to the native shell while keeping create available', async () => {
  const view = show(true);
  await waitFor(() => expect(publicApi.capabilities).toHaveBeenCalled());
  expect(view.queryByRole('navigation', { name: 'Избранное' })).not.toBeInTheDocument();
  fireEvent.click(view.getByRole('button', { name: 'Новая встреча' }));
  expect(view.onCreate).toHaveBeenCalledOnce();
});

it('explains why creation is unavailable without preventing invitation entry', async () => {
  vi.mocked(publicApi.capabilities).mockResolvedValue({ ...capabilities, admissionOpen: false });
  const view = show(true);
  const create = view.getByRole('button', { name: 'Новая встреча' });
  await waitFor(() => expect(create).toBeDisabled());
  expect(create).toHaveAccessibleDescription(/временно недоступно/i);
  expect(view.getByLabelText('Код встречи или ссылка')).toBeEnabled();
  expect(view.getByRole('button', { name: 'Присоединиться' })).toBeEnabled();
});

// W1b: дренаж перед выкаткой — причина названа: сервер обновляется, через две минуты можно снова.
it('names the update as the reason while the server is being drained', async () => {
  vi.mocked(publicApi.capabilities).mockResolvedValue({
    ...capabilities,
    admissionOpen: false,
    maintenance: true,
  });
  const view = show(true);
  const create = view.getByRole('button', { name: 'Новая встреча' });
  await waitFor(() => expect(create).toBeDisabled());
  expect(create).toHaveAccessibleDescription(/обновляется/i);
  expect(view.getByRole('button', { name: 'Присоединиться' })).toBeEnabled();
});

// T58: номер версии — только в «О программе». Внизу главной вместо него ссылка туда же.
it('leads to «О программе» from the footer without showing the version number', () => {
  const view = show();
  expect(view.getByRole('button', { name: 'О программе' })).toBeInTheDocument();
  expect(view.container.textContent).not.toContain(appVersion);
});

it('lets the sidebar be resized and remembers the width (T46)', () => {
  const view = show();
  const handle = view.getByRole('separator', { name: 'Ширина боковой панели' });
  expect(handle).toHaveAttribute('aria-valuenow', '300');
  // Уже минимума не сжимается: шапка «Избранное · 1 из 10 · + Группа» в одну строку (R205).
  expect(handle).toHaveAttribute('aria-valuemin', '280');
  fireEvent.keyDown(handle, { key: 'ArrowRight' });
  expect(handle).toHaveAttribute('aria-valuenow', '316');
  expect(localStorage.getItem('cord:panel:home-sidebar')).toBe('316');
});

it('боковая панель сворачивается значком в шапке, как в ChatGPT и Claude, и помнит это (R130)', () => {
  const view = show();
  const shell = view.container.querySelector('.home-shell')!;
  fireEvent.click(view.getByRole('button', { name: 'Свернуть боковую панель' }));
  expect(shell).toHaveAttribute('data-nav', 'collapsed');
  expect(localStorage.getItem('cord:panel:home-sidebar:collapsed')).toBe('1');
  // Свёрнутая — полоса значков: тянуть нечего, а пункты по-прежнему названы для диктора.
  expect(view.queryByRole('separator', { name: 'Ширина боковой панели' })).toBeNull();
  expect(view.getByRole('button', { name: 'Настройки' })).toBeInTheDocument();
  expect(view.getByRole('button', { name: 'Поддержка' })).toBeInTheDocument();
  const expand = view.getByRole('button', { name: 'Развернуть боковую панель' });
  expect(expand).toHaveAttribute('aria-expanded', 'false');
  // «Избранное» в полосе разворачивает панель обратно — к комнатам.
  fireEvent.click(view.getByRole('button', { name: 'Избранное' }));
  expect(shell).not.toHaveAttribute('data-nav');
  expect(localStorage.getItem('cord:panel:home-sidebar:collapsed')).toBeNull();
});

it('«Поддержка» в выдвижной панели телефона закрывает панель — не ложится поверх неё (S5, R49)', async () => {
  // Узкий экран: панель — под бургером, окном.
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
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  clients.push(client);
  const view = render(
    <QueryClientProvider client={client}>
      <Home onCreate={vi.fn()} onJoin={vi.fn()} onResume={vi.fn()} theme="light" setTheme={() => {}} />
      <HelpHost />
    </QueryClientProvider>,
  );
  fireEvent.click(view.getByRole('button', { name: 'Открыть меню' }));
  const drawer = await view.findByRole('dialog', { name: 'Меню' });
  fireEvent.click(within(drawer).getByRole('button', { name: 'Поддержка' }));
  expect(await view.findByRole('dialog', { name: 'Поддержка' })).toBeInTheDocument();
  await waitFor(() => expect(view.queryByRole('dialog', { name: 'Меню' })).toBeNull());
  act(() => closeHelp());
});

it('«Автоподключение» в меню комнаты — переключатель, а не галочка (X4, R70)', async () => {
  const view = show();
  const nav = view.getByRole('navigation', { name: 'Избранное' });
  fireEvent.click(await within(nav).findByRole('button', { name: 'Действия с «Вечерний разговор»' }));
  const item = await view.findByRole('menuitemcheckbox', { name: 'Автоподключение' });
  expect(item).toHaveAttribute('aria-checked', 'false');
  // Вид — переключатель набора в третьей колонке; значок слева постоянный.
  expect(item.querySelector('.ui-switch')).not.toBeNull();
  fireEvent.click(item);
  expect(autoJoinEnabled(room.roomId)).toBe(true);
  // Щелчок меню не закрывает: видно, что переключилось (R70).
  expect(item).toHaveAttribute('aria-checked', 'true');
  expect(view.getByRole('menu')).toBeInTheDocument();
  fireEvent.click(item);
  expect(autoJoinEnabled(room.roomId)).toBe(false);
  // «?» у подписи (R173): про микрофон — описанием пункта; нажатие на значок пункт не переключает.
  expect(item).toHaveAccessibleDescription(/микрофон всегда включается сразу/);
  fireEvent.click(item.querySelector('.ui-hint')!);
  expect(autoJoinEnabled(room.roomId)).toBe(false);
  expect(item).toHaveAttribute('aria-checked', 'false');
});

it('«Закрепить» стоит слева от «…» у каждой встречи и закрепляет одним нажатием (R71)', async () => {
  const settings = vi.spyOn(favoriteGroupApi, 'settings').mockResolvedValue();
  const view = show();
  const nav = view.getByRole('navigation', { name: 'Избранное' });
  const pin = await within(nav).findByRole('button', { name: 'Закрепить «Вечерний разговор»' });
  expect(pin).toHaveAttribute('aria-pressed', 'false');
  const more = within(nav).getByRole('button', { name: 'Действия с «Вечерний разговор»' });
  // Слева от «…»: в одной группе кнопок строки и раньше неё.
  expect(pin.parentElement).toBe(more.parentElement);
  expect(pin.compareDocumentPosition(more) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  fireEvent.click(pin);
  await waitFor(() =>
    expect(settings).toHaveBeenCalledWith(room.roomId, { groupId: null, pinned: true, alias: null }),
  );
  expect(await within(nav).findByText('Закреплено')).toBeInTheDocument();
  expect(within(nav).getByRole('button', { name: 'Закрепить «Вечерний разговор»' })).toHaveAttribute(
    'aria-pressed',
    'true',
  );
  expect(within(nav).getByRole('button', { name: 'Закрепить «Вечерний разговор»' })).toHaveAttribute(
    'title',
    'Открепить',
  );
});

it('комната и в группе, и закреплена — одна строка в «Закреплено» с именем группы, группа её считает (R86)', async () => {
  const settings = vi.spyOn(favoriteGroupApi, 'settings').mockResolvedValue();
  vi.mocked(favoriteApi.list).mockResolvedValue([room, { ...daily, pinned: true } as Favorite]);
  vi.mocked(favoriteGroupApi.list).mockResolvedValue([{ id: 'work', title: 'Работа' }]);
  const view = show();
  const nav = view.getByRole('navigation', { name: 'Избранное' });
  const row = await within(nav).findByRole('button', { name: /^Дейли/ });
  expect(within(nav).getAllByRole('button', { name: /^Дейли/ })).toHaveLength(1);
  expect(row).toHaveTextContent('111-222-333 · Работа');
  expect(row.closest('section')).toHaveTextContent('Закреплено');
  // Группа не пустая: она считает закреплённую и говорит, где та.
  expect(within(nav).getByRole('button', { name: /^Работа/ })).toHaveAccessibleName(/1$/);
  expect(within(nav).getByText('Все комнаты группы закреплены — они выше')).toBeInTheDocument();
  // «Группа › Без группы» меняет группу и закрепления не снимает.
  fireEvent.click(within(nav).getByRole('button', { name: 'Действия с «Дейли»' }));
  fireEvent.click(await view.findByRole('menuitem', { name: 'Группа' }));
  fireEvent.click(await view.findByRole('menuitem', { name: 'Без группы' }, { timeout: 3000 }));
  await waitFor(
    () => expect(settings).toHaveBeenCalledWith(daily.roomId, { groupId: null, pinned: true, alias: null }),
    { timeout: 3000 },
  );
});

it('«В избранное» из истории — комната сразу в панели, без перезагрузки страницы (R162)', async () => {
  // Встреча, из которой только что вышли: в истории, но ещё не в избранном.
  recordVisit({
    roomId: daily.roomId,
    credential: 'member.secret',
    participantId: 'member',
    inviteUrl: null,
    recoverySeconds: 30,
    snapshot: { id: daily.roomId, title: daily.title, code: daily.code, closedAt: null, participants: [] },
  } as unknown as Admission);
  vi.mocked(favoriteApi.list).mockResolvedValue([room]);
  const save = vi.spyOn(favoriteApi, 'save').mockImplementation(async () => {
    vi.mocked(favoriteApi.list).mockResolvedValue([room, { ...daily, groupId: null }]);
  });
  const view = show();
  const nav = view.getByRole('navigation', { name: 'Избранное' });
  await within(nav).findByRole('button', { name: /^Вечерний разговор/ });
  expect(within(nav).queryByRole('button', { name: /^Дейли/ })).toBeNull();
  fireEvent.click(view.getByRole('button', { name: /^История/ }));
  const recent = view.getByRole('region', { name: 'История' });
  await within(recent).findByRole('button', { name: 'Вернуться: Дейли' });
  fireEvent.click(within(recent).getByRole('button', { name: 'Действия: Дейли' }));
  fireEvent.click(await view.findByRole('menuitem', { name: 'В избранное' }));
  await waitFor(() => expect(save).toHaveBeenCalled());
  expect(await within(nav).findByRole('button', { name: /^Дейли/ })).toBeInTheDocument();
  expect(within(nav).getByText('2 из 10')).toBeInTheDocument();
});

it('«История» — раздел вместо входа: недавних под входом нет, «Назад» браузера возвращает на главную (Р-169)', async () => {
  window.history.replaceState(null, '', '/');
  const view = show();
  expect(view.queryByRole('region', { name: 'История' })).toBeNull();
  const main = view.getByRole('button', { name: 'Главная' });
  expect(main).toHaveAttribute('aria-current', 'page');
  fireEvent.click(view.getByRole('button', { name: 'История' }));
  expect(view.getByRole('region', { name: 'История' })).toBeInTheDocument();
  expect(view.queryByRole('button', { name: /Новая встреча/ })).toBeNull();
  expect(main).not.toHaveAttribute('aria-current');
  act(() => window.history.back());
  expect(await view.findByRole('button', { name: /Новая встреча/ })).toBeInTheDocument();
  // С предвхода, открытого из «Истории», возвращаются в неё же.
  fireEvent.click(view.getByRole('button', { name: 'История' }));
  cleanup();
  const again = show();
  expect(again.getByRole('region', { name: 'История' })).toBeInTheDocument();
  fireEvent.click(again.getByRole('button', { name: 'Главная' }));
  expect(again.getByRole('button', { name: /Новая встреча/ })).toBeInTheDocument();
});
