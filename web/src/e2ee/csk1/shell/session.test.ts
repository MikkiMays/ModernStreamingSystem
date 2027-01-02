// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest';
import * as csk1 from '..';
import type { Bytes, Generation, OwnGeneration, ReceivedGeneration } from '..';
import * as state from '../state';
import type { Effect, Input, Machine, Member, View } from '../state';
import { random, secretsOf, sequence } from '../test-kit';
import { toHex } from './hex';
import { createIdentity, type Identity } from './identity';
import { NO_KEYS_MAX } from './no-keys';
import type { MediaEvent, PostResult, SessionOptions, TransportEvent } from './ports';
import { ShellSession } from './session';
import { FakeEnv, FakeMedia, FakeTransport } from './testing';

vi.mock('..', { spy: true });
vi.mock('../state', { spy: true });

const ROOM = '10111213-1415-1617-1819-1a1b1c1d1e1f';
const [ANNA, BORIS, VERA] = ['1', '2', '3'].map(
  (digit) => `${digit.repeat(8)}-0000-4000-8000-000000000000`,
) as [Member, Member, Member];
const LOCK = `cord-e2ee-pub:${ROOM}:${ANNA}`;
const LINK = sequence(16, 0x40);
const row = (member: Member): Promise<Identity> =>
  createIdentity({
    room: ROOM,
    member,
    name: member.slice(0, 1),
    avatar: null,
    link: { k: LINK.slice(), gen: 0 },
  });
const inside = (...members: Member[]): TransportEvent => ({
  type: 'snapshot',
  seq: members.length,
  rows: members.map((member) => ({ member, inside: true })),
  telegram: false,
});
const last = <T>(items: readonly T[]): T => items.at(-1)!;

/** Порт, каждый вызов которого записан: два порта пишут в один список, и порядок между ними виден. */
function traced<T extends object>(port: T, trace: string[]): T {
  return new Proxy(port, {
    get(target, name) {
      const value: unknown = Reflect.get(target, name);
      if (typeof value !== 'function') return value;
      if (name === 'subscribe') return value.bind(target) as unknown;
      return (...args: unknown[]) => {
        const [first] = args as [{ kind?: string } | unknown];
        const kind = (first as { kind?: string } | undefined)?.kind;
        trace.push(`${String(name)}${kind ? ` ${kind}` : ''}`);
        return Reflect.apply(value, target, args) as unknown;
      };
    },
  });
}

function opened(over: Partial<SessionOptions> = {}, env = new FakeEnv(3)) {
  const [transport, media] = [new FakeTransport(), new FakeMedia()];
  const [trace, ends, views] = [[] as string[], [] as string[], [] as View[]];
  const feeds: { input: Input; effects: readonly Effect[] }[] = [];
  const session = new ShellSession({
    room: ROOM,
    member: ANNA,
    name: 'Anna',
    avatar: null,
    link: { k: LINK.slice(), gen: 0 },
    rejoins: { count: 0, lastAt: null },
    transport: traced(transport, trace),
    media: traced(media, trace),
    env,
    onView: (view) => views.push(view),
    onEnd: (why) => ends.push(why),
    onRejoin: () => ends.push('rejoin'),
    onFeed: (input, effects) => {
      feeds.push({ input, effects });
      trace.push(`feed ${input.type}`);
    },
    ...over,
  });
  env.clock.watch(session);
  const settle = () => env.clock.settle();
  return { session, transport, media, env, trace, ends, views, feeds, settle };
}
type Opened = ReturnType<typeof opened>;

/** Сеанс, чья карточка принята; встреча — из названных строк. */
async function started(over: Partial<SessionOptions> = {}, members: Member[] = [ANNA]) {
  const all = opened(over);
  all.transport.greeting = [{ type: 'socket', connected: true }, inside(...members)];
  const start = all.session.start();
  await all.settle();
  all.transport.posted[0]!.answer('ok');
  expect(await start).toEqual({ ok: true });
  await all.settle();
  return all;
}

/** Борис в той же встрече: его карточка принята, и Анна выдала ему ключ. */
async function met(over: Partial<SessionOptions> = {}) {
  const all = await started(over);
  const boris = await row(BORIS);
  all.transport.emit(inside(ANNA, BORIS));
  all.transport.emit({ type: 'card', member: BORIS, card: boris.card.bytes });
  await all.env.advance(500);
  const mine = (await csk1.acceptCard(
    all.transport.commands('card')[0]!.data as Bytes,
    boris.room,
    csk1.uuidToBytes(ANNA)!,
  ))!;
  /** Сообщение `key` Бориса Анне. */
  const says = async (g = 1): Promise<TransportEvent> => {
    const generation = await csk1.freshGeneration(boris.room, boris.card.helloId, g, sequence(32, g + 9));
    const body = await csk1.buildKey({ g, run: g, list: [mine.hid] }, boris.card, boris.ik.privateKey);
    const pair = await csk1.pairKey(boris.ek.privateKey, mine.ekKey);
    const box = await csk1.sealBox(pair, body, mine, generation, sequence(12, g));
    return { type: 'packet', kind: 'key', from: BORIS, data: body.bytes, box };
  };
  return { ...all, boris, mine, says };
}

const VIEW: View = {
  ...{ phase: 'running', publish: true, send: null, hold: false, readers: null },
  ...{ rcp: [], ask: [], tiles: [] },
  ...{ overall: 'ok', warnings: [], warningsMore: 0, overflow: false },
};

/** Следующий сеанс получит этот модуль: на вход отвечает сценарий теста. */
function scripted(script: (input: Input) => Effect[], over: Partial<Machine> = {}): Machine {
  const machine: Machine = {
    feed: script,
    deadline: () => null,
    view: () => VIEW,
    pinned: () => null,
    verdict: () => 'pin',
    debug: () => null,
    ...over,
  };
  vi.mocked(state.createMachine).mockImplementationOnce(() => machine);
  return machine;
}
const on =
  (type: Input['type'], ...effects: Effect[]) =>
  (input: Input) =>
    input.type === type ? effects : [];
const postKey = (g: number, over: Partial<Extract<Effect, { type: 'post.key' }>> = {}): Effect => ({
  ...{ type: 'post.key', id: g, g, run: g, list: [], boxes: [] },
  ...over,
});
const effect = <T extends Effect>(it: T): T => it;

function gate() {
  let open = () => {};
  const passed = new Promise<void>((resolve) => (open = resolve));
  return { open, passed };
}
/** Каждое поколение, которое часть 1 отдала сеансу: память тех самых объектов. */
async function generations(): Promise<(OwnGeneration | ReceivedGeneration)[]> {
  const calls = [csk1.freshGeneration, csk1.continuedGeneration, csk1.openBox, csk1.advanceGeneration];
  const results = calls.flatMap((it) => vi.mocked(it as () => Promise<unknown>).mock.settledResults);
  return results
    .map(({ value }) => value as OwnGeneration | ReceivedGeneration | null)
    .filter((it) => it !== null);
}
/** Дождаться вызова функции части 1 — без часов: столько оборотов цикла событий, сколько понадобится. */
async function called(it: unknown): Promise<void> {
  while (!vi.mocked(it as () => void).mock.calls.length)
    await new Promise((resolve) => setImmediate(resolve));
}
const wiped = (bytes: Uint8Array) => bytes.every((byte) => byte === 0);

beforeEach(() => void vi.clearAllMocks());

describe('старт (§7.1)', () => {
  it('блокировка занята — locked, и ни ключей, ни команд', async () => {
    const env = new FakeEnv(1, undefined, new Set([LOCK]));
    const { session, transport, trace, ends } = opened({}, env);
    expect(await session.start()).toEqual({ ok: false, reason: 'locked' });
    expect(csk1.generateSignPair).not.toHaveBeenCalled();
    expect([transport.subscribed, trace, ends]).toEqual([0, [], []]);
    expect(env.locks!.has(LOCK)).toBe(true);
  });

  it('блокировок в браузере нет — unsupported', async () => {
    const { session, trace } = opened({}, new FakeEnv(1, undefined, null));
    expect(await session.start()).toEqual({ ok: false, reason: 'unsupported' });
    expect(csk1.generateSignPair).not.toHaveBeenCalled();
    expect(trace).toEqual([]);
  });

  it('ключей не создать — unsupported, блокировка свободна', async () => {
    vi.mocked(csk1.generateEcdhPair).mockRejectedValueOnce(new Error('no curve'));
    const { session, env, trace } = opened();
    expect(await session.start()).toEqual({ ok: false, reason: 'unsupported' });
    expect(env.locks!.size).toBe(0);
    expect(trace).toEqual([]);
  });

  it('карточка принята: вход armed, ответ ok; повторный start — то же обещание', async () => {
    const { session, transport, feeds, env } = await started();
    expect(await session.start()).toEqual({ ok: true });
    expect(feeds.map(({ input }) => input.type).slice(0, 3)).toEqual(['socket', 'snapshot', 'armed']);
    expect(transport.commands('card')).toHaveLength(1);
    expect(env.locks!.has(LOCK)).toBe(true);
    expect(session.view()).toMatchObject({ phase: 'running', publish: true, send: { built: 1, active: 1 } });
  });

  it('до входа сокета карточка не уходит, сколько бы ни ждать; вошёл — уходит', async () => {
    const { session, transport, env, settle } = opened();
    void session.start();
    await env.advance(60_000);
    expect(transport.posted).toEqual([]);
    transport.emit({ type: 'socket', connected: false });
    await env.advance(60_000);
    expect(transport.posted).toEqual([]);
    transport.emit({ type: 'socket', connected: true });
    await settle();
    expect(transport.commands('card')).toHaveLength(1);
  });

  it('rejected — card-rejected: сеанс кончен, блокировка свободна', async () => {
    const { session, transport, media, env, ends, settle } = opened();
    transport.greeting = [{ type: 'socket', connected: true }];
    const start = session.start();
    await settle();
    transport.posted[0]!.answer('rejected');
    expect(await start).toEqual({ ok: false, reason: 'card-rejected' });
    expect([env.locks!.size, transport.subscribed, media.subscribed, ends]).toEqual([0, 0, 0, ['stopped']]);
    await env.advance(60_000);
    expect(transport.posted).toHaveLength(1);
  });

  it('rate и lost — те же байты через 1,5 с, 4 с, дальше раз в 10 с, потом armed', async () => {
    const { session, transport, env, feeds, settle } = opened();
    transport.greeting = [{ type: 'socket', connected: true }];
    const start = session.start();
    await settle();
    const count = () => transport.commands('card').length;
    const refuse = async (result: PostResult) => {
      last(transport.posted).answer(result);
      await settle();
    };
    for (const [delay, result] of [
      [1500, 'lost'],
      [4000, 'rate'],
      [10_000, 'lost'],
      [10_000, 'lost'],
    ] as const) {
      const before = count();
      await refuse(result);
      await env.advance(delay - 1);
      expect(count()).toBe(before);
      await env.advance(1);
      expect(count()).toBe(before + 1);
    }
    expect(new Set(transport.commands('card').map(({ data }) => toHex(data))).size).toBe(1);
    await refuse('ok');
    expect(await start).toEqual({ ok: true });
    expect(feeds.filter(({ input }) => input.type === 'armed')).toHaveLength(1);
    await env.advance(60_000);
    expect(count()).toBe(5);
  });

  it('повтор карточки не взвести: таймер отказал — остановка, а не тишина', async () => {
    const { session, transport, env, ends, settle } = opened();
    transport.greeting = [{ type: 'socket', connected: true }];
    const start = session.start();
    await settle();
    vi.spyOn(env, 'timer').mockImplementation(() => {
      throw new Error('refused');
    });
    last(transport.posted).answer('lost');
    await settle();
    expect(await start).toEqual({ ok: false, reason: 'stopped' });
    expect(ends).toEqual(['failed']);
  });

  it('сокет вошёл заново — повтор сразу, без ожидания срока, и второй раз по сроку не уходит', async () => {
    const { session, transport, env, settle } = opened();
    transport.greeting = [{ type: 'socket', connected: true }];
    void session.start();
    await settle();
    transport.emit({ type: 'socket', connected: false });
    transport.posted[0]!.answer('lost');
    await env.advance(5000);
    expect(transport.posted).toHaveLength(1);
    transport.emit({ type: 'socket', connected: true });
    await settle();
    expect(transport.posted).toHaveLength(2);
    await env.advance(60_000);
    expect(transport.posted).toHaveLength(2);
  });

  it('stop до ответа ядра — stopped; поздний ответ ничего не меняет', async () => {
    const { session, transport, ends, feeds, settle } = opened();
    transport.greeting = [{ type: 'socket', connected: true }];
    const start = session.start();
    await settle();
    session.stop();
    expect(await start).toEqual({ ok: false, reason: 'stopped' });
    transport.posted[0]!.answer('ok');
    await settle();
    expect(feeds.some(({ input }) => input.type === 'armed')).toBe(false);
    expect(ends).toEqual(['stopped']);
  });

  it('stop, пока создаются ключи, и stop до start — stopped, порты не тронуты, блокировка свободна', async () => {
    const during = opened();
    const start = during.session.start();
    await called(csk1.generateSignPair);
    const [link] = vi.mocked(csk1.linkProofKey).mock.calls[0]!;
    during.session.stop();
    // Сразу, а не когда ключи будут готовы.
    expect(wiped(link)).toBe(true);
    expect(await start).toEqual({ ok: false, reason: 'stopped' });
    await during.settle();
    const before = opened();
    before.session.stop();
    expect(await before.session.start()).toEqual({ ok: false, reason: 'stopped' });
    for (const { transport, trace, env, ends } of [during, before]) {
      expect([transport.subscribed, env.locks!.size, ends]).toEqual([0, 0, ['stopped']]);
      expect(trace.filter((call) => !['setPublish'].includes(call))).toEqual([]);
    }
    for (const { value } of vi.mocked(csk1.linkProofKey).mock.settledResults)
      expect(wiped(value as Bytes)).toBe(true);
  });

  it('секрет ссылки вызывающего не тронут: он нужен ему для возврата новой строкой; своя копия затёрта', async () => {
    const link = { k: LINK.slice(), gen: 0 };
    const { session } = await started({ link });
    expect(link.k).toEqual(LINK);
    const [given] = vi.mocked(csk1.linkProofKey).mock.calls[0]!;
    expect(wiped(given)).toBe(true);
    session.stop();
    expect(link.k).toEqual(LINK);
  });

  it('started до первого поколения ничего не меняет, после — свежее поколение; сеанс его сам не выдумывает', async () => {
    const { session, media, transport, feeds, env, settle } = opened();
    void session.start();
    await settle();
    media.emit({ type: 'started' });
    transport.emit({ type: 'socket', connected: true });
    transport.emit(inside(ANNA));
    await settle();
    transport.posted[0]!.answer('ok');
    await env.advance(1000);
    expect(media.of('setSendKey')).toEqual([[1]]);
    media.emit({ type: 'started' });
    await env.advance(4000);
    expect(media.of('setSendKey')).toEqual([[1], [2]]);
    expect(session.view().send).toEqual({ built: 2, active: 2, run: 2 });
    expect(feeds.filter(({ input }) => input.type === 'worker')).toHaveLength(2);
  });

  it('до старта вид — тот же, что у нового модуля', () => {
    const config = {
      me: ANNA,
      hid: 'hid',
      helloId: 'hello',
      hasLink: false,
      rejoins: { count: 0, lastAt: null },
    };
    expect(opened().session.view()).toEqual(state.createMachine(config).view());
  });
});

describe('одна очередь [О1]', () => {
  it('второе событие ждёт, пока подготовлено первое и исполнены все его действия', async () => {
    scripted(on('card', postKey(1), effect({ type: 'publish', allowed: true })));
    const { transport, trace, settle, session } = opened();
    void session.start();
    await settle();
    const slow = gate();
    const card = (await row(BORIS)).card;
    vi.mocked(csk1.acceptCard).mockClear();
    vi.mocked(csk1.acceptCard).mockImplementationOnce(async () => (await slow.passed, card));
    transport.emit({ type: 'card', member: BORIS, card: card.bytes });
    await called(csk1.acceptCard);
    transport.emit({ type: 'gap' });
    await new Promise((resolve) => setImmediate(resolve));
    expect(trace).toEqual([]);
    slow.open();
    await settle();
    expect(trace).toEqual(['feed card', 'setPublish', 'feed gap', 'readSnapshot']);
  });

  it('действия одного feed доходят до портов в порядке списка, каждое — после предыдущего', async () => {
    const boris = await row(BORIS);
    const list = [toHex(boris.card.hid)];
    const pin = effect({ type: 'card.pin', member: BORIS, helloId: toHex(boris.card.helloId) });
    const effects: Effect[] = [
      pin,
      postKey(1, { list, boxes: [BORIS] }),
      { type: 'send.use', g: 1, keyFrame: true },
      { type: 'publish', allowed: true },
      { type: 'read.snapshot' },
      { type: 'post.again', id: 1 },
      { type: 'post.reissue', g: 1, to: BORIS },
      { type: 'post.need', asks: [{ member: BORIS, haveList: 0, haveKey: 0 }], vias: [] },
      { type: 'read.cards', request: 1, members: [BORIS] },
    ];
    scripted(on('card', ...effects));
    const { transport, trace, settle, session, ends } = opened();
    void session.start();
    await settle();
    transport.emit({ type: 'card', member: BORIS, card: boris.card.bytes });
    await settle();
    expect(trace).toEqual([
      ...['feed card', 'post key', 'setSendKey', 'requestKeyFrame', 'setPublish', 'readSnapshot'],
      ...['post key', 'post key', 'post need', 'readCards'],
    ]);
    expect(ends).toEqual([]);
  });

  it('событие порта, пришедшее во время исполнения действий, обработано после них', async () => {
    scripted(on('gap', postKey(1), effect({ type: 'publish', allowed: true })));
    const { transport, media, trace, settle, session } = opened();
    void session.start();
    await settle();
    const slow = gate();
    const { freshGeneration } = await vi.importActual<typeof csk1>('..');
    vi.mocked(csk1.freshGeneration).mockImplementationOnce(async (...args) => {
      await slow.passed;
      return freshGeneration(...args);
    });
    transport.emit({ type: 'gap' });
    await called(csk1.freshGeneration);
    media.emit({ type: 'counter', generation: 1 });
    await new Promise((resolve) => setImmediate(resolve));
    expect(trace).toEqual(['feed gap']);
    slow.open();
    await settle();
    expect(trace).toEqual(['feed gap', 'setPublish', 'readSnapshot', 'feed worker']);
  });

  it('своя карточка уходит из очереди, а не из обработчика события', async () => {
    scripted(on('gap', postKey(1)));
    const { transport, session, settle } = opened();
    void session.start();
    await settle();
    const slow = gate();
    const { freshGeneration } = await vi.importActual<typeof csk1>('..');
    vi.mocked(csk1.freshGeneration).mockImplementationOnce(async (...args) => {
      await slow.passed;
      return freshGeneration(...args);
    });
    transport.emit({ type: 'gap' });
    await called(csk1.freshGeneration);
    transport.emit({ type: 'socket', connected: true });
    await new Promise((resolve) => setImmediate(resolve));
    expect(transport.posted).toEqual([]);
    slow.open();
    await settle();
    expect(transport.commands('card')).toHaveLength(1);
  });

  it('пределы и запреты — вперёд запечатывания того же списка, даже если оно не кончится никогда [О5]', async () => {
    scripted(
      on(
        'gap',
        effect({ type: 'publish', allowed: true }),
        postKey(1),
        effect({ type: 'send.expire', upTo: 3, at: 44 }),
        effect({ type: 'receive.remove', from: BORIS, g: 2 }),
        effect({ type: 'publish', allowed: false }),
        effect({ type: 'send.expire', upTo: 4, at: 55 }),
      ),
    );
    const { transport, media, session, settle } = opened();
    void session.start();
    await settle();
    vi.mocked(csk1.freshGeneration).mockImplementationOnce(() => new Promise(() => {}));
    transport.emit({ type: 'gap' });
    await called(csk1.freshGeneration);
    expect(media.calls).toEqual([
      ['expireSendKeys', 3, 44],
      ['removeReceiveKey', BORIS, 2],
      ['setPublish', false],
      ['expireSendKeys', 4, 55],
      ['setPublish', true],
    ]);
  });

  it('выпущенные карточкой сообщения поданы раньше стоявшего в очереди, по порядку, время не убывает', async () => {
    const boris = await row(BORIS);
    const { transport, env, feeds, settle } = await started({}, [ANNA, BORIS]);
    const mine = transport.commands('card')[0]!.data as Bytes;
    const me = (await csk1.acceptCard(mine, boris.room, csk1.uuidToBytes(ANNA)!))!;
    const key = async (g: number): Promise<TransportEvent> => {
      const body = await csk1.buildKey({ g, run: g, list: [me.hid] }, boris.card, boris.ik.privateKey);
      return { type: 'packet', kind: 'key', from: BORIS, data: body.bytes, box: null };
    };
    for (const g of [1, 2]) transport.emit(await key(g));
    await settle();
    feeds.length = 0;
    transport.emit({ type: 'card', member: BORIS, card: boris.card.bytes });
    env.clock.now += 5;
    transport.emit(await key(3));
    env.clock.now += 5;
    await settle();
    expect(feeds.map(({ input }) => (input.type === 'key' ? `key ${input.g}` : input.type))).toEqual([
      ...['card', 'key 1', 'key 2', 'key 3'],
    ]);
    const stamps = feeds.map(({ input }) => input.at);
    expect(stamps).toEqual([...stamps].sort((a, b) => a - b));
    expect(stamps[3]! - stamps[0]!).toBe(5);
  });

  it('снимок не ждёт криптографии других событий: он — сразу за исполняемым, и пределы уже у слоя медиа', async () => {
    const { transport, says, trace, feeds, settle } = await met();
    const slow = gate();
    const { verifyKey } = await vi.importActual<typeof csk1>('..');
    const keys = await Promise.all(Array.from({ length: 20 }, (_, i) => says(i + 1)));
    vi.mocked(csk1.verifyKey).mockClear();
    vi.mocked(csk1.verifyKey).mockImplementationOnce(async (...args) => {
      await slow.passed;
      return verifyKey(...args);
    });
    [feeds.length, trace.length] = [0, 0];
    for (const key of keys) transport.emit(key);
    await called(csk1.verifyKey);
    transport.emit(inside(ANNA, BORIS, VERA));
    transport.emit({ type: 'snapshot', seq: 9, rows: [{ member: ANNA, inside: true }], telegram: false });
    slow.open();
    await settle();
    const order = feeds.map(({ input }) =>
      input.type === 'snapshot' ? `snapshot ${input.seq}` : input.type,
    );
    expect(order.slice(0, 4)).toEqual(['key', 'snapshot 3', 'snapshot 9', 'key']);
    expect(order.filter((type) => type === 'key')).toHaveLength(20);
    const limit = trace.indexOf('expireSendKeys');
    expect(limit).toBeGreaterThan(-1);
    expect(trace.slice(0, limit).filter((call) => call === 'feed key')).toHaveLength(1);
  });

  it.each([1, 10])(
    'no-key: один предел на отправителя, и снимок за большим не стоит — отправителей %i',
    async (rows) => {
      const { transport, media, says, feeds, session, settle } = await met();
      const slow = gate();
      const { verifyKey } = await vi.importActual<typeof csk1>('..');
      vi.mocked(csk1.verifyKey).mockClear();
      vi.mocked(csk1.verifyKey).mockImplementationOnce(async (...args) => {
        await slow.passed;
        return verifyKey(...args);
      });
      transport.emit(await says());
      await called(csk1.verifyKey);
      feeds.length = 0;
      const members = Array.from({ length: rows }, (_, i) =>
        i ? `${20_000_000 + i}${BORIS.slice(8)}` : BORIS,
      );
      for (let kid = 0; kid < 256; kid++)
        for (const member of members) media.emit({ type: 'no-key', member, kid });
      transport.emit({ type: 'snapshot', seq: 9, rows: [{ member: ANNA, inside: true }], telegram: false });
      slow.open();
      await settle();
      const order = feeds.map(({ input }) => input.type).slice(1);
      expect(order.indexOf('snapshot')).toBe(rows * NO_KEYS_MAX);
      expect(order.filter((type) => type === 'worker')).toHaveLength(rows * NO_KEYS_MAX);
      expect(session.metrics()).toMatchObject({ no_key_flood: rows * (256 - NO_KEYS_MAX) });
    },
  );

  it('no-key при честной смене ключа: каждый из трёх номеров доходит до модуля сразу и не реже раза в секунду', async () => {
    const { media, feeds, env, settle } = await met();
    const from = env.now();
    feeds.length = 0;
    for (let i = 0; i < 20; i++) {
      for (const kid of [7, 8, 9]) media.emit({ type: 'no-key', member: BORIS, kid });
      await settle();
      await env.advance(250);
    }
    for (const kid of [7, 8, 9]) {
      const times = feeds.flatMap(({ input }) =>
        input.type === 'worker' && input.event.kind === 'no-key' && input.event.kid === kid
          ? [input.at - from]
          : [],
      );
      expect(times[0]).toBe(0);
      expect(Math.max(...times.slice(1).map((at, i) => at - times[i]!))).toBeLessThanOrEqual(1000);
      expect(last(times)).toBeGreaterThanOrEqual(4000);
    }
  });

  it('лишнее отказано в миг прихода: в очередь оно не встаёт, сколько бы ни ждало впереди', async () => {
    const { transport, says, feeds, session, env, settle } = await met();
    const key = await says(1);
    const slow = gate();
    const { verifyKey } = await vi.importActual<typeof csk1>('..');
    vi.mocked(csk1.verifyKey).mockClear();
    vi.mocked(csk1.verifyKey).mockImplementationOnce(async (...args) => {
      await slow.passed;
      return verifyKey(...args);
    });
    feeds.length = 0;
    for (let i = 0; i < 200; i++) transport.emit(key);
    expect(session.metrics()).toMatchObject({ flood: 140 });
    await called(csk1.verifyKey);
    env.clock.now += 1000;
    // За секунду ведро прибавило четыре — хотя из очереди ещё ничего не взято.
    for (let i = 0; i < 10; i++) transport.emit(key);
    expect(session.metrics()).toMatchObject({ flood: 146 });
    slow.open();
    await settle();
    await env.advance(0);
    expect(feeds.filter(({ input }) => input.type === 'key')).toHaveLength(64);
  });

  /** Встреча, где страница не доходит до таймеров, а каждая проверка тела занимает `ms`. */
  async function untimed(ms: number) {
    const all = await met();
    const { env, says } = all;
    const machine = vi.mocked(state.createMachine).mock.results[0]!.value as Machine;
    const keys = await Promise.all(Array.from({ length: 20 }, (_, i) => says(i + 1)));
    const { verifyKey } = await vi.importActual<typeof csk1>('..');
    vi.mocked(csk1.verifyKey).mockImplementation(async (...args) => {
      env.clock.now += ms;
      return verifyKey(...args);
    });
    const late: (() => void)[] = [];
    vi.spyOn(env, 'timer').mockImplementation((_, fire) => {
      late.push(fire);
      return () => {};
    });
    all.feeds.length = 0;
    return { ...all, machine, keys, late };
  }

  it('наступивший срок модуля не ждёт таймера страницы: tick подан между заданиями, и раз', async () => {
    const { machine, keys, late, transport, feeds, env, settle } = await untimed(10);
    const due = env.now() + 25;
    const ticked = () => feeds.some(({ input }) => input.type === 'tick');
    vi.spyOn(machine, 'deadline').mockImplementation(() => (ticked() ? null : due));
    for (const key of keys) transport.emit(key);
    await settle();
    const order = feeds.map(({ input }) => input.type);
    // Срок взведён первым заданием, настал посреди третьего.
    expect(order.slice(0, 5)).toEqual(['key', 'key', 'key', 'tick', 'key']);
    expect(feeds[3]!.input.at).toBeGreaterThanOrEqual(due);
    // Страница дошла до таймеров, которых уже никто не ждёт.
    for (const fire of late) fire();
    await settle();
    expect(feeds.filter(({ input }) => input.type === 'tick')).toHaveLength(1);
    expect(feeds.filter(({ input }) => input.type === 'key')).toHaveLength(20);
  });

  it('срок, который стоит на месте tick за tick, — нарушенный договор модуля: отказ, а не вечная работа', async () => {
    const all = opened();
    const now = all.env.now();
    let deadline: number | null = null;
    scripted(() => ((deadline = now), []), { deadline: () => deadline });
    void all.session.start();
    all.transport.emit({ type: 'gap' });
    await all.settle();
    all.transport.emit({ type: 'gap' });
    await all.settle();
    expect(all.ends).toEqual(['failed']);
    expect(all.session.metrics()).toMatchObject({ lane_error: 1 });
    expect(all.feeds.filter(({ input }) => input.type === 'tick')).toHaveLength(state.NEED_BURST + 1);
  });

  it.each([
    ['сдвигается с каждым tick', 300, (tick: number) => tick],
    ['стоит, пока одно сообщение за другим называет остальных', state.NEED_BURST, () => 0],
  ])('прошедший срок %s — модуль работает: сеанс идёт дальше', async (_, ticks, moved) => {
    const all = opened();
    const past = all.env.now() - 1000;
    let deadline: number | null = null;
    let served = 0;
    const script = ({ type }: Input) => {
      if (type === 'tick') served++;
      deadline = served < ticks ? past + moved(served) : null;
      return [];
    };
    scripted(script, { deadline: () => deadline });
    void all.session.start();
    await all.settle();
    all.transport.emit({ type: 'gap' });
    await all.settle();
    // Остаток не ждёт: он подан тут же, без таймеров.
    expect(served).toBe(ticks);
    expect([all.ends, all.env.clock.pending]).toEqual([[], []]);
  });

  it('таймер, сработавший внутри самого вызова, — то же, что сработавший сразу после', async () => {
    const all = opened();
    const timer = all.env.timer.bind(all.env);
    all.env.timer = (at, fire) => (at <= all.env.now() ? (fire(), () => {}) : timer(at, fire));
    const past = all.env.now() - 1000;
    let served = 0;
    const script = ({ type }: Input) => {
      if (type === 'tick') served++;
      return [];
    };
    scripted(script, { deadline: () => (served < 5 ? past + served : null) });
    void all.session.start();
    await all.settle();
    all.transport.emit({ type: 'gap' });
    await all.settle();
    expect(served).toBe(5);
    expect([all.ends, all.env.clock.pending]).toEqual([[], []]);
  });

  it('своя отметка тоже: наступил её срок — она ушла, и раз', async () => {
    const all = await met();
    const { transport, env, media, settle } = all;
    transport.auto = () => 'ok';
    await env.advance(2000);
    expect(all.session.view().send?.active).toBeGreaterThan(0);
    const { verifyKey } = await vi.importActual<typeof csk1>('..');
    const keys = await Promise.all(Array.from({ length: 20 }, (_, i) => all.says(i + 1)));
    vi.mocked(csk1.verifyKey).mockImplementation(async (...args) => {
      env.clock.now += 1000;
      return verifyKey(...args);
    });
    const beats = transport.commands('beat').length;
    // Таймеры стоят: время идёт вместе с работой, а страница до них не доходит.
    for (const key of keys) transport.emit(key);
    await settle();
    expect(transport.commands('beat')).toHaveLength(beats + 1);
    await env.advance(0);
    expect(transport.commands('beat')).toHaveLength(beats + 1);
    expect(media.of('setPublish').at(-1)).toEqual([true]);
  });

  it('миги входов не убывают, в каком бы порядке ни пришли срочные и обычные', async () => {
    const { transport, media, session, says, env, feeds, settle } = await met();
    const { int } = random(12);
    feeds.length = 0;
    for (let i = 0; i < 60; i++) {
      env.clock.now += int(0, 7);
      const acts = [
        () => transport.emit({ type: 'gap' }),
        () => transport.emit({ type: 'socket', connected: true }),
        () => transport.emit(inside(ANNA, BORIS)),
        () => media.emit({ type: 'counter', generation: 900 }),
        () => session.approve(VERA),
      ];
      if (int(0, 2)) transport.emit(await says(i + 1));
      else acts[int(0, acts.length - 1)]!();
      if (int(0, 9) === 0) await settle();
    }
    await settle();
    const stamps = feeds.map(({ input }) => input.at);
    expect(stamps.length).toBeGreaterThanOrEqual(60);
    expect(stamps).toEqual([...stamps].sort((a, b) => a - b));
    const seen = new Set(feeds.map(({ input }) => input.type));
    expect(seen.size).toBeGreaterThanOrEqual(5);
  });

  it('ответ на чтение: вход cards не обгоняет карточек своего ответа, а снимок обгоняет и их', async () => {
    const { transport, feeds, settle } = await started({}, [ANNA, BORIS, VERA]);
    const cards = await Promise.all(
      [BORIS, VERA].map(async (member) => ({ member, card: (await row(member)).card.bytes })),
    );
    const slow = gate();
    const { acceptCard } = await vi.importActual<typeof csk1>('..');
    vi.mocked(csk1.acceptCard).mockClear();
    vi.mocked(csk1.acceptCard).mockImplementationOnce(async (...args) => {
      await slow.passed;
      return acceptCard(...args);
    });
    feeds.length = 0;
    transport.reads[0]!.answer(cards);
    await called(csk1.acceptCard);
    transport.emit(inside(ANNA, BORIS, VERA));
    slow.open();
    await settle();
    expect(feeds.map(({ input }) => input.type)).toEqual(['card', 'snapshot', 'card', 'cards']);
  });

  it('ответ на чтение карточек: сначала сами карточки, потом один вход cards', async () => {
    const { transport, feeds, settle } = await started({}, [ANNA, BORIS, VERA]);
    const [boris, vera] = [await row(BORIS), await row(VERA)];
    expect(transport.reads[0]!.members).toEqual([BORIS, VERA]);
    feeds.length = 0;
    transport.reads[0]!.answer([
      { member: BORIS, card: boris.card.bytes },
      { member: BORIS, card: sequence(300) },
      { member: VERA, card: vera.card.bytes },
    ]);
    await settle();
    expect(feeds.map(({ input }) => input.type)).toEqual(['card', 'card', 'cards']);
    expect(last(feeds).input).toMatchObject({ request: 1, ok: true });
  });

  it('чтение карточек не удалось — cards с ok: false', async () => {
    const { transport, feeds, settle } = await started({}, [ANNA, BORIS]);
    transport.reads[0]!.answer(null);
    await settle();
    expect(last(feeds).input).toMatchObject({ type: 'cards', request: 1, ok: false });
  });
});

describe('род каждого задания [О1]', () => {
  const [GLEB, DORA, EGOR] = ['4', '5', '6'].map((digit) => BORIS.replaceAll('2', digit)) as [
    Member,
    Member,
    Member,
  ];
  type Base = Opened & { boris: Identity; says: (g?: number) => Promise<TransportEvent> };
  type Arrive = () => void;
  type Case = [kind: 'срочное' | 'обычное', arrive: (all: Base) => Arrive | Promise<Arrive>, mark?: string];
  const media =
    (event: MediaEvent) =>
    (all: Base): Arrive =>
    () =>
      all.media.emit(event);
  const packet = (kind: 'need' | 'beat', from: Member, data: Uint8Array): TransportEvent => ({
    ...{ type: 'packet', kind, from, data, box: null },
  });

  /** Каждый вход модуля: новый вид без строки здесь не соберётся. `fault` в очереди не стоит: он подан на месте. */
  const INPUTS: Record<Exclude<Input['type'], 'fault'>, Case> = {
    socket: [
      'срочное',
      ({ transport }) =>
        () =>
          transport.emit({ type: 'socket', connected: false }),
    ],
    gap: [
      'срочное',
      ({ transport }) =>
        () =>
          transport.emit({ type: 'gap' }),
    ],
    snapshot: [
      'срочное',
      ({ transport }) =>
        () =>
          transport.emit(inside(ANNA, BORIS)),
    ],
    worker: ['срочное', media({ type: 'started' })],
    posted: [
      'срочное',
      ({ transport }) => {
        const pending = last(transport.posted.filter(({ command }) => command.kind === 'key'));
        return () => pending.answer('ok');
      },
    ],
    armed: [
      'срочное',
      ({ transport }) =>
        () =>
          last(transport.posted).answer('ok'),
    ],
    approve: [
      'срочное',
      ({ session }) =>
        () =>
          session.approve(GLEB),
    ],
    tick: [
      'срочное',
      ({ env }) =>
        () =>
          void (env.clock.now += 10_000),
    ],
    card: [
      'обычное',
      async ({ transport }) => {
        const { bytes } = (await row(EGOR)).card;
        return () => transport.emit({ type: 'card', member: EGOR, card: bytes });
      },
      `feed card ${EGOR}`,
    ],
    cards: [
      'обычное',
      ({ transport }) =>
        () =>
          last(transport.reads).answer([]),
    ],
    held: [
      'обычное',
      async ({ transport }) => {
        const { card, ik } = await row(DORA);
        const generation = { g: 1, run: 1, list: [(await row(GLEB)).card.hid] };
        const { bytes: data } = await csk1.buildKey(generation, card, ik.privateKey);
        return () => transport.emit({ type: 'packet', kind: 'key', from: DORA, data, box: null });
      },
    ],
    key: [
      'обычное',
      async ({ transport, says }) => {
        const key = await says(1);
        return () => transport.emit(key);
      },
    ],
    need: [
      'обычное',
      ({ transport, boris }) => {
        const asks = [{ sender: csk1.uuidToBytes(ANNA)!, haveList: 0, haveKey: 0 }];
        const { bytes } = csk1.buildNeed(boris.room, csk1.uuidToBytes(BORIS)!, asks, []);
        return () => transport.emit(packet('need', BORIS, bytes));
      },
    ],
    ahead: [
      'обычное',
      async ({ transport, boris }) => {
        const beat = await csk1.buildBeat(boris.room, csk1.uuidToBytes(BORIS)!, 9, 0, sequence(32));
        return () => transport.emit(packet('beat', BORIS, beat.bytes));
      },
    ],
  };
  const OTHERS: Record<string, Case> = {
    'событие counter': ['срочное', media({ type: 'counter', generation: 1 }), 'feed worker'],
    'событие no-key': ['срочное', media({ type: 'no-key', member: BORIS, kid: 1 }), 'feed worker'],
    'событие first-open': [
      'срочное',
      media({ type: 'first-open', member: BORIS, generation: 1, at: 1 }),
      'feed worker',
    ],
    'событие exhausted': [
      'срочное',
      media({ type: 'exhausted', member: BORIS, generation: 1 }),
      'feed worker',
    ],
    'своя карточка с новым сокетом': [
      'срочное',
      async ({ transport, settle }) => {
        last(transport.posted).answer('lost');
        await settle();
        return () => transport.emit({ type: 'socket', connected: true });
      },
      'post card',
    ],
    'своя карточка по сроку': [
      'срочное',
      async ({ transport, env, settle }) => {
        last(transport.posted).answer('lost');
        await settle();
        return () => void (env.clock.now += 1500);
      },
      'post card',
    ],
    'своя отметка': [
      'обычное',
      ({ env }) =>
        () =>
          void (env.clock.now += 17_000),
      'post beat',
    ],
  };
  /** Карточка ядром ещё не принята: только до этого её повторяют и ждут о ней ответа. */
  const UNARMED = ['armed', 'своя карточка с новым сокетом', 'своя карточка по сроку'];

  async function base(name: string): Promise<Base> {
    let trace: string[] = [];
    const onFeed = (input: Input) =>
      void trace.push(`feed ${input.type}${input.type === 'card' ? ` ${input.card.member}` : ''}`);
    if (!UNARMED.includes(name)) {
      const all = await met({ onFeed });
      return { ...all, trace: (trace = all.trace) };
    }
    const all = opened({ onFeed });
    all.transport.greeting = [{ type: 'socket', connected: true }, inside(ANNA, BORIS)];
    void all.session.start();
    await all.settle();
    trace = all.trace;
    return { ...all, boris: await row(BORIS), says: () => Promise.reject(new Error('not armed')) };
  }

  it.each([...Object.entries(INPUTS), ...Object.entries(OTHERS)])(
    '%s: срочное проходит вперёд ждущего обычного, обычное — после него',
    async (name, [kind, arrive, mark = `feed ${name}`]) => {
      const all = await base(name);
      const { transport, trace, settle } = all;
      const act = await arrive(all);
      const cards = await Promise.all([VERA, GLEB].map(async (member) => (await row(member)).card));
      const slow = gate();
      vi.mocked(csk1.acceptCard).mockClear();
      vi.mocked(csk1.acceptCard).mockImplementationOnce(async () => (await slow.passed, cards[0]!));
      trace.length = 0;
      transport.emit({ type: 'card', member: VERA, card: cards[0]!.bytes });
      transport.emit({ type: 'card', member: GLEB, card: cards[1]!.bytes });
      await called(csk1.acceptCard);
      act();
      await new Promise((resolve) => setImmediate(resolve));
      expect(trace.filter((it) => it.startsWith('feed'))).toEqual([]);
      slow.open();
      await settle();
      const order = [`feed card ${VERA}`, mark, `feed card ${GLEB}`].map((it) => trace.indexOf(it));
      expect(order).not.toContain(-1);
      const [running, own, waiting] = order as [number, number, number];
      expect(running).toBeLessThan(Math.min(own, waiting));
      expect(own < waiting ? 'срочное' : 'обычное').toBe(kind);
    },
  );

  it('выпущенное карточкой — обычное: вперёд прочих обычных, но после срочного', async () => {
    const { transport, feeds, settle } = await started({}, [ANNA, BORIS]);
    const [boris, gleb] = [await row(BORIS), await row(GLEB)];
    const me = await csk1.acceptCard(
      transport.commands('card')[0]!.data as Bytes,
      boris.room,
      csk1.uuidToBytes(ANNA)!,
    );
    const { bytes: data } = await csk1.buildKey(
      { g: 1, run: 1, list: [me!.hid] },
      boris.card,
      boris.ik.privateKey,
    );
    transport.emit({ type: 'packet', kind: 'key', from: BORIS, data, box: null });
    await settle();
    expect(last(feeds).input.type).toBe('held');
    const slow = gate();
    vi.mocked(csk1.acceptCard).mockClear();
    vi.mocked(csk1.acceptCard).mockImplementationOnce(async () => (await slow.passed, boris.card));
    feeds.length = 0;
    transport.emit({ type: 'card', member: BORIS, card: boris.card.bytes });
    transport.emit({ type: 'card', member: GLEB, card: gleb.card.bytes });
    await called(csk1.acceptCard);
    transport.emit({ type: 'gap' });
    slow.open();
    await settle();
    expect(feeds.map(({ input }) => input.type)).toEqual(['card', 'gap', 'key', 'card']);
  });
});

describe('конец сеанса [О3]', () => {
  /** Сеанс с живыми секретами: свои поколения и секрет Бориса. */
  async function busy() {
    const all = await met();
    all.transport.emit(await all.says());
    await all.settle();
    expect(all.session.metrics()).toMatchObject({ secrets_peers: 1 });
    expect(all.session.metrics().secrets_own).toBeGreaterThan(0);
    return all;
  }

  /** После конца: секретов нет, порты молчат, блокировка свободна, о конце сказано один раз. */
  async function over(all: Opened, why: string) {
    const { session, transport, media, env, trace, ends, feeds } = all;
    expect(ends).toEqual([why]);
    expect(session.metrics()).toMatchObject({ secrets_own: 0, secrets_peers: 0 });
    const [proof] = vi.mocked(csk1.linkProofKey).mock.settledResults.slice(0, 1);
    expect(wiped(proof!.value as Bytes)).toBe(true);
    expect([env.locks!.size, transport.subscribed, media.subscribed]).toEqual([0, 0, 0]);
    expect(env.clock.pending).toEqual([]);
    const [calls, inputs] = [trace.length, feeds.length];
    for (const { answer } of transport.posted) answer('ok');
    session.approve(BORIS);
    session.stop();
    await env.advance(120_000);
    expect([trace.length, feeds.length, ends]).toEqual([calls, inputs, [why]]);
    expect(session.peer(BORIS)).toBeNull();
    expect(session.view().publish).toBe(false);
  }

  /** Поколения сеанса Анны — все, кроме построенных руками теста за Бориса. */
  const own = async (all: { mine: csk1.Card }) =>
    (await generations()).filter(
      (it) => it.origin === 'received' || toHex(it.sender) === toHex(all.mine.helloId),
    );

  it('stop: запрет публикации, предел построенному, строки забыты, всё затёрто', async () => {
    const all = await busy();
    const { built } = all.session.view().send!;
    all.media.calls.length = 0;
    all.session.stop();
    expect(all.media.calls).toEqual([
      ['setPublish', false],
      ['expireSendKeys', built, all.env.now()],
      ['forget', BORIS],
    ]);
    const secrets = (await own(all)).flatMap(secretsOf);
    expect(secrets.length).toBeGreaterThan(7);
    expect(secrets.every(wiped)).toBe(true);
    // Вид — как у модуля, кончившего самого себя: «остановлено человеком» ему сказать нечем.
    expect(all.session.view()).toMatchObject({ phase: 'ended', publish: false, rcp: [], ask: [], tiles: [] });
    await over(all, 'stopped');
  });

  it('встреча кончилась — своя строка больше не внутри: ended', async () => {
    const all = await busy();
    all.transport.emit({ type: 'snapshot', seq: 9, rows: [], telegram: false });
    await all.settle();
    expect((await own(all)).flatMap(secretsOf).every(wiped)).toBe(true);
    expect(all.media.of('setPublish').at(-1)).toEqual([false]);
    await over(all, 'ended');
  });

  it('отказ: failed', async () => {
    const all = await busy();
    all.media.breakDown('addReceiveKey');
    all.transport.emit(await all.says(2));
    await all.settle();
    expect((await own(all)).flatMap(secretsOf).every(wiped)).toBe(true);
    await over(all, 'failed');
  });

  it('stop посреди действия: секрет, выведенный после конца, затёрт, команда не ушла, отказа не сказано', async () => {
    const boris = await row(BORIS);
    const pin = effect({ type: 'card.pin', member: BORIS, helloId: toHex(boris.card.helloId) });
    scripted(on('card', pin, postKey(1, { list: [toHex(boris.card.hid)], boxes: [BORIS] })));
    for (const stopIn of ['freshGeneration', 'sealBox'] as const) {
      vi.clearAllMocks();
      const all = opened();
      if (stopIn === 'sealBox')
        scripted(on('card', pin, postKey(1, { list: [toHex(boris.card.hid)], boxes: [BORIS] })));
      void all.session.start();
      await all.settle();
      const slow = gate();
      const actual = await vi.importActual<typeof csk1>('..');
      vi.mocked(csk1[stopIn] as (...args: unknown[]) => Promise<unknown>).mockImplementationOnce(
        async (...args) => {
          const result = await (actual[stopIn] as (...args: unknown[]) => Promise<unknown>)(...args);
          await slow.passed;
          return result;
        },
      );
      all.transport.emit({ type: 'card', member: BORIS, card: boris.card.bytes });
      await called(csk1[stopIn]);
      all.session.stop();
      slow.open();
      await all.settle();
      expect(all.transport.commands('key')).toEqual([]);
      expect((await generations()).flatMap(secretsOf).every(wiped)).toBe(true);
      expect(all.ends).toEqual(['stopped']);
      expect(all.session.metrics()).not.toHaveProperty('action_error');
    }
  });

  it('stop, пока открытый пакет ещё в задании: к первому чужому вызову конца секрет затёрт', async () => {
    const all = await met({ onFeed: ({ type }) => type === 'key' && all.session.stop() });
    const left: boolean[] = [];
    vi.spyOn(all.media, 'setPublish').mockImplementation(() => {
      const [box] = vi.mocked(csk1.openBox).mock.settledResults;
      left.push(secretsOf(box!.value as Generation).every(wiped));
    });
    all.transport.emit(await all.says());
    await all.settle();
    expect(left).toEqual([true]);
    expect(all.ends).toEqual(['stopped']);
  });

  it('секрет из пакета, который модуль не велел сохранить, затёрт в том же задании', async () => {
    const boris = await row(BORIS);
    const pinned = { helloId: toHex(boris.card.helloId), hid: toHex(boris.card.hid) };
    scripted(on('card', { type: 'card.pin', member: BORIS, helloId: pinned.helloId }), {
      pinned: () => pinned,
    });
    const all = opened();
    all.transport.greeting = [{ type: 'socket', connected: true }];
    void all.session.start();
    await all.settle();
    all.transport.emit({ type: 'card', member: BORIS, card: boris.card.bytes });
    await all.settle();
    const me = (await csk1.acceptCard(
      all.transport.commands('card')[0]!.data as Bytes,
      boris.room,
      csk1.uuidToBytes(ANNA)!,
    ))!;
    const generation = await csk1.freshGeneration(boris.room, boris.card.helloId, 1, sequence(32, 9));
    const body = await csk1.buildKey({ g: 1, run: 1, list: [me.hid] }, boris.card, boris.ik.privateKey);
    const pair = await csk1.pairKey(boris.ek.privateKey, me.ekKey);
    const box = await csk1.sealBox(pair, body, me, generation, sequence(12));
    all.transport.emit({ type: 'packet', kind: 'key', from: BORIS, data: body.bytes, box });
    await all.settle();
    expect(last(all.feeds).input).toMatchObject({ type: 'key', box: 'opened' });
    const opened1 = vi.mocked(csk1.openBox).mock.settledResults[0]!.value as Generation;
    expect(secretsOf(opened1).every(wiped)).toBe(true);
    expect(all.session.metrics()).toMatchObject({ secrets_peers: 0 });
    expect(all.ends).toEqual([]);
  });

  it.each(['gap', 'fault'] as const)(
    'stop из наблюдателя входа %s — порты после него молчат',
    async (when) => {
      let calls = -1;
      const limits: Effect[] = [
        { type: 'send.expire', upTo: 1, at: 1 },
        { type: 'publish', allowed: true },
      ];
      const wrong: Effect = { type: 'post.again', id: 3 };
      scripted((input) => (input.type === when ? limits : input.type === 'gap' ? [wrong] : []));
      const all: Opened = opened({
        onFeed: (input) => {
          if (input.type !== when) return;
          all.session.stop();
          calls = all.media.calls.length;
        },
      });
      void all.session.start();
      await all.settle();
      all.transport.emit({ type: 'gap' });
      await all.settle();
      expect(calls).toBeGreaterThan(0);
      expect(all.media.calls).toHaveLength(calls);
      expect(all.ends).toEqual(['stopped']);
    },
  );

  it('возврат новой строкой: onRejoin вместо onEnd, после закрывающих действий и затирания', async () => {
    const seen: unknown[] = [];
    const [closed] = [{ ...VIEW, phase: 'ended', publish: false } as const];
    let phase: View = VIEW;
    scripted(
      (input) => {
        if (input.type !== 'gap') return input.type === 'socket' ? [postKey(1)] : [];
        phase = closed;
        return [
          { type: 'rejoin' },
          { type: 'publish', allowed: false },
          { type: 'send.expire', upTo: 1, at: 5 },
          { type: 'view' },
        ];
      },
      { view: () => phase },
    );
    const all: Opened = opened({
      onRejoin: () =>
        seen.push(
          all.media.calls.map(([name]) => name),
          all.session.metrics().secrets_own,
        ),
    });
    all.transport.greeting = [{ type: 'socket', connected: true }];
    void all.session.start();
    await all.settle();
    all.transport.emit({ type: 'gap' });
    await all.settle();
    expect(seen).toEqual([['setPublish', 'expireSendKeys', 'setPublish'], 0]);
    expect(all.ends).toEqual([]);
    expect(all.env.locks!.size).toBe(0);
    all.session.stop();
    expect(all.ends).toEqual([]);
  });
});

describe('свой ключ — только из своего секрета [О4]', () => {
  it('чужое сообщение key не меняет ни своих поколений, ни ключа отправки', async () => {
    const { session, media, env, says, transport, settle } = await met();
    const before = [session.view().send, media.of('setSendKey').length, env.drawn.length];
    const built = () =>
      [csk1.freshGeneration, csk1.continuedGeneration].map((it) => vi.mocked(it).mock.calls.length);
    const [fresh, continued] = built();
    transport.emit(await says(1));
    transport.emit(await says(2));
    await settle();
    expect(session.metrics()).toMatchObject({ secrets_peers: 2 });
    expect([session.view().send, media.of('setSendKey').length, env.drawn.length]).toEqual(before);
    // Два новых вызова — самого теста, за Бориса.
    expect(built()).toEqual([fresh! + 2, continued]);
  });
});

describe('закрытый отказ [О5]', () => {
  it.each(['old', 'reused'] as const)(
    'слой медиа ответил %s на ключ отправки — остановка',
    async (answer) => {
      const { session, transport, media, ends, feeds, settle } = opened();
      transport.greeting = [{ type: 'socket', connected: true }, inside(ANNA)];
      void session.start();
      await settle();
      media.answerSendKey(answer);
      transport.posted[0]!.answer('ok');
      await settle();
      expect(ends).toEqual(['failed']);
      expect(last(feeds).input.type).toBe('fault');
      // Публикацию, стоявшую в списке за ключом, никто не разрешил.
      expect(media.of('setPublish').some(([allowed]) => allowed)).toBe(false);
      expect(media.of('setPublish')).toContainEqual([false]);
      expect(media.of('expireSendKeys')).toContainEqual([1, expect.any(Number)]);
      expect(session.metrics()).toMatchObject({ action_error: 1 });
    },
  );

  it('слой медиа ответил off — сеанс живёт', async () => {
    const { session, transport, media, ends, settle } = opened();
    transport.greeting = [{ type: 'socket', connected: true }, inside(ANNA)];
    void session.start();
    await settle();
    media.answerSendKey('off');
    transport.posted[0]!.answer('ok');
    await settle();
    expect(ends).toEqual([]);
    expect(session.metrics()).toMatchObject({ send_key_off: 1 });
  });

  const keepOf = (over: object) => effect({ type: 'secret.keep', from: BORIS, g: 1, run: 1, ...over });
  it.each<[string, Effect]>([
    ['вывести из секрета, которого нет', { type: 'secret.derive', from: BORIS, base: 1, g: 2, run: 1 }],
    ['сохранить секрет, которого в задании нет', keepOf({})],
    ['закрепить карточку, которой в задании нет', { type: 'card.pin', member: BORIS, helloId: 'aa' }],
    ['открепить карточку, которой нет', { type: 'card.unpin', member: BORIS, helloId: 'aa' }],
    ['шифровать поколением, которого нет', { type: 'send.use', g: 1, keyFrame: false }],
    [
      'поставить ключ, которого нет',
      { type: 'receive.set', from: BORIS, g: 1, silentAt: null, dropAt: null },
    ],
    ['повторить команду, которой не было', { type: 'post.again', id: 3 }],
  ])('велено %s — остановка', async (_, wrong) => {
    const fed: string[] = [];
    scripted((input) => (fed.push(input.type), input.type === 'gap' ? [wrong] : []));
    const { transport, media, ends, session, settle } = opened();
    void session.start();
    await settle();
    transport.emit({ type: 'gap' });
    transport.emit({ type: 'gap' });
    await settle();
    expect(fed).toEqual(['gap', 'fault']);
    expect(ends).toEqual(['failed']);
    expect(media.of('setPublish')).toEqual([[false]]);
  });

  it('после сбоя остаток списка не исполняется', async () => {
    scripted(on('gap', effect({ type: 'post.again', id: 3 }), effect({ type: 'publish', allowed: true })));
    const { transport, media, session, settle } = opened();
    void session.start();
    await settle();
    transport.emit({ type: 'gap' });
    await settle();
    expect(media.of('setPublish')).toEqual([[false]]);
  });

  it('stop внутри отправки: остаток списка не исполнен, наблюдателя после конца не зовут', async () => {
    const need = effect({ type: 'post.need', asks: [{ member: BORIS, haveList: 0, haveKey: 0 }], vias: [] });
    scripted(on('gap', need, effect({ type: 'metric', name: 'fault' }), effect({ type: 'view' })));
    const { transport, session, ends, views, settle } = opened();
    void session.start();
    await settle();
    vi.spyOn(transport, 'post').mockImplementation(async () => (session.stop(), 'ok'));
    transport.emit({ type: 'gap' });
    await settle();
    expect(transport.post).toHaveBeenCalledTimes(1);
    expect([ends, views]).toEqual([['stopped'], []]);
    expect(session.metrics()).not.toHaveProperty('fault');
  });

  it.each(['fault', 'gap'] as const)(
    'порт отказал в одном из действий остановки (%s) — остальные исполнены',
    async (way) => {
      let phase: View = VIEW;
      const closing: Effect[] = [
        { type: 'publish', allowed: false },
        { type: 'send.expire', upTo: 7, at: 70 },
        { type: 'receive.remove', from: BORIS, g: 1 },
        { type: 'post.again', id: 3 },
        { type: 'metric', name: 'fault' },
        { type: 'view' },
      ];
      scripted(
        (input) => {
          if (input.type === 'gap' && way === 'fault') return [{ type: 'post.again', id: 3 }];
          if (input.type !== way) return [];
          phase = { ...VIEW, phase: way === 'fault' ? 'failed' : 'ended', publish: false };
          return closing;
        },
        { view: () => phase },
      );
      const { transport, media, ends, session, env, settle } = opened();
      void session.start();
      await settle();
      media.breakDown('setPublish');
      media.breakDown('removeReceiveKey');
      transport.emit({ type: 'gap' });
      await settle();
      expect(media.of('expireSendKeys')).toEqual([[7, 70]]);
      expect(media.of('removeReceiveKey')).toEqual([[BORIS, 1]]);
      expect(session.metrics()).toMatchObject({ fault: 1 });
      expect(ends).toEqual([way === 'fault' ? 'failed' : 'ended']);
      expect([env.locks!.size, transport.subscribed, media.subscribed]).toEqual([0, 0, 0]);
    },
  );

  it('закреплена только проверенная карточка — та, чей helloId назвал модуль', async () => {
    const boris = await row(BORIS);
    scripted(on('card', { type: 'card.pin', member: BORIS, helloId: toHex(sequence(32)) }));
    const { transport, ends, session, settle } = opened();
    void session.start();
    await settle();
    transport.emit({ type: 'card', member: BORIS, card: boris.card.bytes });
    await settle();
    expect(ends).toEqual(['failed']);
  });

  it('сохранён только секрет, о котором говорит действие: другое поколение или отрезок — остановка', async () => {
    for (const wrong of [keepOf({ g: 2, run: 2 }), keepOf({ run: 2 }), keepOf({ from: VERA })]) {
      vi.clearAllMocks();
      const all = await met();
      const feed = vi.spyOn(vi.mocked(state.createMachine).mock.results[0]!.value as Machine, 'feed');
      const key = await all.says();
      feed.mockImplementationOnce(() => [wrong]);
      all.transport.emit(key);
      await all.settle();
      expect(all.ends).toEqual(['failed']);
      const candidate = vi.mocked(csk1.openBox).mock.settledResults[0]!.value as Generation;
      expect(secretsOf(candidate).every(wiped)).toBe(true);
    }
  });

  it('секрет основы не ведёт к поколению тела — остановка: выводят только внутри отрезка', async () => {
    const all = await met();
    all.transport.emit(await all.says(1));
    await all.settle();
    const feed = vi.spyOn(vi.mocked(state.createMachine).mock.results[0]!.value as Machine, 'feed');
    const key = await all.says(2);
    feed.mockImplementationOnce(() => [{ type: 'secret.derive', from: BORIS, base: 1, g: 2, run: 2 }]);
    all.transport.emit(key);
    await all.settle();
    expect(all.ends).toEqual(['failed']);
  });

  it('отказ ядра и потеря команды сеанс не останавливают', async () => {
    for (const result of ['lost', 'rate', 'rejected'] as const) {
      const { ends, transport, env } = await met();
      last(transport.posted).answer(result);
      await env.advance(3000);
      expect(ends).toEqual([]);
      expect(transport.commands('key').length).toBeGreaterThan(1);
    }
  });

  it('мусор на входе — тишина и счётчики', async () => {
    const { ends, transport, session, settle } = await met();
    transport.emit({ type: 'card', member: VERA, card: sequence(300) });
    for (const kind of ['key', 'need', 'beat'] as const)
      transport.emit({ type: 'packet', kind, from: BORIS, data: sequence(100), box: sequence(20) });
    transport.emit({ type: 'packet', kind: 'key', from: 'not a row', data: new Uint8Array(0), box: null });
    await settle();
    expect(ends).toEqual([]);
    expect(session.metrics()).toMatchObject({
      ...{ card_bad: 1, key_bad: 1, need_bad: 1, beat_bad: 1, row_bad: 1 },
    });
  });

  it.each([
    ['отклонено', () => Promise.reject(new Error('refused'))],
    [
      'брошено сразу',
      () => {
        throw new Error('refused');
      },
    ],
  ])('чтение карточек %s — то же, что не удалось', async (_, refuse) => {
    const { transport, feeds, settle, session } = opened();
    transport.auto = () => 'ok';
    transport.greeting = [{ type: 'socket', connected: true }, inside(ANNA, BORIS)];
    vi.spyOn(transport, 'readCards').mockImplementationOnce(refuse);
    void session.start();
    await settle();
    expect(feeds.map(({ input }) => input)).toContainEqual(
      expect.objectContaining({ type: 'cards', ok: false }),
    );
  });

  it.each([
    ['отдал другому', (bytes: Uint8Array) => structuredClone(bytes.buffer, { transfer: [bytes.buffer] })],
    ['занял снова', (bytes: Uint8Array) => bytes.fill(0)],
  ])('адаптер %s буфер карточки, как только отдал её: сеанс держит свою копию', async (_, after) => {
    const { transport, session, env } = await started({}, [ANNA, BORIS, VERA]);
    const [boris, vera] = [(await row(BORIS)).card.bytes.slice(), (await row(VERA)).card.bytes.slice()];
    transport.emit({ type: 'card', member: BORIS, card: boris });
    after(boris);
    transport.reads[0]!.answer([{ member: VERA, card: vera }]);
    await Promise.resolve().then(() => {});
    after(vera);
    await env.advance(500);
    expect([BORIS, VERA].map((member) => session.peer(member)?.name)).toEqual(['2', '3']);
    expect(session.metrics()).not.toHaveProperty('event_bad');
    expect(session.view().phase).toBe('running');
  });

  it('порт не дал подписаться — остановка, и от другого порта сеанс отписан', async () => {
    const { transport, media, session, ends, env } = opened();
    vi.spyOn(transport, 'subscribe').mockImplementation(() => {
      throw new Error('refused');
    });
    expect(await session.start()).toEqual({ ok: false, reason: 'stopped' });
    expect([media.subscribed, env.locks!.size, ends]).toEqual([0, 0, ['failed']]);
  });

  it('исключение при подготовке входа — свой сбой: сразу fault, и следующего события уже нет', async () => {
    const { ends, feeds, media, transport, session, settle } = await met();
    const count = feeds.length;
    vi.mocked(csk1.unverifiedCardIds).mockRejectedValueOnce(new Error('refused'));
    transport.emit({ type: 'card', member: VERA, card: (await row(VERA)).card.bytes });
    transport.emit({ type: 'card', member: BORIS, card: sequence(300) });
    await settle();
    expect(feeds.slice(count).map(({ input }) => input.type)).toEqual(['fault']);
    expect(session.metrics()).toMatchObject({ prepare_error: 1, secrets_own: 0, secrets_peers: 0 });
    expect(media.of('setPublish').at(-1)).toEqual([false]);
    expect(ends).toEqual(['failed']);
  });

  it('не вышло согласовать ключ для чужого пакета — тоже свой сбой', async () => {
    const { ends, transport, session, says, settle } = await met();
    const key = await says(1);
    vi.mocked(csk1.openBox).mockRejectedValueOnce(new Error('refused'));
    transport.emit(key);
    await settle();
    expect(session.metrics()).toMatchObject({ prepare_error: 1 });
    expect(ends).toEqual(['failed']);
  });

  it('исключение наблюдателя — не сбой оболочки', async () => {
    const thrower = () => {
      throw new Error('observer');
    };
    const { session, transport, env, ends } = opened({ onView: thrower, onFeed: thrower, onEnd: thrower });
    transport.auto = () => 'ok';
    transport.greeting = [{ type: 'socket', connected: true }, inside(ANNA)];
    expect(await session.start()).toEqual({ ok: true });
    await env.advance(1000);
    expect(session.view().phase).toBe('running');
    session.stop();
    expect(env.locks!.size).toBe(0);
    expect(ends).toEqual([]);
  });

  it('модуль бросил, хотя обещал не бросать, — тоже закрытая остановка', async () => {
    scripted(() => {
      throw new Error('broken promise');
    });
    const { transport, media, ends, session, settle } = opened();
    void session.start();
    await settle();
    transport.emit({ type: 'gap' });
    await settle();
    expect(ends).toEqual(['failed']);
    expect(media.of('setPublish')).toEqual([[false]]);
  });
});

describe('таймер', () => {
  it('после каждого задания взведён ровно один — на deadline() модуля; null — ни одного', async () => {
    let deadline: number | null = null;
    scripted(() => [], { deadline: () => deadline });
    const { transport, env, session, feeds, settle } = opened();
    void session.start();
    await settle();
    expect(env.clock.pending).toEqual([]);
    for (const next of [env.now() + 500, env.now() + 200, null, env.now() + 900]) {
      deadline = next;
      transport.emit({ type: 'gap' });
      transport.emit({ type: 'gap' });
      await settle();
      expect(env.clock.pending).toEqual(next === null ? [] : [next]);
    }
    feeds.length = 0;
    const due = env.now() + 900;
    await env.advance(899);
    expect(feeds).toEqual([]);
    deadline = null;
    await env.advance(1);
    expect(feeds.map(({ input }) => input)).toEqual([{ type: 'tick', at: due }]);
    expect(env.clock.pending).toEqual([]);
  });
});

describe('просьба снимка', () => {
  /** Модуль просит снимок на каждое событие воркера. */
  async function asking() {
    scripted(on('worker', { type: 'read.snapshot' }));
    const all = opened();
    void all.session.start();
    await all.settle();
    const ask = async () => {
      all.media.emit({ type: 'started' });
      await all.settle();
      return all.transport.snapshotReads;
    };
    return { ...all, ask };
  }

  it('после пропуска и после входа сокета сеанс просит снимок сам, вслед за действиями входа', async () => {
    scripted(() => []);
    const { transport, session, trace, settle } = opened();
    void session.start();
    await settle();
    const after = async (event: TransportEvent) => {
      trace.length = 0;
      transport.emit(event);
      await settle();
      return trace.filter((call) => !call.startsWith('post'));
    };
    expect(await after({ type: 'socket', connected: true })).toEqual(['feed socket', 'readSnapshot']);
    expect(await after(inside(ANNA))).toEqual(['feed snapshot']);
    expect(await after({ type: 'gap' })).toEqual(['feed gap', 'readSnapshot']);
    expect(await after({ type: 'socket', connected: false })).toEqual(['feed socket']);
    // Просьба без сокета ответа не дождётся: вошёл — просят снова.
    expect(await after({ type: 'gap' })).toEqual(['feed gap', 'readSnapshot']);
    expect(await after({ type: 'socket', connected: true })).toEqual(['feed socket', 'readSnapshot']);
  });

  it('вход, на котором сеанс кончился, снимка не просит; порт отказал в просьбе — остановка', async () => {
    const all = opened({ onFeed: ({ type }) => type === 'gap' && all.session.stop() });
    void all.session.start();
    await all.settle();
    all.transport.emit({ type: 'gap' });
    await all.settle();
    expect(all.transport.snapshotReads).toBe(0);

    const { transport, session, ends, settle } = opened();
    vi.spyOn(transport, 'readSnapshot').mockImplementation(() => {
      throw new Error('refused');
    });
    void session.start();
    await settle();
    transport.emit({ type: 'gap' });
    await settle();
    expect(ends).toEqual(['failed']);
  });

  it('десять подряд — одна; после снимка следующая уходит', async () => {
    const { ask, transport } = await asking();
    for (let i = 0; i < 10; i++) expect(await ask()).toBe(1);
    transport.emit(inside(ANNA));
    expect(await ask()).toBe(2);
    expect(await ask()).toBe(2);
  });

  it('без ответа — следующая уходит через 2 с, после обрыва сокета — сразу', async () => {
    const { ask, env, transport } = await asking();
    await ask();
    await env.advance(1999);
    expect(await ask()).toBe(1);
    await env.advance(1);
    expect(await ask()).toBe(2);
    transport.emit({ type: 'socket', connected: false });
    expect(await ask()).toBe(3);
  });

  it('после пропуска просьба — новая, и дальше просьбы сливаются с ней', async () => {
    const { ask, settle, transport } = await asking();
    expect(await ask()).toBe(1);
    transport.emit({ type: 'gap' });
    // Два пропуска подряд — одна: она ушла после обоих.
    transport.emit({ type: 'gap' });
    await settle();
    expect(transport.snapshotReads).toBe(2);
    expect(await ask()).toBe(2);
    transport.emit({ type: 'gap' });
    await settle();
    expect(transport.snapshotReads).toBe(3);
  });
});

describe('отметка beat (§10.5)', () => {
  it('при разрешённой публикации — раз в 13–17 с, ключом действующего поколения', async () => {
    const { transport, env, session } = await started();
    transport.auto = () => 'ok';
    const times: number[] = [];
    let [seen, from] = [0, env.now()];
    for (let i = 0; i < 170; i++) {
      await env.advance(1000);
      const { length } = transport.commands('beat');
      if (length > seen) times.push(env.now() - from);
      if (length > seen) from = env.now();
      seen = length;
    }
    expect(times.length).toBeGreaterThanOrEqual(9);
    for (const time of times) {
      expect(time).toBeGreaterThanOrEqual(12_000);
      expect(time).toBeLessThanOrEqual(18_000);
    }
    expect(new Set(times).size).toBeGreaterThan(1);
    const room = csk1.uuidToBytes(ROOM)!;
    const beat = csk1.parseBeat(last(transport.commands('beat')).data as Bytes, room)!;
    expect(beat.g).toBe(session.view().send!.active);
  });

  it('публикация снята — отметок нет; разрешена снова — есть', async () => {
    const [allow, deny] = [true, false].map((allowed) => effect({ type: 'publish', allowed })) as [
      Effect,
      Effect,
    ];
    const view: View = { ...VIEW, send: { built: 1, active: 1, run: 1 } };
    const script = (input: Input): Effect[] => {
      if (input.type === 'gap') return [postKey(1), allow];
      return input.type === 'socket' ? [input.connected ? allow : deny] : [];
    };
    scripted(script, { view: () => view });
    const { transport, env, session, settle } = opened();
    void session.start();
    await settle();
    const beats = () => transport.commands('beat').length;
    transport.emit({ type: 'gap' });
    await env.advance(17_000);
    expect(beats()).toBe(1);
    transport.emit({ type: 'socket', connected: false });
    await env.advance(60_000);
    expect(beats()).toBe(1);
    transport.emit({ type: 'socket', connected: true });
    await env.advance(17_000);
    expect(beats()).toBe(2);
  });

  it('публикацию сняли, пока отметка ждала очереди, — она не уходит', async () => {
    const view: View = { ...VIEW, send: { built: 1, active: 1, run: 1 } };
    const script = (input: Input): Effect[] => {
      if (input.type === 'gap') return [postKey(1), { type: 'publish', allowed: true }];
      return input.type === 'socket' ? [{ type: 'publish', allowed: false }] : [];
    };
    scripted(script, { view: () => view });
    const { transport, env, session, settle } = opened();
    const timer = vi.spyOn(env, 'timer');
    void session.start();
    await settle();
    transport.emit({ type: 'gap' });
    await settle();
    const [, due] = timer.mock.calls[0]!;
    transport.emit({ type: 'socket', connected: false });
    due();
    await settle();
    expect(transport.commands('beat')).toEqual([]);
  });

  it('шифратор ещё ни на каком поколении — отметки нет, и сеанс живёт', async () => {
    scripted(on('gap', { type: 'publish', allowed: true }));
    const { transport, env, session, ends, settle } = opened();
    void session.start();
    await settle();
    transport.emit({ type: 'gap' });
    await env.advance(40_000);
    expect([transport.commands('beat'), ends]).toEqual([[], []]);
  });
});

describe('чужие ключи', () => {
  it('пакета нет, а отрезок прежний — секрет выведен вперёд под проверенным телом и отдан слою медиа', async () => {
    const { boris, mine, says, transport, media, session, settle } = await met();
    transport.emit(await says(1));
    await settle();
    const first = await csk1.freshGeneration(boris.room, boris.card.helloId, 1, sequence(32, 10));
    const second = await csk1.continuedGeneration(first);
    const body = await csk1.buildKey({ g: 2, run: 1, list: [mine.hid] }, boris.card, boris.ik.privateKey);
    transport.emit({ type: 'packet', kind: 'key', from: BORIS, data: body.bytes, box: null });
    await settle();
    expect(session.metrics()).toMatchObject({ secrets_peers: 2 });
    expect(media.keys.get(`${BORIS} 1`)).toEqual(first.media);
    expect(media.keys.get(`${BORIS} 2`)).toEqual(second.media);
  });

  it('одна строка не заставит выводить без счёта', async () => {
    const { boris, mine, says, transport, session, ends, settle } = await met();
    transport.emit(await says(1));
    await settle();
    vi.mocked(csk1.advanceGeneration).mockClear();
    for (let i = 1; i <= 8; i++) {
      const g = 1 + i * state.DERIVE_MAX;
      const body = await csk1.buildKey({ g, run: 1, list: [mine.hid] }, boris.card, boris.ik.privateKey);
      transport.emit({ type: 'packet', kind: 'key', from: BORIS, data: body.bytes, box: null });
    }
    await settle();
    expect(csk1.advanceGeneration).toHaveBeenCalledTimes(2);
    expect(session.metrics()).toMatchObject({ derive_flood: 1 });
    expect(ends).toEqual([]);
  });

  it('карточка ушедшего откреплена — слой медиа забыл о нём всё', async () => {
    const { says, transport, media, session, env, settle } = await met();
    transport.emit(await says(1));
    await settle();
    expect(session.peer(BORIS)).not.toBeNull();
    transport.emit({ type: 'snapshot', seq: 9, rows: [{ member: ANNA, inside: true }], telegram: false });
    await env.advance(2 * state.UNPIN_MS);
    expect(session.peer(BORIS)).toBeNull();
    expect(media.of('forget')).toEqual([[BORIS]]);
    expect(session.metrics()).toMatchObject({ secrets_peers: 0 });
  });
});

describe('что видно снаружи', () => {
  it('имя, картинка и доказательство ссылки — из закреплённой карточки; до неё — null', async () => {
    const { session, transport, settle } = await started();
    expect(session.peer(BORIS)).toBeNull();
    const link = { k: LINK.slice(), gen: 0 };
    const avatar = sequence(32, 5);
    const boris = await createIdentity({ room: ROOM, member: BORIS, name: 'Boris', avatar, link });
    transport.emit(inside(ANNA, BORIS));
    transport.emit({ type: 'card', member: BORIS, card: boris.card.bytes });
    await settle();
    expect(session.peer(BORIS)).toEqual({ name: 'Boris', avatar, linked: true });
    session.peer(BORIS)!.avatar.fill(0);
    expect(session.peer(BORIS)!.avatar).toEqual(avatar);
  });

  it('approve становится входом', async () => {
    const { session, feeds, settle } = await started();
    session.approve(VERA);
    await settle();
    expect(last(feeds).input).toMatchObject({ type: 'approve', member: VERA });
  });

  it('вид уходит наблюдателю, когда переменился; счётчики — модуля и свои', async () => {
    const { views, media, session, settle } = await started();
    expect(last(views)).toEqual(session.view());
    media.emit({ type: 'key-refused', member: BORIS, generation: 1 });
    await settle();
    expect(session.metrics()).toEqual({
      ...{ key_refused: 1, secrets_own: 1, secrets_peers: 0 },
      // Ни одно сообщение своего поколения ещё не ждало.
      chat_wait_max_ms: 0,
    });
  });
});
