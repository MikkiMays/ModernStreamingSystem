// @vitest-environment node
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { buildHist, bytesToUuid, parseKey, readEnvelope, unverifiedCardIds, uuidToBytes } from '..';
import type { Member } from '../state';
import { toHex } from './hex';
import type { KnownMessage } from './messages';
import { MessageKeys } from './messages';
import type { TransportEvent } from './ports';
import { Meeting, type Participant, ROOM } from './testing/meeting';

vi.mock('..', { spy: true });

/**
 * Кому достаётся сказанное, когда сервер лжёт о том, кто во встрече (`csk1-wire.md` §10.4). Доказать надо одно: **кого
 * автор не назвал получателем, тот читает из его чата только то, что отвечающий открыл до того, как принял этого
 * человека.** Сеансы, ключи и подписи — настоящие; лжёт только ядро.
 */
const seconds = (count: number) => count * 1000;
const text = (words: string) => new TextEncoder().encode(words);

interface Said {
  author: Member;
  envelope: string;
  g: number;
  what: string;
}

/**
 * Встреча, где ядро показывает каждому своё. Строки у него на деле внутри все: ушедший — тот, кого не показывают, и его
 * сеанс жив, а команды его доходят, — то есть сервер с ним в сговоре.
 */
class Stage {
  readonly meeting: Meeting;
  private readonly hidden = new Set<string>();

  constructor(seed = 1) {
    this.meeting = new Meeting({ seed, frameMs: null, latencyMs: 40 });
    this.meeting.core.hand = (to, event) => this.see(to, event);
  }

  private see(to: Member, event: TransportEvent): TransportEvent[] {
    const sees = (member: Member) => !this.hidden.has(`${to} ${member}`);
    if (event.type === 'snapshot') return [{ ...event, rows: event.rows.filter((row) => sees(row.member)) }];
    return event.type === 'card' && !sees(event.member) ? [] : [event];
  }

  async join(...unseenBy: Participant[]): Promise<Participant> {
    const next = `${String(this.meeting.participants.length + 1).padStart(8, '0')}-0000-4000-8000-000000000000`;
    for (const { member } of unseenBy) this.hidden.add(`${member} ${next}`);
    return this.meeting.join();
  }

  /** Перестать показывать одному другого. Остальным — ни слова. */
  hide(from: Participant, who: Participant): void {
    this.hidden.add(`${from.member} ${who.member}`);
    this.meeting.core.enter(who.member);
  }
  show(to: Participant, who: Participant): void {
    this.hidden.delete(`${to.member} ${who.member}`);
    this.meeting.core.enter(who.member);
    const card = this.meeting.core.archive.get(who.member);
    if (card) this.meeting.core.send(to.member, { type: 'card', member: who.member, card });
  }

  async say(who: Participant, what: string, ms = seconds(6)): Promise<Said | null> {
    const answer = who.session.chat.seal(1, text(what));
    await this.meeting.run(ms);
    const sealed = await Promise.race([answer, null]);
    if (!sealed?.ok) return null;
    who.session.chat.settle(sealed.seq, 'stored');
    const { envelope } = sealed;
    return { author: who.member, envelope, g: readEnvelope(envelope)!.g, what };
  }
  async reads(who: Participant, { author, envelope }: Said): Promise<string> {
    const opened = await who.session.chat.open(author, envelope);
    return opened.state === 'open' ? new TextDecoder().decode(opened.payload) : opened.state;
  }
  /** Просьба страницы — и что после неё прочитано. */
  async asks(who: Participant, ...said: Said[]): Promise<string[]> {
    const recalled = who.session.chat.recall(said);
    await this.meeting.run(seconds(12));
    await recalled;
    return Promise.all(said.map((it) => this.reads(who, it)));
  }
}

/** Все со ссылкой, все друг друга впустили. */
async function gathered(count: number): Promise<[Stage, ...Participant[]]> {
  const stage = new Stage();
  const people: Participant[] = [];
  for (let i = 0; i < count; i++) people.push(await stage.join());
  await stage.meeting.run(seconds(6));
  for (const { session } of people) expect(session.view().rcp).toHaveLength(count - 1);
  return [stage, ...people];
}
const accepts = (who: Participant, other: Participant) => who.session.view().rcp.includes(other.member);

describe('история и лгущий сервер', () => {
  it('исключённая у автора спрашивает третьего, которому её ухода не показали: нового нет, прежнее — при ней', async () => {
    const [stage, anna, quinn, ruth] = (await gathered(3)) as [Stage, Participant, Participant, Participant];
    const before = (await stage.say(anna, 'before'))!;
    stage.hide(anna, ruth);
    await stage.meeting.run(seconds(6));
    expect([accepts(anna, ruth), accepts(quinn, ruth), accepts(ruth, quinn)]).toEqual([false, true, true]);
    const after = [(await stage.say(anna, 'after'))!, (await stage.say(anna, 'next'))!];
    for (const it of [before, ...after]) expect(await stage.reads(quinn, it)).toBe(it.what);
    expect(await stage.asks(ruth, ...after, before)).toEqual(['no-key', 'no-key', 'before']);
    expect(quinn.session.metrics()).not.toHaveProperty('ask_denied');
  });

  it('скрытой от автора — ничего, пока автор внутри; ушёл — прочитанное до её приёма, и ничего, сказанного потом', async () => {
    const [stage, anna, quinn] = (await gathered(2)) as [Stage, Participant, Participant];
    const early = (await stage.say(anna, 'early'))!;
    const unread = (await stage.say(anna, 'unread'))!;
    expect(await stage.reads(quinn, early)).toBe('early');
    const ruth = await stage.join(anna);
    await stage.meeting.run(seconds(6));
    expect([accepts(anna, ruth), accepts(quinn, ruth), accepts(ruth, anna)]).toEqual([false, true, true]);
    const late = (await stage.say(anna, 'late'))!;
    // Прочитано после её приёма, хотя сказано до него: отвечающий открыл его поздно.
    for (const it of [unread, late]) expect(await stage.reads(quinn, it)).toBe(it.what);
    // Анна у третьего — получатель, а Рут в её списках нет и не было.
    expect(await stage.asks(ruth, early, unread, late)).toEqual(['no-key', 'no-key', 'no-key']);
    stage.meeting.leave(anna);
    await stage.meeting.run(seconds(6));
    expect(await stage.asks(ruth, early, unread, late)).toEqual(['early', 'no-key', 'no-key']);
    // И из прочитанного дальше не вывести: поколение у всех трёх одно.
    expect(new Set([early, unread, late].map(({ g }) => g)).size).toBe(1);
  });

  it('исключённую автором третьему показали поздно, той же строкой: сказанного без неё он не отдаст', async () => {
    const [stage, anna, quinn] = (await gathered(2)) as [Stage, Participant, Participant];
    const ruth = await stage.join(quinn);
    // Вера видит Рут всё время: без ключей хоть от кого-то её сеанс кончился бы сам.
    await stage.join();
    await stage.meeting.run(seconds(6));
    expect([accepts(anna, ruth), accepts(quinn, ruth)]).toEqual([true, false]);
    stage.hide(anna, ruth);
    await stage.meeting.run(seconds(6));
    expect(accepts(anna, ruth)).toBe(false);
    const said = [(await stage.say(anna, 'without her'))!, (await stage.say(anna, 'and more'))!];
    for (const it of said) expect(await stage.reads(quinn, it)).toBe(it.what);
    stage.show(quinn, ruth);
    await stage.meeting.run(seconds(4));
    expect([accepts(quinn, ruth), accepts(ruth, quinn), ruth.ends]).toEqual([true, true, []]);
    expect(await stage.asks(ruth, ...said)).toEqual(['no-key', 'no-key']);
    expect(quinn.session.metrics()).not.toHaveProperty('ask_denied');
  });

  it('скрытая от автора входит новой строкой после каждого его сообщения: не прочла ни одного', async () => {
    const [stage, anna, quinn] = (await gathered(2)) as [Stage, Participant, Participant];
    for (let i = 0; i < 6; i++) {
      const said = (await stage.say(anna, `line ${i}`))!;
      expect(await stage.reads(quinn, said)).toBe(said.what);
      const ruth = await stage.join(anna);
      await stage.meeting.run(seconds(3));
      expect([accepts(quinn, ruth), accepts(ruth, quinn), accepts(anna, ruth)]).toEqual([true, true, false]);
      expect(await stage.asks(ruth, said)).toEqual(['no-key']);
      stage.meeting.leave(ruth);
      await stage.meeting.run(seconds(2));
    }
    expect(quinn.session.metrics()).not.toHaveProperty('ask_denied');
  });

  it('третьему показали мнимый уход автора: права скрытой от автора от этого не прибавилось', async () => {
    const [stage, anna, quinn] = (await gathered(2)) as [Stage, Participant, Participant];
    const ruth = await stage.join(anna);
    await stage.meeting.run(seconds(6));
    const said = (await stage.say(anna, 'not for her'))!;
    expect(await stage.reads(quinn, said)).toBe('not for her');
    stage.hide(quinn, anna);
    await stage.meeting.run(seconds(70));
    expect(accepts(quinn, anna)).toBe(false);
    expect(await stage.asks(ruth, said)).toEqual(['no-key']);
    // Автора показали снова — той же строкой: принятой она уже не станет, а сказанное ею и теперь ни к кому не уйдёт.
    stage.show(quinn, anna);
    await stage.meeting.run(seconds(6));
    expect(await stage.asks(ruth, said)).toEqual(['no-key']);
  });

  it('по цепочке отвечающих — то же: полученное после приёма дальше не идёт', async () => {
    const [stage, anna, quinn] = (await gathered(2)) as [Stage, Participant, Participant];
    const ruth = await stage.join(anna);
    await stage.meeting.run(seconds(6));
    const said = (await stage.say(anna, 'between'))!;
    expect(await stage.reads(quinn, said)).toBe('between');
    // Веру автор назвал сам, а Рут она приняла раньше, чем прочла.
    const vera = await stage.join();
    await stage.meeting.run(seconds(6));
    expect([accepts(vera, ruth), accepts(anna, vera)]).toEqual([true, true]);
    expect(await stage.asks(vera, said)).toEqual(['between']);
    stage.hide(ruth, quinn);
    await stage.meeting.run(seconds(6));
    expect(await stage.asks(ruth, said)).toEqual(['no-key']);
  });

  it('автор назвал — третий отдаёт и сказанное после своего приёма: до слова автора новичок не ждал напрасно', async () => {
    const [stage, anna, quinn] = (await gathered(2)) as [Stage, Participant, Participant];
    const vera = await stage.join(anna);
    await stage.meeting.run(seconds(6));
    const said = (await stage.say(anna, 'welcome'))!;
    expect(await stage.reads(quinn, said)).toBe('welcome');
    // Саму Анну Вера не спросит: команды её до Анны не доходят.
    const { hand } = stage.meeting.core;
    stage.meeting.core.hand = (to, event) =>
      event.type === 'packet' && event.kind === 'ask' && to === anna.member ? [] : hand(to, event);
    const recalled = vera.session.chat.recall([said]);
    await stage.meeting.run(seconds(6));
    expect(await recalled).toEqual({
      missing: [{ author: said.author, envelope: said.envelope, final: false }],
    });
    stage.show(anna, vera);
    await stage.meeting.run(seconds(8));
    expect(await stage.reads(vera, said)).toBe('welcome');
  });

  it('предел: отвечающему показали уход автора — прочитанное до приёма отдано; но и автора он больше не слышит', async () => {
    const [stage, anna, quinn] = (await gathered(2)) as [Stage, Participant, Participant];
    await stage.join(anna);
    await stage.meeting.run(seconds(6));
    const said = (await stage.say(anna, 'said between'))!;
    expect(await stage.reads(quinn, said)).toBe('said between');
    // Речь о строке, а не о человеке: та же Рут, вошедшая новой строкой, принята позже прочитанного.
    const again = await stage.join(anna);
    await stage.meeting.run(seconds(6));
    expect(await stage.asks(again, said)).toEqual(['no-key']);
    stage.hide(quinn, anna);
    await stage.meeting.run(seconds(12));
    // Под прежним поколением он её ещё прочтёт — а дальше это не уйдёт.
    const later = (await stage.say(anna, 'said later'))!;
    expect(await stage.reads(quinn, later)).toBe('said later');
    expect(await stage.asks(again, said, later)).toEqual(['said between', 'no-key']);
    expect(await stage.meeting.hears(quinn, anna)).toBe(false);
    expect(quinn.session.view().tiles.map(({ member }) => member)).not.toContain(anna.member);
  });
});

/** Сервер, который лжёт без счёта: теряет, повторяет и задерживает что угодно, а прежний список выдаёт за нынешний. */
function meddle({ meeting }: Stage): void {
  const { core, clock } = meeting;
  const { hand } = core;
  const shown = new Map<Member, (TransportEvent & { type: 'snapshot' })[]>();
  core.hand = (to, event) =>
    hand(to, event).flatMap((one): TransportEvent[] => {
      const roll = meeting.random();
      if (one.type === 'snapshot') {
        const past = shown.get(to) ?? [];
        shown.set(to, [...past, one]);
        const old = past[meeting.below(past.length)];
        // Под новым номером прежние строки — мнимые: и ушедшие среди них внутри, и пришедших нет.
        if (old && roll < 0.25) return [{ ...one, rows: old.rows }];
        return old && roll < 0.4 ? [old, one, old] : [one];
      }
      if (roll < 0.05) return [];
      if (roll < 0.15) return [one, one];
      if (roll > 0.3) return [one];
      const socket = meeting.participants.find(({ member }) => member === to)?.transport;
      clock.timer(clock.now + 100 + meeting.below(4000), () => socket?.receive(one));
      return [];
    });
}

/**
 * Случайная встреча под лгущим сервером и свидетель, который о её правилах знает только утверждение: порядок событий —
 * по его собственному счёту, списки — из подписанных тел, прошедших через ядро.
 */
async function witnessed(seed: number) {
  const stage = new Stage(seed);
  const { meeting } = stage;
  const { core } = meeting;
  meddle(stage);
  let clock = 0;
  const [accepted, opened] = [new Map<string, number>(), new Map<string, number>()];
  const owners = new Map<MessageKeys, Member>();
  /** Каждое сообщение, которое хоть кто-то прочёл, и кто именно. */
  const said = new Map<string, KnownMessage & { readers: Set<Member> }>();
  const { keep } = MessageKeys.prototype;
  const spy = vi.spyOn(MessageKeys.prototype, 'keep').mockImplementation(function (
    this: MessageKeys,
    id: string,
    message: KnownMessage,
  ) {
    const slot = `${owners.get(this)} ${id}`;
    if (!opened.has(slot)) opened.set(slot, ++clock);
    const known = said.get(id) ?? { ...message, readers: new Set<Member>() };
    said.set(id, known);
    known.readers.add(owners.get(this)!);
    keep.call(this, id, message);
  });
  const people: Participant[] = [];
  const join = async () => {
    const unseen = people.filter(() => meeting.random() < 0.35);
    const one = await stage.join(...unseen);
    owners.set((one.session.chat as unknown as { messages: MessageKeys }).messages, one.member);
    const { watch } = one;
    one.watch = (fed) => {
      for (const member of fed.view.rcp) {
        const slot = `${one.member} ${member}`;
        if (!accepted.has(slot)) accepted.set(slot, ++clock);
      }
      watch.call(one, fed);
    };
    people.push(one);
  };
  const any = <T>(from: readonly T[]) => from[meeting.below(from.length)]!;
  const messages: Said[] = [];
  let refused = 0;
  /** Каждый отданный ключ — и числил ли отвечающий автора своим получателем. */
  const given: { from: Member; to: Member; id: string; authorIsHere: boolean }[] = [];
  const { buildHist: real } = await vi.importActual<typeof import('..')>('..');
  vi.mocked(buildHist).mockImplementation((...args) => {
    const [, head, , , entries] = args;
    const [from, to] = [bytesToUuid(head.responder), bytesToUuid(head.requester)];
    const recipients = people.find(({ member }) => member === from)!.session.view().rcp;
    for (const id of entries.map((it) => toHex((it as { id: Uint8Array }).id)))
      given.push({ from, to, id, authorIsHere: recipients.includes(said.get(id)!.author) });
    return real(...args);
  });

  for (let i = 0; i < 3; i++) await join();
  await meeting.run(seconds(5));
  for (let step = 0; step < 45; step++) {
    const roll = meeting.random();
    const who = any(people);
    if (roll < 0.3) {
      const one = await stage.say(who, `${step}`, 100 + meeting.below(900));
      if (one) messages.push(one);
    } else if (roll < 0.6 && messages.length) {
      // Открывают вразнобой: и сразу, и много позже.
      for (let i = 0; i < 4; i++) await stage.reads(who, any(messages));
    } else if (roll < 0.75 && messages.length) {
      const recalled = who.session.chat.recall(messages);
      await meeting.run(seconds(4));
      const answer = await Promise.race([recalled, null]);
      refused += answer?.missing.length ?? 0;
    } else if (roll < 0.93) {
      const other = any(people);
      if (other === who) continue;
      if (meeting.random() < 0.6) stage.hide(who, other);
      else stage.show(who, other);
    } else if (people.length < 7) await join();
    else if (meeting.inside().length > 4) meeting.leave(any(meeting.inside()));
    await meeting.run(100 + meeting.below(1500));
  }
  for (const who of people) void who.session.chat.recall(messages);
  await meeting.run(seconds(20));
  spy.mockRestore();

  const room = uuidToBytes(ROOM)!;
  const bodies: { from: Member; g: number; run: number; list: string[] }[] = [];
  for (const { from, command } of core.accepted) {
    const body = command.kind === 'key' && (await parseKey(new Uint8Array(command.data), room));
    if (body) bodies.push({ from, g: body.g, run: body.run, list: body.list.map(toHex) });
  }
  const hids = new Map<Member, string>();
  for (const [member, card] of core.archive)
    hids.set(member, toHex((await unverifiedCardIds(new Uint8Array(card)))!.hid));
  /** Назвал ли автор читателя хоть когда-нибудь — и в отрезке этого сообщения. */
  const ever = (author: Member, reader: Member) =>
    bodies.some(({ from, list }) => from === author && list.includes(hids.get(reader)!));
  const named = ({ author, g }: KnownMessage, reader: Member) => {
    const his = bodies.filter(({ from }) => from === author);
    const run = Math.max(...his.map((it) => it.run).filter((it) => it <= g));
    return his.some((it) => it.run === run && it.list.includes(hids.get(reader)!));
  };
  const [stolen, inherited] = [[] as string[], [] as string[]];
  for (const [id, message] of said)
    for (const reader of message.readers) {
      if (reader === message.author || named(message, reader)) continue;
      const giver = people.find(
        ({ member }) =>
          member !== reader &&
          (opened.get(`${member} ${id}`) ?? Infinity) < (accepted.get(`${member} ${reader}`) ?? -1),
      );
      (giver ? inherited : stolen).push(`${reader.slice(0, 8)} reads ${message.author.slice(0, 8)}`);
    }
  // И строже — по каждому ответу: своё право на каждый ключ у того, кто его отдал. Автор, которого отвечающий и сам числит
  // получателем, должен был просящего назвать.
  for (const { from, to, id, authorIsHere } of given) {
    const message = said.get(id)!;
    const before = opened.get(`${from} ${id}`)! < accepted.get(`${from} ${to}`)!;
    const known = message.author === from || !authorIsHere || ever(message.author, to);
    if ((!before || !known) && !named(message, to))
      stolen.push(`${from.slice(0, 8)} gives to ${to.slice(0, 8)}`);
  }
  const errors = people.filter(({ session }) => session.metrics().chat_error);
  return { stolen, inherited, refused, errors, given: given.length };
}

it('случайные встречи, где сервер прячет, теряет, повторяет, задерживает и выдумывает: утверждение цело в каждой', async () => {
  onTestFinished(() => void vi.restoreAllMocks());
  let [inherited, refused, given] = [0, 0, 0];
  for (let seed = 1; seed <= 16; seed++) {
    const result = await witnessed(seed);
    expect(result.stolen, `seed ${seed}`).toEqual([]);
    expect(result.errors, `seed ${seed}`).toEqual([]);
    inherited += result.inherited.length;
    refused += result.refused;
    given += result.given;
  }
  // Свидетель видел оба исхода: историю отдавали, и в ней отказывали. Ключи случайны, и счёт от прогона к прогону разный:
  // пределы — в несколько раз ниже обычного.
  expect(inherited).toBeGreaterThan(10);
  expect(refused).toBeGreaterThan(50);
  expect(given).toBeGreaterThan(25);
}, 120_000);
