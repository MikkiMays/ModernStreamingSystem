import {
  ACCEPT_BUSY_MS,
  ACCEPT_BUSY_WINDOW_MS,
  ACCEPT_MS,
  CHAT_JOIN_HOLD_MS,
  CHAT_SETTLE_MS,
  FRESH_ON_REQUEST_MS,
  FRESH_REQUEST,
  KEY_FRAME_MS,
  LEAVE_BATCH_MS,
  LEAVE_BUILD_MS,
  LIST_MAX,
  REISSUE_MS,
  REISSUE_PER_MINUTE,
  REISSUE_WINDOW_MS,
  REJECT_FRESH_EVERY_MS,
  REJECT_FRESH_MS,
  RETRY_FIRST_MIN_MS,
  RETRY_NEXT_MS,
  RETRY_RTT_FACTOR,
  RTT_INITIAL_MS,
  SWITCH_LIMIT_MS,
  SWITCH_MS,
  SWITCH_QUEUE_MAX,
  VIA_ASK_MS,
} from './constants';
import type { Context } from './machine';
import type { Hid, Input, Member, Ms } from './types';

type Need = Extract<Input, { type: 'need' }>;

/** Последняя построенная смена поколения и судьба её команды (§7.4). */
interface Change {
  id: number;
  g: number;
  /** Смена без сообщения (пустой список) подтверждена с постройки: ждать нечего. */
  state: 'waiting' | 'confirmed' | 'rejected';
  /** Миг, когда команда отдана оболочке: от него — круг и повторы. */
  sentAt: Ms;
  repeated: boolean;
  /** Сколько пауз расписания повторов пройдено. */
  step: number;
}

/** Выдачи одному просящему (§9.2). */
interface Reply {
  at: Ms;
  g: number;
  times: Ms[];
}

/**
 * Поколения ключа отправителя: когда строить, кому нести пакеты, когда шифратору переходить (§7, §9.2).
 *
 * Главное здесь — кто считает срок. Ушедший знает прежний ключ, поэтому предел перехода отсчитывает само устройство
 * от того, что само увидело, и сообщает его воркеру заранее (`send.expire`) — со снимком, в котором строки нет, а не
 * когда истечёт её секунда: ни молчание ядра, ни страница, которой не дали времени, его не отодвигают. Продолженному
 * поколению предел не нужен: его прежний ключ знают только те, кому выдают и сейчас.
 */
export class Sender {
  /** Миг старта (§7.1). */
  private startedAt: Ms = -Infinity;
  /** Построенное: номер, начало отрезка, список, миг. */
  private g = 0;
  private run = 0;
  private list: Hid[] = [];
  private builtAt: Ms = -Infinity;
  private change: Change | null = null;
  private commands = 0;
  /** Поколение, которым шифруют, и списки поколений, на которые шифратор ещё может перейти. */
  private active = 0;
  private readonly lists = new Map<number, ReadonlySet<Hid>>();
  private newestFresh = 0;
  /** Построенное до последнего запуска воркера: ему эти поколения не отдаются (§7.5). */
  private floor = 0;
  /** Переходы, назначенные подтверждением. */
  private readonly switches = new Set<number>();
  /** Пределы свежих поколений, до которых шифратор ещё не дошёл; по возрастанию и номера, и срока. */
  private limits: { g: number; at: Ms }[] = [];
  /** Увиденные уходы, ещё не вошедшие в построенное поколение: первый и последний. */
  private leaves: { first: Ms; last: Ms } | null = null;
  /** Поколение, рождённое после последнего увиденного ухода: до перехода на него чат ждёт (§7.4, «Чат»). */
  private bornAfterLeave = 0;
  /** Срок приёма истёк, а прежняя смена не подтверждена: приём — в миг подтверждения (§7.2). */
  private acceptDue = false;
  private round: Ms = RTT_INITIAL_MS;
  private repeatDue = false;
  /** Команда отдана в этом же `feed`: повторять её рано. */
  private justPosted = false;
  private keyFrameAt: Ms = -Infinity;
  private countedOut = 0;
  private requestedFreshAt: Ms = -Infinity;
  private rejectedFreshAt: Ms = -Infinity;
  private viaAskedAt: Ms = -Infinity;
  private readonly replies = new Map<Member, Reply>();

  constructor(private readonly ctx: Context) {}

  /** `null` — ещё не стартовал. */
  get state(): { built: number; active: number; run: number } | null {
    return this.g ? { built: this.g, active: this.active, run: this.run } : null;
  }

  /** Наибольшее построенное поколение. */
  get built(): number {
    return this.g;
  }

  /** Устройство увидело уход получателя, а шифратор ещё не на поколении, рождённом после него. */
  get hold(): boolean {
    return this.leaves !== null || this.active < this.bornAfterLeave;
  }

  /**
   * Чат ждёт своих читателей (§7.4, «Чат»; Р-212): с какого мига — по самой ранней из причин — и когда она кончится сама.
   * Поколение назад не выводится, поэтому сказанного ключом, в чьём списке его не было, вошедший по коду не прочтёт никогда.
   *
   * Причин две: получателя действующее поколение ещё не называет (его назовёт любое, построенное после приёма) — и в
   * первые мгновения после старта слово о том, кто был здесь раньше, ещё в пути. Дошло оно — и он принят, а сказанное до
   * приёма говорилось и ему: ждёт его всё, что написано, хотя бы и до старта, — это и значит `-Infinity`.
   */
  get readers(): { since: Ms; until: Ms } | null {
    const { cards, grants, roster, now } = this.ctx;
    const named = this.lists.get(this.active);
    if (!named) return null;
    const settled = this.startedAt + CHAT_SETTLE_MS;
    let first: { since: Ms; until: Ms } | null = null;
    const add = (since: Ms, until: Ms) => {
      if (now >= until || (first && first.since < since)) return;
      first = { since, until: first?.since === since ? Math.max(first.until, until) : until };
    };
    for (const [member, at] of grants.entries()) {
      if (named.has(cards.get(member)?.hid ?? '')) continue;
      add(at < settled && roster.wasHere(member) ? -Infinity : at, at + CHAT_JOIN_HOLD_MS);
    }
    if (now < settled && grants.awaitsWord) add(-Infinity, settled);
    return first;
  }

  /** Старт (§7.1): поколение 1 — и шифратор сразу на нём, переходить ему не с чего. */
  start(): void {
    this.startedAt = this.ctx.now;
    this.build(true);
    if (this.active < 1) this.switchTo(1);
  }

  /** Новый получатель (§7.2): пачка ждёт 100 мс, а если поколение недавно менялось — 500. */
  onJoined(): void {
    const { timers, now } = this.ctx;
    // Копятся уходы — новичок войдёт в то же свежее поколение; приём уже назначен — войдёт в него.
    if (!this.g || this.leaves || this.acceptDue || timers.at('accept') !== null) return;
    const busy = now - this.builtAt < ACCEPT_BUSY_WINDOW_MS;
    timers.set('accept', now + (busy ? ACCEPT_BUSY_MS : ACCEPT_MS));
  }

  /** Срок приёма. */
  accept(): void {
    this.acceptDue = true;
    this.acceptIfConfirmed();
  }

  /**
   * Получателей нет в снимке; их секунда истечёт в `at`. Срок, после которого прежними поколениями шифровать нельзя,
   * уходит воркеру сейчас: странице могут не дать времени ни в эту секунду, ни после неё (§12).
   */
  onMissing(at: Ms): void {
    if (this.g) this.ctx.emit({ type: 'send.expire', upTo: this.g, at: at + SWITCH_LIMIT_MS });
  }

  /**
   * Получатели вернулись в пределах секунды. Предел у воркера уже стоит и не отзывается, поэтому нужно поколение, на
   * котором его нет, — свежее, раз продолженное строка прочла бы и так.
   */
  onReturned(): void {
    if (this.g) this.build(true);
  }

  /** Получатель ушёл (§7.3); миг ухода — `now`. Предел — тот же, что ушёл со снимком; на один миг он один. */
  onLeft(member: Member): void {
    this.replies.delete(member);
    const { timers, now } = this.ctx;
    if (this.leaves?.last !== now)
      this.ctx.emit({ type: 'send.expire', upTo: this.g, at: now + SWITCH_LIMIT_MS });
    this.leaves = { first: this.leaves?.first ?? now, last: now };
    timers.clear('accept');
    this.acceptDue = false;
    timers.set('build', Math.min(this.leaves.first + LEAVE_BATCH_MS, now + LEAVE_BUILD_MS));
  }

  /**
   * Срок свежего поколения по уходу. Уходы копятся до 300 мс (§7.3): если у кого-то из получателей секунда уже идёт
   * и истечёт в эти 300 мс, поколение ждёт и его — иначе следом пришлось бы строить второе.
   */
  freshAfterLeave(): void {
    if (this.overdue()) return;
    const { timers, now, roster, grants } = this.ctx;
    const latest = (this.leaves?.first ?? now) + LEAVE_BATCH_MS;
    if (now < latest) {
      const coming = roster.leaving().filter(({ member, at }) => at <= latest && grants.has(member));
      if (coming.length) {
        const last = Math.max(...coming.map(({ at }) => at));
        return timers.set('build', Math.min(latest, last + LEAVE_BUILD_MS));
      }
    }
    this.build(true);
  }

  /** Свежее поколение взамен отвергнутой ядром команды (§7.4). */
  freshAfterRejection(): void {
    if (this.overdue()) return;
    this.rejectedFreshAt = this.ctx.now;
    this.build(true);
  }

  /** Назначенный подтверждением переход. */
  switchConfirmed(g: number): void {
    this.switches.delete(g);
    this.switchTo(g);
  }

  /** Предел свежего поколения: шифратор обязан быть на рождённом после события — сразу на самом новом свежем (§7.4). */
  limit(): void {
    this.switchTo(this.newestFresh);
  }

  /** Ответ ядра на команду (§7.4). Ответ о заменённой команде и второй ответ о той же — ничего. */
  onPosted(id: number, result: 'ok' | 'rate' | 'rejected'): void {
    const { change } = this;
    if (change?.id !== id || change.state !== 'waiting' || result === 'rate') return;
    const { timers, now } = this.ctx;
    timers.clear('repeat');
    if (result === 'rejected') {
      change.state = 'rejected';
      this.ctx.metric('post_rejected');
      timers.set('refresh', Math.max(now + REJECT_FRESH_MS, this.rejectedFreshAt + REJECT_FRESH_EVERY_MS));
      return;
    }
    change.state = 'confirmed';
    // Круг меряется только по команде без повтора: у повторённой не узнать, на какую отправку пришёл ответ.
    if (!change.repeated) this.round = (7 * this.round + (now - change.sentAt)) / 8;
    if (this.switches.size >= SWITCH_QUEUE_MAX) {
      const [oldest] = this.switches;
      this.switches.delete(oldest!);
      timers.clear(`use:${oldest}`);
    }
    this.switches.add(change.g);
    timers.set(`use:${change.g}`, now + SWITCH_MS);
    this.acceptIfConfirmed();
  }

  /**
   * Срок повтора неподтверждённой команды — есть сокет или нет (Р-198): без него её везёт запрос, и пропавший запрос
   * стоил бы целого поколения.
   */
  repeat(): void {
    this.repeatDue = true;
  }

  /** Сокет вошёл — повтор сразу, расписание сначала. */
  onSocket(connected: boolean): void {
    if (connected && this.change?.state === 'waiting') {
      this.repeatDue = true;
      this.change.step = 0;
    }
  }

  /**
   * Воркер запущен заново: всё построенное прежде шифровало у прежнего, и счётчики его кадров потеряны. Переходы,
   * назначенные до запуска, отменяются раньше, чем исполнятся сроки этого же вызова: опоздавший срок отдал бы новому
   * воркеру прежний ключ.
   */
  onWorkerLost(): void {
    this.floor = this.g;
    for (const g of this.switches) this.ctx.timers.clear(`use:${g}`);
    this.switches.clear();
  }

  /** Новому воркеру — только новое поколение (§7.5). */
  onWorkerStarted(): void {
    if (this.g) this.build(true);
  }

  /** Счётчик кадров ключа дошёл до порога (§7.5) — один раз на поколение, которым шифруют. */
  onCounter(g: number): void {
    if (!this.g || g !== this.active || g === this.countedOut) return;
    this.countedOut = g;
    this.build(true);
  }

  /** Запрос получателя (§9.2). Он не подписан, поэтому даёт не больше, чем повторную выдачу тому, кто уже в списке. */
  onNeed({ from, haveList, haveKey, vias }: Need): void {
    const { grants, now } = this.ctx;
    if (!this.g) return;
    if (!grants.has(from)) return this.hint(from, vias);
    if (haveKey === FRESH_REQUEST && now - this.requestedFreshAt >= FRESH_ON_REQUEST_MS) {
      this.requestedFreshAt = now;
      this.build(true);
      return;
    }
    this.reissue(from, haveKey === FRESH_REQUEST ? haveList : Math.min(haveList, haveKey));
  }

  /** Конец `feed`: когда чату перестать ждать читателей — и повтор команды. */
  flush(): void {
    const { timers } = this.ctx;
    const until = this.readers?.until ?? null;
    if (until === null) timers.clear('readers');
    else if (timers.at('readers') !== until) timers.set('readers', until);
    this.postAgain();
  }

  /** Повтор команды — один, сколько бы сроков ни прошло, и не той, что отдана в этом же `feed`. */
  private postAgain(): void {
    const { repeatDue, justPosted } = this;
    this.repeatDue = this.justPosted = false;
    if (!repeatDue) return;
    const { change } = this;
    if (change?.state !== 'waiting') return;
    const { timers, wall } = this.ctx;
    if (!justPosted) {
      this.ctx.emit({ type: 'post.again', id: change.id });
      change.repeated = true;
    }
    timers.set('repeat', wall + this.pause(change.step++));
  }

  debug(): unknown {
    return {
      ...this.state,
      change: this.change,
      round: this.round,
      list: this.list.length,
      leaves: this.leaves,
      switches: this.switches.size,
      limits: this.limits.length,
      lists: this.lists.size,
      replies: this.replies.size,
    };
  }

  private acceptIfConfirmed(): void {
    if (!this.acceptDue || this.leaves || this.change?.state !== 'confirmed' || this.overdue()) return;
    this.build(false);
  }

  /**
   * У кого-то из получателей секунда ухода истекла к мигу самого вызова: до его срока очередь просто ещё не дошла.
   *
   * Поколение строится из того, что известно в миг вызова, каким бы мигом ни было датировано решение: назвать в нём
   * ушедшего — выдать ему ключ, хотя о его уходе устройство уже знает. Строить надо одно, без него, и назначит его сам
   * уход; предел перехода при этом остаётся от первого ухода пачки.
   */
  private overdue(): boolean {
    const { roster, grants, wall } = this.ctx;
    return roster.leaving().some(({ member, at }) => at <= wall && grants.has(member));
  }

  /**
   * Построить поколение (§5.2, §7). Свежее — новый секрет и пакеты всем; продолженное — пакеты только тем, кого не
   * было в прежнем списке. Прежняя неподтверждённая смена этим заменена: её повторы и её ответ больше ничего не
   * значат.
   */
  private build(fresh: boolean): void {
    const { timers, cards, grants, roster } = this.ctx;
    const { now, wall } = this.ctx;
    const members = grants.list();
    const byHid = members.map((member) => ({ member, hid: cards.get(member)?.hid }));
    const list = byHid.map(({ hid }) => hid ?? '').sort();
    // Пакет ушедшему, строке без карточки или вне списка — выдача не тому: лучше остановиться.
    this.ctx.must(list.length <= LIST_MAX && list[0] !== '', 'list');
    this.ctx.must(!members.some((member) => roster.gone(member)), 'list-gone');
    const before = new Set(fresh ? [] : this.list);
    this.ctx.must(fresh || [...before].every((hid) => list.includes(hid)), 'list-lost');

    this.g++;
    if (fresh) this.run = this.g;
    this.list = list;
    this.builtAt = now;
    this.lists.set(this.g, new Set(list));
    const boxes = byHid.filter(({ hid }) => !before.has(hid!)).map(({ member }) => member);
    const replaced = this.change?.state === 'confirmed' ? null : (this.change?.g ?? null);
    this.change = {
      id: ++this.commands,
      g: this.g,
      state: list.length ? 'waiting' : 'confirmed',
      sentAt: wall,
      repeated: false,
      step: 0,
    };
    for (const key of ['accept', 'build', 'refresh', 'repeat']) timers.clear(key);
    this.acceptDue = this.repeatDue = false;
    this.justPosted = true;
    this.ctx.emit({ type: 'post.key', id: this.commands, g: this.g, run: this.run, list, boxes });
    // У кого-то из списка секунда уже идёт: он знает и это поколение, поэтому предел выходит вместе с ним.
    const ends = roster.leaving().filter(({ member }) => grants.has(member));
    if (ends.length) this.onMissing(Math.min(...ends.map(({ at }) => at)));
    if (list.length) timers.set('repeat', wall + this.pause(this.change.step++));

    if (fresh) {
      this.newestFresh = this.g;
      if (this.leaves) this.bornAfterLeave = this.g;
      this.addLimit((this.leaves?.first ?? now) + SWITCH_LIMIT_MS, replaced);
      this.leaves = null;
    }
    this.forgetLists();
    if (!list.length) this.switchTo(this.g);
  }

  /**
   * Предел нового свежего поколения. Заменённое свежее подтверждено уже не будет, поэтому его предел переходит к
   * заменившему: в этот миг шифратор всё равно перейдёт на самое новое свежее. Сверх границы сроки сливаются так же —
   * переход от этого бывает только раньше.
   */
  private addLimit(at: Ms, replaced: number | null): void {
    const last = this.limits.at(-1);
    if (last && (last.g === replaced || this.limits.length >= SWITCH_QUEUE_MAX)) last.g = this.g;
    else this.limits.push({ g: this.g, at });
    this.armLimit();
  }

  private armLimit(): void {
    const { timers } = this.ctx;
    this.limits = this.limits.filter(({ g }) => g > this.active);
    if (this.limits[0]) timers.set('limit', this.limits[0].at);
    else timers.clear('limit');
  }

  /** Перевести шифратор; назад он не ходит, а поколений, построенных до запуска воркера, не получает. */
  private switchTo(g: number): void {
    if (g <= Math.max(this.active, this.floor)) return;
    this.ctx.must(g <= this.g && this.lists.has(g), 'switch');
    const { now } = this.ctx;
    const before = this.lists.get(this.active);
    const newcomers = before !== undefined && [...this.lists.get(g)!].some((hid) => !before.has(hid));
    const keyFrame = newcomers && now - this.keyFrameAt >= KEY_FRAME_MS;
    if (keyFrame) this.keyFrameAt = now;
    this.active = g;
    this.ctx.emit({ type: 'send.use', g, keyFrame });
    this.armLimit();
    this.forgetLists();
  }

  /** Списки нужны шифруемому поколению и тем, на которые ещё можно перейти. */
  private forgetLists(): void {
    for (const g of this.lists.keys()) {
      if (g !== this.active && g !== this.g && g !== this.newestFresh && !this.switches.has(g))
        this.lists.delete(g);
    }
  }

  private pause(step: number): Ms {
    if (!step) return Math.max(RETRY_FIRST_MIN_MS, RETRY_RTT_FACTOR * this.round);
    return RETRY_NEXT_MS[Math.min(step, RETRY_NEXT_MS.length) - 1]!;
  }

  /**
   * Повторная выдача последнего построенного поколения — только тому, чья запись стоит в его подписанном списке
   * (инвариант 7): принятый, но ещё не объявленный получатель ждёт поколения, которое его объявит.
   */
  private reissue(to: Member, have: number): void {
    const { cards, grants, now } = this.ctx;
    this.ctx.must(grants.has(to), 'reissue');
    const hid = cards.get(to)?.hid;
    if (hid === undefined || !this.list.includes(hid) || this.g <= have) return;
    const reply = this.replies.get(to);
    if (reply && now - reply.at < REISSUE_MS) return;
    const times = reply?.g === this.g ? reply.times.filter((time) => now - time < REISSUE_WINDOW_MS) : [];
    if (times.length >= REISSUE_PER_MINUTE) return this.ctx.metric('reissue_cap');
    this.replies.set(to, { at: now, g: this.g, times: [...times, now] });
    this.ctx.emit({ type: 'post.reissue', g: this.g, to });
  }

  /**
   * Просит тот, кому выдавать ещё не за что (§9.2): его числит допустимый поручитель на поколении новее принятого
   * мной — значит, до меня не дошёл список поручителя. Прошу его сам; основание появится или нет по принятому списку.
   */
  private hint(from: Member, vias: Need['vias']): void {
    const { grants, config, cards, receiver, now } = this.ctx;
    if (now - this.viaAskedAt < VIA_ASK_MS || !grants.isAsking(from)) return;
    const via = vias
      .filter(({ member, g }) => {
        if (!grants.has(member) || g <= receiver.accepted(member)) return false;
        return !config.hasLink || cards.get(member)?.linked === true;
      })
      .map(({ member }) => member)
      .sort()[0];
    if (via === undefined) return;
    this.viaAskedAt = now;
    this.ctx.heal.askOnce(via);
  }
}
