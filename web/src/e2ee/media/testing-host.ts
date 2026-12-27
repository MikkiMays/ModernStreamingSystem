import { afterEach, beforeEach, vi } from 'vitest';
import { MediaCipher, type Breach, type CipherOptions } from './host';
import type { CipherStats } from './messages';
import { fakeClock } from './testing';
import { fakeRtc, FakeWorker, type RtcOptions } from './testing-rtc';

/** Стенд `MediaCipher` на подставном движке. В сборку не попадает: импортируют его только тесты. */

/** Ключ поколения: у каждого свой. */
export const material = (generation: number) =>
  Uint8Array.from(
    { length: 32 },
    (_, i) => (i === 31 ? 32 ^ (generation >> 8) : (i + generation) & 0xff) || 1,
  );
export const STATS: CipherStats = { generation: null, halted: false, failed: 0, dropped: 0, pipes: [] };

const alive: MediaCipher[] = [];
/** Экземпляр, который уйдёт вместе с тестом. */
export function living(cipher: MediaCipher) {
  alive.push(cipher);
  return cipher;
}
/** Часы, приёмник чужих ошибок и уборка; возвращает то, что дошло до `reportError`. */
export function page() {
  const reported: unknown[] = [];
  beforeEach(() => {
    fakeClock();
    reported.length = 0;
    vi.stubGlobal('reportError', (error: unknown) => reported.push(error));
  });
  afterEach(() => {
    for (const cipher of alive.splice(0)) cipher.dispose();
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });
  return reported;
}

/** Ещё один экземпляр на той же странице. */
export function another(options: Partial<CipherOptions> = {}, createWorker = () => new FakeWorker()) {
  const workers: FakeWorker[] = [];
  const log: unknown[][] = [];
  const breaches: Breach[] = [];
  const note =
    (name: string) =>
    (...args: unknown[]) =>
      void log.push([name, ...args]);
  const cipher = living(
    new MediaCipher({
      createWorker: () => {
        const worker = createWorker();
        workers.push(worker);
        return worker as unknown as Worker;
      },
      events: {
        rotate: note('rotate'),
        restarted: note('restarted'),
        keyFrame: note('keyFrame'),
        unsupportedCodec: note('unsupportedCodec'),
        unwatched: note('unwatched'),
        firstOpen: note('firstOpen'),
        exhausted: note('exhausted'),
        noKey: note('noKey'),
        keyRefused: note('keyRefused'),
        breach: (what) => breaches.push(what),
      },
      ...options,
    }),
  );
  const worker = () => workers.at(-1)!;
  worker().say({ t: 'ready' });
  /** Воркер умер; новый поднялся — после паузы, если она положена. */
  const die = () => {
    const count = workers.length;
    worker().onerror!();
    if (workers.length === count) vi.advanceTimersByTime(3000);
    worker().say({ t: 'ready' });
  };
  return { workers, worker, log, breaches, cipher, die };
}

export function bench(
  rtc: RtcOptions = {},
  options: Partial<CipherOptions> = {},
  createWorker = () => new FakeWorker(),
) {
  const web = fakeRtc(rtc);
  const one = another(options, createWorker);
  return { web, ...one, uninstall: one.cipher.install() };
}
