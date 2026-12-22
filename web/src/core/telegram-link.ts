import { ApiError, request } from '../api/client';
import { t } from '../i18n';
import type { TelegramPlace } from '../telegram/api';
import { within } from './cinema/reach';

/**
 * Привязка встречи Cord к беседе Telegram — клиент панели «Подключить Telegram» (шаг 4б, задача 6; ручки —
 * `services/telegram/internal/api/bind.go`, `unbind.go`).
 *
 * Говорит со службой Telegram пропуском комнаты создателя (`Authorization: Bearer`): служба сама спрашивает ядро,
 * создатель ли это (`telegram.link`), и отвечает его отказом как есть. Ожидание — 15 с, а не обычные 8: служба ходит
 * и в ядро, и в учёт. Тела у запросов нет — всё в пути и в пропуске.
 *
 * Отказы — `ApiError` с кодом службы (`TG_*`) или ядра (`NOT_OWNER`, `HOST_UNAVAILABLE`, `ROOM_NOT_FOUND`); у `429` —
 * ещё и `retryAfter`. 404 вовсе без кода — службы нет (не поднята или старше веба): {@link TelegramLinkApi.catalog}
 * отвечает `null`, остальное — отказ `TG_OFF` («Cord в Telegram сейчас недоступен»). 404 с кодом — не «службы нет»:
 * ядро не знает встречи, код не подошёл.
 *
 * Тот же клиент берёт Mini App (задача 7: лист «Встреча беседы» создателю, который не админ беседы, — П-Ruling 5).
 */
export interface TelegramCatalog {
  /** Имя бота, когда он назвался; `null` — ещё нет. */
  username: string | null;
  /** Привязку можно начать: бот назвался, учёт на месте и привязка кодом не выключена. */
  ready: boolean;
  /**
   * Вход через Telegram на сайте открыт всем (шаг 6: `TELEGRAM_WEB_LOGIN=on` и пара клиента OIDC на месте). Служба
   * старше шага 6 поля не шлёт — входа нет. Тем же запросом его читает аккаунт сайта (`core/telegram-account.ts`).
   */
  login?: boolean;
  /**
   * Вход через Telegram в приложениях Windows и Android по коду открыт всем (шаг 6.1, ступень `on`). Служба старше
   * шага 6.1 поля не шлёт — в приложениях входа нет.
   */
  device?: boolean;
}

/** Код привязки: короткий для экрана, ссылки с длинным, срок и как часто спрашивать, привязали ли. */
export interface TelegramLinkCode {
  /** `XXXX-XXXX` — его вводят в Mini App руками. */
  code: string;
  /** Mini App во весь экран с длинным кодом — она же в QR. */
  link: string;
  /** Добавить бота в беседу сразу с кодом (`startgroup`) — когда Cord в беседе ещё нет. */
  startgroup: string;
  /** RFC 3339 по часам службы. */
  expiresAt: string;
  /** Секунды между опросами {@link TelegramLinkApi.status}. */
  interval: number;
}

/** Как встречу привязали: создана местом, по коду, сканером Mini App, камерой телефона или добавлением бота. */
export type TelegramBindMethod = 'created' | 'code' | 'qr' | 'camera' | 'startgroup';

/**
 * «Это я» — входит ли привязавший из Telegram организатором: `off` — нет, `on` — да, `unavailable` — нельзя (встреча
 * создана местом или личностью, привязавший стёр данные).
 */
export type TelegramHost = 'off' | 'on' | 'unavailable';

export interface TelegramBinder {
  name: string;
  username: string | null;
}

/** Ответ опроса панели: место привязки, кто и когда привязал, «Это я» и живой код. */
export interface TelegramLinkStatus {
  /** Место привязки; `null` — встреча не привязана или место ушло (привязка ещё видна в `bound`). */
  place: TelegramPlace | null;
  /** `by` — `null`, если привязавший удалил свои данные. */
  bound: { by: TelegramBinder | null; at: string; method: TelegramBindMethod } | null;
  host: TelegramHost;
  /** Живой код встречи (кто бы его ни выдал); `null` — нет. */
  code: { expiresAt: string } | null;
}

/** Вид приглашения в беседу: разговор или то, чем заняты во встрече (`cards.Kinds` службы). */
export type InviteKind = 'talk' | 'cinema' | 'music' | 'chess' | 'durak' | 'poker' | 'gartic' | 'board';

/** Служба ходит в ядро и в учёт: ответ дольше обычных 8 с. */
const WAIT_MS = 15_000;

/** Службы нет: 404 вовсе без кода в теле — ни `TG_*`, ни кода ядра (их служба передаёт как есть). */
export function serviceAbsent(error: unknown): boolean {
  return error instanceof ApiError && error.status === 404 && typeof error.problem.code !== 'string';
}

/** Сколько секунд ждать по отказу `429` (`Retry-After`); иначе `null`. */
export function retryAfter(error: unknown): number | null {
  return error instanceof ApiError && error.status === 429 && error.retryAfter !== undefined
    ? error.retryAfter
    : null;
}

/** «Службы нет» — словами отказа `TG_OFF`: человеку всё равно, выключена служба или её нет. */
function unavailable(): ApiError {
  return new ApiError(
    503,
    'TG_OFF',
    t(($) => $.errors.TG_OFF),
    { code: 'TG_OFF' },
  );
}

/**
 * Есть ли Cord в Telegram и как зовут бота — без пропуска и без сессии (служба кэширует ответ на минуту); `null` —
 * службы нет. Спрашивают панель Cord и хаб Mini App («Добавить Cord в беседу», шаг 4б, П-Ruling 28).
 */
export async function telegramCatalog(): Promise<TelegramCatalog | null> {
  try {
    return await request<TelegramCatalog>('/telegram/catalog', { signal: AbortSignal.timeout(WAIT_MS) });
  } catch (error) {
    if (serviceAbsent(error)) return null;
    throw error;
  }
}

export class TelegramLinkApi {
  private readonly room: string;

  constructor(
    roomId: string,
    private readonly credential: string,
  ) {
    this.room = `/telegram/rooms/${encodeURIComponent(roomId)}`;
  }

  /** Есть ли Cord в Telegram (без пропуска комнаты): {@link telegramCatalog}. */
  catalog(): Promise<TelegramCatalog | null> {
    return telegramCatalog();
  }

  /** Состояние привязки; `signal` — оборвать опрос, когда панель закрыли. */
  status(signal?: AbortSignal): Promise<TelegramLinkStatus> {
    return this.call<TelegramLinkStatus>('GET', '', signal);
  }

  /** Новый код (живой прежний служба отменяет). У встречи уже есть место — `409 TG_ALREADY_BOUND`. */
  issue(): Promise<TelegramLinkCode> {
    return this.call<TelegramLinkCode>('POST', '/codes');
  }

  /** Живой код встречи больше не нужен (панель закрыли, не дождавшись). */
  cancel(): Promise<void> {
    return this.call<void>('DELETE', '/code');
  }

  /** Отвязать встречу от места `placeId`; место привязано не к ней — `404 TG_NO_MEETING`. */
  unbind(placeId: string): Promise<void> {
    return this.call<void>('DELETE', `/places/${encodeURIComponent(placeId)}`);
  }

  /** «Это я»: привязавший входит из Telegram организатором. Нельзя — `409 HOST_UNAVAILABLE`. */
  host(): Promise<void> {
    return this.call<void>('POST', '/host');
  }

  /** «Больше не входить организатором из Telegram». */
  unhost(): Promise<void> {
    return this.call<void>('DELETE', '/host');
  }

  /** «Пригласить друзей»: Cord публикует карточку в беседе встречи. Зовёт любой, кто сидит во встрече. */
  invite(kind: InviteKind): Promise<void> {
    return this.call<void>('POST', '/invite', undefined, { kind });
  }

  private async call<T>(method: string, path: string, signal?: AbortSignal, body?: unknown): Promise<T> {
    try {
      return await request<T>(
        `${this.room}${path}`,
        {
          method,
          signal: within(WAIT_MS, signal),
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        },
        this.credential,
      );
    } catch (error) {
      if (serviceAbsent(error)) throw unavailable();
      throw error;
    }
  }
}
