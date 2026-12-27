import {
  APPROVED_MAX,
  CARD_READ_RETRY_MS,
  HELD_MAX,
  HELD_MS,
  HELD_TOTAL_MAX,
  PINNED_MAX,
  READ_CARDS_GAP_MS,
  READ_CARDS_MAX,
  UNPIN_MS,
} from './constants';
import type { Context } from './machine';
import type { CardFact, Hid, HelloId, Machine, Member, Ms } from './types';

/** Закреплённая карточка строки. */
export interface Pinned extends CardFact {
  /** С какого мига строки нет в последнем снимке ни в каком состоянии; `null` — она в нём есть. */
  absentSince: Ms | null;
}

type Verdict = ReturnType<Machine['verdict']>;

/**
 * Карточки строк: закрепление, открепление, чтение у ядра, клик «Впустить» и сообщения, ждущие карточку (§3.1, §6,
 * §8.2, §9.3).
 *
 * Первая карточка строки закрепляется, другая — отвергается: ключами участника распоряжается тот, чью карточку
 * устройство увидело первой. Подпись карточки проверила оболочка, сюда приходит уже принятое.
 */
export class Cards {
  /** В порядке закрепления. */
  private readonly pins = new Map<Member, Pinned>();
  private readonly hids = new Map<Hid, Member>();
  /** Одобренные человеком карточки, от давних к новым. */
  private readonly approved = new Set<HelloId>();
  /** Клик по строке, карточки которой ещё нет: достанется первой закреплённой (§6). */
  private readonly clicks = new Set<Member>();
  /** Сообщения `key` без карточки, в порядке прихода. */
  private held: { from: Member; id: number; at: Ms }[] = [];
  /** Нужные карточки и миг следующего чтения. */
  private readonly wanted = new Map<Member, { at: Ms; step: number }>();
  /** Разовое чтение: строка и миг просьбы. */
  private readonly once = new Map<Member, Ms>();
  private dropped: number[] = [];
  private request = 0;
  private lastRead: Ms | null = null;
  private answered = false;
  /** Поменялось то, от чего зависит, какие карточки нужны. */
  private stale = false;
  private due = false;

  constructor(private readonly ctx: Context) {}

  get(member: Member): Pinned | null {
    return this.pins.get(member) ?? null;
  }

  /** Строка, чья карточка с этим `hid` закреплена. */
  ownerOf(hid: Hid): Member | null {
    return this.hids.get(hid) ?? null;
  }

  /** Закреплённые карточки в порядке закрепления. */
  all(): IterableIterator<Pinned> {
    return this.pins.values();
  }

  /** Человек впустил именно эту карточку (§6, основание C). */
  isApproved(helloId: HelloId): boolean {
    return this.approved.has(helloId);
  }

  /** Что будет с карточкой; состояния не меняет. */
  verdict(member: Member, helloId: HelloId, hid: Hid): Verdict {
    return this.judge(member, helloId, hid).verdict;
  }

  /** Карточка пришла и проверена (§3.1, «Закрепление»). */
  accept(card: CardFact): void {
    const { member, helloId, hid } = card;
    const { verdict, victim } = this.judge(member, helloId, hid);
    if (verdict === 'conflict') return this.ctx.metric('card_conflict');
    if (verdict === 'gone') return this.ctx.metric('card_gone');
    if (verdict === 'full') return this.ctx.metric('card_limit');
    if (verdict !== 'pin') return;

    if (victim !== null) this.unpin(victim);
    const { roster, timers, now } = this.ctx;
    const present = roster.present(member);
    this.pins.set(member, {
      member,
      helloId,
      hid,
      linked: card.linked,
      name: card.name,
      absentSince: present ? null : now,
    });
    this.hids.set(hid, member);
    if (!present) timers.set(`unpin:${member}`, now + UNPIN_MS);
    roster.recordCard(card);
    this.ctx.emit({ type: 'card.pin', member, helloId });
    if (this.clicks.delete(member)) this.approve(helloId);
    const ids = this.takeHeld(member);
    if (ids.length) this.ctx.emit({ type: 'held.release', ids });
    this.stale = true;
    this.ctx.cardsChanged();
  }

  /**
   * Карточки строки нет в снимках 60 с (§3.1, «Открепление»): ключи забываются, а с ними и всё о строке как об
   * отправителе. Получатель сюда не попадает: он уходит через секунду.
   */
  unpin(member: Member): void {
    const pin = this.pins.get(member);
    if (!pin) return;
    this.ctx.must(!this.ctx.isRecipient(member), 'unpin-recipient');
    this.ctx.forgetSender(member);
    this.pins.delete(member);
    this.hids.delete(pin.hid);
    this.ctx.timers.clear(`unpin:${member}`);
    this.ctx.emit({ type: 'card.unpin', member, helloId: pin.helloId });
    this.stale = true;
    this.ctx.cardsChanged();
  }

  /**
   * Отсчёт открепления идёт, только пока строки нет в последнем снимке: снимки приходят с переменами, а не по часам,
   * и молчание сокета о строке ничего не говорит.
   */
  onSnapshot(): void {
    const { roster, timers, now } = this.ctx;
    for (const [member, pin] of this.pins) {
      if (roster.present(member)) {
        if (pin.absentSince !== null) timers.clear(`unpin:${member}`);
        pin.absentSince = null;
      } else if (pin.absentSince === null) {
        pin.absentSince = now;
        timers.set(`unpin:${member}`, now + UNPIN_MS);
      }
    }
    for (const member of this.clicks) if (!roster.present(member)) this.clicks.delete(member);
    this.stale = true;
  }

  /** Строка ушла: её сообщений не ждут, карточку не читают (§8.2). */
  onDeparted(member: Member): void {
    this.drop(this.takeHeld(member));
    this.clicks.delete(member);
    this.stale = true;
  }

  /** Человек нажал «Впустить» (§6). Строки нет в снимке — нажатие опоздало: клик по исчезнувшей строке забыт. */
  click(member: Member): void {
    const { roster, config } = this.ctx;
    if (member === config.me || roster.gone(member) || !roster.present(member)) return;
    const pin = this.pins.get(member);
    if (pin) {
      this.approve(pin.helloId);
      this.ctx.cardsChanged();
      return;
    }
    remember(this.clicks, member);
    this.stale = true;
  }

  /** Сообщение `key` от строки без карточки ждёт её до 5 с (§8.2). */
  hold(from: Member, id: number): void {
    const { roster, config, now, timers } = this.ctx;
    if (from === config.me || roster.gone(from)) return this.drop([id]);
    if (this.pins.has(from)) return this.ctx.emit({ type: 'held.release', ids: [id] });
    const own = this.held.reduce((count, one) => count + (one.from === from ? 1 : 0), 0);
    if (own >= HELD_MAX || this.held.length >= HELD_TOTAL_MAX) {
      this.drop([id]);
      return this.ctx.metric('held_overflow');
    }
    this.held.push({ from, id, at: now });
    if (this.held.length === 1) timers.set('held', now + HELD_MS);
    this.stale = true;
  }

  /** Срок придержанных: все ждут одинаково, поэтому истекают в порядке прихода. */
  expireHeld(): void {
    const { now, timers } = this.ctx;
    const count = this.held.findIndex((one) => one.at + HELD_MS > now);
    const expired = this.held.splice(0, count < 0 ? this.held.length : count);
    if (this.held[0]) timers.set('held', this.held[0].at + HELD_MS);
    if (!expired.length) return;
    this.drop(expired.map((one) => one.id));
    this.ctx.metric('held_expired');
    this.stale = true;
  }

  /** Ядро ответило на чтение; сами карточки поданы раньше. Отказ расписания не меняет. */
  onAnswer(request: number, ok: boolean): void {
    if (ok && request >= 1 && request <= this.request) this.answered = true;
  }

  /**
   * Старт карточек больше не ждёт (§7.1): ядро ответило хотя бы на одно чтение — а читает модуль, только пока своя
   * строка внутри, — или строк внутри без карточки сейчас нет.
   */
  ready(): boolean {
    return this.answered || !this.ctx.roster.insiders.some((member) => this.missing(member));
  }

  /** Прочитать карточки всех строк последнего снимка, которых у устройства нет, — один раз, без повторов (§9.3). */
  readOnce(): void {
    const { roster, now } = this.ctx;
    for (const member of roster.everyone()) {
      if (this.missing(member) && !this.once.has(member)) this.once.set(member, now);
    }
    this.due = true;
  }

  wake(): void {
    this.due = true;
  }

  /** Конец `feed`: выпустить чтение, если назрело. Одно на `feed` и не чаще раза в секунду. */
  flush(): void {
    if (this.dropped.length) this.ctx.emit({ type: 'held.drop', ids: this.dropped });
    this.dropped = [];
    if (this.stale) this.sync();
    if (!this.stale && !this.due) return;
    this.stale = false;
    this.due = false;
    const { roster, timers, now } = this.ctx;
    timers.clear('cards');
    if (!roster.selfInside) return;

    for (const member of this.once.keys()) if (!this.missing(member)) this.once.delete(member);
    const queue = new Map(this.once);
    for (const [member, { at }] of this.wanted) {
      queue.set(member, Math.min(at, queue.get(member) ?? Infinity));
    }
    if (!queue.size) return;
    const next = Math.max(Math.min(...queue.values()), (this.lastRead ?? -Infinity) + READ_CARDS_GAP_MS);
    if (next > now) return timers.set('cards', next);

    // Больше предела — первыми те, кто ждёт дольше: повторы прочитанных не заслоняют непрочитанных.
    const members = [...queue]
      .filter(([, at]) => at <= now)
      .sort(([a, atA], [b, atB]) => atA - atB || (a < b ? -1 : 1))
      .slice(0, READ_CARDS_MAX)
      .map(([member]) => member)
      .sort();
    this.ctx.emit({ type: 'read.cards', request: ++this.request, members });
    this.lastRead = now;
    for (const member of members) {
      this.once.delete(member);
      const plan = this.wanted.get(member);
      if (plan) plan.at = now + CARD_READ_RETRY_MS[Math.min(plan.step++, CARD_READ_RETRY_MS.length - 1)]!;
    }
    const rest = [...this.once.values(), ...[...this.wanted.values()].map(({ at }) => at)];
    if (rest.length) timers.set('cards', Math.max(Math.min(...rest), now + READ_CARDS_GAP_MS));
  }

  debug(): unknown {
    return {
      pinned: this.pins.size,
      approved: [...this.approved],
      clicks: this.clicks.size,
      held: this.held.length,
      wanted: this.wanted.size,
      once: this.once.size,
      requests: this.request,
    };
  }

  /** Порядок проверок — §3.1; карточка с моим `hid` отвергается так же: запись списка обязана называть одну строку. */
  private judge(member: Member, helloId: HelloId, hid: Hid): { verdict: Verdict; victim: Member | null } {
    const { roster, config } = this.ctx;
    const no = (verdict: Verdict) => ({ verdict, victim: null });
    if (member === config.me) return no('self');
    const pin = this.pins.get(member);
    if (pin?.helloId === helloId) return no('same');
    if (roster.gone(member)) return no('gone');
    const known = roster.cardOf(member);
    if (pin || (known && known.helloId !== helloId)) return no('conflict');
    const owner = this.hids.get(hid) ?? roster.ownerOf(hid) ?? member;
    if (owner !== member || hid === config.hid) return no('conflict');
    if (this.pins.size < PINNED_MAX) return no('pin');
    const victim = this.victim(member);
    return victim === null ? no('full') : { verdict: 'pin', victim };
  }

  /** Чья карточка уступит место при пределе (§3.1); получатель и строка внутри не уступают никогда. */
  private victim(member: Member): Member | null {
    const { roster } = this.ctx;
    let absent: Pinned | null = null;
    let first: Pinned | null = null;
    for (const pin of this.pins.values()) {
      if (roster.inside(pin.member) || this.ctx.isRecipient(pin.member)) continue;
      first ??= pin;
      if (pin.absentSince !== null && (absent === null || pin.absentSince < absent.absentSince!))
        absent = pin;
    }
    return (absent ?? (roster.inside(member) ? first : null))?.member ?? null;
  }

  private approve(helloId: HelloId): void {
    remember(this.approved, helloId);
  }

  /** Карточки чужой строки нет, а закрепить её было бы можно. */
  private missing(member: Member): boolean {
    return member !== this.ctx.config.me && !this.pins.has(member) && !this.ctx.roster.gone(member);
  }

  /** Кому карточка нужна (§3.1, «Карточка по требованию»): внутри, прислал `key`, по нему нажали «Впустить». */
  private sync(): void {
    const need = new Set<Member>([
      ...this.ctx.roster.insiders,
      ...this.held.map((one) => one.from),
      ...this.clicks,
    ]);
    for (const member of this.wanted.keys()) {
      if (!need.has(member) || !this.missing(member)) this.wanted.delete(member);
    }
    for (const member of need) {
      if (this.missing(member) && !this.wanted.has(member))
        this.wanted.set(member, { at: this.ctx.now, step: 0 });
    }
  }

  private takeHeld(member: Member): number[] {
    const ids = this.held.filter((one) => one.from === member).map((one) => one.id);
    if (ids.length) this.held = this.held.filter((one) => one.from !== member);
    return ids;
  }

  /** Отброшенные за `feed` уходят одним действием: разом может уйти и тысяча строк. */
  private drop(ids: number[]): void {
    this.dropped.push(...ids);
  }
}

/** Добавить в множество с пределом; лишним становится самое давнее. */
function remember(set: Set<string>, value: string): void {
  if (set.has(value)) return;
  set.add(value);
  if (set.size > APPROVED_MAX) set.delete(set.values().next().value!);
}
