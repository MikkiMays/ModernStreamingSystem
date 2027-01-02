import { expect, it, vi } from 'vitest';
import { FriendlyError } from '../../core/failure';
import type { Attached, Unsent } from '../../core/chat-view';
import type { EncryptionState } from '../../core/meeting-encryption';
import { Store } from '../../core/store';
import { outgoingOf } from './outgoing';

function talk(text: string, files: string[] = []) {
  let settle = { accept: () => {}, refuse: (_: unknown) => {} };
  const say = vi.fn((_: string) => new Promise<void>((accept, refuse) => void (settle = { accept, refuse })));
  const meeting = {
    ...{ draft: new Store(text), unsent: new Store<Unsent>('') },
    encryption: new Store<EncryptionState | null>(null),
    attached: new Store<readonly Attached[]>(files.map((name) => ({ id: name, file: new File([], name) }))),
    uploader: { send: vi.fn(async (_: File, taken?: () => void) => (taken?.(), true)) },
    ...{ say, unsay: vi.fn() },
  };
  return {
    meeting,
    say,
    out: outgoingOf(meeting),
    accept: () => settle.accept(),
    refuse: (why: unknown) => settle.refuse(why),
  };
}

it('принято — поле пусто; пока идёт — второе нажатие ничего не отправляет', async () => {
  const { meeting, say, out, accept } = talk('привет');
  const sent = out.send();
  expect(out.sending.get()).toBe(true);
  expect(await out.send()).toBe(false);
  // Панель закрыли и открыли: отправка та же.
  expect(outgoingOf(meeting)).toBe(out);
  accept();
  expect(await sent).toBe(true);
  expect(say.mock.calls).toEqual([['привет']]);
  expect([meeting.draft.get(), out.sending.get(), out.error.get()]).toEqual(['', false, '']);
});

it('пока ждали, дописали — стирать нечего', async () => {
  const { meeting, out, accept } = talk('привет');
  const sent = out.send();
  meeting.draft.set('привет, как ты');
  accept();
  await sent;
  expect(meeting.draft.get()).toBe('привет, как ты');
});

it('не ушло — слова остаются до следующей отправки, текст — в поле', async () => {
  const { meeting, out, accept, refuse } = talk('привет');
  const sent = out.send();
  refuse(new FriendlyError('ключи ещё меняются'));
  expect(await sent).toBe(false);
  expect([meeting.draft.get(), out.error.get()]).toEqual(['привет', 'ключи ещё меняются']);
  const again = out.send();
  expect(out.error.get()).toBe('');
  accept();
  await again;
});

it('«Отменить» — ни слова об ошибке, текст остаётся', async () => {
  const { meeting, out, refuse } = talk('привет');
  const sent = out.send();
  out.stop();
  expect(meeting.unsay).toHaveBeenCalledOnce();
  refuse(new DOMException('not waiting for the keys', 'AbortError'));
  expect(await sent).toBe(false);
  expect([meeting.draft.get(), out.error.get()]).toEqual(['привет', '']);
});

it('оборвалось само — об этом сказано', async () => {
  const { out, refuse } = talk('привет');
  const sent = out.send();
  refuse(new DOMException('the request was aborted', 'AbortError'));
  await sent;
  expect(out.error.get()).not.toBe('');
});

const names = (attached: Store<readonly Attached[]>) =>
  attached.get().map(({ id, leaving }) => (leaving ? `${id}…` : id));

it('вложения — по одному и раньше текста; отправляемого над полем уже нет, добавленное тем временем ждёт', async () => {
  const { meeting, say, out, accept } = talk('подпись', ['а', 'б']);
  const { attached, uploader } = meeting;
  const settle: ((arrived: boolean) => void)[] = [];
  uploader.send.mockImplementation((_, taken) => {
    taken?.();
    return new Promise((resolve) => void settle.push(resolve));
  });
  const sent = out.send();
  expect([names(attached), settle.length]).toEqual([['б…'], 1]);
  attached.update((all) => [...all, { id: 'в', file: new File([], 'в') }]);
  settle[0]!(true);
  await vi.waitFor(() => expect(settle).toHaveLength(2));
  expect([names(attached), say.mock.calls]).toEqual([['в'], []]);
  settle[1]!(true);
  await vi.waitFor(() => expect(say).toHaveBeenCalledOnce());
  accept();
  expect(await sent).toBe(true);
  expect([names(attached), uploader.send.mock.calls.map(([file]) => file.name)]).toEqual([['в'], ['а', 'б']]);
});

it('файл не дошёл — остальные снова ждут, текст не уходит', async () => {
  const { meeting, say, out } = talk('подпись', ['а', 'б', 'в']);
  const { send } = meeting.uploader;
  send
    .mockImplementationOnce(async (_, taken) => (taken?.(), true))
    .mockImplementationOnce(async (_, taken) => (taken?.(), false));
  expect(await out.send()).toBe(false);
  expect([names(meeting.attached), meeting.draft.get(), out.sending.get()]).toEqual([
    ['в'],
    'подпись',
    false,
  ]);
  expect([say.mock.calls, out.error.get()]).toEqual([[], '']);
});

it('загрузчик за файл не взялся: прежний всё ещё не отправлен — файл никуда не делся', async () => {
  const { meeting, out } = talk('', ['а', 'б']);
  meeting.uploader.send.mockResolvedValueOnce(false);
  expect(await out.send()).toBe(false);
  expect(names(meeting.attached)).toEqual(['а', 'б']);
});

it('одни вложения, без слов — отправляются', async () => {
  const { meeting, say, out } = talk(' ', ['а']);
  expect(await out.send()).toBe(true);
  expect([names(meeting.attached), say.mock.calls]).toEqual([[], []]);
});

it('пустое не отправляется', async () => {
  const { say, out } = talk('  \n ');
  expect(await out.send()).toBe(false);
  expect(say).not.toHaveBeenCalled();
});
