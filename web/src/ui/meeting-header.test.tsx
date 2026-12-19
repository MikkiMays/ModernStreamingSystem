import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { publicApi } from '../api/client';
import { cachedFavorites, favoriteApi, type Favorite } from '../core/favorites';
import { Store } from '../core/store';
import { savePreferences } from '../core/preferences';
import type { Meeting } from '../core/meeting';
import { t } from '../i18n';
import { unknownLink } from '../media/link-quality';
import { nodeProbe } from '../media/node-probe';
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
