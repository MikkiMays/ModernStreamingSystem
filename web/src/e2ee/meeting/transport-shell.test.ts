import { expect, it } from 'vitest';
import { ApiError } from '../../api/client';
import type { Command, Snapshot } from '../../api/types';
import type { Wire, WireSignal } from '../../core/e2ee-wire';
import { fromBase64Url, toBase64Url } from '../csk1';
import { createSession, type PostCommand, type PostKind, type TransportEvent } from '../csk1/shell';
import type { ShellSession } from '../csk1/shell/session';
import { FakeClock, FakeEnv } from '../csk1/shell/testing';
import { Core, type CoreTransport } from '../csk1/shell/testing/core';
import { FrameMedia } from '../csk1/shell/testing/frames';
import { createTransport } from './transport';

/**
 * Адаптер под настоящим сеансом: ключи, карточки и модуль состояния — настоящие, ядро и часы — из стенда оболочки.
 * Между адаптером и этим ядром — канал встречи, который говорит, как настоящий: JSON, base64url, `ApiError`.
 */
const ROOM = '10111213-1415-1617-1819-1a1b1c1d1e1f';
const LINK = Uint8Array.from({ length: 16 }, (_, i) => 0x40 + i);
const row = (n: number) => `${String(n).padStart(8, '0')}-0000-4000-8000-000000000000`;
const text = (bytes: Uint8Array) => toBase64Url(new Uint8Array(bytes));
const bytes = (value: string) => fromBase64Url(value)!;

const seen = ({ seq, rows }: Extract<TransportEvent, { type: 'snapshot' }>) =>
  ({
    sequence: seq,
    participants: rows.map(({ member, inside }) => ({
      ...{ id: member, status: inside ? 'CONNECTED' : 'WAITING', service: null },
    })),
  }) as unknown as Snapshot;

function wireTo(core: Core, socket: CoreTransport): Wire {
  const { clock } = core;
  const refusals = {
    rate: () => new ApiError(429, 'RATE_LIMITED', 'x'),
    rejected: () => new ApiError(409, 'E2EE_CARD_TAKEN', 'x'),
    lost: () => new TypeError('offline'),
  };
  return {
    async send(command) {
      const { option, data, boxes, only, to, commandId } = JSON.parse(JSON.stringify(command)) as Command;
      const result = await socket.post({
        ...{ kind: option as PostKind, data: bytes(data!) },
        ...(boxes && { boxes: new Map(Object.entries(boxes).map(([to, box]) => [to, bytes(box)])) }),
        ...(only !== undefined && { only }),
        ...(to && { to }),
      } satisfies PostCommand);
      if (result !== 'ok') throw refusals[result]();
      return { commandId, ok: true, sequence: 0, value: null };
    },
    async cards(members) {
      const cards = await socket.readCards(members);
      if (!cards) throw refusals.lost();
      return cards.map(({ member, card }) => ({ member, card: text(card) }));
    },
    // Запрос идёт мимо сокета: ядро читает встречу, когда он дошёл, и ответ возвращается своей дорогой.
    reread: () =>
      new Promise((resolve) =>
        clock.timer(clock.now + core.delay(), () => {
          const snapshot = seen(core.snapshot());
          clock.timer(clock.now + core.delay(), () => resolve(snapshot));
        }),
      ),
    subscribe(listener) {
      const signal = (event: TransportEvent): WireSignal => {
        switch (event.type) {
          case 'snapshot':
            return { type: 'snapshot', snapshot: seen(event) };
          case 'card':
            return { type: 'card', member: event.member, data: text(event.card) };
          case 'packet': {
            const { kind, from, data, box } = event;
            return { type: 'packet', packet: { kind, from, data: text(data), box: box && text(box) } };
          }
          default:
            return event;
        }
      };
      return socket.subscribe((event) => listener(signal(event)));
    },
  };
}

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
