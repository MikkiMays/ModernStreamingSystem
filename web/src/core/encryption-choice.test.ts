import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createChoice, rememberCreateChoice } from './encryption-choice';

/** Последний выбор человека при создании встречи (`design/e2ee-ui.md` §14): помнит его это устройство. */
const KEY = 'cord:e2ee:create';
beforeEach(() => localStorage.clear());
afterEach(() => vi.restoreAllMocks());

it('человек ещё не выбирал — решает предложение сервера', () => {
  expect([createChoice('optin'), createChoice('default')]).toEqual([false, true]);
});

it.each([
  [true, '1'],
  [false, '0'],
])('выбрал %s — так и остаётся, что бы сервер ни предлагал', (on, written) => {
  rememberCreateChoice(on);
  expect(localStorage.getItem(KEY)).toBe(written);
  expect([createChoice('optin'), createChoice('default')]).toEqual([on, on]);
});

it.each(['', 'true', 'да', '{"on":1}'])('чужая запись «%s» — как будто не выбирал', (written) => {
  localStorage.setItem(KEY, written);
  expect([createChoice('optin'), createChoice('default')]).toEqual([false, true]);
});

it('хранилище закрыто — умолчание, и без ошибки', () => {
  const closed = () => {
    throw new DOMException('denied', 'SecurityError');
  };
  vi.spyOn(Storage.prototype, 'getItem').mockImplementation(closed);
  vi.spyOn(Storage.prototype, 'setItem').mockImplementation(closed);
  expect(() => rememberCreateChoice(true)).not.toThrow();
  expect([createChoice('optin'), createChoice('default')]).toEqual([false, true]);
});
