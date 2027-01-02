// @vitest-environment node
import { expect, it, vi } from 'vitest';
import { KIND } from '../cfe1/core';
import type { ToWorker } from '../media/messages';
import { idle } from '../media/testing';
import { page, STATS } from '../media/testing-host';
import { fakeRtc, FakeWorker } from '../media/testing-rtc';
import { Loop } from './loop';

page();

/** Петля на подставном движке: воркеры под рукой теста, открытые соединения сосчитаны. */
function bench() {
  const web = fakeRtc();
  const workers: FakeWorker[] = [];
  vi.stubGlobal(
    'Worker',
    class extends FakeWorker {
      constructor() {
        super();
        workers.push(this);
      }
      /** Первым приходит порт наблюдателя, без сообщения. */
      override postMessage(message: ToWorker | null, transfer: Transferable[] = []) {
        if (message) super.postMessage(message, transfer);
      }
    },
  );
  const loop = new Loop();
  const opened = vi.fn();
  vi.stubGlobal(
    'RTCPeerConnection',
    new Proxy(RTCPeerConnection, {
      construct(target, args) {
        opened();
        return Reflect.construct(target, args) as object;
      },
    }),
  );
  const answer = (worker: FakeWorker) => {
    worker.say({ t: 'ready' });
    for (const { request } of worker.of('stats')) worker.say({ t: 'stats', request, stats: STATS });
  };
  const legs = [{ track: web.track('audio'), kind: KIND.microphone }];
  /** Дальше соединений подставной движок не идёт: чем кончилось само согласование, здесь не важно. */
  const ended = vi.fn();
  const link = () => void loop.link(legs).then(ended, ended);
  return { loop, workers, opened, answer, ended, link };
}

it('первое соединение — только когда воркер ответил, как во встрече', async () => {
  const { loop, workers, opened, answer, link } = bench();
  link();
  await idle();
  expect(opened).not.toHaveBeenCalled();
  workers[0]!.say({ t: 'ready' });
  await idle();
  expect(opened).not.toHaveBeenCalled();
  answer(workers[0]!);
  await idle();
  expect(opened).toHaveBeenCalledTimes(2);
  loop.close();
});
it('воркер умер, не ответив, — ждут того, кто встал на его место', async () => {
  const { loop, workers, opened, link } = bench();
  link();
  workers[0]!.onerror!();
  await idle();
  expect(workers).toHaveLength(2);
  expect(opened).not.toHaveBeenCalled();
  workers[1]!.say({ t: 'ready' });
  await idle();
  expect(opened).toHaveBeenCalledTimes(2);
  loop.close();
});
it('воркера не будет — отказ, а не вечное ожидание и не соединение; и тому, кто спросил позже, — тоже', async () => {
  const { loop, workers, opened, ended, link } = bench();
  link();
  for (let i = 0; i < 4; i++) {
    workers.at(-1)!.onerror?.();
    vi.advanceTimersByTime(3000);
  }
  await idle();
  const refusal = expect.objectContaining({ message: 'the worker has not come up' });
  expect(ended.mock.calls).toEqual([[refusal]]);
  link();
  await idle();
  expect(ended.mock.calls).toEqual([[refusal], [refusal]]);
  expect(opened).not.toHaveBeenCalled();
  loop.close();
});
