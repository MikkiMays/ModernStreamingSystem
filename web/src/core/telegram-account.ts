import { ApiError, request } from '../api/client';
import type { Admission } from '../api/types';
import { i18next, SOURCE_LANGUAGE, t, type Translate } from '../i18n';
import type { HubFriend, HubLive, HubPlace, TelegramMe } from '../telegram/api';
import { accountEntryIds, clearAccountEntries } from './account-entries';
import { clientHeaders } from './client-kind';
import { FriendlyError } from './failure';
import { profileSecret } from './identity';
import { removeRecent } from './recent';
import { serviceAbsent, telegramCatalog, type TelegramCatalog } from './telegram-link';

export { accountEntryOf, enteredByAccount, markAccountEntry, unmarkAccountEntry } from './account-entries';

/**
 * Аккаунт Telegram на сайте (шаг 6, задача 7) — клиент службы Telegram (`services/telegram/internal/api/web.go`,
 * `account.go`; маршруты `/api/v1/telegram/web/*`).
 *
 * Кто вошёл — знает только служба: сессия — cookie `__Host-cord-tg` (`HttpOnly`, путь `/`), её ставит возврат от
 * Telegram, и веб её не видит, не читает и не хранит. Каждый запрос — `credentials: 'same-origin'`, `X-Cord-Web: 1`
 * (решение 9: изменяющие запросы служба принимает только со страницы Cord) и слово клиента (`X-Cord-Client`, решение
 * 18). Отказы — `ApiError` с кодом службы (`TG_WEB_SESSION`, `TG_WEB_ORIGIN`, `TG_SHELF_FULL`, `TG_*`) или ядра как
 * есть (`LINKED_ELSEWHERE`, `ALREADY_IN_MEETING` — с `roomId` и `title`).
 *
 * На устройстве — только отметки: «здесь входили» (`cord:tg-signed:v1`; без неё главная службу о входе не спрашивает,
 * решение 19), «вход начат здесь» (`cord:tg-pending:v1`, 10 минут; без неё `?tg=ok` в адресе отметку не ставит —
 * Ruling 5 сверки), показ входа проверяющим (`cord:tg-login-preview`, решение 22) и входы во встречи из аккаунта
 * этой вкладки (`core/account-entries.ts`). Встречи и полка аккаунта в `localStorage` не кэшируются.
 *
 * Отметки самого устройства, а не аккаунта (В-4 сверки), — «Выйти» их не трогает: показ входа, ответ на вопрос о
 * переносе полки (`cord:tg-import:v1`) и подсказка под «Недавними» (`cord:tg-hint:v1`, закрыта или здесь входили).
 */

/** Профиль вошедшего — тот же, что у Mini App (`GET web/me` — прежний `app/me`). */
export type AccountMe = TelegramMe;

/** Правка профиля с сайта: только «Невидимка» (своя картинка с сайта — вне шага 6). */
export interface AccountMePatch {
  invisible?: boolean;
}

/** Что с встречей полки сейчас — по ядру; `null` — ядро не ответило (название и код — последние известные). */
export type AccountRoomState = 'live' | 'open' | 'closed' | null;

/** Строка `shelf` ответа `web/home` — встреча полки аккаунта. */
export interface AccountRoom {
  roomId: string;
  title: string;
  code: string;
  state: AccountRoomState;
  /** Люди на связи, все. */
  people: number;
  /** Участник, связанный с аккаунтом, — создатель встречи. */
  owner: boolean;
  /** Встреча закрыта местом (привязана к беседе): вход в неё служба ведёт дверью беседы (членство). */
  bound: boolean;
  pinned: boolean;
  /** Своё название у этого человека; `null` — нет. */
  alias: string | null;
  /** RFC 3339. */
  savedAt: string;
  /** Последний вход с полки (RFC 3339); у только что сохранённой — время сохранения. */
  enteredAt: string;
}

/**
 * Место в ответе `web/home` — как в хабе Mini App; `roomId` — его встреча, если служба её называет (по нему общая
 * полка не повторяет встречу, которую главная уже показывает беседой, — `core/account-shelf.ts`).
 */
export type AccountPlace = HubPlace & { roomId?: string | null };

/** Ответ `GET web/home`: профиль, «Сейчас идут», беседы и друзья — как у хаба Mini App, — и полка аккаунта. */
export interface AccountHome {
  me: { name: string; avatar: string | null };
  live: HubLive[];
  places: AccountPlace[];
  friends: HubFriend[];
  shelf: AccountRoom[];
}

/** Куда войти из аккаунта: встреча полки (`room`) или встреча беседы (`place`, имя — из Telegram). */
export type EnterTarget = { room: string } | { place: string };

/** Итог входа в адресе главной (`?tg=`), решение 10. */
export type LoginResult = 'ok' | 'cancelled' | 'expired' | 'failed' | 'closed';

const BASE = '/telegram/web';
/** Изменяющие запросы служба принимает только с ним и только со своего источника (решение 9). */
const WEB_HEADER = 'X-Cord-Web';
/** Служба ходит в ядро и в учёт: ответ дольше обычных 8 с — как у панели «Подключить Telegram». */
const WAIT_MS = 15_000;
/** Вход: служба доводит работу с ядром (и членство у Telegram) до конца не дольше 30 с — ждём чуть дольше. */
const ENTRY_WAIT_MS = 35_000;
/** «Удалить мои данные»: до 40 с у службы — как в Mini App. */
const ERASE_WAIT_MS = 50_000;
/** Куда уходит вход — адрес Telegram, закреплённый документацией (Global Constraints плана). */
const TELEGRAM_LOGIN = { origin: 'https://oauth.telegram.org', path: '/auth' };

const SIGNED_KEY = 'cord:tg-signed:v1';
const PREVIEW_KEY = 'cord:tg-login-preview';
const PENDING_KEY = 'cord:tg-pending:v1';
/** Ответ на вопрос о переносе полки устройства — отметка устройства: «Выйти» её не стирает (В-4 сверки). */
const IMPORT_KEY = 'cord:tg-import:v1';
/** Подсказка «Войти через Telegram» под «Недавними» закрыта или здесь уже входили — отметка устройства. */
const HINT_KEY = 'cord:tg-hint:v1';
/** Сколько живёт отметка «вход начат здесь» — столько же, сколько попытка входа у службы (cookie якоря). */
const PENDING_MS = 10 * 60_000;
/** Смена отметки «здесь входили» в этой вкладке (соседние узнают о ней событием `storage`). */
export const SIGNED_EVENT = 'cord:tg-signed';

const RESULTS: readonly LoginResult[] = ['ok', 'cancelled', 'expired', 'failed', 'closed'];

/** Отказ ядра служба передаёт без его фразы (`core.bare`): тогда — словами каталога по коду, на языке человека. */
function catalogText(code: string): string | null {
  const key = `errors.${code}`;
  const text: unknown =
    i18next.getResource(i18next.language, 'translation', key) ??
    i18next.getResource(SOURCE_LANGUAGE, 'translation', key);
  return typeof text === 'string' && text ? text : null;
}

function worded(error: unknown): unknown {
  if (!(error instanceof ApiError)) return error;
  const detail = error.problem.detail;
  if (typeof detail === 'string' && detail.trim()) return error;
  const text = catalogText(error.code);
  return text ? new ApiError(error.status, error.code, text, error.problem, error.retryAfter) : error;
}

/** Сигнал, что срабатывает по первому из двух: `AbortSignal.any` есть не во всех WebView Android. */
function either(a: AbortSignal, b: AbortSignal): AbortSignal {
  if (typeof AbortSignal.any === 'function') return AbortSignal.any([a, b]);
  const both = new AbortController();
  for (const one of [a, b]) {
    if (one.aborted) both.abort(one.reason);
    else one.addEventListener('abort', () => both.abort(one.reason), { once: true });
  }
  return both.signal;
}

/**
 * Запрос к ручкам сайта службы (`/telegram/web…`): cookie того же источника, `X-Cord-Web: 1` и слово клиента; срок —
 * `wait`, а `signal` вызывающего (окно входа по коду закрыли) обрывает запрос раньше. Отказ без фразы — словами каталога.
 */
export async function webCall<T>(
  method: string,
  path: string,
  body?: object,
  wait = WAIT_MS,
  signal?: AbortSignal,
): Promise<T> {
  const timeout = AbortSignal.timeout(wait);
  try {
    return await request<T>(`${BASE}${path}`, {
      method,
      credentials: 'same-origin',
      ...(body ? { body: JSON.stringify(body) } : {}),
      headers: { ...clientHeaders(), [WEB_HEADER]: '1' },
      signal: signal ? either(timeout, signal) : timeout,
    });
  } catch (error) {
    throw worded(error);
  }
}
const call = webCall;

/** Уход страницы к Telegram; свой — только в тестах (jsdom не уходит со страницы). */
let navigate = (url: string) => location.assign(url);
export function setLoginNavigation(go: (url: string) => void) {
  navigate = go;
}

function isTelegramLogin(url: string): boolean {
  try {
    const parsed = new URL(url);
    return parsed.origin === TELEGRAM_LOGIN.origin && parsed.pathname === TELEGRAM_LOGIN.path;
  } catch {
    return false;
  }
}

const roomPath = (roomId: string) => `/shelf/${encodeURIComponent(roomId)}`;

export const accountApi = {
  /** Есть ли Cord в Telegram и открыт ли вход на сайте — тот же запрос, что у панели «Подключить Telegram». */
  catalog: (): Promise<TelegramCatalog | null> => telegramCatalog(),
  /**
   * Начать вход: служба заводит попытку (cookie якоря) и отвечает адресом Telegram, страница уходит туда сама
   * (решение 6). Перед уходом — отметка «вход начат здесь»: только с ней возврат `?tg=ok` ставит «здесь входили».
   * Обещание не исполняется — страница уходит; отказ («вход выключен», предел) — виден, не уходя.
   */
  async login(returnTo: 'home' | 'settings' | 'device'): Promise<never> {
    const { url } = await call<{ url: string }>('POST', '/login', { return: returnTo });
    if (!isTelegramLogin(url)) throw new FriendlyError(t(($) => $.account.result.failed));
    markPending();
    navigate(url);
    return new Promise<never>(() => {});
  },
  /** Выйти на этом устройстве: служба стирает сессию и cookie (и без сессии отвечает 204). */
  logout: () => call<void>('POST', '/logout'),
  /** «Выйти везде» (шаг 6.1): закрыть все сессии человека — сайт в любых браузерах и приложения. */
  logoutAll: () => call<void>('POST', '/logout-all'),
  me: () => call<AccountMe>('GET', '/me'),
  editMe: (patch: AccountMePatch) => call<AccountMe>('PATCH', '/me', patch),
  /** «Удалить мои данные» — как в Mini App; служба заодно стирает cookie. */
  erase: () => call<void>('DELETE', '/me', undefined, ERASE_WAIT_MS),
  home: () => call<AccountHome>('GET', '/home'),
  /** Звезда вошедшего: пропуск встречи едет службе, она связывает аккаунт с участником в ядре (решение 13). */
  save: (admission: Pick<Admission, 'roomId' | 'credential'>) =>
    call<AccountRoom>('PUT', roomPath(admission.roomId), { credential: admission.credential }),
  /** Закрепить и своё название (`alias: ''` снимает). */
  edit: (roomId: string, patch: { pinned?: boolean; alias?: string }) =>
    call<AccountRoom>('PATCH', roomPath(roomId), patch),
  remove: (roomId: string) => call<void>('DELETE', roomPath(roomId)),
  /** Перенести полку устройства в аккаунт: секрет профиля едет службе в теле и у неё не хранится (решение 13). */
  importDevice: () =>
    call<{ added: number; rooms: AccountRoom[] }>('POST', '/shelf/import', { profile: profileSecret() }),
  /**
   * Войти во встречу из аккаунта; ответ — допуск ядра. `name` — с экрана входа (у встречи беседы имя из Telegram, и
   * пустое не шлётся), `commandId` — повтор того же входа, `leave` — встреча, из которой ядро выведет.
   */
  enter: (target: EnterTarget, name: string, commandId: string, leave?: string) =>
    call<Admission>(
      'POST',
      '/enter',
      { ...target, ...(name ? { name } : {}), commandId, ...(leave ? { leave } : {}) },
      ENTRY_WAIT_MS,
    ),
};

/**
 * Сессии больше нет (`401 TG_WEB_SESSION`) — тихо «не вошёл». 404 без кода «не вошёл» значит только в ответ на «кто
 * вошёл» и главную ({@link signedOutAnswer}): у правки строки полки это «такой строки нет» (решение контролёра 13).
 */
export function sessionGone(error: unknown): boolean {
  return error instanceof ApiError && error.status === 401 && error.code === 'TG_WEB_SESSION';
}

/** Ответ `web/me` или `web/home` значит «не вошёл»: сессии нет или нет службы шага 6 (404 вовсе без кода). */
export function signedOutAnswer(error: unknown): boolean {
  return sessionGone(error) || serviceAbsent(error);
}

function stored(storage: Storage, key: string): string | null {
  try {
    return storage.getItem(key);
  } catch {
    return null;
  }
}
function store(storage: Storage, key: string, value: string | null) {
  try {
    if (value === null) storage.removeItem(key);
    else storage.setItem(key, value);
  } catch {
    /* Хранилище закрыто — отметки просто нет. */
  }
}

/** На этом устройстве входили через Telegram — главная спрашивает службу, кто вошёл. */
export function signedHint(): boolean {
  return stored(localStorage, SIGNED_KEY) === '1';
}
export function setSignedHint(on: boolean) {
  if (signedHint() === on) return;
  store(localStorage, SIGNED_KEY, on ? '1' : null);
  window.dispatchEvent(new Event(SIGNED_EVENT));
}

/** Устройство открыло `?tg-preview=1`: вход показан, пока служба пускает только проверяющих (решение 22). */
export function previewOn(): boolean {
  return stored(localStorage, PREVIEW_KEY) === '1';
}

/**
 * Показ входа проверяющему в приложении Windows (шаг 6.1): адреса с `?tg-preview=1` у оболочки нет, поэтому показ
 * включает ссылка `cord://settings/tgpreview` (оболочка передаёт её странице как раздел настроек).
 */
export function enablePreview() {
  store(localStorage, PREVIEW_KEY, '1');
}

function markPending() {
  store(localStorage, PENDING_KEY, String(Date.now()));
}
/** Вход начат на этом устройстве не раньше 10 минут назад. */
function pendingFresh(): boolean {
  const at = Number(stored(localStorage, PENDING_KEY));
  return Number.isFinite(at) && at > 0 && Date.now() - at < PENDING_MS;
}

/**
 * Итог входа из адреса главной (`?tg=`, решение 10) и показ входа (`?tg-preview=1|0`) — один раз, при загрузке: оба
 * параметра (и раздел возврата `open`) уходят из адреса. `ok` ставит отметку «здесь входили», только если вход начат
 * на этом устройстве (Ruling 5): иначе это подсунутая ссылка — `null`, и служба о входе не спрашивается. Прочие итоги
 * — как есть: человеку нужна одна понятная фраза и при повторно открытом возврате.
 *
 * Отметку «вход начат» снимает только `ok`, прочие итоги оставляют её до срока: вход, начатый в двух вкладках, —
 * первая получает `expired` (якорь второй затёр её), вторая следом `ok`, и её сессия обязана стать видимой — иначе
 * cookie жила бы 30 суток без «Выйти» на экране, а следующий человек входил бы этим аккаунтом.
 */
export function takeLoginResult(): LoginResult | null {
  return takeLoginReturn().result;
}

/** Возврат от Telegram: итог и раздел, где вход начинали (`open=accounts` — «Настройки → Аккаунты»). */
export interface LoginReturn {
  result: LoginResult | null;
  /** Открыть раздел настроек — только после своего удачного входа (`ok`), начатого в настройках. */
  open: 'accounts' | null;
}

/** {@link takeLoginResult} вместе с разделом возврата (В-3 сверки): `open` служба ставит только после `ok` из настроек. */
export function takeLoginReturn(): LoginReturn {
  const url = new URL(location.href);
  const params = url.searchParams;
  const tg = params.get('tg');
  const preview = params.get('tg-preview');
  if (tg === null && preview === null) return { result: null, open: null };
  if (preview === '1') store(localStorage, PREVIEW_KEY, '1');
  else if (preview === '0') store(localStorage, PREVIEW_KEY, null);
  params.delete('tg-preview');
  let result: LoginResult | null = null;
  let open: LoginReturn['open'] = null;
  if (tg !== null) {
    const section = params.get('open');
    params.delete('tg');
    params.delete('open');
    const started = pendingFresh();
    const known = RESULTS.find((value) => value === tg) ?? null;
    if (known === 'ok') store(localStorage, PENDING_KEY, null);
    if (known === 'ok' && started) setSignedHint(true);
    result = known === 'ok' && !started ? null : known;
    if (result === 'ok' && section === 'accounts') open = 'accounts';
  }
  const query = params.toString();
  history.replaceState(history.state, '', `${url.pathname}${query ? `?${query}` : ''}${url.hash}`);
  return { result, open };
}

/** Чем кончился вопрос о переносе полки: добавили, оставили только здесь или переносить было нечего. */
export type ImportAnswer = 'added' | 'kept' | 'empty';

/** Вопрос о переносе полки устройства здесь уже был (один раз на устройство, после первого входа). */
export function importAsked(): boolean {
  return stored(localStorage, IMPORT_KEY) !== null;
}
export function rememberImport(answer: ImportAnswer) {
  store(localStorage, IMPORT_KEY, answer);
}

/** Подсказку «Войти через Telegram» под «Недавними» закрыли — или на устройстве уже входили. */
export function loginHintHidden(): boolean {
  return stored(localStorage, HINT_KEY) !== null;
}
export function hideLoginHint(why: 'closed' | 'signed') {
  if (!loginHintHidden()) store(localStorage, HINT_KEY, why);
}

/** Итог входа одной фразой для главной; `ok` и `null` — сказать нечего. */
export function loginResultText(translate: Translate, result: LoginResult | null): string {
  switch (result) {
    case 'cancelled':
      return translate(($) => $.account.result.cancelled);
    case 'expired':
      return translate(($) => $.account.result.expired);
    case 'failed':
      return translate(($) => $.account.result.failed);
    case 'closed':
      return translate(($) => $.account.result.closed);
    default:
      return '';
  }
}

/**
 * Забыть входы вкладки во встречи из аккаунта — цели входа и допуски этих встреч (`core/recent.ts`). Отметка «пропуск
 * аккаунта» остаётся до закрытия вкладки: идущая встреча после «Выйти» в «Недавние» не попадёт.
 */
export function forgetAccountEntries() {
  for (const roomId of accountEntryIds()) removeRecent(roomId);
  clearAccountEntries();
}

/**
 * Всё, что аккаунт оставил на устройстве, кроме отметок самого устройства (показ входа, ответ о переносе полки,
 * подсказка под «Недавними»): «здесь входили», «вход начат» и входы вкладки во встречи вместе с допусками. Кэш
 * запросов чистит вызывающий.
 */
export function forgetAccountLocally() {
  setSignedHint(false);
  store(localStorage, PENDING_KEY, null);
  forgetAccountEntries();
}

/**
 * Соседняя вкладка сняла отметку «здесь входили» («Выйти», сессия кончилась): здесь — тоже «не вошёл» (Ruling 7).
 * Ответ — отписка.
 */
export function onSignedOutElsewhere(listener: () => void): () => void {
  const changed = (event: StorageEvent) => {
    if ((event.key === SIGNED_KEY || event.key === null) && !signedHint()) listener();
  };
  window.addEventListener('storage', changed);
  return () => window.removeEventListener('storage', changed);
}

/** Подписка на отметку «здесь входили»: эта вкладка и соседние. */
export function subscribeSignedHint(changed: () => void): () => void {
  const onStorage = (event: StorageEvent) => {
    if (event.key === SIGNED_KEY || event.key === null) changed();
  };
  window.addEventListener(SIGNED_EVENT, changed);
  window.addEventListener('storage', onStorage);
  return () => {
    window.removeEventListener(SIGNED_EVENT, changed);
    window.removeEventListener('storage', onStorage);
  };
}
