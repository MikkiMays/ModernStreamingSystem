/**
 * Часы воркера глазами страницы. У страницы и у воркера `performance.now()` свой, и расходятся они на постоянную величину
 * — настенных часов, которые человек переводит, в слое нет вовсе. Величину эту узнают по сообщениям воркера: каждое несёт
 * показание его часов, а «миг получения минус показание» не меньше настоящей разницы — на время пути.
 *
 * Поэтому срок, переведённый воркеру, не бывает позже назначенного, а раньше — не больше, чем на самый короткий путь.
 * Сомнение решается в пользу раннего мига: ключ, замолчавший чуть раньше, — потерянный кадр, а не лишний.
 */
export class WorkerClock {
  private bound = Number.POSITIVE_INFINITY;

  /** Сообщение с показанием `worker` пришло в миг `page`. */
  heard(worker: number, page: number): void {
    const difference = page - worker;
    if (difference < this.bound) this.bound = difference;
  }
  get known(): boolean {
    return this.bound < Number.POSITIVE_INFINITY;
  }
  toWorker(at: number): number {
    return at - this.bound;
  }
  /** Не позже нынешнего: из будущего воркер ничего не сообщает. */
  toPage(at: number, present: number): number {
    return Math.min(at + this.bound, present);
  }
}
