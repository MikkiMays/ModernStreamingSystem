import { LEAVE_MS, MEMORY_MAX } from './constants';
import type { Context } from './machine';
import type { CardFact, Hid, HelloId, Input, Member, Ms } from './types';

/** Что устройство помнит о строке, которую видело внутри (§3.1, «Память об ушедших»). */
interface Seen {
  firstAt: Ms;
  /** Впервые увидена после переполнения памяти: получателем не станет (§6, условие кандидата). */
  late: boolean;
  /** Была внутри по первому снимку, где внутри своя строка (§6, `was_here`). */
  here: boolean;
  card: { helloId: HelloId; hid: Hid; name: string } | null;
  /** Миг увиденного ухода; `null` — не уходила. */
  goneAt: Ms | null;
  /** Ушедшая показана внутри снова: метрика об этом уже была. */
  shown: boolean;
}

/**
 * Кто внутри, кто ушёл и внутри ли сама строка устройства (§6, §7.3).
 *
 * Уход считается только по полученным снимкам: строка, которую устройство видело внутри, секунду подряд не внутри —
 * как бы ядро её ни показывало. Ушедшая не возвращается никогда: человек возвращается новой строкой.
 *
 * Цена логического времени: если страницу усыпили между снимком «строка не внутри» и снимком «снова внутри», который
 * пришёл до истечения секунды, первый `feed` после сна сначала исполнит срок — и строка уйдёт зря. Это безопасная
 * сторона: её плитка скажет «нужно переподключиться», а ключа она не получит.
 */
export class Roster {
  private seq: number | null = null;
  /** Строки последнего принятого снимка: внутри или нет. */
  private rows = new Map<Member, boolean>();
  /** Строки внутри, кроме своей, по возрастанию номера. */
  private inner: Member[] = [];
  /** В порядке первого появления внутри. */
  private readonly memory = new Map<Member, Seen>();
  private readonly hids = new Map<Hid, Member>();
  /** У кого идёт секунда ухода. */
  private readonly away = new Set<Member>();
  private wasInside = false;
  overflow = false;
  telegram = false;

  constructor(private readonly ctx: Context) {}

  /** Принять снимок (§7.3). Снимок с номером меньше принятого отбрасывается; с тем же — повторное чтение. */
  snapshot({ seq, rows, telegram }: Extract<Input, { type: 'snapshot' }>): void {
    if (this.seq !== null && seq < this.seq) return;
    const { me } = this.ctx.config;
    const next = new Map<Member, boolean>();
    // Строка, названная дважды по-разному, — не внутри: меньше выдач.
    for (const { member, inside } of rows) next.set(member, inside && next.get(member) !== false);

    const self = next.get(me) === true;
    // Своя строка была внутри и перестала — конец, и отсчёт уходов по такому снимку не ведётся (§7.3).
    if (this.wasInside && !self) return this.ctx.end();

    this.seq = seq;
    this.rows = next;
    this.telegram = telegram;
    this.inner = [...next.keys()].filter((member) => member !== me && next.get(member)).sort();
    this.remember();
    if (self && !this.wasInside) {
      this.wasInside = true;
      for (const member of this.inner) {
        const seen = this.memory.get(member);
        if (seen) seen.here = true;
      }
    }
    this.watch();
    this.ctx.snapshotTaken();
  }

  /** Секунда отсутствия истекла (§7.3): миг ухода — срок таймера, а не миг вызова. */
  leave(member: Member): void {
    const seen = this.memory.get(member);
    if (!seen || seen.goneAt !== null) return;
    seen.goneAt = this.ctx.now;
    this.away.delete(member);
    this.ctx.departed(member);
  }

  /** У кого идёт секунда ухода и когда она истечёт. */
  leaving(): { member: Member; at: Ms }[] {
    return [...this.away].map((member) => ({ member, at: this.ctx.timers.at(`leave:${member}`)! }));
  }

  /** Строки, которую видели внутри, нет в снимке, и её секунда ещё идёт. */
  isLeaving(member: Member): boolean {
    return this.away.has(member);
  }

  /** По последнему снимку человек во встрече (§6, `inside`). */
  inside(member: Member): boolean {
    return this.rows.get(member) === true;
  }

  /** Строка есть в последнем снимке — в любом состоянии. */
  present(member: Member): boolean {
    return this.rows.has(member);
  }

  /** Устройство видело уход строки (§6, `gone`). */
  gone(member: Member): boolean {
    return this.goneAt(member) !== null;
  }

  goneAt(member: Member): Ms | null {
    return this.memory.get(member)?.goneAt ?? null;
  }

  /** Строка впервые увидена внутри до переполнения памяти и из памяти не выпала (§6, условие кандидата). */
  known(member: Member): boolean {
    return this.memory.get(member)?.late === false;
  }

  /** Строка была внутри по первому снимку, где внутри я сам (§6, `was_here`). */
  wasHere(member: Member): boolean {
    return this.memory.get(member)?.here === true;
  }

  /** Карточка строки, виденной внутри: помнится и после открепления (§3.1). */
  cardOf(member: Member): { helloId: HelloId; hid: Hid; name: string } | null {
    return this.memory.get(member)?.card ?? null;
  }

  /** Строка из памяти, чья карточка с этим `hid`. */
  ownerOf(hid: Hid): Member | null {
    return this.hids.get(hid) ?? null;
  }

  recordCard({ member, helloId, hid, name }: CardFact): void {
    const seen = this.memory.get(member);
    if (!seen || seen.card) return;
    seen.card = { helloId, hid, name };
    this.hids.set(hid, member);
  }

  /** Своя строка внутри по последнему снимку (инвариант 17). */
  get selfInside(): boolean {
    return this.wasInside;
  }

  /** Строки внутри, кроме своей, по возрастанию номера. */
  get insiders(): readonly Member[] {
    return this.inner;
  }

  /** Все строки последнего снимка, в любом состоянии. */
  everyone(): IterableIterator<Member> {
    return this.rows.keys();
  }

  debug(): unknown {
    const gone = [...this.memory].filter(([, seen]) => seen.goneAt !== null);
    return {
      seq: this.seq,
      rows: this.rows.size,
      selfInside: this.wasInside,
      memory: this.memory.size,
      overflow: this.overflow,
      gone: Object.fromEntries(gone.map(([member, seen]) => [member, seen.goneAt])),
    };
  }

  /**
   * Запомнить строки, впервые увиденные внутри. Памяти не хватило — забывается самая давняя по появлению из ушедших;
   * строка, которая внутри или у которой идёт секунда ухода, не забывается никогда: её уход остался бы незамеченным.
   */
  private remember(): void {
    // За один снимок никто не уходит, поэтому пройденное начало памяти второй раз не смотрим.
    let oldest: Iterator<[Member, Seen]> | null = null;
    const forget = () => {
      oldest ??= this.memory[Symbol.iterator]();
      for (let next = oldest.next(); !next.done; next = oldest.next()) {
        const [member, seen] = next.value;
        if (seen.goneAt === null) continue;
        this.memory.delete(member);
        if (seen.card) this.hids.delete(seen.card.hid);
        return true;
      }
      return false;
    };
    for (const member of this.inner) {
      if (this.memory.has(member)) continue;
      if (this.memory.size >= MEMORY_MAX) {
        if (!this.overflow) this.ctx.metric('memory_overflow');
        // Строка, на которой память кончилась, уже «после переполнения»: осторожное чтение §3.1.
        this.overflow = true;
        if (!forget()) continue;
      }
      this.memory.set(member, {
        firstAt: this.ctx.now,
        late: this.overflow,
        here: false,
        card: null,
        goneAt: null,
        shown: false,
      });
      const card = this.ctx.cards.get(member);
      if (card) this.recordCard(card);
    }
  }

  /** Секунды ухода: начать у пропавших, снять у вернувшихся; ушедшая, показанная внутри, — метрика на появление. */
  private watch(): void {
    const { timers, now } = this.ctx;
    let missing = false;
    let returned = false;
    for (const [member, seen] of this.memory) {
      const inside = this.inside(member);
      if (seen.goneAt !== null) {
        if (inside && !seen.shown) this.ctx.metric('gone_shown');
        seen.shown = inside;
      } else if (inside) {
        if (!this.away.delete(member)) continue;
        timers.clear(`leave:${member}`);
        returned ||= this.ctx.isRecipient(member);
      } else if (!this.away.has(member)) {
        this.away.add(member);
        timers.set(`leave:${member}`, now + LEAVE_MS);
        missing ||= this.ctx.isRecipient(member);
      }
    }
    if (missing) this.ctx.missing(now + LEAVE_MS);
    if (returned) this.ctx.returned();
  }
}
