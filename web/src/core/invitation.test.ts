import { afterEach, describe, expect, it, vi } from 'vitest';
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

  const ROOM = '11111111-2222-3333-4444-555555555555';
  const INVITE = 'a'.repeat(43);
  const K = 'TGluay1zZWNyZXQtay0xNg';
  const link = (tail: string) => `https://cord.test/join/${ROOM}#invite=${INVITE}${tail}`;

  it('секрет ссылки — рядом с приглашением, как записан', () => {
    expect(parseInvite(link(`&k=${K}`))).toEqual({
      kind: 'invite',
      roomId: ROOM,
      invite: INVITE,
      secret: { k: K, kg: null },
    });
    expect(parseInvite(` https://cord.test/join/${ROOM}#k=${K}&kg=3&invite=${INVITE} `)).toEqual({
      kind: 'invite',
      roomId: ROOM,
      invite: INVITE,
      secret: { k: K, kg: '3' },
    });
  });

  it('секрета нет или он испорчен — приглашение как прежде, поля нет вовсе', () => {
    for (const tail of ['', `&k=${K}&k=${K}`, `&k=%54${K.slice(3)}`, `&k=${K.slice(1)}`, `&k=${K}&kg=0`])
      expect(parseInvite(link(tail)), tail).toStrictEqual({ kind: 'invite', roomId: ROOM, invite: INVITE });
  });

  it('у ссылки с кодом секрета не бывает', () => {
    expect(parseInvite(`https://cord.test/join/123456789#k=${K}`)).toStrictEqual({
      kind: 'code',
      code: '123456789',
    });
  });

  describe('ссылка, которую не прочесть', () => {
    afterEach(() => vi.unstubAllGlobals());
    const VALUE = `https:// cord.test/join/${ROOM}#invite=${INVITE}&k=${K}`;

    /** Настоящие слова движков (Chromium 153, Firefox 155, WebKit 26.6, Node 24): два повторяют саму ссылку. */
    it.each([
      ['Chromium', () => new TypeError("Failed to construct 'URL': Invalid URL")],
      ['Firefox', (value: string) => new TypeError(`URL constructor: ${value} is not a valid URL.`)],
      ['WebKit', (value: string) => new TypeError(`"${value}" cannot be parsed as a URL.`)],
      ['Node', (value: string) => Object.assign(new TypeError('Invalid URL'), { input: value })],
    ])('%s: наружу — своя ошибка, и от ссылки в ней ничего', (_, refusal) => {
      vi.stubGlobal(
        'URL',
        class {
          constructor(value: string) {
            throw refusal(value);
          }
        },
      );
      let thrown: unknown;
      try {
        parseInvite(VALUE);
      } catch (error) {
        thrown = error;
      }
      expect(thrown).toBeInstanceOf(FriendlyError);
      const error = thrown as FriendlyError & Record<string, unknown>;
      expect(error.message).toBe('Введите 9 цифр кода или полную ссылку приглашения');
      expect('cause' in error).toBe(false);
      const words = Object.getOwnPropertyNames(error).map((name) => String(error[name]));
      for (const word of words) for (const part of [K, INVITE, ROOM]) expect(word).not.toContain(part);
    });
  });

  it('ссылка организатора прежнего бота (`/host#token=`) больше никуда не ведёт', () => {
    // Её выдавал только прежний бот, а `/services/claims/*` снят вместе с ним: вход по ней — отказ разбора.
    expect(() => parseInvite(`https://cord.test/host#token=${'b'.repeat(32)}`)).toThrow(FriendlyError);
  });
});
