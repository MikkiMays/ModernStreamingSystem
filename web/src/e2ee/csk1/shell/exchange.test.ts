// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  buildAsk,
  buildHist,
  type Bytes,
  bytesToUuid,
  chatMessageId,
  chatMessageKey,
  compare,
  continuedGeneration,
  freshGeneration,
  type MessageKey,
  openChat,
  openHist,
  type OwnGeneration,
  pairKey,
  parseAsk,
  parseHist,
  responderRank,
  sealChat,
} from '..';
import { concat } from '../bytes';
import { histBoxKey } from '../derive';
import { aesGcmSeal, sha256 } from '../prim';
import type { Machine, Member, View } from '../state';
import { sequence, toHex } from '../test-kit';
import { Authors } from './authors';
import { Budget } from './budget';
import { Cards } from './cards';
import { ContentKeys } from './content';
import { ANSWER_MS, Exchange, IDS_MAX, type Missing } from './exchange';
import { createIdentity, type Identity } from './identity';
import { MessageKeys } from './messages';
import type { PostCommand, PostResult } from './ports';
import { FakeClock } from './testing';

vi.mock('..', { spy: true });
beforeEach(() => void vi.clearAllMocks());

const ROOM = '10111213-1415-1617-1819-1a1b1c1d1e1f';
const rowOf = (n: number): Member => `${String(n).padStart(8, '0')}-0000-4000-8000-000000000000`;
const row = (n: number, linked = true, room = ROOM) =>
  createIdentity({
    ...{ room, member: rowOf(n), name: `P${n}`, avatar: null },
    link: linked ? { k: sequence(16, 0x40), gen: 0 } : null,
  });
const memberOf = ({ card }: Identity) => bytesToUuid(card.member);

/** Отрезок автора: поколения с `run` по `last`. */
async function segment({ card }: Identity, run: number, last = run): Promise<OwnGeneration[]> {
  const secret = sequence(32, 7 * run + card.member[3]!);
  const all = [await freshGeneration(card.room, card.helloId, run, secret)];
  while (all.at(-1)!.g < last) all.push(await continuedGeneration(all.at(-1)!));
  return all;
}

/** Сказанное автором: конверт, его имя и ключ. */
interface Said {
  author: Member;
  envelope: string;
  g: number;
  hello: string;
  name: Bytes;
  id: string;
  key: Bytes;
}
async function say({ card, ik }: Identity, { g, chat }: OwnGeneration, seq = g): Promise<Said> {
  const nonce = concat(card.member.slice(0, 4), sequence(8, 3 * seq));
  const message = { seq, kind: 1, payload: sequence(5) };
  const envelope = await sealChat(chat, card, g, message, ik.privateKey, nonce);
  const [name, key] = [(await chatMessageId(card.room, envelope))!, (await chatMessageKey(chat, envelope))!];
  const [author, hello] = [bytesToUuid(card.member), toHex(card.helloId)];
  return { author, envelope, g, hello, name, id: toHex(name), key };
}
/** Несколько сообщений одного поколения. */
const talk = async (author: Identity, count: number, g = 3) => {
  const [generation] = await segment(author, g);
  return Promise.all(Array.from({ length: count }, (_, i) => say(author, generation!, i + 1)));
};
const entryOf = ({ card }: Identity, { name, key }: Said): MessageKey => ({
  ...{ id: name.slice(), helloId: card.helloId.slice(), key: key.slice() },
});
const lostOf = ({ author, envelope }: Said, final = true): Missing => ({ author, envelope, final });

/** Ядро для двух видов: задержка в одну сторону, судьба команды и чем оно отдаёт карточки ушедших. */
class Net {
  readonly clock = new FakeClock();
  readonly people = new Map<Member, Person>();
  readonly posted: { at: number; from: Member; kind: string; to: Member; data: Bytes }[] = [];
  /** `null` — чтение карточек не удаётся. */
  archive: Map<Member, Uint8Array> | null = new Map();
  reads = 0;
  fate: (from: Member, command: PostCommand) => PostResult = () => 'ok';
  constructor(readonly latencyMs = 40) {}

  post(from: Member, command: PostCommand): Promise<PostResult> {
    const [to] = command.to!;
    const data = new Uint8Array(command.data);
    this.posted.push({ at: this.clock.now, from, kind: command.kind, to: to!, data });
    const result = this.fate(from, command);
    if (result === 'ok')
      this.clock.timer(this.clock.now + this.latencyMs, () =>
        this.people.get(to!)?.receive(from, command.kind, data),
      );
    return Promise.resolve(result);
  }

  asks() {
    return this.posted.filter(({ kind }) => kind === 'ask');
  }
}

type Say = (from: Member, data: Bytes) => void | Promise<void>;

/** Участник: свои карточки, ключи чата и обмен. `lies` — вместо честного ответа. */
class Person {
  readonly content = new ContentKeys();
  readonly messages = new MessageKeys();
  readonly metrics: string[] = [];
  readonly learned: Member[] = [];
  readonly cards: Cards;
  readonly authors: Authors;
  readonly exchange: Exchange;
  readonly member: Member;
  rcp: Member[] = [];
  /** Кто внутри, а получателем не стал. */
  waiting: Member[] = [];
  lies: Say | null = null;
  private working = 0;
  private readonly idlers: (() => void)[] = [];

  constructor(
    readonly net: Net,
    readonly me: Identity,
  ) {
    this.member = memberOf(me);
    const count = (metric: string) => void this.metrics.push(metric);
    this.cards = new Cards(me, {} as Machine, count);
    const around = () => {
      const tiles = [...this.rcp, ...this.waiting].map((member) => ({ member, tile: 'ok' as never }));
      return { rcp: this.rcp, tiles } satisfies Pick<View, 'rcp' | 'tiles'>;
    };
    const on = {
      admitted: () => this.exchange.noticed(),
      left: (member: Member) => this.exchange.left(member),
    };
    this.authors = new Authors(me, this.cards, around, on, count);
    let drawn = me.card.member[3]!;
    const { clock } = net;
    const { content, messages } = this;
    this.exchange = new Exchange(me, this.cards, this.authors, content, messages, new Budget(), {
      post: (command) => net.post(this.member, command),
      readCards: async (members) => {
        net.reads++;
        const { archive } = net;
        return (
          archive && members.flatMap((member) => ({ member, card: archive.get(member) ?? new Uint8Array() }))
        );
      },
      random: (length) => sequence(length, (drawn += 101)),
      now: () => clock.now,
      alarm: (at, fire) => clock.timer(at, fire),
      recipients: () => this.rcp,
      aside: (job) => this.track(job()),
      learned: (author) => void this.learned.push(author),
      count,
    });
    net.people.set(this.member, this);
    clock.watch(this);
  }

  get busy() {
    return this.working > 0;
  }
  idle(): Promise<void> {
    return this.busy ? new Promise((resolve) => this.idlers.push(resolve)) : Promise.resolve();
  }
  async track<T>(job: Promise<T>): Promise<T> {
    this.working++;
    try {
      return await job;
    } finally {
      if (--this.working === 0) for (const resolve of this.idlers.splice(0)) resolve();
    }
  }

  receive(from: Member, kind: string, data: Bytes): void {
    if (kind === 'hist') return this.exchange.hear(from, data);
    void this.track(Promise.resolve(this.lies ? this.lies(from, data) : this.exchange.answer(from, data)));
  }

  /** Карточки закреплены, строки — мои получатели. */
  async knows(...others: Identity[]): Promise<this> {
    for (const { card } of others) {
      const member = bytesToUuid(card.member);
      this.cards.pin(member, (await this.cards.read(member, card.bytes))!);
      if (!this.rcp.includes(member)) this.rcp.push(member);
    }
    this.authors.noticed();
    return this;
  }
  gone(member: Member): this {
    this.rcp = this.rcp.filter((it) => it !== member);
    this.waiting = this.waiting.filter((it) => it !== member);
    this.authors.leaving(member);
    this.cards.unpin(member);
    this.authors.noticed();
    return this;
  }
  learn(author: Identity, generations: OwnGeneration[], named: Identity[] = []): this {
    for (const generation of generations) {
      this.content.learn(memberOf(author), generation);
      this.content.signed(
        memberOf(author),
        generation.g,
        named.map(({ card }) => toHex(card.hid)),
      );
    }
    return this;
  }
  /** Сообщения открыты сейчас — или, с `before`, раньше любого приёма: для всех это история. */
  opened(said: readonly Said[], before = true): this {
    for (const { id, author, hello, g, key } of said)
      this.messages.keep(id, { author, hello, g, key, opened: before ? 0 : this.authors.moment() });
    return this;
  }
  /** Какие из сообщений прочтёт. */
  reads(said: readonly Said[]): number[] {
    return said.flatMap((it, i) => (this.exchange.lacking(it) ? [] : [i]));
  }

  /** Ответ, собранный этим участником по-своему: верный пакет с какими угодно записями. */
  async reply(
    from: Member,
    data: Bytes,
    entries: MessageKey[],
    patch: { nonce?: Bytes } = {},
  ): Promise<void> {
    const { room, nonce, requester, responder } = parseAsk(data, this.me.room)!;
    const head = { room, nonce, what: 1 as const, requester, responder, ...patch };
    const sorted = entries.toSorted((a, b) => compare(a.id, b.id));
    const peer = this.cards.get(from)!;
    const hist = await buildHist(await this.cards.pair(from), head, this.me.card, peer, sorted, sequence(12));
    void this.net.post(this.member, { kind: 'hist', data: hist.bytes, to: [from] });
  }
}

const idsOf = (person: Person, data: Bytes) => (parseAsk(data, person.me.room)!.wants as Bytes[]).map(toHex);
/** Имена сообщений так, как их называет запрос. */
const sortedIds = (said: readonly Said[]) => said.map(({ id }) => id).sort();

/**
 * Просящий и отвечающие, все знают всех; `author` — ушедший: карточка его есть у отвечающих и у ядра. Просящий здесь
 * давно, и все его назвали: ранних отказов нет. С `fresh` — вошёл только что, и не назвал его ещё никто.
 */
async function gathering(responders = 3, { net = new Net(), fresh = false } = {}) {
  const [reader, author] = [await row(1), await row(2)];
  const others = await Promise.all(Array.from({ length: responders }, (_, i) => row(10 + i)));
  net.archive!.set(memberOf(author), author.card.bytes);
  const asker = await new Person(net, reader).knows(...others);
  const people: Person[] = [];
  for (const one of others)
    people.push((await new Person(net, one).knows(reader, author)).gone(memberOf(author)));
  if (!fresh) {
    for (const { member } of people) asker.exchange.signed(member);
    await net.clock.advance(5000);
  }
  /** Отвечающие в том порядке, в каком их спросили. */
  const asked = () => net.asks().map(({ to }) => net.people.get(to)!);
  const recall = async (said: readonly Said[], ms = 10_000) => {
    const answer: { missing?: Missing[] } = {};
    void asker.exchange.recall(said).then((missing) => (answer.missing = missing));
    await net.clock.advance(ms);
    return answer.missing;
  };
  return { net, asker, author, people, asked, recall };
}

describe('отвечающий', () => {
  /** Просьба `from` к `to` — как её строит другой экземпляр. */
  const askFrom = (from: Identity, to: Identity, said: readonly Said[], nonce = 1) => {
    const names = { room: from.room, requester: from.member, responder: to.member };
    const wants = said.map(({ name }) => name).sort(compare);
    return buildAsk({ ...names, nonce: sequence(16, nonce), what: 1, wants }).bytes;
  };

  async function asked() {
    const net = new Net();
    const [anna, boris, author] = [await row(1), await row(2), await row(3)];
    const person = await new Person(net, anna).knows(author);
    const tell = async (data: Bytes, from = memberOf(boris)) => {
      await person.exchange.answer(from, data);
      return net.posted.length;
    };
    /** Что отдано на просьбу о `said` — номерами. */
    let nonce = 1;
    const given = async (said: readonly Said[]) => {
      await net.clock.advance(1000);
      const count = net.posted.length;
      await tell(askFrom(boris, anna, said, ++nonce));
      expect(net.posted).toHaveLength(count + 1);
      const hist = (await parseHist(net.posted.at(-1)!.data, anna.room))!;
      if (hist.what !== 1) throw new Error('not about messages');
      const pair = await pairKey(boris.ek.privateKey, anna.card.ekKey);
      const entries = (await openHist(pair, hist, anna.card, boris.card))!;
      return said.flatMap(({ id, key }, i) => {
        const entry = entries.find((it) => toHex(it.id) === id);
        if (entry) expect(toHex(entry.key)).toBe(toHex(key));
        return entry ? [i] : [];
      });
    };
    return { net, anna, boris, author, person, tell, given };
  }

  it('открытое до приёма просящего — история: отдано; открытое после — нет, и чего нет — того нет', async () => {
    const { author, boris, person, given } = await asked();
    const said = await talk(author, 4);
    person.gone(memberOf(author)).opened([said[0]!], false);
    await person.knows(boris);
    person.opened([said[1]!, said[0]!], false);
    expect(await given(said)).toEqual([0]);
    expect(await given([said[3]!])).toEqual([]);
  });

  it('автор и сам получатель: история — только тому, кого называет последний его список', async () => {
    const { anna, author, boris, person, given } = await asked();
    const vera = await row(4);
    const [first, second, third] = [
      await segment(author, 3, 4),
      await segment(author, 7),
      await segment(author, 9),
    ];
    const said = [await say(author, first[0]!), await say(author, first[1]!)];
    // Своё — тоже история: себя среди получателей нет.
    const [mine] = await talk(anna, 1);
    person.opened([...said, mine!], false);
    await person.knows(boris);
    // Списка не было вовсе; назвал других; назвал его; исключил.
    expect(await given([...said, mine!])).toEqual([2]);
    person.learn(author, first, [vera]);
    expect(await given(said)).toEqual([]);
    person.learn(author, second, [vera, boris]);
    expect(await given(said)).toEqual([0, 1]);
    person.learn(author, third, [vera]);
    expect(await given(said)).toEqual([]);
    // Автора среди получателей больше нет — остаётся одно «открыто раньше».
    person.gone(memberOf(author));
    expect(await given(said)).toEqual([0, 1]);
  });

  it('открытое после приёма отдано, только если просящего назвал автор — и для этого поколения', async () => {
    const { author, boris, person, given } = await asked();
    await person.knows(boris);
    const vera = await row(4);
    const [early, mine, late] = [
      await segment(author, 3, 4),
      await segment(author, 7, 9),
      await segment(author, 12),
    ];
    const said = await Promise.all([early[1]!, mine[0]!, mine[2]!, late[0]!].map((it) => say(author, it)));
    person.learn(author, early, [vera]).learn(author, [mine[0]!], [vera]).learn(author, [mine[1]!], [boris]);
    person.opened(said, false);
    // Под девятым автор ещё никого не называл.
    expect(await given(said)).toEqual([1]);
    person.learn(author, [mine[2]!], [vera, boris]);
    expect(await given(said)).toEqual([1, 2]);
    person.learn(author, late, [vera]);
    expect(await given(said)).toEqual([1, 2]);
  });

  it('ответ по списку — под карточкой, которой автор подписал', async () => {
    const { author, boris, person, given } = await asked();
    await person.knows(boris);
    const all = await segment(author, 3);
    const message = await say(author, all[0]!);
    const twin = await row(3);
    person.learn(twin, await segment(twin, 3), [boris]).opened([message], false);
    expect(await given([message])).toEqual([]);
  });

  it('не получателю сейчас и не проверенному ссылкой — ничего', async () => {
    const { anna, boris, author, person, tell } = await asked();
    const said = await talk(author, 1);
    person.opened(said);
    expect(await tell(askFrom(boris, anna, said))).toBe(0);
    await person.knows(boris);
    person.gone(memberOf(boris));
    expect(await tell(askFrom(boris, anna, said))).toBe(0);
    const vera = await row(4, false);
    await person.knows(vera);
    expect(await tell(askFrom(vera, anna, said), memberOf(vera))).toBe(0);
    expect(person.metrics).toEqual(['ask_denied', 'ask_denied', 'ask_denied']);
  });

  it('чужое имя просящего, просьба другому, о доске и мусор — ничего', async () => {
    const { anna, boris, author, person, tell } = await asked();
    await person.knows(boris);
    const said = await talk(author, 1);
    expect(await tell(askFrom(boris, anna, said), memberOf(author))).toBe(0);
    expect(await tell(askFrom(boris, author, said))).toBe(0);
    const names = { room: boris.room, requester: boris.member, responder: anna.member };
    const wants = [{ author: author.member, g: 3 }];
    expect(await tell(buildAsk({ ...names, nonce: sequence(16), what: 2, wants }).bytes)).toBe(0);
    expect(await tell(sequence(200))).toBe(0);
    expect(person.metrics).toEqual(['ask_bad', 'ask_bad', 'ask_what', 'ask_bad']);
  });

  it('раз в секунду одному просящему; тот же запрос второй раз — молча', async () => {
    const { net, anna, boris, author, person, tell } = await asked();
    await person.knows(boris);
    const said = await talk(author, 2);
    expect(await tell(askFrom(boris, anna, said, 1))).toBe(1);
    expect(await tell(askFrom(boris, anna, said, 2))).toBe(1);
    await net.clock.advance(1000);
    expect(await tell(askFrom(boris, anna, [said[1]!], 1))).toBe(1);
    expect(await tell(askFrom(boris, anna, [said[1]!], 2))).toBe(2);
    expect(person.metrics).toEqual(['ask_flood', 'ask_again']);
  });

  it('жадному — не больше двенадцати ответов в минуту, и соседу его жадность не мешает', async () => {
    const { net, anna, boris, author, person, tell } = await asked();
    const vera = await row(4);
    await person.knows(boris, vera);
    const said = await talk(author, 1);
    const answers = (to: Identity) => net.posted.filter((it) => it.to === memberOf(to)).length;
    for (let i = 0; i < 600; i++) {
      await tell(askFrom(boris, anna, said, 1000 + i));
      if (i % 20 === 0) await tell(askFrom(vera, anna, said, 5000 + i), memberOf(vera));
      await net.clock.advance(1000);
    }
    expect(answers(boris)).toBeLessThanOrEqual(6 + 60);
    expect(answers(vera)).toBe(30);
  });
});

describe('просящий: порядок и сроки', () => {
  it('спросил одного по порядку §10.4, получил, больше не спрашивает', async () => {
    const { net, asker, author, people, recall } = await gathering(5);
    const said = await talk(author, 3);
    for (const person of people) person.opened(said);
    expect(await recall([said[2]!, said[0]!], 1000)).toEqual([]);
    const [ask, ...more] = net.asks();
    expect(more).toEqual([]);
    expect(idsOf(asker, ask!.data)).toEqual(sortedIds([said[0]!, said[2]!]));
    const { nonce } = parseAsk(ask!.data, asker.me.room)!;
    const ranks = await Promise.all(people.map(({ me }) => responderRank(nonce, me.card.member)));
    const first = ranks.reduce((best, rank, i) => (compare(rank, ranks[best]!) < 0 ? i : best), 0);
    expect(ask!.to).toBe(people[first]!.member);
    // Ни соседнего сообщения, ни ключа автора ответ не даёт.
    expect(asker.reads(said)).toEqual([0, 2]);
    expect(asker.content.size).toBe(0);
    expect(asker.learned).toContain(memberOf(author));
  });

  it('молчат — следующий через полторы секунды, пока не спрошены все: каждый раз, и по трое на `nonce`', async () => {
    const { net, asker, author, people, recall } = await gathering(8);
    for (const person of people) person.lies = () => {};
    const [message] = await talk(author, 1);
    const start = net.clock.now;
    const answer: { missing?: Missing[] } = {};
    void asker.exchange.recall([message!]).then((missing) => (answer.missing = missing));
    await net.clock.advance(8 * ANSWER_MS - 1);
    expect(answer.missing).toBeUndefined();
    await net.clock.advance(1);
    expect(answer.missing).toEqual([lostOf(message!)]);
    // Первая просьба к каждому: повторы к промолчавшим идут рядом и очереди не держат.
    const first = net.asks().filter((ask, i, all) => all.findIndex(({ to }) => to === ask.to) === i);
    expect(first.map(({ at }) => at - start)).toEqual(Array.from({ length: 8 }, (_, i) => i * ANSWER_MS));
    const nonces = first.map(({ data }) => toHex(parseAsk(data, asker.me.room)!.nonce));
    expect([0, 3, 6].map((at) => new Set(nonces.slice(at, at + 3)).size)).toEqual([1, 1, 1]);
    expect(new Set(nonces).size).toBe(3);
    expect(await recall([message!], 1)).toBeUndefined();
  });

  it('ключ у двоих из двенадцати: найден всегда — и не дольше, чем спросить всех', async () => {
    for (let turn = 0; turn < 6; turn++) {
      const { net, author, people, recall } = await gathering(12);
      const said = await talk(author, 1);
      for (const at of [turn, 11 - turn]) people[at]!.opened(said);
      expect(await recall(said, 5000)).toEqual([]);
      expect(net.asks().length).toBeLessThanOrEqual(11);
    }
  });

  it('нет ни у кого — `final`: спрашивать больше некого; страница попросила снова — спрошены снова', async () => {
    const { net, author, people, recall } = await gathering(2);
    const said = await talk(author, 2);
    people[0]!.opened([said[0]!]);
    expect(await recall(said, 5000)).toEqual([lostOf(said[1]!)]);
    const before = net.asks().length;
    people[1]!.opened([said[1]!]);
    expect(await recall(said, 5000)).toEqual([]);
    expect(net.asks().length).toBeGreaterThan(before);
  });

  it('«этого нет» — следующий сразу; дали часть — у следующего спрошено остальное', async () => {
    const { net, asker, author, people, recall } = await gathering(3);
    const said = await talk(author, 2);
    const [one, two] = said.map((it) => entryOf(author, it));
    let turn = 0;
    for (const person of people)
      person.lies = (from, data) => person.reply(from, data, [[], [one!], [two!]][turn++]!);
    expect(await recall(said, 1000)).toEqual([]);
    const ids = net.asks().map(({ data }) => idsOf(asker, data));
    expect(ids).toEqual([sortedIds(said), sortedIds(said), [said[1]!.id]]);
    expect(asker.reads(said)).toEqual([0, 1]);
  });

  it('опоздавший ответ принят, и когда спрошены уже все', async () => {
    const { net, asker, author, people, asked, recall } = await gathering(2);
    const said = await talk(author, 1);
    for (const person of people)
      person.lies = (from, data) => {
        if (net.asks().length === 1)
          net.clock.timer(
            net.clock.now + 3 * ANSWER_MS,
            () => void person.track(person.reply(from, data, [entryOf(author, said[0]!)])),
          );
      };
    expect(await recall(said, 2 * ANSWER_MS + 100)).toEqual([lostOf(said[0]!)]);
    expect(asked()).toHaveLength(2);
    asker.learned.length = 0;
    await net.clock.advance(2 * ANSWER_MS);
    expect(asker.reads(said)).toEqual([0]);
    expect(asker.learned).toEqual([memberOf(author)]);
    expect(asker.metrics).toEqual([]);
  });

  it('больше предела имён — несколькими запросами; первыми — названные первыми', async () => {
    const { net, asker, author, people, recall } = await gathering(1);
    const said = await talk(author, IDS_MAX + 40);
    people[0]!.opened(said);
    expect(await recall(said, 5000)).toEqual([]);
    const asks = net.asks().map(({ data }) => idsOf(asker, data));
    expect(asks).toEqual([sortedIds(said.slice(0, IDS_MAX)), sortedIds(said.slice(IDS_MAX))]);
    const nonces = net.asks().map(({ data }) => toHex(parseAsk(data, asker.me.room)!.nonce));
    expect(new Set(nonces).size).toBe(2);
    // Тот же отвечающий отвечает раз в секунду: раньше его и не спросили.
    expect(net.asks()[1]!.at - net.asks()[0]!.at).toBeGreaterThan(1000);
  });

  it('две просьбы страницы сразу: решены обе, каждая — как только прочитано своё', async () => {
    const { net, asker, author, people } = await gathering(1);
    const said = await talk(author, 2);
    people[0]!.opened(said);
    const done: number[] = [];
    void asker.exchange.recall([said[0]!]).then(() => done.push(0));
    await net.clock.advance(10);
    void asker.exchange.recall([said[1]!]).then(() => done.push(1));
    await net.clock.advance(500);
    expect(done).toEqual([0]);
    await net.clock.advance(5000);
    expect(done).toEqual([0, 1]);
    expect(asker.reads(said)).toEqual([0, 1]);
  });

  it('чаще, чем примут ядро и отвечающий, не просит: ждёт — и ни одна просьба не пропала', async () => {
    const { net, asker, author, people } = await gathering(3);
    const said = await talk(author, 60);
    for (const person of people) person.opened(said);
    let left = said.length;
    // По одному, через раз: каждое — своя просьба.
    for (const [i, message] of said.entries())
      net.clock.timer(i * 200, () => void asker.exchange.recall([message]).then(() => left--));
    await net.clock.advance(300_000);
    expect(left).toBe(0);
    expect(asker.reads(said)).toHaveLength(60);
    for (const { metrics } of people) expect(metrics).toEqual([]);
    const busiest = (all: { at: number }[]) =>
      Math.max(...all.map(({ at }) => all.filter((it) => it.at >= at && it.at < at + 60_000).length));
    expect(busiest(net.asks())).toBeLessThanOrEqual(36);
    for (const { member } of people)
      expect(busiest(net.asks().filter(({ to }) => to === member))).toBeLessThanOrEqual(12);
  });

  it('спрашивают только получателей, проверенных ссылкой', async () => {
    const { net, asker, author, recall } = await gathering(1);
    const stranger = await row(50, false);
    new Person(net, stranger);
    await asker.knows(stranger);
    await asker.knows(await row(51));
    asker.rcp.pop();
    await recall(await talk(author, 1));
    expect(net.asks().map(({ to }) => to)).toEqual([rowOf(10)]);
  });

  it('не строка и не конверт — спрашивать не о чем и некого', async () => {
    const { net, author, recall } = await gathering(1);
    const [message] = await talk(author, 1);
    const wants = [
      { ...message!, author: 'nobody' },
      { ...message!, envelope: 'e1:nonsense' },
    ];
    expect(await recall(wants, 10)).toEqual(wants.map((it) => lostOf(it)));
    expect(net.posted).toEqual([]);
  });
});

describe('просящий: ответ — слово другого', () => {
  type Lie = (known: { author: Identity; said: Said[]; other: Said }) => MessageKey[];
  const lies: [string, Lie, string][] = [
    ['сообщение, о котором не спрашивали', ({ author, other }) => [entryOf(author, other)], 'hist_extra'],
    [
      'ключ не тот',
      ({ author, said }) => [{ ...entryOf(author, said[0]!), key: sequence(32, 0xb0) }],
      'hist_wrong',
    ],
    [
      'ключ соседнего сообщения',
      ({ author, said }) => [{ ...entryOf(author, said[0]!), key: said[1]!.key.slice() }],
      'hist_wrong',
    ],
    [
      'карточка не та, под которой автор известен',
      ({ author, said }) => [{ ...entryOf(author, said[0]!), helloId: sequence(32) }],
      'hist_hello',
    ],
  ];

  it.each(lies)('%s: спрошен следующий, от лжи не осталось ничего', async (_, lie, metric) => {
    const { net, asker, author, people, asked, recall } = await gathering(2);
    const [other, ...said] = await talk(author, 3);
    for (const person of people)
      person.lies = (from, data) =>
        net.asks().length > 1
          ? person.opened(said).exchange.answer(from, data)
          : person.reply(from, data, lie({ author, said, other: other! }));
    expect(await recall(said, 2000)).toEqual([]);
    expect(asked()).toHaveLength(2);
    expect(asker.reads([other!, ...said])).toEqual([1, 2]);
    expect(asker.messages.size).toBe(2);
    expect(toHex(asker.messages.get(said[0]!.id)!.key)).toBe(toHex(said[0]!.key));
    expect(asker.metrics).toEqual([metric]);
  });

  it('ложь об одном авторе не отнимает ответа о другом', async () => {
    const { net, asker, author, people, recall } = await gathering(1);
    const other = await row(60);
    net.archive!.set(memberOf(other), other.card.bytes);
    const said = [...(await talk(author, 2)), ...(await talk(other, 2))];
    people[0]!.lies = (from, data) =>
      people[0]!.reply(from, data, [
        { ...entryOf(author, said[0]!), key: sequence(32, 0xb0) },
        { ...entryOf(author, said[1]!), helloId: sequence(32) },
        entryOf(other, said[2]!),
        entryOf(other, said[3]!),
      ]);
    expect(await recall(said, 3000)).toEqual([lostOf(said[0]!), lostOf(said[1]!)]);
    expect(asker.reads(said)).toEqual([2, 3]);
  });

  it('ключ из одних нулей, какого честная сборка не выпустит: посчитан, и просьба идёт дальше', async () => {
    const { net, asker, author, people, recall } = await gathering(2);
    const said = await talk(author, 1);
    for (const person of people)
      person.lies = async (from, data) => {
        if (net.asks().length > 1) return person.opened(said).exchange.answer(from, data);
        const peer = person.cards.get(from)!;
        const pair = await person.cards.pair(from);
        const { room, nonce, requester, responder } = parseAsk(data, person.me.room)!;
        const head = { room, nonce, what: 1 as const, requester, responder };
        const honest = entryOf(author, said[0]!);
        const { body } = await buildHist(pair, head, person.me.card, peer, [honest], sequence(12));
        const key = await histBoxKey(pair, await sha256(body), person.me.card.helloId, peer.helloId);
        const plain = concat(honest.id, honest.helloId, new Uint8Array(32));
        const forged = concat(body, sequence(12), await aesGcmSeal(key, sequence(12), plain));
        void net.post(person.member, { kind: 'hist', data: forged, to: [from] });
      };
    expect(await recall(said, 1000)).toEqual([]);
    expect(asker.metrics).toEqual(['hist_wrong']);
  });

  it('ответ под чужим `nonce`, мусор, ответ без просьбы и повтор — не ответ; настоящий за ними принят', async () => {
    const { net, asker, author, people, recall } = await gathering(1);
    const said = await talk(author, 1);
    const [person] = people as [Person];
    person.lies = async (from, data) => {
      await person.reply(from, data, [entryOf(author, said[0]!)], { nonce: sequence(16, 0xee) });
      void net.post(person.member, { kind: 'hist', data: sequence(600), to: [from] });
      await person.opened(said).exchange.answer(from, data);
      await person.reply(from, data, [entryOf(author, said[0]!)]);
    };
    asker.exchange.hear(person.member, sequence(300));
    expect(await recall(said, 1000)).toEqual([]);
    expect(asker.metrics.sort()).toEqual(['hist_bad', 'hist_bad', 'hist_unasked', 'hist_unasked']);
    expect(asker.reads(said)).toEqual([0]);
  });

  it('конверт, которого не открыть ничем, никого не убедит, и соседнему сообщению не мешает', async () => {
    const { asker, author, people, recall } = await gathering(1);
    const said = await talk(author, 1);
    // Под именем автора — чужое сообщение его же ключом.
    const [generation] = await segment(author, 3);
    const forged = { ...(await say(await row(60), generation!)), author: memberOf(author) };
    people[0]!.opened([forged, ...said]);
    people[0]!.lies = (from, data) =>
      people[0]!.reply(
        from,
        data,
        [forged, ...said].map((it) => entryOf(author, it)),
      );
    expect(await recall([forged, ...said], 3000)).toEqual([lostOf(forged)]);
    expect(asker.reads([forged, ...said])).toEqual([1]);
  });

  it('ключи ответа затёрты у обоих, как только отданы и проверены; у просящего осталась своя копия', async () => {
    const { asker, author, people, recall } = await gathering(1);
    const said = await talk(author, 2);
    people[0]!.opened(said);
    expect(await recall(said)).toEqual([]);
    const sent = vi.mocked(buildHist).mock.calls[0]![4] as MessageKey[];
    const opened = (await vi.mocked(openHist).mock.results[0]!.value) as MessageKey[];
    expect([...sent, ...opened].map(({ key }) => toHex(key))).toEqual(
      Array(4).fill(toHex(new Uint8Array(32))),
    );
    for (const { id, key } of said) {
      expect(toHex(asker.messages.get(id)!.key)).toBe(toHex(key));
      expect(toHex(people[0]!.messages.get(id)!.key)).toBe(toHex(key));
    }
  });
});

describe('автор: кого впускали', () => {
  it('внутри и не впущен: о его сообщениях не спрашивают и чужому ключу не верят; впустили — спросили', async () => {
    const { net, asker, author, people, recall } = await gathering(1);
    const said = await talk(author, 1);
    people[0]!.opened(said);
    asker.waiting = [memberOf(author)];
    expect(await recall(said)).toEqual([lostOf(said[0]!, false)]);
    expect(net.asks()).toEqual([]);
    asker.waiting = [];
    await asker.knows(author);
    await net.clock.advance(1000);
    expect(asker.reads(said)).toEqual([0]);
  });

  it('вошёл невпущенным, пока о нём спрашивали: ответ не взят', async () => {
    const { net, asker, author, people, recall } = await gathering(1);
    const said = await talk(author, 1);
    people[0]!.lies = (from, data) => {
      asker.waiting = [memberOf(author)];
      return people[0]!.reply(from, data, [entryOf(author, said[0]!)]);
    };
    expect(await recall(said, 3000)).toEqual([lostOf(said[0]!, false)]);
    expect(net.asks()).toHaveLength(1);
    expect(asker.messages.size).toBe(0);
  });

  it('своя цепочка открывает только впущенного', async () => {
    const { asker, author } = await gathering(1);
    const all = await segment(author, 3);
    const said = [await say(author, all[0]!)];
    asker.learn(author, all);
    asker.waiting = [memberOf(author)];
    asker.cards.pin(memberOf(author), author.card);
    expect(asker.reads(said)).toEqual([]);
    asker.gone(memberOf(author));
    expect(asker.reads(said)).toEqual([]);
    await asker.knows(author);
    expect(asker.reads(said)).toEqual([0]);
    asker.gone(memberOf(author));
    expect(asker.reads(said)).toEqual([0]);
  });

  it('автор впервые назвал меня сам — отказавших спросили ещё раз, один', async () => {
    const { net, asker, author, people, recall } = await gathering(2);
    await asker.knows(author);
    const all = await segment(author, 3, 5);
    const said = [await say(author, all[0]!)];
    for (const person of people) person.learn(author, [all[0]!]).opened(said, false);
    new Person(net, author).lies = () => {};
    // Отвечающие приняли Анну раньше, чем её назвал автор: по правилу они отказывают.
    expect(await recall(said, 5000)).toEqual([lostOf(said[0]!, false)]);
    const before = net.asks().length;
    expect(before).toBe(3);
    for (const person of people) person.learn(author, [all[1]!], [asker.me]);
    asker.learn(author, [all[1]!], [asker.me]).exchange.signed(memberOf(author));
    await net.clock.advance(5000);
    expect(asker.reads(said)).toEqual([0]);
    const late = await say(author, all[0]!, 9);
    expect(await recall([late], 10_000)).toEqual([lostOf(late)]);
    // Сам автор молчит, и его спрашивают ещё; отказавших — больше нет.
    const refusals = () => net.asks().filter(({ to }) => to !== memberOf(author));
    const asks = refusals().length;
    asker.exchange.signed(memberOf(author));
    await net.clock.advance(10_000);
    expect(refusals()).toHaveLength(asks);
  });
});

describe('ранний отказ — не последний', () => {
  /** Отвечающие ещё числят автора получателем, а просящего он не назвал: по правилу они отказывают. */
  async function early(responders: number) {
    const all = await gathering(responders, { fresh: true });
    const said = await talk(all.author, 1);
    for (const person of all.people) (await person.knows(all.author)).opened(said);
    const forget = () => {
      for (const person of all.people) person.gone(memberOf(all.author));
    };
    return { ...all, said, forget };
  }

  it('автор вышел перед самым приходом просящего: каждого спросят ещё раз, один', async () => {
    const { net, asker, people, recall, said, forget } = await early(3);
    const start = net.clock.now;
    for (const { member } of people) asker.exchange.signed(member);
    net.clock.timer(start + 1000, forget);
    expect(await recall(said, 1900)).toBeUndefined();
    expect(new Set(net.asks().map(({ to }) => to)).size).toBe(3);
    expect(net.asks()).toHaveLength(3);
    await net.clock.advance(500);
    expect(asker.reads(said)).toEqual([0]);
    expect(net.asks().map(({ at }) => at - start)[3]).toBe(2000);
    await net.clock.advance(60_000);
    expect(net.asks()).toHaveLength(4);
  });

  it('автор назвал просящего, а до отвечающего его список ещё не дошёл: спросят ещё раз, один', async () => {
    const { net, asker, author, people, recall, said } = await early(1);
    await asker.knows(author);
    new Person(net, author).lies = () => {};
    const start = net.clock.now;
    for (const member of [people[0]!.member, memberOf(author)]) asker.exchange.signed(member);
    const list = await segment(author, 4);
    net.clock.timer(start + 500, () => void people[0]!.learn(author, list, [asker.me]));
    await recall(said, 5000);
    expect(asker.reads(said)).toEqual([0]);
    const asks = net.asks().filter(({ to }) => to === people[0]!.member);
    expect(asks.map(({ at }) => at - start)[0]).toBe(0);
    expect(asks).toHaveLength(2);
  });

  it('ключа нет ни у кого: по второму отказу каждого — `final`, и больше ни слова', async () => {
    const { net, asker, people, recall, said } = await early(3);
    for (const { member } of people) asker.exchange.signed(member);
    expect(await recall(said, 5000)).toEqual([lostOf(said[0]!)]);
    expect(net.asks()).toHaveLength(6);
    await net.clock.advance(60_000);
    expect(net.asks()).toHaveLength(6);
  });

  it('спросили, пока отвечающий был не на связи: назвал — спросят ещё раз, не дожидаясь срока', async () => {
    const { net, asker, people, recall, said, forget } = await early(1);
    forget();
    people[0]!.lies = () => {};
    expect(await recall(said, 2000)).toEqual([lostOf(said[0]!, false)]);
    people[0]!.lies = null;
    expect(net.asks()).toHaveLength(1);
    asker.exchange.signed(people[0]!.member);
    await net.clock.advance(2500);
    expect(asker.reads(said)).toEqual([0]);
    expect(net.asks()).toHaveLength(2);
    await net.clock.advance(300_000);
    expect(net.asks()).toHaveLength(2);
  });

  it('автор внутри и молчит: спрошена одна попытка, а не все; ушёл — спросят снова', async () => {
    const { net, asker, author, people, recall, said, forget } = await early(8);
    await asker.knows(author);
    new Person(net, author).lies = () => {};
    for (const { member } of people) asker.exchange.signed(member);
    expect(await recall(said, 10_000)).toEqual([lostOf(said[0]!, false)]);
    expect(net.asks()).toHaveLength(3);
    await net.clock.advance(60_000);
    expect(net.asks()).toHaveLength(3);
    asker.gone(memberOf(author));
    net.clock.timer(net.clock.now + 1000, forget);
    await net.clock.advance(2500);
    expect(asker.reads(said)).toEqual([0]);
    expect(net.asks()).toHaveLength(4);
  });

  it('спрошенный ещё раз отвечает и на прежнюю просьбу: поздний ответ принят', async () => {
    const { net, asker, author, people, recall, said, forget } = await early(1);
    forget();
    asker.exchange.signed(people[0]!.member);
    // Дорога длинная: ответ на первую просьбу приходит, когда ушла вторая, а на вторую не приходит вовсе.
    let turn = 0;
    people[0]!.lies = (from, data) => {
      const answer = () => void people[0]!.track(people[0]!.reply(from, data, [entryOf(author, said[0]!)]));
      if (turn++ === 0) net.clock.timer(net.clock.now + 2500, answer);
    };
    expect(await recall(said, 3000)).toEqual([]);
    expect(net.asks()).toHaveLength(2);
    expect(asker.metrics).toEqual([]);
  });
});

describe('молчание — не отказ', () => {
  /** Через сколько спросят промолчавшего: после каждого срока без ответа — вдвое позже. */
  const PAUSES = [5000, 10_000, 20_000, 40_000, 80_000];
  const silent = () => {};
  /** Когда спрашивали каждый раз, считая от первого. */
  const times = (net: Net) => net.asks().map(({ at }) => at - net.asks()[0]!.at);
  /** Сроки просьб к тому, кто молчит всё время. */
  const all = PAUSES.reduce((at, pause) => [...at, at.at(-1)! + ANSWER_MS + pause], [0]);

  it('промолчавшего спрашивают о том же ещё пять раз, всё реже, — и больше не спрашивают', async () => {
    const { net, asker, author, people, recall } = await gathering(1);
    people[0]!.lies = silent;
    const said = await talk(author, 3);
    // Что сказано странице и когда, от повторов не зависит.
    expect(await recall(said, ANSWER_MS)).toEqual(said.map((it) => lostOf(it)));
    await net.clock.advance(3_600_000);
    expect(times(net)).toEqual(all);
    for (const { data } of net.asks()) expect(idsOf(asker, data)).toEqual(sortedIds(said));
    expect(net.clock.pending).toEqual([]);
  });

  it.each([3000, 8000, 15_000, 120_000])(
    'отозвался — прочитано, и просьбы кончились (молчал %i мс)',
    async (ms) => {
      const { net, asker, author, people, recall } = await gathering(1);
      const said = await talk(author, 3);
      people[0]!.opened(said).lies = silent;
      net.clock.timer(net.clock.now + ms, () => void (people[0]!.lies = null));
      await recall(said, ms);
      expect(asker.reads(said)).toEqual([]);
      asker.learned.length = 0;
      await net.clock.advance(2 * ms + 5000);
      expect(asker.reads(said)).toEqual([0, 1, 2]);
      expect(asker.learned).toContain(memberOf(author));
      const asks = net.asks().length;
      expect(asks).toBe(all.filter((at) => at < ms).length + 1);
      await net.clock.advance(600_000);
      expect(net.asks()).toHaveLength(asks);
      expect(net.clock.pending).toEqual([]);
    },
  );

  it('ответ, который ничего не дал, — всё равно ответ: больше не спрашивают', async () => {
    const { net, author, people, recall } = await gathering(1);
    people[0]!.lies = silent;
    await recall(await talk(author, 1), 2000);
    people[0]!.lies = null;
    await net.clock.advance(600_000);
    expect(net.asks()).toHaveLength(2);
  });

  it('повтор — одна просьба на всё, о чём промолчал, а не по просьбе на сообщение', async () => {
    const { net, asker, author, people, recall } = await gathering(1);
    people[0]!.lies = silent;
    const said = await talk(author, 3);
    for (const message of said) await recall([message], 2000);
    await net.clock.advance(3_600_000);
    const sizes = net.asks().map(({ data }) => idsOf(asker, data).length);
    expect(sizes).toEqual([1, 1, 1, 3, 3, 3, 3, 3]);
  });

  it('и не больше, чем в неё помещается: об остальном — как только отозвался', async () => {
    const { net, asker, author, people, recall } = await gathering(1);
    const said = await talk(author, IDS_MAX + 40);
    people[0]!.opened(said).lies = silent;
    await recall(said, 4000);
    people[0]!.lies = null;
    await net.clock.advance(20_000);
    expect(asker.reads(said)).toHaveLength(said.length);
    const sizes = net.asks().map(({ data }) => idsOf(asker, data).length);
    expect(sizes).toEqual([IDS_MAX, 40, IDS_MAX, 40]);
  });

  it('отозвался — счёт начат заново; новое сообщение промолчавшему счёта не меняет', async () => {
    const { net, author, people, recall } = await gathering(1);
    people[0]!.lies = silent;
    const said = await talk(author, 4);
    await recall([said[0]!], 20_000);
    expect(times(net)).toEqual(all.slice(0, 3));
    await recall([said[1]!], 5000);
    expect(times(net)).toEqual([...all.slice(0, 3), 20_000]);
    await net.clock.advance(20_000);
    // Следующая просьба — в прежний срок и об обоих.
    expect(times(net).slice(4)).toEqual(all.slice(3, 4));
    people[0]!.lies = null;
    await net.clock.advance(60_000);
    expect(times(net).slice(5)).toEqual(all.slice(4, 5));
    people[0]!.lies = silent;
    const [asks, start] = [net.asks().length, net.clock.now];
    await recall([said[2]!], 3_600_000);
    expect(
      net
        .asks()
        .slice(asks)
        .map(({ at }) => at - start),
    ).toEqual(all);
  });

  it('то, о чём он промолчал, дал другой, — повтора нет; а о новом его спросят снова', async () => {
    const { net, asker, author, people, recall } = await gathering(2);
    const [mute, kind] = people as [Person, Person];
    const [one, two] = (await talk(author, 2)) as [Said, Said];
    mute.lies = silent;
    kind.opened([one]);
    const inside = (...here: Person[]) => {
      asker.rcp = here.map(({ member }) => member);
      asker.authors.noticed();
    };
    inside(mute);
    await recall([one], 2000);
    inside(mute, kind);
    await net.clock.advance(60_000);
    expect(asker.reads([one])).toEqual([0]);
    expect(net.asks().filter(({ to }) => to === mute.member)).toHaveLength(1);
    await recall([two], 20_000);
    expect(net.asks().filter(({ to }) => to === mute.member)).toHaveLength(1 + 3);
  });

  it('вышел и вернулся — спрошен снова, как впервые', async () => {
    const { net, asker, author, people, recall } = await gathering(1);
    const [person] = people as [Person];
    person.lies = silent;
    await recall(await talk(author, 1), 3_600_000);
    expect(net.asks()).toHaveLength(6);
    asker.gone(person.member);
    await net.clock.advance(60_000);
    expect(net.asks()).toHaveLength(6);
    const start = net.clock.now;
    await asker.knows(person.me);
    await net.clock.advance(3_600_000);
    expect(
      net
        .asks()
        .slice(6)
        .map(({ at }) => at - start),
    ).toEqual(all);
    // Ушёл, пока его ждали, — и срок ушёл с ним.
    await recall(await talk(author, 2), 3000);
    asker.gone(person.member);
    expect(net.clock.pending).toEqual([]);
  });

  it('остальных молчащий не задерживает: ни повторами, ни новым сообщением', async () => {
    const { net, asker, author, people, recall } = await gathering(2);
    const [mute, kind] = people as [Person, Person];
    mute.lies = silent;
    const said = await talk(author, 8);
    kind.opened(said);
    // Пока не спросят именно того, кто молчит.
    for (let n = 0; !net.asks().some(({ to }) => to === mute.member); n++) await recall([said[n]!], 2000);
    for (let n = 0; n < 3; n++) {
      const fresh = await talk(author, 1, 5 + n);
      kind.opened(fresh);
      await net.clock.advance(2000);
      expect(await recall(fresh, 100)).toEqual([]);
    }
    expect(asker.metrics).toEqual([]);
  });

  it('тридцать молчат, а ключ — у того, кого спросят последним: пока не спросили всех, никого не спрашивают второй раз', async () => {
    const { net, asker, author, people, asked, recall } = await gathering(31);
    const said = await talk(author, 1);
    for (const person of people)
      person.opened(said).lies = (from, data) => {
        if (new Set(asked()).size === people.length) return person.exchange.answer(from, data);
      };
    // Каждому — полторы секунды, и общий предел просьб здесь не мешает.
    await recall(said, people.length * ANSWER_MS);
    expect(asker.reads(said)).toEqual([0]);
    expect(net.asks()).toHaveLength(people.length);
    await net.clock.advance(3_600_000);
    expect(net.asks()).toHaveLength(people.length);
  });

  it('ключа нет ни у кого — узнают об этом, как только спрошен последний; а повторов у каждого те же пять', async () => {
    const { net, author, people, recall } = await gathering(30);
    for (const person of people) person.lies = silent;
    const said = await talk(author, 1);
    expect(await recall(said, people.length * ANSWER_MS)).toEqual([lostOf(said[0]!)]);
    await net.clock.advance(3_600_000);
    const count = (person: Person) => net.asks().filter(({ to }) => to === person.member).length;
    expect(people.map(count)).toEqual(people.map(() => 6));
    expect(net.clock.pending).toEqual([]);
  });

  it('новые сообщения повтора о прежнем не отодвигают, сколько бы их ни было', async () => {
    const { net, asker, author, people, recall } = await gathering(5);
    const [mute] = people as [Person];
    mute.lies = silent;
    const said = await talk(author, 240);
    // Остальные отвечают сразу, что ключа нет, но спросить каждого о каждом новом успевают не сразу.
    for (const message of said) await recall([message], 1000);
    const about = net
      .asks()
      .filter(({ to, data }) => to === mute.member && idsOf(asker, data).includes(said[0]!.id))
      .map(({ at }, _, [first]) => at - first!.at);
    expect(about).toHaveLength(all.length);
    about.forEach((at, n) => expect(at - all[n]!).toBeLessThan(15_000 + n * 3000));
  });

  it('спрошен о том же последний — повтор уходит сразу, хотя очередь ещё спрашивает о новом', async () => {
    const { net, asker, author, people, asked, recall } = await gathering(26);
    const [one, two] = (await talk(author, 2)) as [Said, Said];
    for (const person of people)
      person.lies = (from, data) => {
        if (person !== asked()[0]) return person.exchange.answer(from, data);
      };
    await recall([one], 14_000);
    await recall([two], 60_000);
    const first = new Map<Member, number>();
    const about = net.asks().filter(({ data }) => idsOf(asker, data).includes(one.id));
    for (const { to, at } of about) if (!first.has(to)) first.set(to, at);
    expect(first.size).toBe(people.length);
    const last = Math.max(...first.values());
    const again = about.find(({ to, at }) => to === asked()[0]!.member && at > first.get(to)!)!;
    expect(again.at).toBeGreaterThanOrEqual(last);
    expect(again.at).toBeLessThan(last + 2000);
    expect(net.asks().filter(({ at }) => at > again.at).length).toBeGreaterThan(5);
  });

  it('молчат все — повторы друг друга не ждут, хотя о новом спрошены ещё не все', async () => {
    const { net, asker, author, people, recall } = await gathering(12);
    for (const person of people) person.lies = silent;
    const [one, two] = (await talk(author, 2)) as [Said, Said];
    await recall([one], 42_000);
    // Пока о новом спрашивают по одному, третьему повтору о прежнем приходит срок.
    await recall([two], 120_000);
    for (const person of people) {
      const at = net
        .asks()
        .filter(({ to, data }) => to === person.member && idsOf(asker, data).includes(one.id))
        .map((ask) => ask.at);
      expect(at.length).toBeGreaterThan(4);
      // Со второго повтора: первый ждал, пока о прежнем спросят всех.
      const late = at.slice(2).map((ask, n) => ask - at[n + 1]! - ANSWER_MS - PAUSES[n + 1]!);
      expect(Math.max(...late)).toBeLessThan(2000);
    }
  });

  it.each([4, 25])(
    'очередь просьб встала на сбое (%i) — повтор её не ждёт, и ответ на него её поднимает',
    async (count) => {
      const { net, asker, author, people, asked, recall } = await gathering(count);
      const said = await talk(author, 1);
      let mute = true;
      for (const person of people)
        person.lies = (from, data) => {
          if (!mute || person !== asked()[0]) return person.exchange.answer(from, data);
        };
      // Попытка, в которой остался один последний, не началась. Когда их много, повторить первому к тому мигу уже пора.
      const { responderRank: real } = await vi.importActual<typeof import('..')>('..');
      vi.mocked(responderRank).mockImplementation((...args) => {
        if (net.asks().length === count - 1) throw new Error('сбой');
        return real(...args);
      });
      await recall(said, count * 1000);
      expect(asker.metrics).toEqual(['chat_error']);
      vi.mocked(responderRank).mockImplementation(real);
      mute = false;
      people.find((person) => !asked().includes(person))!.opened(said);
      await net.clock.advance(30_000);
      expect(asker.reads(said)).toEqual([0]);
    },
  );

  it('связи нет у самого просящего — повтор ждёт её и тогда уходит', async () => {
    const { net, asker, author, people, recall } = await gathering(1);
    const [person] = people as [Person];
    const said = await talk(author, 2);
    person.opened(said).lies = silent;
    await recall([said[0]!], 2000);
    person.lies = null;
    net.fate = () => 'lost';
    // Повторить уже пора, а попросить снова — ещё нет.
    await recall([said[1]!], 4900);
    expect(net.asks()).toHaveLength(2);
    net.fate = () => 'ok';
    asker.exchange.reconnected();
    await net.clock.advance(3000);
    expect(asker.reads(said)).toEqual([0, 1]);
  });

  it('сеанс кончился — и сроки с ним', async () => {
    const { net, asker, author, people, recall } = await gathering(3);
    for (const person of people) person.lies = silent;
    await recall(await talk(author, 1), 7000);
    const asks = net.asks().length;
    expect(net.clock.pending.length).toBeGreaterThan(0);
    asker.exchange.close();
    expect(net.clock.pending).toEqual([]);
    await net.clock.advance(600_000);
    expect(net.asks()).toHaveLength(asks);
  });
});

describe('карточки ушедших авторов', () => {
  it('от ядра — чужая того же номера: запись честного отвечающего с ней не сходится', async () => {
    const { net, asker, author, people, recall } = await gathering(1);
    const said = await talk(author, 1);
    people[0]!.opened(said);
    net.archive!.set(memberOf(author), (await row(2)).card.bytes);
    expect(await recall(said)).toEqual([lostOf(said[0]!)]);
    expect(asker.metrics).toContain('hist_hello');
  });

  it('автор был закреплён и ушёл, ключей от него не было: другой карточки ему не дадут', async () => {
    const { net, asker, author, people, recall } = await gathering(1);
    const twin = await row(2);
    net.archive!.set(memberOf(author), twin.card.bytes);
    (await asker.knows(author)).gone(memberOf(author));
    const said = await talk(twin, 1);
    people[0]!.opened(said);
    expect(await recall(said)).toEqual([lostOf(said[0]!)]);
    expect(asker.reads(said)).toEqual([]);
    expect(asker.authors.card(memberOf(author))!.helloId).toEqual(author.card.helloId);
  });

  it('карточки нет — просить не о чем: ключ не проверить; ядро спрошено один раз', async () => {
    const { net, author, people, recall } = await gathering(1);
    const said = await talk(author, 2);
    people[0]!.opened(said);
    net.archive!.clear();
    expect(await recall(said)).toEqual(said.map((it) => lostOf(it)));
    expect(net.asks()).toEqual([]);
    expect(net.reads).toBe(1);
  });
});

describe('повтор сам', () => {
  it('появился новый проверенный участник — спрошен он, один раз; непроверенный — нет', async () => {
    const { net, asker, author, recall } = await gathering(1);
    const said = await talk(author, 1);
    expect(await recall(said)).toEqual([lostOf(said[0]!)]);
    asker.exchange.noticed();
    await net.clock.advance(5000);
    expect(net.asks()).toHaveLength(1);
    const [stranger, empty, late] = [await row(30, false), await row(31), await row(32)];
    for (const one of [stranger, empty]) await new Person(net, one).knows(asker.me);
    (await new Person(net, late).knows(asker.me)).opened(said);
    for (const one of [stranger, empty, late]) {
      await asker.knows(one);
      // Назвал — и всё равно спрошен один раз: пришёл он позже, и ранних отказов у него нет.
      asker.exchange.signed(memberOf(one));
      for (let i = 0; i < 3; i++) asker.exchange.noticed();
      await net.clock.advance(5000);
    }
    expect(net.asks().map(({ to }) => to)).toEqual([rowOf(10), rowOf(31), rowOf(32)]);
    expect(asker.reads(said)).toEqual([0]);
    await asker.knows(await row(33));
    await net.clock.advance(5000);
    expect(net.asks()).toHaveLength(3);
  });

  it('просьба не ушла из-за обрыва: никто не спрошен, не `final`; связь вернулась — спросит снова', async () => {
    const { net, asker, author, people, recall } = await gathering(3);
    const said = await talk(author, 1);
    people[0]!.opened(said);
    net.fate = () => 'lost';
    expect(await recall(said, 100)).toEqual([lostOf(said[0]!, false)]);
    asker.exchange.noticed();
    await net.clock.advance(4000);
    expect(net.asks()).toHaveLength(1);
    net.fate = () => 'ok';
    asker.exchange.reconnected();
    await net.clock.advance(5000);
    expect(asker.reads(said)).toEqual([0]);
    const asks = net.asks().length;
    asker.exchange.reconnected();
    await net.clock.advance(5000);
    expect(net.asks()).toHaveLength(asks);
  });

  it('карточку автора прочесть не удалось — и она спрошена снова, когда вернулась связь', async () => {
    const { net, asker, author, people, recall } = await gathering(1);
    const said = await talk(author, 1);
    people[0]!.opened(said);
    const { archive } = net;
    net.archive = null;
    expect(await recall(said)).toEqual([lostOf(said[0]!, false)]);
    expect(net.asks()).toEqual([]);
    net.archive = archive;
    asker.exchange.reconnected();
    await net.clock.advance(5000);
    expect(asker.reads(said)).toEqual([0]);
  });
});

describe('просьба не дошла до ядра, а связь есть', () => {
  /** Через сколько просят сами — после каждой, которая не дошла. */
  const PAUSES = [5000, 10_000, 20_000, 40_000, 80_000];
  const row = (from = 0) => PAUSES.reduce((at, pause) => [...at, at.at(-1)! + pause], [from]);
  const times = (net: Net, from: number) => net.asks().map(({ at }) => at - from);

  it('просят сами через 5, 10, 20, 40 и 80 секунд — и ждут связи или новой просьбы страницы', async () => {
    const { net, asker, author, people, recall } = await gathering(1);
    const [one, two] = (await talk(author, 2)) as [Said, Said];
    people[0]!.opened([one, two]);
    net.fate = () => 'lost';
    const start = net.clock.now;
    expect(await recall([one], 100)).toEqual([lostOf(one, false)]);
    await net.clock.advance(3_600_000);
    expect(times(net, start)).toEqual(row());
    expect(net.clock.pending).toEqual([]);
    // Страница попросила — просьба идёт сейчас же, а ряд этим не начат заново.
    await recall([two], 600_000);
    expect(net.asks()).toHaveLength(row().length + 1);
    // Связь вернулась — ряд с начала.
    const back = net.clock.now;
    asker.exchange.reconnected();
    await net.clock.advance(3_600_000);
    expect(times(net, back).slice(row().length + 1)).toEqual(row());
    net.fate = () => 'ok';
    asker.exchange.reconnected();
    await net.clock.advance(3000);
    expect(asker.reads([one, two])).toEqual([0, 1]);
  });

  it('дошла — ряд с начала', async () => {
    const { net, asker, author, people, recall } = await gathering(1);
    const said = await talk(author, 2);
    people[0]!.opened(said);
    net.fate = () => 'lost';
    await recall([said[0]!], 20_000);
    expect(net.asks()).toHaveLength(3);
    net.fate = () => 'ok';
    await net.clock.advance(20_000);
    expect(asker.reads(said)).toEqual([0]);
    net.fate = () => 'lost';
    const start = net.clock.now;
    await recall([said[1]!], 3_600_000);
    expect(times(net, start).slice(4)).toEqual(row());
  });

  it.each([
    ['сам', 1],
    ['по новой просьбе страницы, когда сами уже не просят', Infinity],
  ])('повтор промолчавшему, которому вышел срок, уходит тоже — %s', async (_, losses) => {
    const { net, asker, author, people, recall } = await gathering(2);
    const [mute, kind] = people as [Person, Person];
    const [one, two] = (await talk(author, 2)) as [Said, Said];
    mute.opened([one]).lies = () => {};
    kind.opened([two]);
    await recall([one], 4000);
    mute.lies = null;
    // Не дошла просьба о другом, а повтору пришёл срок, пока просить нельзя.
    let lost = 0;
    net.fate = (_, { kind }) => (kind === 'ask' && lost++ < losses ? 'lost' : 'ok');
    await recall([two], 4000);
    expect(asker.reads([one])).toEqual([]);
    if (losses > 1) {
      await net.clock.advance(600_000);
      losses = 0;
      void asker.exchange.recall([two]);
    }
    await net.clock.advance(6000);
    expect(asker.reads([one, two])).toEqual([0, 1]);
  });

  it('промолчавшему не повторяют раньше, чем спросят того, до кого просьба не дошла', async () => {
    const { net, asker, author, people, asked, recall } = await gathering(2);
    const said = await talk(author, 1);
    for (const person of people)
      person.opened(said).lies = (from, data) => {
        if (person !== asked()[0]) return person.exchange.answer(from, data);
      };
    net.fate = () => (net.asks().length === 2 ? 'lost' : 'ok');
    await recall(said, 60_000);
    expect(asker.reads(said)).toEqual([0]);
    const [mute, kind] = asked();
    expect(asked()).toEqual([mute, kind, kind]);
  });

  it('две не дошли разом — это одна неудача', async () => {
    const { net, author, people, recall } = await gathering(2);
    const said = await talk(author, 2);
    for (const person of people) person.lies = () => {};
    const start = net.clock.now;
    await recall([said[0]!], ANSWER_MS + 5000 - 50);
    // О том, что просьба не дошла, узнают не сразу: за это время ушла ещё одна — повтор.
    const post = net.post.bind(net);
    net.post = async (from, command) => {
      const result = await post(from, command);
      await new Promise<void>((done) => net.clock.timer(net.clock.now + 100, done));
      return result;
    };
    net.fate = () => 'lost';
    await recall([said[1]!], 30_000);
    const at = times(net, start).slice(2);
    expect(at.slice(0, 2)).toEqual([6450, 6500]);
    // Дальше — через пять секунд и через десять, а не через десять и через двадцать.
    expect([...new Set(at.slice(2))]).toEqual([6550 + 5000, 6550 + 5000 + 100 + 10_000]);
  });

  it('сеанс кончился — и срок с ним', async () => {
    const { net, asker, author, recall } = await gathering(1);
    net.fate = () => 'lost';
    await recall(await talk(author, 1), 1000);
    expect(net.clock.pending).toHaveLength(1);
    asker.exchange.close();
    expect(net.clock.pending).toEqual([]);
    await net.clock.advance(600_000);
    expect(net.asks()).toHaveLength(1);
  });
});

describe('конец и сбои', () => {
  it('конец посреди ожидания: просьбы решены, больше ни команд, ни памяти', async () => {
    const { net, asker, author, people } = await gathering(3);
    for (const person of people) person.lies = () => {};
    const said = await talk(author, 3);
    const done: Missing[][] = [];
    for (const message of said.slice(0, 2))
      void asker.exchange.recall([message]).then((missing) => done.push(missing));
    await net.clock.advance(100);
    asker.exchange.close();
    for (const one of [asker.content, asker.messages]) one.wipe();
    await net.clock.advance(60_000);
    // Чьё имя посчитано раньше, решает машина: порядок двух просьб страницы не обещан.
    expect(done).toHaveLength(2);
    expect(done).toEqual(expect.arrayContaining(said.slice(0, 2).map((it) => [lostOf(it)])));
    expect(net.asks()).toHaveLength(1);
    expect(net.clock.pending).toEqual([]);
    expect(await asker.exchange.recall([said[2]!])).toEqual([lostOf(said[2]!)]);
    asker.exchange.noticed();
    asker.exchange.left(memberOf(author));
    asker.exchange.signed(memberOf(author));
    asker.exchange.reconnected();
    await net.clock.advance(60_000);
    expect(net.asks()).toHaveLength(1);
  });

  it('конец посреди проверки ответа: ключ не взят', async () => {
    const { net, asker, author, people } = await gathering(1);
    const said = await talk(author, 1);
    people[0]!.opened(said);
    const { openChat: real } = await vi.importActual<typeof import('..')>('..');
    vi.mocked(openChat).mockImplementationOnce(async (...args) => {
      const message = await real(...args);
      asker.exchange.close();
      asker.messages.wipe();
      return message;
    });
    const recalled = asker.exchange.recall(said);
    await net.clock.advance(1000);
    expect(await recalled).toEqual([lostOf(said[0]!)]);
    expect(asker.messages.size).toBe(0);
    expect(asker.metrics).toEqual([]);
  });
});

describe('толпа', () => {
  it('тридцать человек, десять новичков просят разом три страницы: прочитано всё, пределы целы', async () => {
    const net = new Net(60);
    const veterans = await Promise.all(Array.from({ length: 30 }, (_, i) => row(100 + i)));
    const newcomers = await Promise.all(Array.from({ length: 10 }, (_, i) => row(200 + i)));
    // Полтораста последних сообщений: пять от каждого, под разными поколениями.
    const said = (
      await Promise.all(
        Array.from({ length: 5 }, (_, i) =>
          Promise.all(veterans.map(async (one) => (await talk(one, 1, i + 1))[0]!)),
        ),
      )
    ).flat();
    // Новичков каждый уже назвал — последним своим списком, а не тем, под которым говорил.
    const last = new Map<Identity, OwnGeneration[]>();
    for (const one of veterans) last.set(one, await segment(one, 6));
    const people: Person[] = [];
    for (const one of veterans) {
      const others = veterans.filter((it) => it !== one);
      const person = (await new Person(net, one).knows(...others, ...newcomers)).opened(said);
      for (const other of others) person.learn(other, last.get(other)!, newcomers);
      people.push(person);
    }
    const readers: Person[] = [];
    for (const one of newcomers) {
      const reader = await new Person(net, one).knows(...veterans);
      for (const other of veterans) reader.exchange.signed(memberOf(other));
      readers.push(reader);
    }
    const start = net.clock.now;
    const finished: number[] = [];
    for (const { exchange } of readers)
      void Promise.all([0, 50, 100].map((at) => exchange.recall(said.slice(at, at + 50)))).then((all) => {
        expect(all).toEqual([[], [], []]);
        finished.push(net.clock.now - start);
      });
    await net.clock.advance(60_000);
    expect(finished).toHaveLength(10);
    expect(Math.max(...finished)).toBeLessThan(5000);
    for (const reader of readers) {
      expect(reader.reads(said)).toHaveLength(150);
      expect(reader.metrics).toEqual([]);
    }
    for (const { member } of [...people, ...readers])
      for (const kind of ['ask', 'hist'])
        expect(net.posted.filter((it) => it.from === member && it.kind === kind).length).toBeLessThanOrEqual(
          60,
        );
  }, 60_000);
});
