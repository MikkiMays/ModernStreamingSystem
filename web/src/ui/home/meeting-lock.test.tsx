import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Admission } from '../../api/types';
import { setChannelFactory, type Channel } from '../../core/active-meeting';
import { favoriteGroupApi } from '../../core/favorite-groups';
import { favoriteApi, type Favorite } from '../../core/favorites';
import { openInvite } from '../../core/invitation';
import { encryptionOffered } from '../../core/meeting-encryption';
import { rememberedRooms, rememberMode } from '../../core/meeting-mode';
import { markSeen } from '../../core/onboarding';
import { recordVisit, type Presence } from '../../core/recent-meetings';
import { accountApi, setSignedHint, type AccountHome, type AccountMe } from '../../core/telegram-account';
import { Home } from '../Home';
import { ToastProvider } from '../kit';
import { MeetingHistory } from './MeetingHistory';

/*
  Замок у шифрованных встреч в «Истории» и «Избранном» (Р-196). Знает о них только это устройство: оно в них входило.
  Открытая встреча и та, о которой ничего не известно, рисуются прежней разметкой.
*/
vi.mock('../Settings', () => ({ Settings: () => null }));
vi.mock('../../core/download', () => ({ windowsRelease: async () => null }));
const presence = vi.hoisted(() => ({ answers: [] as unknown[] }));
vi.mock('../../core/recent-meetings', async (original) => ({
  ...(await original<typeof import('../../core/recent-meetings')>()),
  fetchPresence: async () =>
    new Map((presence.answers as Presence[]).map((answer) => [answer.roomId, answer])),
}));

const WORDS = 'Зашифрованная встреча';
const DAY = 24 * 60 * 60 * 1000;
/** Своя у каждого теста: запомненное держит и страница, а не одно хранилище. */
let room = '';
let rooms = 0;

const admission = (roomId: string) =>
  ({
    roomId,
    credential: `${roomId}.secret`,
    participantId: 'me',
    snapshot: {
      id: roomId,
      title: 'Планёрка',
      code: '123456789',
      closedAt: null,
      participants: [{ id: 'me' }],
    },
  }) as unknown as Admission;
const saved = (extra: Partial<Favorite> = {}): Favorite => ({
  roomId: room,
  title: 'Планёрка',
  code: '123456789',
  savedAt: 1,
  closed: false,
  canJoin: true,
  owner: false,
  pinned: false,
  ...extra,
});
const inTree = (children: React.ReactNode) =>
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <ToastProvider>{children}</ToastProvider>
    </QueryClientProvider>,
  );

/** Четыре строки, где бывает название встречи: каждая рисуется и отдаёт себя. */
const lists = {
  'идущая в «Истории»': async () => {
    recordVisit(admission(room));
    presence.answers = [{ roomId: room, state: 'live', people: 3, title: null, code: null }];
    inTree(<MeetingHistory onJoin={vi.fn()} onCreate={vi.fn()} />);
    return screen.findByRole('button', { name: /^Вернуться: Планёрка/ });
  },
  'прошлая в «Истории»': async () => {
    recordVisit(admission(room));
    presence.answers = [{ roomId: room, state: 'gone', people: 0, title: null, code: null }];
    inTree(<MeetingHistory onJoin={vi.fn()} onCreate={vi.fn()} />);
    return (await screen.findByText('Планёрка')).closest('li')!;
  },
  'избранная на устройстве': async () => {
    vi.mocked(favoriteApi.list).mockResolvedValue([saved({ alias: 'Моя планёрка' } as Partial<Favorite>)]);
    inTree(<Home onCreate={vi.fn()} onJoin={vi.fn()} theme="light" setTheme={vi.fn()} />);
    return (await screen.findByText('Моя планёрка')).closest('button')!;
  },
  'избранная в аккаунте': async () => {
    setSignedHint(true);
    vi.spyOn(accountApi, 'me').mockResolvedValue({ name: 'Ника' } as AccountMe);
    vi.spyOn(accountApi, 'home').mockResolvedValue({
      me: { name: 'Ника', avatar: null },
      live: [],
      places: [],
      friends: [],
      shelf: [
        {
          roomId: room,
          title: 'Планёрка',
          code: '123456789',
          state: 'open',
          people: 0,
          owner: false,
          bound: false,
          pinned: false,
          alias: 'Наша планёрка',
          savedAt: '2026-12-19T10:00:00Z',
          enteredAt: '2026-12-19T11:00:00Z',
        },
      ],
    } as AccountHome);
    inTree(<Home onCreate={vi.fn()} onJoin={vi.fn()} theme="light" setTheme={vi.fn()} />);
    return (await screen.findByText('Наша планёрка')).closest('button')!;
  },
};
const each = it.each(Object.entries(lists));
const lock = (row: HTMLElement) => row.querySelector('.lucide-lock');

beforeEach(() => {
  room = `10111213-1415-4617-8819-${String(++rooms).padStart(12, '0')}`;
  localStorage.clear();
  sessionStorage.clear();
  presence.answers = [];
  markSeen('tour');
  const silent: Channel = { postMessage() {}, addEventListener() {}, removeEventListener() {}, close() {} };
  setChannelFactory(() => silent);
  vi.stubGlobal('matchMedia', (query: string) => ({
    matches: query.includes('min-width'),
    media: query,
    addEventListener() {},
    removeEventListener() {},
  }));
  vi.spyOn(favoriteApi, 'list').mockResolvedValue([]);
  vi.spyOn(favoriteGroupApi, 'list').mockResolvedValue([]);
});
afterEach(() => {
  cleanup();
  setSignedHint(false);
  encryptionOffered.set('off');
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('замок у шифрованной встречи', () => {
  each(
    '%s: стоит сразу за названием, словами — подсказкой и диктору; кнопкой он не становится',
    async (_, show) => {
      rememberMode(room, 1);
      const row = await show();
      const mark = lock(row)!.parentElement!;
      expect(mark).toHaveAttribute('title', WORDS);
      expect(mark).toHaveTextContent(WORDS);
      expect(mark.previousElementSibling).toHaveTextContent(/ланёрка$/);
      expect(lock(row)).toHaveAttribute('aria-hidden', 'true');
      expect(mark.closest('button')).toBe(row.closest('button'));
    },
  );

  each('%s: открытая — прежней разметкой, без замка и места под него', async (_, show) => {
    const row = await show();
    expect(lock(row)).toBeNull();
    expect(row).not.toHaveTextContent(WORDS);
    const name = within(row).getByText(/ланёрка$/);
    expect(name.parentElement).toHaveClass(
      row.tagName === 'LI' ? 'home-past' : row.className.replace('__open', '__text'),
      { exact: true },
    );
  });

  each('%s: память истекла — неизвестно, и замка нет', async (_, show) => {
    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() - 91 * DAY });
    rememberMode(room, 1);
    vi.useRealTimers();
    expect(lock(await show())).toBeNull();
  });

  each('%s: ссылку с секретом открыли, но по ней не входили — замка нет', async (_, show) => {
    const link = `${location.origin}/join/${room}#invite=${'i'.repeat(43)}&k=QEFCQ0RFRkdISUpLTE1OTw`;
    expect(openInvite(link)).toMatchObject({ roomId: room, secret: { k: 'QEFCQ0RFRkdISUpLTE1OTw' } });
    expect(lock(await show())).toBeNull();
  });

  each('%s: сервер шифрования больше не предлагает — встреча всё равно шифрованная', async (_, show) => {
    encryptionOffered.set('off');
    rememberMode(room, 1);
    expect(lock(await show())).not.toBeNull();
  });

  each('%s: вернулись из встречи, которая оказалась шифрованной, — замок появился', async (_, show) => {
    expect(lock(await show())).toBeNull();
    cleanup();
    rememberMode(room, 1);
    expect(lock(await show())).not.toBeNull();
  });

  each('%s: вошла в неё соседняя вкладка — замок появляется и здесь', async (_, show) => {
    const row = await show();
    localStorage.setItem('cord:e2ee:rooms:v1', JSON.stringify({ [room]: { mode: 1, at: Date.now() } }));
    act(() => void window.dispatchEvent(new StorageEvent('storage', { key: 'cord:e2ee:rooms:v1' })));
    expect(lock(row)).not.toBeNull();
  });
});

describe('имя строки для диктора', () => {
  it('идущая: «Вернуться: …» и слова о шифровании; код, время и люди — описанием, как были', async () => {
    rememberMode(room, 1);
    const row = await lists['идущая в «Истории»']();
    expect(row).toHaveAccessibleName(`Вернуться: Планёрка. ${WORDS}`);
    expect(row).toHaveAccessibleDescription(/^\d\d:\d\d · 123-456-789 3 человека$/);
  });

  it('идущая открытая — ровно прежнее', async () => {
    expect(await lists['идущая в «Истории»']()).toHaveAccessibleName('Вернуться: Планёрка');
  });

  it('кнопки рядом зовут встречу по-прежнему — без слов о шифровании', async () => {
    rememberMode(room, 1);
    const row = await lists['избранная на устройстве']();
    const names = within(row.closest('li')!)
      .getAllByRole('button')
      .slice(1)
      .map((button) => button.getAttribute('aria-label'));
    expect(names).toHaveLength(2);
    expect(names.join()).not.toContain(WORDS);
  });
});

describe('название правят на месте', () => {
  it.each(['избранная на устройстве', 'избранная в аккаунте'] as const)(
    '%s: замка нет, пока правят',
    async (list) => {
      rememberMode(room, 1);
      const row = await lists[list]();
      const item = row.closest('li')!;
      fireEvent.keyDown(row, { key: 'F2' });
      const field = within(item).getByRole('textbox');
      expect(lock(item)).toBeNull();
      fireEvent.keyDown(field, { key: 'Escape' });
      expect(lock(item)).not.toBeNull();
    },
  );
});

describe('память устройства списком', () => {
  it('те же встречи, что у `rememberedMode`: истёкшей нет, и с устройства она стёрта', () => {
    localStorage.setItem(
      'cord:e2ee:rooms:v1',
      JSON.stringify({ [room]: { mode: 1, at: Date.now() - 91 * DAY }, other: { mode: 1, at: Date.now() } }),
    );
    expect(rememberedRooms()).toContain('other');
    expect(rememberedRooms()).not.toContain(room);
    expect(localStorage.getItem('cord:e2ee:rooms:v1')).not.toContain(room);
  });
});
