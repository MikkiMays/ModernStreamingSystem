import type { Translate } from '../i18n';
import type { Preferences } from './preferences';

/**
 * Реестр внешних сервисов для раздела «Аккаунты» (T33).
 *
 * «Аккаунты» в Cord — подключённые внешние сервисы: строка на сервис с состоянием и кнопкой «Подключить» /
 * «Подключено» / «Сбросить». Раздел `ui/settings/AccountsSection` перебирает записи и не меняется, когда запись
 * добавляется. Учётной записи Cord по-прежнему нет: с шага 6 здесь же вход через Telegram (spec §7.12) — аккаунт
 * Telegram, а не свой: кто вошёл, знает служба Telegram, а не ядро.
 *
 * ЗАЧЕМ РЕЕСТР. Токен Яндекс Музыки был первым сохранённым входом Cord и жил безымянным полем в
 * «Профиле» — среди имени и аватарки, а не среди входов. Следующему сервису нужно то же место:
 * имя, ключ в Preferences, подсказка и виды входа. Видов два (R39): по QR-коду (`device` — код
 * устройства Яндекса без встречи, токен приходит этому устройству один раз) и вставленный вручную
 * токен (`token`, с подсказкой «Где взять токен»). Каким бы путём ни пришёл токен, он хранится в
 * одном и том же месте — и при включении музыки во встрече подставляется сам.
 *
 * Telegram — вход, а не токен (`login`): на сайте — «Войти через Telegram» (`ui/account/AccountPanel.tsx`), в
 * приложениях Windows и Android — «Скоро», пока там нет входа по коду с экрана (шаг 6.1); на сайте «Скоро» стоит и
 * тогда, когда служба вход не открыла (`catalog.login`, ступени `off`/`testers`).
 *
 * Слова записи — имя, подпись поля, подсказка — в каталоге (`accounts.<id>`, E14), здесь — устройство.
 */
export type AccountInputKind = 'device' | 'token';

/** Строковые поля Preferences — только такие годятся в хранилище сохранённого входа. */
type StringPreferenceKey = {
  [K in keyof Preferences]: Preferences[K] extends string ? K : never;
}[keyof Preferences];

export interface TokenAccount {
  readonly id: 'yandex-music';
  /** Ключ в Preferences, где живёт значение — тот же, что читает автоподключение службы. */
  readonly key: StringPreferenceKey;
  /** Виды входа в порядке вкладок: первый открыт сразу. */
  readonly inputs: readonly AccountInputKind[];
  readonly maxLength: number;
  /** Страница, где сервис выдаёт токен (шаги — в каталоге, `accounts.<id>.howto`). */
  readonly tokenPage?: string;
}

/** Вход через Telegram (шаг 6): облик и состояние — `ui/account/AccountPanel.tsx`, не здесь. */
export interface LoginAccount {
  readonly id: 'telegram';
  readonly login: true;
}

export type AccountSpec = TokenAccount | LoginAccount;

export const ACCOUNTS: readonly AccountSpec[] = [
  {
    id: 'yandex-music',
    key: 'yandexMusicToken',
    // QR — первым, «как в прошлом приложении»: телефон под рукой у всех, а токен руками — запасной путь.
    inputs: ['device', 'token'],
    maxLength: 1000,
    // Разрешение Яндекса для того же приложения Яндекс Музыки, что и вход по коду устройства:
    // токен из адресной строки после подтверждения подходит службе так же.
    tokenPage:
      'https://oauth.yandex.ru/authorize?response_type=token&client_id=23cabbbdc6cd418abb4b39c32c41195d',
  },
  // Вход через Telegram на сайте — шаг 6 (`docs/superpowers/specs/2026-12-08-telegram-online-design.md`, §7.12).
  { id: 'telegram', login: true },
];

/** Как сервис называется в строке. */
export function accountName(t: Translate, account: AccountSpec): string {
  return t(($) => $.accounts[account.id].name);
}

/** Подпись поля входа и заглушка. Где взять токен — раскрывашкой под полем (`accounts.<id>.howto`). */
export function tokenText(t: Translate, account: TokenAccount) {
  return {
    label: t(($) => $.accounts[account.id].label),
    placeholder: t(($) => $.accounts[account.id].placeholder),
  };
}

/** Подключён ли сервис на этом устройстве: для входа по токену — сохранён ли токен; вход — не токен. */
export function connected(account: AccountSpec, preferences: Preferences): boolean {
  return !('login' in account) && preferences[account.key].trim() !== '';
}
