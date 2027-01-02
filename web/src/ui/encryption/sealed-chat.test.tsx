import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ChatBody, ChatRow, ChatView, ChatWait } from '../../core/chat-view';
import { FriendlyError } from '../../core/failure';
import type { Meeting } from '../../core/meeting';
import type { EncryptionState } from '../../core/meeting-encryption';
import { Store } from '../../core/store';
import { encryptionState, tilesOf } from './testing';

vi.mock('../../core/session', () => ({
  serverInfo: async () => ({ maxParticipants: 10, fileMaxBytes: 1024 }),
}));
/** Сколько раз рисовался текст каждого сообщения. */
const drawn: string[] = [];
vi.mock('../abuse/ChatText', async (original) => {
  const { ChatText } = await original<typeof import('../abuse/ChatText')>();
  return {
    ChatText: ({ text }: { text: string }) => {
      drawn.push(text);
      return <ChatText text={text} />;
    },
  };
});

import { page } from '../lazy-part';
import { Sidebar } from '../Sidebar';
import './SealedChat';

/*
  Чат зашифрованной встречи на экране (Р-204): для человека он тот же, что в открытой, — но строки готовит связка, а
  отправка ждёт ключей. Встреча здесь подставная; настоящая, с ключами и ядром, — в `e2e/e2ee-meeting.spec.ts`.
*/

const NOW = Date.UTC(2027, 0, 2, 12, 0);

const say = (id: string, text: string | ChatBody, more: Partial<ChatRow> = {}) =>
  ({
    ...{ kind: 'message', id, author: 'ann', own: false, name: 'Аня', linked: true, at: NOW - 60_000 },
    body: typeof text === 'string' ? { state: 'text', text } : text,
    ...more,
  }) as ChatRow;
const gap = (id: string, count: number, name: string | null = 'Аня'): ChatRow => ({
  ...{ kind: 'gap', id, author: 'ann', name, at: NOW - 60_000, count },
});
const view = (rows: ChatRow[] = [], more: Partial<ChatView> = {}): ChatView => ({
  ...{ rows, earlier: 'none', before: null },
  ...more,
});
const healthy = (more: Parameters<typeof encryptionState>[0] = {}) =>
  encryptionState({
    peers: { ann: { name: 'Аня', linked: true }, guest: { name: 'Гость', linked: false } },
    view: { rcp: ['ann', 'guest'], tiles: tilesOf({ ann: 'ok', guest: 'ok' }) },
    ...more,
  });

function fake(chat: ChatView | null, encryption: EncryptionState | null = healthy()) {
  const order: string[] = [];
  let answer = { accept: () => {}, refuse: (_: unknown) => {} };
  const meeting = {
    admission: { roomId: 'room', participantId: 'self', credential: 'token', snapshot: { e2ee: 2 } },
    encryption: new Store(encryption),
    snapshot: new Store({
      id: 'room',
      participants: [
        { id: 'self', name: 'Майя', status: 'CONNECTED', owner: true },
        { id: 'ann', name: 'Анна с сервера', status: 'CONNECTED' },
      ],
      messages: [],
    }),
    fileRevision: new Store(0),
    ended: new Store<string | null>(null),
    messagesKept: new Store(false),
    over: new Store(false),
    draft: new Store(''),
    unsent: new Store(''),
    chat: new Store(chat),
    waiting: new Store<ChatWait | null>(null),
    serverNow: () => NOW,
    media: {
      tracks: new Store([]),
      volumes: new Store({}),
      speaking: new Store([]),
      levels: { watch: () => () => {}, tier: () => 0 },
    },
    pinnedCamera: new Store(null),
    uploader: { state: new Store({ name: '', progress: 0, status: 'idle' }), send: vi.fn(async () => true) },
    api: { files: vi.fn(async () => []) },
    say: vi.fn((text: string) => {
      order.push(text);
      return new Promise<void>((accept, refuse) => void (answer = { accept, refuse }));
    }),
    unsay: vi.fn(() => answer.refuse(new DOMException('stopped', 'AbortError'))),
    earlier: vi.fn(async () => {}),
    command: vi.fn(async () => {}),
    refresh: vi.fn(),
  };
  return {
    meeting: meeting as unknown as Meeting & { chat: Store<ChatView> },
    ...{ order, say: meeting.say, unsay: meeting.unsay, earlier: meeting.earlier, command: meeting.command },
    ...{ upload: meeting.uploader.send, files: meeting.api.files },
    accept: () => act(async () => answer.accept()),
    refuse: (why: unknown) => act(async () => answer.refuse(why)),
  };
}

const client = new QueryClient();
const panel = (meeting: Meeting, name: 'chat' | 'people' = 'chat') => (
  <QueryClientProvider client={client}>
    <Sidebar meeting={meeting} panel={name} setPanel={vi.fn()} onClose={vi.fn()} onInvite={vi.fn()} />
  </QueryClientProvider>
);
/** Панель чата; сам чат доезжает отдельной частью. */
async function show(chat: ChatView | null = view(), encryption?: EncryptionState | null) {
  const all = fake(chat, encryption);
  const drawing = render(panel(all.meeting));
  await screen.findByRole('log');
  return { ...all, ...drawing };
}
const log = () => screen.getByRole('log');
const field = () => screen.getByRole('textbox', { name: 'Сообщение' });
const send = () => screen.getByRole('button', { name: 'Отправить сообщение' });
const bubbles = () => [...log().querySelectorAll<HTMLElement>('.message')];
const words = () => bubbles().map((one) => one.querySelector('.message-body')?.textContent);
const type = (text: string) => fireEvent.change(field(), { target: { value: text } });
const press = (key: string) => fireEvent.keyDown(field(), { key });

beforeEach(() => void drawn.splice(0));
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('что написано', () => {
  it('раздел и вкладка — «Чат»: файлов в нём нет; соседний раздел назван по-своему', async () => {
    const { meeting, rerender } = await show();
    expect(screen.getByRole('heading', { name: 'Чат', level: 2 })).toBeVisible();
    expect(screen.getByRole('tab', { name: 'Чат' })).toBeVisible();
    rerender(panel(meeting, 'people'));
    expect(screen.getByRole('heading', { name: 'Участники', level: 2 })).toBeVisible();
    expect(screen.queryByText('Чат и файлы')).toBeNull();
  });

  it('пусто: кто это прочтёт и что со сказанным станет', async () => {
    const { files } = await show();
    expect(within(log()).getByText('Сообщения видят только участники')).toBeVisible();
    expect(
      within(log()).getByText('Прочитать их на сервере нельзя. Когда встреча закончится, они исчезнут.'),
    ).toBeVisible();
    // Часа на чтение здесь не обещают, и файлов не спрашивают.
    expect(screen.queryByText(/через час/)).toBeNull();
    expect(files).not.toHaveBeenCalled();
  });

  it('сообщение: имя из карточки, время, текст со ссылкой и «Скопировать»; своё — справа', async () => {
    const copied = vi.fn(async (_: string) => {});
    vi.stubGlobal('navigator', Object.assign(Object.create(navigator), { clipboard: { writeText: copied } }));
    await show(
      view([
        say('1', 'смотри https://example.com/a'),
        say('2', 'вижу', { own: true, author: 'self', name: 'Майя' } as never),
        say('3', 'а я кто', { name: null, author: 'x' } as never),
      ]),
    );
    const [first, second, third] = bubbles();
    expect(first!.querySelector('bdi')).toHaveTextContent(/^Аня$/);
    expect(first!.querySelector('time')).toHaveAttribute('dateTime', new Date(NOW - 60_000).toISOString());
    expect(within(first!).getByRole('link', { name: 'https://example.com/a' })).toBeVisible();
    expect(first).not.toHaveClass('own');
    expect(second).toHaveClass('own');
    expect(third!.querySelector('bdi')).toHaveTextContent(/^Участник$/);
    await act(async () =>
      fireEvent.click(within(second!).getByRole('button', { name: 'Скопировать сообщение' })),
    );
    expect(copied).toHaveBeenCalledWith('вижу');
    expect(screen.getByText('Сообщение скопировано')).toBeVisible();
    vi.unstubAllGlobals();
  });

  it('расшифровывается — приглушённо и без копирования; новый вид — с «Обновить»', async () => {
    const reload = vi.spyOn(page, 'reload').mockImplementation(() => {});
    await show(view([say('1', { state: 'opening' }), say('2', { state: 'newer' })]));
    expect(words()).toEqual(['Расшифровываем…', 'Это сообщение видно в новой версии страницыОбновить']);
    expect(screen.queryByRole('button', { name: 'Скопировать сообщение' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Обновить' }));
    expect(reload).toHaveBeenCalledOnce();
  });

  it('непрочитанные подряд — одной строкой; дыра — кто и сколько', async () => {
    const lost = { state: 'unreadable' } as const;
    await show(
      view([
        say('1', lost),
        say('2', lost),
        say('3', 'есть'),
        say('4', lost),
        gap('g', 3),
        gap('h', 1, null),
      ]),
    );
    expect(within(log()).getByText('Не удалось прочитать 2 сообщения')).toBeVisible();
    expect(within(log()).getByText('Не удалось прочитать 1 сообщение')).toBeVisible();
    expect(words()).toEqual(['есть']);
    const named = [...log().querySelectorAll('.named-phrase')].map((one) => one.textContent);
    expect(named).toEqual(['Аня: не дошло 3 сообщения', 'Участник: не дошло 1 сообщение']);
    expect(log().querySelector('.named-phrase bdi')).toHaveTextContent(/^Аня$/);
  });

  it('вошёл по коду: сколько сказано до него; у вошедшего по ссылке — что спросить некого', async () => {
    const { meeting } = await show(view([], { before: { count: 7, why: 'code' } }));
    expect(
      screen.getByText('До вашего входа здесь было 7 сообщений. Их видят те, кто вошёл по приглашению'),
    ).toBeVisible();
    act(() => meeting.chat.set(view([say('1', 'я один')], { before: { count: 2, why: 'nobody' } })));
    expect(
      screen.getByText('Прежние сообщения прочитать нельзя: тех, у кого есть ключи, сейчас нет'),
    ).toBeVisible();
    expect(screen.queryByText('Сообщения видят только участники')).toBeNull();
  });

  it('прежние страницы: показать, подождать, повторить — одной и той же кнопкой, и курсор из неё не уходит', async () => {
    const { meeting, earlier } = await show(view([say('1', 'а')], { earlier: 'more' }));
    const button = screen.getByRole('button', { name: 'Показать раньше' });
    button.focus();
    fireEvent.click(button);
    expect(earlier).toHaveBeenCalledOnce();
    act(() => meeting.chat.set(view([say('1', 'а')], { earlier: 'loading' })));
    expect(button).toHaveTextContent('Загружаем…');
    // Выключенная по-настоящему кнопка теряет курсор.
    expect(button).toHaveAttribute('aria-disabled', 'true');
    expect(button).toBeEnabled();
    fireEvent.click(button);
    expect(earlier).toHaveBeenCalledOnce();
    act(() => meeting.chat.set(view([say('1', 'а')], { earlier: 'failed' })));
    expect(button).toHaveTextContent('Не вышло загрузить. Повторить');
    expect(button).toHaveFocus();
    fireEvent.click(button);
    expect(earlier).toHaveBeenCalledTimes(2);
    act(() => meeting.chat.set(view([say('0', 'б'), say('1', 'а')])));
    expect(screen.queryByRole('button', { name: /раньше|Загружаем|Повторить/ })).toBeNull();
    expect(log()).toHaveFocus();
  });

  it('история ещё едет — не «пусто»', async () => {
    await show(view([], { earlier: 'loading' }));
    expect(screen.getByText('Загружаем…')).toBeVisible();
    expect(screen.queryByText('Сообщения видят только участники')).toBeNull();
  });

  it('вошедший по коду помечен — по самому сообщению, здесь он или давно ушёл; проверенный, неизвестный и я — нет', async () => {
    const rows = [
      say('1', 'я гость', { author: 'guest', name: 'Гость', linked: false } as never),
      say('2', 'я Аня'),
      say('3', 'а я — я', { own: true, author: 'self', name: 'Майя' } as never),
      // Моя же прежняя строка: её здесь могли видеть и без проверки.
      say('4', 'и раньше я', { own: true, author: 'guest', name: 'Майя', linked: false } as never),
      say('5', { state: 'opening' }, { author: 'late', name: null, linked: null } as never),
    ];
    await show(view(rows), healthy({ peers: {}, view: { rcp: [], tiles: [] } }));
    expect(
      bubbles().map((one) => !!within(one).queryByRole('img', { name: 'Без проверки: вошёл по коду' })),
    ).toEqual([true, false, false, false, false]);
  });

  it('проверить некому никого — знака нет ни у кого: об этом говорит шапка', async () => {
    const rows = [say('1', 'я', { author: 'guest', linked: false } as never)];
    await show(view(rows), healthy({ hasLink: false }));
    expect(screen.queryByRole('img', { name: /Без проверки/ })).toBeNull();
  });

  it('конец встречи, в которой не писали: о том, что будет в конце, уже не говорим', async () => {
    const { meeting } = await show();
    expect(screen.getByText(/Когда встреча закончится, они исчезнут/)).toBeVisible();
    act(() => meeting.ended.set('Вы вышли из встречи'));
    expect(screen.getByText('Сообщения видят только участники')).toBeVisible();
    expect(screen.queryByText(/исчезнут/)).toBeNull();
  });

  it('конец встречи: прочитанное на месте, писать некуда', async () => {
    const { meeting } = await show(view([say('1', 'было')]));
    act(() => meeting.ended.set('Вы вышли из встречи'));
    expect(words()).toEqual(['было']);
    expect(field()).toBeDisabled();
    expect(field()).toHaveAttribute('placeholder', 'Встреча завершена');
  });
});

describe('отправка', () => {
  it('Enter — конвертом, а не командой; принято — поле пусто', async () => {
    const { say, accept, command } = await show();
    type('привет');
    press('Enter');
    expect(say.mock.calls).toEqual([['привет']]);
    expect(send()).toBeDisabled();
    press('Enter');
    expect(say).toHaveBeenCalledOnce();
    await accept();
    expect(field()).toHaveValue('');
    expect(command).not.toHaveBeenCalled();
  });

  it('набранное браузер себе не записывает', async () => {
    await show();
    expect(field()).toHaveAttribute('autocomplete', 'off');
  });

  it('не ушло — словами, текст на месте; следующее нажатие слова убирает', async () => {
    const { refuse, accept } = await show();
    type('привет');
    press('Enter');
    await refuse(new FriendlyError('Сообщение не ушло: ключи ещё меняются. Отправьте ещё раз'));
    expect(screen.getByRole('alert')).toHaveTextContent('Сообщение не ушло: ключи ещё меняются');
    expect(field()).toHaveValue('привет');
    press('Enter');
    expect(screen.queryByRole('alert')).toBeNull();
    await accept();
  });

  it('ждём смены ключей — почему и «Отменить»: текст остаётся, ошибки нет, курсор — в поле', async () => {
    const { meeting, unsay } = await show();
    type('привет');
    press('Enter');
    expect(screen.queryByRole('button', { name: 'Отменить' })).toBeNull();
    act(() => meeting.waiting.set('left'));
    expect(screen.getByText('Кто-то вышел. Отправим, как только сменятся ключи')).toBeVisible();
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Отменить' }));
      meeting.waiting.set(null);
    });
    expect(unsay).toHaveBeenCalledOnce();
    expect(field()).toHaveValue('привет');
    expect(field()).toHaveFocus();
    expect(screen.queryByRole('alert')).toBeNull();
    expect(send()).toBeEnabled();
  });

  it('чего ждём, говорит слой, а не догадка по ключам; сменилось — сменились и слова', async () => {
    const { meeting } = await show();
    const strip = document.querySelector('.chat-waiting')!;
    const status = strip.querySelector('[role="status"]');
    expect([strip.hasAttribute('data-shown'), status!.textContent]).toEqual([false, '']);
    for (const [why, words] of [
      ['readers', 'Отправим, как только ключи дойдут до всех'],
      ['left', 'Кто-то вышел. Отправим, как только сменятся ключи'],
      ['keys', 'Отправим, как только встанут ключи'],
    ] as const) {
      act(() => meeting.waiting.set(why));
      expect([strip.hasAttribute('data-shown'), status!.textContent]).toEqual([true, words]);
    }
    act(() => meeting.waiting.set(null));
    expect([strip.hasAttribute('data-shown'), status!.textContent]).toEqual([false, '']);
  });

  describe('ключа моего нет ни у кого, а вошедшего впустить могу только я', () => {
    const asking = (ask: string[], more: Parameters<typeof healthy>[0] = {}) =>
      healthy({
        hasLink: false,
        peers: { ann: { name: 'Аня', linked: false }, guest: { name: 'Глеб', linked: false } },
        view: { rcp: [], ask, tiles: tilesOf(Object.fromEntries(ask.map((id) => [id, 'waiting']))) },
        ...more,
      });
    const status = () => document.querySelector('.chat-waiting [role="status"]');
    const late = Object.assign(new FriendlyError('ключи ещё меняются'), { late: true as const });

    it('ждём — сказано, кого впустить: одного — по имени, имя отдельно от слов; о нескольких — одной фразой', async () => {
      const { meeting } = await show(view(), asking(['guest']));
      act(() => meeting.waiting.set('keys'));
      expect(status()).toHaveTextContent(/^Отправим, когда вы впустите Глеб$/);
      expect(status()!.querySelector('bdi')).toHaveTextContent(/^Глеб$/);
      act(() => meeting.encryption.set(asking(['guest', 'ann'])));
      expect(status()).toHaveTextContent(/^Отправим, когда вы впустите кого-нибудь из ожидающих$/);
      act(() => meeting.encryption.set(asking([])));
      expect(status()).toHaveTextContent(/^Отправим, как только встанут ключи$/);
    });

    it('не дождались — сказано то же, а не «ключи меняются»; впустили — остаётся попробовать ещё раз', async () => {
      const { meeting, refuse } = await show(view(), asking(['guest']));
      type('привет');
      press('Enter');
      await refuse(late);
      const alert = screen.getByRole('alert');
      expect(alert).toHaveTextContent(/^Сообщение не ушло: его некому прочитать, пока вы не впустите Глеб$/);
      expect(field()).toHaveValue('привет');
      act(() => meeting.encryption.set(asking(['guest', 'ann'])));
      expect(alert).toHaveTextContent(/пока вы не впустите кого-нибудь из ожидающих$/);
      act(() => meeting.encryption.set(healthy()));
      expect(alert).toHaveTextContent(/^Сообщение не отправилось — попробуйте ещё раз$/);
    });

    it('отказ другой — и слова его: впустить здесь не поможет', async () => {
      const { refuse } = await show(view(), asking(['guest']));
      type('привет');
      press('Enter');
      await refuse(new FriendlyError('слишком часто'));
      expect(screen.getByRole('alert')).toHaveTextContent(/^слишком часто$/);
    });

    it('не дождались ключей, а впускать некого — слова о ключах', async () => {
      const { refuse } = await show();
      type('привет');
      press('Enter');
      await refuse(late);
      expect(screen.getByRole('alert')).toHaveTextContent(/^ключи ещё меняются$/);
    });
  });

  it('панель закрыли и открыли: отправка та же, второй не будет, и отказ не потерян', async () => {
    const { meeting, say, refuse, unmount } = await show();
    type('привет');
    press('Enter');
    act(() => meeting.waiting.set('left'));
    unmount();
    const again = render(panel(meeting));
    await screen.findByRole('log');
    expect(screen.getByRole('button', { name: 'Отменить' })).toBeVisible();
    press('Enter');
    expect(say).toHaveBeenCalledOnce();
    again.unmount();
    act(() => meeting.waiting.set(null));
    await refuse(new FriendlyError('не ушло'));
    render(panel(meeting));
    expect(await screen.findByRole('alert')).toHaveTextContent('не ушло');
  });

  it('пока не впустили, писать некому: поле закрыто и говорит почему; впустили — открыто, недописанное на месте', async () => {
    const outside = encryptionState({
      hasLink: false,
      view: {
        ...{ overall: 'waiting', rcp: [], tiles: tilesOf({ ann: 'waiting', guest: 'waiting' }) },
        send: { built: 1, active: 1, run: 1 },
      },
    });
    const admitted = (active: number) =>
      healthy({
        hasLink: false,
        view: {
          ...{ rcp: ['ann', 'guest'], tiles: tilesOf({ ann: 'ok', guest: 'ok' }) },
          send: { built: 2, active, run: 1 },
        },
      });
    const { meeting, say: sending } = await show(view(), outside);
    act(() => meeting.draft.set('Здравствуйте'));
    expect(field()).toBeDisabled();
    expect(screen.getByText('Ждём, пока вас впустят')).toBeVisible();
    fireEvent.submit(field().closest('form')!);
    expect(sending).not.toHaveBeenCalled();
    // Впустили, а шифрует устройство ещё прежним ключом: сообщение дождётся своего у сеанса, а человек — уже нет.
    act(() => meeting.encryption.set(admitted(1)));
    expect(field()).toBeEnabled();
    expect(screen.queryByText('Ждём, пока вас впустят')).toBeNull();
    expect(field()).toHaveValue('Здравствуйте');
    // Дальше поле не закрывается и при возврате ключей.
    act(() => meeting.encryption.set({ ...admitted(2), phase: 'rejoining', view: null }));
    expect(field()).toBeEnabled();
    // Вошёл по коду, а внутри никого: ждать, что впустят, не от кого.
    const alone = { ...outside, view: { ...outside.view!, tiles: [] } };
    act(() => meeting.encryption.set(alone));
    expect(field()).toBeEnabled();
  });

  it('связка ещё не поднялась — писать некуда', async () => {
    await show(null, null);
    expect(field()).toBeDisabled();
  });
});

describe('файлы', () => {
  const REFUSAL = 'Файлы в зашифрованной встрече пока выключены';
  const png = () => new File([new Uint8Array(3)], 'image.png', { type: 'image/png' });
  const paste = (files: File[], text = '') => {
    const event = new Event('paste', { bubbles: true, cancelable: true });
    const items = files.map((file) => ({ kind: 'file', type: file.type, getAsFile: () => file }));
    const getData = (kind: string) => (kind === 'text/plain' ? text : '');
    Object.assign(event, { clipboardData: { files, items, getData } });
    act(() => void field().dispatchEvent(event));
    return event;
  };

  it('скрепки нет; брошенный файл не уходит, и сказано почему; слова уходят, когда пишут дальше', async () => {
    const { upload } = await show();
    expect(screen.queryByRole('button', { name: 'Прикрепить файл' })).toBeNull();
    expect(document.querySelector('input[type="file"]')).toBeNull();
    fireEvent.drop(log(), { dataTransfer: { files: [png()] } });
    expect(screen.getByRole('alert')).toHaveTextContent(REFUSAL);
    type('а');
    expect(screen.queryByRole('alert')).toBeNull();
    expect(upload).not.toHaveBeenCalled();
  });

  it('вставленный файл — то же; текст вставляется как обычно, даже с картинкой рядом', async () => {
    const { upload } = await show();
    expect(paste([png()], 'слова из документа').defaultPrevented).toBe(false);
    expect(screen.queryByRole('alert')).toBeNull();
    expect(paste([png()]).defaultPrevented).toBe(true);
    expect(screen.getByRole('alert')).toHaveTextContent(REFUSAL);
    type('а');
    expect(paste([new File(['x'], 'отчёт.pdf', { type: 'application/pdf' })]).defaultPrevented).toBe(true);
    expect(screen.getByRole('alert')).toHaveTextContent(REFUSAL);
    expect(upload).not.toHaveBeenCalled();
  });
});

describe('диктор', () => {
  /** Строки, которые область объявит: молчащие помечены. */
  const spoken = () =>
    bubbles()
      .filter((one) => !one.closest('[aria-live="off"]'))
      .map((one) => one.textContent);

  it('сообщение звучит один раз — когда открылось, с именем, и новым узлом', async () => {
    const { meeting } = await show();
    expect(log()).toHaveAttribute('aria-live', 'polite');
    act(() => meeting.chat.set(view([say('1', { state: 'opening' }, { at: NOW })])));
    expect(spoken()).toEqual([]);
    const silent = bubbles()[0]!.firstElementChild;
    act(() => meeting.chat.set(view([say('1', 'привет', { at: NOW })])));
    expect(spoken()).toEqual([expect.stringContaining('Аня')]);
    expect(spoken()[0]).toContain('привет');
    expect(bubbles()[0]!.firstElementChild).not.toBe(silent);
  });

  it('прежнее не звучит: ни то, что было при открытии панели, ни страница сверху, ни дочитанное после обрыва', async () => {
    const { meeting } = await show(view([say('5', 'было')]));
    const page = Array.from({ length: 50 }, (_, n) =>
      say(`o${n}`, `старое ${n}`, { at: NOW - 3_600_000 + n }),
    );
    act(() => meeting.chat.set(view([...page, say('5', 'было')])));
    expect(spoken()).toEqual([]);
    Object.assign(meeting, { serverNow: () => NOW + 60_000 });
    act(() =>
      meeting.chat.set(view([say('5', 'было'), say('6', 'пока не было связи', { at: NOW + 20_000 })])),
    );
    expect(spoken()).toEqual([]);
    act(() => meeting.chat.set(view([say('5', 'было'), say('7', 'новое', { at: NOW + 59_000 })])));
    expect(spoken()).toHaveLength(1);
  });

  it('непрочитанное, «загружаем» и сказанное раньше — молча', async () => {
    await show(
      view([say('1', { state: 'unreadable' })], { earlier: 'more', before: { count: 1, why: 'nobody' } }),
    );
    for (const text of [/Не удалось прочитать/, /Показать раньше/, /Прежние сообщения/])
      expect(within(log()).getByText(text).closest('[aria-live="off"]')).not.toBeNull();
  });
});

describe('рисует только новое', () => {
  const many = (count: number, from = 0) =>
    Array.from({ length: count }, (_, n) =>
      say(`m${from + n}`, `слово ${from + n}`, { at: NOW - 1e6 + from + n }),
    );

  it('пришло одно — нарисовано одно; открылось одно — перерисовано одно', async () => {
    const rows = many(25);
    const { meeting } = await show(view(rows));
    expect(drawn).toHaveLength(25);
    drawn.splice(0);
    const waiting = say('n', { state: 'opening' }, { at: NOW });
    act(() => meeting.chat.set(view([...rows, waiting])));
    expect(drawn).toEqual([]);
    act(() => meeting.chat.set(view([...rows, say('n', 'новое', { at: NOW })])));
    expect(drawn).toEqual(['новое']);
    // Ключи меняются чаще, чем говорят.
    act(() => meeting.encryption.set(healthy()));
    act(() => meeting.snapshot.update((was) => ({ ...was })));
    type('печатаю');
    expect(drawn).toEqual(['новое']);
  });

  it('тысяча: на экране последние тридцать; выше — по кнопке и из того, что уже прочитано', async () => {
    const rows = many(1000);
    const { meeting, earlier } = await show(view(rows, { earlier: 'more', before: null }));
    expect(bubbles()).toHaveLength(30);
    expect(words().at(0)).toBe('слово 970');
    fireEvent.click(screen.getByRole('button', { name: 'Показать раньше' }));
    expect(words().at(0)).toBe('слово 940');
    expect(earlier).not.toHaveBeenCalled();
    act(() => meeting.chat.set(view([...rows, say('n', 'новое', { at: NOW })], { earlier: 'more' })));
    expect(words().at(0)).toBe('слово 940');
    expect(bubbles()).toHaveLength(61);
  });

  it('высокий экран: строк прибавляется, пока над ними не наберётся ещё на экран, — и не дальше', async () => {
    vi.spyOn(Element.prototype, 'clientHeight', 'get').mockReturnValue(1000);
    // Человек внизу, строка — двадцать точек: тридцать строк ниже экрана, шестьдесят — выше.
    vi.spyOn(Element.prototype, 'scrollTop', 'get').mockImplementation(() => bubbles().length * 20);
    await show(view(many(1000)));
    await vi.waitFor(() => expect(bubbles()).toHaveLength(60));
    await act(() => new Promise((done) => setTimeout(done, 50)));
    expect(bubbles()).toHaveLength(60);
  });

  it('прежняя страница по нажатию видна вся', async () => {
    const rows = many(25, 100);
    const { meeting, earlier } = await show(view(rows, { earlier: 'more' }));
    fireEvent.click(screen.getByRole('button', { name: 'Показать раньше' }));
    expect(earlier).toHaveBeenCalledOnce();
    act(() => meeting.chat.set(view([...many(50, 50), ...rows], { earlier: 'more' })));
    expect(bubbles()).toHaveLength(75);
  });
});

it('текст — только на экране: ни в подсказках, ни в данных разметки, ни в хранилищах, ни в журнале', async () => {
  const spies = (['log', 'info', 'warn', 'error', 'debug'] as const).map((name) =>
    vi.spyOn(console, name).mockImplementation(() => {}),
  );
  const SECRET = 'секретное-слово-4711';
  const { accept } = await show(view([say('1', SECRET), say('2', { state: 'opening' })]));
  type(`${SECRET} моё`);
  press('Enter');
  await accept();
  type(SECRET);
  const inAttributes = [...document.querySelectorAll('*')].flatMap((one) =>
    [...one.attributes]
      .filter(({ value }) => value.includes(SECRET))
      .map(({ name }) => `${one.tagName}.${name}`),
  );
  expect(inAttributes).toEqual([]);
  for (const storage of [localStorage, sessionStorage])
    expect(JSON.stringify(Object.entries(storage))).not.toContain(SECRET);
  expect(JSON.stringify(spies.flatMap((spy) => spy.mock.calls))).not.toContain(SECRET);
});
