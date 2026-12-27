import { isDesktop } from './desktop';
import { currentPlatform } from '../media/platform';

/**
 * Каким клиентом открыт Cord — словом для аналитики ядра (R210, Р-126): заголовок `X-Cord-Client`
 * во всех запросах к ядру (`contracts/headers.md`). Приложение для Windows, приложение для телефона
 * (оболочка Capacitor), Mini App Telegram или обычный браузер — в том числе браузер телефона.
 */
export type ClientKind = 'web' | 'desktop' | 'android' | 'telegram';

export const CLIENT_HEADER = 'X-Cord-Client';

export function clientKind(): ClientKind {
  if (isDesktop()) return 'desktop';
  const platform = currentPlatform();
  if (platform.app) return 'android';
  if (platform.telegram) return 'telegram';
  return 'web';
}

/**
 * Умения клиента — слова заголовка `X-Cord-Caps` (`contracts/headers.md`, Р-176): по ним ядро решает, впускать ли в
 * шифрованную встречу. Объявляет их связка шифрования, и только проверив запуском (Р-192); пока не объявлены, заголовка
 * нет вовсе.
 */
export const CAPS_HEADER = 'X-Cord-Caps';
let caps: string | null = null;
let settling: Promise<unknown> | null = null;

/** Умения клиента словами заголовка; `null` — заголовка нет. */
export function declareCaps(words: string | null): void {
  caps = words;
}

/**
 * Проверка умений идёт. Запросы её не ждут; ждёт только повтор после отказа `E2EE_CLIENT_REQUIRED` (`api/client.ts`).
 * `null` — проверки нет; новая проверка встаёт на место прежней. Сорвалась — значит, умения нет: ошибкой страницы это
 * не станет.
 */
export function settleCaps(pending: Promise<unknown> | null): void {
  pending?.catch(() => {});
  settling = pending;
}

export function capsSettling(): Promise<unknown> | null {
  return settling;
}

export function clientHeaders(): Record<string, string> {
  return { [CLIENT_HEADER]: clientKind(), ...(caps ? { [CAPS_HEADER]: caps } : {}) };
}
