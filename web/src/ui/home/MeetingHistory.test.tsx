import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Admission } from '../../api/types';
import { favoriteApi, type Favorite } from '../../core/favorites';
import { rememberMode } from '../../core/meeting-mode';
import { listRecent, readCreateTitle, recordVisit, type Presence } from '../../core/recent-meetings';
import { ToastProvider } from '../kit';
import { MeetingHistory, canReturn } from './MeetingHistory';

const presence = vi.hoisted(() => ({ answers: [] as Presence[], fail: false }));
/** Ответ ядра на снимок по пропуску из списка: `status` — отказ с этим кодом. */
const room = vi.hoisted(() => ({ status: 0, closedAt: null as number | null }));
vi.mock('../../core/recent-meetings', async (original) => ({
  ...(await original<typeof import('../../core/recent-meetings')>()),
  fetchPresence: async () => {
    if (presence.fail) throw new Error('Нет связи');
    return new Map(presence.answers.map((answer) => [answer.roomId, answer]));
  },
}));
vi.mock('../../api/client', async (original) => ({
  ...(await original<typeof import('../../api/client')>()),
  RoomApi: class {
    constructor(readonly admission: Admission) {}
    snapshot = async () => {
      if (room.status) throw Object.assign(new Error('Отказ'), { status: room.status });
      return {
        ...this.admission.snapshot,
        id: this.admission.roomId,
        title: 'Снимок',
        closedAt: room.closedAt,
      };
    };
  },
}));

const admission = (roomId: string, closedAt: number | null = null) =>
  ({
    roomId,
    credential: `${roomId}.secret`,
    participantId: `${roomId}-me`,
    inviteUrl: null,
    recoverySeconds: 30,
    snapshot: {
      id: roomId,
      title: `Встреча ${roomId}`,
      code: '123456789',
      closedAt,
      participants: [{ id: `${roomId}-me`, name: 'Я', owner: true }],
    },
  }) as unknown as Admission;

function show(onJoin = vi.fn(), onCreate = vi.fn()) {
  render(
    <QueryClientProvider client={new QueryClient()}>
      <ToastProvider>
        <MeetingHistory onJoin={onJoin} onCreate={onCreate} />
      </ToastProvider>
    </QueryClientProvider>,
  );
  return { onJoin, onCreate };
}

const saved = (roomId: string): Favorite => ({
  roomId,
  title: `Встреча ${roomId}`,
  code: '123456789',
  savedAt: 1,
  closed: false,
  canJoin: true,
  owner: false,
  pinned: false,
});

describe('«История» (Р-169)', () => {
  beforeEach(() => {
    localStorage.clear();
    sessionStorage.clear();
    presence.answers = [];
    presence.fail = false;
    room.status = 0;
    room.closedAt = null;
    vi.spyOn(favoriteApi, 'list').mockResolvedValue([]);
  });
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it('пусто — говорит, что здесь будет, и чистить нечего', () => {
    show();
    expect(screen.getByRole('heading', { level: 1, name: 'История' })).toBeInTheDocument();
    expect(screen.getByText('Здесь появятся ваши встречи')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Очистить' })).toBeNull();
  });

  it('идущая — в «Активных»: вся карточка — одна кнопка «Вернуться» тем же участником (R162)', async () => {
    recordVisit(admission('live'));
    presence.answers = [{ roomId: 'live', state: 'live', people: 3, title: 'Дейли', code: '123456789' }];
    const { onJoin, onCreate } = show();
    const card = await screen.findByRole('button', { name: 'Вернуться: Дейли' });
    expect(card.closest('section')).toHaveAccessibleName('Активные');
    // Слова действия на карточке нет (R177): оно только в имени для диктора; код, время и люди — описанием.
    expect(card).not.toHaveTextContent('Вернуться');
    expect(card).toHaveAccessibleDescription(/^\d\d:\d\d · 123-456-789 3 человека$/);
    // Внутри карточки нет ни одной другой кнопки: «…» — рядом, а не в ней.
    expect(within(card).queryAllByRole('button')).toEqual([]);
    expect(card.closest('li')!.querySelectorAll('button')).toHaveLength(2);
    fireEvent.click(card);
    await waitFor(() => expect(onJoin).toHaveBeenCalled());
    expect(onCreate).not.toHaveBeenCalled();
    expect(onJoin.mock.calls[0]![0]).toMatchObject({
      kind: 'recent',
      admission: {
        roomId: 'live',
        credential: 'live.secret',
        participantId: 'live-me',
        snapshot: { title: 'Снимок' },
      },
    });
  });

  it('прошлые — по дням, и ни одна не нажимается: в строке только «…»', async () => {
    const now = new Date();
    const at = (days: number, hour: number) =>
      new Date(now.getFullYear(), now.getMonth(), now.getDate() - days, hour, 5).getTime();
    recordVisit(admission('old', 1), at(3, 9));
    recordVisit(admission('eve', 1), at(1, 21));
    recordVisit(admission('eve2', 1), at(1, 22));
    recordVisit(admission('now', 1), Date.now());
    presence.answers = ['old', 'eve', 'eve2', 'now'].map((roomId) => ({
      roomId,
      state: 'gone',
      people: 0,
      title: null,
      code: null,
    }));
    const { onJoin, onCreate } = show();
    const yesterday = screen.getByRole('region', { name: 'Вчера' });
    const rows = within(yesterday).getAllByRole('listitem');
    expect(rows.map((row) => row.textContent)).toEqual([
      '22:05Встреча eve2123-456-789',
      '21:05Встреча eve123-456-789',
    ]);
    expect(within(rows[0]!).getAllByRole('button')).toHaveLength(1);
    fireEvent.click(within(rows[0]!).getByText('Встреча eve2'));
    expect(onJoin).not.toHaveBeenCalled();
    expect(onCreate).not.toHaveBeenCalled();
    expect(within(screen.getByRole('region', { name: 'Сегодня' })).getByText('Встреча now')).toBeVisible();
    const third = new Date(at(3, 9)).toLocaleDateString('ru', {
      weekday: 'long',
      day: 'numeric',
      month: 'long',
    });
    expect(within(screen.getByRole('region', { name: third })).getByText('Встреча old')).toBeVisible();
    expect(screen.queryByRole('region', { name: 'Активные' })).toBeNull();
  });

  it('«…» прошлой — создать новую с тем же названием', async () => {
    recordVisit(admission('done', 1000));
    const { onCreate, onJoin } = show();
    fireEvent.click(await screen.findByRole('button', { name: 'Действия: Встреча done' }));
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Создать с тем же названием' }));
    expect(onCreate.mock.calls).toEqual([['open']]);
    expect(onJoin).not.toHaveBeenCalled();
    expect(readCreateTitle()).toBe('Встреча done');
  });

  it('прошлая была шифрованной — и новая с тем же названием шифрованная (Р-210)', async () => {
    recordVisit(admission('sealed', 1000));
    rememberMode('sealed', 1);
    const { onCreate } = show();
    fireEvent.click(await screen.findByRole('button', { name: 'Действия: Встреча sealed' }));
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Создать с тем же названием' }));
    expect(onCreate.mock.calls).toEqual([['sealed']]);
    expect(readCreateTitle()).toBe('Встреча sealed');
  });

  it('вернуться можно только туда, где встреча есть: ответ ядра главнее записи', () => {
    const entry = { roomId: 'a', code: '1', title: 'A', creator: false, lastAt: 1, credential: 'c' };
    const answer = { roomId: 'a', state: 'live', people: 2, title: null, code: null } as const;
    // Сохранённую встречу снова открыли из избранного: в записи «завершена», а она идёт.
    expect(canReturn({ ...entry, closedAt: 5 }, answer)).toBe(true);
    expect(canReturn(entry, { ...answer, state: 'open' })).toBe(true);
    expect(canReturn(entry, { ...answer, state: 'closed' })).toBe(false);
    expect(canReturn(entry, { ...answer, state: 'gone' })).toBe(false);
    // Ответа ещё нет — не обещаем; ядро не ответило вовсе — можно попробовать, но не в завершённую.
    expect(canReturn(entry)).toBe(false);
    expect(canReturn(entry, undefined, true)).toBe(true);
    expect(canReturn({ ...entry, closedAt: 5 }, undefined, true)).toBe(false);
    expect(canReturn({ ...entry, credential: undefined }, undefined, true)).toBe(false);
  });

  it('встреча кончилась между опросами — так и сказано, и она уходит в прошлые', async () => {
    recordVisit(admission('gone'));
    presence.answers = [{ roomId: 'gone', state: 'live', people: 1, title: 'Встреча gone', code: '1' }];
    room.status = 404;
    const { onJoin, onCreate } = show();
    fireEvent.click(await screen.findByRole('button', { name: 'Вернуться: Встреча gone' }));
    expect(await screen.findByText('Встреча уже закончилась')).toBeInTheDocument();
    await waitFor(() => expect(screen.queryByRole('region', { name: 'Активные' })).toBeNull());
    expect(within(screen.getByRole('region', { name: 'Сегодня' })).getByText('Встреча gone')).toBeVisible();
    expect(listRecent()[0]!.closedAt).toBeTypeOf('number');
    expect(onJoin).not.toHaveBeenCalled();
    expect(onCreate).not.toHaveBeenCalled();
  });

  it('пропуск больше не годится (403) — вход по коду, как гость, но в эту же встречу: код из списка назвал сервер', async () => {
    recordVisit(admission('kicked'));
    presence.fail = true;
    room.status = 403;
    const { onJoin } = show();
    fireEvent.click(await screen.findByRole('button', { name: 'Вернуться: Встреча kicked' }));
    await waitFor(() =>
      expect(onJoin).toHaveBeenCalledWith({
        ...{ kind: 'code', code: '123456789' },
        expect: { room: 'kicked', encrypted: null },
      }),
    );
  });

  it('«…» — в избранное и обратно; пункт знает, что встреча уже там (R162)', async () => {
    recordVisit(admission('fav'));
    presence.answers = [{ roomId: 'fav', state: 'open', people: 0, title: null, code: null }];
    const save = vi.spyOn(favoriteApi, 'save').mockImplementation(async () => {
      vi.mocked(favoriteApi.list).mockResolvedValue([saved('fav')]);
    });
    const remove = vi.spyOn(favoriteApi, 'remove').mockImplementation(async () => {
      vi.mocked(favoriteApi.list).mockResolvedValue([]);
    });
    show();
    await screen.findByRole('button', { name: 'Вернуться: Встреча fav' });
    fireEvent.click(await screen.findByRole('button', { name: 'Действия: Встреча fav' }));
    fireEvent.click(await screen.findByRole('menuitem', { name: 'В избранное' }));
    await waitFor(() => expect(save).toHaveBeenCalledWith({ roomId: 'fav', credential: 'fav.secret' }));
    expect(await screen.findByText('Встреча в избранном')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Действия: Встреча fav' }));
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Убрать из избранного' }));
    await waitFor(() => expect(remove).toHaveBeenCalledWith('fav'));
    expect(await screen.findByText('Встреча убрана из избранного')).toBeInTheDocument();
  });

  it('«Очистить» спрашивает и убирает весь список', async () => {
    recordVisit(admission('a'));
    show();
    fireEvent.click(await screen.findByRole('button', { name: 'Очистить' }));
    const dialog = await screen.findByRole('dialog', { name: 'Очистить историю?' });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Очистить' }));
    await waitFor(() => expect(screen.queryByText('Встреча a')).toBeNull());
  });
});
