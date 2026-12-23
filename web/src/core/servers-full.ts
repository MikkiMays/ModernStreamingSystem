import { ApiError } from '../api/client';

/*
  «Все серверы сейчас заняты» (Р-167): ядро отказывает по измеренной нагрузке узлов — `503 SERVERS_FULL` с
  `Retry-After`. Это не ошибка человека и не поломка: ждать нечего, кроме места, поэтому клиент пробует сам.
*/

/** Ожидание места: новый объект на каждый отказ — по нему отсчёт начинается заново. */
export interface FullWait {
  /** Через сколько секунд ядро просит прийти (`Retry-After`). */
  readonly seconds: number;
}

/** Срок, если ответ его потерял: столько же, сколько называет ядро (`MediaNodes.RETRY_AFTER_SECONDS`). */
const DEFAULT_SECONDS = 30;
/** Дольше этого без новой попытки не ждём, что бы ни назвал ответ. */
const LONGEST_SECONDS = 300;
/** Разброс: до половины срока сверху. Раньше названного — никогда, но и не все отказанные разом. */
const SPREAD = 0.5;

/** Отказ — «серверы заняты»? Тогда сколько ждать; любой другой отказ — `null`. */
export function serversFull(error: unknown): FullWait | null {
  if (!(error instanceof ApiError) || error.code !== 'SERVERS_FULL') return null;
  const seconds = error.retryAfter;
  return { seconds: seconds && seconds > 0 ? Math.min(seconds, LONGEST_SECONDS) : DEFAULT_SECONDS };
}

/** Пауза до своей попытки, мс. */
export const retryDelayMs = (wait: FullWait, random: () => number = Math.random): number =>
  Math.round(wait.seconds * 1000 * (1 + SPREAD * random()));
