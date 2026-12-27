import { concat, hex } from '../cfe1/bytes';
import { sha256 } from './sha256';

/**
 * Метки ключей отправки, которые страница уже кому-нибудь отдавала. Счётчик кадров у ключа начинается с нуля в каждом
 * воркере, поэтому те же байты нельзя отдать ни под другим поколением, ни новому воркеру, ни другому экземпляру: память —
 * у страницы. Хранится не ключ, а начало хеша со случайной солью страницы: сравнить можно, восстановить — нет.
 */

const MARK_BYTES = 16;

let salt: Uint8Array | null = null;
const marks = new Set<string>();

/** Запомнить ключ; `false` — такой уже отдавали. */
export function remember(key: Uint8Array): boolean {
  salt ??= crypto.getRandomValues(new Uint8Array(32));
  const input = concat([salt, key]);
  const mark = hex(sha256(input).subarray(0, MARK_BYTES));
  input.fill(0);
  if (marks.has(mark)) return false;
  marks.add(mark);
  return true;
}

/** Чистая страница. Только для тестов. */
export function resetMarks() {
  salt = null;
  marks.clear();
}
