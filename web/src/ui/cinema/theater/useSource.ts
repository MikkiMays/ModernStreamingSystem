import { useCallback, useEffect, useRef, useState } from 'react';
import type { Watch } from '../../../api/types';
import { HOLDS_SESSION, type CinemaApi, type CinemaSource } from '../../../core/cinema';
import { t } from '../../../i18n';
import type { Echo } from './useRoomSync';
import { failureText } from '../../../core/failure';

export type Status = 'loading' | 'ready' | 'blocked' | 'failed';

/** Что открыто в комнате, одной строкой: сменилась она — значит, открыли другое. */
export const contentOf = (watch: Watch) => `${watch.provider}:${watch.kind}:${watch.contentId}`;

/**
 * Адрес потока: откуда его взять, когда обновить и что делать, когда он перестал открываться.
 *
 * Адрес подписан и живёт часы; за минуту до конца подписи он обновляется сам. Если отказали
 * раньше — HLS ответил 403/410, DASH споткнулся, файл не открылся, — адрес обновляется по отказу,
 * но не бесконечно: попытки считаются одним счётчиком на открытое видео, и у каждого пути свой
 * предел (у эфира площадки с удержанием — на цикл обновления: заиграл поток — счёт заново).
 *
 * Эфир площадки с удержанием сеанса ({@link HOLDS_SESSION}, Twitch) сначала просит тот же сеанс
 * (`refresh: false` — служба отдаёт его под свежей подписью) и новый — только когда тот же уже не помог. Замер
 * 07.12.2026: у Twitch новый запрос главного плейлиста — новый сеанс и новый преролл (≈ 30 с рекламы), и каждое
 * обновление подписи или переоткрытие с `refresh: true` показывало комнате рекламу заново. Записи, файлы и эфиры
 * остальных площадок — как прежде: у них сеанса, который стоило бы беречь, нет.
 *
 * `renewed` — что сбросить вместе с новым адресом, в той же отрисовке, что и сам адрес. Он обязан
 * быть стабильным: от него зависит обновление, а от обновления — таймер конца подписи.
 */
export function useSource(api: CinemaApi, watch: Watch, echo: Echo, renewed: () => void) {
  const [source, setSource] = useState<CinemaSource | null>(null);
  const [status, setStatus] = useState<Status>('loading');
  const [error, setError] = useState('');
  const refreshing = useRef(false);
  /**
   * Обновление адреса, которое ещё идёт. Другое видео или уход из кинозала снимают его — и первый
   * вопрос об адресе — сразу (R172): ответ уже никому не нужен, а вопрос висел бы до своего срока.
   */
  const asking = useRef<AbortController | null>(null);
  const sourceGeneration = useRef(0);
  const renewals = useRef(0);
  /** Когда лечение открывало поток заново (`recover`): не больше {@link REOPENS} за {@link REOPEN_WINDOW_MS}. */
  const reopened = useRef<number[]>([]);
  const latest = useRef(watch);
  latest.current = watch;

  // Адрес потока спрашиваем у своего сервера — он единственный, кто ходит к площадке.
  const content = contentOf(watch);
  useEffect(() => {
    let alive = true;
    sourceGeneration.current++;
    renewals.current = 0;
    reopened.current = [];
    refreshing.current = false;
    setStatus('loading');
    setError('');
    setSource(null);
    const current = latest.current;
    const ask = new AbortController();
    void api
      .resolve(current.provider, current.contentId, current.kind, { signal: ask.signal })
      .then((resolved) => {
        if (alive) setSource(resolved);
      })
      .catch((e: unknown) => {
        if (!alive) return;
        setStatus('failed');
        setError(
          failureText(
            e,
            'cinema',
            t(($) => $.cinema.theater.errors.openFailed),
          ),
        );
      });
    return () => {
      alive = false;
      sourceGeneration.current++;
      ask.abort();
      asking.current?.abort();
      asking.current = null;
    };
  }, [api, content]);

  /**
   * `refresh` — новый разбор у площадки. `false` — служба может ответить из памяти: у эфира площадки с удержанием
   * сеанса ({@link heldSession}) это тот же сеанс под свежей подписью, у остальных — ответ, пока он свеж.
   */
  const renewSource = useCallback(
    async (adaptive = true, refresh = true) => {
      if (refreshing.current) return;
      refreshing.current = true;
      const generation = sourceGeneration.current;
      const current = latest.current;
      const ask = new AbortController();
      asking.current = ask;
      try {
        const resolved = await api.resolve(current.provider, current.contentId, current.kind, {
          adaptive,
          refresh,
          signal: ask.signal,
        });
        if (generation !== sourceGeneration.current) return;
        echo.suppress();
        renewed();
        setStatus('loading');
        setSource(resolved);
      } catch (e) {
        if (generation === sourceGeneration.current) {
          setStatus('failed');
          setError(
            failureText(
              e,
              'cinema',
              t(($) => $.cinema.theater.errors.renewFailed),
            ),
          );
        }
      } finally {
        if (generation === sourceGeneration.current) refreshing.current = false;
      }
    },
    [api, echo, renewed],
  );

  useEffect(() => {
    if (!source?.expiresAt) return;
    // Кончается только подпись, а не сеанс: эфиру площадки с удержанием — тот же сеанс, без нового преролла.
    const timer = setTimeout(
      () => void renewSource(source.kind === 'dash', !heldSession(source)),
      Math.max(1000, source.expiresAt - Date.now() - 60000),
    );
    return () => clearTimeout(timer);
  }, [source, renewSource]);

  /*
    Эфир площадки с удержанием сеанса заиграл — цикл обновления удался, и следующий отказ подписи (через час, после
    сна ноутбука) — уже новый цикл, где первая попытка снова тем же сеансом. Иначе второй отказ за долгий эфир сразу
    просил бы новый сеанс — новый преролл всей комнате, — а третий отдавал бы отказ движку. Не помогает — по-прежнему
    не больше двух попыток подряд: обновление, после которого поток так и не заиграл, счёт не сбрасывает. Записи и
    эфиры остальных площадок — как прежде, две попытки на весь просмотр.
  */
  useEffect(() => {
    if (status === 'ready' && heldSession(source)) renewals.current = 0;
  }, [status, source]);

  /**
   * HLS: 403/410 — подпись протухла. Обновить, пока таких попыток не больше двух (у эфира площадки с удержанием —
   * двух подряд, без удачного обновления между ними). Эфир площадки с удержанием сеанса в первый раз — тем же
   * сеансом под свежей подписью (новый — это новая реклама); не помогло — второй раз уже новым сеансом: эфир могли
   * перезапустить, и тот же сеанс больше не отдаёт кусков.
   */
  const expired = () => {
    const attempt = renewals.current++;
    if (attempt < 2) {
      void renewSource(true, !(heldSession(source) && attempt === 0));
      return true;
    }
    return false;
  };

  /** DASH споткнулся. */
  const dashFailed = () => {
    if (refreshing.current) return;
    // Retry signed sources once, then use the compatible file rather than a retry loop.
    const adaptive = renewals.current++ === 0;
    void renewSource(adaptive);
  };

  /**
   * Готовый файл не открылся: один раз — с новой подписью, дальше — честный отказ.
   *
   * Подпись адреса меняется вместе со службой, и после её обновления старый адрес отвечает 403:
   * уже открытый файл так и стоял бы на «Поток не открылся» до перезагрузки страницы. HLS и
   * DASH переживали это и раньше — у них отказ приходит от движка. Попытка одна и только
   * первая: сломанный файл новая подпись не починит, а файл, до которого дошли после отказов
   * DASH, подписан только что. Вид адреса тот же (`adaptive: false`), что и у планового
   * обновления подписи файла.
   */
  const fileFailed = () => {
    if (renewals.current++ > 0) return false;
    void renewSource(false);
    return true;
  };

  /**
   * Лечение на месте не помогло (R216, `stall.ts`): открыть поток заново. Не больше {@link REOPENS} раз за
   * {@link REOPEN_WINDOW_MS}: поток, который не играет и после этого, — честный отказ, а не круг
   * переоткрытий. `false` — попытки кончились.
   *
   * `fresh` — новый разбор с `refresh` (новые адреса у площадки): когда не приходят данные. Встал декодер при
   * полном буфере (данные есть, позиция стоит) — адреса ни при чём: новый движок на том же адресе, без
   * разбора. Каждый разбор YouTube — это запросы yt-dlp с адреса сервера, и лишние ведут к «подтвердите,
   * что вы не бот» для всех комнат сразу.
   *
   * Эфир площадки с удержанием сеанса ({@link heldSession}) и с `fresh` в первый раз за окно открывается заново
   * тем же адресом: служба держит главный плейлист сеанса, пока его опрашивают, и новый движок попадает в тот же
   * сеанс — а новый разбор был бы новым сеансом с новым прероллом (замер 07.12.2026). Второй раз в окне — уже
   * новый разбор: тот же сеанс не помог. Эфиры остальных площадок с `fresh` — сразу новый разбор, как прежде.
   */
  const recover = (fresh = true) => {
    // Поток уже открывается заново (срок подписи, 403, «Повторить») — это и есть переоткрытие: попытку не тратим.
    if (refreshing.current) return true;
    const now = Date.now();
    reopened.current = reopened.current.filter((at) => now - at < REOPEN_WINDOW_MS);
    if (reopened.current.length >= REOPENS) return false;
    const sameSession = heldSession(source) && reopened.current.length === 0;
    reopened.current.push(now);
    if ((fresh && !sameSession) || !source) {
      void renewSource(source?.kind !== 'file' && typeof MediaSource !== 'undefined');
      return true;
    }
    // Тот же адрес новым объектом — эффект плеера разберёт движок и соберёт новый.
    echo.suppress();
    renewed();
    setStatus('loading');
    setSource({ ...source });
    return true;
  };

  /** «Повторить» после отказа: всё с начала — и счёт попыток тоже; DASH — только где есть MSE. */
  const retry = () => {
    if (refreshing.current) return;
    renewals.current = 0;
    reopened.current = [];
    setError('');
    /*
      Сразу «Открываем…»: новый разбор длится секунды, и всё это время отказ с кнопкой звал бы нажать её
      ещё раз — а каждое нажатие стоило бы нового разбора у площадки.
    */
    setStatus('loading');
    void renewSource(typeof MediaSource !== 'undefined');
  };

  return {
    source,
    status,
    setStatus,
    error,
    setError,
    renew: renewSource,
    expired,
    dashFailed,
    fileFailed,
    recover,
    retry,
  };
}

/**
 * Эфир площадки, что держит сеанс ({@link HOLDS_SESSION}): новый разбор у неё — новый сеанс с новой рекламой, и
 * его просят, только когда тот же сеанс не помог.
 */
const heldSession = (source: CinemaSource | null) =>
  source?.live === true && HOLDS_SESSION.has(source.provider);

/** Сколько раз лечение может открыть поток заново за {@link REOPEN_WINDOW_MS}. */
export const REOPENS = 2;
export const REOPEN_WINDOW_MS = 10 * 60_000;
