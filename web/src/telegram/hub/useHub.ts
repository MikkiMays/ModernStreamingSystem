import { useEffect, useRef } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { ApiError } from '../../api/client';
import type { TelegramApi, TelegramHub } from '../api';

/**
 * Как часто открытый хаб спрашивает службу: «где сейчас мои люди» должно быть свежим, а служба держит 240 опросов хаба и
 * спросов профиля на человека за 10 мин (три устройства с открытым хабом — 120).
 */
export const HUB_POLL_MS = 15_000;
const HUB_KEY = ['telegram', 'hub'] as const;

/**
 * Хаб (`GET app/hub`, Ruling 12): первый запрос, опрос раз в 15 с, пока страница на экране, и при возврате на экран
 * (`refetchOnWindowFocus` — у клиента Mini App он выключен для всех, здесь включён). Вернулись в хаб с экрана места —
 * ответ спрашивается заново: данные хаба не бывают «ещё свежими».
 *
 * Неудачный опрос (сеть моргнула, ядро перезапускают, служба занята) оставляет прежний ответ на экране и экрана отказа
 * не показывает — следующий опрос через 15 с (Review Focus 4). В `onFailed` уходят только отказ первого запроса
 * (показать нечего) и конец сессии, которую уже не продлить (`TG_SESSION`: клиент сам пробовал новую сессию по
 * `initData`, и та не вышла). `retry` — начать хаб заново: прежний отказ забыт, и следующий хаб грузится с нуля.
 */
export function useHub(
  api: TelegramApi,
  onFailed: (error: unknown, retry: () => void) => void,
): TelegramHub | undefined {
  const client = useQueryClient();
  const { data, error, errorUpdatedAt, fetchStatus } = useQuery({
    queryKey: HUB_KEY,
    queryFn: () => api.hub(),
    refetchInterval: HUB_POLL_MS,
    refetchIntervalInBackground: false,
    refetchOnWindowFocus: true,
    staleTime: 0,
    // Повтор — следующий опрос; у первого запроса — «Повторить» на экране отказа.
    retry: false,
  });
  // Отказ говорится один раз и только свой: прежний, оставшийся в кэше от прошлого хаба, пока идёт новый запрос, — нет.
  const reported = useRef(0);
  useEffect(() => {
    if (!error || fetchStatus !== 'idle' || errorUpdatedAt === reported.current) return;
    reported.current = errorUpdatedAt;
    const over = error instanceof ApiError && error.code === 'TG_SESSION';
    if (data !== undefined && !over) return;
    onFailed(error, () => void client.resetQueries({ queryKey: HUB_KEY }));
  }, [client, data, error, errorUpdatedAt, fetchStatus, onFailed]);
  return data;
}
