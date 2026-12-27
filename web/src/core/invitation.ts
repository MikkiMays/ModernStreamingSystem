import type { Admission } from '../api/types';
import type { Favorite } from './favorites';
import type { EnterTarget } from './telegram-account';
import { t } from '../i18n';
import { FriendlyError } from './failure';
import { linkFragment, type LinkFragment } from './link-fragment';
import { encrypted, expectEncryption } from './meeting-encryption';
import { noteLinkSecret, towards, towardsCode, UNKNOWN, type Expectation } from './meeting-mode';

export type Destination =
  /** `secret` — секрет шифрованной встречи из той же ссылки (Р-192): с устройства он не уходит. */
  | { kind: 'invite'; roomId: string; invite: string; secret?: LinkFragment }
  | { kind: 'code'; code: string }
  | { kind: 'favorite'; favorite: Favorite }
  | { kind: 'recent'; admission: Admission; expect?: Expectation }
  /**
   * Вход из аккаунта Telegram (шаг 6) — через службу: встреча полки (`room`) или встреча беседы (`place`, имя из
   * Telegram). `title` — что написать на экране входа. `resumed` — сюда привела перезагрузка или «Вперёд», а не
   * нажатие человека: автоподключение с включённым микрофоном тогда не действует. `expect` (и у недавней) — чего ждать
   * от сервера, если приложение знает об этом больше, чем говорит сама цель.
   */
  | { kind: 'account'; target: EnterTarget; title: string; resumed?: true; expect?: Expectation };

/**
 * Чего ждать от сервера, входя туда ({@link Expectation}): говорят сама цель и память устройства. Секрет в ссылке — слово
 * того, кто её дал: встреча шифрована, даже если номера её ссылка не называет.
 */
export function expectationOf(destination: Destination | null): Expectation {
  if (!destination) return UNKNOWN;
  const expect = named(destination);
  return 'secret' in destination && destination.secret ? { ...expect, encrypted: 'link' } : expect;
}
function named(destination: Destination): Expectation {
  switch (destination.kind) {
    case 'invite':
      return towards(destination.roomId);
    case 'favorite':
      return towards(destination.favorite.roomId);
    case 'recent':
      return destination.expect ?? towards(destination.admission.roomId, encrypted(destination.admission));
    case 'account':
      if (destination.expect) return destination.expect;
      return 'room' in destination.target ? towards(destination.target.room) : UNKNOWN;
    case 'code':
      return towardsCode(destination.code);
  }
}

export function formatCode(value: string) {
  return value
    .replace(/\D/g, '')
    .slice(0, 9)
    .replace(/(\d{3})(?=\d)/g, '$1-');
}

/**
 * Адрес из того, что набрали или вставили; не адрес — `null`. Ошибку движка наружу не выпускает: в её словах бывает сама
 * ссылка, а в той — приглашение и секрет.
 */
function addressOf(value: string): URL | null {
  try {
    return new URL(value.trim(), location.origin);
  } catch {
    return null;
  }
}

export function parseInvite(value: string): Destination {
  if (/^\d{3}-?\d{3}-?\d{3}$/.test(value.trim())) return { kind: 'code', code: value.replace(/\D/g, '') };
  const url = addressOf(value);
  if (!url) throw new FriendlyError(t(($) => $.invite.parseFailed));
  const code = /^\/join\/(\d{9})$/.exec(url.pathname);
  if (code?.[1]) return { kind: 'code', code: code[1] };
  const match = /^\/join\/([0-9a-f-]{36})$/.exec(url.pathname);
  const invite = new URLSearchParams(url.hash.slice(1)).get('invite');
  if (!match?.[1] || !invite || !/^[A-Za-z0-9_-]{43}$/.test(invite))
    throw new FriendlyError(t(($) => $.invite.parseFailed));
  const secret = linkFragment(url.hash);
  return { kind: 'invite', roomId: match[1], invite, ...(secret ? { secret } : {}) };
}

/**
 * Приглашение, с которым человек пришёл: разобрать и запомнить на странице секрет ссылки (Р-192, Р-194) — раньше, чем
 * появится экран входа. Секрет есть только у шифрованной встречи, и умение её вести понадобится сейчас.
 */
export function openInvite(value: string): Destination {
  const destination = parseInvite(value);
  if (destination.kind === 'invite' && destination.secret) {
    noteLinkSecret(destination.roomId, destination.secret);
    expectEncryption();
  }
  return destination;
}
