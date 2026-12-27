import { RCP_MAX } from './constants';
import type { Pinned } from './cards';
import type { Context } from './machine';
import type { Hid, Member } from './types';

/**
 * Кому устройство выдаёт свой ключ (§6). Решает только оно само; ни одно поле снимка основанием не служит — сведения
 * сервера лишь необходимое условие, а у устройства без секрета ссылки ещё `was_here` и «беседа Telegram».
 *
 * Выдача липкая: попавший в `Rcp` остаётся там до своего ухода, даже если основание исчезло.
 */
export class Grants {
  private readonly rcp = new Set<Member>();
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
    return this.rcp.values();
  }

  /** Получатели по возрастанию номера строки. */
  list(): Member[] {
    return [...this.rcp].sort();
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
        this.rcp.add(card.member);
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
    for (const member of this.rcp) this.vouch(member, vouched);
    return vouched;
  }

  /**
   * Записи списка поручителя. У устройства со ссылкой поручителем бывает только тот, кого оно само проверило ссылкой
   * (§6 п. 3, инвариант 10): впущенный кликом другого гостя не приведёт.
   */
  private vouch(member: Member, vouched: Set<Hid>): void {
    const { config, cards, receiver } = this.ctx;
    if (config.hasLink && !cards.get(member)?.linked) return;
    for (const hid of receiver.listOf(member)) vouched.add(hid);
  }
}
