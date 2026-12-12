import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ApiError } from '../api/client';
import type { Meeting } from '../core/meeting';
import { Store } from '../core/store';
import { MeetingSettings } from './MeetingSettings';

/*
  «Настройки встречи» (R53–R56, r103-30): без «Меняет только организатор…», интеграции —
  переключателем без «Громкость каждый всё равно ставит себе сам», «Кто может войти» — сегментом.
*/

afterEach(cleanup);

function fakeMeeting(
  integrationsAllowed = true,
  {
    telegram = false,
    approvalRequired = false,
    titleLocked,
  }: { telegram?: boolean; approvalRequired?: boolean; titleLocked?: boolean } = {},
) {
  return {
    telegram,
    snapshot: new Store({
      title: 'Наша встреча',
      approvalRequired,
      integrationsAllowed,
      ...(titleLocked === undefined ? {} : { titleLocked }),
    }),
    api: {
      integrations: vi.fn(() => Promise.resolve()),
      settings: vi.fn((_settings: { title: string; approvalRequired: boolean }) => Promise.resolve()),
    },
    refresh: vi.fn(() => Promise.resolve()),
  } as unknown as Meeting & {
    snapshot: Store<Record<string, unknown>>;
    api: { integrations: ReturnType<typeof vi.fn>; settings: ReturnType<typeof vi.fn> };
    refresh: ReturnType<typeof vi.fn>;
  };
}

const dialog = () => screen.getByRole('dialog', { name: 'Настройки встречи' });

describe('«Настройки встречи»', () => {
  it('без лишних пояснений (R54, R56) и без заголовка «Интеграции»', () => {
    render(<MeetingSettings meeting={fakeMeeting()} open onOpenChange={vi.fn()} />);
    expect(dialog()).not.toHaveTextContent('Меняет только организатор');
    expect(dialog()).not.toHaveTextContent('Остальные увидят это сразу');
    expect(dialog()).not.toHaveTextContent('Громкость каждый');
    expect(dialog()).not.toHaveTextContent(/галочк/i);
    expect(dialog()).not.toHaveAttribute('aria-describedby');
    expect(within(dialog()).queryByRole('heading', { name: 'Интеграции' })).toBeNull();
  });

  it('интеграции — переключатель, а не галочка (R55, X4)', () => {
    render(<MeetingSettings meeting={fakeMeeting()} open onOpenChange={vi.fn()} />);
    expect(within(dialog()).queryByRole('checkbox')).toBeNull();
    const integrations = within(dialog()).getByRole('switch', {
      name: /Разрешить интеграции всем участникам/,
    });
    expect(integrations).toBeChecked();
    expect(dialog()).toHaveTextContent('Иначе кинозал и музыку добавляете и убираете только вы.');
    fireEvent.click(integrations);
    expect(integrations).not.toBeChecked();
  });

  it('«Кто может войти» — сегмент из двух; под ним — что значит выбранное (R53)', () => {
    render(<MeetingSettings meeting={fakeMeeting()} open onOpenChange={vi.fn()} />);
    const access = within(dialog()).getByRole('radiogroup', { name: 'Кто может войти' });
    const open = within(access).getByRole('radio', { name: 'Сразу по ссылке' });
    const approval = within(access).getByRole('radio', { name: 'С подтверждения' });
    expect(open).toBeChecked();
    expect(dialog()).toHaveTextContent('Кто открыл приглашение, тот и вошёл.');
    fireEvent.click(approval);
    expect(approval).toBeChecked();
    expect(dialog()).toHaveTextContent('Каждый входящий ждёт, пока вы его впустите.');
    expect(dialog()).not.toHaveTextContent('Кто открыл приглашение, тот и вошёл.');
  });

  it('«Сохранить» выключена, пока ничего не поменялось; сохранение — обе ручки ядра и закрытие', async () => {
    const meeting = fakeMeeting();
    const onOpenChange = vi.fn();
    render(<MeetingSettings meeting={meeting} open onOpenChange={onOpenChange} />);
    const save = within(dialog()).getByRole('button', { name: 'Сохранить' });
    expect(save).toBeDisabled();
    expect(dialog()).not.toHaveTextContent('Ничего не поменялось');
    fireEvent.click(within(dialog()).getByRole('switch', { name: /Разрешить интеграции/ }));
    expect(save).toBeEnabled();
    fireEvent.click(save);
    await waitFor(() => expect(onOpenChange).toHaveBeenCalledWith(false));
    expect(meeting.api.integrations).toHaveBeenCalledWith(false);
    expect(meeting.api.settings).toHaveBeenCalledWith({ title: 'Наша встреча', approvalRequired: false });
  });

  it('обычная встреча — выбор «Кто может войти» на месте, строки про беседу нет', () => {
    render(<MeetingSettings meeting={fakeMeeting()} open onOpenChange={vi.fn()} />);
    expect(within(dialog()).getByRole('radiogroup', { name: 'Кто может войти' })).toBeInTheDocument();
    expect(dialog()).toHaveTextContent('Ссылка и код у встречи не меняются.');
    expect(dialog()).not.toHaveTextContent('Входят участники беседы');
  });

  /*
    Встреча беседы Telegram (M7): участников беседы служба впускает мимо лобби, приглашений по ссылке и коду у неё
    нет. «С подтверждения» обещало бы лобби, которого не будет, — вместо выбора одна строка о том, кто входит.
  */
  it('встреча беседы: выбора входа нет, есть «Входят участники беседы»; сохранение шлёт approvalRequired снимка', async () => {
    const meeting = fakeMeeting(true, { telegram: true, approvalRequired: true });
    const onOpenChange = vi.fn();
    render(<MeetingSettings meeting={meeting} open onOpenChange={onOpenChange} />);
    expect(dialog()).toHaveTextContent('Входят участники беседы');
    expect(within(dialog()).queryByRole('radiogroup')).toBeNull();
    expect(within(dialog()).queryByRole('radio')).toBeNull();
    for (const gone of [
      'Кто может войти',
      'Сразу по ссылке',
      'С подтверждения',
      'Каждый входящий ждёт',
      'Кто открыл приглашение',
      'Ссылка и код у встречи не меняются',
    ])
      expect(dialog()).not.toHaveTextContent(gone);
    // Интеграции — как у любой встречи.
    const integrations = within(dialog()).getByRole('switch', { name: /Разрешить интеграции/ });
    expect(integrations).toBeChecked();
    fireEvent.click(integrations);
    fireEvent.click(within(dialog()).getByRole('button', { name: 'Сохранить' }));
    await waitFor(() => expect(onOpenChange).toHaveBeenCalledWith(false));
    expect(meeting.api.settings).toHaveBeenCalledWith({ title: 'Наша встреча', approvalRequired: true });
  });
});

/*
  Шаг 4а (решение владельца 12.12): встреча беседы называется как беседа или тема, и в Cord её не переименовать —
  ядро отвечает `409 TITLE_LOCKED` на другое название (`snapshot.titleLocked`). Поле, которое нельзя сохранить, —
  обман: вместо него название текстом и строка, откуда оно. Встреча, созданная до шага 4а со своим названием, при
  первом же открытии называется как беседа (Review Focus 4), и организатор видит это название текстом, без поля.
*/
describe('«Настройки встречи»: название из Telegram', () => {
  const FROM_TELEGRAM = 'Название — из Telegram. Переименуйте беседу или тему, и встреча переименуется сама.';

  it('встреча беседы: поля названия нет, название текстом; сохранение интеграций шлёт прежнее название', async () => {
    const meeting = fakeMeeting(true, { telegram: true, titleLocked: true });
    const onOpenChange = vi.fn();
    render(<MeetingSettings meeting={meeting} open onOpenChange={onOpenChange} />);
    expect(within(dialog()).queryByRole('textbox')).toBeNull();
    expect(within(dialog()).getByText('Наша встреча')).toBeVisible();
    expect(dialog()).toHaveTextContent(FROM_TELEGRAM);
    const save = within(dialog()).getByRole('button', { name: 'Сохранить' });
    // Менять в названии нечего — «Сохранить» ждёт изменения интеграций (у беседы вход не выбирается).
    expect(save).toBeDisabled();
    fireEvent.click(within(dialog()).getByRole('switch', { name: /Разрешить интеграции/ }));
    expect(save).toBeEnabled();
    fireEvent.click(save);
    await waitFor(() => expect(onOpenChange).toHaveBeenCalledWith(false));
    expect(meeting.api.integrations).toHaveBeenCalledWith(false);
    expect(meeting.api.settings).toHaveBeenCalledWith({ title: 'Наша встреча', approvalRequired: false });
  });

  it('meeting.telegram без titleLocked (ядро старше шага 4а) — тоже без поля', () => {
    render(<MeetingSettings meeting={fakeMeeting(true, { telegram: true })} open onOpenChange={vi.fn()} />);
    expect(within(dialog()).queryByRole('textbox')).toBeNull();
    expect(dialog()).toHaveTextContent(FROM_TELEGRAM);
  });

  it('titleLocked в снимке вне Mini App — так же без поля; вход выбирается, и «Сохранить» видит его', async () => {
    const meeting = fakeMeeting(true, { titleLocked: true });
    const onOpenChange = vi.fn();
    render(<MeetingSettings meeting={meeting} open onOpenChange={onOpenChange} />);
    expect(within(dialog()).queryByRole('textbox')).toBeNull();
    expect(within(dialog()).getByText('Наша встреча')).toBeVisible();
    expect(dialog()).toHaveTextContent(FROM_TELEGRAM);
    const save = within(dialog()).getByRole('button', { name: 'Сохранить' });
    expect(save).toBeDisabled();
    fireEvent.click(within(dialog()).getByRole('radio', { name: 'С подтверждения' }));
    expect(save).toBeEnabled();
    fireEvent.click(save);
    await waitFor(() => expect(onOpenChange).toHaveBeenCalledWith(false));
    expect(meeting.api.settings).toHaveBeenCalledWith({ title: 'Наша встреча', approvalRequired: true });
    expect(meeting.api.integrations).not.toHaveBeenCalled();
  });

  it('обычная встреча — поле названия на месте, строки про Telegram нет', async () => {
    const meeting = fakeMeeting(true, { titleLocked: false });
    const onOpenChange = vi.fn();
    render(<MeetingSettings meeting={meeting} open onOpenChange={onOpenChange} />);
    const title = within(dialog()).getByRole('textbox', { name: 'Название встречи' });
    expect(title).toHaveValue('Наша встреча');
    expect(dialog()).not.toHaveTextContent('Название — из Telegram');
    fireEvent.change(title, { target: { value: 'Вечер' } });
    fireEvent.click(within(dialog()).getByRole('button', { name: 'Сохранить' }));
    await waitFor(() => expect(onOpenChange).toHaveBeenCalledWith(false));
    expect(meeting.api.settings).toHaveBeenCalledWith({ title: 'Вечер', approvalRequired: false });
  });

  /*
    Службе переименование беседы приходит в любой момент. Название уходит ядру из снимка в миг сохранения, а не из
    того, что было при открытии окна: иначе ядро ответило бы `409 TITLE_LOCKED` на старое название.
  */
  it('беседу переименовали, пока окно открыто, — текст и сохранение берут новое название', async () => {
    const meeting = fakeMeeting(true, { telegram: true, titleLocked: true });
    const onOpenChange = vi.fn();
    render(<MeetingSettings meeting={meeting} open onOpenChange={onOpenChange} />);
    fireEvent.click(within(dialog()).getByRole('switch', { name: /Разрешить интеграции/ }));
    act(() => meeting.snapshot.set({ ...meeting.snapshot.get(), title: 'Север' }));
    expect(within(dialog()).getByText('Север')).toBeVisible();
    fireEvent.click(within(dialog()).getByRole('button', { name: 'Сохранить' }));
    await waitFor(() => expect(onOpenChange).toHaveBeenCalledWith(false));
    expect(meeting.api.settings).toHaveBeenCalledWith({ title: 'Север', approvalRequired: false });
  });

  /*
    Гонка (Ruling 10): служба переименовала встречу между снимком и запросом — ядро отвечает `409 TITLE_LOCKED`.
    Поля названия нет, и отказ «про название» человеку не к чему приложить: окно перечитывает снимок и один раз
    повторяет сохранение с новым названием. Не вышло и тогда — текст отказа в общем месте ошибки окна.
  */
  const locked = () =>
    new ApiError(409, 'TITLE_LOCKED', 'Название встречи задаёт беседа Telegram', { code: 'TITLE_LOCKED' });

  it('409 TITLE_LOCKED при гонке — снимок перечитан, один повтор с новым названием, окно закрыто', async () => {
    const meeting = fakeMeeting(true, { telegram: true, titleLocked: true });
    meeting.api.settings.mockImplementationOnce(() => Promise.reject(locked()));
    meeting.refresh.mockImplementationOnce(async () => {
      meeting.snapshot.set({ ...meeting.snapshot.get(), title: 'Север' });
    });
    const onOpenChange = vi.fn();
    render(<MeetingSettings meeting={meeting} open onOpenChange={onOpenChange} />);
    fireEvent.click(within(dialog()).getByRole('switch', { name: /Разрешить интеграции/ }));
    fireEvent.click(within(dialog()).getByRole('button', { name: 'Сохранить' }));
    await waitFor(() => expect(onOpenChange).toHaveBeenCalledWith(false));
    expect(meeting.api.settings.mock.calls.map(([settings]) => settings)).toEqual([
      { title: 'Наша встреча', approvalRequired: false },
      { title: 'Север', approvalRequired: false },
    ]);
    // Интеграции уже сохранены первым запросом — повтор их не шлёт.
    expect(meeting.api.integrations).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('409 TITLE_LOCKED и после повтора — текст отказа в общем месте ошибки окна, окно открыто', async () => {
    const meeting = fakeMeeting(true, { telegram: true, titleLocked: true });
    meeting.api.settings.mockImplementation(() => Promise.reject(locked()));
    const onOpenChange = vi.fn();
    render(<MeetingSettings meeting={meeting} open onOpenChange={onOpenChange} />);
    fireEvent.click(within(dialog()).getByRole('switch', { name: /Разрешить интеграции/ }));
    fireEvent.click(within(dialog()).getByRole('button', { name: 'Сохранить' }));
    expect(await within(dialog()).findByRole('alert')).toHaveTextContent(
      'Название встречи задаёт беседа Telegram',
    );
    expect(meeting.api.settings).toHaveBeenCalledTimes(2);
    expect(onOpenChange).not.toHaveBeenCalledWith(false);
    expect(within(dialog()).queryByRole('textbox')).toBeNull();
  });
});
