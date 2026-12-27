import type { Admission } from '../api/types';
import type { Favorite } from './favorites';
import type { EnterTarget } from './telegram-account';
import { t } from '../i18n';
import { FriendlyError } from './failure';
import { linkFragment, type LinkFragment } from './link-fragment';

export type Destination =
  /** `secret` — секрет шифрованной встречи из той же ссылки (Р-192): с устройства он не уходит. */
  | { kind: 'invite'; roomId: string; invite: string; secret?: LinkFragment }
  | { kind: 'code'; code: string }
  | { kind: 'favorite'; favorite: Favorite }
  | { kind: 'recent'; admission: Admission }
  /**
   * Вход из аккаунта Telegram (шаг 6) — через службу: встреча полки (`room`) или встреча беседы (`place`, имя из
   * Telegram). `title` — что написать на экране входа. `resumed` — сюда привела перезагрузка или «Вперёд», а не
   * нажатие человека: автоподключение с включённым микрофоном тогда не действует.
   */
  | { kind: 'account'; target: EnterTarget; title: string; resumed?: true };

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
