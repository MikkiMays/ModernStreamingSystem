// @vitest-environment node
import { describe, expect, it } from 'vitest';
import type { Member } from '../state';
import { sequence, toHex } from '../test-kit';
import { type KnownMessage, MESSAGES_MAX, MessageKeys } from './messages';

const ANNA: Member = '00000001-0000-4000-8000-000000000000';
const message = (opened: number, key = sequence(32, opened)): KnownMessage => ({
  ...{ author: ANNA, hello: 'aa', g: 1, key, opened },
});
const wiped = (bytes: Uint8Array) => bytes.every((byte) => byte === 0);

describe('ключи сообщений', () => {
  it('миг и ключ — первого открытия: повтор ничего не меняет', () => {
    const messages = new MessageKeys();
    messages.keep('one', message(5));
    messages.keep('one', message(9));
    expect(messages.get('one')).toEqual(message(5));
    expect(messages.get('two')).toBeNull();
    expect(messages.size).toBe(1);
  });

  it('ключ — своя копия', () => {
    const messages = new MessageKeys();
    const given = message(5);
    messages.keep('one', given);
    given.key.fill(0);
    expect(toHex(messages.get('one')!.key)).toBe(toHex(sequence(32, 5)));
  });

  it('помнится не больше предела: уходит открытое раньше прочих, и ключ его затёрт', () => {
    const messages = new MessageKeys();
    for (let i = 0; i < MESSAGES_MAX; i++) messages.keep(`${i}`, message(i + 1));
    const first = messages.get('0')!.key;
    messages.keep('more', message(MESSAGES_MAX + 1));
    expect(messages.size).toBe(MESSAGES_MAX);
    expect(messages.get('0')).toBeNull();
    expect(wiped(first)).toBe(true);
    expect([messages.get('1'), messages.get('more')]).not.toContain(null);
  });

  it('конец: затёрто всё, и больше не берётся ничего', () => {
    const messages = new MessageKeys();
    messages.keep('one', message(5));
    const { key } = messages.get('one')!;
    messages.wipe();
    messages.keep('two', message(6));
    expect(wiped(key)).toBe(true);
    expect([messages.size, messages.get('one'), messages.get('two')]).toEqual([0, null, null]);
  });
});
