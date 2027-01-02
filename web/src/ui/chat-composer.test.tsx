import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { ApiError } from '../api/client';
import type { Meeting } from '../core/meeting';
import { Store } from '../core/store';

vi.mock('../core/session', () => ({ serverInfo: async () => ({ maxParticipants: 10, fileMaxBytes: 1024 }) }));

import { Sidebar } from './Sidebar';

/*
  Ctrl+V скриншота в чате (R94): картинка ложится превью над полем, как у GPT и Claude, и уходит по
  Enter вместе с текстом — сначала файл, затем подпись; Shift+Enter — перенос строки.
*/

beforeAll(() => {
  URL.createObjectURL = vi.fn(() => 'blob:preview');
  URL.revokeObjectURL = vi.fn();
});
afterEach(cleanup);

function fakeMeeting() {
  const order: string[] = [];
  const meeting = {
    admission: { roomId: 'room', participantId: 'self', credential: 'token', snapshot: {} },
    encryption: new Store(null),
    snapshot: new Store({
      id: 'room',
      participants: [{ id: 'self', name: 'Майя', status: 'ACTIVE', role: 'OWNER' }],
      messages: [],
    }),
    fileRevision: new Store(0),
    ended: new Store<string | null>(null),
    messagesKept: new Store(false),
    over: new Store(false),
    draft: new Store(''),
    media: { tracks: new Store([]) },
    uploader: {
      state: new Store({ name: '', progress: 0, status: 'idle' }),
      send: vi.fn(async (file: File, _taken?: () => void) => {
        order.push(`file:${file.name}`);
        return true;
      }),
      pause: vi.fn(),
      resume: vi.fn(),
      cancel: vi.fn(),
    },
    api: { files: vi.fn(async () => []), download: vi.fn(), cancel: vi.fn() },
    command: vi.fn(async (type: string, text: string) => {
      order.push(`${type}:${text}`);
    }),
    refresh: vi.fn(),
  };
  return {
    meeting: meeting as unknown as Meeting,
    order,
    uploader: meeting.uploader,
    command: meeting.command,
  };
}

function show(meeting: Meeting) {
  return render(
    <QueryClientProvider client={new QueryClient()}>
      <Sidebar meeting={meeting} panel="chat" setPanel={vi.fn()} onClose={vi.fn()} onInvite={vi.fn()} />
    </QueryClientProvider>,
  );
}

function paste(field: HTMLElement, files: File[], text = '') {
  const event = new Event('paste', { bubbles: true, cancelable: true });
  Object.assign(event, {
    clipboardData: {
      files,
      items: files.map((file) => ({ kind: 'file', type: file.type, getAsFile: () => file })),
      getData: (type: string) => (type === 'text/plain' ? text : ''),
    },
  });
  act(() => {
    field.dispatchEvent(event);
  });
  return event;
}

const field = () => screen.getByRole('textbox', { name: 'Сообщение' });
const screenshot = () => new File([new Uint8Array(300)], 'image.png', { type: 'image/png' });

describe('вложения завершённой встречи', () => {
  const files = async (status: number) => {
    const { meeting } = fakeMeeting();
    vi.mocked(meeting.api.files).mockRejectedValue(
      new ApiError(status, 'ROOM_NOT_FOUND', 'Комната не найдена'),
    );
    render(
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retryDelay: 0 } } })}>
        <Sidebar meeting={meeting} panel="chat" setPanel={vi.fn()} onClose={vi.fn()} onInvite={vi.fn()} />
      </QueryClientProvider>,
    );
    await act(() => new Promise((done) => setTimeout(done, 100)));
    return meeting;
  };
  it('комнату уже убрали (404) — ни красной строки, ни повторов', async () => {
    const meeting = await files(404);
    expect(screen.queryByText(/Не удалось получить вложения/)).toBeNull();
    expect(meeting.api.files).toHaveBeenCalledTimes(1);
  });
  it('настоящий сбой виден как прежде', async () => {
    await files(500);
    expect(screen.getByText(/Не удалось получить вложения/)).toBeInTheDocument();
  });
});

/*
  Чат у вышедшего (Р-171): список вложений ядро отдаёт только тем, кто во встрече, — вышедшему оно ответило бы «файлов
  нет». Страница его не спрашивает, показанные строки не стирает, а скачать за дверью нечем — кнопки у них нет.
*/
describe('чат у вышедшего', () => {
  const file = {
    id: 'f1',
    ownerId: 'a',
    name: 'план.pdf',
    size: 2048,
    completedAt: 1,
    expiresAt: Date.now() + 3_600_000,
  };
  const download = () => screen.queryByRole('button', { name: 'Скачать план.pdf' });
  const wait = () => act(() => new Promise((done) => setTimeout(done, 50)));

  it('файлы, показанные до выхода, остаются строками без «Скачать», а список больше не просится', async () => {
    const { meeting } = fakeMeeting();
    vi.mocked(meeting.api.files).mockResolvedValue([file as never]);
    show(meeting);
    await wait();
    expect(download()).toBeVisible();
    vi.mocked(meeting.api.files).mockClear();
    vi.mocked(meeting.api.files).mockResolvedValue([]);
    act(() => {
      meeting.snapshot.set({ ...meeting.snapshot.get(), participants: [] });
      meeting.ended.set('Вы вышли из встречи');
      meeting.fileRevision.set(1);
    });
    await wait();
    expect(meeting.api.files).not.toHaveBeenCalled();
    expect(screen.getByText('план.pdf')).toBeVisible();
    expect(download()).toBeNull();
  });

  it('показать нечего — чат не выдаёт это за пустую встречу, а зовёт вернуться', async () => {
    const { meeting } = fakeMeeting();
    meeting.ended.set('Вы вышли из встречи');
    show(meeting);
    await wait();
    expect(meeting.api.files).not.toHaveBeenCalled();
    expect(screen.getByText('Чтобы читать переписку и файлы, вернитесь во встречу.')).toBeVisible();
    expect(screen.queryByText(/Напишите сообщение или прикрепите файл/)).toBeNull();
  });

  it('сидевшему при завершении файлы по-прежнему отдаёт ядро — со «Скачать»', async () => {
    const { meeting } = fakeMeeting();
    vi.mocked(meeting.api.files).mockResolvedValue([file as never]);
    meeting.snapshot.set({ ...meeting.snapshot.get(), closedAt: Date.now(), participants: [] });
    meeting.ended.set('Встреча завершена');
    meeting.over.set(true);
    show(meeting);
    await wait();
    expect(meeting.api.files).toHaveBeenCalled();
    expect(download()).toBeVisible();
  });
});

describe('вставка скриншота в чат (R94)', () => {
  it('Ctrl+V картинки — превью над полем с именем, размером и «Убрать»; текст вставляется как обычно', () => {
    const { meeting, uploader } = fakeMeeting();
    show(meeting);
    expect(paste(field(), [], 'просто текст').defaultPrevented).toBe(false);
    expect(screen.queryByRole('list', { name: 'Вложения к сообщению' })).toBeNull();
    expect(paste(field(), [screenshot()]).defaultPrevented).toBe(true);
    const list = screen.getByRole('list', { name: 'Вложения к сообщению' });
    const item = within(list).getByRole('listitem');
    expect(item).toHaveTextContent(/^screenshot-\d{4}-\d{2}-\d{2}-\d{6}\.png/);
    expect(item).toHaveTextContent('1 КиБ');
    expect(item.querySelector('img')).toHaveAttribute('src', 'blob:preview');
    // Пока не нажали «Отправить», ничего не грузится.
    expect(uploader.send).not.toHaveBeenCalled();
    fireEvent.click(within(item).getByRole('button', { name: /^Убрать screenshot-/ }));
    expect(screen.queryByRole('list', { name: 'Вложения к сообщению' })).toBeNull();
  });

  it('Enter отправляет скриншот, затем подпись к нему; Shift+Enter — перенос строки', async () => {
    const { meeting, order } = fakeMeeting();
    show(meeting);
    paste(field(), [screenshot()]);
    fireEvent.change(field(), { target: { value: 'Вот что у меня на экране' } });
    fireEvent.keyDown(field(), { key: 'Enter', shiftKey: true });
    expect(order).toEqual([]);
    fireEvent.keyDown(field(), { key: 'Enter' });
    await waitFor(() => expect(order).toHaveLength(2));
    expect(order[0]).toMatch(/^file:screenshot-.*\.png$/);
    expect(order[1]).toBe('message.send:Вот что у меня на экране');
    expect(screen.queryByRole('list', { name: 'Вложения к сообщению' })).toBeNull();
    expect(field()).toHaveValue('');
  });

  it('только скриншот, без текста — «Отправить» доступна и уходит один файл', async () => {
    const { meeting, order } = fakeMeeting();
    show(meeting);
    const send = screen.getByRole('button', { name: 'Отправить сообщение' });
    expect(send).toBeDisabled();
    paste(field(), [screenshot()]);
    expect(send).toBeEnabled();
    fireEvent.click(send);
    await waitFor(() => expect(order).toHaveLength(1));
    expect(order[0]).toMatch(/^file:screenshot-/);
  });

  it('файл не дошёл — подпись не уходит и остаётся в поле', async () => {
    const { meeting, uploader, command } = fakeMeeting();
    uploader.send.mockResolvedValueOnce(false);
    show(meeting);
    paste(field(), [screenshot()]);
    fireEvent.change(field(), { target: { value: 'Подпись' } });
    fireEvent.keyDown(field(), { key: 'Enter' });
    await waitFor(() => expect(uploader.send).toHaveBeenCalled());
    expect(command).not.toHaveBeenCalled();
    expect(field()).toHaveValue('Подпись');
  });

  it('загрузчик за файл не взялся: прежний снова не прошёл — он, остальные и подпись ждут над полем', async () => {
    const { meeting, uploader, command } = fakeMeeting();
    show(meeting);
    const files = [screenshot(), new File(['план'], 'план.txt')];
    fireEvent.change(document.querySelector('input[type=file]')!, { target: { files } });
    fireEvent.change(field(), { target: { value: 'Подпись' } });
    uploader.send.mockResolvedValueOnce(false);
    fireEvent.keyDown(field(), { key: 'Enter' });
    await waitFor(() => expect(uploader.send).toHaveBeenCalledOnce());
    const waiting = () =>
      within(screen.getByRole('list', { name: 'Вложения к сообщению' })).getAllByRole('listitem');
    await waitFor(() => expect(waiting()).toHaveLength(2));
    expect(waiting()[0]).toHaveTextContent(/^image\.png/);
    // Взялся, но не довёз: этот теперь в полосе загрузки, а ждут остальные.
    uploader.send.mockImplementationOnce(async (_file: File, taken?: () => void) => (taken?.(), false));
    fireEvent.keyDown(field(), { key: 'Enter' });
    await waitFor(() => expect(uploader.send).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(waiting()).toHaveLength(1));
    expect(waiting()[0]).toHaveTextContent(/^план\.txt/);
    expect(command).not.toHaveBeenCalled();
    expect(field()).toHaveValue('Подпись');
  });

  it('слишком большой файл не ложится в превью: отказ словами сразу (T02)', async () => {
    const { meeting } = fakeMeeting();
    show(meeting);
    // Предел файла — от сервера (`capabilities.fileMaxBytes`): ждём его ответа.
    await act(() => new Promise((resolve) => setTimeout(resolve, 50)));
    paste(field(), [new File([new Uint8Array(4096)], 'image.png', { type: 'image/png' })]);
    expect(screen.queryByRole('list', { name: 'Вложения к сообщению' })).toBeNull();
    expect(screen.getByRole('alert')).toHaveTextContent('Во встречу можно отправить файл до');
  });
});

/*
  Встреча беседы Telegram (шаг 3, решение 14): приглашение по коду и ссылке у неё не работает — у людей встречи
  нет кнопки «Пригласить в комнату». Гостевые пропуска придут шагом 4.
*/
describe('люди встречи беседы Telegram', () => {
  const people = (meeting: Meeting) =>
    render(
      <QueryClientProvider client={new QueryClient()}>
        <Sidebar meeting={meeting} panel="people" setPanel={vi.fn()} onClose={vi.fn()} onInvite={vi.fn()} />
      </QueryClientProvider>,
    );

  // Без людей в списке: проверяется кнопка над ним, а не меню участника.
  const empty = (extra: Record<string, unknown> = {}) =>
    Object.assign(fakeMeeting().meeting, {
      snapshot: new Store({ id: 'room', participants: [], messages: [] }),
      ...extra,
    }) as Meeting;

  it('«Пригласить в комнату» есть в обычной встрече и во встрече беседы; у гостя беседы — нет', () => {
    people(empty());
    expect(screen.getByRole('button', { name: 'Пригласить в комнату' })).toBeVisible();
    cleanup();
    people(empty({ telegram: true }));
    expect(screen.getByRole('button', { name: 'Пригласить в комнату' })).toBeVisible();
    cleanup();
    people(empty({ telegram: true, context: { mode: 'telegram', guest: true } as Meeting['context'] }));
    expect(screen.queryByRole('button', { name: 'Пригласить в комнату' })).toBeNull();
  });
});
