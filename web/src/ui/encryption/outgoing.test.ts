import { expect, it, vi } from 'vitest';
import { FriendlyError } from '../../core/failure';
import type { Unsent } from '../../core/chat-view';
import type { EncryptionState } from '../../core/meeting-encryption';
import { Store } from '../../core/store';
import { outgoingOf } from './outgoing';

function talk(text: string) {
  let settle = { accept: () => {}, refuse: (_: unknown) => {} };
  const say = vi.fn((_: string) => new Promise<void>((accept, refuse) => void (settle = { accept, refuse })));
  const meeting = {
    ...{ draft: new Store(text), unsent: new Store<Unsent>('') },
    encryption: new Store<EncryptionState | null>(null),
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

it('пустое не отправляется', async () => {
  const { say, out } = talk('  \n ');
  expect(await out.send()).toBe(false);
  expect(say).not.toHaveBeenCalled();
});
