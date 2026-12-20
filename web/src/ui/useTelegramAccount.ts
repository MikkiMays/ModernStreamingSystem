import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { useQuery, useQueryClient, type QueryClient } from '@tanstack/react-query';
import type { Admission } from '../api/types';
import { ApiError } from '../api/client';
import { clientKind } from '../core/client-kind';
import {
  accountApi,
  enteredByAccount,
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
import { deviceLoginHere } from '../core/telegram-device';
import { serviceAbsent } from '../core/telegram-link';
import { useFavoriteMembership, useFavorites, useFavoritesLimit } from './useFavorites';

/**
 * Аккаунт Telegram на сайте — слой данных для облика (шаг 6, задача 7; облик — задачи 10 и 11).
 *
 * Кто вошёл, служба спрашивается только при отметке «здесь входили» (решение 19) — на сайте и в приложениях Windows и
 * Android (шаг 6.1: там вход — по коду устройства, а сессия — та же cookie сайта), но не в Mini App. Сессии нет (`401 TG_WEB_SESSION`: вышел на другом устройстве, «Удалить мои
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

/**
 * `paused` — отметка «здесь входили» есть, а служба на «кто вошёл» ответила не «вошёл» и не «не вошёл» (`503 TG_OFF`
 * — вход выключен ступенью, сбой, сеть). Cookie сессии при этом может быть жива: облик всё равно даёт «Выйти» (M9
 * итоговой проверки волны А) — иначе на общем компьютере прежний человек вернулся бы, когда вход снова откроют.
 */
export type AccountStatus = 'out' | 'in' | 'checking' | 'paused';
/** Пока вход приостановлен, служба спрашивается раз в минуту: ступень вернули — облик снова «вошёл» без перезагрузки. */
const PAUSED_RETRY_MS = 60_000;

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
  const asked = clientKind() !== 'telegram' && hint;
  const me = useQuery({
    queryKey: ME_KEY,
    queryFn: () => quietly(accountApi.me()),
    enabled: asked,
    retry: retryOnce,
    refetchInterval: (query) => (query.state.status === 'error' ? PAUSED_RETRY_MS : false),
  });
  useGoneQuietly(asked && me.data === null);
  if (!asked || me.data === null) return { status: 'out', me: null };
  if (me.data) return { status: 'in', me: me.data };
  return { status: me.isPending ? 'checking' : 'paused', me: null };
}

/**
 * Вход через Telegram: `available` — на сайте служба открыла вход всем (`catalog.login`), в приложении Windows или
 * Android — вход по коду (`catalog.device`, шаг 6.1), или это устройство открыло показ для проверяющих
 * (`?tg-preview=1`); `signIn` уходит к Telegram (только сайт: приложение открывает окно с кодом — `useSignIn`);
 * `leaves` — вход уводит страницу (сайт): во встрече его не предлагают. `signOut` — «Выйти» на этом устройстве.
 * Служба выход не подтвердила (сеть) — отказ, и человек остаётся вошедшим: может нажать ещё раз.
 */
export function useTelegramAccount() {
  const client = useQueryClient();
  const session = useAccountSession();
  const web = clientKind() === 'web';
  const app = deviceLoginHere();
  const catalog = useQuery({
    queryKey: CATALOG_KEY,
    queryFn: () => accountApi.catalog(),
    enabled: web || app,
    staleTime: 60_000,
    retry: false,
  });
  const preview = previewOn();
  const open = web ? catalog.data?.login === true : app && catalog.data?.device === true;
  return {
    available: (web || app) && (open || preview),
    /** Известно, открыт ли вход: входа нет вовсе (Mini App), каталог ответил или не ответил, устройство открыло показ. */
    ready: !(web || app) || preview || !catalog.isPending,
    leaves: web,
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
    /**
     * «Выйти везде» (шаг 6.1): служба закрывает все сессии человека — сайт в любых браузерах и приложения; здесь —
     * то же «не вошёл», что после «Выйти». Сессии уже нет — закрывать нечего, здесь тоже «не вошёл».
     */
    async signOutAll() {
      try {
        await accountApi.logoutAll();
      } catch (error) {
        if (!signedOutAnswer(error)) throw error;
      }
      signOutLocally(client);
    },
    /**
     * «Удалить мои данные» — как в Mini App: служба стирает человека, закрывает его вход на всех устройствах и
     * стирает cookie; здесь — то же «не вошёл», что после «Выйти». Полка устройства цела (решение 16). Служба
     * ответила «не вошёл» (`401 TG_WEB_SESSION`, 404 без кода: сессия кончилась, её вытеснило одиннадцатое устройство,
     * закрыли в другой вкладке) — ничего не стёрто: здесь тоже «не вошёл», а ответ `signedOut` — облик скажет, что
     * для удаления надо войти снова.
     */
    async erase(): Promise<'erased' | 'signedOut'> {
      let outcome: 'erased' | 'signedOut' = 'erased';
      try {
        await accountApi.erase();
      } catch (error) {
        if (!signedOutAnswer(error)) throw error;
        outcome = 'signedOut';
      }
      signOutLocally(client);
      return outcome;
    },
  };
}

/**
 * «Невидимка» вошедшего — как в Mini App (`telegram/hub/Profile.tsx`): переключатель показывает выбор человека, пока
 * служба не ответила, правки уходят по очереди (следующая — после ответа на прежнюю, в очереди только последний
 * выбор), ответ службы ложится в кэш профиля. Отказ возвращает переключатель и отдаётся `error`.
 */
export function useInvisible(me: AccountMe | null, onError?: (problem: unknown) => void) {
  const client = useQueryClient();
  const [wanted, setWanted] = useState<boolean | null>(null);
  const [error, setError] = useState<unknown>(null);
  const asked = useRef(0);
  const latest = useRef(false);
  const patching = useRef(false);
  const send = (mine: number, next: boolean) => {
    patching.current = true;
    accountApi
      .editMe({ invisible: next })
      .then(
        (answer) => client.setQueryData(ME_KEY, answer),
        (problem: unknown) => {
          if (sessionGone(problem)) signOutLocally(client);
          else if (mine === asked.current) {
            setError(problem);
            onError?.(problem);
          }
        },
      )
      .finally(() => {
        patching.current = false;
        if (mine === asked.current) setWanted(null);
        else send(asked.current, latest.current);
      });
  };
  return {
    invisible: wanted ?? me?.invisible ?? false,
    error,
    toggle(next: boolean) {
      const mine = ++asked.current;
      latest.current = next;
      setWanted(next);
      setError(null);
      if (!patching.current) send(mine, next);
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
 * Правки полки аккаунта с главной (задача 11): закрепить, своё название (`alias: ''` снимает), «Убрать из аккаунта».
 * Сначала — на экране (кэш `web/home`), затем служба; её ответ ложится строкой. Отказ — главная перечитывается, ошибка
 * уходит вызывающему (скажет словами). Сессии нет — тихо «не вошёл», без ошибки; 404 без кода у правки — «такой строки
 * нет» (решение контролёра 13): строка уходит, тоже без ошибки.
 */
export function useAccountShelf() {
  const client = useQueryClient();
  const rewrite = (roomId: string, next: (room: AccountRoom) => AccountRoom | null) =>
    client.setQueryData<AccountHome | null>(HOME_KEY, (known) =>
      known
        ? {
            ...known,
            shelf: known.shelf.flatMap((room) => {
              if (room.roomId !== roomId) return [room];
              const changed = next(room);
              return changed ? [changed] : [];
            }),
          }
        : known,
    );
  const attempt = async (roomId: string, optimistic: () => void, request: () => Promise<void>) => {
    // Опрос, ушедший до правки, принёс бы строку без неё — его ответ не ждём.
    await client.cancelQueries({ queryKey: HOME_KEY });
    optimistic();
    try {
      await request();
    } catch (error) {
      if (sessionGone(error)) return signOutLocally(client);
      if (serviceAbsent(error)) rewrite(roomId, () => null);
      void client.invalidateQueries({ queryKey: HOME_KEY });
      if (!serviceAbsent(error)) throw error;
    }
  };
  return {
    edit(roomId: string, patch: { pinned?: boolean; alias?: string }) {
      return attempt(
        roomId,
        () =>
          rewrite(roomId, (room) => ({
            ...room,
            ...(patch.pinned === undefined ? {} : { pinned: patch.pinned }),
            ...(patch.alias === undefined ? {} : { alias: patch.alias || null }),
          })),
        async () => {
          const answer = await accountApi.edit(roomId, patch);
          rewrite(roomId, () => answer);
        },
      );
    },
    remove(roomId: string) {
      return attempt(
        roomId,
        () => rewrite(roomId, () => null),
        () => accountApi.remove(roomId),
      );
    },
  };
}

/**
 * Звезда обеих полок (решение 23, Ruling 8 сверки). Вошедший сохраняет встречу в аккаунт, и предел полки устройства
 * его не запирает; снятие звезды убирает встречу с обеих полок. Не вошёл — избранное устройства, как прежде.
 * `deviceOnly` — встреча, привязанная к беседе (звезда — только у её создателя): всегда полка устройства — в аккаунт
 * такую встречу не положить (ядро ответит `TELEGRAM_ONLY`), а её строка аккаунта — это «Это я», её здесь не трогают.
 *
 * Пропуск встречи, открытой из аккаунта (`enteredByAccount`), — аккаунта, а не устройства: в избранное устройства он не
 * кладётся никогда (I1 итоговой проверки волны Б) — на чужом компьютере запись пережила бы «Выйти» и вела бы во встречу
 * без входа. Пока звезда такой встречи не может сохранить в аккаунт (служба ещё не сказала, кто вошёл, вход
 * приостановлен, вышли посреди встречи, встреча привязана к беседе), её нет (`hidden`).
 */
export function useSaved(roomId: string, deviceOnly = false) {
  const client = useQueryClient();
  const { status } = useAccountSession();
  const toAccount = status === 'in' && !deviceOnly;
  const accountPass = enteredByAccount(roomId);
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
    /** Звезды нет: она положила бы пропуск аккаунта в избранное устройства (I1 волны Б). */
    hidden: accountPass && !toAccount,
    /** Встреча на полке аккаунта: снять звезду — «Убрать из аккаунта» (вошедший этой вкладкой из неё выйдет, I1). */
    onAccount,
    limit,
    /** Полка устройства полна, а встреча идёт туда (не вошёл): звезда говорит почему, а не молчит. */
    full: !saved && !toAccount && (favorites.data?.length ?? 0) >= limit,
    /**
     * `owner` — нажавший звезду создатель встречи. Вошедшему создателю звезда пишет и избранное устройства (Ruling 19,
     * I2 итоговой волны А; решение 23 — создателю путь ведущего), если встреча открыта с устройства: оно переживает
     * «Удалить мои данные» (`forgetKeepsDeviceShelf`), и создатель возвращается ведущим. Открыта из аккаунта — нет:
     * пропуск аккаунта на устройство не кладётся (I1 волны Б). Полка устройства полна или ядро отказало — встреча
     * всё равно в аккаунте: звезда не врёт, цена — у создателя с полной полкой этого пути нет.
     */
    async toggle(admission: Pick<Admission, 'roomId' | 'credential'>, owner = false) {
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
          if (owner && !onDevice && !accountPass) await membership.save(admission).catch(() => undefined);
        } else if (!accountPass) await membership.save(admission);
      } catch (error) {
        // Сессии нет — «не вошёл», а отказ словами службы («Войдите ещё раз») покажет звезда.
        if (toAccount && sessionGone(error)) signOutLocally(client);
        throw error;
      }
    },
  };
}
