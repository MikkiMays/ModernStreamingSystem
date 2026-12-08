import { describe, expect, it } from 'vitest';
import { FriendlyError } from './failure';
import { parseInvite } from './invitation';

describe('куда ведёт ссылка (parseInvite)', () => {
  it('код, ссылка с кодом и приглашение', () => {
    expect(parseInvite('123-456-789')).toEqual({ kind: 'code', code: '123456789' });
    expect(parseInvite('https://cord.test/join/123456789')).toEqual({ kind: 'code', code: '123456789' });
    const room = '11111111-2222-3333-4444-555555555555';
    const invite = 'a'.repeat(43);
    expect(parseInvite(`https://cord.test/join/${room}#invite=${invite}`)).toEqual({
      kind: 'invite',
      roomId: room,
      invite,
    });
  });

  it('ссылка организатора прежнего бота (`/host#token=`) больше никуда не ведёт', () => {
    // Её выдавал только прежний бот, а `/services/claims/*` снят вместе с ним: вход по ней — отказ разбора.
    expect(() => parseInvite(`https://cord.test/host#token=${'b'.repeat(32)}`)).toThrow(FriendlyError);
  });
});
