// @vitest-environment node
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import * as csk1 from '..';
import type { Bytes } from '..';
import type { Member } from '../state';
import { flip, patch, random, sequence } from '../test-kit';
import { Budget } from './budget';
import { Cards } from './cards';
import { createIdentity, type Identity } from './identity';
import { Inbox } from './inbox';
import type { SessionOptions, TransportEvent } from './ports';
import { ShellSession } from './session';
import { FakeEnv, FakeMedia, FakeTransport } from './testing';

vi.mock('..', { spy: true });

/**
 * Граница «свой сбой — чужие байты». Свой сбой закрывает сеанс, поэтому чужими байтами его не должно быть: всё, что они
 * могут вызвать, — значение, счётчик и тишина. Здесь это проверяет поток испорченного — настоящей подготовкой каждого
 * вида и настоящей криптографией.
 */
type Packet = Extract<TransportEvent, { type: 'packet' }>;

const ROOM = '10111213-1415-1617-1819-1a1b1c1d1e1f';
const name = (n: number): Member => `${String(n).padStart(8, '0')}-0000-4000-8000-000000000000`;
/** Анна — под проверкой; Борис честен, но между ними чужие руки; у Веры есть всё, чтобы подписать что угодно. */
const [ANNA, BORIS, VERA] = [name(1), name(2), name(3)];
const LINK = sequence(16, 0x40);
const identity = (member: Member) =>
  createIdentity({ room: ROOM, member, name: 'Guest', avatar: null, link: { k: LINK.slice(), gen: 0 } });

/** Места полей (`csk1-wire.md` §3.1, §5.1, §9.1, §10.5) и длина подписи. */
const AT = { member: 21, ik: 37, ek: 102, name: 167, g: 37, run: 41, count: 45, list: 46, asks: 37 };
const SIGNATURE = 64;
const NUMBERS = [0, 1, 2, 3, 64, 65, 66, 1000, 0x7fffffff, 0x80000000, 0xfffffffe, 0xffffffff];
const u32 = (value: number) => [value >>> 24, value >>> 16, value >>> 8, value].map((byte) => byte & 0xff);
const join = (...parts: Uint8Array[]): Bytes => Uint8Array.from(parts.flatMap((part) => [...part]));

async function meeting() {
  const [env, transport, media] = [new FakeEnv(5), new FakeTransport(), new FakeMedia()];
  const ends: string[] = [];
  const inputs: string[] = [];
  const options: SessionOptions = {
    ...{ room: ROOM, member: ANNA, name: 'Anna', avatar: null, link: { k: LINK.slice(), gen: 0 } },
    ...{ rejoins: { count: 0, lastAt: null }, transport, media, env },
    onEnd: (why) => ends.push(why),
    onFeed: (input) => inputs.push(input.type === 'key' ? `key ${input.from} ${input.box}` : input.type),
  };
  const session = new ShellSession(options);
  env.clock.watch(session);
  transport.auto = () => 'ok';
  transport.greeting = [{ type: 'socket', connected: true }];
  expect(await session.start()).toEqual({ ok: true });
  const own = transport.commands('card')[0]!.data as Bytes;
  const mine = (await csk1.acceptCard(own, csk1.uuidToBytes(ROOM)!, csk1.uuidToBytes(ANNA)!))!;
  let seq = 0;
  const list = (...members: Member[]) =>
    transport.emit({
      ...{ type: 'snapshot', seq: ++seq, telegram: false },
      rows: [ANNA, ...members].map((member) => ({ member, inside: true })),
    });
  /** Честное сообщение `key` с пакетом для Анны. */
  const says = async (from: Identity, g: number, run = g): Promise<Packet> => {
    const secret = await csk1.freshGeneration(from.room, from.card.helloId, run, sequence(32, run));
    let generation: csk1.OwnGeneration = secret;
    while (generation.g < g) generation = await csk1.continuedGeneration(generation);
    const body = await csk1.buildKey({ g, run, list: [mine.hid] }, from.card, from.ik.privateKey);
    const pair = await csk1.pairKey(from.ek.privateKey, mine.ekKey);
    const box = await csk1.sealBox(pair, body, mine, generation, sequence(12, g));
    const member = csk1.bytesToUuid(from.member);
    return { type: 'packet', kind: 'key', from: member, data: body.bytes, box };
  };
  return { env, transport, media, session, ends, inputs, mine, list, says };
}

describe('свой сбой закрывает сеанс, а чужие байты — нет', () => {
  it('поток испорченного через настоящую подготовку: ни исключения, ни отказа, честное принято', async () => {
    for (const limit of ['take', 'derive'] as const) {
      const lifted = vi.spyOn(Budget.prototype, limit).mockReturnValue(true);
      onTestFinished(() => lifted.mockRestore());
    }
    const [admit, prepare] = [vi.spyOn(Cards.prototype, 'admit'), vi.spyOn(Inbox.prototype, 'prepare')];
    onTestFinished(() => (admit.mockRestore(), prepare.mockRestore()));

    const all = await meeting();
    const { env, transport, session, ends, inputs, mine, list, says } = all;
    const [boris, vera] = [await identity(BORIS), await identity(VERA)];
    let ghost = await identity(name(100));
    const enter = () => list(BORIS, VERA, csk1.bytesToUuid(ghost.member));
    enter();
    for (const { member, card } of [boris, vera])
      transport.emit({ type: 'card', member: csk1.bytesToUuid(member), card: card.bytes });
    for (const from of [boris, vera]) transport.emit(await says(from, 1));
    await env.advance(3000);
    expect(session.metrics()).toMatchObject({ secrets_peers: 2 });

    const { int, bytes, pick } = random(73);
    const signed = async (body: Uint8Array, { ik }: Identity) => {
      const own = Uint8Array.from(body);
      const signature = await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, ik.privateKey, own);
      return join(own, new Uint8Array(signature));
    };
    const unsigned = (whole: Uint8Array) => whole.slice(0, whole.length - SIGNATURE);
    const secretOf = async ({ room, card }: Identity) =>
      csk1.freshGeneration(room, card.helloId, 1, sequence(32, 1));
    const samples = {
      card: [boris.card.bytes, vera.card.bytes, ghost.card.bytes, mine.bytes],
      key: [] as Bytes[],
      need: [] as Bytes[],
      beat: [] as Bytes[],
    };
    const boxes: (Uint8Array | null)[] = [
      null,
      sequence(60),
      sequence(124),
      new Uint8Array(60),
      new Uint8Array(0),
    ];
    for (const from of [boris, vera]) {
      for (const [g, run] of [
        [1, 1],
        [2, 1],
        [2, 2],
        [70, 1],
      ] as const) {
        const packet = await says(from, g, run);
        samples.key.push(packet.data as Bytes);
        boxes.push(packet.box);
      }
      const asks = [mine.member, from === boris ? vera.member : boris.member]
        .sort((a, b) => Buffer.compare(a, b))
        .map((sender, i) => ({ sender, haveList: i, haveKey: 0xffffffff * i }));
      samples.need.push(csk1.buildNeed(from.room, from.member, asks, []).bytes);
      samples.need.push(csk1.buildNeed(from.room, from.member, asks, [{ voucher: from.member, g: 7 }]).bytes);
      for (const g of [1, 2, 9])
        samples.beat.push(
          (await csk1.buildBeat(from.room, from.member, g, 5, (await secretOf(from)).beat)).bytes,
        );
    }

    const zero = join(Uint8Array.of(4), new Uint8Array(64));
    const point = () =>
      pick([
        zero,
        flip(ghost.ek.publicRaw, int(8, 519)),
        join(Uint8Array.of(4), bytes(64)),
        vera.ek.publicRaw,
      ]);
    /** Испортить как придётся: биты, обрезать, дописать, взять кусок чужого, положить число или точку на место поля. */
    const spoil = (whole: Bytes): Bytes => {
      const at = int(0, Math.max(0, whole.length - 1));
      switch (int(0, 6)) {
        case 0:
          return flip(whole, int(0, Math.max(0, 8 * whole.length - 1)));
        case 1:
          return whole.slice(0, at);
        case 2:
          return join(whole, bytes(int(1, 70)));
        case 3: {
          const other = pick(pick(Object.values(samples)));
          const end = int(at, whole.length);
          return join(whole.slice(0, at), other.slice(at, end), whole.slice(end));
        }
        case 4:
          return whole.length > 50 ? patch(whole, pick([AT.g, AT.run]), u32(pick(NUMBERS))) : whole;
        case 5:
          return whole.length > 50 ? patch(whole, AT.count, [pick([0, 1, 2, 64, 65, 255])]) : whole;
        default:
          return whole.length > 170 ? patch(whole, pick([AT.ik, AT.ek]), point()) : whole;
      }
    };
    const badPoints = { sent: 0 };
    /** Карточка новой строки: испорчена в пути или подписана такой самой строкой. */
    const card = async (): Promise<Bytes> => {
      if (int(0, 2) === 0) return spoil(pick(samples.card));
      if (int(0, 2) === 0) {
        badPoints.sent++;
        const bad = pick([zero, flip(ghost.ek.publicRaw, int(264, 519))]);
        return signed(patch(unsigned(ghost.card.bytes), AT.ek, bad), ghost);
      }
      return signed(spoil(unsigned(ghost.card.bytes)), ghost);
    };
    const body = async (): Promise<Bytes> => {
      if (int(0, 1)) return int(0, 9) ? spoil(pick(samples.key)) : bytes(int(0, 300));
      const g = pick(NUMBERS);
      const plain = patch(unsigned(samples.key.at(-1)!), AT.g, [...u32(g), ...u32(pick([1, g, ...NUMBERS]))]);
      return signed(int(0, 2) ? plain : spoil(plain), vera);
    };
    const event = async (): Promise<TransportEvent> => {
      const from = pick([BORIS, VERA, VERA, csk1.bytesToUuid(ghost.member)]);
      switch (int(0, 4)) {
        case 0:
          return {
            type: 'card',
            member: int(0, 9) ? csk1.bytesToUuid(ghost.member) : from,
            card: await card(),
          };
        case 1:
          return { type: 'packet', kind: 'need', from, data: spoil(pick(samples.need)), box: null };
        case 2:
          return { type: 'packet', kind: 'beat', from, data: spoil(pick(samples.beat)), box: null };
        case 3: {
          const kind = pick(['key', 'need', 'beat'] as const);
          return { type: 'packet', kind, from, data: pick(pick(Object.values(samples))), box: pick(boxes) };
        }
        default: {
          const box = pick(boxes);
          return {
            type: 'packet',
            kind: 'key',
            from,
            data: await body(),
            box: box && int(0, 1) ? spoil(Uint8Array.from(box)) : box,
          };
        }
      }
    };

    let entered = 100;
    const prepared = () => admit.mock.calls.length + prepare.mock.calls.length;
    while (prepared() < 30_000 && !ends.length) {
      for (let i = 0; i < 100; i++) transport.emit(await event());
      for (const read of transport.reads.splice(0)) {
        const answer = await Promise.all(
          read.members.map(async (member) => ({ member, card: await card() })),
        );
        read.answer(answer);
      }
      await env.advance(int(1, 400));
      // Карточка, подписанная как следует, закреплена: её место занимает следующая строка.
      if (session.peer(csk1.bytesToUuid(ghost.member))) {
        ghost = await identity(name(++entered));
        samples.card[2] = ghost.card.bytes;
        enter();
      }
    }

    const metrics = session.metrics();
    expect(prepared()).toBeGreaterThanOrEqual(30_000);
    expect(ends).toEqual([]);
    expect(session.view().phase).toBe('running');
    for (const own of ['fault', 'prepare_error', 'action_error', 'lane_error'])
      expect(metrics).not.toHaveProperty(own);
    const kinds = ['key', 'need', 'beat'].map(
      (kind) => prepare.mock.calls.filter(([it]) => it.kind === kind).length,
    );
    for (const count of [admit.mock.calls.length, ...kinds]) expect(count).toBeGreaterThan(2500);
    // Поток дошёл до каждого отказа, а не застрял на первом.
    for (const refusal of [
      'card_bad',
      'key_bad',
      'key_from',
      'key_sig',
      'need_bad',
      'need_from',
      'beat_bad',
      'beat_from',
    ])
      expect(metrics[refusal], refusal).toBeGreaterThan(20);
    for (const found of ['opened', 'failed', 'absent'])
      expect(inputs.filter((it) => it === `key ${VERA} ${found}`).length, found).toBeGreaterThan(5);
    expect(badPoints.sent).toBeGreaterThan(500);
    expect(entered).toBeGreaterThan(110);

    inputs.length = 0;
    // Новее всего, что Борис говорил в потоке: его целые сообщения доходили и там.
    transport.emit(await says(boris, 71));
    await env.advance(1000);
    expect(inputs).toContain(`key ${BORIS} opened`);
    expect(all.media.keys.has(`${BORIS} 71`)).toBe(true);
    expect(ends).toEqual([]);
  }, 240_000);

  it('поток испорченных просьб и ответов о ключах чата: встреча цела, лжи не взято, честное принято', async () => {
    for (const limit of ['take', 'answer', 'ask'] as const) {
      const lifted = vi.spyOn(Budget.prototype, limit).mockReturnValue(true);
      onTestFinished(() => lifted.mockRestore());
    }
    const { env, transport, session, ends, mine, list, says } = await meeting();
    const [boris, vera] = [await identity(BORIS), await identity(VERA)];
    list(BORIS, VERA);
    for (const { member, card } of [boris, vera])
      transport.emit({ type: 'card', member: csk1.bytesToUuid(member), card: card.bytes });
    for (const from of [boris, vera]) transport.emit(await says(from, 40));
    await env.advance(3000);
    expect(session.view().rcp).toHaveLength(2);

    const { int, bytes, pick } = random(91);
    /** Прежние сообщения Бориса, под поколением, которого Анна не знает. */
    const past = async (g: number) => {
      const { chat } = await csk1.freshGeneration(boris.room, boris.card.helloId, g, bytes(32));
      const said = await Promise.all(
        [1, 2].map(async (seq) => {
          const message = { seq: 10 * g + seq, kind: 1, payload: bytes(9) };
          const envelope = await csk1.sealChat(chat, boris.card, g, message, boris.ik.privateKey, bytes(12));
          const [id, key] = [
            await csk1.chatMessageId(boris.room, envelope),
            await csk1.chatMessageKey(chat, envelope),
          ];
          return { author: BORIS, envelope, honest: { id: id!, helloId: boris.card.helloId, key: key! } };
        }),
      );
      return { chat, said };
    };
    type Past = Awaited<ReturnType<typeof past>>;
    const spoil = (whole: Uint8Array): Bytes =>
      pick([
        () => flip(whole, int(0, 8 * whole.length - 1)),
        () => whole.slice(0, int(0, whole.length)) as Bytes,
        () => join(whole, bytes(int(1, 100))),
        () => patch(whole, int(0, whole.length - 4), u32(pick(NUMBERS))),
      ])();
    const pairs = await Promise.all([boris, vera].map((it) => csk1.pairKey(it.ek.privateKey, mine.ekKey)));
    /** Ответ на просьбу Анны: `entries` — записи, запечатанные как следует. */
    const answer = async (data: Bytes, entries: csk1.MessageKey[]) => {
      const { room, nonce, requester, responder } = csk1.parseAsk(data, mine.room)!;
      const head = { room, nonce, what: 1 as const, requester, responder };
      const who = csk1.bytesToUuid(responder) === BORIS ? 0 : 1;
      const sorted = entries.toSorted((a, b) => csk1.compare(a.id, b.id));
      return csk1.buildHist(pairs[who]!, head, [boris, vera][who]!.card, mine, sorted, bytes(12));
    };
    const honest = ({ said }: Past) => said.map((it) => it.honest);
    const lie = async (data: Bytes, truth: Past): Promise<Bytes> => {
      if (int(0, 3) === 0) return spoil((await answer(data, honest(truth))).bytes);
      const [one, two] = honest(truth);
      const entries = [one!, two!].map((it) => ({
        id: pick([it.id, it.id, it.id, bytes(16)]),
        helloId: pick([it.helloId, it.helloId, it.helloId, bytes(32)]),
        key: pick([bytes(32), truth.chat, one!.key, two!.key]).slice(),
      }));
      return (await answer(data, entries)).bytes;
    };
    const names = { room: mine.room, requester: boris.member, responder: mine.member };
    const ask = (count: number, nonce: Bytes, what: 1 | 2 = 1) =>
      what === 1
        ? csk1.buildAsk({
            ...{ ...names, nonce, what },
            wants: Array.from({ length: count }, () => bytes(16)).sort(csk1.compare),
          }).bytes
        : csk1.buildAsk({ ...names, nonce, what, wants: [{ author: boris.member, g: count }] }).bytes;

    /** Просьба страницы, на которую отвечает `reply`. */
    const recall = async ({ said }: Past, reply: (data: Bytes) => Promise<Bytes>) => {
      let missing: number | null = null;
      let at = transport.commands('ask').length;
      void session.chat.recall(said).then((it) => (missing = it.missing.length));
      while (missing === null) {
        await env.advance(100);
        for (const { to, data } of transport.commands('ask').slice(at)) {
          at++;
          const packet = { type: 'packet', kind: 'hist', from: to![0]!, box: null } as const;
          transport.emit({ ...packet, data: await reply(data as Bytes) });
        }
      }
      return missing;
    };
    for (let round = 0; round < 500; round++) {
      for (let i = 0; i < 3; i++) {
        const whole = ask(pick([1, 3, 128]), bytes(16), pick([1, 1, 2]));
        const data = int(0, 4) ? spoil(whole) : whole;
        const from = pick([BORIS, BORIS, VERA, name(9)]);
        transport.emit({ type: 'packet', kind: pick(['ask', 'ask', 'hist']), from, data, box: null });
      }
      const truth = await past(100 + 10 * round);
      await recall(truth, (data) => lie(data, truth));
      // Взят только ключ, который открыл само сообщение: не открылось — значит, ключа и нет.
      for (const { envelope } of truth.said)
        expect(['no-key', 'open']).toContain((await session.chat.open(BORIS, envelope)).state);
    }
    const metrics = session.metrics();
    expect(ends).toEqual([]);
    for (const own of ['chat_error', 'prepare_error', 'action_error', 'lane_error', 'observer_error'])
      expect(metrics).not.toHaveProperty(own);
    for (const refusal of [
      ...['ask_bad', 'ask_what', 'hist_unasked', 'hist_bad'],
      ...['hist_extra', 'hist_wrong', 'hist_hello'],
    ])
      expect(metrics[refusal], refusal).toBeGreaterThan(20);

    const truth = await past(9000);
    expect(await recall(truth, async (data) => (await answer(data, honest(truth))).bytes)).toBe(0);
    const answered = transport.commands('hist').length;
    transport.emit({ type: 'packet', kind: 'ask', from: BORIS, data: ask(1, bytes(16)), box: null });
    await env.advance(1000);
    expect(transport.commands('hist')).toHaveLength(answered + 1);
  }, 240_000);
});
