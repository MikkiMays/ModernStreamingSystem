import { Cards } from './cards';
import { EFFECTS_MAX, METRIC_REPEAT_MAX } from './constants';
import { Grants } from './grants';
import { Heal } from './heal';
import { wellFormed } from './input';
import { Receiver } from './receiver';
import { Roster } from './roster';
import { Sender } from './sender';
import { Timers } from './timers';
import type {
  Config,
  Effect,
  Hid,
  HelloId,
  Input,
  Machine,
  Member,
  Metric,
  Ms,
  View,
  WorkerEvent,
} from './types';

/**
 * Что части модуля видят друг в друге и в машине.
 *
 * Времён два. `now` — миг события: срок сработавшего таймера или миг входа; от него считаются все сроки безопасности,
 * поэтому опоздавший хозяин их не сдвигает (§12). `wall` — миг самого `feed`: действия уходят из него, и от него
 * считаются повторы и частота обращений к ядру — послать что-либо раньше, чем хозяин пришёл, нельзя.
 */
export interface Context {
  readonly config: Config;
  readonly timers: Timers;
  readonly now: Ms;
  readonly wall: Ms;
  readonly phase: View['phase'];
  readonly roster: Roster;
  readonly cards: Cards;
  readonly grants: Grants;
  readonly receiver: Receiver;
  readonly sender: Sender;
  readonly heal: Heal;
  emit(effect: Effect): void;
  metric(name: Metric, reason?: string): void;
  /** Внутреннее условие, нарушение которого значило бы выдачу не тому или шифрование не тем: закрытая остановка. */
  must(holds: boolean, what: string): asserts holds;
  /** Принят снимок. */
  snapshotTaken(): void;
  /** Закреплена, откреплена или одобрена карточка. */
  cardsChanged(): void;
  /** Строка — получатель моего ключа (§6, `Rcp`). */
  isRecipient(member: Member): boolean;
  /** Забыть всё о строке как об отправителе. */
  forgetSender(member: Member): void;
  /** Принято тело `key`: список отправителя изменился. */
  listAccepted(): void;
  /** Кандидат стал получателем. */
  joined(member: Member): void;
  /** Получателей нет в снимке: их секунда пошла и истечёт в `at` (§7.3). */
  missing(at: Ms): void;
  /** Получатели вернулись в снимок в пределах своей секунды. */
  returned(): void;
  /** Устройство увидело уход строки; миг ухода — `now`. */
  departed(member: Member): void;
  /** Перечитать снимок: одно чтение на `feed`, сколько бы ни было поводов (§9.3). */
  readSnapshot(): void;
  /** Своя строка перестала быть внутри: конец работы (§7.3, инвариант 17). */
  end(): void;
}

/**
 * Уборка: по одному действию на снимаемый или меняемый ключ, секрет, карточку. В предел действий на `feed` не входит.
 *
 * Их число ограничено самим состоянием, а разом назревают они и в честной встрече: из большой встречи вышла половина,
 * у двери сняли очередь. Считать такое ошибкой модуля значило бы дать одному снимку сервера остановить шифрование
 * (инвариант 15).
 */
const SWEEP: ReadonlySet<Effect['type']> = new Set<Effect['type']>([
  'receive.set',
  'receive.remove',
  'secret.drop',
  'card.unpin',
]);

/** Сигнал закрытой остановки; наружу из `feed` не выходит. */
class Broken extends Error {}

class Engine implements Context, Machine {
  readonly timers = new Timers();
  readonly roster: Roster = new Roster(this);
  readonly cards: Cards = new Cards(this);
  readonly grants: Grants = new Grants(this);
  readonly receiver: Receiver = new Receiver(this);
  readonly sender: Sender = new Sender(this);
  readonly heal: Heal = new Heal(this);
  now: Ms = -Infinity;
  wall: Ms = -Infinity;
  phase: View['phase'] = 'idle';
  private effects: Effect[] = [];
  /** Метрики этого `feed` по имени и причине. */
  private readonly counted = new Map<string, number>();
  private shown: View;
  private broken: string | null = null;
  /** Карточка строки принята ядром, блокировка взята (§7.1). */
  private armed = false;
  /** До первого входа `socket` сокет считается оборванным. */
  private connected = false;
  private snapshotDue = false;
  /** Случилось то, от чего зависят основания (§6 п. 5). */
  private changed = false;

  constructor(readonly config: Config) {
    this.shown = this.render();
  }

  feed(input: Input): Effect[] {
    if (this.over()) return [];
    this.effects = [];
    this.counted.clear();
    try {
      this.step(input);
    } catch (error) {
      this.fail(error);
    }
    const view = this.render();
    if (!same(view, this.shown)) {
      this.shown = view;
      this.effects.push({ type: 'view' });
    }
    return this.effects;
  }

  deadline(): Ms | null {
    return this.timers.next();
  }

  view(): View {
    return this.shown;
  }

  pinned(member: Member): { helloId: HelloId; hid: Hid } | null {
    const card = this.cards.get(member);
    return card && { helloId: card.helloId, hid: card.hid };
  }

  verdict(member: Member, helloId: HelloId, hid: Hid): ReturnType<Machine['verdict']> {
    return this.cards.verdict(member, helloId, hid);
  }

  debug(): unknown {
    return {
      phase: this.phase,
      now: this.now,
      broken: this.broken,
      timers: this.timers.size,
      roster: this.roster.debug(),
      cards: this.cards.debug(),
      grants: this.grants.debug(),
      receiver: this.receiver.debug(),
      sender: this.sender.debug(),
      heal: this.heal.debug(),
    };
  }

  emit(effect: Effect): void {
    this.effects.push(effect);
  }

  metric(name: Metric, reason?: string): void {
    const kind = `${name}:${reason}`;
    const count = (this.counted.get(kind) ?? 0) + 1;
    this.counted.set(kind, count);
    if (count > METRIC_REPEAT_MAX) return;
    this.effects.push(reason === undefined ? { type: 'metric', name } : { type: 'metric', name, reason });
  }

  must(holds: boolean, what: string): asserts holds {
    if (!holds) throw new Broken(what);
  }

  snapshotTaken(): void {
    this.cards.onSnapshot();
    this.receiver.touch();
    this.changed = true;
  }

  cardsChanged(): void {
    this.receiver.touch();
    this.changed = true;
  }

  readSnapshot(): void {
    this.snapshotDue = true;
  }

  listAccepted(): void {
    this.changed = true;
  }

  isRecipient(member: Member): boolean {
    return this.grants.has(member);
  }

  joined(member: Member): void {
    this.receiver.touch(member);
    this.sender.onJoined();
  }

  forgetSender(member: Member): void {
    this.receiver.forget(member);
  }

  missing(at: Ms): void {
    this.sender.onMissing(at);
  }

  returned(): void {
    this.sender.onReturned();
  }

  departed(member: Member): void {
    this.cards.onDeparted(member);
    if (this.grants.leave(member)) this.sender.onLeft(member);
    this.receiver.onDeparted(member);
    this.changed = true;
  }

  end(): void {
    this.phase = 'ended';
    this.close();
  }

  private step(input: Input): void {
    if (typeof input !== 'object' || input === null || !Number.isFinite(input.at))
      return this.metric('bad_input');
    if (input.at < this.now) this.metric('clock_back');
    this.wall = Math.max(input.at, this.now);
    const sound = wellFormed(input);
    if (sound && input.type === 'worker' && input.event.kind === 'started') this.sender.onWorkerLost();
    this.expire();
    if (!sound) this.metric('bad_input');
    // Машина кончилась на одном из сроков — вход опоздал.
    if (this.over()) return;
    if (sound) this.handle(input);
    this.settle();
    // Вход назначил срок, который уже прошёл, — он исполняется этим же `feed`, а не следующим.
    this.expire();
    if (this.over()) return;
    this.flush();
    this.must(this.effects.filter(({ type }) => !SWEEP.has(type)).length <= EFFECTS_MAX, 'effects');
  }

  /** То, что за один `feed` выходит не больше раза. */
  private flush(): void {
    this.receiver.flush();
    this.cards.flush();
    this.sender.flush();
    this.heal.flush();
    if (this.snapshotDue && this.roster.selfInside) this.emit({ type: 'read.snapshot' });
    this.snapshotDue = false;
  }

  /** Сроки не позже мига `feed` — по одному, каждый в своё время; потом часы встают на миг `feed`. */
  private expire(): void {
    for (let due = this.timers.pop(this.wall); due; due = this.timers.pop(this.wall)) {
      this.now = Math.max(this.now, due.at);
      this.fire(due.key);
      this.settle();
    }
    this.now = this.wall;
  }

  /** После каждого события: пересчитать то, что от него зависит, — до следующего срока или входа. */
  private settle(): void {
    if (this.over()) return;
    if (this.changed) {
      this.changed = false;
      if (this.phase === 'running') this.grants.recompute();
      else if (this.armed && this.roster.selfInside && this.cards.ready()) this.start();
    }
    this.receiver.refresh();
    this.heal.refresh();
  }

  /** Старт шифратора (§7.1). */
  private start(): void {
    this.phase = 'running';
    this.grants.recompute();
    this.sender.start();
    this.emit({ type: 'publish', allowed: true });
  }

  private fire(key: string): void {
    const cut = key.indexOf(':');
    const name = cut < 0 ? key : key.slice(0, cut);
    const rest = key.slice(cut + 1);
    switch (name) {
      case 'leave':
        return this.roster.leave(rest);
      case 'unpin':
        return this.cards.unpin(rest);
      case 'held':
        return this.cards.expireHeld();
      case 'cards':
        return this.cards.wake();
      case 'drop':
        return this.receiver.expire(...numbered(rest));
      case 'silent':
        return this.receiver.touchRun(...numbered(rest));
      case 'reread':
        return this.receiver.reread();
      case 'rejoin':
        return this.heal.rejoin();
      // Перемена плитки назрела: показать её и назначить срок следующей.
      case 'tile':
        return this.heal.touch();
      case 'accept':
        return this.sender.accept();
      case 'build':
        return this.sender.freshAfterLeave();
      case 'refresh':
        return this.sender.freshAfterRejection();
      case 'use':
        return this.sender.switchConfirmed(Number(rest));
      case 'limit':
        return this.sender.limit();
      case 'repeat':
        return this.sender.repeat();
      // Чат больше не ждёт читателей: это скажет вид, а делать нечего.
      case 'readers':
        return;
      default:
    }
  }

  private handle(input: Input): void {
    switch (input.type) {
      case 'armed':
        this.armed = true;
        this.changed = true;
        return;
      case 'snapshot':
        return this.roster.snapshot(input);
      case 'card':
        return this.cards.accept(input.card);
      case 'cards':
        this.changed = true;
        return this.cards.onAnswer(input.request, input.ok);
      case 'approve':
        return this.cards.click(input.member);
      case 'held':
        return this.cards.hold(input.from, input.id);
      case 'key':
        return this.receiver.accept(input);
      case 'need':
        return this.sender.onNeed(input);
      case 'posted':
        return this.sender.onPosted(input.id, input.result);
      case 'socket':
        return this.onSocket(input.connected);
      case 'gap':
        return this.heal.onGap();
      case 'ahead':
        return this.heal.onAhead(input.from, input.g);
      case 'worker':
        return this.onWorker(input.event);
      case 'fault':
        return this.must(false, 'shell');
      default:
    }
  }

  private onSocket(connected: boolean): void {
    if (connected === this.connected) return;
    this.connected = connected;
    this.sender.onSocket(connected);
    this.heal.onSocket(connected);
  }

  private onWorker(event: WorkerEvent): void {
    switch (event.kind) {
      case 'started':
        return this.sender.onWorkerStarted();
      case 'counter':
        return this.sender.onCounter(event.g);
      case 'no-key':
        return this.heal.onNoKey(event.from, event.kid);
      case 'first-open':
        return this.receiver.onFirstOpen(event.from, event.g, event.openedAt);
      case 'exhausted':
        return this.receiver.onExhausted(event.from, event.g);
      default:
    }
  }

  private over(): boolean {
    return this.phase === 'ended' || this.phase === 'failed';
  }

  /** Действия остановки: публикация запрещена, шифровать нечем, чужие ключи сняты. */
  private close(): void {
    this.emit({ type: 'publish', allowed: false });
    this.emit({ type: 'send.expire', upTo: this.sender.built, at: this.now });
    this.receiver.close();
    this.timers.reset();
  }

  private fail(error: unknown): void {
    this.phase = 'failed';
    this.close();
    this.broken = String(error);
    this.metric('fault', error instanceof Broken ? error.message : 'exception');
  }

  private render(): View {
    const { roster } = this;
    const over = this.over();
    return {
      phase: this.phase,
      publish: this.phase === 'running',
      send: this.sender.state,
      hold: this.sender.hold,
      readers: this.sender.readers?.since ?? null,
      rcp: over ? [] : this.grants.list(),
      ask: over ? [] : this.grants.ask(),
      tiles: over ? [] : roster.insiders.map((member) => ({ member, tile: this.heal.tile(member) })),
      overall: over ? 'ok' : this.heal.overall,
      warnings: over ? [] : this.receiver.warnings.shown,
      warningsMore: over ? 0 : this.receiver.warnings.more,
      overflow: roster.overflow,
    };
  }
}

export function createMachine(config: Config): Machine {
  return new Engine(config);
}

/** Ключ срока вида `номер:строка`. */
function numbered(rest: string): [Member, number] {
  const cut = rest.indexOf(':');
  return [rest.slice(cut + 1), Number(rest.slice(0, cut))];
}

/** Равенство по содержанию для простых данных: чисел, строк, списков и записей. */
function same(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a !== 'object' || typeof b !== 'object' || a === null || b === null) return false;
  const left = Object.entries(a);
  if (left.length !== Object.keys(b).length) return false;
  return left.every(([key, value]) => same(value, (b as Record<string, unknown>)[key]));
}
