import type { Bytes } from '..';

/**
 * `helloId` и `hid` в договоре модуля состояния — шестнадцатеричные строки в нижнем регистре: их порядок и есть порядок
 * байтов. Запись одна, поэтому заглавная буква, пробел и `0x` — не запись, а ошибка.
 */

const DIGITS = '0123456789abcdef';

export function toHex(bytes: Uint8Array): string {
  let text = '';
  for (const byte of bytes) text += DIGITS[byte >> 4]! + DIGITS[byte & 15]!;
  return text;
}

export function fromHex(text: string): Bytes | null {
  if (!/^(?:[0-9a-f]{2})*$/.test(text) || text.length % 2) return null;
  return Uint8Array.from({ length: text.length / 2 }, (_, i) =>
    Number.parseInt(text.slice(2 * i, 2 * i + 2), 16),
  );
}
