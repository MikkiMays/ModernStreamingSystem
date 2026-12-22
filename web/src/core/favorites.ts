import { request } from '../api/client';
import type { Admission } from '../api/types';
import type { components } from '../api/generated';
import { notifyDesktop } from './desktop';
import { entryHeaders, profileSecret } from './identity';
import { t } from '../i18n';
import { FriendlyError } from './failure';

export type Favorite = components['schemas']['Favorite'];
/** Ключ избранного — профиль устройства (`core/identity.ts`): тот же секрет, что `X-Cord-Profile`. */
export const favoriteProfile = profileSecret;
export const favoriteApi = {
  list: () => request<Favorite[]>('/favorites', {}, favoriteProfile()),
  async save(admission: Admission) {
    await request(
      `/favorites/${admission.roomId}`,
      { method: 'PUT', body: JSON.stringify({ roomCredential: admission.credential }) },
      favoriteProfile(),
    );
    notifyDesktop('favorites.changed');
  },
  async remove(roomId: string) {
    await request(`/favorites/${roomId}`, { method: 'DELETE' }, favoriteProfile());
    setAutoJoin(roomId, false);
    notifyDesktop('favorites.changed');
  },
  async reorder(roomIds: string[]) {
    try {
      await request(
        '/favorites/order',
        { method: 'PUT', body: JSON.stringify({ roomIds }) },
        favoriteProfile(),
      );
    } catch (error) {
      if (error instanceof Error && 'status' in error && (error.status === 404 || error.status === 405))
        throw new FriendlyError(t(($) => $.favorites.errors.orderUnsupported));
      throw error;
    }
    notifyDesktop('favorites.changed');
  },
  /**
   * Вход в сохранённую встречу. Профиль здесь дважды: ключом к записи избранного и профилем
   * входящего — по нему ядро держит одну встречу на профиль (T52); `leave` — после «Выйти оттуда и
   * войти сюда».
   */
  join: (roomId: string, name: string, commandId: string, leave?: string) =>
    request<Admission>(
      `/favorites/${roomId}/join`,
      { method: 'POST', body: JSON.stringify({ name, commandId }), headers: entryHeaders(leave) },
      favoriteProfile(),
    ),
};

/**
 * The last list this server gave us, kept so the home has something to show while it asks
 * again. Storage is per origin, so this is already per server: one server's rooms can never
 * appear under another. The profile is recorded with it because a new profile means a
 * different set of favourites, and showing the old one would be showing someone else's.
 */
const FAVORITES_KEY = 'cord:favorites:v1';
export function cachedFavorites(): Favorite[] | undefined {
  try {
    const saved = JSON.parse(localStorage.getItem(FAVORITES_KEY) ?? 'null') as {
      profile?: string;
      rooms?: unknown;
    } | null;
    if (saved?.profile !== favoriteProfile() || !Array.isArray(saved.rooms)) return undefined;
    const rooms = saved.rooms.filter(
      (room): room is Favorite =>
        !!room &&
        typeof (room as Favorite).roomId === 'string' &&
        typeof (room as Favorite).title === 'string',
    );
    return rooms.length ? rooms : undefined;
  } catch {
    return undefined;
  }
}
export function cacheFavorites(rooms: Favorite[]) {
  try {
    const before = cachedFavorites() ?? [];
    localStorage.setItem(FAVORITES_KEY, JSON.stringify({ profile: favoriteProfile(), rooms }));
    forgetAutoJoinForMissingRooms(before, rooms);
  } catch {
    /* The list is still correct in memory for this visit. */
  }
}

/**
 * Забыть автовход в комнаты, которых больше нет.
 *
 * Список автовхода пополнялся сам и очищался только руками: `remove` вычёркивает комнату,
 * когда её убирают из избранного, — а встреча, которую сервер удалил по сроку хранения,
 * никем не убирается и остаётся в `localStorage` навсегда. Сами по себе тридцать шесть байт
 * ничего не весят; плохо то, что список растёт от простого пользования и не уменьшается
 * никогда. Ответ уже есть в руках: сервер только что прислал полный список избранного, и
 * то, что было в прежнем и пропало из нового, — комнаты, в которые войти больше нельзя.
 *
 * Только пропавшие, а не все незнакомые: у вошедшего через Telegram автоподключение бывает и у встреч, которые
 * лежат на полке аккаунта, а в избранном устройства не значатся, — их этот список не касается.
 */
function forgetAutoJoinForMissingRooms(before: Favorite[], rooms: Favorite[]) {
  const saved: unknown = JSON.parse(localStorage.getItem('cord:autojoin:v1') ?? '[]');
  if (!Array.isArray(saved) || saved.length === 0) return;
  const live = new Set(rooms.map((room) => room.roomId));
  const gone = new Set(before.map((room) => room.roomId).filter((id) => !live.has(id)));
  const kept = saved.filter((id): id is string => typeof id === 'string' && !gone.has(id));
  if (kept.length !== saved.length) localStorage.setItem('cord:autojoin:v1', JSON.stringify(kept));
}

export function autoJoinEnabled(roomId: string): boolean {
  try {
    const rooms: unknown = JSON.parse(localStorage.getItem('cord:autojoin:v1') ?? '[]');
    return Array.isArray(rooms) && rooms.includes(roomId);
  } catch {
    return false;
  }
}
export function setAutoJoin(roomId: string, enabled: boolean) {
  let rooms: string[] = [];
  try {
    const saved: unknown = JSON.parse(localStorage.getItem('cord:autojoin:v1') ?? '[]');
    if (Array.isArray(saved))
      rooms = saved.filter((id): id is string => typeof id === 'string' && id !== roomId);
  } catch {
    /* Use a fresh list when preferences are corrupt. */
  }
  if (enabled) rooms.push(roomId);
  localStorage.setItem('cord:autojoin:v1', JSON.stringify(rooms));
}
