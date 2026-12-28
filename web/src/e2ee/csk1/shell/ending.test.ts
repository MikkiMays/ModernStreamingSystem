// @vitest-environment node
import { setImmediate } from 'node:timers/promises';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { Generation } from '..';
import { type Member, UNPIN_MS } from '../state';
import { secretsOf, sequence } from '../test-kit';
import type { Cards } from './cards';
import { Inbox } from './inbox';
import type { Outbox } from './outbox';
import type { PostResult, SessionOptions, StartResult } from './ports';
import { ShellSession } from './session';
import { FakeEnv, FakeMedia, FakeTransport } from './testing';
import { Meeting, type Participant, ROOM } from './testing/meeting';
import { Vault } from './vault';

/**
 * Конец сеанса внутри чужого кода: порт, наблюдатель, функция отмены вправе позвать `stop()` прямо из своего вызова и
 * вправе бросить. Что бы это ни было и где бы ни случилось, после конца порты молчат, своё затёрто, о конце сказано раз.
 */
const PORTS = {
  transport: ['post', 'readCards', 'readSnapshot', 'subscribe'],
  media: [
    ...['setSendKey', 'expireSendKeys', 'requestKeyFrame', 'setPublish', 'addReceiveKey'],
    ...['setReceiveKeyTimes', 'removeReceiveKey', 'forget', 'subscribe'],
  ],
  env: ['random', 'timer', 'lock', 'now'],
} as const;
/**
 * `inside` — `stop()` внутри вызова, `after` — через несколько шагов после него, `later` — через оборот цикла событий,
 * `throws` — порт бросил.
 */
type Strike = 'inside' | 'after' | 'later' | 'throws';
type Port = Record<string, (...args: unknown[]) => unknown>;
type Insides = {
  vault: Vault;
  chat: {
    content: { books: Map<Member, { segments: { links: { cc: Uint8Array }[] }[] }> };
    messages: { known: Map<string, { key: Uint8Array }> };
  };
  live: { identity: { linkProofKey: Uint8Array | null }; inbox: Inbox; cards: Cards; outbox: Outbox } | null;
};

const wiped = (bytes: Uint8Array) => bytes.every((byte) => byte === 0);
const pending = Symbol('pending');
const answered = (start: Promise<StartResult>) => Promise.race([start, setImmediate(pending)]);

const unhandled: unknown[] = [];
const onUnhandled = (reason: unknown) => void unhandled.push(reason);
beforeAll(() => void process.on('unhandledRejection', onUnhandled));
afterAll(() => void process.off('unhandledRejection', onUnhandled));

/** Конверт поколения, которого не было ни у кого: о нём спросят всех, кого положено. */
const NOWHERE = `e1:${Buffer.from([1, 0, 0, 0, 77, ...new Uint8Array(12 + 96 + 16)]).toString('base64url')}`;

const isClock = (label: string) => label === 'env.now';

/** Одна и та же жизнь сеанса, в которой `at`-й вызов порта — а с `clock` часов — роковой. */
async function life(at: number, strike: Strike, clock = false) {
  const kept: { vault: Vault; generation: Generation }[] = [];
  const put = vi.spyOn(Vault.prototype, 'put');
  const putOwn = vi.spyOn(Vault.prototype, 'putOwn');
  const prepare = vi.spyOn(Inbox.prototype, 'prepare');

  const meeting = new Meeting({ seed: 3, frameMs: null });
  const others = [meeting.join(), meeting.join()];
  await meeting.run(1500);
  /** Сообщение, сказанное до прихода: ключ к нему придётся просить. */
  let old = '';
  void others[0]!.session.chat.seal(1, sequence(3)).then((it) => (old = it.ok ? it.envelope : ''));
  await meeting.run(100);
  const victim: Participant = meeting.join();
  const { session, env } = victim;
  const { vault, chat: inner } = session as unknown as Insides;
  const chatKeys = new Set<Uint8Array>();
  let unanswered = 0;
  /** Дела чата, на которые обязан быть ответ, чем бы ни кончился сеанс. */
  const chatting = () => {
    const { chat } = session;
    const wants = [{ author: others[0]!.member, envelope: old }];
    const own = chat.seal(1, sequence(3)).then((it) => it.ok && chat.settle(it.seq, 'stored'));
    for (const work of [own, chat.recall(wants), chat.open(others[0]!.member, old)]) {
      unanswered++;
      void work.then(() => unanswered--);
    }
  };
  const problems = new Set<string>();
  const timers = new Set<object>();
  const drawn: Uint8Array[] = [];
  const proofs = new Set<Uint8Array>();
  const lives: NonNullable<Insides['live']>[] = [];
  /** Секреты из пакетов этому сеансу, взяло их хранилище или ещё нет. */
  const opened = () =>
    prepare.mock.settledResults.flatMap((it, i) =>
      it.type === 'fulfilled' && it.value?.candidate && prepare.mock.contexts[i] === lives[0]?.inbox
        ? secretsOf(it.value.candidate)
        : [],
    );
  let calls = 0;
  let struck = '';
  let [stopping, stopped] = [false, false];
  const stop = () => {
    stopping = true;
    session.stop();
    [stopping, stopped] = [false, true];
  };

  for (const [port, names] of Object.entries(PORTS))
    for (const name of names) {
      const target = victim[port as keyof typeof PORTS] as unknown as Port;
      const real = target[name]!;
      target[name] = function (...args) {
        const label = `${port}.${name}`;
        const { live } = session as unknown as Insides;
        for (const { segments } of inner.content.books.values())
          for (const { links } of segments) for (const { cc } of links) chatKeys.add(cc);
        for (const { key } of inner.messages.known.values()) chatKeys.add(key);
        if (live && !lives.length) lives.push(live);
        const proof = live?.identity.linkProofKey;
        if (proof) proofs.add(proof);
        if (victim.ends.length || stopped) problems.add(`${label} after the end`);
        // Вызовы самого конца: своё к ним уже затёрто.
        const { own, peers } = vault.counts();
        if (stopping && (own || peers || ![...proofs, ...chatKeys, ...opened()].every(wiped)))
          problems.add(`${label} before wiping`);
        const fatal = isClock(label) === clock && ++calls === at;
        if (fatal) struck = label;
        if (fatal && strike === 'throws') throw new Error('port is broken');
        if (fatal && strike === 'after')
          void Promise.resolve()
            .then(() => {})
            .then(() => {})
            .then(stop);
        if (fatal && strike === 'later') void setImmediate().then(stop);
        let out = real.apply(this, args);
        if (name === 'random') drawn.push(out as Uint8Array);
        if (name === 'timer') {
          const [timer, cancel] = [{}, out as () => void];
          timers.add(timer);
          out = () => (timers.delete(timer), cancel());
        }
        if (fatal && strike === 'inside') stop();
        return out;
      };
    }

  let late: Participant | null = null;
  const story: [() => void, number][] = [
    [() => {}, 2500],
    [chatting, 700],
    [() => (late = meeting.join()), 1500],
    [
      () => {
        meeting.leave(others[0]!);
        // Последним, кого спросят, будет и он.
        void late!.session.chat.recall([{ author: victim.member, envelope: NOWHERE }]);
      },
      2500,
    ],
    [() => victim.media.crash(), 300],
    [() => victim.media.revive(), 1500],
    [() => victim.transport.drop(), 200],
    [() => victim.transport.connect(), 1500],
    [() => meeting.leave(late!), UNPIN_MS],
  ];
  for (const [event, ms] of story) {
    event();
    await meeting.run(ms);
    // Дальше у кончившегося сеанса может быть только лишнее: на него хватит срока любой его отметки.
    if (victim.ends.length) {
      await meeting.run(20_000);
      break;
    }
  }
  const total = calls;

  for (const [instance, generation] of [
    ...put.mock.calls.map(([, it], i) => [put.mock.contexts[i] as Vault, it] as const),
    ...putOwn.mock.calls.map(([it], i) => [putOwn.mock.contexts[i] as Vault, it] as const),
  ])
    kept.push({ vault: instance, generation });
  const candidates = opened();
  for (const spy of [put, putOwn, prepare]) spy.mockRestore();

  if (struck) {
    // Команда и чтение, брошенные портом, — ответа нет, и только: сеанс идёт дальше, пока его не остановят.
    // Так же и порт, бросивший в деле чата: встречи оно не касается.
    const forgiven = ['transport.post', 'transport.readCards'].includes(struck);
    const goesOn = strike === 'throws' && (forgiven || session.metrics().chat_error !== undefined);
    if (goesOn === /ended|failed/.test(session.view().phase)) problems.add(goesOn ? 'ended' : 'alive');
    if (goesOn) stop();
    const start = await answered(victim.start);
    if (start === pending) problems.add('start() is not answered');
    // Сеанс, не добравшийся до ключей, говорит о себе только ответом.
    if (victim.ends.length !== 1) problems.add(`ends: ${victim.ends.join()}`);
    const own = kept.filter((it) => it.vault === vault).flatMap(({ generation }) => secretsOf(generation));
    if (![...own, ...candidates].every(wiped)) problems.add('secrets are left');
    if (![...proofs].every(wiped)) problems.add('the proof key is left');
    if (![...chatKeys].every(wiped)) problems.add('chat keys are left');
    await setImmediate();
    if (unanswered) problems.add('chat is not answered');
    if (!drawn.filter(({ length }) => length === 32).every(wiped)) problems.add('random bytes are left');
    // И то, что успело отложить задание, пережившее конец.
    for (const { inbox, cards, outbox } of lives)
      if (inbox.held || cards.members().length || (outbox as unknown as { last: unknown }).last)
        problems.add('messages or cards are left');
    if (timers.size > 0) problems.add('timers are left');
    if (env.locks!.size) problems.add('the lock is left');
    if (victim.media.publishing) problems.add('still publishing');
    // Конец, которого хотели, — не сбой, на чём бы он ни застал сеанс.
    const failures = ['lane_error', 'action_error', 'prepare_error', 'end_error', 'chat_error'];
    if (strike !== 'throws' && failures.some((name) => session.metrics()[name]))
      problems.add('counted as a failure');
  }
  meeting.participants.forEach((it) => it.session.stop());
  return { total, struck, problems: [...problems] };
}

describe('конец в любом вызове порта', () => {
  it.each<Strike>(['inside', 'after', 'later', 'throws'])(
    '%s — порты молчат, своё затёрто, о конце сказано раз',
    { timeout: 300_000 },
    async (strike) => {
      unhandled.length = 0;
      const { total } = await life(-1, strike);
      expect(total).toBeGreaterThan(60);
      const [found, reached] = [new Map<string, string[]>(), new Set<string>()];
      for (let at = 1; at <= total; at++) {
        const { struck, problems } = await life(at, strike);
        if (struck) reached.add(struck);
        if (problems.length) found.set(`${at} ${struck}`, problems);
      }
      expect(Object.fromEntries(found)).toEqual({});
      expect(unhandled).toEqual([]);
      const every = Object.entries(PORTS).flatMap(([port, names]) => names.map((name) => `${port}.${name}`));
      expect([...reached].sort()).toEqual(every.filter((it) => !isClock(it)).sort());
    },
  );

  it('часы — тоже порт: конец внутри них', { timeout: 300_000 }, async () => {
    const { total } = await life(-1, 'inside', true);
    expect(total).toBeGreaterThan(150);
    for (let at = 1; at <= total; at += 2)
      expect([at, (await life(at, 'inside', true)).problems]).toEqual([at, []]);
  });
});

const MEMBER = '00000001-0000-4000-8000-000000000000';
function alone(over: Partial<SessionOptions> = {}) {
  const [env, transport, media] = [new FakeEnv(), new FakeTransport(), new FakeMedia()];
  const ends: string[] = [];
  transport.greeting = [
    { type: 'socket', connected: true },
    { type: 'snapshot', seq: 1, rows: [{ member: MEMBER, inside: true }], telegram: false },
  ];
  const session = new ShellSession({
    ...{ room: ROOM, member: MEMBER, name: 'Anna', avatar: null, link: { k: sequence(16, 1), gen: 0 } },
    ...{ rejoins: { count: 0, lastAt: null }, transport, media, env },
    onEnd: (why) => ends.push(why),
    onRejoin: () => ends.push('rejoin'),
    ...over,
  });
  env.clock.watch(session);
  return { env, transport, media, session, ends, settle: () => env.clock.settle() };
}
const secretOf = (session: ShellSession) => (session as unknown as { secret: { k: Uint8Array } }).secret.k;

describe('конец и чужой код вокруг него', () => {
  it('stop, пока ждут блокировку: копия секрета ссылки затёрта сразу, а блокировка, как дадут, отпущена', async () => {
    const { env, transport, media, session, ends, settle } = alone();
    let give!: (release: () => void) => void;
    vi.spyOn(env, 'lock').mockImplementation(() => new Promise((resolve) => (give = resolve)));
    const start = session.start();
    await setImmediate();
    const secret = secretOf(session);
    session.stop();
    expect(wiped(secret)).toBe(true);
    const release = vi.fn(() => {
      throw new Error('release');
    });
    give(release);
    await settle();
    expect(release).toHaveBeenCalledTimes(1);
    expect(await start).toEqual({ ok: false, reason: 'stopped' });
    expect([ends, transport.subscribed, media.subscribed]).toEqual([['stopped'], 0, 0]);
    expect(session.metrics()).toMatchObject({ end_error: 1 });
    expect(session.metrics()).not.toHaveProperty('lane_error');
  });

  it.each(['lost', 'rate', 'ok', 'rejected'] as const)(
    'ответ %s на карточку после конца ничего не взводит и ничего не меняет',
    async (answer) => {
      const { env, transport, session, ends, settle } = alone();
      void session.start();
      await settle();
      session.stop();
      const calls = vi.spyOn(env, 'timer');
      transport.posted[0]!.answer(answer);
      await settle();
      expect(calls).not.toHaveBeenCalled();
      expect(env.clock.pending).toEqual([]);
      expect(ends).toEqual(['stopped']);
    },
  );

  it('бросает всё чужое, что зовут в конце, — остальное всё равно сделано, и о конце сказано раз', async () => {
    const seen: string[] = [];
    const { env, transport, media, session, settle } = alone({
      onView: () => {
        throw new Error('view');
      },
      onEnd: (why) => {
        seen.push(why, `own ${session.metrics().secrets_own}`, `lock ${env.locks!.size}`);
        throw new Error('end');
      },
    });
    const thrower = (what: string, real: () => void) => () => {
      real();
      seen.push(what);
      throw new Error(what);
    };
    const [timer, lock] = [env.timer.bind(env), env.lock.bind(env)];
    env.timer = (at, fire) => thrower('cancel', timer(at, fire));
    env.lock = async (name) => thrower('release', (await lock(name)) as () => void);
    for (const port of [transport, media]) {
      const subscribe = (port.subscribe as (listener: unknown) => () => void).bind(port);
      port.subscribe = (listener: unknown) => thrower('unsubscribe', subscribe(listener));
    }
    transport.auto = () => 'ok';
    expect(await session.start()).toEqual({ ok: true });
    await env.advance(3000);
    expect(session.metrics().secrets_own).toBeGreaterThan(0);
    for (const name of ['setPublish', 'expireSendKeys', 'forget'] as const) media.breakDown(name);
    seen.length = 0;
    media.calls.length = 0;
    expect(() => session.stop()).not.toThrow();
    expect(media.calls.map(([name]) => name)).toEqual(['setPublish', 'expireSendKeys']);
    expect(seen.filter((it) => it === 'unsubscribe')).toHaveLength(2);
    expect(seen.filter((it) => it === 'cancel').length).toBeGreaterThan(0);
    expect(seen.slice(-4)).toEqual(['release', 'stopped', 'own 0', 'lock 0']);
    expect([transport.subscribed, media.subscribed, env.clock.pending]).toEqual([0, 0, []]);
    await settle();
    expect(seen.filter((it) => it === 'stopped')).toHaveLength(1);
  });

  it('stop из любого вызова наблюдателя: порты после него молчат, предел построенному поставлен', async () => {
    /** Жизнь одинокой строки до конца встречи; `at`-й вызов наблюдателя зовёт `stop()`. */
    const run = async (at: number) => {
      let [calls, after, stopped] = [0, 0, false];
      const observe = () => {
        // Наблюдатели самого конца зовутся, когда всё своё уже затёрто.
        if (all.session.view().phase !== 'running') expect(all.session.metrics().secrets_own).toBe(0);
        if (++calls !== at) return;
        all.session.stop();
        [after, stopped] = [all.media.calls.length, true];
      };
      const all = alone({ onView: observe, onFeed: observe });
      all.transport.auto = () => 'ok';
      await all.session.start();
      await all.env.advance(3000);
      const { built } = all.session.view().send ?? { built: 0 };
      all.transport.emit({ type: 'snapshot', seq: 9, rows: [], telegram: false });
      await all.settle();
      await all.env.advance(30_000);
      expect(all.ends).toHaveLength(1);
      if (stopped) expect(all.media.calls).toHaveLength(after);
      const limits = all.media.of('expireSendKeys').map(([upTo]) => upTo as number);
      if (built) expect(Math.max(0, ...limits)).toBe(built);
      expect(all.session.metrics()).toMatchObject({ secrets_own: 0, secrets_peers: 0 });
      expect(all.media.of('setPublish').at(-1)?.[0] ?? false).toBe(false);
      return calls;
    };
    const total = await run(-1);
    expect(total).toBeGreaterThan(5);
    for (let at = 1; at <= total; at++) await run(at);
  });

  it.each([
    ['отклонена', (): Promise<PostResult> => Promise.reject(new Error('network'))],
    [
      'брошена сразу',
      (): Promise<PostResult> => {
        throw new Error('network');
      },
    ],
  ])(
    'команда %s — то же, что lost: карточка повторяется, start отвечает, остальное молчит',
    async (_, refuse) => {
      unhandled.length = 0;
      const { env, transport, session, ends } = alone();
      let tries = 0;
      const kinds = new Set<string>();
      vi.spyOn(transport, 'post').mockImplementation(({ kind }) => {
        kinds.add(kind);
        return kind === 'card' && ++tries === 3 ? Promise.resolve('ok') : refuse();
      });
      const start = session.start();
      await env.advance(1499);
      expect(tries).toBe(1);
      await env.advance(4001);
      expect(await answered(start)).toEqual({ ok: true });
      await env.advance(40_000);
      expect([...kinds]).toContain('beat');
      expect(unhandled).toEqual([]);
      expect(ends).toEqual([]);
      expect(session.view().phase).toBe('running');
      session.stop();
    },
  );
});
