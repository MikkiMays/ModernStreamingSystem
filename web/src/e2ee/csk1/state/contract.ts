import { DERIVE_MAX, LEAVE_MS, LIST_MAX, READ_CARDS_MAX, SWITCH_LIMIT_MS } from './constants';
import type { Config, Effect, Hid, HelloId, Input, Member, Ms, View } from './types';

type Post = Extract<Effect, { type: 'post.key' }>;

/** Нарушенное обязательство: номер (`O1` … `O10`, как в договоре модуля) и что именно не сошлось. */
export interface Violation {
  rule: string;
  detail: string;
}

/** Действия, которых в одном `feed` бывает не больше одного (О8). */
const SINGLE = ['post.again', 'read.snapshot', 'read.cards', 'post.need', 'rejoin'] as const;
/** Что вправе выйти в самой остановке после запрета публикации (О7). */
const CLOSING = new Set<Effect['type']>(['publish', 'send.expire', 'receive.remove', 'metric', 'view']);

/**
 * Проверка обязательств модуля перед оболочкой по потоку входов и действий.
 *
 * Своё состояние она ведёт только из того, что видит оболочка, — входов, действий и `View`, — поэтому годится и
 * тестам модуля, и малой модели встречи (`sim/`). Уходы она считает по снимкам сама: слову модуля о том, кто ушёл,
 * проверка верить не вправе.
 */
export class ContractChecker {
  private readonly hids = new Map<HelloId, Hid>();
  private readonly pinned = new Map<Member, Hid>();
  private readonly secrets = new Map<string, number>();
  private readonly keys = new Map<string, { silentAt: Ms | null; dropAt: Ms | null }>();
  private post: Post | null = null;
  private active = 0;
  /** Построенное до последнего запуска воркера: ему этого уже не отдают. */
  private floor = 0;
  /** Снимки: номер последнего принятого и когда кончается секунда строки, которой нет внутри (`null` — она внутри). */
  private seq = -Infinity;
  private readonly rows = new Map<Member, Ms | null>();
  /** Чья это запись списка: помнится и после открепления карточки. */
  private readonly owners = new Map<Hid, Member>();
  /** Построенные поколения, которыми ещё можно шифровать: кто их знает и с какого мига воркер ими не шифрует. */
  private readonly generations = new Map<number, { list: Hid[]; until: Ms }>();
  private wall: Ms = -Infinity;
  private stopped = false;
  /** Ключи, о которых воркеру уже сказано в этом вызове. */
  private readonly touched = new Set<string>();
  private found: Violation[] = [];

  constructor(private readonly config: Config) {}

  /** Вызывается после каждого `feed` с его входом, действиями и новым `View`. */
  step(input: Input, effects: Effect[], view: View): Violation[] {
    this.found = [];
    this.touched.clear();
    if (input?.type === 'card' && input.card) this.hids.set(input.card.helloId, input.card.hid);
    if (this.stopped && effects.length) this.no('O7', `${effects.length} effects after the end`);
    if (Number.isFinite(input?.at)) this.wall = Math.max(this.wall, input.at);
    if (input?.type === 'snapshot') this.snapshot(input);
    if (input?.type === 'worker' && input.event?.kind === 'started') this.floor = this.post?.g ?? 0;

    const over = view.phase === 'ended' || view.phase === 'failed';
    const now = new Set(view.rcp);
    let closing = false;
    for (const effect of effects) {
      if (closing && !CLOSING.has(effect.type)) this.no('O7', `${effect.type} while closing`);
      if (effect.type === 'publish' && !effect.allowed) closing = true;
      // Вызов опоздал — а решает модуль, зная его миг: ушедшему к этому мигу не достаётся ничего.
      this.effect(effect, input, (member) => !this.gone(member) && (over || now.has(member)));
    }
    if (effects.some(({ type }) => type === 'rejoin') && !(over && closing))
      this.no('O7', 'a return without the end');
    for (const type of SINGLE) {
      const count = effects.filter((effect) => effect.type === type).length;
      if (count > 1) this.no('O8', `${type} came out ${count} times`);
    }
    if (over && !this.stopped && !closing) this.no('O7', 'the end without a publish ban');
    if (!over) this.limits();
    this.stopped ||= over;
    return this.found;
  }

  private effect(effect: Effect, input: Input, recipient: (member: Member) => boolean): void {
    switch (effect.type) {
      case 'card.pin': {
        const hid = this.hids.get(effect.helloId);
        if (hid !== undefined) {
          this.pinned.set(effect.member, hid);
          this.owners.set(hid, effect.member);
        }
        return;
      }
      case 'card.unpin':
        this.pinned.delete(effect.member);
        return;
      case 'post.key':
        this.generation(effect);
        this.boxes(effect, recipient);
        this.post = effect;
        this.generations.set(effect.g, { list: effect.list, until: Infinity });
        return;
      case 'post.again':
        if (this.post?.id !== effect.id || !this.post.list.length)
          this.no('O3', `again ${effect.id}, last ${this.post?.id}`);
        return;
      case 'post.reissue':
        if (this.post?.g !== effect.g || !this.post.list.length)
          return this.no('O3', `reissue of ${effect.g}, last ${this.post?.g}`);
        return this.recipient(effect.to, this.post.list, recipient);
      case 'send.use':
        if (effect.g <= this.active || effect.g > (this.post?.g ?? 0))
          this.no('O4', `use ${effect.g} after ${this.active}, built ${this.post?.g}`);
        if (effect.g <= this.floor) this.no('O4', `use ${effect.g}, built before the worker started`);
        this.active = Math.max(this.active, effect.g);
        for (const g of this.generations.keys()) if (g < this.active) this.generations.delete(g);
        return;
      case 'send.expire':
        if (effect.upTo > (this.post?.g ?? 0))
          this.no('O4', `expire up to ${effect.upTo}, built ${this.post?.g}`);
        for (const [g, one] of this.generations)
          if (g <= effect.upTo) one.until = Math.min(one.until, effect.at);
        return;
      case 'secret.keep': {
        const { from, g, run } = effect;
        if (from === this.config.me) this.no('O5', `own secret ${g}: the shell keeps it itself`);
        const box = input.type === 'key' && input.box === 'opened';
        if (!box || input.from !== from || input.g !== g || input.run !== run)
          this.no('O5', `keep ${from} ${g}/${run} without its box`);
        this.secrets.set(slot(from, g), run);
        return;
      }
      case 'secret.derive': {
        const { from, base, g, run } = effect;
        if (from === this.config.me) this.no('O5', `own secret ${g}: the shell derives it itself`);
        if (this.secrets.get(slot(from, base)) !== run)
          this.no('O5', `derive ${from} ${g}/${run} from ${base}: no such secret in the run`);
        if (g <= base || g - base > DERIVE_MAX) this.no('O5', `derive ${from} ${g} from ${base}`);
        this.secrets.set(slot(from, g), run);
        return;
      }
      case 'secret.drop':
        if (effect.from === this.config.me)
          this.no('O5', `own secret ${effect.g}: the shell wipes it itself`);
        if (this.keys.has(slot(effect.from, effect.g)))
          this.no('O6', `secret ${effect.from} ${effect.g} dropped under a standing key`);
        this.secrets.delete(slot(effect.from, effect.g));
        return;
      case 'receive.set':
        return this.receive(effect, recipient);
      case 'receive.remove':
        if (!this.keys.delete(slot(effect.from, effect.g)))
          this.no('O6', `key ${effect.from} ${effect.g} removed, but it was not there`);
        return;
      case 'read.cards': {
        const { members } = effect;
        if (!members.length || members.length > READ_CARDS_MAX || !ascending(members))
          this.no('O9', `${members.length} rows, sorted and unique: ${ascending(members)}`);
        if (members.includes(this.config.me)) this.no('O9', 'own row');
        return;
      }
      default:
    }
  }

  /** Снимок глазами самой проверки — по тем же правилам, что у модуля (§7.3): номер, строка внутри, секунда ухода. */
  private snapshot({ seq, rows }: Extract<Input, { type: 'snapshot' }>): void {
    if (!Array.isArray(rows) || !(seq >= this.seq)) return;
    this.seq = seq;
    const outside = new Set(rows.filter(({ inside }) => !inside).map(({ member }) => member));
    const inside = new Set(rows.map(({ member }) => member).filter((member) => !outside.has(member)));
    for (const member of inside) if (!this.gone(member)) this.rows.set(member, null);
    for (const [member, end] of this.rows)
      if (end === null && !inside.has(member)) this.rows.set(member, this.wall + LEAVE_MS);
  }

  /** Секунда ухода истекла к мигу этого вызова. */
  private gone(member: Member): boolean {
    return (this.rows.get(member) ?? Infinity) <= this.wall;
  }

  /**
   * О10: предел у воркера заранее. Всё, что может вывести строка, у которой секунда ухода идёт или истекла, перестаёт
   * шифровать не позже чем через 3 с после этой секунды — даже если странице больше не дадут ни мига. И обратно: пока
   * страница работает, шифратор не остаётся на поколении, чей предел прошёл.
   */
  private limits(): void {
    for (const [g, { list, until }] of this.generations) {
      for (const hid of list) {
        const end = this.rows.get(this.owners.get(hid) ?? '') ?? Infinity;
        if (until > end + SWITCH_LIMIT_MS)
          this.no('O10', `generation ${g} of ${hid} until ${until}, not ${end}`);
      }
      if (g === this.active && until <= this.wall) this.no('O10', `still on ${g}, whose limit was ${until}`);
    }
  }

  /** О1: номера подряд, продолженное — в том же отрезке и не теряет никого из списка. */
  private generation({ g, run, list, boxes }: Post): void {
    const last = this.post;
    if (g !== (last?.g ?? 0) + 1) this.no('O1', `generation ${g} after ${last?.g ?? 0}`);
    if (run < 1 || run > g) this.no('O1', `run ${run} of generation ${g}`);
    if (run < g) {
      if (run !== last?.run) this.no('O1', `continued run ${run} after ${last?.run}`);
      const lost = last?.list.filter((hid) => !list.includes(hid)) ?? [];
      if (lost.length) this.no('O1', `continued generation lost ${lost.join(', ')}`);
    }
    if (!ascending(list)) this.no('O1', 'the list is not sorted or repeats');
    if (list.length > LIST_MAX) this.no('O1', `${list.length} entries`);
    if (list.includes(this.config.hid)) this.no('O1', 'own entry in the list');
    if (!list.length && boxes.length) this.no('O1', 'boxes of an empty list');
  }

  /** О2: свежее поколение — пакет каждому из списка, продолженное — только новым в нём. */
  private boxes({ g, run, list, boxes }: Post, recipient: (member: Member) => boolean): void {
    if (!ascending(boxes)) this.no('O2', 'boxes are not sorted or repeat');
    for (const member of boxes) this.recipient(member, list, recipient);
    const before = run === g ? [] : (this.post?.list ?? []);
    const due = list.filter((hid) => !before.includes(hid));
    const given = new Set(boxes.map((member) => this.pinned.get(member)));
    if (given.size !== due.length || !due.every((hid) => given.has(hid)))
      this.no('O2', `boxes for ${boxes.length} rows, expected ${due.length}`);
  }

  private recipient(member: Member, list: Hid[], recipient: (member: Member) => boolean): void {
    const hid = this.pinned.get(member);
    if (hid === undefined) return this.no('O2', `${member} has no pinned card`);
    if (!list.includes(hid)) this.no('O2', `${member} is not in the list`);
    if (!recipient(member)) this.no('O2', `${member} is not a recipient`);
  }

  private receive(
    { from, g, silentAt, dropAt }: Extract<Effect, { type: 'receive.set' }>,
    recipient: (member: Member) => boolean,
  ): void {
    const key = slot(from, g);
    if (!this.secrets.has(key)) this.no('O6', `key ${key} without a secret`);
    if (!recipient(from)) this.no('O6', `key ${key} of a row that is not a recipient`);
    if (this.touched.has(key)) this.no('O6', `key ${key} set twice in one feed`);
    this.touched.add(key);
    const last = this.keys.get(key);
    if (last && last.dropAt !== null && (dropAt === null || dropAt > last.dropAt))
      this.no('O6', `key ${key} lives longer: ${last.dropAt} to ${dropAt}`);
    if (last && last.dropAt === dropAt && last.silentAt === silentAt)
      this.no('O6', `key ${key} set again without a change`);
    this.keys.set(key, { silentAt, dropAt });
  }

  private no(rule: string, detail: string): void {
    this.found.push({ rule, detail });
  }
}

function slot(from: Member, g: number): string {
  return `${from} ${g}`;
}

/** Строго по возрастанию — значит, и без повторов. */
function ascending(items: string[]): boolean {
  return items.every((item, index) => index === 0 || items[index - 1]! < item);
}
