import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type Dispatch,
  type RefObject,
  type SetStateAction,
} from 'react';
import type { Watch } from '../../../api/types';
import type { ProviderId } from '../../../core/cinema';
import type { Meeting } from '../../../core/meeting';
import {
  CATCH_UP_COOLDOWN,
  CATCH_UP_LEAD,
  JUMP_LIMIT,
  catchUp,
  catchUpLead,
  correction,
  finished,
  targetPosition,
  type CatchUp,
} from '../../../core/watch';
import type { AdBreak } from './ad-breaks';
import type { Playback } from './engines/playback';
import {
  LIVE_DEAD_S,
  LIVE_DELAY_S,
  LIVE_NEAR_S,
  landing as liveLanding,
  liveBack,
  liveStep,
  liveTarget,
  locate,
  seekAim,
  spansAdStart,
  touchesAd,
  windowStart,
  type LiveStep,
} from './live-clock';
import { aheadOf, type Playhead } from './playhead';
import { contentOf, type Status } from './useSource';
import { playLadder } from './autoplay';
import { skipTarget } from './watch-controls';

/**
 * Своё эхо отличается окном тишины после каждой своей же команды плееру: без него пауза,
 * поставленная по приказу комнаты, улетала бы в комнату как новое нажатие.
 */
export const SUPPRESS_MS = 1200;
/**
 * Насколько можно отстать от края живого эфира, прежде чем это стоит исправить прыжком, — у эфира без часов
 * комнаты (`live-clock.ts`); с часами отставание от общей секунды исправляет сама подтяжка.
 *
 * У такого эфира нет общей позиции, но есть край, и отстать от него можно надолго: одна затычка в
 * сети, и буфер растёт, а картинка едет с задержкой в полминуты — это и есть жалоба «звук
 * отстаёт на стриме», только отстаёт не звук от картинки, а всё вместе от эфира. Раз в секунду
 * сравниваем себя с краем и возвращаемся, если отстали слишком сильно; кнопка «LIVE» делает то
 * же самое по просьбе.
 */
const LIVE_LAG = 12;
/**
 * Дольше этого общая секунда эфира раньше начала окна — значит, это не новый сеанс (там она доходит до начала окна
 * не дольше задержки площадки, 12 с), а окно короче задержки: стоять на его начале бесполезно — играем как есть.
 */
const HOLD_MAX_MS = 18_000;
/**
 * Свою перемотку один в комнате ждал дольше этого — комната встаёт туда, где он на самом деле (R216).
 * Иначе после +15 с телевизор, ждавший данные 4 с, оказывался на 4 с позади своей же комнаты и догонял её
 * второй перемоткой — ещё одно ожидание из-за себя самого.
 */
const REANCHOR_MS = 1500;
/** Опоздавший встаёт на секунду комнаты с запасом на свою первую загрузку, пока её не мерили, мс. */
const JOIN_GUESS_MS = 1000;
/** Своя позиция стоит дольше этого — плеер ждёт данные, и догонять комнату сейчас незачем, мс. */
const WAITING_MS = 1000;
/** Сдвинув комнату к себе, её нового состояния ждём не дольше этого, мс. */
const ANCHOR_WAIT_MS = 3000;
/** Один в комнате сдвигает её к себе не чаще этого, мс. */
const ANCHOR_EVERY_MS = 5000;
/**
 * Один в комнате — только если так уже столько, мс (R216, владелец: «система не будет ждать… все участники
 * не будут дожидаться»). Правило «комната идёт за одним» не должно сработать в те секунды, когда второй
 * только что вышел и вот-вот вернётся (переподключение) или снимок ещё не догнал вошедшего: комната
 * никогда не ждёт медленного и не отскакивает назад, пока смотрит кто-то ещё.
 */
const SOLO_SETTLE_MS = 5000;

/** Окно тишины после своей же команды плееру (см. {@link SUPPRESS_MS}). */
export interface Echo {
  /**
   * Своя команда плееру: ближайшие `ms` (по умолчанию {@link SUPPRESS_MS}) его события — наше эхо, а не
   * человек. Окно только продлевается: короткая команда не обрезает длинное окно лечения.
   */
  suppress(ms?: number): void;
  /** Идёт ли окно тишины прямо сейчас. */
  quiet(): boolean;
}

function createEcho(): Echo {
  let until = 0;
  return {
    suppress(ms = SUPPRESS_MS) {
      until = Math.max(until, Date.now() + ms);
    },
    quiet() {
      return Date.now() < until;
    },
  };
}

/**
 * Окно тишины на весь плеер — одно на всех, кто командует `<video>`: и синхронизацию, и смену
 * источника, и сам движок.
 */
export function useEcho(): Echo {
  const [echo] = useState(createEcho);
  return echo;
}

type WatchCommand = 'watch.play' | 'watch.pause' | 'watch.seek';

const NO_BREAKS: readonly AdBreak[] = [];
/** Стоя на начале окна, дальше этого от него, секунды, — встать туда; ближе — не дёргать загрузку. */
const HOLD_SNAP_S = 0.25;
/** По скольким последним промахам перемотки внутри загруженного судим (медиана, `live-clock.seekAim`). */
const MISSES_KEPT = 5;

/** Часы эфира комнаты на этом такте (`live-clock.ts`). */
interface RoomClock {
  /** Время своего кадра минус общая секунда, секунды (плюс — впереди); `null` — движок его сейчас не знает. */
  offsetS: number | null;
  /** Общая секунда на своей шкале `<video>`; `null` — её нет в окне (раньше начала или позже края). */
  at: number | null;
  /** Общая секунда в пропуске времени на стыке с рекламой: `at` — лишь начало следующего куска. */
  gap: boolean;
  /** Общая секунда раньше начала окна: новый сеанс, список начинается с преролла позже неё. */
  before: boolean;
  /** Начало окна на шкале `<video>`, секунды. */
  start: number;
  /** Сколько общей секунде ещё идти до начала окна, секунды (≤ 0 — дошла). */
  waitS: number;
}

/**
 * Часы эфира комнаты: эфир площадки из `LIVE_DELAY_S`, у кусков которого есть время эфира. `null` — их нет:
 * запись, другая площадка или поток без времени — тогда всё как прежде, каждый у своего края.
 */
function roomClock(input: {
  live: boolean;
  provider: ProviderId;
  engine: Playback | null;
  serverNow: number;
}): RoomClock | null {
  const delayS = LIVE_DELAY_S[input.provider];
  const fragments = input.engine?.liveFragments ?? [];
  const first = windowStart(fragments);
  if (!input.live || delayS === undefined || !first) return null;
  const target = liveTarget(input.serverNow, delayS);
  const frame = input.engine?.playingDate?.getTime();
  const found = locate(fragments, target);
  return {
    offsetS: frame !== undefined && Number.isFinite(frame) ? (frame - target) / 1000 : null,
    at: found?.position ?? null,
    gap: found?.gap ?? false,
    before: target < first.date,
    start: first.position,
    waitS: (first.date - target) / 1000,
  };
}

/**
 * Свой плеер и комната: раз в секунду — где мы, где комната и что из этого следует.
 *
 * Отсюда же уходят в комнату нажатия пульта ({@link command}), и здесь же видно, чьё событие
 * пришло от `<video>`: человека (его надо разослать) или наше эхо (его надо промолчать).
 */
export function useRoomSync({
  meeting,
  watch,
  live,
  canControl,
  video,
  playback,
  echo,
  wake,
  setStatus,
  onAutoMuted,
  playhead,
  rateSafe = true,
  solo = false,
  liveBreaks = NO_BREAKS,
  provider,
  holding,
}: {
  meeting: Meeting;
  watch: Watch;
  live: boolean;
  canControl: boolean;
  video: RefObject<HTMLVideoElement | null>;
  playback: RefObject<Playback | null>;
  echo: Echo;
  /** Разбудить пульт: нажатие пультом — это и движение мыши. */
  wake: () => void;
  setStatus: Dispatch<SetStateAction<Status>>;
  /** Политика автозапуска дала играть только без звука — плееру показать «Включить звук». */
  onAutoMuted?: () => void;
  /** Сторож позиции (`playhead.ts`): ждёт ли плеер данные и сколько он их обычно ждёт после перемотки. */
  playhead?: Playhead;
  /** Можно ли догонять скоростью (`device.ts`); нет — расхождение до перемотки терпим. */
  rateSafe?: boolean;
  /** Смотрит один: свою медленную перемотку он не догоняет, а сдвигает комнату к себе. */
  solo?: boolean;
  /** Реклама в эфире (`ad-breaks.ts`, на шкале `<video>`): часы комнаты не пропускают и не повторяют её сами. */
  liveBreaks?: readonly AdBreak[];
  /** Чей поток играет: у площадок из `LIVE_DELAY_S` эфир идёт по часам комнаты. Нет — площадка комнаты. */
  provider?: ProviderId;
  /**
   * Флаг «эфир ждёт общую секунду на начале окна» — общий с `usePlayback`: его «Открываем…» в это время — не
   * застрявший поток, и сторож первого кадра его не переоткрывает. Нет — флаг свой.
   */
  holding?: RefObject<boolean>;
}) {
  const [position, setPosition] = useState(0);
  const [duration, setDuration] = useState(0);
  const [buffered, setBuffered] = useState(0);
  const [drift, setDrift] = useState(0);
  const [lag, setLag] = useState(0);
  /**
   * Досмотрели вместе с комнатой ({@link finished}): свой ролик кончился, а секунда комнаты ушла за
   * его конец. Комната при этом не на паузе — паузы никто не ставил, — и пульт по одному `paused`
   * говорил бы «Пауза для всех» у ролика, который давно стоит на последнем кадре.
   */
  const [over, setOver] = useState(false);
  const sending = useRef(false);
  const started = useRef(false);
  const nudge = useRef<CatchUp | null>(null);
  const platform = provider ?? watch.provider;
  const latest = useRef({ watch, canControl, live, rateSafe, solo, liveBreaks, platform });
  latest.current = { watch, canControl, live, rateSafe, solo, liveBreaks, platform };
  /** Последняя перемотка вдогонку (монотонные часы): следующая — не раньше {@link CATCH_UP_COOLDOWN}. */
  const caughtUp = useRef<number | null>(null);
  /** Какую версию комнаты плеер уже видел: новая команда — повод встать на место сразу, даже ожидая данные. */
  const revision = useRef(watch.revision);
  const commanded = useRef(false);
  /** Своя перемотка или пуск, которых плеер ещё не дождался: сколько перемоток он дождался до неё. */
  const driving = useRef<number | null>(null);
  /** Комнату сдвинули к себе: с какой её версии и когда (монотонные часы). */
  const anchoring = useRef<{ revision: number; at: number } | null>(null);
  const anchoredAt = useRef<number | null>(null);
  /** С какого момента (монотонные часы) в комнате никого, кроме этого зрителя. */
  const soloSince = useRef<number | null>(null);
  /** Эфир стоит на начале окна до общей секунды (новый сеанс), и пульт показывает «Открываем…». */
  const ownHeld = useRef(false);
  const held = holding ?? ownHeld;
  /** С какого момента (монотонные часы) общая секунда раньше начала окна: стоять — не дольше {@link HOLD_MAX_MS}. */
  const holdSince = useRef<number | null>(null);
  /** Пуск ровно в общую секунду, а не на ближайшей проверке: иначе ждавшие вместе расходились бы на долю секунды. */
  const releaseTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  /**
   * Перемотка автоматики внутри загруженного, промах которой ещё не мерили: с какой поправкой целились и сколько
   * перемоток сторож позиции дождался до неё (промах — на первой проверке, когда картинка после неё пошла).
   */
  const nearShot = useRef<{ aim: number; resumes: number } | null>(null);
  /** Промахи своих перемоток внутри загруженного, секунды: на столько кадр стоял, пока общая секунда уходила. */
  const misses = useRef<number[]>([]);
  /**
   * Перемотка внутри загруженного у этого устройства промахивается больше чем на 1 с (телевизор, слабый декодер):
   * до конца эфира порог такой перемотки — 3 с, как вне буфера, и неподтянувшаяся скорость её не зовёт. Иначе — круг
   * перемоток раз в 6–7 с (повторная проверка 07.12.2026).
   */
  const slowSeek = useRef(false);

  /** Часы эфира комнаты сейчас (`live-clock.ts`); `null` — у этого эфира их нет. */
  const airNow = useCallback(
    () =>
      roomClock({
        live: latest.current.live,
        provider: latest.current.platform,
        engine: playback.current,
        serverNow: meeting.serverNow(),
      }),
    [meeting, playback],
  );

  /** Пуск лестницей автозапуска (R150): без жеста — без звука, а не «Смотреть вместе» поверх кадра. */
  const start = useCallback(
    (element: HTMLVideoElement) => {
      void playLadder(element).then((result) => {
        if (result === 'muted') onAutoMuted?.();
        if (result === 'blocked') setStatus((current) => (current === 'ready' ? 'blocked' : current));
      });
    },
    [onAutoMuted, setStatus],
  );

  /** Ждать ли общую секунду на начале окна: она раньше его начала — и ждём её не дольше {@link HOLD_MAX_MS}. */
  const waiting = useCallback((air: RoomClock) => {
    if (!air.before) {
      holdSince.current = null;
      return false;
    }
    const now = performance.now();
    holdSince.current ??= now;
    return now - holdSince.current < HOLD_MAX_MS;
  }, []);

  /** Ожидание общей секунды кончилось: «Открываем…» уходит. */
  const unhold = useCallback(() => {
    clearTimeout(releaseTimer.current);
    releaseTimer.current = undefined;
    if (!held.current) return;
    held.current = false;
    setStatus((current) => (current === 'loading' ? 'ready' : current));
  }, [setStatus]);

  /**
   * Новый сеанс: общая секунда раньше начала окна (список начинается с преролла позже неё). Стоим на начале окна
   * на паузе — с «Открываем…», новых слов нет — и пускаемся ровно тогда, когда общая секунда до него дойдёт: так
   * все открывшие начинают рекламу вместе, а опоздавший потом встаёт на ту же секунду без своей.
   */
  const hold = useCallback(
    (element: HTMLVideoElement, air: RoomClock) => {
      if (!element.paused) {
        echo.suppress();
        element.pause();
      }
      if (Math.abs(element.currentTime - air.start) > HOLD_SNAP_S) {
        echo.suppress();
        element.currentTime = air.start;
      }
      element.playbackRate = 1;
      held.current = true;
      setStatus((current) => (current === 'ready' ? 'loading' : current));
      clearTimeout(releaseTimer.current);
      releaseTimer.current = setTimeout(
        () => {
          releaseTimer.current = undefined;
          const now = video.current;
          if (!held.current || !now) return;
          unhold();
          if (now.paused && now.readyState >= 2) {
            echo.suppress();
            start(now);
          }
        },
        Math.max(0, air.waitS * 1000),
      );
    },
    [echo, setStatus, start, unhold, video],
  );
  useEffect(() => () => clearTimeout(releaseTimer.current), []);

  const send = useCallback(
    (type: 'watch.play' | 'watch.pause' | 'watch.seek' | 'watch.close', positionMs?: number) => {
      if (sending.current) return;
      sending.current = true;
      void meeting
        .command(type, undefined, undefined, positionMs === undefined ? undefined : { positionMs })
        .catch((e) => meeting.media.report(e))
        .finally(() => {
          sending.current = false;
        });
    },
    [meeting],
  );

  // Другое видео — и расхождение, и отставание, и «открывший уже включил» начинаются заново.
  const content = contentOf(watch);
  useEffect(() => {
    setDrift(0);
    setLag(0);
    setOver(false);
    started.current = false;
    nudge.current = null;
    caughtUp.current = null;
    driving.current = null;
    anchoring.current = null;
    anchoredAt.current = null;
    // «Открываем…» нового видео ставит сам источник (`useSource`): здесь его не снимаем, только забываем ожидание.
    held.current = false;
    holdSince.current = null;
    clearTimeout(releaseTimer.current);
    releaseTimer.current = undefined;
    nearShot.current = null;
    misses.current = [];
    slowSeek.current = false;
  }, [meeting, content]);

  // Раз в секунду — и сразу по возвращении на экран: где мы, где комната, и что из этого следует.
  useEffect(() => {
    const check = () => {
      const element = video.current;
      const now = latest.current.watch;
      if (!element) return;
      const serverNow = meeting.serverNow();
      const ranges = element.buffered;
      setBuffered(ranges.length ? ranges.end(ranges.length - 1) * 1000 : 0);
      const air = airNow();
      /*
        Полоса и отставание — только у произведения с началом и концом. У эфира ни полосы, ни
        конца нет; у него считается другое — насколько мы отстали: с часами комнаты — от общей
        секунды, без них — от своего края.
      */
      if (!latest.current.live) {
        const here = element.currentTime * 1000;
        setPosition(here);
        setDuration(Number.isFinite(element.duration) ? element.duration * 1000 : 0);
        const done = finished({ watch: now, serverNow, localMs: here, ended: element.ended });
        setOver(done);
        setDrift(now.paused || done ? 0 : here - targetPosition(now, serverNow));
        setLag(0);
      } else if (air) {
        setOver(false);
        setDrift(0);
        // Кнопка LIVE и «отстали на N с» — о комнате, а не о своём крае; к краю сам эфир с часами не прыгает.
        if (air.offsetS !== null) setLag(Math.max(0, -air.offsetS));
      } else {
        setOver(false);
        setDrift(0);
        const edge = playback.current?.liveSyncPosition;
        const known = edge !== undefined && edge !== null && Number.isFinite(edge);
        const behind = known ? edge - element.currentTime : 0;
        setLag(Math.max(0, behind));
        // Отстали настолько, что это уже не эфир: возвращаемся к краю сами, не спрашивая.
        if (known && behind > LIVE_LAG && element.readyState >= 2 && !element.paused) {
          echo.suppress();
          element.currentTime = edge;
        }
      }
      const clock = performance.now();
      // Новая команда комнаты помнится до первой проверки, которая может её исполнить (не в окне тишины).
      if (now.revision !== revision.current) {
        revision.current = now.revision;
        commanded.current = true;
      }
      /*
        Один в комнате и сам перемотал: дождался данных — комната встаёт туда, где он (R216). Отправить это
        можно и в окне тишины: это не ответ плееру, а поправка комнаты.
      */
      const { solo: lonely, live: onAir, canControl: may } = latest.current;
      if (!lonely) soloSince.current = null;
      else soloSince.current ??= clock;
      const alone = lonely && clock - soloSince.current! >= SOLO_SETTLE_MS;
      const anchor = () => {
        send('watch.seek', Math.round(element.currentTime * 1000));
        anchoring.current = { revision: now.revision, at: clock };
        anchoredAt.current = clock;
      };
      if (playhead && driving.current !== null && playhead.resumes > driving.current) {
        driving.current = null;
        const waited = playhead.lastResumeMs ?? 0;
        if (alone && waited > REANCHOR_MS && !now.paused && !onAir && may) anchor();
      }
      // Комнату только что сдвинули к себе — до её нового состояния своё старое не исправляем.
      if (anchoring.current) {
        if (now.revision === anchoring.current.revision && clock - anchoring.current.at < ANCHOR_WAIT_MS)
          return;
        anchoring.current = null;
      }
      const room = targetPosition(now, serverNow);
      const away = Math.abs(element.currentTime * 1000 - room);
      if (echo.quiet()) return;
      /*
        Комнату только что остановили или перемотали далеко — туда сразу, даже если свой плеер ждёт данные
        старого места: ждать их уже незачем.
      */
      const follow = commanded.current && !latest.current.live && (now.paused || away > JUMP_LIMIT);
      commanded.current = false;
      if (element.readyState < 2 && !follow) return;
      /*
        Свой плеер ждёт данные: комната за это время уходит вперёд, но гнаться за ней сейчас — значит бросить
        то, что уже грузится, ради места, которого тоже нет (R216). Догоняем, когда картинка пойдёт.
      */
      if (!follow && !now.paused && playhead && playhead.stalledMs(clock) > WAITING_MS) return;
      const localMs = element.currentTime * 1000;
      const playing = !element.paused && !element.ended;
      const offsetS = air?.offsetS ?? null;
      // Подтяжка под присмотром (`catchUp`): её окно помнится между проверками, а не в плеере, и
      // меряется монотонными часами — перевод своих часов назад растянул бы его на весь перевод.
      const watched = catchUp(nudge.current, {
        now: performance.now(),
        driftMs: offsetS !== null ? offsetS * 1000 : localMs - targetPosition(now, serverNow),
        nudging:
          (offsetS !== null || (!latest.current.live && !now.paused)) &&
          playing &&
          element.playbackRate !== 1,
      });
      nudge.current = watched.next;
      const cooled =
        caughtUp.current === null ||
        (clock - caughtUp.current >= CATCH_UP_COOLDOWN &&
          (playhead?.playedMs(clock) ?? Infinity) >= WAITING_MS);
      // Эфир с часами комнаты: подтягиваемся к общей секунде так же, как запись к секунде комнаты.
      if (air) {
        const here = element.currentTime;
        const target = air.at;
        const breaks = latest.current.liveBreaks;
        const starting = waiting(air);
        const ordinary: LiveStep = element.playbackRate === 1 ? { kind: 'none' } : { kind: 'rate', rate: 1 };
        // Промах прошлой перемотки внутри загруженного — на первой проверке после неё, когда картинка пошла.
        const shot = nearShot.current;
        if (shot && offsetS !== null && (!playhead || playhead.resumes > shot.resumes)) {
          nearShot.current = null;
          misses.current = [...misses.current, Math.max(0, shot.aim - offsetS)].slice(-MISSES_KEPT);
          if (Math.abs(offsetS) > LIVE_NEAR_S) slowSeek.current = true;
        }
        /*
          Времени кадра движок сейчас не знает — решать подтяжку не по чему; общей секунды в окне нет — раньше его
          начала дольше, чем бывает у нового сеанса, или позже края (площадка сама отстала больше задержки): достать
          её нечем; общая секунда в пропуске времени на стыке с рекламой — её места на шкале нет, а «начало следующего
          куска» раз за разом возвращало бы туда (повтор эфира), пропуск же длится секунды. Во всех случаях — играем
          как есть (а ждём начала окна только у нового сеанса).
        */
        /*
          Место общей секунды загружено — перемотка туда дешёвая (решение контролёра: дальше 1 с — перемотка). Если
          только у этого устройства она не промахивается больше чем на 1 с (`slowSeek`): тогда порог как вне буфера.
        */
        const buffered = target !== null && aheadOf(element, target) > 0.3;
        const slow = slowSeek.current;
        const step: LiveStep =
          offsetS === null
            ? starting && air.waitS > LIVE_DEAD_S
              ? { kind: 'hold' }
              : ordinary
            : starting || (target !== null && !air.gap)
              ? liveStep({
                  offsetS,
                  inAdAhead: target !== null && spansAdStart(breaks, here, target),
                  targetInAd: target !== null && touchesAd(breaks, here, target),
                  rateSafe: latest.current.rateSafe,
                  starting,
                  buffered: buffered && !slow,
                  stalled: watched.stalled && !slow,
                  canSeek: cooled && target !== null,
                  rate: element.playbackRate,
                })
              : ordinary;
        // Уже ждём общую секунду — ждём до неё, а не до края мёртвой зоны: пуск — по таймеру, у всех разом.
        if (step.kind === 'hold' || (held.current && starting && air.waitS > 0)) {
          hold(element, air);
          return;
        }
        unhold();
        if (step.kind === 'rate') element.playbackRate = step.rate;
        if (step.kind === 'seek' && target !== null) {
          echo.suppress();
          element.playbackRate = 1;
          /*
            Вперёд за край загруженного — с упреждением на своё ожидание данных (`catchUpLead`): иначе медленный
            плеер вставал бы позади и гнался вечно (R216). В загруженное — с поправкой на свой промах такой
            перемотки (`seekAim`: медиана замеров, не больше 1 с; до замера — 0,4 с): декодер перезапускается от
            ключевого кадра, и вставший ровно в цель оказывался бы позади на это время — у телевизора снова
            перемотка, по кругу. Упреждение не перескакивает начало рекламы впереди (`live-clock.landing`): это был
            бы её пропуск автоматикой.
          */
          const aim = buffered ? seekAim(misses.current) : 0;
          const lead =
            target > here && !buffered
              ? catchUpLead({ buffered: false, resumeMs: playhead?.resumeMs ?? null }) / 1000
              : aim;
          element.currentTime = liveLanding(breaks, target, lead);
          caughtUp.current = clock;
          nearShot.current = buffered ? { aim, resumes: playhead?.resumes ?? 0 } : null;
        }
        if (!playing) {
          echo.suppress();
          start(element);
        }
        return;
      }
      // Упреждение вдогонку: загружено ли место приземления и сколько этот плеер обычно ждёт данные.
      const landing = (room + CATCH_UP_LEAD) / 1000;
      const leadMs = catchUpLead({
        buffered: aheadOf(element, landing) > 0.3,
        resumeMs: playhead?.resumeMs ?? null,
      });
      const fix = correction({
        watch: now,
        live: latest.current.live,
        serverNow,
        localMs,
        playing,
        ended: element.ended,
        rate: element.playbackRate,
        stalled: watched.stalled,
        rateSafe: latest.current.rateSafe,
        leadMs,
        canSeek: follow || cooled,
      });
      /*
        Один в комнате (R216): догонять некого — комната идёт за ним. Его ожидание (перемотка, слабый канал)
        не превращается в погоню за самим собой: разошлись дальше перемотки — комната встаёт туда, где он;
        меньше — ни скорости, ни перемотки. Пауза и пуск комнаты — как у всех.
      */
      if (
        alone &&
        may &&
        !onAir &&
        !now.paused &&
        playing &&
        (fix.action === 'seek' || fix.action === 'rate')
      ) {
        if (fix.action === 'rate') element.playbackRate = 1;
        else if (anchoredAt.current === null || clock - anchoredAt.current >= ANCHOR_EVERY_MS) anchor();
        return;
      }
      if (fix.action === 'none') return;
      // Подтяжка скоростью — не команда плееру, а наклон: своё эхо от неё не рождается, и
      // глушить проверку на секунду из-за неё было бы ошибкой (за секунду она и не успеет).
      if (fix.action === 'rate') {
        element.playbackRate = fix.rate;
        return;
      }
      echo.suppress();
      if (fix.action === 'play') {
        if (fix.positionMs !== undefined) {
          element.playbackRate = 1;
          element.currentTime = fix.positionMs / 1000;
        }
        start(element);
      }
      if (fix.action === 'pause') {
        element.pause();
        element.playbackRate = 1;
        element.currentTime = fix.positionMs / 1000;
      }
      if (fix.action === 'seek') {
        element.playbackRate = 1;
        element.currentTime = fix.positionMs / 1000;
        if (!follow) caughtUp.current = clock;
      }
    };
    const timer = setInterval(check, 1000);
    // Свёрнутое окно (Electron, телефон) считает расхождение редко и замечает его на секунду
    // позже, чем могло бы: по возвращении на экран — не ждём следующего тика.
    const visible = () => {
      if (!document.hidden) check();
    };
    document.addEventListener('visibilitychange', visible);
    return () => {
      clearInterval(timer);
      document.removeEventListener('visibilitychange', visible);
    };
  }, [meeting, video, playback, echo, playhead, airNow, start, waiting, hold, unhold]);

  /** Нажатие пультом: сначала комнате, а плеер догонит себя сам ближайшей проверкой. */
  const command = (type: WatchCommand, positionMs?: number) => {
    if (!canControl) return;
    wake();
    echo.suppress();
    const element = video.current;
    // «Включить» у досмотренного — это «ещё раз с начала»: так понимает `play()` сам браузер, и
    // комната должна услышать то же самое, а не «играй с последнего кадра».
    const again = type === 'watch.play' && positionMs === undefined && !!element?.ended;
    const at = again
      ? 0
      : (positionMs ??
        Math.round(element ? element.currentTime * 1000 : targetPosition(watch, meeting.serverNow())));
    if (element) element.playbackRate = 1;
    // Заново с начала — уже не «досмотрели»: пульт перестаёт звать это «Включить», не дожидаясь проверки.
    if (again) setOver(false);
    if ((type === 'watch.seek' || again) && element) {
      // Своя перемотка: дождавшись данных, один в комнате сдвинет её к себе (`REANCHOR_MS`).
      if (playhead) driving.current = playhead.resumes;
      element.currentTime = at / 1000;
    }
    if (type === 'watch.play') void element?.play().catch(() => {});
    if (type === 'watch.pause') element?.pause();
    send(type, Math.max(0, at));
  };

  /** Отмотать всем на пятнадцать секунд назад или вперёд — не дальше начала и конца. */
  const skip = (delta: number) => {
    const element = video.current;
    const at = element ? element.currentTime * 1000 : targetPosition(watch, meeting.serverNow());
    command('watch.seek', skipTarget(at, delta, duration));
  };

  /**
   * Вернуться туда, где комната, — или к краю эфира.
   *
   * Своё действие, а не команда: комнату оно не двигает. Автоматика делает это сама, но
   * «сама» — это через секунду и незаметно, а кнопка нужна тогда, когда человек уже видит,
   * что отстал, и ждать не хочет.
   */
  const resync = () => {
    const element = video.current;
    if (!element) return;
    wake();
    // Досмотрели вместе с комнатой — уже на её секунде; `play()` здесь начал бы ролик заново.
    const done = finished({
      watch: latest.current.watch,
      serverNow: meeting.serverNow(),
      localMs: element.currentTime * 1000,
      ended: element.ended,
    });
    if (!live && done) return;
    echo.suppress();
    element.playbackRate = 1;
    const air = live ? airNow() : null;
    if (air && waiting(air)) {
      // Новый сеанс: общей секунды в окне ещё нет — ждём её на начале окна вместе со всеми.
      hold(element, air);
      return;
    }
    if (air) {
      /*
        Часы комнаты (владелец 07.12.2026: «кнопка Live всегда должна работать … все могли встать на одну секунду»):
        на общую секунду сразу. Вперёд — всегда, и через рекламу: сеанс у комнаты один, и реклама ему уже показана.
        Назад — не в рекламу и не мимо неё (смотреть её снова — то, на что жаловались 07.12: «18 → 10 с, восемь
        секунд рекламы шли снова»): тогда на конец рекламы, если он позади нас, а сами в рекламе — не трогаем.
        Общей секунды нет за краем (площадка сама отстала больше задержки) — хотя бы к своему краю, вперёд; раньше
        начала окна, которое короче задержки, — не трогаем: его начало уезжает.
      */
      unhold();
      const here = element.currentTime;
      const edge = playback.current?.liveSyncPosition;
      const to =
        air.at === null
          ? !air.before && edge !== undefined && edge !== null && edge > here
            ? edge
            : null
          : air.at >= here
            ? air.at
            : liveBack(latest.current.liveBreaks, here, air.at);
      if (to !== null && Math.abs(to - here) > LIVE_DEAD_S) element.currentTime = to;
      if (to !== null && to === air.at) setLag(0);
    } else if (live) {
      /*
        Без часов комнаты — к своему краю в обе стороны, как до 07.12: у всех одна и та же точка (край − запас), и
        LIVE всегда что-то делает. Края не знаем — загрузка заново с края.
      */
      const edge = playback.current?.liveSyncPosition;
      if (edge !== undefined && edge !== null && Number.isFinite(edge)) element.currentTime = edge;
      else playback.current?.reload?.();
      setLag(0);
    } else {
      element.currentTime = targetPosition(latest.current.watch, meeting.serverNow()) / 1000;
      setDrift(0);
    }
    if (!element.paused) return;
    if (live || !latest.current.watch.paused) void element.play().catch(() => {});
  };

  /** `<video>` заиграл: если это не наше эхо и комната стоит — значит, включил человек. */
  const played = () => {
    if (echo.quiet() || !latest.current.canControl) return;
    if (latest.current.watch.paused && !latest.current.live) command('watch.play');
  };

  /** `<video>` встал: если это не наше эхо и не конец ролика — значит, остановил человек. */
  const paused = () => {
    if (echo.quiet() || !latest.current.canControl) return;
    if (latest.current.live || video.current?.ended) return;
    if (!latest.current.watch.paused) command('watch.pause');
  };

  /**
   * Перемотали родным пультом iPhone во весь экран (R144): с правом пульта — для всех; без права
   * проверка расхождения сама вернёт кадр на секунду комнаты.
   */
  const seeked = () => {
    const element = video.current;
    if (!element || echo.quiet() || latest.current.live || !latest.current.canControl) return;
    command('watch.seek', Math.round(element.currentTime * 1000));
  };

  /** Метаданные приехали: встать туда, где комната, а открывшему — включить. */
  const loaded = () => {
    const element = video.current;
    if (!element) return;
    setDuration(Number.isFinite(element.duration) ? element.duration * 1000 : 0);
    const air = latest.current.live ? airNow() : null;
    if (!latest.current.live) {
      echo.suppress();
      const room = latest.current.watch;
      // Комната играет — встаём с запасом на свою первую загрузку: иначе опоздавший начинал с отставания.
      const lead = room.paused
        ? 0
        : catchUpLead({ buffered: false, resumeMs: playhead?.resumeMs ?? JOIN_GUESS_MS });
      element.currentTime = (targetPosition(room, meeting.serverNow()) + lead) / 1000;
    } else if (air && waiting(air)) {
      hold(element, air);
    } else if (air && air.at !== null) {
      /*
        Эфир с часами комнаты: опоздавший, переоткрытый поток, новая подпись — сразу на общую секунду, а не у своего
        края (так 07.12 делал движок, `startNearEdge`). И внутрь рекламы тоже: её сейчас смотрит комната, и это не
        повтор и не своя реклама — опоздавший её не видел, а переоткрытый поток и так был на этой секунде. Пуск — сразу,
        не дожидаясь проверки.
      */
      unhold();
      echo.suppress();
      /*
        С запасом на свою первую загрузку, как у записи выше: место общей секунды обычно не загружено (движок начал
        у своего края), и, встав ровно в неё, опоздавший ждал бы кусок 0,5–3 с и начинал позади комнаты на это
        ожидание, а дальше догонял скоростью минуту. Запас не перескакивает начало рекламы впереди
        (`live-clock.landing`).
      */
      const lead = catchUpLead({
        buffered: aheadOf(element, air.at) > 0.3,
        resumeMs: playhead?.resumeMs ?? JOIN_GUESS_MS,
      });
      const to = liveLanding(latest.current.liveBreaks, air.at, lead / 1000);
      if (Math.abs(element.currentTime - to) > LIVE_DEAD_S) element.currentTime = to;
      /*
        Это и есть перемотка вдогонку: следующая — не раньше паузы перемоток (6 с). Кусок пришёл быстрее запаса —
        на первой проверке опоздавший впереди больше 1 с, и перемотка назад сразу была бы видимым повтором; остаток
        добирает скорость.
      */
      caughtUp.current = performance.now();
      nearShot.current = null;
      if (element.paused) start(element);
    }
    // Открывший включает, как только его плеер готов: состояние уже у всех, а
    // отставших подтянет обычная проверка расхождения.
    const now = latest.current.watch;
    if (
      !started.current &&
      now.paused &&
      now.positionMs === 0 &&
      now.openedBy === meeting.admission.participantId
    ) {
      started.current = true;
      setTimeout(() => command('watch.play', 0), 500);
    }
  };

  return {
    position,
    duration,
    buffered,
    drift,
    lag,
    over,
    send,
    command,
    skip,
    resync,
    played,
    paused,
    seeked,
    loaded,
  };
}
