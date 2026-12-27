import { afterEach, describe, expect, it } from 'vitest';
import { capsSettling, clientHeaders, declareCaps, settleCaps } from './client-kind';

afterEach(() => {
  declareCaps(null);
  settleCaps(null);
});

describe('умения клиента в заголовках', () => {
  it('не объявлены — заголовки прежние, одно слово клиента', () => {
    expect(Object.entries(clientHeaders())).toEqual([['X-Cord-Client', 'web']]);
  });

  it('объявлены — рядом со словом клиента; сняты — прежние', () => {
    declareCaps('e2ee1');
    expect(clientHeaders()).toStrictEqual({ 'X-Cord-Client': 'web', 'X-Cord-Caps': 'e2ee1' });
    declareCaps(null);
    expect(clientHeaders()).toStrictEqual({ 'X-Cord-Client': 'web' });
  });

  it('идущая проверка заголовков не меняет; сорвавшаяся — не ошибка страницы', async () => {
    expect(capsSettling()).toBeNull();
    const unhandled: unknown[] = [];
    const listen = (reason: unknown) => void unhandled.push(reason);
    process.on('unhandledRejection', listen);
    const check = Promise.reject(new Error('worker'));
    settleCaps(check);
    expect(capsSettling()).toBe(check);
    expect(clientHeaders()).toStrictEqual({ 'X-Cord-Client': 'web' });
    await new Promise((resolve) => setTimeout(resolve, 5));
    process.off('unhandledRejection', listen);
    expect(unhandled).toEqual([]);
    settleCaps(null);
    expect(capsSettling()).toBeNull();
  });
});
