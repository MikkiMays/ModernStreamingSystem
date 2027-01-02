import { advanceGeneration, type Bytes, type Card, type ReceivedGeneration, type SignedKey } from '..';
import {
  createMachine,
  type Effect,
  type Input,
  type Machine,
  type Member,
  type Ms,
  NEED_BURST,
  type View,
} from '../state';
import { Budget } from './budget';
import { Cards } from './cards';
import { Chat } from './chat';
import { Entrance } from './entrance';
import { Gate } from './gate';
import { toHex } from './hex';
import { createIdentity, type Identity } from './identity';
import { Inbox, isAboutChat } from './inbox';
import { Lane, type Urgency } from './lane';
import { type MediaEffect, MediaLink } from './media';
import { NoKeys } from './no-keys';
import { Outbox } from './outbox';
import type { MediaEvent, PostResult, Session, SessionOptions, StartResult, TransportEvent } from './ports';
import { Vault, wipeGeneration } from './vault';

/** Повторы своей карточки, пока ядро не ответило: дальше — раз в последнее из чисел. */
const CARD_RETRY_MS: readonly Ms[] = [1500, 4000, 10_000];
/** Просьба снимка без ответа считается пропавшей. */
const SNAPSHOT_WAIT_MS: Ms = 2000;
/** Отметка — раз в 15 с ± 2 с (`csk1-wire.md` §10.5). */
const BEAT_MS: Ms = 13_000;
const BEAT_SPREAD_MS: Ms = 4000;

/** Вид до старта — тот же, что у нового модуля. */
const IDLE: View = {
  phase: 'idle',
  publish: false,
  send: null,
  hold: false,
  readers: null,
  rcp: [],
  ask: [],
  tiles: [],
  overall: 'waiting',
  warnings: [],
  warningsMore: 0,
  overflow: false,
};

/** Факт для модуля и то, о чём говорят действия того же `feed`: проверенная карточка, проверенное тело, секрет. */
interface Task {
  input: Input;
  card?: Card;
  key?: SignedKey;
  candidate?: ReceivedGeneration;
}
type Prepare = (at: Ms) => Promise<Task | null> | Task | null;

/** Всё, что есть у строки, пока сеанс жив. Кончился — ссылок на личные и парные ключи не остаётся. */
interface Live {
  identity: Identity;
  machine: Machine;
  cards: Cards;
  inbox: Inbox;
  outbox: Outbox;
  link: MediaLink;
}

type Why = 'ended' | 'failed' | 'stopped' | 'rejoin';

/** Последний вход модуля и действия, которыми он себя остановил. */
interface Closing {
  input: Input;
  effects: readonly Effect[];
}

const isOver = ({ phase }: View) => phase === 'ended' || phase === 'failed';

/** Карточки, придержанные сообщения, последняя команда. */
function putAway({ cards, inbox, outbox }: Live): void {
  cards.clear();
  inbox.forgetAll();
  outbox.forget();
}

/** События ядра шли не подряд или сокет новый: список строк спрашивают заново. */
const missed = (input: Input) => input.type === 'gap' || (input.type === 'socket' && input.connected);

/** Пределы и запреты: ранний всегда безопасен (`types.ts`, обещание 11). */
const isLimit = (effect: Effect): effect is MediaEffect =>
  effect.type === 'send.expire' ||
  effect.type === 'receive.remove' ||
  (effect.type === 'publish' && !effect.allowed);

/**
 * Сеанс шифрования одной строки: чистый модуль состояния между ядром, слоем медиа и криптографией (`csk1-wire.md`).
 *
 * **Сам ничего не решает.** Событие проходит очередь целиком: факты проверены → `feed` → действия исполнены по порядку
 * → ненужное затёрто → взведён таймер — и только потом начинается следующее.
 *
 * **Отказ закрыт.** Не вышло подготовить факт или исполнить действие — вход `fault`: публикация снята, шифровать
 * нечем, секреты затёрты. Чужие байты, отказ ядра и обрыв до этого не доводят: они — обычные входы или тишина.
 *
 * **О конце сказано один раз**, когда затёрто всё: `onRejoin` — модуль велел вернуться новой строкой, иначе `onEnd`.
 * Сеанс, которому не досталось блокировки или ключей, кончиться не успел: о нём говорит только ответ `start()`.
 */
export class ShellSession implements Session {
  private readonly lane: Lane;
  readonly chat: Chat;
  private readonly vault: Vault;
  private readonly counters = new Map<string, number>();
  private readonly entrance = new Entrance((metric) => this.count(metric));
  private readonly noKeys = new NoKeys();
  /** Порты — только через него: он закрывается вместе с сеансом. */
  private readonly gate: Gate;
  private readonly started: Promise<StartResult>;
  private answer!: (result: StartResult) => void;
  private asked = false;
  /** Своя копия секрета ссылки: вызывающему его секрет ещё нужен — для возврата новой строкой. */
  private secret: { k: Bytes; gen: number } | null;
  private live: Live | null = null;
  private machine: Machine | null = null;
  /** Задание, которое сейчас исполняется: секрет из пакета до `secret.keep` держит только оно. */
  private task: Task | null = null;
  private over = false;
  private release: (() => void) | null = null;
  private readonly unsubscribe: (() => void)[] = [];

  private connected = false;
  private card: 'waiting' | 'sent' | 'accepted' = 'waiting';
  private cardTries = 0;
  private cancelCard: (() => void) | null = null;

  private timer: { at: Ms; cancel: () => void } | null = null;
  private ticking = false;
  /** Прошедший срок, который остался после `tick`, и сколько `tick` подряд он не сдвинулся. */
  private stuck: { at: Ms; ticks: number } | null = null;
  private cancelBeat: (() => void) | null = null;
  private snapshotAskedAt: Ms | null = null;

  constructor(private readonly options: SessionOptions) {
    const { link } = options;
    this.secret = link && { k: new Uint8Array(link.k), gen: link.gen };
    this.started = new Promise((resolve) => (this.answer = resolve));
    this.gate = new Gate(options, (answer) => this.entrance.result(answer));
    this.lane = new Lane(this.gate.env, () => this.broken());
    this.chat = new Chat(this.chatHost());
    this.vault = new Vault((from, generation) => this.chat.keep(from ?? options.member, generation));
  }

  start(): Promise<StartResult> {
    if (!this.asked) this.lane.push('urgent', () => this.open());
    this.asked = true;
    return this.started;
  }

  approve(member: Member): void {
    if (!this.entrance.row(member)) return;
    this.enqueue('urgent', (at) => ({ input: { type: 'approve', at, member } }));
  }

  view(): View {
    const view = this.machine?.view() ?? IDLE;
    if (!this.over || isOver(view)) return view;
    // Входа «остановлено человеком» у модуля нет, и сам он о `stop()` не знает: вид — как у кончившего самого себя.
    return { ...IDLE, phase: 'ended', send: view.send, overall: 'ok', overflow: view.overflow };
  }

  peer(member: Member): { name: string; avatar: Uint8Array; linked: boolean } | null {
    const cards = this.live?.cards;
    const card = cards?.get(member);
    if (!cards || !card) return null;
    return { name: card.name, avatar: card.avatar.slice(), linked: cards.isLinked(member) };
  }

  metrics(): Readonly<Record<string, number>> {
    const { own, peers } = this.vault.counts();
    const counted = Object.fromEntries(this.counters);
    return { ...counted, chat_wait_max_ms: this.chat.longestWait, secrets_own: own, secrets_peers: peers };
  }

  stop(): void {
    this.finish('stopped');
  }

  /** Очередь работает; с `idle` — для тестов и страницы самопроверки. */
  get busy(): boolean {
    return this.lane.busy || this.chat.busy;
  }

  async idle(): Promise<void> {
    await Promise.all([this.lane.idle(), this.chat.idle()]);
  }

  // --- старт (§7.1) ---------------------------------------------------------------------------------------------

  /** Первое задание очереди: блокировка, ключи, модуль, подписки. До блокировки не создаётся ничего. */
  private async open(): Promise<void> {
    const { room, member, name, avatar, rejoins } = this.options;
    const { env, transport, media } = this.gate;
    const lock = await env.lock(`cord-e2ee-pub:${room}:${member}`);
    if (typeof lock !== 'function') return this.decline(lock === null ? 'locked' : 'unsupported');
    if (this.over) return this.attempt(lock);
    this.release = lock;

    const link = this.secret;
    let identity: Identity;
    try {
      identity = await createIdentity({ room, member, name, avatar, link });
    } catch {
      return this.decline('unsupported');
    }
    this.secret = null;
    if (this.over) return void identity.linkProofKey?.fill(0);

    const { hid, helloId } = identity.card;
    const config = { me: member, hid: toHex(hid), helloId: toHex(helloId), hasLink: link !== null, rejoins };
    const machine = createMachine(config);
    const count = (metric: string) => this.count(metric);
    const cards = new Cards(identity, machine, count);
    const budget = new Budget();
    this.machine = machine;
    this.live = {
      identity,
      machine,
      cards,
      inbox: new Inbox(identity, machine, cards, this.vault, budget, count, (from, seq) =>
        this.chat.claim(from, seq),
      ),
      outbox: new Outbox(identity, cards, this.vault, transport, env, (id, result) =>
        this.enqueue('urgent', (at) => ({ input: { type: 'posted', at, id, result } })),
      ),
      link: new MediaLink(media, this.vault, count),
    };
    this.chat.attach(identity, cards, this.vault, budget);
    // По одной: не далась вторая — от первой сеанс отпишется.
    this.unsubscribe.push(media.subscribe((event) => this.onMedia(event)));
    this.unsubscribe.push(transport.subscribe((event) => this.onTransport(event)));
  }

  /** Начинать нечего: ни ключей, ни подписок нет. */
  private decline(reason: 'unsupported' | 'locked'): void {
    if (this.over) return;
    this.over = true;
    this.wipe();
    this.letGo();
    this.answer({ ok: false, reason });
  }

  /**
   * Своя карточка — не раньше, чем вошёл сокет: по ней отправители выдают строке ключи, а ядро сообщений не хранит, и
   * отправленные раньше пришлось бы просить заново.
   */
  private postCard(): void {
    if (this.over || !this.live || !this.connected || this.card !== 'waiting') return;
    this.cancelCard?.();
    this.cancelCard = null;
    this.card = 'sent';
    const { outbox } = this.live;
    void outbox
      .postCard()
      .then((result) => this.cardAnswered(result))
      .catch(() => this.broken());
  }

  private cardAnswered(result: PostResult): void {
    if (this.over) return;
    if (result === 'rejected') {
      // У строки уже есть карточка прежней загрузки страницы, а ключей от неё больше нет: вернуться — новой строкой.
      this.answer({ ok: false, reason: 'card-rejected' });
      return this.finish('stopped');
    }
    if (result === 'ok') {
      this.card = 'accepted';
      this.enqueue('urgent', (at) => ({ input: { type: 'armed', at } }));
      return this.answer({ ok: true });
    }
    this.card = 'waiting';
    const delay = CARD_RETRY_MS[Math.min(this.cardTries++, CARD_RETRY_MS.length - 1)]!;
    this.cancelCard = this.lane.alarm(this.gate.env.now() + delay, () =>
      this.lane.push('urgent', () => this.postCard()),
    );
  }

  // --- события портов → задания -----------------------------------------------------------------------------------

  private onTransport(named: TransportEvent): void {
    const event = this.entrance.transport(named);
    switch (event?.type) {
      case 'socket': {
        const { connected } = event;
        this.connected = connected;
        // Просьба ушла в прежний сокет: ответа на неё не будет.
        this.snapshotAskedAt = null;
        this.enqueue('urgent', (at) => ({ input: { type: 'socket', at, connected } }));
        if (connected) this.chat.reconnected();
        return this.lane.push('urgent', () => this.postCard());
      }
      case 'gap':
        // Ответ на просьбу не старше её самой, а нужен не старше пропуска: прежняя не в счёт.
        this.snapshotAskedAt = null;
        return this.enqueue('urgent', (at) => ({ input: { type: 'gap', at } }));
      case 'snapshot': {
        const { seq, rows, telegram } = event;
        this.snapshotAskedAt = null;
        return this.enqueue('urgent', (at) => ({ input: { type: 'snapshot', at, seq, rows, telegram } }));
      }
      case 'card':
        return this.enqueueCard(event.member, event.card);
      case 'packet': {
        // Порог — сейчас: отказанное в очередь не встаёт.
        const now = this.gate.env.now();
        const arrived = this.live?.inbox.admit(event, now);
        if (!arrived) return;
        if (isAboutChat(arrived)) return this.chat.arrived(arrived);
        return this.enqueue('ordinary', (at, { inbox }) => inbox.prepare(arrived, at));
      }
    }
  }

  private onMedia(named: MediaEvent): void {
    const event = this.entrance.media(named);
    if (!event) return;
    const taken =
      event.type === 'no-key' ? this.noKeys.admit(event.member, event.kid, this.gate.env.now()) : null;
    if (event.type === 'no-key' && !taken) return this.count('no_key_flood');
    this.enqueue('urgent', (at, { link }) => {
      if (taken) taken.waiting = false;
      const worker = link.event(event);
      return worker && { input: { type: 'worker', at, event: worker } };
    });
  }

  private enqueueCard(member: Member, bytes: Uint8Array): void {
    this.enqueue('ordinary', async (at, { cards }) => {
      const admitted = await cards.admit(member, bytes);
      // О прежних авторах модуль не знает: строку под другой карточкой помнит чат.
      if (!admitted || !this.chat.recognises(member, admitted.card)) return null;
      return { input: { type: 'card', at, card: admitted.fact }, card: admitted.card };
    });
  }

  /** Род — первым: срочно ли событие, решено здесь, где оно названо, а не умолчанием. */
  private enqueue(urgency: Urgency, prepare: (at: Ms, live: Live) => ReturnType<Prepare>): void {
    if (this.over) return;
    this.lane.push(urgency, (at) => this.handle(at, prepare));
  }

  // --- одно событие целиком --------------------------------------------------------------------------------------

  private async handle(at: Ms, prepare: (at: Ms, live: Live) => ReturnType<Prepare>): Promise<void> {
    const { live } = this;
    if (!live) return;
    let task: Task | null;
    try {
      task = await prepare(at, live);
    } catch {
      // Чужое, что бы в нём ни было, возвращается значением: исключение здесь — сбой своего, как и в действии.
      if (this.over) return;
      this.count('prepare_error');
      return this.fail(live, at);
    }
    if (!task) return;
    this.task = task;
    try {
      if (!this.over) await this.run(live, task);
    } finally {
      this.dropTask(task);
      // Задание, пережившее конец, могло успеть отложить что-то ещё.
      if (this.over) putAway(live);
    }
  }

  /** Чего не взял `secret.keep`, то не нужно никому; взятое — уже не в задании. */
  private dropTask(task: Task): void {
    if (task.candidate) wipeGeneration(task.candidate);
    delete task.candidate;
    this.task = null;
  }

  private async run(live: Live, task: Task): Promise<void> {
    const effects = this.feed(live, task.input);
    const released: number[] = [];
    // Модуль остановился сам — или `stop()` пришёл из наблюдателя этого самого входа.
    if (!effects || this.over) return;
    try {
      for (const effect of effects) if (isLimit(effect)) this.applyMedia(live, effect);
      for (const effect of effects) {
        if (this.over) return;
        if (effect.type === 'held.release') released.push(...effect.ids);
        else if (!isLimit(effect)) await this.act(live, effect, task);
      }
      if (missed(task.input) && !this.over) this.readSnapshot();
    } catch {
      // Сеанс кончился, пока действие шло: не вышло оно поэтому, а не из-за сбоя.
      if (this.over) return;
      this.count('action_error');
      return this.fail(live, task.input.at);
    }
    if (this.over) return;
    // Выпущенные — вперёд всех обычных, что пришли позже них, в порядке номеров.
    for (const id of released.reverse())
      this.lane.release((at) => this.handle(at, (stamp, { inbox }) => inbox.released(id, stamp)));
    this.arm(live, task.input);
    this.chat.settled(task.input);
  }

  /** Подать вход. `null` — на нём модуль себя остановил: действия остановки исполнены, сеанс кончен. */
  private feed({ machine }: Live, input: Input): Effect[] | null {
    const effects = machine.feed(input);
    const view = machine.view();
    if (!isOver(view)) {
      this.notify(() => this.options.onFeed?.(input, effects, view));
      return effects;
    }
    const rejoin = effects.some(({ type }) => type === 'rejoin');
    this.finish(rejoin ? 'rejoin' : view.phase === 'failed' ? 'failed' : 'ended', { input, effects });
    return null;
  }

  /** Сбой своего: модуль останавливается закрыто тут же, вне очереди. */
  private fail(live: Live, at: Ms): void {
    this.feed(live, { type: 'fault', at });
    // Модуль, который и сбоем не остановить, — нарушенный договор.
    if (!this.over) this.finish('failed');
  }

  /** Случилось то, чего договоры не обещали: например, бросил сам модуль. После конца сеанса — не случилось ничего. */
  private broken(): void {
    if (this.over) return;
    this.count('lane_error');
    this.finish('failed');
  }

  // --- действия модуля -------------------------------------------------------------------------------------------

  private async act(live: Live, effect: Effect, task: Task | null): Promise<void> {
    const { cards, inbox, outbox, link } = live;
    switch (effect.type) {
      case 'post.key':
        await outbox.key(effect);
        return this.chat.signed(this.options.member, effect.g, effect.list);
      case 'post.again':
        return outbox.again(effect.id);
      case 'post.reissue':
        return outbox.reissue(effect.g, effect.to);
      case 'post.need':
        return outbox.need(effect);
      case 'read.cards':
        return this.readCards(effect.request, effect.members);
      case 'read.snapshot':
        return this.readSnapshot();
      case 'card.pin': {
        const card = task?.card;
        const named = task?.input.type === 'card' && task.input.card.member === effect.member;
        if (!card || !named || toHex(card.helloId) !== effect.helloId)
          throw new Error('csk1 shell: this card was not verified by the current job');
        return cards.pin(effect.member, card);
      }
      case 'card.unpin': {
        const card = cards.get(effect.member);
        if (!card || toHex(card.helloId) !== effect.helloId)
          throw new Error('csk1 shell: this card is not pinned');
        this.chat.leaving(effect.member);
        cards.unpin(effect.member);
        return link.forget(effect.member);
      }
      case 'held.drop':
        return inbox.forgetHeld(effect.ids);
      case 'secret.keep':
        return this.keep(effect, task);
      case 'secret.derive':
        return this.derive(live, effect, task);
      case 'secret.drop':
        return this.vault.drop(effect.from, effect.g);
      case 'publish':
      case 'send.use':
      case 'send.expire':
      case 'receive.set':
      case 'receive.remove':
        return this.applyMedia(live, effect);
      case 'metric':
        return this.count(effect.name);
      case 'view':
        return this.notify(() => this.options.onView?.(live.machine.view()));
      // `held.release` исполняет `run` после списка, `rejoin` — конец сеанса.
      case 'held.release':
      case 'rejoin':
        return;
    }
  }

  private applyMedia({ link }: Live, effect: MediaEffect): void {
    if (effect.type === 'send.expire') this.chat.expires(effect.upTo);
    link.apply(effect);
    if (effect.type === 'publish') this.setBeat(effect.allowed);
  }

  private keep({ from, g, run }: Extract<Effect, { type: 'secret.keep' }>, task: Task | null): void {
    const candidate = task?.candidate;
    const named = task?.input.type === 'key' && task.input.from === from;
    const { key } = task ?? {};
    if (!candidate || !key || !named || candidate.g !== g || candidate.run !== run)
      throw new Error('csk1 shell: this secret is not in the current job');
    this.vault.put(from, candidate);
    delete task.candidate;
    this.signed(from, key);
  }

  /** Вывод вперёд — только под проверенным телом этого же задания (§8.2, 5б). */
  private async derive(
    { identity }: Live,
    { from, base, g, run }: Extract<Effect, { type: 'secret.derive' }>,
    task: Task | null,
  ): Promise<void> {
    const key = task?.key;
    const named = task?.input.type === 'key' && task.input.from === from;
    if (!key || !named || key.g !== g || key.run !== run)
      throw new Error('csk1 shell: this body is not in the current job');
    const known = this.vault.get(from, base);
    if (!known) throw new Error('csk1 shell: no secret to derive from');
    const derived = await advanceGeneration(key, identity.card, known);
    if (!derived) throw new Error('csk1 shell: the secret does not lead to this generation');
    this.vault.put(from, derived);
    this.signed(from, key);
  }

  /** Чату — кого автор назвал получателями поколения, которое только что принято. */
  private signed(from: Member, { g, list }: SignedKey): void {
    this.chat.signed(from, g, list.map(toHex));
  }

  /** Ответа не ждут: придёт — карточки встанут в конец обычных, за ними один вход `cards`. */
  private readCards(request: number, members: readonly Member[]): void {
    const answered = (answer: unknown) => {
      const cards = this.entrance.cards(answer, members);
      for (const { member, card } of cards ?? []) this.enqueueCard(member, card);
      // Обычное, как и сами карточки: своего ответа этот вход не обгоняет.
      this.enqueue('ordinary', (at) => ({ input: { type: 'cards', at, request, ok: cards !== null } }));
    };
    void this.gate.transport.readCards(members).then(answered, () => answered(null));
  }

  /**
   * Снимок просит модуль — с каждым телом, где есть незнакомая запись, — и сам сеанс, когда события ядра шли не подряд.
   * Пока ответ в пути, просьба одна; пропуск и новый сокет начинают счёт заново.
   */
  private readSnapshot(): void {
    const now = this.gate.env.now();
    if (this.snapshotAskedAt !== null && now < this.snapshotAskedAt + SNAPSHOT_WAIT_MS) return;
    this.snapshotAskedAt = now;
    this.gate.transport.readSnapshot();
  }

  // --- время -----------------------------------------------------------------------------------------------------

  /** Один срок — ближайший у модуля. Пока `tick` ждёт в очереди, второго не нужно. */
  private arm({ machine }: Live, { type, at: fed }: Input): void {
    const deadline = machine.deadline();
    if (deadline === null || deadline > fed) this.stuck = null;
    else if (type === 'tick') this.leftBehind(deadline);
    if (this.ticking) return;
    if (this.timer?.at === deadline) return;
    this.timer?.cancel();
    this.timer = null;
    if (deadline === null) return;
    const fire = () => {
      this.timer = null;
      this.ticking = true;
      this.enqueue('urgent', (at) => {
        this.ticking = false;
        return { input: { type: 'tick', at } };
      });
    };
    this.timer = { at: deadline, cancel: this.lane.alarm(deadline, fire) };
  }

  /**
   * `tick` оставил срок в прошлом. Модуль вправе: одно сообщение `need` называет не всех, остальных спросит следующее, и
   * `tick` подаётся снова тут же. Сообщений подряд он шлёт не больше `NEED_BURST`; срок, простоявший на месте дольше, —
   * нарушенный договор, и `tick` ставился бы без конца.
   */
  private leftBehind(at: Ms): void {
    this.stuck = { at, ticks: this.stuck?.at === at ? this.stuck.ticks + 1 : 1 };
    if (this.stuck.ticks > NEED_BURST) throw new Error('csk1 shell: the deadline does not move');
  }

  /** Отметка «я на поколении g», пока разрешена публикация (§10.5). */
  private setBeat(allowed: boolean): void {
    if (!allowed) {
      this.cancelBeat?.();
      this.cancelBeat = null;
    } else if (!this.cancelBeat) this.nextBeat();
  }

  private nextBeat(): void {
    const { env } = this.gate;
    const [high = 0, low = 0] = env.random(2);
    const delay = BEAT_MS + (BEAT_SPREAD_MS * (256 * high + low)) / 0xffff;
    this.cancelBeat = this.lane.alarm(env.now() + delay, () => {
      this.nextBeat();
      this.lane.push('ordinary', (at) => this.beat(at));
    });
  }

  private async beat(at: Ms): Promise<void> {
    const { live } = this;
    const active = live?.machine.view().send?.active ?? 0;
    if (!live || !this.cancelBeat || active === 0) return;
    try {
      await live.outbox.beat(active, this.chat.stored);
    } catch {
      if (this.over) return;
      this.count('action_error');
      this.fail(live, at);
    }
  }

  // --- чат -------------------------------------------------------------------------------------------------------

  /** Что сеанс даёт чату: очередь, порты через `Gate` и вид. */
  private chatHost(): ConstructorParameters<typeof Chat>[0] {
    const { env, transport } = this.gate;
    return {
      turn: (job) => this.chatTurn(job),
      post: (command) =>
        new Promise((resolve) => this.lane.push('urgent', () => void transport.post(command).then(resolve))),
      readCards: (members) =>
        transport.readCards(members).then(
          (answer) => this.entrance.cards(answer, members),
          () => null,
        ),
      view: () => this.view(),
      beat: () => this.lane.push('ordinary', (at) => this.beat(at)),
      now: env.now,
      random: env.random,
      alarm: (at, fire) => this.lane.alarm(at, fire),
      notify: (call) => this.notify(call),
      count: (metric) => this.count(metric),
    };
  }

  /** Задание чата — сразу после `tick`: `hold` и получатели верны на этот миг. Его сбой встречи не касается. */
  private chatTurn(job: () => Promise<void> | void): void {
    this.lane.push('ordinary', async (at) => {
      await this.handle(at, () => ({ input: { type: 'tick', at } }));
      if (this.over) return;
      try {
        await job();
      } catch {
        if (!this.over) this.count('chat_error');
      }
    });
  }

  // --- конец -----------------------------------------------------------------------------------------------------

  /**
   * Конец сеанса, один для всех причин: сначала — своё, и от чужого кода оно не зависит; потом — чужое, каждый вызов сам
   * по себе: бросивший не мешает остальным; наблюдатели — последними. После него порты не зовутся ни разу: задания,
   * начатые до него, доходят до конца вхолостую.
   *
   * `closing` есть, если модуль остановил себя сам. Из его действий нужны пределы: отправлять, закреплять и хранить уже
   * некому.
   */
  private finish(why: Why, closing?: Closing): void {
    if (this.over) return;
    this.over = true;
    const { live, machine } = this;
    const members = live?.cards.members() ?? [];
    this.wipe();

    const effects = closing?.effects ?? [];
    for (const effect of effects) if (effect.type === 'metric') this.count(effect.name);
    if (live && machine) {
      const { media } = this.gate;
      for (const effect of effects) if (isLimit(effect)) this.attempt(() => live.link.apply(effect));
      this.attempt(() => media.setPublish(false));
      // Модуль кончил не сам — его пределов нет: предел построенному ставит оболочка.
      const built = machine.view().send?.built ?? 0;
      if (!closing && built > 0) this.attempt(() => media.expireSendKeys(built, this.gate.env.now()));
      for (const member of members) this.attempt(() => live.link.forget(member));
    }
    this.letGo();

    this.answer({ ok: false, reason: 'stopped' });
    const { onFeed, onView, onRejoin, onEnd } = this.options;
    if (closing && machine) {
      const { input } = closing;
      this.notify(() => onFeed?.(input, effects, machine.view()));
      if (effects.some(({ type }) => type === 'view')) this.notify(() => onView?.(machine.view()));
    }
    this.notify(() => (why === 'rejoin' ? onRejoin?.() : onEnd?.(why)));
  }

  /** Своё: секреты, ключи, карточки, придержанное, ключи чата. Чужого кода здесь нет. */
  private wipe(): void {
    this.vault.wipe();
    this.chat.close();
    if (this.task) this.dropTask(this.task);
    this.secret?.k.fill(0);
    this.secret = null;
    const { live } = this;
    this.live = null;
    if (!live) return;
    live.identity.linkProofKey?.fill(0);
    putAway(live);
  }

  /** Взятое у портов: таймеры, подписки, блокировка. */
  private letGo(): void {
    this.gate.close();
    this.lane.close();
    for (const unsubscribe of this.unsubscribe.splice(0)) this.attempt(unsubscribe);
    const { release } = this;
    this.release = null;
    if (release) this.attempt(release);
    [this.cancelCard, this.timer, this.cancelBeat] = [null, null, null];
  }

  /** Чужой вызов конца: не вышел — остальные всё равно исполняются. */
  private attempt(action: () => void): void {
    try {
      action();
    } catch {
      this.count('end_error');
    }
  }

  private count(metric: string): void {
    this.counters.set(metric, (this.counters.get(metric) ?? 0) + 1);
  }

  /** Наблюдатель — чужой код: его исключение сеанса не касается. */
  private notify(call: () => void): void {
    try {
      call();
    } catch {
      this.count('observer_error');
    }
  }
}

export function createSession(options: SessionOptions): Session {
  return new ShellSession(options);
}
