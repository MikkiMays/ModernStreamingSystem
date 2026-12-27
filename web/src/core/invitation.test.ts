import { afterEach, describe, expect, it, vi } from 'vitest';
import { FriendlyError } from './failure';
import { expectationOf, linkDispute, parseInvite, type Destination } from './invitation';
import { rememberMode, UNKNOWN } from './meeting-mode';

describe('чего ждать от сервера, входя туда (expectationOf)', () => {
  const room = (n: number) => `${String(n).padStart(8, '0')}-2222-3333-4444-555555555555`;
  const [OPEN, SECRET] = [room(1), room(2)];
  rememberMode(SECRET, 1, { typed: '222222222' });
  const admission = (roomId: string, e2ee?: number) =>
    ({ roomId, snapshot: e2ee ? { e2ee } : {} }) as unknown as Extract<
      Destination,
      { kind: 'recent' }
    >['admission'];
  const favorite = (roomId: string) => ({ roomId }) as Extract<Destination, { kind: 'favorite' }>['favorite'];
  const invite = 'a'.repeat(43);

  /** Последнее — что известно вместо номера: код, а `null` — встречу создают. */
  it.each<[string, Destination | null, string | null, string | null, (string | null)?]>([
    ['новая встреча', null, null, null, null],
    ['приглашение', { kind: 'invite', roomId: OPEN, invite }, OPEN, null],
    ['приглашение в шифрованную', { kind: 'invite', roomId: SECRET, invite }, SECRET, 'remembered'],
    ['избранное', { kind: 'favorite', favorite: favorite(SECRET) }, SECRET, 'remembered'],
    ['недавняя', { kind: 'recent', admission: admission(OPEN) }, OPEN, null],
    ['недавняя, сама шифрованная', { kind: 'recent', admission: admission(OPEN, 1) }, OPEN, 'remembered'],
    ['полка аккаунта', { kind: 'account', target: { room: OPEN }, title: 'x' }, OPEN, null],
    ['беседа Telegram', { kind: 'account', target: { place: 'p' }, title: 'x' }, null, null],
    ['незнакомый код', { kind: 'code', code: '111111111' }, null, null, '111111111'],
    ['код шифрованной, где уже были', { kind: 'code', code: '222222222' }, SECRET, 'remembered'],
  ])('%s', (_, destination, asked, encrypted, code) => {
    expect(expectationOf(destination)).toEqual({ room: asked, encrypted, code });
  });

  it('приложение знает больше цели — верят ему', () => {
    const known = { room: SECRET, encrypted: 'remembered' } as const;
    const place: Destination = { kind: 'account', target: { place: 'p' }, title: 'x', expect: known };
    expect(expectationOf(place)).toBe(known);
    const recent: Destination = { kind: 'recent', admission: admission(OPEN), expect: UNKNOWN };
    expect(expectationOf(recent)).toBe(UNKNOWN);
  });

  it('в ссылке секрет — встреча обязана быть шифрованной, назван её номер или нет', () => {
    const secret = { k: 'TGluay1zZWNyZXQtay0xNg', kg: null };
    const linked: Destination = { kind: 'invite', roomId: OPEN, invite, secret };
    expect(expectationOf(linked)).toEqual({ room: OPEN, encrypted: 'link' });
    // Ссылка с кодом и секретом: встречи не называет, а требует.
    const byCode = { kind: 'code', code: '111111111', secret } as Destination;
    expect(expectationOf(byCode)).toEqual({ room: null, encrypted: 'link', code: '111111111' });
  });
});

describe('о чём ссылка спорит с памятью устройства (linkDispute, Р-199)', () => {
  const room = (n: number) => `${String(n).padStart(8, '0')}-3333-4444-5555-666666666666`;
  const [NEW, BY_CODE, BY_LINK] = [room(1), room(2), room(3)];
  const invite = 'a'.repeat(43);
  const [own, foreign] = [
    { k: 'TGluay1zZWNyZXQtay0xNg', kg: null },
    { k: 'QUFBQUFBQUFBQUFBQUFBQQ', kg: null },
  ];
  rememberMode(BY_CODE, 1, { typed: '333333333' });
  rememberMode(BY_LINK, 1, { told: '444444444', link: own });
  const recent = (roomId: string, e2ee?: number) =>
    ({ kind: 'recent', admission: { roomId, snapshot: { e2ee } }, secret: own }) as unknown as Destination;

  it.each<[string, Destination | null, string | null]>([
    ['новая встреча', null, null],
    ['незнакомая встреча', { kind: 'invite', roomId: NEW, invite, secret: own }, null],
    ['незнакомый код', { kind: 'code', code: '111111111', secret: own }, null],
    ['известная, ссылка без секрета', { kind: 'invite', roomId: BY_CODE, invite }, null],
    ['были по коду — приглашение', { kind: 'invite', roomId: BY_CODE, invite, secret: own }, 'asks'],
    ['были по коду — код и секрет', { kind: 'code', code: '333333333', secret: own }, 'asks'],
    ['были по коду — запись вкладки', recent(BY_CODE, 1), 'asks'],
    ['запись вкладки помнит шифрованную, а устройство — нет', recent(NEW, 1), 'asks'],
    ['запись вкладки об открытой', recent(NEW), null],
    ['та же ссылка', { kind: 'code', code: '444444444', secret: own }, null],
    ['другая — приглашение', { kind: 'invite', roomId: BY_LINK, invite, secret: foreign }, 'other'],
    ['другая — код и секрет', { kind: 'code', code: '444444444', secret: foreign }, 'other'],
  ])('%s', (_, destination, dispute) => {
    expect(linkDispute(destination)).toBe(dispute);
  });
});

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

  it('секрет бывает и у ссылки с кодом: её даёт вошедший по ссылке (Р-196)', () => {
    const byCode = (tail: string) => parseInvite(`https://cord.test/join/123456789${tail}`);
    expect(byCode(`#k=${K}`)).toStrictEqual({ kind: 'code', code: '123456789', secret: { k: K, kg: null } });
    expect(byCode(`#k=${K}&kg=3`)).toStrictEqual({
      kind: 'code',
      code: '123456789',
      secret: { k: K, kg: '3' },
    });
    // Испорченный — как у приглашения: секрета нет, а вход по коду остаётся.
    for (const tail of ['', '#', `#k=${K}&k=${K}`, `#k=%54${K.slice(3)}`, `#k=${K.slice(1)}`, `#k=${K}&kg=0`])
      expect(byCode(tail), tail).toStrictEqual({ kind: 'code', code: '123456789' });
  });

  it('набранный код секрета не несёт, а код с хвостом — не код', () => {
    expect(parseInvite('123-456-789')).toStrictEqual({ kind: 'code', code: '123456789' });
    expect(() => parseInvite(`123456789#k=${K}`)).toThrow(FriendlyError);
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
