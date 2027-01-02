// @vitest-environment node
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import * as csk1 from '..';
import {
  chatLinkKey,
  freshGeneration,
  type Generation,
  type OwnGeneration,
  laterChatLink,
  PAYLOAD_MAX_BYTES,
  parseBeat,
  readEnvelope,
} from '..';
import type { Input, Machine, Member, View } from '../state';
import { secretsOf, sequence, toHex, unwiped } from '../test-kit';
import { Budget } from './budget';
import { Cards } from './cards';
import { Chat } from './chat';
import { createIdentity, type Identity } from './identity';
import { MessageKeys } from './messages';
import type { ChatWait, Sealed } from './ports';
import { FakeClock } from './testing';
import { Meeting, type Participant, ROOM } from './testing/meeting';
import { Vault } from './vault';

vi.mock('..', { spy: true });

const seconds = (count: number) => count * 1000;
const text = (words: string) => new TextEncoder().encode(words);
const words = (payload: Uint8Array) => new TextDecoder().decode(payload);
const ANNA: Member = '00000001-0000-4000-8000-000000000000';

/** Чат под рукой теста: сеанс подставной, поколения и вид задаёт тест. */
async function desk() {
  const clock = new FakeClock();
  const link = { k: sequence(16, 0x40), gen: 0 };
  const me = await createIdentity({ room: ROOM, member: ANNA, name: 'Anna', avatar: null, link });
  const vault = new Vault((_from, generation) => chat.keep(ANNA, generation));
  const view = {
    ...{ hold: false, readers: null as View['readers'], send: { built: 1, active: 1, run: 1 } },
    ...{ rcp: [] as Member[], tiles: [] as View['tiles'] },
  };
  const [metrics, beats]: [string[], [number, number][]] = [[], []];
  const count = (metric: string) => void metrics.push(metric);
  let queue = Promise.resolve();
  /** Что происходит в `tick` перед заданием чата. */
  const ticks: (() => void)[] = [];
  const chat: Chat = new Chat({
    turn: (job) =>
      void (queue = queue.then(async () => {
        ticks.shift()?.();
        fed({ type: 'tick' });
        await job();
      })),
    post: async () => 'ok',
    readCards: async () => [],
    view: () => view as unknown as View,
    beat: () => void beats.push([clock.now, chat.stored]),
    now: () => clock.now,
    random: (length) => crypto.getRandomValues(new Uint8Array(length)),
    alarm: (at, fire) => clock.timer(at, fire),
    notify: (call) => {
      try {
        call();
      } catch {
        count('observer_error');
      }
    },
    count,
  });
  /** Модуль обработал вход — здесь важны только его род и связь. */
  const fed = (input: { type: 'tick' | 'snapshot' | 'gap' } | { type: 'socket'; connected: boolean }) =>
    chat.settled(input as Input);
  const generation = (g: number) => freshGeneration(me.room, me.card.helloId, g, sequence(32, g));
  vault.putOwn(await generation(1));
  chat.attach(me, new Cards(me, {} as Machine, count), vault, new Budget());
  fed({ type: 'socket', connected: true });
  fed({ type: 'snapshot' });
  const seal = (words = 'hi') => {
    const answer: { sealed?: Sealed; waits: ChatWait[] } = { waits: [] };
    void chat
      .seal(1, text(words), (why) => void answer.waits.push(why))
      .then((sealed) => (answer.sealed = sealed));
    return answer;
  };
  const pass = async (ms = 0) => {
    for (let left = ms; left >= 0; left -= 100) {
      await clock.advance(Math.min(left, 100));
      for (let last; last !== queue;) await (last = queue);
    }
  };
  /** Модуль подал вход, и вид после него — такой. */
  const next = (patch: Partial<typeof view>) => (Object.assign(view, patch), fed({ type: 'tick' }));
  return { clock, me, chat, vault, view, metrics, beats, ticks, generation, seal, pass, next, fed };
}
const sealedOf = ({ sealed }: { sealed?: Sealed }) =>
  sealed?.ok ? { seq: sealed.seq, g: readEnvelope(sealed.envelope)!.g } : sealed;

describe('запечатать', () => {
  it('два вызова разом — два номера, поколение — действующее', async () => {
    const { seal, pass } = await desk();
    const both = [seal('one'), seal('two')];
    await pass();
    expect(both.map(sealedOf)).toEqual([
      { seq: 1, g: 1 },
      { seq: 2, g: 1 },
    ]);
  });

  it('уход увиден — ждёт поколения, рождённого после него, и запечатано уже им', async () => {
    const { vault, generation, seal, pass, next } = await desk();
    next({ hold: true });
    const waiting = [seal(), seal()];
    await pass(2000);
    expect(waiting.map(sealedOf)).toEqual([undefined, undefined]);
    vault.putOwn(await generation(2));
    next({ hold: false, send: { built: 2, active: 2, run: 2 } });
    await pass();
    expect(waiting.map(sealedOf)).toEqual([
      { seq: 1, g: 2 },
      { seq: 2, g: 2 },
    ]);
  });

  it('уход, о котором сказал только `tick` перед самой отправкой, — тоже увиден', async () => {
    const { view, ticks, seal, pass } = await desk();
    ticks.push(() => void (view.hold = true));
    const answer = seal();
    await pass(1000);
    expect(answer.sealed).toBeUndefined();
  });

  it('между двумя ждущими уход увиден снова — второе ждёт', async () => {
    const { view, ticks, seal, pass } = await desk();
    ticks.push(
      () => {},
      () => void (view.hold = true),
    );
    const both = [seal(), seal()];
    await pass(1000);
    expect(both.map(sealedOf)).toEqual([{ seq: 1, g: 1 }, undefined]);
  });

  it('строка пропала, а ухода ещё нет — ждёт поколения, у которого предела нет; ранний предел позднего не снимает', async () => {
    const { chat, vault, generation, seal, pass, next } = await desk();
    chat.expires(1);
    const answer = seal();
    await pass(500);
    expect(answer.sealed).toBeUndefined();
    // Второе построено, пока строка пропадала: она в его списке, и предел у него тот же.
    vault.putOwn(await generation(2));
    chat.expires(2);
    chat.expires(1);
    next({ send: { built: 2, active: 2, run: 1 } });
    await pass(500);
    expect(answer.sealed).toBeUndefined();
    vault.putOwn(await generation(3));
    next({ send: { built: 3, active: 3, run: 3 } });
    await pass();
    expect(sealedOf(answer)).toEqual({ seq: 1, g: 3 });
  });

  it('за пять секунд не перешёл — `hold`, номер не потрачен', async () => {
    const { seal, pass, next } = await desk();
    next({ hold: true });
    const answer = seal();
    await pass(4900);
    expect(answer.sealed).toBeUndefined();
    await pass(200);
    expect(answer.sealed).toEqual({ ok: false, why: 'hold' });
    next({ hold: false });
    const after = seal();
    await pass();
    expect(sealedOf(after)).toEqual({ seq: 1, g: 1 });
  });

  it('своих читателей ждёт три секунды от того, как написано, — и уходит, а не возвращается', async () => {
    const { chat, clock, seal, pass, next, metrics } = await desk();
    next({ readers: clock.now });
    await pass(1000);
    const answer = seal();
    await pass(2900);
    expect(answer.sealed).toBeUndefined();
    await pass(100);
    expect(sealedOf(answer)).toEqual({ seq: 1, g: 1 });
    expect([metrics, chat.longestWait]).toEqual([['chat_waited'], 3000]);
  });

  it('читателя стало не хватать после того, как написано, — оно его не ждёт, а следующее ждёт', async () => {
    const { clock, seal, pass, next } = await desk();
    next({ hold: true });
    const before = seal();
    await pass(1000);
    next({ hold: false, readers: clock.now });
    const after = seal();
    await pass();
    expect([before, after].map(sealedOf)).toEqual([{ seq: 1, g: 1 }, undefined]);
    next({ readers: null });
    await pass();
    expect(sealedOf(after)).toEqual({ seq: 2, g: 1 });
  });

  it('ухода больше не ждёт, а читателей ещё ждёт — срок у него теперь их', async () => {
    const { clock, seal, pass, next } = await desk();
    next({ hold: true, readers: clock.now });
    const answer = seal();
    await pass(1000);
    next({ hold: false });
    await pass(1900);
    expect(answer.sealed).toBeUndefined();
    await pass(100);
    expect(sealedOf(answer)).toEqual({ seq: 1, g: 1 });
  });

  it('ждало читателей, и тут уход — ждёт и его, сколько положено', async () => {
    const { clock, seal, pass, next } = await desk();
    next({ readers: clock.now });
    const answer = seal();
    await pass(1000);
    next({ hold: true });
    await pass(3900);
    expect(answer.sealed).toBeUndefined();
    await pass(100);
    expect(answer.sealed).toEqual({ ok: false, why: 'hold' });
  });

  it('действующего поколения ещё нет — ждёт так же', async () => {
    const { seal, pass, next } = await desk();
    next({ send: null as never });
    const answer = seal();
    await pass(1000);
    expect(answer.sealed).toBeUndefined();
    next({ send: { built: 1, active: 1, run: 1 } });
    await pass();
    expect(sealedOf(answer)).toEqual({ seq: 1, g: 1 });
  });

  it('тело длиннее предела конверта — `long`; самое длинное — проходит', async () => {
    const { chat, pass } = await desk();
    expect(await chat.seal(1, new Uint8Array(PAYLOAD_MAX_BYTES + 1))).toEqual({ ok: false, why: 'long' });
    const longest = chat.seal(1, new Uint8Array(PAYLOAD_MAX_BYTES));
    await pass();
    expect((await longest).ok).toBe(true);
  });

  it('тело — копия: что стало с ним, пока ждали, неважно', async () => {
    const { chat, pass, next } = await desk();
    next({ hold: true });
    const payload = text('before');
    const answer = chat.seal(1, payload);
    payload.fill(0x78);
    next({ hold: false });
    await pass();
    const sealed = await answer;
    const opened = await chat.open(ANNA, sealed.ok ? sealed.envelope : '');
    expect(opened.state === 'open' && words(opened.payload)).toBe('before');
  });

  it('свой сбой — счётчик и `off`, номер цел, следующее проходит', async () => {
    const { chat, metrics, seal, pass } = await desk();
    const broken = chat.seal(1000, text('x'));
    await pass();
    expect(await broken).toEqual({ ok: false, why: 'off' });
    expect(metrics).toEqual(['chat_error']);
    const answer = seal();
    await pass();
    expect(sealedOf(answer)).toEqual({ seq: 1, g: 1 });
  });

  it('запомнить ключ своего сообщения не вышло — он всё равно затёрт', async () => {
    const { metrics, seal, pass } = await desk();
    const { results } = vi.mocked(csk1.chatMessageKey).mock;
    const before = results.length;
    vi.spyOn(MessageKeys.prototype, 'keep').mockImplementationOnce(() => {
      throw new Error('no memory');
    });
    const answer = seal();
    await pass();
    expect(sealedOf(answer)).toEqual({ ok: false, why: 'off' });
    expect(metrics).toEqual(['chat_error']);
    const keys = await Promise.all(results.slice(before).map(({ value }) => value as Promise<Uint8Array>));
    expect(keys.map((key) => toHex(key))).toEqual(['00'.repeat(32)]);
  });

  it('до сеанса и после его конца — `off`; ждущим — тоже', async () => {
    const { chat, seal, pass, next } = await desk();
    next({ hold: true });
    const waiting = [seal(), seal()];
    await pass(500);
    chat.close();
    await pass(5000);
    expect(waiting.map(({ sealed }) => sealed)).toEqual(Array(2).fill({ ok: false, why: 'off' }));
    expect(await chat.seal(1, text('x'))).toEqual({ ok: false, why: 'off' });
    expect(await new Chat({} as never).seal(1, text('x'))).toEqual({ ok: false, why: 'off' });
  });
});

describe('чего ждёт сообщение', () => {
  const H = '00000002-0000-4000-8000-000000000000';
  type Desk = Awaited<ReturnType<typeof desk>>;
  const nameless = ({ chat, next }: Desk) => {
    chat.signed(ANNA, 1, []);
    next({ rcp: [H], tiles: [{ member: H, tile: 'waiting' }] });
  };

  it.each<[string, ChatWait, (desk: Desk) => void]>([
    ['кто-то вышел', 'left', ({ next }) => next({ hold: true })],
    ['кто-то пропал из списка', 'left', ({ chat }) => chat.expires(1)],
    ['есть читатель, а ключа у него нет', 'readers', ({ clock, next }) => next({ readers: clock.now })],
    ['и читатель, и ушедший', 'left', ({ clock, next }) => next({ hold: true, readers: clock.now })],
    ['своего ключа ещё нет', 'keys', ({ next }) => next({ send: null as never })],
    ['ключа не знает никто', 'keys', nameless],
    [
      'ключа не знает никто, и читатель один',
      'readers',
      (it) => (nameless(it), it.next({ readers: -Infinity })),
    ],
  ])('%s — `%s`', async (_, why, prepare) => {
    const it = await desk();
    prepare(it);
    const answer = it.seal();
    await it.pass(1000);
    expect([answer.sealed, answer.waits]).toEqual([undefined, [why]]);
  });

  it('ждать нечего — и не сказано ничего; читатель, принятый после написания, — не причина', async () => {
    const { clock, seal, pass, next } = await desk();
    const free = seal();
    await pass();
    next({ readers: clock.now + 1 });
    const earlier = seal();
    await pass();
    expect([free, earlier].map(({ sealed, waits }) => [sealed?.ok, waits])).toEqual([
      [true, []],
      [true, []],
    ]);
  });

  it('причина сменилась — сказано тут же, по разу; и когда срок от этого не переменился', async () => {
    const { clock, seal, pass, next } = await desk();
    next({ hold: true, readers: clock.now });
    const answer = seal();
    await pass(500);
    next({ hold: false });
    await pass(100);
    next({ hold: true });
    await pass(100);
    next({ hold: false, readers: null, send: null as never });
    expect(answer.waits).toEqual(['left', 'readers', 'left', 'keys']);
  });

  it('знает и то, что стоит за первым', async () => {
    const { clock, seal, pass, next } = await desk();
    next({ readers: clock.now });
    const both = [seal(), seal()];
    await pass(100);
    next({ hold: true });
    await pass(100);
    expect(both.map(({ waits }) => waits)).toEqual([
      ['readers', 'left'],
      ['readers', 'left'],
    ]);
  });

  it('слушатель бросил — сообщение уходит всё равно', async () => {
    const { chat, clock, next, pass, metrics } = await desk();
    next({ readers: clock.now });
    let sealed: Sealed | undefined;
    const thrower = () => {
      throw new Error('чужая ошибка');
    };
    void chat.seal(1, text('hi'), thrower).then((answer) => (sealed = answer));
    await pass(3000);
    expect([sealed?.ok, metrics]).toEqual([true, ['observer_error', 'chat_waited']]);
  });
});

describe('порт подвёл внутри вызова страницы', () => {
  it('сеанс кончился в часах, пока считали срок, — ответ всё равно есть', async () => {
    const { chat, clock } = await desk();
    const { now } = clock;
    Object.defineProperty(clock, 'now', { get: () => (chat.close(), now) });
    expect(await chat.seal(1, text('x'))).toEqual({ ok: false, why: 'off' });
  });

  it('таймер отметки бросил — странице это не вышло, номер учтён', async () => {
    const { chat, clock, seal, pass, metrics } = await desk();
    seal();
    await pass();
    vi.spyOn(clock, 'timer').mockImplementationOnce(() => {
      throw new Error('port is broken');
    });
    expect(() => chat.settle(1, 'stored')).not.toThrow();
    expect(metrics).toEqual(['chat_error']);
    expect(chat.stored).toBe(1);
  });
});

describe('ключ, которого не знает никто', () => {
  const H = '00000002-0000-4000-8000-000000000000';
  const tiles = [{ member: H, tile: 'waiting' as const }];

  it('есть кому его узнать — сообщение ждёт поколения, которое кого-то называет; ключ назван, а шифратор ещё не на нём — тоже', async () => {
    const { chat, vault, generation, seal, pass, next } = await desk();
    chat.signed(ANNA, 1, []);
    next({ rcp: [H], tiles });
    const answer = seal();
    vault.putOwn(await generation(2));
    chat.signed(ANNA, 2, ['hid']);
    next({ send: { built: 2, active: 1, run: 1 } });
    await pass(1000);
    expect(answer.sealed).toBeUndefined();
    next({ send: { built: 2, active: 2, run: 1 } });
    await pass();
    expect(sealedOf(answer)).toEqual({ seq: 1, g: 2 });
  });

  it('никого нет — или есть, но не впущен тем, кто сам хранит историю для вошедших по ссылке: ждать некого', async () => {
    const { chat, seal, pass, next } = await desk();
    chat.signed(ANNA, 1, []);
    const lone = seal();
    await pass();
    next({ tiles });
    const beforeStranger = seal();
    await pass();
    expect([lone, beforeStranger].map(sealedOf)).toEqual([
      { seq: 1, g: 1 },
      { seq: 2, g: 1 },
    ]);
  });

  it('связи нет — кто внутри, неизвестно: сообщение ждёт снимка, пришедшего после её возвращения', async () => {
    const { chat, seal, pass, next, fed } = await desk();
    chat.signed(ANNA, 1, []);
    fed({ type: 'socket', connected: false });
    const answer = seal();
    await pass(500);
    // Снимок без сокета — о том, что было: вошедшего минуту спустя он не назовёт.
    fed({ type: 'snapshot' });
    await pass(500);
    fed({ type: 'socket', connected: true });
    await pass(500);
    expect(answer.sealed).toBeUndefined();
    fed({ type: 'snapshot' });
    await pass();
    expect(sealedOf(answer)).toEqual({ seq: 1, g: 1 });
    // В снимке — вошедший, которого есть кому впустить: дальше ждут его, по прежнему правилу.
    fed({ type: 'socket', connected: false });
    fed({ type: 'socket', connected: true });
    fed({ type: 'snapshot' });
    next({ rcp: [H], tiles });
    const late = seal();
    await pass(1000);
    expect(late.sealed).toBeUndefined();
  });

  it('события могли пройти мимо — тоже неизвестно: ждёт снимка', async () => {
    const { chat, seal, pass, fed } = await desk();
    chat.signed(ANNA, 1, []);
    fed({ type: 'gap' });
    const answer = seal();
    await pass(1000);
    expect(answer.sealed).toBeUndefined();
    fed({ type: 'snapshot' });
    await pass();
    expect(sealedOf(answer)).toEqual({ seq: 1, g: 1 });
  });

  it('связи нет, а поколение кто-то знает, — сообщение не ждёт', async () => {
    const { chat, seal, pass, fed } = await desk();
    chat.signed(ANNA, 1, ['hid']);
    fed({ type: 'socket', connected: false });
    const answer = seal();
    await pass();
    expect(sealedOf(answer)).toEqual({ seq: 1, g: 1 });
  });

  it('связь не вернулась — через пять секунд `hold`, номер цел', async () => {
    const { chat, seal, pass, fed } = await desk();
    chat.signed(ANNA, 1, []);
    fed({ type: 'socket', connected: false });
    const answer = seal();
    await pass(5000);
    expect(answer.sealed).toEqual({ ok: false, why: 'hold' });
    fed({ type: 'socket', connected: true });
    fed({ type: 'snapshot' });
    const next = seal();
    await pass();
    expect(sealedOf(next)).toEqual({ seq: 1, g: 1 });
  });
});

describe('номера и отметка', () => {
  const sealed = async (count: number) => {
    const all = await desk();
    for (let i = 0; i < count; i++) all.seal();
    await all.pass();
    const next = async () => {
      const answer = all.seal();
      await all.pass();
      return answer.sealed!.ok && answer.sealed!.seq;
    };
    return { ...all, next };
  };

  it('отказан последний — номер вернулся; не последний — остался пропуском', async () => {
    const { chat, next } = await sealed(3);
    chat.settle(3, 'refused');
    expect(await next()).toBe(3);
    chat.settle(2, 'refused');
    expect(await next()).toBe(4);
  });

  it('отказаны несколько, в любом порядке, — вернулись все до последнего неотказанного', async () => {
    const { chat, next } = await sealed(4);
    for (const seq of [3, 2, 4]) chat.settle(seq, 'refused');
    expect(await next()).toBe(2);
  });

  it('принятое не вернуть, чужих номеров не бывает', async () => {
    const { chat, next } = await sealed(2);
    chat.settle(2, 'stored');
    chat.settle(2, 'refused');
    for (const seq of [0, -1, 3, 99])
      for (const fate of ['stored', 'refused'] as const) chat.settle(seq, fate);
    expect(chat.stored).toBe(2);
    expect(await next()).toBe(3);
  });

  it('номер вернули, а сообщение под ним всё же принято — он снова занят', async () => {
    const { chat, next } = await sealed(3);
    chat.settle(3, 'refused');
    chat.settle(3, 'stored');
    expect(chat.stored).toBe(3);
    expect(await next()).toBe(4);
    // Отказ тому, что уже вернули, прежнего не повторяет.
    for (const seq of [4, 4]) chat.settle(seq, 'refused');
    expect([await next(), await next()]).toEqual([4, 5]);
    chat.settle(5, 'refused');
    expect(await next()).toBe(5);
  });

  it('отметка называет последний принятый; о котором не сказано ничего — не в счёт', async () => {
    const { chat, clock, beats, pass } = await sealed(3);
    expect(chat.stored).toBe(0);
    const start = clock.now;
    chat.settle(2, 'stored');
    chat.settle(1, 'stored');
    expect(chat.stored).toBe(2);
    await pass(400);
    expect(beats).toEqual([]);
    await pass(200);
    expect(beats).toEqual([[start + 500, 2]]);
  });

  it('после сообщений — не чаще раза в пять секунд, и последнее не потеряно', async () => {
    const { chat, clock, beats, pass } = await sealed(20);
    const start = clock.now;
    for (let seq = 1; seq <= 20; seq++) {
      chat.settle(seq, 'stored');
      await pass(400);
    }
    await pass(10_000);
    expect(beats[0]![0]).toBe(start + 500);
    beats.slice(1).forEach(([at], i) => expect(at - beats[i]![0]).toBeGreaterThanOrEqual(5000));
    expect(beats.at(-1)![1]).toBe(20);
  });
});

/** Встреча, где все друг друга слышат. */
async function gathered(count: number, meeting = new Meeting({ frameMs: null })) {
  const people = Array.from({ length: count }, () => meeting.join());
  await meeting.run(seconds(6));
  expect(people.every((it) => it.session.view().rcp.length === count - 1)).toBe(true);
  return [meeting, ...people] as [Meeting, Participant, Participant, Participant];
}
/** Ответ на обещание, которому нужны часы встречи. */
async function within<T>(meeting: Meeting, ms: number, promise: Promise<T>): Promise<T | 'pending'> {
  let answer: T | 'pending' = 'pending';
  void promise.then((it) => (answer = it));
  await meeting.run(ms);
  return answer;
}
async function say(meeting: Meeting, from: Participant, what: string) {
  const sealed = await within(meeting, 200, from.session.chat.seal(1, text(what)));
  if (sealed === 'pending' || !sealed.ok) throw new Error(`not sealed: ${JSON.stringify(sealed)}`);
  from.session.chat.settle(sealed.seq, 'stored');
  const { g } = readEnvelope(sealed.envelope)!;
  return { author: from.member, g, seq: sealed.seq, envelope: sealed.envelope };
}
/** Что прочёл участник: слова или то, чего не хватило. */
async function reads(who: Participant, { author, envelope }: { author: Member; envelope: string }) {
  const opened = await who.session.chat.open(author, envelope);
  return opened.state === 'open' ? words(opened.payload) : opened.state;
}
/** Ответ страницы, когда ключа не дал никто. */
const lost = ({ author, envelope }: { author: Member; envelope: string }, final = true) => ({
  missing: [{ author, envelope, final }],
});
const vaultOf = (who: Participant) => (who.session as unknown as { vault: Vault }).vault;

describe('чат встречи', () => {
  it('сообщение открывают все, и автор тоже; имя — из карточки; чужое автору не припишут', async () => {
    const [meeting, anna, boris, vera] = await gathered(3);
    const message = await say(meeting, anna, 'привет');
    for (const who of [anna, boris, vera]) {
      const { avatar, admitted, ...by } = who.session.chat.author(anna.member)!;
      expect([by, avatar, admitted]).toEqual([
        { hello: expect.stringMatching(/^[0-9a-f]{64}$/), name: 'P1', linked: true },
        new Uint8Array(32),
        true,
      ]);
      expect(await who.session.chat.open(anna.member, message.envelope)).toEqual({
        ...{ state: 'open', g: message.g, seq: 1, kind: 1, by },
        payload: text('привет'),
      });
    }
    expect(await reads(vera, { ...message, author: boris.member })).toBe('bad');
    expect(await vera.session.chat.open(anna.member, 'e1:nonsense')).toEqual({ state: 'bad' });
    expect(await reads(vera, { ...message, author: '00000099-0000-4000-8000-000000000000' })).toBe('no-card');
    expect(meeting.faults()).toEqual([]);
  });

  it('последний принятый номер виден остальным из отметки через полсекунды', async () => {
    const [meeting, anna, boris] = await gathered(2);
    await say(meeting, anna, 'one');
    await within(meeting, 200, anna.session.chat.seal(1, text('two')));
    expect(boris.session.chat.claimed(anna.member)).toBe(0);
    await meeting.run(600);
    expect(boris.session.chat.claimed(anna.member)).toBe(1);
    const beats = anna.transport.posted.filter(({ kind }) => kind === 'beat');
    const room = Uint8Array.from(ROOM.replaceAll('-', '').match(/../g)!, (byte) => Number.parseInt(byte, 16));
    expect(parseBeat(new Uint8Array(beats.at(-1)!.data), room)!.chatSeq).toBe(1);
    expect(boris.session.chat.claimed(boris.member)).toBe(0);
  });

  it('опоздавшее сообщение: ключ медиа его поколения затёрт давно, а оно открывается', async () => {
    const [meeting, anna, boris, vera] = await gathered(3);
    const late = await say(meeting, anna, 'late');
    meeting.leave(vera);
    await meeting.run(seconds(60));
    expect(anna.session.view().send!.active).toBeGreaterThan(late.g);
    expect(vaultOf(boris).get(anna.member, late.g)).toBeNull();
    expect(vaultOf(anna).own(late.g)).toBeNull();
    expect(await reads(boris, late)).toBe('late');
    expect(await reads(anna, late)).toBe('late');
    expect(meeting.faults()).toEqual([]);
  });

  it('ушедший следующего сообщения не открывает — тем, что у него на самом деле есть, и у чужих не выпросит', async () => {
    const [meeting, anna, boris, leaver] = await gathered(3);
    const before = await say(meeting, anna, 'before');
    // Ушедшему об уходе не сказали: его сеанс жив, и всё выданное — при нём.
    meeting.core.remove(leaver.member, false);
    await meeting.run(1100);
    expect(anna.session.view().hold).toBe(true);
    const after = await say(meeting, anna, 'after').catch(async () => say(meeting, anna, 'after'));
    expect(after.g).toBeGreaterThan(before.g);
    await meeting.run(seconds(5));
    expect(await reads(boris, after)).toBe('after');
    expect(await reads(leaver, before)).toBe('before');
    // Ядро в сговоре: и шифртекст ему отдаст, и просьбу его донесёт, а остальным о нём ни слова.
    const { archive, rows } = meeting.core;
    rows.set(leaver.member, { member: leaver.member, inside: false, card: archive.get(leaver.member)! });
    expect(await reads(leaver, after)).toBe('no-key');
    const [asks, answers] = ['ask', 'hist'].map(
      (kind) => () => meeting.core.accepted.filter(({ command }) => command.kind === kind).length,
    );
    const recalled = leaver.session.chat.recall([after]);
    expect(await within(meeting, seconds(6), recalled)).toEqual(lost(after));
    expect(asks!()).toBeGreaterThan(0);
    expect(answers!()).toBe(0);
    expect(await reads(leaver, after)).toBe('no-key');
    // Ни из одного звена, которое у него есть, до нового поколения не дойти: оно свежее.
    expect(vaultOf(anna).own(anna.session.view().send!.active)!.run).toBeGreaterThan(before.g);
  });

  /** Строка пропала из списка, секунда её ухода ещё идёт: сказано сейчас, а запечатано — чем кончится. */
  async function vanished(meeting: Meeting, author: Participant, what: string) {
    expect(author.session.view().hold).toBe(false);
    const answer: { sealed?: Sealed; at?: number } = {};
    const start = meeting.clock.now;
    void author.session.chat.seal(1, text(what)).then((sealed) => {
      [answer.sealed, answer.at] = [sealed, meeting.clock.now - start];
    });
    await meeting.run(200);
    expect(answer.sealed).toBeUndefined();
    return () => {
      const { sealed, at } = answer;
      if (!sealed?.ok) throw new Error(`not sealed: ${JSON.stringify(sealed)}`);
      const { envelope, seq } = sealed;
      return { author: author.member, g: readEnvelope(envelope)!.g, envelope, seq, at: at! };
    };
  }

  it('сказанное в первую секунду после пропажи — под поколением, рождённым после неё: ушедший не прочтёт', async () => {
    const [meeting, anna, boris, leaver] = await gathered(3);
    const before = await say(meeting, anna, 'before');
    meeting.core.remove(leaver.member, false);
    // Новичок вошёл в эту же секунду: поколение ради него знает и пропавший.
    const vera = meeting.join();
    await meeting.run(150);
    const sealed = await vanished(meeting, anna, 'after');
    await meeting.run(500);
    const midway = anna.session.view();
    expect([midway.hold, midway.send!.active]).toEqual([false, before.g + 1]);
    // Всё, что даёт пропавшему его хранилище: ключ чата любого поколения того же отрезка.
    const { room, sender, cc } = vaultOf(leaver).get(anna.member, before.g)!;
    const theirs = async (g: number) =>
      chatLinkKey(await laterChatLink({ room, sender, e: before.g, cc }, g));
    expect(toHex(await theirs(before.g + 1))).toBe(toHex(vaultOf(anna).own(before.g + 1)!.chat));
    await meeting.run(seconds(5));
    const after = sealed();
    expect(after.g).toBe(before.g + 2);
    expect(vaultOf(anna).own(after.g)!.run).toBe(after.g);
    expect(toHex(await theirs(after.g))).not.toBe(toHex(vaultOf(anna).own(after.g)!.chat));
    expect(after.at).toBeLessThan(2000);
    for (const who of [anna, boris, vera]) expect(await reads(who, after)).toBe('after');
    // У пропавшего всё, что ему выдали, цело — и этого мало; выпросить не у кого.
    expect(await reads(leaver, before)).toBe('before');
    expect(await reads(leaver, after)).toBe('no-key');
    const { archive, rows } = meeting.core;
    rows.set(leaver.member, { member: leaver.member, inside: false, card: archive.get(leaver.member)! });
    const recalled = leaver.session.chat.recall([after]);
    expect(await within(meeting, seconds(6), recalled)).toEqual(lost(after));
    expect(await reads(leaver, after)).toBe('no-key');
    expect(meeting.faults()).toEqual([]);
  });

  it('строка пропала и вернулась: сообщение уходит под свежим поколением, и вернувшийся его читает', async () => {
    const [meeting, anna, boris, vera] = await gathered(3);
    const before = await say(meeting, anna, 'before');
    // Пропажу показали одной Анне: самой Вере такой снимок кончил бы сеанс.
    const { seq, rows } = meeting.core.snapshot();
    const others = rows.filter(({ member }) => member !== vera.member);
    anna.transport.inject({ type: 'snapshot', seq, rows: others, telegram: false });
    const sealed = await vanished(meeting, anna, 'meanwhile');
    anna.transport.inject(meeting.core.snapshot());
    await meeting.run(600);
    const after = sealed();
    expect(after.g).toBe(before.g + 1);
    await meeting.run(500);
    for (const who of [boris, vera]) expect(await reads(who, after)).toBe('meanwhile');
    // Ничего не застряло: следующее — сразу и под тем же.
    expect((await say(meeting, anna, 'next')).g).toBe(after.g);
    expect(meeting.faults()).toEqual([]);
  });

  it('снимок не в свой черёд, старше принятого: строки в нём нет, а сообщение не ждёт', async () => {
    const [meeting, anna, , vera] = await gathered(3);
    const { g } = await say(meeting, anna, 'before');
    const { seq, rows } = meeting.core.snapshot();
    const others = rows.filter(({ member }) => member !== vera.member);
    anna.transport.inject({ type: 'snapshot', seq: seq - 1, rows: others, telegram: false });
    expect((await say(meeting, anna, 'at once')).g).toBe(g);
    // Тот же снимок в свой черёд — ждёт.
    anna.transport.inject({ type: 'snapshot', seq, rows: others, telegram: false });
    await vanished(meeting, anna, 'later');
  });

  it('ядро замолчало сразу после пропажи: предел перехода — раньше срока сообщения, `hold` не сказан', async () => {
    const [meeting, anna, , leaver] = await gathered(3);
    const { g } = await say(meeting, anna, 'before');
    meeting.core.remove(leaver.member, false);
    await meeting.run(100);
    anna.transport.drop();
    const sealed = await vanished(meeting, anna, 'after');
    await meeting.run(seconds(5));
    expect(sealed().g).toBeGreaterThan(g);
    expect(sealed().at).toBeGreaterThan(3000);
    expect(sealed().at).toBeLessThanOrEqual(4000);
  });

  it('пропажи идут одна за другой, и свежему поколению не поспеть: через пять секунд `hold`, номер цел', async () => {
    const [meeting, anna, , vera] = await gathered(3);
    const { seq } = await say(meeting, anna, 'before');
    const flicker = async (times: number) => {
      for (let i = 0; i < times; i++) {
        const { seq, rows } = meeting.core.snapshot();
        const others = rows.filter(({ member }) => member !== vera.member);
        anna.transport.inject({ type: 'snapshot', seq, rows: others, telegram: false });
        await meeting.run(100);
        anna.transport.inject(meeting.core.snapshot());
        await meeting.run(100);
      }
    };
    await flicker(1);
    let answer: Sealed | undefined;
    void anna.session.chat.seal(1, text('never')).then((sealed) => (answer = sealed));
    await flicker(24);
    expect(answer).toBeUndefined();
    await flicker(2);
    expect(answer).toEqual({ ok: false, why: 'hold' });
    await meeting.run(500);
    expect((await say(meeting, anna, 'after')).seq).toBe(seq + 1);
    expect(meeting.faults()).toEqual([]);
  });

  it('история — через третьего, вошедшего в середине: авторов уже нет, а прочитано всё', async () => {
    const [meeting, anna, boris] = await gathered(2);
    const history = [await say(meeting, anna, 'a1'), await say(meeting, boris, 'b1')];
    const vera = meeting.join();
    await meeting.run(seconds(5));
    expect(await reads(vera, history[0]!)).toBe('no-key');
    expect(await within(meeting, seconds(3), vera.session.chat.recall(history))).toEqual({ missing: [] });
    history.push(await say(meeting, anna, 'a2'), await say(meeting, anna, 'unread'));
    await meeting.run(500);
    expect(await reads(vera, history[2]!)).toBe('a2');
    for (const one of [anna, boris]) {
      meeting.leave(one);
      await meeting.run(seconds(20));
    }
    const gleb = meeting.join();
    await meeting.run(seconds(80));
    expect(await reads(gleb, history[0]!)).toBe('no-card');
    expect(gleb.session.chat.author(anna.member)).toBeNull();
    // Чего не открывала Вера, того она не передаст, хотя ключ у неё есть: история — это прочитанное.
    expect(await within(meeting, seconds(5), gleb.session.chat.recall(history))).toEqual(lost(history[3]!));
    expect(await Promise.all(history.map((message) => reads(vera, message)))).toEqual([
      ...['a1', 'b1', 'a2', 'unread'],
    ]);
    expect(await Promise.all(history.map((message) => reads(gleb, message)))).toEqual([
      ...['a1', 'b1', 'a2', 'no-key'],
    ]);
    for (const who of [vera, gleb])
      expect(who.session.chat.author(anna.member)).toMatchObject({
        ...{ name: 'P1', linked: true, admitted: true },
      });
    expect(meeting.faults()).toEqual([]);
  });

  it('прочитать было нечем, появился тот, кто может, — страница узнала и прочла', async () => {
    const [meeting, anna, boris] = await gathered(2);
    const message = await say(meeting, anna, 'found');
    expect(await reads(boris, message)).toBe('found');
    // Анна вышла, Бориса ядро пока показывает у двери: Вере спросить некого.
    boris.transport.drop();
    meeting.core.enter(boris.member, false);
    meeting.leave(anna);
    const vera = meeting.join();
    await meeting.run(seconds(5));
    const recalled = vera.session.chat.recall([message]);
    expect(await within(meeting, seconds(1), recalled)).toEqual(lost(message));
    let changed = 0;
    vera.session.chat.onChange(() => changed++);
    meeting.core.enter(boris.member);
    boris.transport.connect();
    await meeting.run(seconds(10));
    expect(changed).toBeGreaterThan(0);
    expect(await reads(vera, message)).toBe('found');
    expect(meeting.faults()).toEqual([]);
  });

  it('единственный, кто читал, был без сокета и просьбы не слышал: вернулся — спрошен снова', async () => {
    const [meeting, anna, boris] = await gathered(2);
    const message = await say(meeting, anna, 'found');
    expect(await reads(boris, message)).toBe('found');
    // Во встрече Борис всё это время: ядро ждёт, что он вернётся. А об уходе Анны он узнает, только вернувшись.
    boris.transport.drop();
    meeting.leave(anna);
    const vera = meeting.join();
    await meeting.run(seconds(2));
    const recalled = vera.session.chat.recall([message]);
    expect(await within(meeting, seconds(3), recalled)).toEqual(lost(message, false));
    let changed = 0;
    vera.session.chat.onChange(() => changed++);
    boris.transport.connect();
    await meeting.run(seconds(4));
    expect(changed).toBeGreaterThan(0);
    expect(await reads(vera, message)).toBe('found');
    expect(meeting.faults()).toEqual([]);
  });

  /** Новичок попросил всё, как только ему стало кого спросить. */
  async function hasty(meeting: Meeting, said: Awaited<ReturnType<typeof say>>[]) {
    const who = meeting.join();
    const start = meeting.clock.now;
    while (!who.session.view().rcp.length) await meeting.run(50);
    void who.session.chat.recall(said);
    return async (ms: number) => {
      await meeting.run(start + ms - meeting.clock.now);
      return Promise.all(said.map((message) => reads(who, message)));
    };
  }

  it('автор перезагрузил страницу и сразу открыл чат: чужое — тут же, своё прежнее — через две секунды', async () => {
    const [meeting, anna, boris, vera] = await gathered(3);
    const said = [await say(meeting, anna, 'mine'), await say(meeting, boris, 'his')];
    for (const who of [anna, boris, vera]) for (const message of said) await reads(who, message);
    // Прежней строки не стало тем же снимком, каким показана новая.
    anna.session.stop();
    meeting.core.rows.delete(anna.member);
    const at = await hasty(meeting, said);
    expect(await at(1500)).toEqual(['no-key', 'his']);
    expect(await at(4000)).toEqual(['mine', 'his']);
    expect(meeting.faults()).toEqual([]);
  });

  it('автор закрыл вкладку, а строка его ещё внутри: сказанное им откроется, когда её не станет', async () => {
    const [meeting, anna, boris, vera] = await gathered(3);
    const said = [await say(meeting, anna, 'mine'), await say(meeting, boris, 'his')];
    for (const who of [anna, boris, vera]) for (const message of said) await reads(who, message);
    anna.session.stop();
    anna.transport.drop();
    const at = await hasty(meeting, said);
    expect(await at(seconds(20))).toEqual(['no-key', 'his']);
    const asks = () => meeting.core.accepted.filter(({ command }) => command.kind === 'ask').length;
    const before = asks();
    meeting.core.remove(anna.member, false);
    expect(await at(seconds(24))).toEqual(['mine', 'his']);
    expect(asks()).toBe(before + 1);
    expect(meeting.faults()).toEqual([]);
  });

  it('просьба не ушла: сокет оборван. Вернулся — спрошено само, и страница узнала', async () => {
    const [meeting, anna] = await gathered(2);
    const message = await say(meeting, anna, 'again');
    const vera = meeting.join();
    await meeting.run(seconds(5));
    vera.transport.drop();
    const recalled = vera.session.chat.recall([message]);
    expect(await within(meeting, 500, recalled)).toEqual(lost(message, false));
    let changed = 0;
    vera.session.chat.onChange(() => changed++);
    vera.transport.connect();
    await meeting.run(seconds(3));
    expect(changed).toBeGreaterThan(0);
    expect(await reads(vera, message)).toBe('again');
  });

  it('не строка и не конверт — никого не беспокоят, и ждать нечего', async () => {
    const [meeting, anna] = await gathered(2);
    const message = await say(meeting, anna, 'x');
    const vera = meeting.join();
    await meeting.run(seconds(5));
    const wants = [
      { author: anna.member, envelope: 'x' },
      { author: 'nobody', envelope: message.envelope },
    ];
    expect(await within(meeting, 10, vera.session.chat.recall(wants))).toEqual({
      missing: wants.map((it) => ({ ...it, final: true })),
    });
    expect(vera.transport.posted.some(({ kind }) => kind === 'ask')).toBe(false);
  });

  it('гость, которого не впустили: пока он внутри и когда ушёл, сообщение его не открывается ни здесь, ни у новичка', async () => {
    const [meeting, anna, boris] = await gathered(2);
    const guest = meeting.join({ linked: false, name: 'Boss' });
    await meeting.run(seconds(8));
    // Ключи он раздал сам: впустил у себя обоих.
    for (const { member } of [anna, boris]) guest.session.approve(member);
    await meeting.run(seconds(3));
    expect(anna.session.view().ask).toEqual([guest.member]);
    const said = await say(meeting, guest, 'transfer the money');
    expect(await reads(anna, said)).toBe('no-key');
    expect(anna.session.chat.author(guest.member)).toMatchObject({ name: 'Boss', admitted: false });
    expect(await within(meeting, seconds(5), anna.session.chat.recall([said]))).toEqual(lost(said, false));
    meeting.leave(guest);
    await meeting.run(seconds(5));
    const late = meeting.join();
    await meeting.run(seconds(8));
    for (const who of [anna, late]) {
      expect(await within(meeting, seconds(8), who.session.chat.recall([said]))).toEqual(lost(said));
      expect(await reads(who, said)).toBe('no-key');
      expect(who.session.chat.author(guest.member)).toMatchObject({ admitted: false });
    }
  });

  it('гостя впустили — открывается и сказанное до того, и страница узнала; ушёл — читается и дальше', async () => {
    const [meeting, anna, boris] = await gathered(2);
    const guest = meeting.join({ linked: false });
    await meeting.run(seconds(8));
    guest.session.approve(anna.member);
    await meeting.run(seconds(3));
    const said = await say(meeting, guest, 'let me in');
    expect(await reads(anna, said)).toBe('no-key');
    let changed = 0;
    anna.session.chat.onChange(() => changed++);
    anna.session.approve(guest.member);
    await meeting.run(seconds(2));
    expect(changed).toBe(1);
    expect(await reads(anna, said)).toBe('let me in');
    expect(anna.session.chat.author(guest.member)).toMatchObject({ admitted: true });
    meeting.leave(guest);
    await meeting.run(seconds(70));
    expect(await reads(anna, said)).toBe('let me in');
    expect(anna.session.chat.author(guest.member)).toMatchObject({ admitted: true });
    expect(await reads(boris, said)).toBe('no-key');
  });

  it('вошёл по коду и ждёт: сказанное не запечатано, пока ключа не знает никто; впустили — ушло, и прочли все', async () => {
    const [meeting, anna, boris] = await gathered(2);
    const guest = meeting.join({ linked: false });
    await meeting.run(seconds(8));
    expect(guest.session.view().overall).toBe('waiting');
    expect(await within(meeting, seconds(6), guest.session.chat.seal(1, text('early')))).toEqual({
      ...{ ok: false, why: 'hold' },
    });
    const sealing = guest.session.chat.seal(1, text('at the door'));
    await meeting.run(seconds(1));
    for (const { session } of [anna, boris]) session.approve(guest.member);
    const sealed = await within(meeting, seconds(3), sealing);
    if (sealed === 'pending' || !sealed.ok) throw new Error(JSON.stringify(sealed));
    expect(sealed.seq).toBe(1);
    for (const who of [anna, boris])
      expect(await reads(who, { author: guest.member, envelope: sealed.envelope })).toBe('at the door');
    expect(meeting.faults()).toEqual([]);
  });

  it('сказанное, пока он ждал у двери, названо ранним — по номеру поколения, и у каждого автора своему; дальше читается всё', async () => {
    const [meeting, anna, boris] = await gathered(2);
    const guest = meeting.join({ linked: false });
    await meeting.run(seconds(8));
    const open = ({ author, envelope }: { author: Member; envelope: string }) =>
      guest.session.chat.open(author, envelope);
    const waiting = [await say(meeting, anna, 'one'), await say(meeting, boris, 'two')] as const;
    // Автора здесь ещё не впустили: откроется ли сказанное им, пока неизвестно.
    for (const said of waiting) expect(await open(said)).toEqual({ state: 'no-key', g: said.g });
    anna.session.approve(guest.member);
    await meeting.run(50);
    // Впустили только что, и шифрует Анна ещё прежним поколением: сказанное ждёт того, которое его называет.
    const { active } = anna.session.view().send!;
    const between = await within(meeting, seconds(3), anna.session.chat.seal(1, text('three')));
    if (between === 'pending' || !between.ok) throw new Error(JSON.stringify(between));
    expect(readEnvelope(between.envelope)!.g).toBeGreaterThan(active);
    expect(await reads(guest, { author: anna.member, envelope: between.envelope })).toBe('three');
    expect(guest.session.view().rcp).toEqual([anna.member, boris.member]);
    // А пока впускать его было не за что, его и не ждали: этого он не прочтёт.
    for (const said of waiting) expect(await open(said)).toEqual({ state: 'no-key', g: said.g, early: true });
    expect(await reads(guest, await say(meeting, anna, 'four'))).toBe('four');
    expect(await reads(guest, await say(meeting, boris, 'five'))).toBe('five');
  });

  it('вошёл по коду один — говорит сразу; ждал у двери, а все вышли — тоже: ждать больше некого', async () => {
    const meeting = new Meeting({ frameMs: null });
    const guest = meeting.join({ linked: false });
    await meeting.run(seconds(3));
    expect(guest.session.view()).toMatchObject({ overall: 'waiting', tiles: [] });
    expect((await say(meeting, guest, 'nobody here')).seq).toBe(1);
    const host = meeting.join();
    await meeting.run(seconds(5));
    const waiting = guest.session.chat.seal(1, text('now?'));
    expect(await within(meeting, seconds(1), waiting)).toBe('pending');
    meeting.leave(host);
    expect(await within(meeting, seconds(2), waiting)).toMatchObject({ ok: true, seq: 2 });
  });

  it('впустили все, кто потом вышел, остался тот, кто не впускал: сообщение ждёт и его — и уходит, когда впустят', async () => {
    const [meeting, anna] = await gathered(2);
    const guest = meeting.join({ linked: false });
    await meeting.run(seconds(5));
    anna.session.approve(guest.member);
    await meeting.run(seconds(5));
    for (const other of meeting.participants.slice(0, 2)) meeting.leave(other);
    await meeting.run(seconds(5));
    const late = meeting.join();
    await meeting.run(seconds(5));
    // Ждущим у двери сеанс его больше не назовёт: впускали его однажды.
    expect(guest.session.view()).toMatchObject({ overall: 'ok', rcp: [] });
    const waiting = guest.session.chat.seal(1, text('anyone?'));
    expect(await within(meeting, seconds(2), waiting)).toBe('pending');
    guest.session.approve(late.member);
    late.session.approve(guest.member);
    const sealed = await within(meeting, seconds(3), waiting);
    if (sealed === 'pending' || !sealed.ok) throw new Error(JSON.stringify(sealed));
    expect(await reads(late, { author: guest.member, envelope: sealed.envelope })).toBe('anyone?');
  });

  /** Создательница, вошедший по ссылке и вошедший по коду, которого впустили: все слышат всех. */
  async function trio() {
    const [meeting, anna, boris] = await gathered(2);
    const gleb = meeting.join({ linked: false });
    await meeting.run(seconds(8));
    anna.session.approve(gleb.member);
    await meeting.run(seconds(8));
    for (const { session } of [anna, boris, gleb]) expect(session.view().rcp).toHaveLength(2);
    return { meeting, anna, boris, gleb };
  }
  /**
   * Страницу перезагрузили: прежняя строка ушла, новая пишет, как только сеанс поднялся, — или ещё раньше, чем модуль начал:
   * страница вправе, едва ядро приняло карточку.
   */
  async function returns(meeting: Meeting, who: Participant, what: string, eager = false) {
    meeting.leave(who);
    const again = meeting.join({ linked: who.linked });
    const ready = () => (eager ? again.session.chat.author(again.member) : again.session.view().send);
    for (let left = 2000; left && !ready(); left--) await meeting.run(1);
    expect(again.session.view().send === null).toBe(eager);
    const from = meeting.clock.now;
    const answer: { sealed?: Sealed; at?: number } = {};
    void again.session.chat.seal(1, text(what)).then((sealed) => {
      [answer.sealed, answer.at] = [sealed, meeting.clock.now - from];
    });
    return { again, answer };
  }

  it.each([
    ['создательница', 'сразу', false],
    ['вошедший по ссылке', 'сразу', false],
    ['создательница', 'ещё до первого своего поколения', true],
  ] as const)(
    '%s: вернулся новой строкой и написал %s — прочли все, и вошедший по коду тоже',
    async (who, _when, eager) => {
      const { meeting, anna, boris, gleb } = await trio();
      const [author, other] = who === 'создательница' ? [anna, boris] : [boris, anna];
      const { again, answer } = await returns(meeting, author, 'я снова тут', eager);
      await meeting.run(seconds(6));
      const { sealed, at } = answer;
      if (!sealed?.ok) throw new Error(JSON.stringify(answer));
      for (const one of [other, gleb])
        expect(await reads(one, { author: again.member, envelope: sealed.envelope })).toBe('я снова тут');
      // Ушло тем поколением, которое всех называет, — и как только шифратор на нём, а не по сроку.
      const { send, rcp } = again.session.view();
      expect(readEnvelope(sealed.envelope)!.g).toBe(send!.active);
      expect(rcp).toEqual([other.member, gleb.member].sort());
      expect(at).toBeGreaterThan(0);
      expect(at).toBeLessThan(3000);
      expect(again.session.metrics()).toMatchObject({ chat_waited: 1, chat_wait_max_ms: at });
      expect(meeting.faults()).toEqual([]);
    },
  );

  it('вернулся, а слова о вошедшем по коду всё нет: через три секунды сообщение уходит тем ключом, какой есть', async () => {
    const { meeting, anna, boris, gleb } = await trio();
    // Борис внутри и никуда не делся, а связи с ядром у него нет: ни списка, ни ключа он не пришлёт.
    boris.transport.drop();
    const { again, answer } = await returns(meeting, anna, 'есть кто?');
    expect(again.session.view()).toMatchObject({
      rcp: [boris.member],
      ask: [gleb.member],
      readers: expect.any(Number),
    });
    await meeting.run(2900);
    expect(answer.sealed).toBeUndefined();
    await meeting.run(200);
    const { sealed, at } = answer;
    if (!sealed?.ok) throw new Error(JSON.stringify(answer));
    expect(at).toBeLessThanOrEqual(3000);
    expect(readEnvelope(sealed.envelope)!.g).toBe(1);
  });

  it('вошёл ещё один, а ядро молчит: сообщение ждёт его три секунды от приёма, а не пять', async () => {
    const [meeting, anna, boris] = await gathered(2);
    const { g } = await say(meeting, anna, 'before');
    const vera = meeting.join();
    for (let left = 50; left && anna.session.view().rcp.length < 2; left--) await meeting.run(10);
    expect(anna.session.view()).toMatchObject({
      rcp: [boris.member, vera.member],
      readers: expect.any(Number),
    });
    anna.transport.drop();
    const sealed = anna.session.chat.seal(1, text('hi'));
    expect(await within(meeting, 2800, sealed)).toBe('pending');
    expect(await within(meeting, 250, sealed)).toMatchObject({ ok: true });
    expect(anna.session.view().send!.active).toBe(g);
  });

  it('принятый, пока сообщение ждёт, ему — новый: оно его не дожидается, и для вошедшего по коду оно — до входа', async () => {
    const [meeting, anna, boris] = await gathered(2);
    const gleb = meeting.join({ linked: false });
    await meeting.run(seconds(8));
    const vera = meeting.join();
    for (let left = 50; left && anna.session.view().rcp.length < 2; left--) await meeting.run(10);
    // Написано при Вере, но до Глеба: его впускают, пока сообщение ждёт её поколения.
    const sealed = anna.session.chat.seal(1, text('hi'));
    await meeting.run(120);
    anna.session.approve(gleb.member);
    await meeting.run(10);
    expect(anna.session.view().rcp).toContain(gleb.member);
    const answer = await within(meeting, 500, sealed);
    if (answer === 'pending' || !answer.ok) throw new Error(JSON.stringify(answer));
    expect(anna.session.view().readers).not.toBeNull();
    const said = { author: anna.member, envelope: answer.envelope };
    for (const one of [boris, vera]) expect(await reads(one, said)).toBe('hi');
    await meeting.run(seconds(3));
    expect(await gleb.session.chat.open(said.author, said.envelope)).toMatchObject({
      state: 'no-key',
      early: true,
    });
  });

  it('входят один за другим, а сеть медленная: из-за читателей ни одно не ждёт дольше трёх секунд и не возвращается', async () => {
    const meeting = new Meeting({ latencyMs: 700, frameMs: null });
    const anna = meeting.join();
    meeting.join();
    await meeting.run(seconds(12));
    const waits: number[] = [];
    let unbroken = 0;
    let longest = 0;
    for (let at = 0; at < 9000; at += 100) {
      if (at % 900 === 0 && at < 6300) meeting.join();
      const from = meeting.clock.now;
      void anna.session.chat.seal(1, text('hi')).then(({ ok }) => {
        expect(ok).toBe(true);
        waits.push(meeting.clock.now - from);
      });
      await meeting.run(100);
      const { readers, hold } = anna.session.view();
      expect(hold).toBe(false);
      unbroken = readers === null ? 0 : unbroken + 100;
      longest = Math.max(longest, unbroken);
    }
    await meeting.run(seconds(4));
    expect(waits).toHaveLength(90);
    // Ждать кого-нибудь пришлось бы дольше: ждут не кого-нибудь, а тех, кто был здесь, когда писали.
    expect(longest).toBeGreaterThan(4000);
    expect(Math.max(...waits)).toBeGreaterThan(1000);
    expect(Math.max(...waits)).toBeLessThanOrEqual(3000);
    // Часы подставные, а работа настоящая: около секунды, а на занятой машине — и больше пяти.
  }, 30_000);

  it('пока ждёт вошедшего, другой ушёл, а ядро молчит: трёх секунд мало — ждёт поколения, рождённого после ухода', async () => {
    const [meeting, anna, boris] = await gathered(2);
    const vera = meeting.join();
    for (let left = 50; left && anna.session.view().rcp.length < 2; left--) await meeting.run(10);
    expect(anna.session.view().rcp).toContain(vera.member);
    const sealed = anna.session.chat.seal(1, text('hi'));
    meeting.leave(boris);
    await meeting.run(200);
    anna.transport.drop();
    expect(await within(meeting, 3300, sealed)).toBe('pending');
    const { send, hold, readers } = anna.session.view();
    expect([hold, readers, send!.active]).toEqual([true, null, 1]);
    const answer = await within(meeting, 1000, sealed);
    if (answer === 'pending' || !answer.ok) throw new Error(JSON.stringify(answer));
    expect(readEnvelope(answer.envelope)!.g).toBe(send!.built);
  });

  it('поколение после ухода уже действует, а вошедшего ещё не называет: дальше сообщение ждёт только его', async () => {
    const [meeting, anna, , leaver] = await gathered(3);
    const { g } = await say(meeting, anna, 'before');
    meeting.core.remove(leaver.member, false);
    for (let left = 300; left && !anna.session.view().hold; left--) await meeting.run(10);
    const vera = meeting.join();
    for (let left = 50; left && !anna.session.view().rcp.includes(vera.member); left--) await meeting.run(10);
    const sealed = anna.session.chat.seal(1, text('after'));
    await meeting.run(10);
    expect(anna.session.view()).toMatchObject({ hold: true, readers: expect.any(Number) });
    for (let left = 50; left && anna.session.view().hold; left--) await meeting.run(10);
    expect(anna.session.view()).toMatchObject({ send: { active: g + 1 }, readers: expect.any(Number) });
    anna.transport.drop();
    expect(await within(meeting, 2000, sealed)).toBe('pending');
    expect(await within(meeting, 1000, sealed)).toMatchObject({ ok: true });
    expect(anna.session.view().send!.active).toBe(g + 1);
  });

  it('только вошедшему — его же ключом, а не историей; просить ему ничего не пришлось', async () => {
    const meeting = new Meeting({ frameMs: null });
    const anna = meeting.join();
    await meeting.run(seconds(3));
    const boris = meeting.join();
    for (let left = 50; left && !anna.session.view().rcp.length; left--) await meeting.run(50);
    const { send } = anna.session.view();
    const sealed = await within(meeting, seconds(2), anna.session.chat.seal(1, text('hi there')));
    if (sealed === 'pending' || !sealed.ok) throw new Error(JSON.stringify(sealed));
    expect(readEnvelope(sealed.envelope)!.g).toBeGreaterThan(send!.active);
    expect(await reads(boris, { author: anna.member, envelope: sealed.envelope })).toBe('hi there');
  });

  it('беседа Telegram: первое же поколение называет всех — сообщение не ждёт и того, кто ключа ещё не дал', async () => {
    const meeting = new Meeting({ frameMs: null });
    meeting.core.telegram = true;
    const anna = meeting.join({ linked: false });
    await meeting.run(seconds(3));
    const boris = meeting.join({ linked: false });
    for (let left = 50; left && !boris.session.view().send; left--) await meeting.run(20);
    expect(boris.session.view()).toMatchObject({ rcp: [anna.member], send: { active: 1 } });
    const said = await say(meeting, boris, 'hello');
    expect(said.g).toBe(1);
    await meeting.run(seconds(1));
    expect(await reads(anna, said)).toBe('hello');
  });

  it('двое по коду впустили друг друга, пока ждали третьего: говорят, не дожидаясь его', async () => {
    const [meeting, anna] = await gathered(2);
    const two = [meeting.join({ linked: false }), meeting.join({ linked: false })] as const;
    await meeting.run(seconds(8));
    const [vera, gleb] = two;
    vera.session.approve(gleb.member);
    gleb.session.approve(vera.member);
    await meeting.run(seconds(3));
    const said = await say(meeting, vera, 'just us');
    expect(await reads(gleb, said)).toBe('just us');
    expect(await reads(anna, said)).toBe('no-key');
  });

  it('ключ дал тот, кого здесь не впускали: раннее его ранним не названо, пока не впустят', async () => {
    const meeting = new Meeting({ frameMs: null });
    const zoya = meeting.join({ linked: false });
    await meeting.run(seconds(5));
    const alone = await say(meeting, zoya, 'anyone?');
    const [vera, gleb] = [meeting.join({ linked: false }), meeting.join({ linked: false })];
    await meeting.run(seconds(8));
    // Первому, кто впустил, Глеб отвечает тем же сам; дальше решает человек.
    for (const one of [vera, zoya]) {
      one.session.approve(gleb.member);
      await meeting.run(seconds(3));
    }
    expect(gleb.session.view().rcp).toEqual([vera.member]);
    const opened = () => gleb.session.chat.open(alone.author, alone.envelope);
    expect(await opened()).toEqual({ state: 'no-key', g: alone.g });
    gleb.session.approve(zoya.member);
    await meeting.run(seconds(3));
    expect(await opened()).toEqual({ state: 'no-key', g: alone.g, early: true });
  });

  it('карточку ушедшего ядро подменило, и участник с ним в сговоре: чужих слов под его именем нет', async () => {
    const [meeting, anna, mallory] = await gathered(2);
    const ruthRow: Member = '00000003-0000-4000-8000-000000000000';
    // Ключа Рут Анна не получила: сервер придержал. Карточку видела и закрепила.
    meeting.core.hand = (to, event) =>
      to === anna.member && event.type === 'packet' && event.from === ruthRow ? [] : [event];
    const ruth = meeting.join({ name: 'Ruth' });
    await meeting.run(seconds(5));
    expect(anna.session.chat.author(ruthRow)).toMatchObject({ name: 'Ruth' });
    meeting.leave(ruth);
    await meeting.run(seconds(70));
    const link = { k: sequence(16, 0x40), gen: 0 };
    const forged = await createIdentity({ room: ROOM, member: ruthRow, name: 'Ruth', avatar: null, link });
    const { chat } = await freshGeneration(forged.room, forged.card.helloId, 9, sequence(32, 5));
    const message = { seq: 1, kind: 1, payload: text('never said') as csk1.Bytes };
    const envelope = await csk1.sealChat(
      chat,
      forged.card,
      9,
      message,
      forged.ik.privateKey,
      sequence(12, 3),
    );
    meeting.core.answerCards = (members) => members.map((member) => ({ member, card: forged.card.bytes }));
    const helloId = toHex(forged.card.helloId);
    const { messages } = mallory.session.chat as unknown as { messages: MessageKeys };
    const [id, key] = [
      await csk1.chatMessageId(forged.room, envelope),
      await csk1.chatMessageKey(chat, envelope),
    ];
    messages.keep(toHex(id!), { author: ruthRow, hello: helloId, g: 9, key: key!, opened: 0 });
    const said = { author: ruthRow, envelope };
    expect(await within(meeting, seconds(8), anna.session.chat.recall([said]))).toEqual(lost(said));
    expect(await reads(anna, said)).not.toBe('never said');
  });

  it('одна строка — одна карточка до конца сеанса: другой для строки, которую знает история, он не берёт', async () => {
    const [meeting, anna, guest] = await gathered(2);
    const message = await say(meeting, guest, 'before');
    await meeting.run(500);
    expect(await reads(anna, message)).toBe('before');
    meeting.leave(guest);
    await meeting.run(seconds(70));
    const vera = meeting.join();
    await meeting.run(seconds(8));
    expect(await within(meeting, seconds(5), vera.session.chat.recall([message]))).toEqual({ missing: [] });
    const open = () => vera.session.chat.open(message.author, message.envelope);
    const before = await open();
    expect(before).toMatchObject({ state: 'open', by: { name: 'P2', linked: true } });

    const other = meeting.join({ member: guest.member, name: 'Other', linked: false });
    await meeting.run(seconds(5));
    const readCards = vi.spyOn(vera.transport, 'readCards');
    await meeting.run(seconds(60));
    for (const who of [anna, vera]) {
      expect(who.session.peer(other.member)).toBeNull();
      expect(who.session.chat.author(other.member)).toMatchObject({ name: 'P2', linked: true });
      expect(who.session.view().tiles).toContainEqual({
        member: other.member,
        tile: expect.not.stringMatching('ok'),
      });
    }
    expect(vera.session.metrics().card_conflict).toBeGreaterThan(0);
    // Недостающую карточку спрашивают, как любую другую: не чаще раза в десять секунд.
    expect(readCards.mock.calls.length).toBeLessThanOrEqual(6);
    meeting.leave(other);
    await meeting.run(seconds(1));
    expect(await open()).toEqual(before);
  });

  it('автор подписывает отрезки вперемежку: у себя его сообщения читают по позднему, а истории остальных он не мешает', async () => {
    const [meeting, anna, boris, mallory] = await gathered(3);
    const honest = [await say(meeting, anna, 'first'), await say(meeting, boris, 'second')];
    const { live } = mallory.session as unknown as { live: { identity: Identity; cards: Cards } };
    const { card, ik, ek } = live.identity;
    const listeners = [anna, boris].map(({ member }) => ({ member, card: live.cards.get(member)! }));
    const list = listeners.map((it) => it.card.hid).sort(csk1.compare);
    const chains = new Map<number, OwnGeneration>();
    const lies: Awaited<ReturnType<typeof say>>[] = [];
    // Отрезки 100…104 и 103…106: клиент свой, ядро честное.
    const bodies = { 100: 100, 103: 103, 104: 100, 106: 103 };
    for (const [g, run] of Object.entries(bodies).map(([g, run]) => [Number(g), run] as const)) {
      let it = chains.get(run) ?? (await freshGeneration(card.room, card.helloId, run, sequence(32, run)));
      while (it.g < g) it = await csk1.continuedGeneration(it);
      chains.set(run, it);
      const body = await csk1.buildKey({ g, run, list }, card, ik.privateKey);
      const boxes = new Map<Member, Uint8Array>();
      for (const { member, card: to } of listeners) {
        const pair = await csk1.pairKey(ek.privateKey, to.ekKey);
        boxes.set(member, await csk1.sealBox(pair, body, to, it, sequence(12, g)));
      }
      void mallory.transport.post({ kind: 'key', data: body.bytes, boxes });
      await meeting.run(500);
      const message = { seq: g, kind: 1, payload: text(`${g}`) as csk1.Bytes };
      const envelope = await csk1.sealChat(it.chat, card, g, message, ik.privateKey, sequence(12, 7 * g));
      lies.push({ author: mallory.member, envelope, g, seq: g });
    }
    for (const who of [anna, boris]) {
      for (const it of honest) expect(await reads(who, it)).not.toBe('no-key');
      expect(await reads(who, lies[3]!)).toBe('106');
    }
    meeting.leave(mallory);
    await meeting.run(seconds(5));
    const late = meeting.join();
    await meeting.run(seconds(5));
    await within(meeting, seconds(10), late.session.chat.recall([...lies, ...honest]));
    expect(await Promise.all(honest.map((it) => reads(late, it)))).toEqual(['first', 'second']);
    expect(await reads(late, lies[3]!)).toBe('106');
    expect(meeting.faults()).toEqual([]);
  });

  it('перед каждым сообщением и каждым ответом модулю подан `tick`', async () => {
    const [meeting, anna, boris] = await gathered(2);
    const message = await say(meeting, anna, 'x');
    const vera = meeting.join();
    await meeting.run(seconds(20));
    anna.inputs.length = 0;
    void anna.session.chat.seal(1, text('y'));
    await meeting.clock.settle();
    expect(anna.inputs).toEqual(['tick']);
    for (const { inputs } of [anna, boris]) inputs.length = 0;
    void vera.session.chat.recall([message]);
    await meeting.run(200);
    const asked = vera.transport.posted.find(({ kind }) => kind === 'ask')!.to![0];
    expect([anna, boris].find(({ member }) => member === asked)!.inputs).toContain('tick');
  });

  it('ключ пришёл позже сообщения — сказано; о том, чего не ждут, — нет; бросивший слушатель не мешает', async () => {
    const [meeting, anna, boris, vera] = await gathered(3);
    boris.transport.drop();
    meeting.leave(vera);
    await meeting.run(seconds(6));
    const message = await say(meeting, anna, 'late key');
    const told: string[] = [];
    const { chat } = boris.session;
    chat.onChange(() => {
      throw new Error('page');
    });
    chat.onChange(() => told.push('kept'));
    chat.onChange(() => told.push('gone'))();
    expect(await reads(boris, message)).toBe('no-key');
    boris.transport.connect();
    await meeting.run(seconds(10));
    expect(await reads(boris, message)).toBe('late key');
    expect(told).toEqual(['kept']);
    expect(boris.session.metrics()).toMatchObject({ observer_error: 1 });
    const gleb = meeting.join();
    await meeting.run(seconds(6));
    expect(gleb.session.view().rcp).toHaveLength(2);
    expect(told).toEqual(['kept']);
  });
});

describe('что уходит в ответах', () => {
  it('только ключи самих сообщений: ни звена, ни ключа чата, ни ключа медиа ни одного поколения', async () => {
    const [secrets, sent] = [new Set<string>(), [] as string[]];
    const { buildHist } = await vi.importActual<typeof import('..')>('..');
    // Ключи — в миг сборки: сразу после неё они затёрты.
    vi.mocked(csk1.buildHist).mockImplementation((...args) => {
      sent.push(...args[4].map(({ key }) => toHex(key)));
      return buildHist(...args);
    });
    const { put, putOwn } = Vault.prototype;
    const note = (generation: Generation) => {
      for (const bytes of secretsOf(generation)) secrets.add(toHex(bytes));
    };
    vi.spyOn(Vault.prototype, 'put').mockImplementation(function (this: Vault, from, generation) {
      note(generation);
      put.call(this, from, generation);
    });
    vi.spyOn(Vault.prototype, 'putOwn').mockImplementation(function (this: Vault, generation) {
      note(generation);
      putOwn.call(this, generation);
    });
    onTestFinished(() => void vi.restoreAllMocks());

    const [meeting, anna, boris] = await gathered(2);
    const history: Awaited<ReturnType<typeof say>>[] = [];
    const own = new Set<string>();
    for (let i = 0; i < 3; i++) {
      for (const who of [anna, boris]) {
        const { chat } = vaultOf(who).own(who.session.view().send!.active)!;
        const message = await say(meeting, who, `${i}`);
        own.add(toHex((await csk1.chatMessageKey(chat, message.envelope))!));
        history.push(message);
      }
      const guest = meeting.join();
      await meeting.run(seconds(4));
      meeting.leave(guest);
      await meeting.run(seconds(8));
    }
    for (const who of [anna, boris]) for (const message of history) await reads(who, message);
    const reader = meeting.join();
    await meeting.run(seconds(5));
    expect(await within(meeting, seconds(5), reader.session.chat.recall(history))).toEqual({ missing: [] });
    expect(sent.toSorted()).toEqual([...own].sort());
    expect(secrets.size).toBeGreaterThan(20);
    expect(sent.filter((key) => secrets.has(key))).toEqual([]);
  });
});

describe('конец сеанса', () => {
  /** Память всех ключей чата сеанса. */
  const keysOf = (who: Participant) => {
    const { content, messages } = who.session.chat as unknown as {
      content: { books: Map<Member, { segments: { links: { cc: Uint8Array }[] }[] }> };
      messages: { known: Map<string, { key: Uint8Array }> };
    };
    const links = [...content.books.values()].flatMap(({ segments }) => segments.flatMap((it) => it.links));
    return [...links.map(({ cc }) => cc), ...[...messages.known.values()].map(({ key }) => key)];
  };

  it('ключи чата затёрты; открыть, запечатать и достать больше нечего; ответы — сразу', async () => {
    const [meeting, anna, boris, vera] = await gathered(3);
    const message = await say(meeting, anna, 'x');
    expect(await reads(boris, message)).toBe('x');
    const keys = keysOf(boris);
    expect(keys.length).toBeGreaterThanOrEqual(4);
    const { chat } = boris.session;
    boris.session.stop();
    expect(keys.every((key) => key.every((byte) => byte === 0))).toBe(true);
    expect(await chat.seal(1, text('y'))).toEqual({ ok: false, why: 'off' });
    expect((await chat.open(anna.member, message.envelope)).state).not.toBe('open');
    expect(await chat.recall([message])).toEqual(lost(message));
    expect([chat.author(anna.member), chat.claimed(anna.member)]).toEqual([null, 0]);
    chat.settle(1, 'stored');
    await meeting.run(seconds(20));
    expect(await reads(vera, message)).toBe('x');
    expect(boris.session.metrics()).not.toHaveProperty('chat_error');
  });

  /** Встреча, где каждый выходит посреди дела; `chatting` — дела чата. Ответ — память ключей, которую не затёрли. */
  async function forgotten(chatting: boolean) {
    const meeting = new Meeting({ frameMs: null });
    const answers: unknown[] = [];
    const { left } = await unwiped(
      async () => {
        const [, anna, boris] = await gathered(2, meeting);
        const history = [await say(meeting, anna, 'one'), await say(meeting, boris, 'two')];
        const vera = meeting.join();
        await meeting.run(seconds(5));
        for (const { session } of [vera, boris, anna]) {
          const { chat } = session;
          const work = () => [
            chat.recall(history),
            ...history.map(({ author, envelope }) => chat.open(author, envelope)),
            chat.seal(1, text('late')),
          ];
          for (const promise of chatting ? work() : []) void promise.then((it) => answers.push(it));
          // Работа начата, но не кончена.
          await meeting.clock.advance(0);
          for (const promise of chatting ? work() : []) void promise.then((it) => answers.push(it));
          for (let i = 0; i < 3; i++) await Promise.resolve();
          session.stop();
        }
        await meeting.run(seconds(30));
      },
      () => [],
    );
    expect(meeting.faults()).toEqual([]);
    // Открытый текст — не ключ.
    return { answers, left: left.filter((from) => !from.endsWith('crypt')).sort() };
  }

  it('посреди запечатывания, открытия и просьбы: всё решено, в памяти не осталось ни одного ключа чата', async () => {
    const { answers, left } = await forgotten(true);
    expect(answers).toHaveLength(24);
    // Соли кадров держит подставной шифратор теста: их столько же, сколько и без чата.
    expect(left).toEqual((await forgotten(false)).left);
  });
});
