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
  /** Последняя удачная сверка: смещение, оборот выбранной пробы и местное время сверки. */
  readonly state = new Store<{ offset: number; rtt: number; at: number } | null>(null);
  private timer: ReturnType<typeof setTimeout> | null = null;
  /** Номер запуска: `dispose` его меняет, и серия прежнего запуска обрывается на ближайшем ответе. */
  private run = 0;
  private started = false;
  private measuring = false;

  constructor(
    private fetchTime: () => Promise<{ now: number }> = () => servicesApi.time(),
    private local: () => number = () => performance.timeOrigin + performance.now(),
  ) {}

  /** Сверка сразу, затем раз в пять минут и по возврату вкладки. Повторный вызов ничего не делает. */
  start(): void {
    if (this.started) return;
    this.started = true;
    document.addEventListener('visibilitychange', this.onVisibility);
    void this.measure();
  }

  /** Время службы сейчас, мс; `null` — ещё не сверены. */
  now(): number | null {
    const synced = this.state.get();
    return synced ? this.local() + synced.offset : null;
  }

  /** Последнее смещение остаётся: часы можно запустить снова, и до новой сверки они не врут сильнее прежнего. */
  dispose(): void {
    this.started = false;
    this.run++;
    this.measuring = false;
    document.removeEventListener('visibilitychange', this.onVisibility);
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }

  /**
   * Вкладка вернулась: в фоне браузер придерживает таймеры, а после сна компьютера и монотонные часы
   * могли стоять — смещение проверяется сразу.
   */
  private onVisibility = () => {
    if (document.visibilityState === 'visible') void this.measure();
  };

  /**
   * Серия запросов подряд, по одному: параллельные делили бы канал и врали бы оборотом. Неудавшийся
   * запрос — просто нет пробы. Неудачная серия прежнее смещение не стирает: старое точнее никакого.
   */
  private async measure() {
    if (this.measuring) return;
    this.measuring = true;
    const run = this.run;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    const samples: ClockSample[] = [];
    for (let i = 0; i < CLOCK_SAMPLES; i++) {
      const sentAt = this.local();
      try {
        const { now } = await this.fetchTime();
        if (run !== this.run) return;
        samples.push({ sentAt, receivedAt: this.local(), serverNow: now });
      } catch {
        if (run !== this.run) return;
      }
    }
    const picked = pickOffset(samples);
    if (picked) this.state.set({ ...picked, at: this.local() });
    this.measuring = false;
    this.timer = setTimeout(() => void this.measure(), picked ? CLOCK_REFRESH_MS : CLOCK_RETRY_MS);
  }
}
