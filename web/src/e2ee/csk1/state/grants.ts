import { RCP_MAX } from './constants';
import type { Pinned } from './cards';
import type { Context } from './machine';
import type { Hid, Member, Ms } from './types';

/**
 * Кому устройство выдаёт свой ключ (§6). Решает только оно само; ни одно поле снимка основанием не служит — сведения
 * сервера лишь необходимое условие, а у устройства без секрета ссылки ещё `was_here` и «беседа Telegram».
 *
 * Выдача липкая: попавший в `Rcp` остаётся там до своего ухода, даже если основание исчезло.
 */
export class Grants {
  /** Получатели — и миг, когда каждый им стал. */
  private readonly rcp = new Map<Member, Ms>();
  /** У строки устройства уже был хоть один получатель: основание **A** израсходовано навсегда. */
  private ever = false;

  constructor(private readonly ctx: Context) {}

  has(member: Member): boolean {
    return this.rcp.has(member);
  }

  get size(): number {
    return this.rcp.size;
  }

  members(): IterableIterator<Member> {
    return this.rcp.keys();
  }

  /** Получатели по возрастанию номера строки. */
  list(): Member[] {
    return [...this.rcp.keys()].sort();
  }

  /** Когда кто стал получателем. */
  entries(): IterableIterator<[Member, Ms]> {
    return this.rcp.entries();
  }

  /** Получатель ушёл — единственный выход из `Rcp` (§6 п. 4). */
  leave(member: Member): boolean {
    return this.rcp.delete(member);
  }

  /**
   * Пересчитать основания до неподвижной точки (§6 п. 5): принятый тем же проходом поручитель приводит своих.
   * Кандидаты перебираются по возрастанию номера, поэтому итог не зависит от порядка входов.
   */
  recompute(): void {
    const waiting = this.candidates();
    if (!waiting.length) return;
    const vouched = this.vouched();
    for (let moved = true; moved;) {
      moved = false;
      for (const card of waiting) {
        if (this.rcp.size >= RCP_MAX) return;
        if (this.rcp.has(card.member) || !this.based(card, vouched)) continue;
        this.rcp.set(card.member, this.ctx.now);
        this.ever = true;
        this.vouch(card.member, vouched);
        moved = true;
        this.ctx.joined(card.member);
      }
    }
  }

  /** Кандидаты, у которых основания нет: о них спрашивают человека. */
  ask(): Member[] {
    const waiting = this.candidates();
    if (!waiting.length) return [];
    const vouched = this.vouched();
    return waiting.filter((card) => !this.based(card, vouched)).map(({ member }) => member);
  }

  /** Кандидат, у которого основания нет (§9.2, ветка подсказок). */
  isAsking(member: Member): boolean {
    const card = this.ctx.cards.get(member);
    return card !== null && this.isCandidate(card) && !this.based(card, this.vouched());
  }

  /**
   * Слово о ком-то ещё в пути (§7.4, «Чат»): кандидат был здесь до меня, основания у него нет, а от получателя, чей список
   * основанием бы стал, опоры я ещё не принял. Опоры дали все — кто остался без основания, тот и правда ждёт у двери.
   */
  get awaitsWord(): boolean {
    const { roster, receiver } = this.ctx;
    if (!this.candidates().some(({ member }) => roster.wasHere(member))) return false;
    return [...this.rcp.keys()].some(
      (member) => roster.inside(member) && !receiver.hasBase(member) && this.mayVouch(member),
    );
  }

  debug(): unknown {
    return { rcp: this.list(), ever: this.ever };
  }

  private candidates(): Pinned[] {
    if (this.rcp.size >= RCP_MAX) return [];
    const found = [...this.ctx.cards.all()].filter((card) => this.isCandidate(card));
    return found.sort((a, b) => (a.member < b.member ? -1 : 1));
  }

  /** Внутри, карточка закреплена, не уходил, ещё не получатель и впервые увиден до переполнения памяти. */
  private isCandidate({ member }: Pinned): boolean {
    const { roster } = this.ctx;
    return (
      this.rcp.size < RCP_MAX &&
      roster.inside(member) &&
      !roster.gone(member) &&
      roster.known(member) &&
      !this.rcp.has(member)
    );
  }

  /** Есть ли основание; `vouched` — записи списков, за которые поручились. */
  private based(card: Pinned, vouched: ReadonlySet<Hid>): boolean {
    const { config, cards, roster, receiver } = this.ctx;
    // C — клик человека по этой самой карточке; V и V′ — поручительство.
    if (cards.isApproved(card.helloId) || vouched.has(card.hid)) return true;
    // L — ссылка. Беседу Telegram устройство со ссылкой основанием не считает никогда (§6 п. 2).
    if (config.hasLink) return card.linked;
    // A — якорь: первый, кто был во встрече до меня и выдал ключ мне. O — беседа Telegram.
    const anchor = !this.ever && roster.wasHere(card.member) && receiver.hasBase(card.member);
    return anchor || roster.telegram;
  }

  private vouched(): Set<Hid> {
    const vouched = new Set<Hid>();
    for (const member of this.rcp.keys()) this.vouch(member, vouched);
    return vouched;
  }

  /**
   * Может ли получатель быть поручителем. У устройства со ссылкой — только тот, кого оно само проверило ссылкой (§6 п. 3,
   * инвариант 10): впущенный кликом другого гостя не приведёт.
   */
  private mayVouch(member: Member): boolean {
    const { config, cards } = this.ctx;
    return !config.hasLink || cards.get(member)?.linked === true;
  }

  /** Записи списка поручителя. */
  private vouch(member: Member, vouched: Set<Hid>): void {
    if (!this.mayVouch(member)) return;
    for (const hid of this.ctx.receiver.listOf(member)) vouched.add(hid);
  }
}
