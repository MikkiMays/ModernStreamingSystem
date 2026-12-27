import { PINNED_MAX, TERMS_MAX, TERMS_TOTAL_MAX } from './constants';
import type { Hid, Member, Ms } from './types';

/**
 * Сроки нечистых записей (§8.3): с какого мига запись списка отправителя нечиста.
 *
 * Срок принадлежит паре (отправитель, запись) и живёт до конца загрузки страницы: ни новое тело, ни новый отрезок, ни
 * забытая карточка его не начинают заново. Убирает его одно — запись стала чистой. У ушедшей строки свой срок, миг её
 * ухода, и помнит его память о строках (`roster.ts`), а не эта таблица.
 */
export class Terms {
  private readonly bySender = new Map<Member, Map<Hid, Ms>>();
  private readonly byHid = new Map<Hid, Set<Member>>();
  private pairs = 0;
  /**
   * Чьи записи однажды не поместились (`full` — ничьи не помещаются). Освободившееся место им уже не даётся: запись,
   * сразу признанная нечистой, получила бы срок «с этого мига» — то есть пять секунд заново.
   */
  private readonly crowded = new Set<Member>();
  private full = false;

  get(sender: Member, hid: Hid): Ms | null {
    return this.bySender.get(sender)?.get(hid) ?? null;
  }

  /** Запись нечиста хотя бы у одного отправителя. */
  has(hid: Hid): boolean {
    return this.byHid.has(hid);
  }

  /** Завести срок; `false` — места нет. */
  add(sender: Member, hid: Hid, at: Ms): boolean {
    const own = this.bySender.get(sender) ?? new Map<Hid, Ms>();
    if (this.pairs >= TERMS_TOTAL_MAX || this.crowded.size >= PINNED_MAX) this.full = true;
    if (own.size >= TERMS_MAX) this.crowded.add(sender);
    if (this.full || this.crowded.has(sender)) return false;
    own.set(hid, at);
    this.bySender.set(sender, own);
    const senders = this.byHid.get(hid) ?? new Set<Member>();
    this.byHid.set(hid, senders.add(sender));
    this.pairs++;
    return true;
  }

  /** Запись стала чистой или записью ушедшей строки: прежний её срок больше ничего не значит. */
  clear(hid: Hid): void {
    for (const sender of this.byHid.get(hid) ?? []) {
      const own = this.bySender.get(sender)!;
      own.delete(hid);
      if (!own.size) this.bySender.delete(sender);
      this.pairs--;
    }
    this.byHid.delete(hid);
  }

  /** Отправитель ушёл навсегда: его ключи больше не применяются. */
  forget(sender: Member): void {
    for (const hid of this.bySender.get(sender)?.keys() ?? []) {
      const senders = this.byHid.get(hid)!;
      senders.delete(sender);
      if (!senders.size) this.byHid.delete(hid);
      this.pairs--;
    }
    this.bySender.delete(sender);
    this.crowded.delete(sender);
  }

  debug(): unknown {
    return { pairs: this.pairs, senders: this.bySender.size, crowded: this.crowded.size, full: this.full };
  }
}
