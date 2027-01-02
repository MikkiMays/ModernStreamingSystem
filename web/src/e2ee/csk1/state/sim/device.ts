import { ContractChecker } from '../contract';
import { createMachine } from '../machine';
import type { Fact } from '../testing';
import type { Config, Effect, Hid, Input, Machine, Member, Ms, SnapshotRow, View } from '../types';
import type { Checks } from './checks';
import type { Ask, Card, Core, KeyMessage, Label } from './core';
import type { World } from './world';

/** Отметка `beat` — раз в столько (§10.5). */
const BEAT_MS: Ms = 15_000;
/** Воркер повторяет «ключа нет» о том же номере не чаще — о любом отправителе: кто из них получатель, он не знает. */
const NO_KEY_MS: Ms = 250;

/** Встречу без сокета страница читает запросом раз в столько (`core/meeting.ts`). */
const POLL_MS: Ms = 2000;

/**
 * Что оборвалось. Медиа при этом живёт: у него свой путь.
 *
 * - `offline` — и сокет, и запросы;
 * - `no-socket` — сокета нет, и страница это знает, а запросы доходят;
 * - `silent` — сокет мёртв молча: страница считает его живым, пока не заметит, а запросы доходят.
 */
export type Outage = 'offline' | 'no-socket' | 'silent';

/** Чем устройство отличается от соседних. */
export interface Traits {
  linked: boolean;
  /** Кадров не шлёт, но во встрече. */
  muted?: boolean;
  /** С какой вероятностью человек нажмёт «Впустить», когда его спросят. */
  clicks?: number;
  /** До какого мига странице то и дело не дают времени. */
  sleepyUntil?: Ms;
}

interface Command {
  id: number;
  message: KeyMessage;
  boxes: Map<Member, Label>;
}
interface ReceiveKey {
  label: Label;
  silentAt: Ms | null;
  dropAt: Ms | null;
  opened: boolean;
}

/**
 * Устройство: модуль состояния, а вокруг него — заглушки оболочки и воркера, исполняющие действия буквально по договору.
 *
 * Криптографии нет: секрет — метка «чей, отрезок, поколение», подпись верна, если подписавший — закреплённая карточка,
 * пакет открылся, если он адресован этой строке.
 */
export class Device {
  /** Номер подключения сокета; `null` — оборван. */
  session: number | null = 1;
  /** Не доходят и запросы. */
  offline = false;
  /** Сокет мёртв, а страница этого ещё не заметила. */
  silent = false;
  readonly latency: Ms;
  readonly linked: boolean;
  /** Кадров не шлёт, но во встрече. */
  muted: boolean;
  framesSent = 0;
  framesHeard = 0;
  framesLost = 0;
  /** Когда ушли просьбы `need`; сколько раз перечитан снимок. */
  readonly needs: Ms[] = [];
  snapshotReads = 0;
  /** Сколько раз устройство отказало просящему по пределу повторных выдач. */
  capped = 0;
  /** От кого и когда открыт последний кадр; самая долгая тишина с тех пор, как её меряют. */
  private readonly heardAt = new Map<Member, Ms>();
  private readonly pauses = new Map<Member, Ms>();
  private sessions = 1;
  private left = false;
  /** Ядро приняло карточку: до этого оболочка отправляет её после каждого обрыва. */
  private armed = false;
  /** До этого мига странице не дают времени: входы копятся, а воркер работает. */
  private asleepUntil: Ms = -Infinity;
  private readonly inbox: (() => void)[] = [];
  private readonly machine: Machine;
  private readonly checker: ContractChecker;
  private tickAt: Ms | null = null;

  /**
   * Свои секреты: поколение → метка. Стирает их сама оболочка: ниже поколения, на которое перешёл шифратор, —
   * последний построенный при этом цел всегда; а кончилась машина — все.
   */
  private readonly own = new Map<number, Label>();
  private command: Command | null = null;
  private readonly waiting = new Map<number, { message: KeyMessage; box: Label | null }>();
  private held = 0;
  private readonly secrets = new Map<string, Label>();

  /** О ком человека уже спросили. */
  private readonly prompted = new Set<Member>();

  /** Воркер: разрешена ли публикация, чем шифрует, с каких пор нельзя (все пределы, не последний), и ключи приёма. */
  private publishing = false;
  private active: Label | null = null;
  private readonly expired: { upTo: number; at: Ms }[] = [];
  private readonly keys = new Map<Member, Map<number, ReceiveKey>>();
  private readonly complained = new Map<string, Ms>();

  constructor(
    readonly row: Member,
    readonly hid: Hid,
    private readonly traits: Traits & { latency: Ms },
    private readonly world: World,
    private readonly core: Core,
    private readonly checks: Checks,
    frameMs: Ms,
  ) {
    this.latency = traits.latency;
    this.linked = traits.linked;
    this.muted = traits.muted ?? false;
    const config: Config = {
      me: row,
      hid,
      helloId: `hello-${row}`,
      hasLink: this.linked,
      rejoins: { count: 0, lastAt: null },
    };
    this.machine = createMachine(config);
    this.checker = new ContractChecker(config);
    this.feed({ type: 'socket', connected: true });
    this.feed({ type: 'worker', event: { kind: 'started' } });
    this.every(frameMs, () => this.sendFrame());
    this.every(BEAT_MS, () => this.beat());
    if (traits.sleepyUntil !== undefined) this.doze(traits.sleepyUntil);
  }

  /** Вошло во встречу: карточка — ядру. */
  start(): void {
    const { row, hid, linked } = this;
    const card = { member: row, helloId: `hello-${row}`, hid, proof: linked, name: `name-${row}` };
    this.core.postCard(this, card);
  }

  view(): View {
    return this.machine.view();
  }

  approve(member: Member): void {
    this.page(() => this.feed({ type: 'approve', member }));
  }

  /** Ноутбук закрыт, вкладка усыплена, долгая задача: странице не дают времени, а воркер работает. */
  sleep(duration: Ms): void {
    this.asleepUntil = Math.max(this.asleepUntil, this.world.now + duration);
    this.world.at(this.asleepUntil, () => {
      if (this.world.now < this.asleepUntil) return;
      for (const act of this.inbox.splice(0)) this.page(act);
    });
  }

  /** То спит, то нет — до мига `until`. */
  private doze(until: Ms): void {
    this.world.after(1000 + this.world.below(14_000), () => {
      const duration = 300 + this.world.below(6000);
      if (this.left || this.world.now + duration > until) return;
      this.sleep(duration);
      this.doze(until);
    });
  }

  leave(): void {
    this.core.remove(this.row);
    this.left = true;
    this.session = null;
  }

  disconnect(outage: Outage = 'offline'): void {
    if (this.left || this.session === null || this.silent) return;
    this.offline = outage === 'offline';
    this.silent = outage === 'silent';
    if (this.silent) return;
    this.session = null;
    this.page(() => this.feed({ type: 'socket', connected: false }));
    if (!this.offline) this.world.after(this.world.below(POLL_MS), () => this.poll());
  }

  /** Страница заметила, что сокет мёртв. */
  notice(): void {
    if (!this.silent) return;
    this.silent = false;
    this.disconnect('no-socket');
  }

  connect(): void {
    // Вернуться можно только новым сокетом: прежний мёртв, заметила это страница или нет.
    this.notice();
    if (this.left || this.session !== null) return;
    this.offline = false;
    this.session = ++this.sessions;
    this.page(() => this.feed({ type: 'socket', connected: true }));
    this.core.welcome(this);
    if (!this.armed) this.start();
  }

  /** Без сокета страница читает снимок сама. */
  private poll(): void {
    if (this.left || this.session !== null || this.offline) return;
    this.core.readSnapshot(this);
    this.world.after(POLL_MS, () => this.poll());
  }

  /** Ключ отправки пропал вместе с воркером; ключи приёма оболочка ставит новому сама (§12). */
  restartWorker(): void {
    this.active = null;
    this.page(() => this.feed({ type: 'worker', event: { kind: 'started' } }));
  }

  /** Метка, под которой устройство шифрует сейчас. */
  activeLabel(): Label | null {
    const { active, world } = this;
    if (active === null || !this.publishing) return null;
    return this.expired.some(({ upTo, at }) => active.g <= upTo && world.now >= at) ? null : active;
  }

  /** Поколения своих секретов, которые оболочка ещё держит. */
  ownSecrets(): number[] {
    return [...this.own.keys()];
  }

  /** Во встрече: не вышло и не исключено. */
  inside(): boolean {
    return this.core.inside().includes(this);
  }

  /** Числит то устройство получателем своего ключа. */
  gives(other: Device): boolean {
    return this.view().rcp.includes(other.row);
  }

  /** Есть работающий ключ поколения, которым отправитель шифрует сейчас. */
  hears(sender: Device): boolean {
    const label = sender.activeLabel();
    return label !== null && this.keyFor(label) !== null;
  }

  /** С этого мига мерить тишину заново. */
  timePauses(): void {
    this.pauses.clear();
    for (const from of this.heardAt.keys()) this.heardAt.set(from, this.world.now);
  }

  /** Самая долгая тишина от строки — и та, что ещё длится. */
  longestPause(from: Member): Ms {
    const last = this.heardAt.get(from);
    if (last === undefined) return Infinity;
    return Math.max(this.pauses.get(from) ?? 0, this.world.now - last);
  }

  liveKeys(from: Member): number[] {
    return [...(this.keys.get(from)?.keys() ?? [])];
  }

  // --- от ядра: всё это — работа страницы, а она бывает спит ------------------------------------------------------------

  /** Исполнить на странице: сейчас или когда она проснётся — в порядке прихода. */
  page(act: () => void): void {
    if (this.world.now < this.asleepUntil) this.inbox.push(act);
    else act();
  }

  onArmed(): void {
    this.armed = true;
    this.feed({ type: 'armed' });
  }

  onSnapshot(seq: number, rows: SnapshotRow[], telegram: boolean): void {
    this.checks.onSnapshot(this, seq, rows);
    this.feed({ type: 'snapshot', seq, rows, telegram });
  }

  onCard({ member, helloId, hid, proof, name }: Card): void {
    if (this.machine.verdict(member, helloId, hid) !== 'pin') return;
    this.checks.onCard(this, hid);
    this.feed({ type: 'card', card: { member, helloId, hid, linked: this.linked && proof, name } });
  }

  onCards(request: number, cards: Card[], ok: boolean): void {
    for (const card of cards) this.onCard(card);
    this.feed({ type: 'cards', request, ok });
  }

  onKey(message: KeyMessage, box: Label | null): void {
    const pinned = this.machine.pinned(message.from);
    if (!pinned) {
      const id = ++this.held;
      this.waiting.set(id, { message, box });
      return this.feed({ type: 'held', from: message.from, id });
    }
    // Подпись сходится, только если подписала закреплённая карточка.
    if (pinned.helloId !== message.helloId) return;
    this.checks.onBody(this, message);
    const { from, helloId, g, run, list, hash } = message;
    const mine = list.includes(this.hid);
    this.feed(
      { type: 'key', from, helloId, g, run, list, hash, box: mine && box ? 'opened' : 'absent' },
      box,
    );
  }

  onNeed(from: Member, { haveList, haveKey }: Ask, vias: { member: Member; g: number }[]): void {
    this.feed({ type: 'need', from, haveList, haveKey, vias });
  }

  onPosted(id: number, result: 'ok' | 'rate' | 'rejected'): void {
    this.feed({ type: 'posted', id, result });
  }

  onAhead(from: Member, g: number): void {
    this.feed({ type: 'ahead', from, g });
  }

  // --- медиа -----------------------------------------------------------------------------------------------------------

  private sendFrame(): void {
    if (this.muted || this.left) return;
    const label = this.activeLabel();
    if (!label) return;
    this.framesSent++;
    this.checks.onFrameSent(this, label);
    this.core.relay(this, (other) => other.onFrame(label));
  }

  private onFrame(label: Label): void {
    if (this.left) return;
    const { from, g } = label;
    const key = this.keyFor(label);
    if (key) {
      this.framesHeard++;
      this.pauses.set(from, this.longestPause(from));
      this.heardAt.set(from, this.world.now);
      this.checks.onFrameOpened(this, label);
      if (key.opened) return;
      key.opened = true;
      const event = { kind: 'first-open', from, g, openedAt: this.world.now } as const;
      return this.page(() => this.feed({ type: 'worker', event }));
    }
    // Кто ещё не выдал мне ключ, того и не должно быть слышно — но воркер скажет и о нём.
    if (this.machine.view().rcp.includes(from)) this.framesLost++;
    const slot = `${from} ${g % 256}`;
    if ((this.complained.get(slot) ?? -Infinity) + NO_KEY_MS > this.world.now) return;
    this.complained.set(slot, this.world.now);
    this.page(() => this.feed({ type: 'worker', event: { kind: 'no-key', from, kid: g % 256 } }));
  }

  private beat(): void {
    const g = this.activeLabel()?.g;
    if (g === undefined || this.left) return;
    this.core.postBeat(this, g);
  }

  private keyFor({ from, g, run }: Label): ReceiveKey | null {
    const key = this.keys.get(from)?.get(g);
    const { now } = this.world;
    if (!key || key.label.run !== run) return null;
    if ((key.silentAt ?? Infinity) <= now || (key.dropAt ?? Infinity) <= now) return null;
    return key;
  }

  // --- оболочка --------------------------------------------------------------------------------------------------------

  /** Подать факт и исполнить действия; `box` — метка из пакета сообщения, поданного этим входом. */
  private feed(fact: Fact, box: Label | null = null): void {
    if (this.left) return;
    const input = { ...fact, at: this.world.now } as Input;
    const effects = this.machine.feed(input);
    for (const { rule, detail } of this.checker.step(input, effects, this.machine.view()))
      this.checks.fail(this, `contract ${rule}: ${detail}`);
    for (const effect of effects) this.execute(effect, box);
    this.schedule();
  }

  /** Хозяин подаёт `tick` в срок или чуть позже: таймеры страницы точными не бывают. */
  private schedule(): void {
    const at = this.machine.deadline();
    if (at === null || this.tickAt === at) return;
    this.tickAt = at;
    this.world.at(at + this.world.below(20), () => {
      if (this.tickAt !== at) return;
      this.tickAt = null;
      this.page(() => this.feed({ type: 'tick' }));
    });
  }

  private execute(effect: Effect, box: Label | null): void {
    const { row, core } = this;
    switch (effect.type) {
      case 'post.key':
        return this.postKey(effect);
      case 'post.again': {
        const { command } = this;
        if (command?.id !== effect.id) return this.checks.fail(this, `again ${effect.id}`);
        return core.postKey(this, command.message, command.boxes, { only: false, id: command.id });
      }
      case 'post.reissue': {
        const { message } = this.command!;
        const label = this.own.get(effect.g);
        if (!label) return this.checks.fail(this, `reissue of ${effect.g}, whose secret is wiped`);
        this.checks.onSealed(this, { ...message, to: effect.to });
        return core.postKey(this, message, new Map([[effect.to, label]]), { only: true, id: null });
      }
      case 'post.need':
        this.needs.push(this.world.now);
        return core.postNeed(this, effect.asks, effect.vias);
      case 'read.cards':
        return core.readCards(this, effect.request, effect.members);
      case 'read.snapshot':
        this.snapshotReads++;
        // Без сокета просьба пуста: снимки приносит чтение самой страницы.
        return this.session === null ? undefined : core.readSnapshot(this);
      case 'held.release':
        for (const id of effect.ids) {
          const { message, box: own } = this.waiting.get(id)!;
          this.waiting.delete(id);
          // Проверка подписи идёт своим чередом: сообщение подаётся следующим входом, а не изнутри этого.
          this.world.after(0, () => this.onKey(message, own));
        }
        return;
      case 'held.drop':
        for (const id of effect.ids) this.waiting.delete(id);
        return;
      case 'publish':
        this.publishing = effect.allowed;
        // Запрет публикации выходит только в остановке: своих секретов оболочке больше не нужно ни одного.
        if (!effect.allowed) this.own.clear();
        return;
      case 'send.use':
        this.active = this.own.get(effect.g) ?? null;
        if (!this.active) return this.checks.fail(this, `use of ${effect.g}, whose secret is wiped`);
        for (const g of this.own.keys()) if (g < effect.g) this.own.delete(g);
        return;
      case 'send.expire':
        this.expired.push({ upTo: effect.upTo, at: effect.at });
        return;
      case 'secret.keep':
        if (box?.from !== effect.from || box.g !== effect.g || box.run !== effect.run)
          return this.checks.fail(this, `keep ${effect.from} ${effect.g} without its box`);
        this.secrets.set(`${effect.from} ${effect.g}`, box);
        return;
      case 'secret.derive': {
        const base = this.secrets.get(`${effect.from} ${effect.base}`);
        if (base?.run !== effect.run)
          return this.checks.fail(this, `derive ${effect.from} ${effect.g} from ${effect.base}`);
        this.secrets.set(`${effect.from} ${effect.g}`, { ...base, g: effect.g });
        return;
      }
      case 'secret.drop':
        this.secrets.delete(`${effect.from} ${effect.g}`);
        return;
      case 'receive.set': {
        const { from, g, silentAt, dropAt } = effect;
        const label = this.secrets.get(`${from} ${g}`);
        if (!label) return this.checks.fail(this, `key ${from} ${g} without a secret`);
        const keys = this.keys.get(from) ?? new Map<number, ReceiveKey>();
        this.keys.set(from, keys);
        keys.set(g, { label, silentAt, dropAt, opened: keys.get(g)?.opened ?? false });
        return;
      }
      case 'receive.remove':
        this.keys.get(effect.from)?.delete(effect.g);
        return;
      case 'rejoin':
        return this.checks.fail(this, `${row} asked to rejoin`);
      case 'view':
        return this.prompt();
      case 'metric':
        if (effect.name === 'fault') this.checks.fail(this, `fault ${effect.reason}`);
        if (effect.name === 'reissue_cap') this.capped++;
        return;
      default:
    }
  }

  private postKey({ id, g, run, list, boxes }: Extract<Effect, { type: 'post.key' }>): void {
    const { row, core } = this;
    // Свежее — новый секрет, продолженное выводится из предыдущего своего.
    if (run !== g && this.own.get(g - 1)?.run !== run)
      this.checks.fail(this, `continued ${g} of the run ${run}, whose secret is wiped`);
    const label: Label = { from: row, run, g };
    this.own.set(g, label);
    const message = {
      from: row,
      helloId: `hello-${row}`,
      g,
      run,
      list,
      hash: `${row} ${g} ${run} ${list.join()}`,
    };
    this.command = { id, message, boxes: new Map(boxes.map((member) => [member, label])) };
    this.checks.onBuilt(this, label);
    for (const to of boxes) this.checks.onSealed(this, { ...message, to });
    if (!list.length) return;
    const { command } = this;
    core.postKey(this, message, command.boxes, { only: false, id });
  }

  /** Человека спрашивают о каждом один раз; думает он от секунды до шести. */
  private prompt(): void {
    const { clicks = 0 } = this.traits;
    if (!clicks) return;
    for (const member of this.machine.view().ask) {
      if (this.prompted.has(member)) continue;
      this.prompted.add(member);
      if (this.world.random() < clicks)
        this.world.after(1000 + this.world.below(5000), () => this.approve(member));
    }
  }

  private every(period: Ms, action: () => void): void {
    const again = () => {
      if (this.left) return;
      action();
      this.world.after(period, again);
    };
    this.world.after(this.world.below(period), again);
  }
}
