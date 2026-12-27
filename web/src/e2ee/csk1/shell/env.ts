import type { Env } from './ports';

/** Больше `setTimeout` не умеет: задержка длиннее исполнилась бы сразу. */
const LONGEST_MS = 2 ** 31 - 1;

/**
 * Настоящее окружение страницы. Единственный файл оболочки, где названы часы, таймеры, случайность и блокировки
 * браузера.
 *
 * Часы — `performance.now()`: монотонные, те же, по которым слой медиа принимает сроки и сообщает `first-open`.
 * Системных часов здесь нет: их перевод не должен двигать ни один срок.
 */
export function pageEnv(): Env {
  const now = () => performance.now();
  return {
    now,
    random: (length) => crypto.getRandomValues(new Uint8Array(length)),
    timer(at, fire) {
      let timer: ReturnType<typeof setTimeout>;
      const arm = () => {
        const left = Math.min(Math.max(0, Math.ceil(at - now())), LONGEST_MS);
        // Таймер вправе сработать раньше часов — и ещё не прошла вся длинная задержка: ждём остаток.
        timer = setTimeout(() => (now() < at ? arm() : fire()), left);
      };
      arm();
      return () => clearTimeout(timer);
    },
    lock: (name) =>
      new Promise((resolve) => {
        const { locks } = navigator as { locks?: LockManager };
        if (!locks) return resolve('unsupported');
        // Блокировка живёт, пока не решено обещание обработчика; закрытую страницу браузер отпускает сам.
        const held = (lock: Lock | null) =>
          lock ? new Promise<void>((release) => resolve(release)) : resolve(null);
        locks.request(name, { ifAvailable: true }, held).catch(() => resolve('unsupported'));
      }),
  };
}
