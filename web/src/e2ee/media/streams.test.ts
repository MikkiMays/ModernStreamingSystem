// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { KIND } from '../cfe1/core';
import { STATS, bench, page } from './testing-host';

page();

/** Приёмник, который сервер отдаёт под разные потоки; `say` — всё, что о нём ушло воркеру. */
function stand() {
  const all = bench();
  const pc = all.web.connect();
  const section = pc.addTransceiver('audio');
  const { receiver } = section;
  const { cipher, worker } = all;
  const bind = (stream: string, identity = stream.toUpperCase()) =>
    cipher.bindReceiver(receiver, identity, KIND.microphone, 'user', stream);
  const unbind = (stream: string) => cipher.unbindReceiver(receiver, stream);
  const say = () =>
    worker().posted.flatMap((message) =>
      message.t === 'bind-receiver' ? [message.identity] : message.t === 'unbind-receiver' ? ['—'] : [],
    );
  const give = (...streams: string[]) => pc.give(section, ...streams);
  const stale = async () => {
    const asked = cipher.stats();
    const { request } = worker().of('stats').at(-1)!;
    worker().say({ t: 'stats', request, stats: STATS });
    return (await asked).staleBindings;
  };
  return { ...all, pc, receiver, bind, unbind, give, say, stale };
}

describe('привязка — потоку, а не приёмнику', () => {
  it('приёмник отдали под другой поток: прежняя привязка снята тем же событием', async () => {
    const { give, bind, say, die, worker } = stand();
    give('a');
    bind('a');
    give('b');
    expect(say()).toEqual(['A', '—']);
    die();
    expect(worker().of('bind-receiver')).toEqual([]);
  });

  it('названный раньше события ждёт его и после отписки прежнего — но не после своей', () => {
    const waiting = stand();
    waiting.give('a');
    waiting.bind('a');
    waiting.bind('b');
    waiting.unbind('a');
    waiting.give('b');
    expect(waiting.say()).toEqual(['A', '—', 'B']);
    const gone = stand();
    gone.give('a');
    gone.bind('b');
    gone.unbind('b');
    gone.give('b');
    expect(gone.say()).toEqual([]);
  });

  it('чей обработчик track первым — наш или SDK, — итог один', async () => {
    const ours = stand();
    ours.give('a');
    ours.bind('a');
    ours.give('b');
    ours.bind('b');
    expect(ours.say()).toEqual(['A', '—', 'B']);
    expect(await ours.stale()).toBe(0);

    const theirs = stand();
    theirs.give('a');
    theirs.bind('a');
    // SDK назвал поток раньше, чем о нём узнали мы: до события эта привязка не действует.
    theirs.bind('b');
    expect(theirs.say()).toEqual(['A']);
    theirs.give('b');
    expect(theirs.say()).toEqual(['A', '—', 'B']);
    expect(await theirs.stale()).toBe(0);
    theirs.die();
    expect(theirs.worker().of('bind-receiver')).toMatchObject([{ identity: 'B' }]);
  });

  it('отложенная привязка: поток ещё тот — действует, уже другой — нет', async () => {
    const { give, bind, say, stale } = stand();
    give('a');
    give('a', 'c');
    bind('a');
    expect(say()).toEqual(['A']);
    give('b');
    bind('a');
    expect(say()).toEqual(['A', '—']);
    expect(await stale()).toBe(1);
  });

  it('опоздавшее о прежнем потоке нынешней привязки не трогает', async () => {
    const { give, bind, unbind, say, stale } = stand();
    give('a');
    bind('a');
    give('b');
    bind('b');
    const before = say();
    bind('a');
    unbind('a');
    expect(say()).toEqual(before);
    expect(await stale()).toBe(2);
    unbind('b');
    expect(say()).toEqual([...before, '—']);
    unbind('b');
    expect(await stale()).toBe(2);
  });

  it('ожидавшая привязка судится ближайшим событием, и отозвать её можно', async () => {
    const { give, bind, unbind, say, stale } = stand();
    give('a');
    bind('b');
    give('c');
    give('b');
    expect(say()).toEqual([]);
    expect(await stale()).toBe(1);
    bind('d');
    unbind('d');
    give('d');
    expect(say()).toEqual([]);
    bind('e', 'first');
    bind('e', 'second');
    give('e');
    expect(say()).toEqual(['second']);
  });

  it('событие с тем же потоком привязку не трогает', () => {
    const { give, bind, say } = stand();
    give('a');
    bind('a');
    give('a');
    give('x', 'a');
    expect(say()).toEqual(['A']);
    give();
    expect(say()).toEqual(['A', '—']);
  });

  it('событий о приёмнике ещё не было — привязка принята и судится первым же', () => {
    const same = stand();
    same.bind('a');
    expect(same.say()).toEqual(['A']);
    same.give('a');
    expect(same.say()).toEqual(['A']);

    const other = stand();
    other.bind('a');
    other.give('b');
    expect(other.say()).toEqual(['A', '—']);

    const gone = stand();
    gone.bind('a');
    gone.unbind('b');
    gone.unbind('a');
    expect(gone.say()).toEqual(['A', '—']);
  });

  it('другой приёмник того же соединения событие не касается', async () => {
    const { pc, cipher, bind, give, worker, web } = stand();
    const other = pc.addTransceiver('audio').receiver;
    cipher.bindReceiver(other, 'O', KIND.microphone, 'user', 'o');
    give('a');
    bind('a');
    give('b');
    expect(worker().of('unbind-receiver')).toHaveLength(1);
    expect(worker().of('bind-receiver')[0]).toMatchObject({ id: web.idOf(other) });
  });
});

it('конец, за который слой не отвечает, привязка не включает', () => {
  const { cipher, web } = bench();
  const stray = web.unseen().sneak('audio').receiver as unknown as RTCRtpReceiver;
  for (let i = 0; i < 2; i++) cipher.bindReceiver(stray, 'a', KIND.microphone, 'user', 'a');
  expect(stray.track.enabled).toBe(false);
});
