import type { MusicApi, MusicState } from './services';
import { Store } from './store';

/**
 * Лента музыки встречи: одно состояние службы на встречу — для локального плеера (`media/music-player.ts`
 * через `MediaSession.applyMusic`) и для экрана (`ui/music/useMusic.ts`).
 *
 * ЗАЧЕМ ВО ВСТРЕЧЕ, А НЕ В REACT. Раньше состояние опрашивал мини-плеер раз в 2 с и только пока был
 * смонтирован. Плееру, который играет файл по общим часам, нужен источник, не зависящий от экрана, — и
 * быстрый: пауза у всех в пределах 100 мс не получается опросом раз в 2 с. Поэтому — долгий опрос
 * (`MusicApi.state` с `after`/`wait`): служба отвечает, как только ревизия стала не той, что мы видели, или
 * через {@link MUSIC_WAIT_S} тем же состоянием.
 *
 * Опрос не рвётся без нужды: отмена запроса не снимает ожидание на службе (оно доживает свой срок), поэтому
 * лента отменяет запрос, только когда она больше не нужна или кончилась встреча.
 */

/** Служба без долгого опроса (постарше): спрашиваем её не чаще, чем прежний опрос мини-плеера. */
export const MUSIC_POLL_MS = 2000;
/** Сколько служба держит долгий опрос (у неё предел — те же 20 с, `playback.WAIT_MAX`). */
export const MUSIC_WAIT_S = 20;
/** Столько подряд нет ни одного ответа (с первой неудачи) — лента не жива (`alive`). */
export const MUSIC_LOST_MS = 15_000;
/**
 * Запросы — не чаще раза за столько (от начала прежнего). Каждая запись службы с новой ревизией отвечает всем
 * ждущим разом, и залп записей (очередь, перестановки) без нижнего предела дал бы залп запросов.
 */
export const MUSIC_GAP_MS = 250;
/** Ответ быстрее этого и без новой ревизии — служба не ждала: долгого опроса у неё нет. */
const FAST_ANSWER_MS = 500;
/** Паузы после неудач подряд: 1, 2, 4, дальше 8 с. Служба, которой плохо, не долбят. */
const RETRY_MS = [1000, 2000, 4000, 8000] as const;

export class MusicFeed {
  /** Последнее подтверждённое службой состояние; `undefined` — ещё ни одного ответа. */
  readonly state = new Store<MusicState | undefined>(undefined);
  /** Последний запрос не удался (отказ, обрыв, срок). */
  readonly failed = new Store(false);
  /**
   * Неудач подряд с последнего ответа. Экран говорит «служба недоступна» не с первой (`ui/music/useMusic.ts`);
   * «повторить» счёт не обнуляет — только ответ или остановка ленты.
   */
  readonly misses = new Store(0);
  /** `false` — с первой неудачи прошло {@link MUSIC_LOST_MS}, а ответа так и нет. */
  readonly alive = new Store(true);

  /** Бот музыки во встрече, и я сам на связи. */
  private present = false;
  /** Экраны, которым состояние нужно и без бота (открытый виджет музыки). */
  private wants = new Set<symbol>();
  /** Номер цикла: остановка его меняет, и ответ прежнего цикла ничего не трогает. */
  private run = 0;
  private running = false;
  /** Запрос в пути и его отмена. */
  private request: AbortController | null = null;
  /** Пауза перед следующим запросом. */
  private timer: ReturnType<typeof setTimeout> | undefined;
  /** Отсчёт до «лента не жива». */
  private lostTimer: ReturnType<typeof setTimeout> | undefined;
  /** Неудач подряд. */
  private failures = 0;
  /** Ждут следующего ответа службы ({@link kick}). */
  private waiters: ((fresh: boolean) => void)[] = [];
  private disposed = false;

  constructor(private api: Pick<MusicApi, 'state'>) {}

  /** Бот музыки во встрече и я на связи: пока да — лента идёт. */
  setPresent(present: boolean): void {
    if (this.disposed) return;
    this.present = present;
    this.sync();
  }

  /** Экран просит состояние и без бота (открытый виджет); ответ — отказ от просьбы. */
  want(token: symbol): () => void {
    if (this.disposed) return () => {};
    this.wants.add(token);
    this.sync();
    return () => {
      this.wants.delete(token);
      this.sync();
    };
  }

  /**
   * Ответ команды: принимается, если ревизия не меньше текущей (равная — тоже: в ней свежий адрес файла).
   * Меньшая — ответ, который обогнал опрос, и он устарел; кроме ответа включения (`enabling`), если лента видела
   * музыку выключенной. Служба забывает выключенную пустую музыку комнаты (уборка) и заводит её заново с ревизии
   * 0, поэтому ответ «включить» бывает меньше, и ждать ленты незачем: экран так и показывал бы «Включить музыку».
   * Ответ любой другой команды сбросом не считается: устаревшая «пауза» перед чужим «выключить» вернула бы на
   * экран плеер, а устаревший «следующий» — прежний трек.
   */
  accept(next: MusicState, { enabling = false }: { enabling?: boolean } = {}): void {
    if (this.disposed) return;
    const current = this.state.get();
    const restarted = enabling && !!current && !current.enabled && next.enabled;
    if (current && next.revision < current.revision && !restarted) return;
    this.state.set(next);
  }

  /**
   * «Повторить»: лента ждёт паузы после неудачи — спросить сейчас. Идущий запрос не трогается: он и так
   * принесёт новое, как только оно будет.
   */
  refresh(): void {
    if (this.disposed || !this.running || this.request) return;
    this.failures = 0;
    void this.poll();
  }

  /**
   * Спросить службу сейчас — после сна машины. Запрос, начатый до сна, мог повиснуть на мёртвом соединении до
   * своего срока (25 с), и всё это время лента говорила бы «играет», хотя во сне музыку могли поставить на паузу.
   * Висящий запрос обрывается, новый идёт с той же ревизией, но без ожидания: служба отвечает сразу. Ответ —
   * `true` со следующим ответом службы, каким бы он ни был (остановленная лента спросит, когда снова понадобится);
   * `false` — встреча кончилась.
   */
  kick(): Promise<boolean> {
    if (this.disposed) return Promise.resolve(false);
    const fresh = new Promise<boolean>((resolve) => this.waiters.push(resolve));
    if (this.running) {
      // Ответ оборванного запроса уже не в счёт — ни состоянием, ни неудачей.
      this.run++;
      this.request?.abort();
      this.request = null;
      void this.poll(true);
    }
    return fresh;
  }

  /** Конец встречи: запрос отменён, таймеров не остаётся, дальше лента не просыпается. */
  dispose(): void {
    if (this.disposed) return;
    this.stop();
    this.disposed = true;
    const waiters = this.waiters;
    this.waiters = [];
    for (const resolve of waiters) resolve(false);
  }

  private sync(): void {
    const needed = this.present || this.wants.size > 0;
    if (needed && !this.running) {
      this.running = true;
      void this.poll();
    } else if (!needed && this.running) this.stop();
  }

  private stop(): void {
    this.running = false;
    this.run++;
    this.request?.abort();
    this.request = null;
    clearTimeout(this.timer);
    this.timer = undefined;
    clearTimeout(this.lostTimer);
    this.lostTimer = undefined;
    // Неудачи остановленной ленты — уже не про службу: снова нужная лента начинает с чистого листа, а экран и
    // плеер не видят «не отвечает» от прошлого раза.
    this.failures = 0;
    this.failed.set(false);
    this.misses.set(0);
    this.alive.set(true);
  }

  /** `now` — ответ нужен сразу, без ожидания смены ревизии ({@link kick}). */
  private async poll(now = false): Promise<void> {
    const run = this.run;
    clearTimeout(this.timer);
    this.timer = undefined;
    const known = this.state.get();
    const after = known?.revision ?? 0;
    // Состояния ещё нет — ответ нужен сразу; дальше — ждать смены ревизии.
    const seconds = known && !now ? MUSIC_WAIT_S : 0;
    const request = new AbortController();
    this.request = request;
    // Время ответа — по монотонным часам: перевод системных посреди запроса паузу до следующего не меняет.
    const startedAt = performance.now();
    let answer: MusicState | null = null;
    try {
      answer = await this.api.state({ after, seconds, signal: request.signal });
    } catch {
      // Неудача — ниже, вместе с ответом: исключение подписчика неудачей запроса не считается.
    } finally {
      if (this.request === request) this.request = null;
    }
    if (run !== this.run) return;
    const elapsed = performance.now() - startedAt;
    let pause: number;
    if (answer) {
      // Служба постарше (без `clock`) параметров опроса не знает и отвечает сразу: не чаще прежнего опроса. Ответ
      // на вопрос без ожидания быстр у любой службы — о ней он ничего не говорит.
      const waited =
        'clock' in answer && (seconds === 0 || elapsed >= FAST_ANSWER_MS || answer.revision !== after);
      pause = Math.max(0, (waited ? MUSIC_GAP_MS : MUSIC_POLL_MS) - elapsed);
    } else pause = RETRY_MS[Math.min(this.failures + 1, RETRY_MS.length) - 1]!;
    // Исключение подписчика — ошибка приложения: уходит наружу, но следующий запрос назначен и ответ остаётся
    // ответом. Иначе одна ошибка плеера навсегда оставила бы встречу без состояния музыки.
    try {
      if (answer) {
        // Промисы `kick` исполнятся после оповещений ниже: ждавший (плеер) увидит уже новое состояние.
        this.answered();
        try {
          this.take(answer, after);
        } finally {
          this.succeeded();
        }
      } else this.failedOnce();
    } finally {
      // Подписчик ответа или неудачи мог синхронно остановить ленту (`setPresent(false)`, `dispose`).
      if (run === this.run) this.next(pause);
    }
  }

  private next(pause: number): void {
    if (pause > 0)
      this.timer = setTimeout(() => {
        this.timer = undefined;
        void this.poll();
      }, pause);
    else void this.poll();
  }

  /**
   * Ответ опроса. Ревизия ниже `after` этого запроса — служба начала счёт заново (перезапуск, комнату
   * забыли): принимается. Иначе ниже текущей — ответ команды обогнал опрос: устарел.
   */
  private take(answer: MusicState, after: number): void {
    const current = this.state.get();
    if (current && answer.revision < current.revision && answer.revision >= after) return;
    this.state.set(answer);
  }

  private succeeded(): void {
    this.failures = 0;
    clearTimeout(this.lostTimer);
    this.lostTimer = undefined;
    this.failed.set(false);
    this.misses.set(0);
    this.alive.set(true);
  }

  /** Ответ службы — тем, кто его ждал ({@link kick}). */
  private answered(): void {
    const waiters = this.waiters;
    this.waiters = [];
    for (const resolve of waiters) resolve(true);
  }

  private failedOnce(): void {
    this.failures++;
    // Отсчёт — до оповещения: подписчик, остановивший ленту, снимет и его.
    if (this.alive.get() && this.lostTimer === undefined)
      this.lostTimer = setTimeout(() => {
        this.lostTimer = undefined;
        this.alive.set(false);
      }, MUSIC_LOST_MS);
    this.failed.set(true);
    // Подписчик `failed` мог остановить ленту — тогда счёт уже обнулён и остаётся нулём.
    if (this.running) this.misses.set(this.misses.get() + 1);
  }
}
