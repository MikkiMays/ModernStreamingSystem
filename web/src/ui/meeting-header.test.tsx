import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { ApiError, publicApi } from '../api/client';
import { cachedFavorites, favoriteApi, type Favorite } from '../core/favorites';
import { Store } from '../core/store';
import { savePreferences } from '../core/preferences';
import {
  accountApi,
  forgetAccountLocally,
  markAccountEntry,
  setSignedHint,
  unmarkAccountEntry,
  type AccountRoom,
} from '../core/telegram-account';
import type { Meeting } from '../core/meeting';
import { t } from '../i18n';
import { unknownLink } from '../media/link-quality';
import { nodeProbe } from '../media/node-probe';
import { encryptionState } from './encryption/testing';
import { headerStatus, MeetingHeader } from './MeetingHeader';

const roomId = '00000000-0000-4000-8000-000000000001';
const saved = (n: number): Favorite[] =>
  Array.from({ length: n }, (_, i) => ({
    roomId: `00000000-0000-4000-8000-${String(i + 10).padStart(12, '0')}`,
    title: `Комната ${i}`,
    code: '333444555',
    savedAt: i,
    closed: false,
    canJoin: true,
    owner: false,
    pinned: false,
  }));

function fakeMeeting(extra: Record<string, unknown> = {}, status = 'connected') {
  const now = 1_760_000_000_000;
  return {
    admission: { roomId, participantId: 'self' },
    snapshot: new Store({
      title: 'Планёрка',
      code: '333444555',
      participants: [{ id: 'self', status: 'CONNECTED', service: null }],
      ...extra,
    }),
    media: {
      state: new Store({ status }),
      outbound: new Store(null),
      link: new Store({ ...unknownLink, rttMs: 4.6 }),
      report: vi.fn(),
    },
    control: { ping: new Store<number | null>(42), state: new Store('connected') },
    ended: new Store<string | null>(null),
    encryption: new Store(null),
    serverNow: () => now,
  } as unknown as Meeting;
}

const clients: QueryClient[] = [];
function show(meeting: Meeting) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  clients.push(client);
  return render(
    <QueryClientProvider client={client}>
      <MeetingHeader meeting={meeting} canEdit={false} onInvite={() => {}} onSettings={() => {}} />
    </QueryClientProvider>,
  );
}

beforeEach(() => {
  localStorage.clear();
  sessionStorage.clear();
  unmarkAccountEntry(roomId);
  vi.spyOn(publicApi, 'capabilities').mockResolvedValue({} as never);
  vi.spyOn(favoriteApi, 'list').mockResolvedValue([]);
});
afterEach(() => {
  cleanup();
  clients.splice(0).forEach((client) => client.clear());
  vi.restoreAllMocks();
});

it('keeps a working meeting silent: no «В эфире», no theme switch in the header', () => {
  show(fakeMeeting());
  expect(screen.queryByText('В эфире')).not.toBeInTheDocument();
  expect(screen.queryByRole('status')).not.toBeInTheDocument();
  expect(screen.queryByRole('button', { name: /Тема/ })).not.toBeInTheDocument();
  expect(screen.getByRole('button', { name: 'Код встречи' })).toHaveTextContent('333-444-555');
});

it('says what is wrong next to the title, and only then', () => {
  expect(headerStatus(t, null, { status: 'CONNECTED' }, { status: 'connected' })).toBeNull();
  expect(headerStatus(t, null, { status: 'CONNECTED' }, { status: 'connecting' })?.label).toBe(
    'Подключаемся…',
  );
  expect(headerStatus(t, null, { status: 'CONNECTED' }, { status: 'recovering' })?.label).toBe(
    'Связь восстанавливается…',
  );
  expect(headerStatus(t, null, { status: 'WAITING' }, { status: 'idle' })?.label).toBe('Ожидание входа');
  expect(headerStatus(t, 'Встреча завершена', undefined, { status: 'ended' })?.label).toBe('Завершено');
  show(fakeMeeting({}, 'recovering'));
  expect(screen.getByRole('status')).toHaveTextContent('Связь восстанавливается…');
});

it('counts the meeting from the core’s start, by the server clock', () => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  try {
    show(fakeMeeting({ startedAt: 1_760_000_000_000 - 65_000 }));
    expect(screen.getByRole('timer')).toHaveTextContent('01:05');
    expect(screen.getByRole('timer')).toHaveAccessibleName('Время встречи: 1 мин');
  } finally {
    vi.useRealTimers();
  }
});

it('узла встречи в шапке нет — он только в диагностике, и при нескольких узлах (R230)', () => {
  const nodes = [
    {
      id: 'fra',
      title: { ru: 'Франкфурт' },
      rtcUrl: 'wss://fra',
      probeUrl: 'https://fra',
      control: true,
      country: 'DE',
    },
    {
      id: 'msk',
      title: { ru: 'Москва' },
      rtcUrl: 'wss://msk',
      probeUrl: 'https://msk',
      control: false,
      country: 'RU',
    },
  ];
  vi.spyOn(nodeProbe, 'refresh').mockResolvedValue({ at: 1, node: 'msk', measures: [] });
  nodeProbe.schedule(nodes);
  try {
    show(fakeMeeting({ mediaNode: 'msk' }));
    expect(screen.queryByText('Москва')).not.toBeInTheDocument();
    expect(document.querySelector('.meeting-header .ui-flag')).toBeNull();
  } finally {
    nodeProbe.schedule([]);
  }
});

it('shows no clock until the core reports a start', () => {
  show(fakeMeeting());
  expect(screen.queryByRole('timer')).not.toBeInTheDocument();
});

it('explains a full favourites list instead of offering a star that cannot work', async () => {
  vi.mocked(favoriteApi.list).mockResolvedValue(saved(10));
  show(fakeMeeting());
  const star = await screen.findByRole('button', { name: /Уберите одну, чтобы добавить эту/ });
  expect(star).toHaveAttribute('aria-disabled', 'true');
  await act(async () => star.click());
  await waitFor(() => expect(favoriteApi.list).toHaveBeenCalled());
  expect(screen.getByRole('button', { name: /В избранном уже 10 комнат/ })).toBeInTheDocument();
});

it('звезда сохраняет и сразу перечитывает избранное — и в кэш, с которого начнёт главная (R162)', async () => {
  const room = { ...saved(1)[0]!, roomId, title: 'Планёрка' };
  const save = vi.spyOn(favoriteApi, 'save').mockImplementation(async () => {
    vi.mocked(favoriteApi.list).mockResolvedValue([room]);
  });
  const remove = vi.spyOn(favoriteApi, 'remove').mockImplementation(async () => {
    vi.mocked(favoriteApi.list).mockResolvedValue([]);
  });
  show(fakeMeeting());
  await waitFor(() => expect(favoriteApi.list).toHaveBeenCalled());
  await act(async () => screen.getByRole('button', { name: 'Сохранить комнату в избранное' }).click());
  expect(save).toHaveBeenCalledOnce();
  const star = await screen.findByRole('button', { name: 'Убрать комнату из избранного' });
  expect(star).toHaveAttribute('aria-pressed', 'true');
  // Выход из встречи чистит кэш запросов (`App.home`): главная начинает с кэша устройства — он уже новый.
  expect(cachedFavorites()?.map((favorite) => favorite.roomId)).toEqual([roomId]);
  await act(async () => star.click());
  expect(remove).toHaveBeenCalledWith(roomId);
  expect(await screen.findByRole('button', { name: 'Сохранить комнату в избранное' })).toHaveAttribute(
    'aria-pressed',
    'false',
  );
});

it('PING — в строке о встрече рядом с кодом, а не плашкой поверх марки (R20)', () => {
  savePreferences({ showPing: true });
  try {
    show(fakeMeeting());
    const ping = screen.getByText(/^PING ·/);
    // Оборот до узла встречи (WebRTC), а не управляющий канал до ядра (42 мс) — владелец 09.11.
    expect(ping).toHaveTextContent('PING · 5 мс');
    expect(ping).toHaveAttribute('title', 'Задержка звука и видео до узла встречи');
    expect(ping.closest('.meeting-header__meta')).not.toBeNull();
  } finally {
    savePreferences({ showPing: false });
  }
});

it('свой показ идёт — «Вы показываете экран» и «Остановить показ», как у Meet (R183)', () => {
  const meeting = fakeMeeting();
  const stopScreen = vi.fn(async () => {});
  Object.assign(meeting.media, { stopScreen });
  show(meeting);
  expect(screen.queryByText('Вы показываете экран')).toBeNull();
  act(() => (meeting.media.state as unknown as Store<object>).set({ status: 'connected', screen: true }));
  expect(screen.getByText('Вы показываете экран')).toBeVisible();
  fireEvent.click(screen.getByRole('button', { name: 'Остановить показ' }));
  expect(stopScreen).toHaveBeenCalledOnce();
});

/*
  Встреча беседы Telegram (шаг 3, решение 14): код и ссылка-приглашение у неё не работают (ядро отвечает
  `TELEGRAM_ONLY` или как на неверный код), избранного у неё нет, а профиля устройства в Mini App нет вовсе.
  Поэтому в шапке ни кода, ни «Пригласить», ни звезды — и избранное не спрашивается.
*/
it('встреча беседы Telegram: без кода, приглашения и звезды; избранное не спрашивается', () => {
  show(Object.assign(fakeMeeting(), { telegram: true }) as Meeting);
  expect(screen.getByRole('heading', { name: 'Планёрка' })).toBeVisible();
  expect(screen.queryByRole('button', { name: 'Код встречи' })).toBeNull();
  expect(screen.queryByRole('button', { name: t(($) => $.meeting.header.inviteAll) })).toBeNull();
  expect(screen.queryByRole('button', { name: t(($) => $.meeting.header.save) })).toBeNull();
  expect(favoriteApi.list).not.toHaveBeenCalled();
  expect(localStorage.getItem('cord:profile:v1')).toBeNull();
});

/*
  Шаг 4а (Ruling 16): у встречи, чьё название меняется только в Telegram (`titleLocked`, встреча беседы), кнопка у
  названия — значок настроек, а не карандаш: карандаш обещал переименование, которого нет. Имя кнопки и то, что она
  открывает, — прежние: настройки встречи (вход, интеграции).
*/
function showEditable(meeting: Meeting, onSettings = vi.fn()) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  clients.push(client);
  render(
    <QueryClientProvider client={client}>
      <MeetingHeader meeting={meeting} canEdit onInvite={() => {}} onSettings={onSettings} />
    </QueryClientProvider>,
  );
  return onSettings;
}

it.each([
  ['titleLocked в снимке', () => fakeMeeting({ titleLocked: true })],
  ['встреча беседы Telegram', () => Object.assign(fakeMeeting(), { telegram: true }) as Meeting],
])('%s — у названия значок настроек, не карандаш; открывает настройки встречи', (_, make) => {
  const onSettings = showEditable(make());
  const button = screen.getByRole('button', { name: 'Настройки встречи' });
  expect(button.querySelector('.lucide-settings-2')).not.toBeNull();
  expect(button.querySelector('.lucide-pencil')).toBeNull();
  fireEvent.click(button);
  expect(onSettings).toHaveBeenCalledOnce();
});

it('обычная встреча — у названия карандаш', () => {
  showEditable(fakeMeeting({ titleLocked: false }));
  const button = screen.getByRole('button', { name: 'Настройки встречи' });
  expect(button.querySelector('.lucide-pencil')).not.toBeNull();
  expect(button.querySelector('.lucide-settings-2')).toBeNull();
});

/*
  Шаг 4б (задача 6): встреча Cord, привязанная к беседе, открыта мимо Mini App (`titleLocked`, `telegram` нет). Код и
  ссылка её больше не открывают (ядро — как на неверный код), поэтому ни кода, ни «Пригласить» — ни у кого. Звезда
  остаётся у создателя: его избранное по-прежнему возвращает его во встречу; у остальных её нет.
*/
it.each([
  ['участник', false],
  ['создатель', true],
])(
  'привязанная встреча в обычном вебе (%s): без кода и приглашения; звезда — только у создателя',
  (_, owner) => {
    show(
      fakeMeeting({
        titleLocked: true,
        participants: [{ id: 'self', status: 'CONNECTED', service: null, owner }],
      }),
    );
    expect(screen.getByRole('heading', { name: 'Планёрка' })).toBeVisible();
    expect(screen.queryByRole('button', { name: 'Код встречи' })).toBeNull();
    expect(screen.queryByRole('button', { name: t(($) => $.meeting.header.inviteAll) })).toBeNull();
    expect(!!screen.queryByRole('button', { name: t(($) => $.meeting.header.save) })).toBe(owner);
    if (!owner) expect(favoriteApi.list).not.toHaveBeenCalled();
  },
);

/*
  Шаг 4б (задача 7): у встречи беседы в Mini App в шапке — «Встреча беседы» (лист с привязкой, темами и отвязкой).
  Он есть у админа беседы и у создателя встречи (`you.can` — `telegram.link`, П-Ruling 5); рядовому участнику беседы
  листа нет. Контекст места Mini App кладёт во встречу (`TelegramMeeting.place`, П-Ruling 6).
*/
function placeMeeting(role: 'admin' | 'member', can: string[] = [], ended: string | null = null) {
  const open = vi.fn();
  const meeting = Object.assign(fakeMeeting({ titleLocked: true, you: { can } }), {
    telegram: true,
    context: { mode: 'telegram', rejoin: vi.fn(), place: { role, open } },
  }) as unknown as Meeting;
  meeting.ended.set(ended);
  return { meeting, open };
}

it('«Встреча беседы»: админу беседы — кнопка в шапке, открывает лист', () => {
  const { meeting, open } = placeMeeting('admin');
  show(meeting);
  fireEvent.click(screen.getByRole('button', { name: 'Встреча беседы' }));
  expect(open).toHaveBeenCalledOnce();
});

it('«Встреча беседы»: создателю встречи (telegram.link), не админу беседы — тоже', () => {
  const { meeting } = placeMeeting('member', ['telegram.link']);
  show(meeting);
  expect(screen.getByRole('button', { name: 'Встреча беседы' })).toBeVisible();
});

it('«Встреча беседы»: участнику беседы — нет; после конца встречи — ни у кого', () => {
  show(placeMeeting('member').meeting);
  expect(screen.queryByRole('button', { name: 'Встреча беседы' })).toBeNull();
  cleanup();
  show(placeMeeting('admin', [], 'Встреча завершена').meeting);
  expect(screen.queryByRole('button', { name: 'Встреча беседы' })).toBeNull();
});

it('«Встреча беседы»: обычный веб (контекста места нет) — нет', () => {
  show(fakeMeeting({ titleLocked: true, you: { can: ['telegram.link'] } }));
  expect(screen.queryByRole('button', { name: 'Встреча беседы' })).toBeNull();
});

/*
  Шаг 4б, волна 2: гость по пропуску входит со страницы `/g` встречей беседы (`{mode: 'telegram', guest: true}`) —
  листа «Встреча беседы» у него нет, даже если контекст по ошибке несёт место, а право — `telegram.link`.
*/
it('«Встреча беседы»: гостю — нет', () => {
  const meeting = Object.assign(fakeMeeting({ titleLocked: true, you: { can: ['telegram.link'] } }), {
    telegram: true,
    context: { mode: 'telegram', guest: true, rejoin: vi.fn(), place: { role: 'admin', open: vi.fn() } },
  }) as unknown as Meeting;
  show(meeting);
  expect(screen.queryByRole('button', { name: 'Встреча беседы' })).toBeNull();
});

/*
  Шаг 6 (задача 7, решение 23, Ruling 8): звезда вошедшего через Telegram сохраняет встречу в аккаунт (`web/shelf`), а
  не на профиль устройства, и предел полки устройства его не запирает. Встреча, привязанная к беседе, — звезда только
  у создателя и всегда полки устройства (в аккаунт её не положить: ядро ответит `TELEGRAM_ONLY`); у встречи беседы
  (Mini App, вход из аккаунта целью `place`) звезды нет вовсе.
*/
const shelfRow: AccountRoom = {
  roomId,
  title: 'Планёрка',
  code: '333444555',
  state: 'open',
  people: 1,
  owner: false,
  bound: false,
  pinned: false,
  alias: null,
  savedAt: '2026-12-19T10:00:00Z',
  enteredAt: '2026-12-19T10:00:00Z',
};
function signIn() {
  setSignedHint(true);
  vi.spyOn(accountApi, 'me').mockResolvedValue({
    name: 'Ника',
    username: null,
    avatar: null,
    avatarOwn: false,
    cordNo: '#CORD-1',
    invisible: false,
  });
  vi.spyOn(accountApi, 'home').mockResolvedValue({
    me: { name: 'Ника', avatar: null },
    live: [],
    places: [],
    friends: [],
    shelf: [],
  });
}

it('вошедший — звезда зовёт accountApi.save, а не избранное устройства', async () => {
  signIn();
  const save = vi.spyOn(accountApi, 'save').mockResolvedValue(shelfRow);
  const saveDevice = vi.spyOn(favoriteApi, 'save');
  vi.mocked(favoriteApi.list).mockResolvedValue(saved(10));
  show(fakeMeeting());
  await waitFor(() => expect(accountApi.home).toHaveBeenCalled());
  const star = await screen.findByRole('button', { name: 'Сохранить комнату в избранное' });
  expect(star).not.toHaveAttribute('aria-disabled');
  await act(async () => star.click());
  expect(save).toHaveBeenCalledWith(expect.objectContaining({ roomId }));
  expect(saveDevice).not.toHaveBeenCalled();
  expect(await screen.findByRole('button', { name: 'Убрать комнату из избранного' })).toHaveAttribute(
    'aria-pressed',
    'true',
  );
});

it('не вошедший — звезда зовёт favoriteApi.save', async () => {
  const saveDevice = vi.spyOn(favoriteApi, 'save').mockResolvedValue(undefined);
  const save = vi.spyOn(accountApi, 'save');
  show(fakeMeeting());
  await waitFor(() => expect(favoriteApi.list).toHaveBeenCalled());
  await act(async () => screen.getByRole('button', { name: 'Сохранить комнату в избранное' }).click());
  expect(saveDevice).toHaveBeenCalledOnce();
  expect(save).not.toHaveBeenCalled();
});

it('вошедший во встрече, привязанной к беседе (titleLocked): звезда только у создателя и — полки устройства', async () => {
  signIn();
  const saveDevice = vi.spyOn(favoriteApi, 'save').mockResolvedValue(undefined);
  const save = vi.spyOn(accountApi, 'save');
  show(
    fakeMeeting({
      titleLocked: true,
      participants: [{ id: 'self', status: 'CONNECTED', service: null, owner: true }],
    }),
  );
  await waitFor(() => expect(favoriteApi.list).toHaveBeenCalled());
  await act(async () => screen.getByRole('button', { name: 'Сохранить комнату в избранное' }).click());
  expect(saveDevice).toHaveBeenCalledOnce();
  expect(save).not.toHaveBeenCalled();
  cleanup();
  show(fakeMeeting({ titleLocked: true }));
  expect(screen.queryByRole('button', { name: t(($) => $.meeting.header.save) })).toBeNull();
});

it('встреча беседы (вход из аккаунта целью place) — звезды нет и у вошедшего', () => {
  signIn();
  show(
    Object.assign(fakeMeeting({ titleLocked: true }), {
      telegram: true,
      context: { mode: 'telegram', rejoin: vi.fn() },
    }) as unknown as Meeting,
  );
  expect(screen.queryByRole('button', { name: t(($) => $.meeting.header.save) })).toBeNull();
  expect(accountApi.home).not.toHaveBeenCalled();
});

it('встреча уже в другом аккаунте Telegram — звезда говорит это словами (LINKED_ELSEWHERE)', async () => {
  signIn();
  vi.spyOn(accountApi, 'save').mockRejectedValue(
    new ApiError(
      403,
      'LINKED_ELSEWHERE',
      'Эта встреча на этом устройстве уже связана с другим аккаунтом Telegram',
      {
        code: 'LINKED_ELSEWHERE',
      },
    ),
  );
  const meeting = fakeMeeting();
  show(meeting);
  await waitFor(() => expect(accountApi.home).toHaveBeenCalled());
  await act(async () => screen.getByRole('button', { name: 'Сохранить комнату в избранное' }).click());
  const reported = vi.mocked(meeting.media.report).mock.calls[0]![0] as ApiError;
  expect(reported.code).toBe('LINKED_ELSEWHERE');
  expect(reported.message).toBe('Эта встреча на этом устройстве уже связана с другим аккаунтом Telegram');
});

/*
  I1 итоговой проверки волны А: снять звезду со встречи на полке аккаунта, в которую вкладка вошла из аккаунта, —
  значит выйти из неё (ядро снимает связь и выводит сеанс). Сначала вопрос с последствием; без входа из аккаунта —
  как прежде, сразу.
*/
it('I1: вошёл в эту встречу из аккаунта — снять звезду только после вопроса «Убрать встречу из аккаунта?»', async () => {
  signIn();
  vi.mocked(accountApi.home).mockResolvedValue({
    me: { name: 'Ника', avatar: null },
    live: [],
    places: [],
    friends: [],
    shelf: [shelfRow],
  });
  markAccountEntry(roomId, { room: roomId });
  const remove = vi.spyOn(accountApi, 'remove').mockResolvedValue(undefined);
  show(fakeMeeting());
  const star = await screen.findByRole('button', { name: 'Убрать комнату из избранного' });
  await act(async () => star.click());
  const dialog = await screen.findByRole('dialog', { name: 'Убрать встречу из аккаунта?' });
  expect(dialog).toHaveTextContent('вы сразу из неё выйдете');
  expect(remove).not.toHaveBeenCalled();
  // Безопасный ответ — под фокусом.
  await waitFor(() => expect(document.activeElement).toHaveTextContent('Оставить'));
  fireEvent.click(screen.getByRole('button', { name: 'Оставить' }));
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  expect(remove).not.toHaveBeenCalled();
  await act(async () => star.click());
  fireEvent.click(
    within(await screen.findByRole('dialog', { name: 'Убрать встречу из аккаунта?' })).getByRole('button', {
      name: 'Убрать и выйти',
    }),
  );
  await waitFor(() => expect(remove).toHaveBeenCalledWith(roomId));
  unmarkAccountEntry(roomId);
});

it('I1: встреча на полке аккаунта, но вошёл не из аккаунта — звезда снимается сразу, без вопроса', async () => {
  signIn();
  vi.mocked(accountApi.home).mockResolvedValue({
    me: { name: 'Ника', avatar: null },
    live: [],
    places: [],
    friends: [],
    shelf: [shelfRow],
  });
  const remove = vi.spyOn(accountApi, 'remove').mockResolvedValue(undefined);
  show(fakeMeeting());
  const star = await screen.findByRole('button', { name: 'Убрать комнату из избранного' });
  await act(async () => star.click());
  await waitFor(() => expect(remove).toHaveBeenCalledWith(roomId));
  expect(screen.queryByRole('dialog')).toBeNull();
});

it('I2: звезда вошедшего создателя — и в аккаунт, и в избранное устройства (путь ведущего после удаления данных)', async () => {
  signIn();
  const save = vi.spyOn(accountApi, 'save').mockResolvedValue({ ...shelfRow, owner: true });
  const saveDevice = vi.spyOn(favoriteApi, 'save').mockResolvedValue(undefined);
  show(fakeMeeting({ participants: [{ id: 'self', status: 'CONNECTED', service: null, owner: true }] }));
  await waitFor(() => expect(accountApi.home).toHaveBeenCalled());
  await act(async () => screen.getByRole('button', { name: 'Сохранить комнату в избранное' }).click());
  expect(save).toHaveBeenCalledWith(expect.objectContaining({ roomId }));
  await waitFor(() => expect(saveDevice).toHaveBeenCalledOnce());
});

it('I2: полка устройства создателя полна — встреча всё равно в аккаунте, звезда не жалуется', async () => {
  signIn();
  vi.spyOn(accountApi, 'save').mockResolvedValue({ ...shelfRow, owner: true });
  vi.spyOn(favoriteApi, 'save').mockRejectedValue(
    new ApiError(409, 'FAVORITES_FULL', 'В избранном уже 10 комнат', { code: 'FAVORITES_FULL' }),
  );
  const meeting = fakeMeeting({
    participants: [{ id: 'self', status: 'CONNECTED', service: null, owner: true }],
  });
  show(meeting);
  await waitFor(() => expect(accountApi.home).toHaveBeenCalled());
  await act(async () => screen.getByRole('button', { name: 'Сохранить комнату в избранное' }).click());
  expect(await screen.findByRole('button', { name: 'Убрать комнату из избранного' })).toBeInTheDocument();
  expect(meeting.media.report).not.toHaveBeenCalled();
});

/*
  I1 итоговой проверки волны Б: пропуск встречи, открытой из аккаунта (`enteredByAccount`), в избранное устройства не
  кладётся никогда — на чужом компьютере запись избранного пережила бы «Выйти» и вела бы во встречу без входа. Пока
  звезда не может сохранить в аккаунт (служба ещё не ответила, вход приостановлен, вышли посреди встречи), её нет.
*/
const ACCOUNT_PASS = { credential: 'ACCOUNT-PASS' };
function fromAccount(meeting: Meeting) {
  markAccountEntry(roomId, { room: roomId });
  Object.assign(meeting.admission, ACCOUNT_PASS);
  return meeting;
}

it('I1 Б, путь 1: служба ещё не сказала, кто вошёл, — во встрече из аккаунта звезды нет, устройство не пишется', async () => {
  setSignedHint(true);
  vi.spyOn(accountApi, 'me').mockReturnValue(new Promise(() => {}));
  const saveDevice = vi.spyOn(favoriteApi, 'save').mockResolvedValue(undefined);
  show(fromAccount(fakeMeeting()));
  await waitFor(() => expect(favoriteApi.list).toHaveBeenCalled());
  await act(async () => {});
  expect(screen.queryByRole('button', { name: 'Сохранить комнату в избранное' })).toBeNull();
  expect(saveDevice).not.toHaveBeenCalled();
});

it('I1 Б, путь 2: вход приостановлен (503) — во встрече из аккаунта звезды нет', async () => {
  setSignedHint(true);
  vi.spyOn(accountApi, 'me').mockRejectedValue(
    new ApiError(503, 'TG_OFF', 'Cord в Telegram сейчас недоступен', { code: 'TG_OFF' }),
  );
  const saveDevice = vi.spyOn(favoriteApi, 'save').mockResolvedValue(undefined);
  show(fromAccount(fakeMeeting()));
  // Сбой повторяется один раз (через секунду) — после него «приостановлен».
  await waitFor(() => expect(accountApi.me).toHaveBeenCalledTimes(2), { timeout: 3000 });
  await act(async () => {});
  expect(screen.queryByRole('button', { name: 'Сохранить комнату в избранное' })).toBeNull();
  expect(saveDevice).not.toHaveBeenCalled();
});

it('I1 Б, путь 3: «Выйти» посреди встречи из аккаунта — звезда уходит, а не становится звездой устройства', async () => {
  signIn();
  const saveDevice = vi.spyOn(favoriteApi, 'save').mockResolvedValue(undefined);
  show(fromAccount(fakeMeeting()));
  await screen.findByRole('button', { name: 'Сохранить комнату в избранное' });
  // «Выйти» в настройках во встрече: отметка снята, цели входов стёрты, «пропуск аккаунта» вкладки остаётся.
  act(() => forgetAccountLocally());
  await waitFor(() =>
    expect(screen.queryByRole('button', { name: 'Сохранить комнату в избранное' })).toBeNull(),
  );
  expect(saveDevice).not.toHaveBeenCalled();
});

it('I1 Б, путь 4: создатель, вошедший из аккаунта, — звезда только в аккаунт, не в избранное устройства', async () => {
  signIn();
  const save = vi.spyOn(accountApi, 'save').mockResolvedValue({ ...shelfRow, owner: true });
  const saveDevice = vi.spyOn(favoriteApi, 'save').mockResolvedValue(undefined);
  show(
    fromAccount(
      fakeMeeting({ participants: [{ id: 'self', status: 'CONNECTED', service: null, owner: true }] }),
    ),
  );
  await waitFor(() => expect(accountApi.home).toHaveBeenCalled());
  await act(async () => screen.getByRole('button', { name: 'Сохранить комнату в избранное' }).click());
  expect(save).toHaveBeenCalledWith(expect.objectContaining({ roomId, credential: 'ACCOUNT-PASS' }));
  expect(await screen.findByRole('button', { name: 'Убрать комнату из избранного' })).toBeInTheDocument();
  expect(saveDevice).not.toHaveBeenCalled();
});

it('зашифрованная встреча: знак стоит первым в строке о встрече, у открытой его нет, у законченной — тоже', () => {
  const meeting = fakeMeeting();
  show(meeting);
  expect(screen.queryByRole('button', { name: 'Шифрование' })).not.toBeInTheDocument();
  act(() => meeting.encryption.set(encryptionState()));
  const mark = screen.getByRole('button', { name: 'Шифрование' });
  expect(mark.parentElement!.firstElementChild).toBe(mark);
  expect(mark.compareDocumentPosition(screen.getByRole('button', { name: 'Код встречи' }))).toBe(
    Node.DOCUMENT_POSITION_FOLLOWING,
  );
  act(() => meeting.ended.set('Встреча завершена'));
  expect(screen.queryByRole('button', { name: 'Шифрование' })).not.toBeInTheDocument();
});
