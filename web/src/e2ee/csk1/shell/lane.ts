import type { Ms } from '../state';
import type { Env } from './ports';

type Job = (at: Ms) => Promise<void> | void;
interface Queued {
  stamp: Ms;
  job: Job;
}
interface Alarm {
  at: Ms;
  fire: () => void;
  cancel: () => void;
}

/**
 * Род задания. **Срочное** — то, чему криптография не нужна и что ждать не может: список строк, сокет, наступивший
 * срок, события слоя медиа, ответы ядра, слово человека. **Обычное** — всё, что надо проверить или открыть, и то, что
 * обязано идти за такими.
 */
export type Urgency = 'urgent' | 'ordinary';

/**
 * Одна очередь сеанса: задания исполняются строго по одному.
 *
 * Криптография асинхронна, а модуль состояния считает, что его действия исполнены до следующего входа. Держит это
 * только она: событие обрабатывается целиком — подготовка, `feed`, все действия — прежде, чем начнётся следующее.
 *
 * Следующее — старшее срочное, а нет его — старшее обычное: снимок не ждёт криптографии других событий. Внутри рода
 * порядок прихода сохраняется (`types.ts`, обещание 8). Род называет каждый, кто ставит задание: умолчания нет.
 *
 * Миг задания — миг постановки: срок, производный от события, считается от того, когда оно пришло, а не когда до него
 * дошла очередь (`csk1-wire.md` §12). И он не убывает — таково условие модуля: обогнанное исполняется в миге
 * обогнавшего.
 *
 * Сроки сеанса держит она же (`alarm`). Между заданиями она смотрит на часы сама: наступивший срок обслужен после
 * исполняемого задания и стоящих впереди срочных, дошла страница до таймеров или нет. Таймер нужен, когда очередь пуста.
 */
export class Lane {
  private readonly waiting: Record<Urgency, Queued[]> = { urgent: [], ordinary: [] };
  private at: Ms = -Infinity;
  private running = false;
  private closed = false;
  private readonly alarms = new Set<Alarm>();
  private readonly idlers: (() => void)[] = [];

  constructor(
    private readonly clock: Pick<Env, 'now' | 'timer'>,
    private readonly onError: (error: unknown) => void,
  ) {}

  /** Поставить в конец своего рода. */
  push(urgency: Urgency, job: Job): void {
    if (this.closed) return;
    const stamp = this.clock.now();
    // Часы — тоже порт: сеанс мог кончиться и в них.
    if (this.closed) return;
    this.waiting[urgency].push({ stamp, job });
    this.wake();
  }

  /**
   * Поставить выпущенное — всегда обычное — во главу обычных. Миг — тот же, что у исполняемого: иначе события, уже
   * ждавшие в очереди, получили бы время позже своего прихода.
   */
  release(job: Job): void {
    if (this.closed) return;
    // До первого задания «того же мига» ещё нет.
    this.waiting.ordinary.unshift({ stamp: this.at === -Infinity ? this.clock.now() : this.at, job });
    this.wake();
  }

  /**
   * Позвать `fire` в миг `at` — один раз: таймером или, если работа идёт, между заданиями. Возвращает отмену. Раньше,
   * чем она вернётся, срок не срабатывает, даже если таймер зовёт прямо из вызова.
   */
  alarm(at: Ms, fire: () => void): () => void {
    const alarm: Alarm = { at, fire, cancel: () => {} };
    let set = false;
    const ring = () => this.ring(alarm);
    alarm.cancel = this.clock.timer(at, () => (set ? ring() : void Promise.resolve().then(ring)));
    set = true;
    this.alarms.add(alarm);
    return () => this.silence(alarm);
  }

  /** Задание исполняется или ждёт. */
  get busy(): boolean {
    return this.running;
  }

  /** Обещание, которое решится, когда очередь опустеет. */
  idle(): Promise<void> {
    return this.running ? new Promise((resolve) => this.idlers.push(resolve)) : Promise.resolve();
  }

  /** Новые задания не принимаются, стоящие — брошены, сроки сняты; исполняемое доходит до конца само. */
  close(): void {
    this.closed = true;
    for (const jobs of Object.values(this.waiting)) jobs.length = 0;
    const alarms = [...this.alarms];
    this.alarms.clear();
    // Отмена — чужой код: бросившая не мешает остальным.
    for (const { cancel } of alarms) this.guarded(cancel);
  }

  private ring(alarm: Alarm): void {
    this.guarded(() => {
      if (this.silence(alarm)) alarm.fire();
    });
  }

  /** `false` — срока уже нет: сработал или снят. */
  private silence(alarm: Alarm): boolean {
    if (!this.alarms.delete(alarm)) return false;
    alarm.cancel();
    return true;
  }

  /** Исключению из срока идти некуда: зовёт его страница или сама очередь. */
  private guarded(action: () => void): void {
    try {
      action();
    } catch (error) {
      this.onError(error);
    }
  }

  /** Сроки, что уже настали. */
  private overdue(): void {
    if (!this.alarms.size) return;
    const now = this.clock.now();
    for (const alarm of [...this.alarms]) if (alarm.at <= now) this.ring(alarm);
  }

  private wake(): void {
    if (this.running) return;
    this.running = true;
    void this.run();
  }

  private async run(): Promise<void> {
    // Первое задание — не раньше, чем вернётся управление тому, кто его поставил.
    await null;
    const { urgent, ordinary } = this.waiting;
    for (;;) {
      this.overdue();
      const next = urgent.shift() ?? ordinary.shift();
      if (!next) break;
      this.at = Math.max(this.at, next.stamp);
      try {
        await next.job(this.at);
      } catch (error) {
        this.onError(error);
      }
    }
    this.running = false;
    for (const resolve of this.idlers.splice(0)) resolve();
  }
}
