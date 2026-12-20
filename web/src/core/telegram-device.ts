import { clientKind } from './client-kind';
import { webCall } from './telegram-account';

/**
 * Вход через Telegram в приложениях Cord для Windows и Android по коду устройства (шаг 6.1) — клиент службы Telegram
 * (`services/telegram/internal/api/device.go`, `contracts/telegram.md` §10.11).
 *
 * В приложении вход сайта не работает: страница ушла бы к Telegram, а оболочка отдаёт чужой узел системному браузеру,
 * и cookie остались бы там. Поэтому приложение заводит код (`start`), показывает его QR-кодом и словами и опрашивает
 * службу (`poll`), пока человек подтверждает вход в Mini App или на странице `/device` сайта (`look`, `confirm`).
 * Одобрено — ответ опроса ставит cookie сессии сайта (`__Host-cord-tg`): у страницы приложения тот же источник
 * `https://cord.online`, и дальше приложение — вошедший сайт шага 6. Секрет опроса живёт только в памяти окна входа.
 */

/** Ответ выдачи кода: секрет опроса, короткий код для экрана, ссылки подтверждения, срок и интервал (секунды). */
export interface DeviceStart {
  device: string;
  /** Короткий код `XXXX-XXXX` — ввести руками на странице `/device`. */
  code: string;
  /** Страница подтверждения на сайте со ссылочным кодом: `https://cord.online/device?code=d…`. */
  link: string;
  /** Mini App с тем же кодом (`https://t.me/<бот>?startapp=d…`); `null` — бот ещё не назвался. */
  telegram: string | null;
  expiresIn: number;
  interval: number;
}

/** Итог опроса (RFC 8628): ждём, реже, отказали, кода нет, вошли (cookie — в этом ответе). */
export type DevicePollStatus = 'pending' | 'slow_down' | 'denied' | 'expired' | 'ok';
export interface DevicePoll {
  status: DevicePollStatus;
  interval?: number;
}

/** Какое приложение просит войти. */
export type DeviceClient = 'desktop' | 'android';

/** Что видит человек перед «Подтвердить»: приложение, система словом, когда выдан код (RFC 3339), сколько осталось. */
export interface DeviceInfo {
  client: DeviceClient;
  platform: string;
  createdAt: string;
  expiresIn: number;
  /**
   * Пришли по ссылке (QR, «Войти через браузер», Mini App): три коротких кода — настоящий и два ложных. Человек
   * выбирает тот, что на экране его приложения (RFC 8628 §3.3.1): чужая ссылка без экрана с кодом не подтвердится.
   * Набравшему код руками выбора нет.
   */
  choices?: string[];
}

/** Опрос и спрос службы — с её походом в учёт; ждём не дольше обычного аккаунта. */
const POLL_WAIT_MS = 15_000;

export const deviceApi = {
  start: () => webCall<DeviceStart>('POST', '/device', {}),
  poll: (device: string, signal?: AbortSignal) =>
    webCall<DevicePoll>('POST', '/device/poll', { device }, POLL_WAIT_MS, signal),
  /** Окно входа закрыли — код больше не нужен: подтвердить его уже нельзя. */
  cancel: (device: string) => webCall<void>('POST', '/device/cancel', { device }),
  /** Страница `/device`: что за приложение просит войти. */
  look: (code: string) => webCall<DeviceInfo>('POST', '/device/look', { code }),
  /** Страница `/device`: «Подтвердить» (по ссылке — с выбранным кодом `pick`) или «Отклонить». */
  confirm: (code: string, approve: boolean, pick?: string) =>
    webCall<void>('POST', '/device/confirm', { code, approve, ...(pick ? { pick } : {}) }),
};

/** Здесь вход — по коду: приложение Windows или Android, а не сайт и не Mini App. */
export function deviceLoginHere(): boolean {
  const kind = clientKind();
  return kind === 'desktop' || kind === 'android';
}

/** Код страницы `/device` на время её входа через Telegram — во вкладке: возврат от Telegram приходит без кода. */
const CODE_KEY = 'cord:tg-device:v1';
/** Длиннее код не бывает (ссылочный — 23 знака, короткий с пробелами — с десяток). */
const CODE_MAX = 64;

export function heldDeviceCode(): string | null {
  try {
    return sessionStorage.getItem(CODE_KEY);
  } catch {
    return null;
  }
}

export function holdDeviceCode(code: string | null) {
  try {
    if (code === null) sessionStorage.removeItem(CODE_KEY);
    else sessionStorage.setItem(CODE_KEY, code);
  } catch {
    /* Хранилище закрыто — после входа код придётся ввести снова. */
  }
}

/** Ссылочный код (`services/telegram/internal/devicecode`): `d` и 22 знака base64url — только он приходит в адресе. */
const LINK_CODE = /^d[A-Za-z0-9_-]{22}$/;

/**
 * Код страницы `/device`: из адреса (`?code=`, его ставит ссылка приложения и QR) — он удерживается во вкладке и уходит
 * из адреса (в истории браузера кода не остаётся); без него — удержанный прежде (возврат от Telegram).
 *
 * Из адреса берётся только ссылочный код (повторное ревью, H1): короткий код приложение в ссылку не кладёт никогда, и
 * в адресе его мог поставить только чужой — тот, кто хочет, чтобы человек подтвердил его приложение. Такой код
 * выбрасывается — в поле не подставляется, удержанного не трогает; короткий код набирают только руками с экрана
 * своего приложения.
 */
export function deviceCodeFromAddress(): string | null {
  const url = new URL(location.href);
  const code = url.searchParams.get('code');
  if (code !== null) {
    url.searchParams.delete('code');
    const query = url.searchParams.toString();
    history.replaceState(history.state, '', `${url.pathname}${query ? `?${query}` : ''}${url.hash}`);
    const link = code.trim();
    if (link.length <= CODE_MAX && LINK_CODE.test(link)) {
      holdDeviceCode(link);
      return link;
    }
  }
  return heldDeviceCode();
}

/** Приложение вошло по коду: главная здоровается и спрашивает о переносе полки, как после входа на сайте. */
const SIGNED_EVENT = 'cord:tg-device-signed';

export function announceDeviceSignIn() {
  window.dispatchEvent(new Event(SIGNED_EVENT));
}

export function onDeviceSignIn(listener: () => void): () => void {
  window.addEventListener(SIGNED_EVENT, listener);
  return () => window.removeEventListener(SIGNED_EVENT, listener);
}
