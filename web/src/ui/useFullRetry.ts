import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { retryDelayMs, type FullWait } from '../core/servers-full';

/**
 * Пока ядро отвечает «все серверы заняты», пробует войти само (Р-167): через `Retry-After` с разбросом. Возвращает,
 * сколько секунд осталось до попытки.
 *
 * Одна попытка на один отказ: следующий отсчёт начинает новый отказ (новый `wait`). Ушёл человек — попыток нет:
 * экран закрыт — отсчёт снят, вкладка скрыта — срок подождёт возвращения (войти во встречу, на которую никто не
 * смотрит, хуже, чем войти на секунду позже). `busy` — попытка идёт, отсчёт стоит.
 */
export function useFullRetry(wait: FullWait | null, busy: boolean, retry: () => void): number {
  const [left, setLeft] = useState(() => wait?.seconds ?? 0);
  const latest = useRef(retry);
  useLayoutEffect(() => {
    latest.current = retry;
  });
  useEffect(() => {
    if (!wait || busy) return;
    const due = Date.now() + retryDelayMs(wait);
    const tick = () => {
      const rest = due - Date.now();
      setLeft(Math.max(0, Math.ceil(rest / 1000)));
      if (rest > 0 || document.hidden) return;
      stop();
      latest.current();
    };
    const timer = setInterval(tick, 1000);
    const stop = () => {
      clearInterval(timer);
      document.removeEventListener('visibilitychange', tick);
    };
    document.addEventListener('visibilitychange', tick);
    tick();
    return stop;
  }, [wait, busy]);
  return left;
}
