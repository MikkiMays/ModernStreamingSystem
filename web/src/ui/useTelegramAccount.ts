import { useEffect, useSyncExternalStore } from 'react';
import { useQuery, useQueryClient, type QueryClient } from '@tanstack/react-query';
import type { Admission } from '../api/types';
import { ApiError } from '../api/client';
import { clientKind } from '../core/client-kind';
import {
  accountApi,
  forgetAccountLocally,
  previewOn,
  sessionGone,
  signedHint,
  signedOutAnswer,
  subscribeSignedHint,
  type AccountHome,
  type AccountMe,
  type AccountRoom,
} from '../core/telegram-account';
import { useFavoriteMembership, useFavorites, useFavoritesLimit } from './useFavorites';

/**
 * Аккаунт Telegram на сайте — слой данных для облика (шаг 6, задача 7; облик — задачи 10 и 11).
 *
 * Кто вошёл, служба спрашивается только при отметке «здесь входили» (решение 19) и только на сайте (`clientKind()`
 * `web`: в приложениях вход — шаг 6.1). Сессии нет (`401 TG_WEB_SESSION`: вышел на другом устройстве, «Удалить мои
 * данные» в Mini App, срок) или нет службы шага 6 (404 без кода) — тихо «не вошёл»: ни ошибки, ни тоста, а с
 * устройства уходит всё, что от аккаунта было (Review Focus 3). Запросы аккаунта живут в кэше под одним ключом —
 * «Выйти» убирает их разом.
 */
export const ACCOUNT_QUERY = ['telegram-account'] as const;
const ME_KEY = [...ACCOUNT_QUERY, 'me'] as const;
const HOME_KEY = [...ACCOUNT_QUERY, 'home'] as const;
/** Тот же ключ, что у панели «Подключить Telegram» (`ui/Services.tsx`): каталог — один запрос. */
const CATALOG_KEY = ['telegram-catalog'] as const;
/** Опрос главной вошедшего — раз в 15 с, пока главная видна (решение плана). */
export const HOME_POLL_MS = 15_000;

export type AccountStatus = 'out' | 'in' | 'checking';

/** Отметка «здесь входили» — живая: меняется и из соседней вкладки. */
export function useSignedHint(): boolean {
  return useSyncExternalStore(subscribeSignedHint, signedHint, () => false);
}

/**
 * «Не вошёл» на этом устройстве без запроса к службе: отметки и допуски встреч аккаунта (`forgetAccountLocally`) и
 * кэш запросов аккаунта. Соседние вкладки узнают об этом по снятой отметке.
 */
export function signOutLocally(client: QueryClient) {
  forgetAccountLocally();
  client.removeQueries({ queryKey: ACCOUNT_QUERY });
}

/**
 * Ответ `web/me` или `web/home` — или `null`, если сессии больше нет или нет службы шага 6 (тогда «не вошёл» наводит
 * {@link useGoneQuietly}).
 */
async function quietly<T>(work: Promise<T>): Promise<T | null> {
  try {
    return await work;
  } catch (error) {
    if (signedOutAnswer(error)) return null;
    throw error;
  }
}

/** Ответ `null` — сессии нет: убрать следы аккаунта после отрисовки, а не изнутри запроса. */
function useGoneQuietly(gone: boolean) {
  const client = useQueryClient();
  useEffect(() => {
    if (gone) signOutLocally(client);
  }, [gone, client]);
}

/** Один повтор — только сбою сети или службы, не отказу. */
const retryOnce = (count: number, error: unknown) =>
  count < 1 && !(error instanceof ApiError && error.status < 500);

/** Кто вошёл — без каталога: его спрашивают только там, где показывают вход. */
function useAccountSession(): { status: AccountStatus; me: AccountMe | null } {
  const hint = useSignedHint();
  const asked = clientKind() === 'web' && hint;
  const me = useQuery({
    queryKey: ME_KEY,
    queryFn: () => quietly(accountApi.me()),
    enabled: asked,
    retry: retryOnce,
  });
  useGoneQuietly(asked && me.data === null);
  if (!asked || me.data === null) return { status: 'out', me: null };
  if (me.data) return { status: 'in', me: me.data };
  return { status: me.isPending ? 'checking' : 'out', me: null };
}

/**
 * Вход через Telegram: `available` — сайт, и служба открыла вход всем (`catalog.login`) или это устройство открыло
 * показ для проверяющих (`?tg-preview=1`); `signIn` уходит к Telegram; `signOut` — «Выйти» на этом устройстве.
 * Служба выход не подтвердила (сеть) — отказ, и человек остаётся вошедшим: может нажать ещё раз.
 */
export function useTelegramAccount() {
  const client = useQueryClient();
  const session = useAccountSession();
  const web = clientKind() === 'web';
  const catalog = useQuery({
    queryKey: CATALOG_KEY,
    queryFn: () => accountApi.catalog(),
    enabled: web,
    staleTime: 60_000,
    retry: false,
  });
  return {
    available: web && (catalog.data?.login === true || previewOn()),
    status: session.status,
    me: session.me,
    signIn: (returnTo: 'home' | 'settings' = 'home') => accountApi.login(returnTo),
    async signOut() {
      try {
        await accountApi.logout();
      } catch (error) {
        // Сессии уже нет или нет службы шага 6 — закрывать у неё нечего.
        if (!signedOutAnswer(error)) throw error;
      }
      signOutLocally(client);
    },
  };
}

/** `web/home` — общий запрос главной и звезды; опрашивает только главная. */
function useHomeQuery(enabled: boolean, poll: boolean) {
  const query = useQuery({
    queryKey: HOME_KEY,
    queryFn: () => quietly(accountApi.home()),
    enabled,
    retry: false,
    ...(poll
      ? {
          staleTime: 0,
          refetchInterval: HOME_POLL_MS,
          refetchIntervalInBackground: false,
          refetchOnWindowFocus: 'always' as const,
        }
      : {}),
  });
  useGoneQuietly(enabled && query.data === null);
  return query;
}

/**
 * Главная вошедшего (`web/home`): опрос раз в 15 с, пока вкладка видна, и сразу при возврате на неё. Неудачный
 * опрос (ядро или служба молчат, `503 TG_OFF`) оставляет прежний список (Review Focus 5); сессии нет — тихо «не
 * вошёл». `data` — `null` на миг между ответом «сессии нет» и уборкой.
 */
export function useAccountHome() {
  const { status } = useAccountSession();
  return useHomeQuery(status === 'in', true);
}

/**
 * Звезда обеих полок (решение 23, Ruling 8 сверки). Вошедший сохраняет встречу в аккаунт, и предел полки устройства
 * его не запирает; снятие звезды убирает встречу с обеих полок. Не вошёл — избранное устройства, как прежде.
 * `deviceOnly` — встреча, привязанная к беседе (звезда — только у её создателя): всегда полка устройства — в аккаунт
 * такую встречу не положить (ядро ответит `TELEGRAM_ONLY`), а её строка аккаунта — это «Это я», её здесь не трогают.
 */
export function useSaved(roomId: string, deviceOnly = false) {
  const client = useQueryClient();
  const { status } = useAccountSession();
  const toAccount = status === 'in' && !deviceOnly;
  const favorites = useFavorites();
  const membership = useFavoriteMembership();
  const limit = useFavoritesLimit();
  const home = useHomeQuery(toAccount, false);
  const onDevice = !!favorites.data?.some((room) => room.roomId === roomId);
  const onAccount = toAccount && !!home.data?.shelf.some((room) => room.roomId === roomId);
  const saved = onDevice || onAccount;
  /** Полка аккаунта в кэше — сразу; её нет (главная не открывалась) — спросить заново. */
  const shelve = (change: (shelf: AccountRoom[]) => AccountRoom[]) => {
    if (client.getQueryData<AccountHome | null>(HOME_KEY))
      client.setQueryData<AccountHome | null>(HOME_KEY, (known) =>
        known ? { ...known, shelf: change(known.shelf) } : known,
      );
    else void client.invalidateQueries({ queryKey: HOME_KEY });
  };
  return {
    saved,
    limit,
    /** Полка устройства полна, а встреча идёт туда (не вошёл): звезда говорит почему, а не молчит. */
    full: !saved && !toAccount && (favorites.data?.length ?? 0) >= limit,
    async toggle(admission: Pick<Admission, 'roomId' | 'credential'>) {
      try {
        if (saved) {
          if (onAccount) {
            await accountApi.remove(roomId);
            shelve((shelf) => shelf.filter((room) => room.roomId !== roomId));
          }
          if (onDevice) await membership.remove(roomId);
        } else if (toAccount) {
          const room = await accountApi.save(admission);
          shelve((shelf) => [room, ...shelf.filter((known) => known.roomId !== room.roomId)]);
        } else await membership.save(admission);
      } catch (error) {
        // Сессии нет — «не вошёл», а отказ словами службы («Войдите ещё раз») покажет звезда.
        if (toAccount && sessionGone(error)) signOutLocally(client);
        throw error;
      }
    },
  };
}
