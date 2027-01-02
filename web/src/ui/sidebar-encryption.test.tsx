import { act, cleanup, render, screen } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { Meeting } from '../core/meeting';
import { chatOffered, type EncryptionState } from '../core/meeting-encryption';
import { Store } from '../core/store';
import { encryptionState as state, tilesOf } from './encryption/testing';

vi.mock('../core/session', () => ({ serverInfo: async () => ({ maxParticipants: 10, fileMaxBytes: 1024 }) }));

import { Sidebar } from './Sidebar';

/*
  Панель встречи в зашифрованной встрече (e2ee-ui §7, §12): имена — из карточек, вместо чата — почему его нет. Есть ли у
  встречи шифрование, говорит ядро (`snapshot.e2ee` пропуска), а не то, успел ли начаться сеанс ключей.
*/

beforeEach(() => vi.useFakeTimers());
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

function show(
  panel: 'people' | 'chat',
  e2ee: number | undefined,
  encryption: EncryptionState | null = null,
  ended: string | null = null,
) {
  const files = vi.fn(async () => []);
  const meeting = {
    admission: { roomId: 'room', participantId: 'self', credential: 'token', snapshot: { e2ee } },
    encryption: new Store(encryption),
    snapshot: new Store({
      id: 'room',
      participants: [
        { id: 'self', name: 'Майя', status: 'CONNECTED', owner: true },
        { id: 'ann', name: 'Анна с сервера', status: 'CONNECTED' },
        { id: 'door', name: 'Гость', status: 'WAITING' },
      ],
      messages: [],
    }),
    fileRevision: new Store(0),
    ended: new Store(ended),
    messagesKept: new Store(false),
    over: new Store(false),
    draft: new Store(''),
    media: {
      tracks: new Store([]),
      volumes: new Store({}),
      speaking: new Store([]),
      levels: { watch: () => () => {}, tier: () => 0 },
    },
    pinnedCamera: new Store(null),
    uploader: { state: new Store({ name: '', progress: 0, status: 'idle' }) },
    api: { files },
    command: vi.fn(async () => {}),
    refresh: vi.fn(),
  } as unknown as Meeting;
  render(
    <QueryClientProvider client={new QueryClient()}>
      <Sidebar meeting={meeting} panel={panel} setPanel={vi.fn()} onClose={vi.fn()} onInvite={vi.fn()} />
    </QueryClientProvider>,
  );
  act(() => vi.advanceTimersByTime(1500));
  return { files };
}
const row = (id: string) =>
  [...document.querySelectorAll('.participant-row .participant-info strong')][
    ['self', 'ann', 'door'].indexOf(id)
  ]!;

it('список участников: имя из карточки, своё — своё, ждущий у двери назван со слов сервера', () => {
  show(
    'people',
    1,
    state({
      peers: { ann: { name: 'Аня', linked: true } },
      view: { rcp: ['ann'], tiles: tilesOf({ ann: 'ok' }) },
    }),
  );
  expect(row('ann').querySelector('bdi')).toHaveTextContent(/^Аня$/);
  expect(row('ann').querySelector('bdi')).not.toHaveAttribute('data-from');
  expect(row('self')).toHaveTextContent('Майя (Вы)');
  expect(row('self').querySelector('bdi')).not.toHaveAttribute('data-from');
  expect(row('door').querySelector('bdi')).toHaveAttribute('data-from', 'server');
});

it('открытая встреча: имена — слово сервера, без изоляции', () => {
  show('people', undefined);
  expect(row('ann')).toHaveTextContent('Анна с сервера');
  expect(document.querySelector('bdi')).toBeNull();
});

it('вместо чата — почему его нет: ни поля, ни скрепки, ни запроса файлов; ключи для этого не нужны', () => {
  const { files } = show('chat', 1);
  expect(screen.getByText('Чат в зашифрованной встрече пока выключен')).toBeInTheDocument();
  expect(screen.getByText(/^Сообщения вернутся, когда будут шифроваться/)).toBeInTheDocument();
  expect(screen.queryByRole('textbox')).toBeNull();
  expect(screen.queryByRole('button', { name: 'Прикрепить файл' })).toBeNull();
  expect(document.querySelector('input[type="file"]')).toBeNull();
  expect(files).not.toHaveBeenCalled();
});

it('сервер уже даёт чат новым встречам — ранняя говорит, что у неё его нет и где он есть', () => {
  chatOffered.set(true);
  show('chat', 1);
  expect(screen.getByText('В этой встрече чата нет')).toBeInTheDocument();
  expect(screen.getByText('Он есть в новых зашифрованных встречах.')).toBeInTheDocument();
  expect(screen.queryByText(/пока выключен/)).toBeNull();
  expect(screen.queryByRole('textbox')).toBeNull();
  chatOffered.set(false);
});

it('вышел из идущей встречи — на месте чата то же: читать переписку и файлы не зовут', () => {
  show('chat', 1, null, 'Вы вышли из встречи');
  expect(screen.getByText('Чат в зашифрованной встрече пока выключен')).toBeInTheDocument();
  expect(screen.queryByText(/вернитесь во встречу/)).toBeNull();
});

it('открытая встреча: чат как был', () => {
  show('chat', undefined);
  expect(screen.getByRole('textbox', { name: 'Сообщение' })).toBeEnabled();
  expect(screen.queryByText(/зашифрованной встрече/)).toBeNull();
});
