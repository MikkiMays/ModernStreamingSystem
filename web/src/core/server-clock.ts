import { servicesApi } from './services';
import { Store } from './store';

/**
 * Общие часы: смещение местных часов до часов службы (`GET /services/time`). По ним слушатель держит
 * место в треке (`media/music-sync.ts`), поэтому местное время здесь монотонное — `performance.timeOrigin
 * + performance.now()`, а не `Date.now()`: перевод системных часов посреди встречи музыку не сдвигает.
 */

/** Сколько запросов в одной сверке. */
export const CLOCK_SAMPLES = 7;
/** Проба с оборотом дольше секунды о часах ничего не говорит: середина такого пути — где угодно. */
export const MAX_RTT_MS = 1000;
/** Оценка по одной-двум пробам — случайность: одна застрявшая и была бы «лучшей». */
const MIN_SAMPLES = 3;
/** Повтор сверки: местные и серверные часы расходятся на миллисекунды за минуты. */
export const CLOCK_REFRESH_MS = 300_000;
/** Сверка не удалась — следующая попытка скоро, а не через пять минут. */
export const CLOCK_RETRY_MS = 30_000;
/** Вкладку листают туда-сюда: по её возврату сверка идёт, только если прошлой больше полуминуты. */
export const CLOCK_VISIBLE_MIN_MS = 30_000;
/** Столько свежая оценка держится против новой с заметно худшим оборотом (`rtt > 2·прежний + 10`). */
export const CLOCK_KEEP_MS = 600_000;
/** Системные часы ушли от монотонных больше чем на столько с последней сверки — был сон: смещению веры нет. */
export const CLOCK_SLEEP_MS = 1000;

/** Одна проба; `sentAt` и `receivedAt` — местное время, `serverNow` — ответ службы, всё в мс. */
export interface ClockSample {
  sentAt: number;
  receivedAt: number;
  serverNow: number;
}

/**
 * Смещение по серии проб: берётся проба с наименьшим оборотом — у неё ответ ближе всего к середине пути
 * (`offset = serverNow + rtt/2 − receivedAt`), и застрявшая в сети соседка её не портит. Пробы с оборотом
 * больше `MAX_RTT_MS` и негодные (ответ раньше запроса, не число) не участвуют; годных меньше трёх — `null`.
 */
export function pickOffset(samples: readonly ClockSample[]): { offset: number; rtt: number } | null {
  let best: { offset: number; rtt: number } | null = null;
  let usable = 0;
  for (const { sentAt, receivedAt, serverNow } of samples) {
    const rtt = receivedAt - sentAt;
    if (!Number.isFinite(rtt) || !Number.isFinite(serverNow) || rtt < 0 || rtt > MAX_RTT_MS) continue;
    usable++;
    if (!best || rtt < best.rtt) best = { offset: serverNow + rtt / 2 - receivedAt, rtt };
  }
  return usable < MIN_SAMPLES ? null : best;
}

export class ServerClock {
  /** Последняя принятая оценка: смещение, оборот выбранной пробы и местное время сверки. */
  readonly state = new Store<{ offset: number; rtt: number; at: number } | null>(null);
  /**
   * Служба старше общих часов: на `/services/time` она ответила 404. Повторов нет до нового `start()`,
   * времени нет тоже — музыка у такого слушателя остаётся на живой дорожке.
   */
  readonly unsupported = new Store(false);
  private timer: ReturnType<typeof setTimeout> | null = null;
  /** Номер запуска: `dispose` его меняет, и серия прежнего запуска обрывается на ближайшем ответе. */
  private run = 0;
  private started = false;
  /** Кому нужны часы (`start`). */
  private use: 'player' | 'needle' = 'player';
  /** Идущая серия; ответ — «оценка получена». */
  private series: Promise<boolean> | null = null;
  /** Местное время последней удавшейся серии — и той, чью оценку не приняли. */
  private checkedAt: number | null = null;
  /** Системные часы минус монотонные на последней удавшейся серии: разошлись с тех пор — машина спала. */
  private gap: number | null = null;
  /** Сон замечен, сверка по нему назначена: до удачной серии времени нет, а новых по каждому вопросу не идёт. */
  private asleep = false;

  constructor(
    private fetchTime: () => Promise<{ now: number }> = () => servicesApi.time(),
    private local: () => number = () => performance.timeOrigin + performance.now(),
    private wall: () => number = () => Date.now(),
  ) {}

  /**
   * Сверка сразу, затем раз в пять минут. Повторный вызов ничего не делает.
   *
   * `player` — часы держит плеер с устройства: неудача — повтор через {@link CLOCK_RETRY_MS}, возврат вкладки —
   * сверка. `needle` — часы нужны только игле трека: ей хватает и прежней оценки, а сверяются все люди встречи,
   * поэтому неудача — следующая серия по сроку ({@link CLOCK_REFRESH_MS}), а вкладка серию не будит.
   */
  start(use: 'player' | 'needle' = 'player'): void {
    if (this.started) return;
    this.started = true;
    this.use = use;
    this.unsupported.set(false);
    if (use === 'player') document.addEventListener('visibilitychange', this.onVisibility);
    void this.measure();
  }

  /** Время службы сейчас, мс; `null` — ещё не сверены, у службы часов нет или машина спала после сверки. */
  now(): number | null {
    const synced = this.state.get();
    if (!synced || this.unsupported.get() || this.slept()) return null;
    return this.local() + synced.offset;
  }

  /**
   * Сверься сейчас: плеер зовёт это, заметив, что часы машины разошлись между собой (сон). Ответ —
   * получена ли оценка этой серией; идущая серия второй не начинает и отвечает обоим.
   */
  resync(): Promise<boolean> {
    return this.measure();
  }

  /** Последнее смещение остаётся: часы можно запустить снова, и до новой сверки они не врут сильнее прежнего. */
  dispose(): void {
    this.started = false;
    this.run++;
    this.series = null;
    document.removeEventListener('visibilitychange', this.onVisibility);
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }

  /**
   * Вкладка вернулась: в фоне браузер придерживает таймеры — смещение проверяется сразу, но не чаще
   * раза в полминуты. Сон компьютера этим не ловится (монотонные часы во сне могут стоять, и по ним
   * «только что сверялись») — его замечает плеер и зовёт `resync`.
   */
  private onVisibility = () => {
    if (document.visibilityState !== 'visible') return;
    if (this.checkedAt === null || this.local() - this.checkedAt > CLOCK_VISIBLE_MIN_MS) void this.measure();
  };

  /**
   * Сон машины: монотонные часы, по которым идёт время службы, во сне могут стоять, а системные идут — и время по
   * прежнему смещению отстаёт на весь сон. Плеер с устройства замечает это сам и зовёт `resync`, а у слушателя без
   * него часы держат иглу, и до следующей серии по сроку (пять минут) она стояла бы на месте минутной давности.
   * Разошлись больше {@link CLOCK_SLEEP_MS} — времени нет до удачной серии, а сама серия — одна, сейчас же.
   */
  private slept(): boolean {
    if (this.gap === null || Math.abs(this.wall() - this.local() - this.gap) <= CLOCK_SLEEP_MS) return false;
    if (!this.asleep) {
      this.asleep = true;
      void this.measure();
    }
    return true;
  }

  private measure(): Promise<boolean> {
    if (this.series) return this.series;
    if (!this.started || this.unsupported.get()) return Promise.resolve(false);
    const series: Promise<boolean> = this.sample().finally(() => {
      if (this.series === series) this.series = null;
    });
    this.series = series;
    return series;
  }

  /**
   * Серия запросов подряд, по одному: параллельные делили бы канал и врали бы оборотом. Неудавшийся
   * запрос — просто нет пробы. Неудачная серия прежнее смещение не стирает: старое точнее никакого.
   * Ответ 404 — службы времени у этого сервера нет: серия обрывается, повторов не будет.
   */
  private async sample(): Promise<boolean> {
    const run = this.run;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    let picked: { offset: number; rtt: number } | null = null;
    const gap = this.wall() - this.local();
    try {
      const samples: ClockSample[] = [];
      for (let i = 0; i < CLOCK_SAMPLES; i++) {
        const sentAt = this.local();
        try {
          const { now } = await this.fetchTime();
          if (run !== this.run) return false;
          samples.push({ sentAt, receivedAt: this.local(), serverNow: now });
        } catch (error) {
          if (run !== this.run) return false;
          if (notFound(error)) {
            this.unsupported.set(true);
            return false;
          }
        }
      }
      picked = pickOffset(samples);
      // Уснула посреди серии: смещения проб до сна и после разошлись на весь сон, а оборот пробы через сон по
      // монотонным часам мал — выбор между ними случаен. Не принимается; следующую серию начнёт `now()` (`slept`).
      if (picked && Math.abs(this.wall() - this.local() - gap) > CLOCK_SLEEP_MS) {
        picked = null;
        this.asleep = false;
      }
      if (!picked) return false;
      this.checkedAt = this.local();
      this.gap = this.wall() - this.checkedAt;
      this.asleep = false;
      if (this.supersedes(picked)) this.state.set({ ...picked, at: this.checkedAt });
      return true;
    } finally {
      // И при исключении подписчика: серия закрыта (`measure`), следующая сверка назначена.
      if (run === this.run && !this.unsupported.get())
        this.timer = setTimeout(
          () => void this.measure(),
          picked || this.use === 'needle' ? CLOCK_REFRESH_MS : CLOCK_RETRY_MS,
        );
    }
  }

  /**
   * Заменяет ли новая оценка прежнюю. Погрешность оценки — до половины оборота, поэтому свежую
   * оценку не меняют на заметно более грубую: смещение прыгало бы на десятки миллисекунд от одной
   * медленной серии. Исключение — оценки расходятся сильнее, чем обе могли ошибиться: значит, ушли
   * сами часы (сон машины), и прежняя неверна, какой бы точной ни была.
   */
  private supersedes(next: { offset: number; rtt: number }): boolean {
    const prev = this.state.get();
    if (!prev || this.local() - prev.at >= CLOCK_KEEP_MS) return true;
    if (next.rtt <= 2 * prev.rtt + 10) return true;
    return Math.abs(next.offset - prev.offset) > (next.rtt + prev.rtt) / 2;
  }
}

/** Отказ «такого адреса нет»: так отвечает служба, выпущенная до общих часов. */
function notFound(error: unknown): boolean {
  return typeof error === 'object' && error !== null && (error as { status?: unknown }).status === 404;
}
