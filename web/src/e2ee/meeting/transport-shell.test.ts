import { expect, it } from 'vitest';
import { createSession } from '../csk1/shell';
import type { ShellSession } from '../csk1/shell/session';
import { FakeClock, FakeEnv } from '../csk1/shell/testing';
import { Core } from '../csk1/shell/testing/core';
import { FrameMedia } from '../csk1/shell/testing/frames';
import { row, wireTo } from './testing';
import { createTransport } from './transport';

/**
 * Адаптер под настоящим сеансом: ключи, карточки и модуль состояния — настоящие, ядро и часы — из стенда оболочки.
 * Между адаптером и этим ядром — канал встречи, который говорит, как настоящий ({@link wireTo}).
 */
const ROOM = '10111213-1415-1617-1819-1a1b1c1d1e1f';
const LINK = Uint8Array.from({ length: 16 }, (_, i) => 0x40 + i);

function meeting() {
  const clock = new FakeClock();
  let draws = 0;
  const core = new Core(clock, () => (draws = (draws + 0.37) % 1), 60);
  const pages: { member: string; media: FrameMedia }[] = [];
  const join = (n: number) => {
    const member = row(n);
    const socket = core.transport(member);
    core.enter(member);
    const transport = createTransport(wireTo(core, socket), {
      timer: (fire, ms) => clock.timer(clock.now + ms, fire),
    });
    const media = new FrameMedia(clock);
    const ends: string[] = [];
    const session = createSession({
      ...{ room: ROOM, member, name: `P${n}`, avatar: null, link: { k: LINK.slice(), gen: 0 } },
      ...{ rejoins: { count: 0, lastAt: null }, transport, media, env: new FakeEnv(n, clock) },
      onEnd: (why) => ends.push(why),
    }) as ShellSession;
    clock.watch(session);
    clock.watch(media);
    const page = { member, socket, transport, media, session, ends, started: session.start() };
    pages.push(page);
    socket.connect();
    return page;
  };
  /** Пары, где получатель отправителя не слышит. */
  const deaf = async () => {
    const pairs: string[] = [];
    for (const from of pages) {
      const unit = await from.media.seal();
      for (const to of pages)
        if (to !== from && !(unit && (await to.media.open(from.member, unit))))
          pairs.push(`${to.member} <- ${from.member}`);
    }
    return pairs;
  };
  return { clock, core, join, deaf };
}

it('двое обмениваются ключами и слышат друг друга', async () => {
  const { clock, join, deaf } = meeting();
  const [anna, boris] = [join(1), join(2)];
  await clock.advance(6000);
  expect(await Promise.all([anna.started, boris.started])).toEqual([{ ok: true }, { ok: true }]);
  expect(await deaf()).toEqual([]);
  expect(anna.session.peer(boris.member)).toMatchObject({ name: 'P2', linked: true });
  for (const { transport, session, ends } of [anna, boris]) {
    expect(transport.stats()).toMatchObject({ post_card_ok: 1 });
    expect(transport.stats().post_key_ok).toBeGreaterThan(0);
    // Всё, что дошло через адаптер, сеанс узнал: ни одного негодного события, карточки или строки.
    const { event_bad, card_bad, row_bad, fault } = session.metrics();
    expect([event_bad, card_bad, row_bad, fault].filter(Boolean)).toEqual([]);
    expect(ends).toEqual([]);
  }
});

it('сокет одного оборвался, пока вошёл третий: вернулся — и слышат друг друга все', async () => {
  const { clock, join, deaf } = meeting();
  const [, boris] = [join(1), join(2)];
  await clock.advance(6000);
  boris.socket.drop();
  join(3);
  await clock.advance(3000);
  boris.socket.connect();
  await clock.advance(10_000);
  expect(await deaf()).toEqual([]);
});

/*
  Р-198. Связь с ядром потеряна, а медиа живо: свои ключи человек отдаёт запросами, и его слышат не прерываясь; чужих без
  сокета не получает — и просит их, когда вернулся.
*/
it('сокета нет, а запросы доходят: третий вышел — оставшийся слышит отрезанного всё время, а тот его — вернувшись', async () => {
  const { clock, core, join, deaf } = meeting();
  const [anna, boris, vera] = [join(1), join(2), join(3)];
  await clock.advance(6000);
  expect(await deaf()).toEqual([]);
  boris.socket.drop();
  // Так встречу без сокета читает страница: запросом, раз в две секунды.
  const poll = () => {
    if (boris.socket.open) return;
    boris.socket.inject(core.snapshot());
    clock.timer(clock.now + 2000, poll);
  };
  poll();
  await clock.advance(500);
  vera.socket.drop();
  core.remove(vera.member);

  const heard = `${anna.member} <- ${boris.member}`;
  for (let i = 0; i < 40; i++) {
    await clock.advance(250);
    expect(await deaf()).not.toContain(heard);
  }
  expect(await deaf()).toContain(`${boris.member} <- ${anna.member}`);
  // Просьбам о ключах без сокета дороги нет; своему ключу — есть.
  expect(boris.transport.stats()).not.toHaveProperty('post_key_lost');

  boris.socket.connect();
  await clock.advance(3000);
  const left = [anna, boris].map(({ member }) => member);
  const pairs = (await deaf()).filter((pair) => pair.split(' <- ').every((member) => left.includes(member)));
  expect(pairs).toEqual([]);
});
