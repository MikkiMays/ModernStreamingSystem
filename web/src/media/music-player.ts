import type { MusicClock } from '../core/services';
import { Store } from '../core/store';
import { SYNC_SEEK_S, expectedPosition, planSync } from './music-sync';

/**
 * Локальный плеер музыки встречи: `<audio>` качает FLAC по HTTPS и сам держит запас, а место в треке
 * плеер ведёт по общим часам службы (`MusicClock`, `core/server-clock.ts`) — у всех слушателей звучит
 * одно и то же место. Что делать с расхождением, решает чистая `planSync` (`music-sync.ts`); здесь —
 * всё, что вокруг неё: когда начать и когда замолчать, загрузка, откат на живую дорожку бота.
 *
 * Плеер живёт вне React и вне LiveKit: остановить его может только явный вызов (`apply`, `dispose`).
 * К браузеру он обращается только через `deps` и сам элемент.
 */

/** Шаг цикла синхронизации. */
export const SYNC_TICK_MS = 250;
/** За сколько до конца трека начинает грузиться следующий. */
export const PRELOAD_BEFORE_END_S = 30;
/** Столько подряд должен звучать, а не звучит — откат на живую дорожку. */
export const STALL_FALLBACK_MS = 10_000;
/**
 * Столько остановок на подгрузку за `STALL_BURST_MS` — тоже откат: канал чуть медленнее файла даёт короткие
 * остановки бесконечно, и сторож их не видит.
 */
export const STALL_BURST = 3;
export const STALL_BURST_MS = 60_000;
/**
 * Хвост: издатель сообщает о конце трека раньше, чем локальный элемент доиграет (издатель идёт впереди часов на
 * свою фору, `MUSIC_PUBLISHER_LEAD_MS`). Если до конца файла осталось не больше этого — трек доигрывает, а не
 * обрывается.
 */
export const TAIL_GRACE_S = 2.5;
/**
 * Лента состояния молчит дольше — живая дорожка бота: музыку могли остановить, а мы об этом не узнали; бот
 * (издатель) — узнал, а без службы паузу не поставить и ему.
 */
export const FEED_LOST_MS = 15_000;
/** После стольких откатов из-за загрузки локальный плеер до конца встречи не включается. */
export const MAX_STALL_FALLBACKS = 2;
/** То же для ошибок элемента (файл не отдался, не разобрался): до того откат — только до конца трека. */
export const MAX_FORMAT_FALLBACKS = 2;
/** Ошибка элемента: повтор со свежим адресом — через столько (служба могла перезапускаться). */
export const RETRY_DELAY_MS = 1000;
/** Столько трек играет без сбоев — прошлая ошибка забыта, следующая снова получит повтор. */
export const RETRY_FORGET_MS = 60_000;
/** Часы пропали из состояния (служба перезапускается): столько элемент ждёт их на паузе, не освобождаясь. */
export const CLOCK_HOLD_MS = 5000;
/** Сверки часов ещё нет: так часто плеер проверяет, не появилась ли. */
export const CLOCK_WAIT_MS = 1000;
/** Системные и монотонные часы машины разошлись больше — был сон; смещению до службы веры нет. */
export const CLOCK_JUMP_MS = 1000;
/** Сверка после сна не удалась (сеть ещё не поднялась) — следующая попытка. */
export const RESYNC_RETRY_MS = 5000;

/** К старту элемент опоздал или стоит не там больше чем на столько — перемотка; меньшее доберёт скорость. */
const START_SLACK_S = 0.04;
/** Начальная оценка времени перемотки, с; дальше — скользящее среднее измеренного. */
const SEEK_COST_S = 0.05;
/** Громкость на ходу меняется плавно — скачок усиления слышен щелчком. */
const GAIN_SMOOTH_S = 0.015;
/** Доля нового замера в скользящих средних (перемотка, задержка `play()`, расхождение). */
const BLEND = 0.3;
const DRIFT_BLEND = 0.2;
/** Сколько тактов расхождения хранит окно сводки: десять минут. */
const WINDOW = 2400;
const HAVE_CURRENT_DATA = 2;
const HAVE_FUTURE_DATA = 3;
const MEDIA_ERR_NETWORK = 2;

/**
 * Почему музыка идёт живой дорожкой: браузер не умеет (`unsupported`), часы не сверены (`clock`), у трека
 * нет файла (`no-url`), файл не играется (`format`), загрузка не успевает (`stalled`), браузер ждёт жеста
 * (`blocked`), лента состояния молчит (`feed`).
 */
export type FallbackReason = 'unsupported' | 'clock' | 'no-url' | 'format' | 'stalled' | 'blocked' | 'feed';

/** Состояние для интерфейса и диагностики. */
export interface MusicPlayerState {
  /** `idle` — музыка выключена; `local` — дорожка бота заглушена, играет файл; `live` — дорожка бота. */
  mode: 'idle' | 'local' | 'live';
  /** «Подгружается»: должен звучать, а данных нет (или лента состояния молчит). */
  buffering: boolean;
  fallback: FallbackReason | null;
  /** Браузер отверг `play()` без жеста: нужен `retry()` из обработчика нажатия. */
  needsGesture: boolean;
  /** Последнее расхождение с общим местом, мс: плюс — впереди. */
  driftMs: number | null;
  /** Оно же, сглаженное. */
  driftAvgMs: number | null;
  /** Остановок на подгрузку за встречу. */
  stalls: number;
  /** Запас загрузки вперёд, с. */
  aheadS: number;
}

/** Сводка за окно между вызовами `report()` — в итог качества звонка. */
export interface MusicReport {
  mode: 'local' | 'live';
  /** Медиана расхождения по модулю, мс. */
  driftMs?: number;
  /** Остановок на подгрузку за окно. */
  stalls: number;
  fallback?: FallbackReason;
}

export interface MusicPlayerDeps {
  /** Контекст встречи: звук музыки идёт тем же путём, что и голоса (динамик, эхоподавление). */
  context: AudioContext | null;
  /** Куда подключается узел громкости плеера; по умолчанию — `context.destination`. */
  output?: AudioNode | null;
  /** Время службы, мс; `null` — часы не сверены или у службы их нет. */
  serverNow: () => number | null;
  /** «Сверься сейчас» (`ServerClock.resync`): плеер зовёт после сна машины. Ответ — получена ли оценка. */
  resync?: () => Promise<boolean>;
  /**
   * «Спроси службу сейчас» (`MusicFeed.kick`): плеер зовёт после сна машины — запрос ленты, начатый до сна, мог
   * повиснуть на мёртвом соединении. Промис исполняется со следующим ответом ленты (`false` — встреча кончилась);
   * `null` — ленты нет.
   */
  refreshFeed?: () => Promise<boolean> | null;
  /** Вызывается синхронно ДО первого звука локального плеера и ПОСЛЕ его остановки. */
  onMode: (mode: 'local' | 'live', reason?: FallbackReason) => void;
  createAudio?: () => HTMLAudioElement;
}

/** Элемент с треком и всё, что плеер о нём помнит. */
interface Deck {
  el: HTMLAudioElement;
  node: AudioNode;
  trackId: string;
  /** Свежий адрес трека — для единственной повторной попытки; `src` при его смене не трогаем. */
  url: string;
  /** Повтор после ошибки уже был; минута здоровой игры (`RETRY_FORGET_MS`) его снимает. */
  retried: boolean;
  /**
   * Номер попытки загрузки. Сбой загрузки при ожидающем `play()` приходит дважды — событием `error` и
   * отказом промиса; отказ промиса прежней попытки — тот же сбой, второй раз его не считаем.
   */
  attempt: number;
  /** Старт состоялся: элемент должен звучать, цикл его ведёт. */
  started: boolean;
  /** Звук уже шёл (было `playing`): остановка до него — подгрузка начала, а не медленный канал. */
  played: boolean;
  /** К старту данных не было: ждём их, дорожка бота пока звучит. */
  awaiting: boolean;
  /** Повтор трека у самого конца: доигрывает, в новый общий момент уйдёт на новое место. */
  finishing: boolean;
  /** Часы пропали у самого конца трека: доигрывает до конца. */
  draining: boolean;
  /** Когда началась перемотка, которой ещё нет конца (`performance.now()`). */
  seekAt: number | null;
  /** Когда позвали `play()` у готового элемента — замер задержки до звука. */
  playAt: number | null;
  /** С какого такта элемент без перерыва держит общее место (`performance.now()`): так забывается ошибка. */
  healthySince: number | null;
  /** Снять слушателей. */
  off: () => void;
}

type Timer = 'start' | 'pause' | 'tail' | 'hold' | 'feed' | 'clock' | 'resync' | 'retry';

const IDLE: MusicPlayerState = {
  mode: 'idle',
  buffering: false,
  fallback: null,
  needsGesture: false,
  driftMs: null,
  driftAvgMs: null,
  stalls: 0,
  aheadS: 0,
};

/** Те же ли часы: сравнивается расписание, а не ревизия и не адрес — адрес с пропуском меняется раз в час. */
function sameTiming(a: MusicClock | null, b: MusicClock | null): boolean {
  if (!a || !b) return a === b;
  return (
    a.trackId === b.trackId && a.position === b.position && a.anchor === b.anchor && a.paused === b.paused
  );
}

const clamp = (value: number, low: number, high: number) => Math.min(high, Math.max(low, value));
const finite = (value: unknown) => (typeof value === 'number' && Number.isFinite(value) ? value : 0);
const round = (value: number) => Math.round(value * 10) / 10;

export class MusicPlayer {
  readonly state = new Store<MusicPlayerState>(IDLE);

  private clock: MusicClock | null = null;
  private enabled = false;
  private disposed = false;

  /** Текущий трек, подгруженный следующий и доигрывающий хвост прежнего. */
  private current: Deck | null = null;
  private preload: Deck | null = null;
  private tail: Deck | null = null;
  /** Когда хвост замолкнет (`performance.now()`). */
  private tailUntil = 0;
  /** Элемент, у которого спросили о формате: станет первым треком. */
  private spare: HTMLAudioElement | null = null;
  private gain: GainNode | null = null;
  private gainValue = 1;

  /** Дорожка бота заглушена ради нас: от первого `play()` до освобождения последнего элемента. */
  private local = false;
  private reason: FallbackReason | null = null;
  /** Что в последний раз сказано наружу; вначале бот звучит, причины нет. */
  private emitted = 'live:';

  /** Откат до конца встречи. */
  private banned: FallbackReason | null = null;
  /** Откат до жеста. */
  private blocked = false;
  /** Идёт обработчик жеста (`retry`): `play()` разрешён только сейчас. */
  private gesture = false;
  /** Откат до конца этого трека. */
  private skip: { trackId: string; reason: FallbackReason } | null = null;
  /** Откатов до конца трека за встречу — по причинам. */
  private fallbacks = { stalled: 0, format: 0 };
  private flac: boolean | null = null;
  private preloadFailed: string | null = null;

  private feedLost = false;
  /** После сна лента ещё не ответила заново: «играет» в её последнем состоянии могло устареть. */
  private stale = false;
  private staleRun = 0;
  /** Часам службы веры нет до конца сверки. */
  private suspect = false;
  /** Сверка идёт: ответа ещё нет. */
  private resyncing = false;
  private resyncRun = 0;
  private lastWall: number | null = null;
  private lastMono = 0;

  private tickTimer: ReturnType<typeof setInterval> | null = null;
  private timers: Partial<Record<Timer, ReturnType<typeof setTimeout>>> = {};
  /** С какого момента элемент должен звучать, а общего места не держит. */
  private unhealthySince: number | null = null;
  /** Когда начинались остановки на подгрузку за последнюю `STALL_BURST_MS` (`performance.now()`). */
  private stallTimes: number[] = [];

  private seekCost = SEEK_COST_S;
  private playDelay = 0;
  private driftAvg: number | null = null;
  private window: number[] = [];
  private reportedStalls = 0;
  private seen: 'local' | 'live' | null = null;
  private seenFallback: FallbackReason | null = null;

  constructor(private deps: MusicPlayerDeps) {}

  /**
   * Часы музыки из состояния службы. `enabled: false` — музыка выключена: остановка и освобождение сразу.
   * `clock: null` при включённой музыке — трека нет или служба перезапускается: у самого конца файла трек
   * доигрывает, иначе элемент ждёт часы на паузе `CLOCK_HOLD_MS` и только потом освобождается.
   */
  apply(clock: MusicClock | null, enabled: boolean = clock !== null): void {
    if (this.disposed) return;
    let slept = false;
    if (enabled) {
      slept = this.watchClocks();
      // Сомнение пережило выключение музыки, а повтор сверки — нет: сверка сейчас же.
      if (this.suspect && !this.resyncing && this.timers.resync === undefined) this.distrust();
    }
    // Проснулись, а лента ещё не ответила заново: и по тому же расписанию файл звучать не должен.
    const same = !(slept && this.stale) && enabled && this.enabled && sameTiming(this.clock, clock);
    this.clock = enabled ? clock : null;
    this.enabled = enabled;
    this.reconcile(same);
  }

  /** Громкость музыки: личный ползунок участника поверх общей (`musicGain`). */
  setGain(value: number): void {
    if (this.disposed) return;
    this.gainValue = Number.isFinite(value) && value > 0 ? value : 0;
    const gain = this.gain;
    const context = this.deps.context;
    if (!gain || !context) return;
    const sounding = this.tail !== null || (this.current !== null && !this.current.el.paused);
    if (sounding) gain.gain.setTargetAtTime(this.gainValue, context.currentTime, GAIN_SMOOTH_S);
    else {
      gain.gain.cancelScheduledValues(context.currentTime);
      gain.gain.value = this.gainValue;
    }
  }

  /**
   * Жива ли лента состояния. Молчит дольше `FEED_LOST_MS` — живая дорожка бота (`feed`): без ленты плеер не
   * узнает ни о паузе, ни о выключении музыки, а бот узнает — и молчать при заглушённом боте незачем. Вернулась —
   * снова с устройства, с общего места.
   */
  setFeedAlive(alive: boolean): void {
    if (this.disposed) return;
    if (!alive) {
      if (!this.enabled || this.feedLost || this.timers.feed) return;
      this.after('feed', FEED_LOST_MS, () => {
        this.feedLost = true;
        this.goLive('feed', this.clock);
      });
      return;
    }
    this.cancel('feed');
    if (!this.feedLost) return;
    this.feedLost = false;
    this.patch({ buffering: false });
    this.reconcile();
  }

  /**
   * После жеста человека: снять отказ автозапуска и начать заново. Без отказа ничего не делает. Зовётся из
   * обработчика жеста: Safari разрешает звук элементу, только если `play()` позвали внутри жеста, — поэтому
   * `play()` здесь же: пора звучать — сразу, не дожидаясь данных; общий момент впереди — `play()` и тут же
   * `pause()` (если данных у элемента ещё нет), а звук — по таймеру.
   */
  retry(): void {
    if (this.disposed || !this.blocked) return;
    this.blocked = false;
    this.gesture = true;
    try {
      this.reconcile();
    } finally {
      this.gesture = false;
    }
    const deck = this.current;
    if (deck && !deck.started) this.unlock(deck);
  }

  /** Сводка за окно с прошлого вызова; `null` — музыки в окне не было. */
  report(): MusicReport | null {
    const { mode, fallback, stalls } = this.state.get();
    const kind = mode === 'idle' ? this.seen : mode;
    const why = mode === 'idle' ? this.seenFallback : fallback;
    const drifts = [...this.window].sort((a, b) => a - b);
    const fresh = stalls - this.reportedStalls;
    this.window = [];
    this.reportedStalls = stalls;
    this.seen = mode === 'idle' ? null : mode;
    this.seenFallback = fallback;
    if (!kind) return null;
    const report: MusicReport = { mode: kind, stalls: fresh };
    if (drifts.length) {
      const middle = drifts.length >> 1;
      const median = drifts.length % 2 ? drifts[middle]! : (drifts[middle - 1]! + drifts[middle]!) / 2;
      report.driftMs = Math.round(median);
    }
    if (why) report.fallback = why;
    return report;
  }

  /** Конец встречи: звук остановлен, элементы освобождены, таймеров и слушателей не остаётся. */
  dispose(): void {
    if (this.disposed) return;
    this.enabled = false;
    this.clock = null;
    this.shutdown();
    try {
      this.gain?.disconnect();
    } catch {
      /* Контекст уже закрыт. */
    }
    this.gain = null;
    this.spare = null;
    this.disposed = true;
  }

  // ───────────────────────────── расписание ─────────────────────────────

  /** Привести элементы к тому, что велят часы. `same` — расписание то же, что в прошлый раз. */
  private reconcile(same = false): void {
    const clock = this.clock;
    this.cancel('clock');
    if (!this.enabled) return this.shutdown();
    if (!clock) return this.withoutClock();
    const reason = this.gate(clock);
    if (reason) return this.goLive(reason, clock);
    this.reason = null;
    let deck = this.current;
    if (deck && deck.trackId === clock.trackId) {
      this.cancel('hold');
      deck.draining = false;
      deck.url = clock.url ?? deck.url;
      this.tendPreload();
      // То же расписание повторно (каждый ответ ленты) — элемент не трогаем: он уже делает что велено.
      if (!same) this.schedule(deck, clock);
    } else {
      this.cancel('hold');
      deck = this.switchTo(clock);
      if (!deck) return this.fail('unsupported');
      this.schedule(deck, clock);
    }
    this.publish();
  }

  /** Можно ли играть этот трек локально; иначе — причина живой дорожки. */
  private gate(clock: MusicClock): FallbackReason | null {
    if (this.banned) return this.banned;
    // Ответ, пришедший без живой ленты (то же состояние повторно), файл не возвращает: о паузе мы бы не узнали.
    if (this.feedLost) return 'feed';
    if (!this.deps.context) return (this.banned = 'unsupported');
    if (!clock.url) return 'no-url';
    if (this.flac === null) {
      const probe = this.createAudio();
      this.flac = probe.canPlayType('audio/flac') !== '';
      if (this.flac) this.spare = probe;
    }
    if (!this.flac) return (this.banned = 'unsupported');
    // После сна машины новый трек по непроверенным часам не начинаем: он начался бы не с того места.
    if (this.deps.serverNow() === null) return 'clock';
    if (this.suspect && this.current?.trackId !== clock.trackId) return 'clock';
    // После сна новый трек ждёт свежего ответа ленты: «играет» могло устареть.
    if (this.stale && this.current?.trackId !== clock.trackId) return 'feed';
    if (this.blocked) return 'blocked';
    if (this.skip && this.skip.trackId !== clock.trackId) this.skip = null;
    if (this.skip) return this.skip.reason;
    return null;
  }

  /**
   * Что элементу делать по этим часам. Правило старта одно на всех слушателей: до `anchor` элемент стоит
   * на `position` (начало успевает загрузиться), `play()` — по таймеру с поправкой на путь звука до
   * динамика. Паузу тоже назначают на общий момент: до него трек доигрывает.
   */
  private schedule(deck: Deck, clock: MusicClock): void {
    this.cancel('start');
    this.cancel('pause');
    // Ждёт повтора после ошибки — повтор и решит, по последним часам.
    if (this.timers.retry !== undefined) return;
    if (this.suspect || this.stale) return this.doubt(deck, clock);
    const now = this.deps.serverNow();
    if (now === null) return this.goLive('clock', clock);
    const el = deck.el;
    const latency = this.latency();
    if (clock.paused) {
      deck.finishing = false;
      deck.awaiting = false;
      const wait = clock.anchor - now - latency * 1000;
      // Хвост прежнего трека замолкает не позже паузы.
      this.cutTail(wait);
      if (deck.started && !el.paused && wait > 0)
        this.after('pause', wait, () => this.park(deck, clock.position));
      else this.park(deck, clock.position);
      return;
    }
    // Играет и уже в фазе новых часов (издатель перезапустился, перемотка на то же место) — не прерываем.
    if (
      deck.started &&
      !el.paused &&
      !el.ended &&
      Math.abs(el.currentTime - latency - expectedPosition(clock, now)) <= SYNC_SEEK_S
    ) {
      deck.finishing = false;
      return;
    }
    const wait = clock.anchor - now - (latency + this.playDelay) * 1000;
    if (wait <= 0) return this.begin();
    // Повтор трека у самого конца файла: хвост доигрывает, в общий момент элемент уйдёт на новое место.
    if (this.isTail(deck)) deck.finishing = true;
    else this.park(deck, clock.position);
    this.after('start', wait, () => this.begin());
  }

  /**
   * Расписание при часах под сомнением (сон машины): общий момент по ним мог уехать на минуты — таймеров нет,
   * но и ждать сверки нельзя: она может не удаваться сколько угодно. Пауза — сразу: её место от часов не
   * зависит, а наступит она раньше общего момента не больше чем на упреждение паузы у службы. Звучащий элемент
   * звучит дальше; не звучащий уступает дорожке бота, пока удачная сверка не пересчитает расписание.
   *
   * Пока лента после сна не ответила заново (`stale`), не звучит и звучащий: «играет» могло устареть — во сне
   * музыку могли поставить на паузу. Звучит бот: издатель о паузе знает.
   */
  private doubt(deck: Deck, clock: MusicClock): void {
    if (clock.paused) {
      this.cutTail(0);
      return this.park(deck, clock.position);
    }
    if (this.stale) return this.goLive('feed', clock);
    const el = deck.el;
    // Повтор трека у конца ждёт таймера старта, а его нет: доиграв, элемент встал бы молча.
    if (deck.started && !deck.finishing && !el.paused && !el.ended) return;
    this.goLive('clock', clock);
  }

  /**
   * Общий момент настал (или мы пришли позже него): захват дорожки бота, затем первый звук. Если к этому
   * моменту у элемента нет данных, а бот ещё звучит, — захват откладывается до готовности: человек
   * слушает живую дорожку, а не тишину.
   */
  private begin(): void {
    const deck = this.current;
    const clock = this.clock;
    if (!deck || !clock || clock.paused || this.feedLost) return;
    // Часам веры нет (таймер ставили до сна) — старт решит удачная сверка, а после сна — и свежий ответ ленты;
    // бот заглушён — пока звучит он.
    if (this.suspect || this.stale) {
      if (this.local) this.goLive(this.stale ? 'feed' : 'clock', clock);
      return;
    }
    const now = this.deps.serverNow();
    if (now === null) return this.goLive('clock', clock);
    const el = deck.el;
    const expected = expectedPosition(clock, now);
    deck.finishing = false;
    if (Number.isFinite(el.duration) && expected >= el.duration) {
      // По часам трек уже кончился: ждём следующего, издатель сообщит о конце.
      return;
    }
    const sounds = expected + this.latency();
    const goal = Math.max(0, sounds + this.playDelay);
    // В жесте ждать данных нельзя: разрешение на звук кончится вместе с ним.
    if (!this.local && el.readyState < HAVE_FUTURE_DATA && !this.gesture) {
      if (!deck.awaiting) {
        deck.awaiting = true;
        if (Math.abs(el.currentTime - goal) > START_SLACK_S) this.seek(deck, goal + this.seekCost);
      }
      return;
    }
    deck.awaiting = false;
    // Ожидание данных кончилось — сторож считает «не звучит» заново, от первого звука.
    this.unhealthySince = null;
    this.endTail();
    if (!this.local) {
      this.local = true;
      this.publish();
      if (this.current !== deck || this.clock !== clock) return;
    }
    deck.started = true;
    if (!el.paused) {
      this.seek(deck, Math.max(0, sounds + this.seekCost));
      return;
    }
    if (Math.abs(el.currentTime - goal) > START_SLACK_S) this.seek(deck, goal + this.seekCost);
    this.play(deck);
  }

  /** Музыка включена, а часов нет: трека нет либо служба перезапускается. */
  private withoutClock(): void {
    this.cancel('start');
    this.cancel('pause');
    this.dropPreload();
    this.reason = null;
    const deck = this.current;
    if (!deck) {
      if (!this.tail) this.local = false;
      return this.publish();
    }
    if (deck.draining || this.timers.hold !== undefined) return;
    if (this.isTail(deck)) {
      deck.draining = true;
      deck.finishing = false;
      this.after('hold', (deck.el.duration - deck.el.currentTime + 0.5) * 1000, () => this.dropCurrent());
    } else {
      // Удержание — тишина: замолкает и хвост прежнего трека.
      this.endTail();
      this.halt(deck);
      this.after('hold', CLOCK_HOLD_MS, () => this.dropCurrent());
    }
    this.publish();
  }

  /**
   * Локально этот трек не играем. Хвост прежнего трека доигрывает, и только потом возвращается бот. Часов нет
   * (лента замолчала при удержании) — элемент освобождается.
   */
  private goLive(reason: FallbackReason, clock: MusicClock | null): void {
    this.cancel('start');
    this.cancel('pause');
    this.cancel('hold');
    this.cancel('retry');
    const deck = this.current;
    this.current = null;
    if (deck) {
      if (clock && deck.trackId !== clock.trackId && this.isTail(deck)) this.keepTail(deck, clock);
      else this.release(deck);
    }
    this.dropPreload();
    this.stopTick();
    this.reason = reason;
    if (!this.tail) this.local = false;
    if (reason === 'clock') this.after('clock', CLOCK_WAIT_MS, () => this.reconcile());
    this.publish();
  }

  /**
   * Отказ посреди работы: всё остановить и освободить, затем вернуть дорожку бота. Загрузка не успевает
   * (`stalled`) или файл не играется (`format`) — до конца этого трека; второй такой откат за встречу —
   * до её конца.
   */
  private fail(reason: FallbackReason): void {
    if (reason === 'unsupported') this.banned = reason;
    if (reason === 'blocked') this.blocked = true;
    if (reason === 'stalled') this.stallTimes = [];
    if (reason === 'stalled' || reason === 'format') {
      const max = reason === 'stalled' ? MAX_STALL_FALLBACKS : MAX_FORMAT_FALLBACKS;
      const trackId = this.current?.trackId ?? this.clock?.trackId ?? null;
      if (++this.fallbacks[reason] >= max) this.banned = reason;
      else if (trackId !== null) this.skip = { trackId, reason };
    }
    this.releaseAll();
    this.reason = reason;
    this.local = false;
    this.publish();
  }

  /**
   * Музыку выключили: всё освободить, таймеров не оставить. Сомнение в часах машины остаётся: включат снова —
   * сначала сверка (`apply`).
   */
  private shutdown(): void {
    this.releaseAll();
    for (const name of Object.keys(this.timers) as Timer[]) this.cancel(name);
    this.feedLost = false;
    this.reason = null;
    this.local = false;
    this.publish();
  }

  // ───────────────────────────── цикл ─────────────────────────────

  private tick = (): void => {
    const deck = this.current;
    if (!deck) return;
    // Проснулись, а лента ещё не ответила заново: звучащий файл замолкает сейчас, а не с её ответом.
    if (this.watchClocks() && this.stale) return this.reconcile();
    this.tendPreload();
    // Состояние за такт меняется одним обновлением: подписчики не перерисовываются дважды.
    const update: Partial<MusicPlayerState> = { aheadS: this.ahead(deck.el) };
    this.step(deck, update);
    if (deck === this.current) this.patch(update);
  };

  /** Такт текущего элемента; что изменить в состоянии — дописывает в `update`. */
  private step(deck: Deck, update: Partial<MusicPlayerState>): void {
    const el = deck.el;
    const clock = this.clock;
    if (!clock || clock.paused || this.feedLost || deck.draining || deck.finishing) {
      this.unhealthySince = null;
      return;
    }
    const now = this.deps.serverNow();
    if (now === null) return this.goLive('clock', clock);
    const expected = expectedPosition(clock, now);
    // По часам трек кончился: ждём следующего, издатель сообщит о конце. Ждать данных уже незачем.
    if (Number.isFinite(el.duration) && expected >= el.duration) {
      this.unhealthySince = null;
      return;
    }
    if (deck.awaiting) {
      if (el.readyState >= HAVE_FUTURE_DATA) this.begin();
      else this.watchdog();
      return;
    }
    if (!deck.started) return;
    if (el.ended) {
      this.unhealthySince = null;
      return;
    }
    // После перемотки место элемента устарело: решений нет, пока она не кончится.
    if (deck.seekAt !== null) {
      if (el.seeking) return this.watchdog();
      deck.seekAt = null;
    }
    // Данных нет: ждём их на месте — новая перемотка только сбросила бы начатую загрузку.
    if (!el.paused && el.readyState < HAVE_FUTURE_DATA) return this.watchdog();
    // Часам веры нет: ни перемоток, ни подстройки — и прежняя скорость не уводит место на 2 % в секунду.
    if (this.suspect) {
      // Элемент встал сам (система забрала звук): поставить его на место не по чему — звучит бот.
      if (el.paused) return this.goLive('clock', clock);
      if (el.playbackRate !== 1) el.playbackRate = 1;
      return;
    }
    update.buffering = false;
    const latency = this.latency();
    const action = planSync({
      expected,
      currentTime: el.currentTime,
      outputLatency: latency,
      playing: !el.paused,
      seekCost: this.seekCost,
    });
    if (action.kind === 'seek') {
      el.playbackRate = 1;
      this.driftAvg = null;
      this.seek(deck, action.to);
      if (el.paused) this.play(deck);
      return this.watchdog();
    }
    el.playbackRate = action.kind === 'rate' ? action.rate : 1;
    this.unhealthySince = null;
    if (deck.retried) {
      const mono = performance.now();
      deck.healthySince ??= mono;
      if (mono - deck.healthySince >= RETRY_FORGET_MS) deck.retried = false;
    }
    const drift = (el.currentTime - expected - latency) * 1000;
    this.driftAvg = this.driftAvg === null ? drift : this.driftAvg + (drift - this.driftAvg) * DRIFT_BLEND;
    this.window.push(Math.abs(drift));
    if (this.window.length > WINDOW) this.window.shift();
    update.driftMs = round(drift);
    update.driftAvgMs = round(this.driftAvg);
  }

  /** Должен звучать на общем месте, а не звучит: десять секунд подряд — откат. */
  private watchdog(): void {
    if (this.current) this.current.healthySince = null;
    const mono = performance.now();
    if (this.unhealthySince === null) this.unhealthySince = mono;
    else if (mono - this.unhealthySince >= STALL_FALLBACK_MS) this.fail('stalled');
  }

  /**
   * Сон машины: монотонные часы, по которым считается время службы, во сне могут стоять, а системные
   * идут. Разошлись — смещению веры нет: сверка сейчас же, и до её конца ни перемоток, ни подстройки. Ленте
   * тоже: она спрашивает службу заново (`awaitFeed`). Ответ — был ли сон.
   */
  private watchClocks(): boolean {
    const wall = Date.now();
    const mono = performance.now();
    const jumped =
      this.lastWall !== null && Math.abs(wall - this.lastWall - (mono - this.lastMono)) > CLOCK_JUMP_MS;
    this.lastWall = wall;
    this.lastMono = mono;
    if (!jumped) return false;
    this.awaitFeed();
    this.distrust();
    return true;
  }

  /**
   * После сна: запрос ленты, начатый до сна, мог повиснуть на мёртвом соединении до своего срока (25 с), а её
   * последнее состояние — «играет», хотя во сне музыку могли поставить на паузу. Лента спрашивает службу сейчас
   * (`refreshFeed`); до её ответа файл не звучит (`doubt`): пауза — на месте паузы, иначе — бот. Ответ
   * исполняется уже после того, как его состояние пришло в `apply`, — и расписание пересчитывается по нему.
   */
  private awaitFeed(): void {
    const fresh = this.deps.refreshFeed?.() ?? null;
    if (!fresh) return;
    this.stale = true;
    const run = ++this.staleRun;
    void fresh
      .then(
        (ok) => ok,
        () => false,
      )
      .then((ok) => {
        if (this.disposed || run !== this.staleRun || !ok) return;
        this.stale = false;
        this.reconcile();
      });
  }

  private distrust(): void {
    const resync = this.deps.resync;
    if (!resync) return;
    this.suspect = true;
    this.cancel('resync');
    this.resyncing = true;
    const run = ++this.resyncRun;
    void resync()
      .then(
        (ok) => ok,
        () => false,
      )
      .then((ok) => {
        if (this.disposed || run !== this.resyncRun) return;
        this.resyncing = false;
        if (!ok) {
          // Музыка выключена — таймеров не держим: повтор при включении.
          if (this.enabled) this.after('resync', RESYNC_RETRY_MS, () => this.distrust());
          return;
        }
        this.suspect = false;
        // При непроверенных часах решения были временными (пауза, бот), а принятое до сна устарело: заново.
        this.reconcile();
      });
  }

  // ───────────────────────────── элементы ─────────────────────────────

  /** Смена трека: прежний освобождается (хвост доигрывает), подгруженный становится текущим. */
  private switchTo(clock: MusicClock): Deck | null {
    const old = this.current;
    this.current = null;
    this.cancel('retry');
    if (old) {
      if (this.isTail(old)) this.keepTail(old, clock);
      else this.release(old);
    }
    this.unhealthySince = null;
    // Частые остановки — свойство канала к этому файлу: у нового трека счёт свой.
    this.stallTimes = [];
    this.driftAvg = null;
    this.patch({ buffering: false, driftMs: null, driftAvgMs: null, aheadS: 0 });
    if (this.preload && this.preload.trackId === clock.trackId) {
      this.current = this.preload;
      this.preload = null;
    } else this.current = this.makeDeck(clock.trackId, clock.url!);
    if (!this.current) return null;
    this.tendPreload();
    this.tickTimer ??= setInterval(this.tick, SYNC_TICK_MS);
    return this.current;
  }

  private makeDeck(trackId: string, url: string): Deck | null {
    const context = this.deps.context;
    if (!context) return null;
    const el = this.spare ?? this.createAudio();
    this.spare = null;
    let node: AudioNode;
    try {
      if (!this.gain) {
        const gain = context.createGain();
        gain.gain.value = this.gainValue;
        gain.connect(this.deps.output ?? context.destination);
        this.gain = gain;
      }
      el.preload = 'auto';
      // Подстройка скоростью — со сдвигом тона: растяжение с сохранением тона на музыке слышно.
      const pitch = el as HTMLAudioElement & { webkitPreservesPitch?: boolean; mozPreservesPitch?: boolean };
      pitch.preservesPitch = false;
      pitch.webkitPreservesPitch = false;
      pitch.mozPreservesPitch = false;
      el.src = url;
      node = context.createMediaElementSource(el);
      node.connect(this.gain);
    } catch {
      // Адрес мог быть уже присвоен — загрузку прервать, а не только снять адрес.
      try {
        el.removeAttribute('src');
        el.load();
      } catch {
        /* Элемент непригоден — освобождать нечего. */
      }
      return null;
    }
    const offs: (() => void)[] = [];
    const deck: Deck = {
      el,
      node,
      trackId,
      url,
      retried: false,
      attempt: 0,
      started: false,
      played: false,
      awaiting: false,
      finishing: false,
      draining: false,
      seekAt: null,
      playAt: null,
      healthySince: null,
      off: () => offs.forEach((off) => off()),
    };
    const on = (type: string, handler: () => void) => {
      el.addEventListener(type, handler);
      offs.push(() => el.removeEventListener(type, handler));
    };
    on('seeked', () => {
      if (deck.seekAt === null) return;
      const cost = clamp((performance.now() - deck.seekAt) / 1000, 0, 1);
      this.seekCost += (cost - this.seekCost) * BLEND;
      deck.seekAt = null;
    });
    on('playing', () => {
      deck.played = true;
      if (deck.playAt !== null) {
        const delay = clamp((performance.now() - deck.playAt) / 1000, 0, 0.5);
        this.playDelay += (delay - this.playDelay) * BLEND;
        deck.playAt = null;
      }
      // Звук пошёл после подгрузки с того места, где встал: на общее место сразу, а не на ближайшем такте.
      if (deck === this.current && deck.started) this.tick();
    });
    on('canplay', () => {
      if (deck === this.current && deck.awaiting) this.begin();
    });
    on('waiting', () => this.starved(deck));
    // `stalled` браузер шлёт и при полном запасе (сеть молчит, а играть есть что) — это не остановка.
    on('stalled', () => {
      if (el.readyState < HAVE_FUTURE_DATA) this.starved(deck);
    });
    on('error', () => this.failed(deck));
    on('ended', () => this.finished(deck));
    return deck;
  }

  /** Остановка на подгрузку: считается раз на эпизод; ожидание после нашей же перемотки — тот же эпизод. */
  private starved(deck: Deck): void {
    const clock = this.clock;
    if (deck !== this.current || !deck.started || !clock || clock.paused) return;
    if (this.feedLost || deck.draining || deck.finishing) return;
    const state = this.state.get();
    if (state.buffering) return;
    const mono = performance.now();
    if (this.unhealthySince === null) this.unhealthySince = mono;
    const fresh = deck.seekAt === null;
    this.patch({ buffering: true, stalls: state.stalls + (fresh ? 1 : 0) });
    // Звука ещё не было — это подгрузка начала (быстрое переключение треков), а не медленный канал.
    if (!fresh || !deck.played) return;
    // Короткие остановки часто — канал не успевает за файлом, и так будет дальше: откат.
    this.stallTimes = this.stallTimes.filter((at) => mono - at < STALL_BURST_MS);
    this.stallTimes.push(mono);
    if (this.stallTimes.length >= STALL_BURST) this.fail('stalled');
  }

  private failed(deck: Deck): void {
    if (deck === this.preload) {
      this.preloadFailed = deck.trackId;
      return this.dropPreload();
    }
    if (deck === this.tail) return this.endTail();
    // Повтор уже назначен — это сигнал того же сбоя.
    if (deck !== this.current || this.timers.retry !== undefined) return;
    const clock = this.clock;
    const network = deck.el.error?.code === MEDIA_ERR_NETWORK;
    if (deck.retried || !clock || clock.trackId !== deck.trackId)
      return this.fail(network ? 'stalled' : 'format');
    // Одна повторная попытка — через секунду и со свежим адресом: пропуск в прежнем мог истечь, служба —
    // перезапускаться. До неё элемент молчит на месте, дорожка бота не возвращается.
    deck.retried = true;
    deck.attempt++;
    this.cancel('start');
    this.cancel('pause');
    this.halt(deck);
    this.after('retry', RETRY_DELAY_MS, () => this.reload(deck));
  }

  /** Повтор после ошибки: адрес из последних часов, загрузка заново, место — по последним часам. */
  private reload(deck: Deck): void {
    if (deck !== this.current) return;
    deck.seekAt = null;
    deck.el.src = deck.url;
    deck.el.load();
    const clock = this.clock;
    if (clock && clock.trackId === deck.trackId) this.schedule(deck, clock);
  }

  private finished(deck: Deck): void {
    if (deck === this.tail) return this.endTail();
    if (deck !== this.current) return;
    if (deck.draining) return this.dropCurrent();
    if (deck.finishing && this.clock) this.park(deck, this.clock.position);
  }

  private play(deck: Deck): void {
    const el = deck.el;
    deck.playAt = el.readyState >= HAVE_FUTURE_DATA ? performance.now() : null;
    const attempt = deck.attempt;
    const refused = (error: unknown) => {
      if (deck !== this.current || deck.attempt !== attempt) return;
      const name = (error as { name?: unknown } | null)?.name;
      // `AbortError` — `play()` прервала наша же пауза; не отказ.
      if (name === 'AbortError') return;
      if (name === 'NotAllowedError') return this.fail('blocked');
      this.failed(deck);
    };
    try {
      void el.play()?.catch(refused);
    } catch (error) {
      refused(error);
    }
  }

  /**
   * Разблокировать элемент в жесте, не издав звука: `play()` и сразу `pause()`. Отказ промиса (`AbortError`
   * от нашей же паузы) не ошибка; разрешения не дали — старт по таймеру получит отказ и вернёт `blocked`.
   * У элемента с данными пары нет: звука до `onMode('local')` не должно быть и тогда, когда элемент не свежий.
   */
  private unlock(deck: Deck): void {
    const el = deck.el;
    if (el.readyState >= HAVE_CURRENT_DATA) return;
    try {
      void el.play()?.catch(() => undefined);
      el.pause();
    } catch {
      /* См. выше: решит старт по таймеру. */
    }
  }

  private seek(deck: Deck, to: number): void {
    deck.seekAt = performance.now();
    deck.el.currentTime = to;
    // Элемент без метаданных перемотку не начинает (запоминает место старта) — `seeked` не придёт.
    if (!deck.el.seeking) deck.seekAt = null;
  }

  /** Замолчать, оставаясь загруженным. */
  private halt(deck: Deck): void {
    const el = deck.el;
    if (!el.paused) el.pause();
    el.playbackRate = 1;
    deck.started = false;
    deck.awaiting = false;
    deck.finishing = false;
    deck.healthySince = null;
    this.unhealthySince = null;
  }

  /** Встать на место и ждать: пауза, ожидание общего момента. */
  private park(deck: Deck, position: number): void {
    this.halt(deck);
    if (deck.el.currentTime !== position) this.seek(deck, position);
    this.patch({ buffering: false });
  }

  /** Доигрывает ли элемент последние секунды файла. */
  private isTail(deck: Deck): boolean {
    const el = deck.el;
    const left = el.duration - el.currentTime;
    return deck.started && !el.paused && !el.ended && Number.isFinite(left) && left <= TAIL_GRACE_S;
  }

  /** Прежний трек доигрывает хвост — но не дольше нового общего момента и не дольше самого себя. */
  private keepTail(deck: Deck, clock: MusicClock): void {
    this.endTail();
    this.tail = deck;
    const now = this.deps.serverNow();
    const left = (deck.el.duration - deck.el.currentTime + 0.5) * 1000;
    const until = now === null ? left : clock.anchor - now - this.latency() * 1000;
    this.cutTail(Math.min(left, until));
  }

  /** Хвост замолкает через `ms` — если до сих пор должен был звучать дольше; продлить его нельзя. */
  private cutTail(ms: number): void {
    if (!this.tail) return;
    const at = performance.now() + Math.max(0, ms);
    if (this.timers.tail !== undefined && at >= this.tailUntil) return;
    this.tailUntil = at;
    this.after('tail', ms, () => this.endTail());
  }

  private endTail(): void {
    this.cancel('tail');
    const deck = this.tail;
    if (!deck) return;
    this.tail = null;
    this.release(deck);
    if (!this.current && this.local) {
      this.local = false;
      this.publish();
    }
  }

  private dropCurrent(): void {
    this.cancel('hold');
    this.cancel('retry');
    const deck = this.current;
    if (!deck) return;
    this.current = null;
    this.release(deck);
    this.stopTick();
    if (!this.tail) this.local = false;
    this.publish();
  }

  private dropPreload(): void {
    if (this.preload) this.release(this.preload);
    this.preload = null;
  }

  /** Следующий трек грузится вторым элементом, когда текущему осталось меньше полминуты. */
  private tendPreload(): void {
    const next = this.clock?.next ?? null;
    if (this.preload && this.preload.trackId !== next?.trackId) this.dropPreload();
    const deck = this.current;
    if (!next?.url || !deck || this.preload) return;
    if (next.trackId === deck.trackId || next.trackId === this.preloadFailed) return;
    const left = deck.el.duration - deck.el.currentTime;
    if (!Number.isFinite(left) || left >= PRELOAD_BEFORE_END_S) return;
    this.preload = this.makeDeck(next.trackId, next.url);
    // Не вышло — как ошибка подгруженного: этот трек вторым элементом больше не грузим.
    if (!this.preload) this.preloadFailed = next.trackId;
  }

  private releaseAll(): void {
    this.cancel('start');
    this.cancel('pause');
    this.cancel('hold');
    this.cancel('tail');
    this.cancel('retry');
    for (const deck of [this.current, this.preload, this.tail]) if (deck) this.release(deck);
    this.current = this.preload = this.tail = null;
    this.stopTick();
  }

  private release(deck: Deck): void {
    deck.off();
    const el = deck.el;
    try {
      el.pause();
      el.removeAttribute('src');
      el.load();
    } catch {
      /* Элемент уже непригоден — освобождать нечего. */
    }
    try {
      deck.node.disconnect();
    } catch {
      /* Контекст уже закрыт. */
    }
  }

  private stopTick(): void {
    if (this.tickTimer) clearInterval(this.tickTimer);
    this.tickTimer = null;
    this.unhealthySince = null;
  }

  // ───────────────────────────── мелочи ─────────────────────────────

  private createAudio(): HTMLAudioElement {
    return this.deps.createAudio ? this.deps.createAudio() : new Audio();
  }

  /** Сколько звук идёт от элемента до динамика, с; чего браузер не сообщил — ноль. */
  private latency(): number {
    const context = this.deps.context as { outputLatency?: unknown; baseLatency?: unknown } | null;
    return Math.max(0, finite(context?.outputLatency)) + Math.max(0, finite(context?.baseLatency));
  }

  /** Запас загрузки вперёд от текущего места, с. */
  private ahead(el: HTMLAudioElement): number {
    const at = el.currentTime;
    const ranges = el.buffered;
    for (let i = 0; i < ranges.length; i++)
      if (ranges.start(i) <= at && at <= ranges.end(i)) return round(ranges.end(i) - at);
    return 0;
  }

  private after(name: Timer, ms: number, run: () => void): void {
    this.cancel(name);
    this.timers[name] = setTimeout(
      () => {
        delete this.timers[name];
        run();
      },
      Math.max(0, ms),
    );
  }

  private cancel(name: Timer): void {
    const timer = this.timers[name];
    if (timer === undefined) return;
    clearTimeout(timer);
    delete this.timers[name];
  }

  private patch(part: Partial<MusicPlayerState>): void {
    const state = this.state.get();
    for (const key of Object.keys(part) as (keyof MusicPlayerState)[])
      if (!Object.is(state[key], part[key])) return this.state.set({ ...state, ...part });
  }

  /** Состояние наружу. Порядок жёсткий: элемент уже остановлен и освобождён — только потом `live`. */
  private publish(): void {
    const mode = !this.enabled ? 'idle' : this.local ? 'local' : 'live';
    const fallback = mode === 'live' ? this.reason : null;
    if (mode === 'local' || (mode === 'live' && this.seen !== 'local')) this.seen = mode;
    if (fallback) this.seenFallback = fallback;
    this.patch({
      mode,
      fallback,
      needsGesture: fallback === 'blocked',
      ...(mode === 'local' ? {} : { buffering: false, driftMs: null, driftAvgMs: null, aheadS: 0 }),
    });
    const key = mode === 'local' ? 'local' : `live:${fallback ?? ''}`;
    if (key === this.emitted) return;
    this.emitted = key;
    if (mode === 'local') this.deps.onMode('local');
    else if (fallback) this.deps.onMode('live', fallback);
    else this.deps.onMode('live');
  }
}
