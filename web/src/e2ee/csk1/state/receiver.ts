import {
  DERIVE_MAX,
  LIST_MAX,
  OLD_CONTINUED_MAX_MS,
  OLD_CONTINUED_MS,
  OLD_FRESH_MAX_MS,
  OLD_FRESH_MS,
  REREAD_FOR_MS,
  REREAD_MS,
  SECRETS_MAX,
  UNCLEAN_MS,
  UNLISTED_MS,
  WARNINGS_MAX,
} from './constants';
import type { Context } from './machine';
import { Terms } from './terms';
import type { Hid, Input, Member, Ms, View } from './types';

type Key = Extract<Input, { type: 'key' }>;
type Warning = View['warnings'][number];
type Reason = Warning['reason'];

/** Живой секрет поколения (§8.1). */
interface Secret {
  run: number;
  /** Когда ключа не станет; `null` — срока нет. Только приближается. */
  dropAt: Ms | null;
  /** Ключом уже открыт кадр: считается первый раз. */
  opened: boolean;
  /** Воркер отключил ключ по пределу неудачных проверок (§12). */
  exhausted: boolean;
  /** Сроки, с которыми ключ стоит у воркера; `null` — не стоит. К концу `feed` стоят все живые ключи получателей. */
  set: { silentAt: Ms | null; dropAt: Ms | null } | null;
}

/** Отрезок отправителя: список его последнего принятого тела и молчание его ключей (§8.3). */
interface Run {
  list: Hid[];
  silentAt: Ms | null;
  /** Чем вызван самый ранний срок. */
  reason: Reason;
  /** Молчание уже объявлено: метрика и чтения — раз на случай. */
  announced: boolean;
  /** Нечистая запись, которой не нашлось места среди сроков, замечена в этот миг. */
  crowdedAt: Ms | null;
  /** О такой записи снимок уже спрошен. */
  asked: boolean;
}

/** Что устройство хранит об отправителе (§8.1). */
interface Sender {
  /** Номер последнего принятого тела, его отпечаток и отрезок. */
  sg: number;
  hash: string;
  run: number;
  secrets: Map<number, Secret>;
  /** Отрезки с живыми секретами и отрезок последнего тела. */
  runs: Map<number, Run>;
  /** Поколение, секрета которого не вышло получить: пакет не открылся или вывести не из чего; 0 — такого нет. */
  missing: number;
  /** Наибольшее поколение, чей ключ отключён воркером (§12). */
  exhausted: number;
  /** Есть записи, нечистые не из-за ухода: снимок ещё может их объяснить. */
  puzzled: boolean;
  /** Записи списка последнего тела, нечистые дольше 5 с. */
  late: Warning[];
}

/** Запись списка: чиста, ушедшей строки (со своим сроком), строки, у которой идёт секунда ухода, или иная нечистая. */
type Entry = 'clean' | { goneAt: Ms } | 'leaving' | 'unknown' | 'outside';

/** Приём чужих поколений: принятие тела, жизнь ключей и чистый список (§8). */
export class Receiver {
  private readonly senders = new Map<Member, Sender>();
  private readonly terms = new Terms();
  /** Чьи отрезки пересчитать (`null` — все); `all` — переменились строки или карточки, и пересчитать надо всех. */
  private readonly dirty = new Map<Member, Set<number> | null>();
  private all = false;
  /** Чьи ключи сверить с воркером в конце `feed`. */
  private readonly untold = new Set<Member>();
  /** До какого мига перечитывается снимок из-за незнакомых записей; `null` — таких не было. */
  private rereadUntil: Ms | null = null;
  /** Собранные предупреждения; `null` — что-то переменилось, и собрать их надо заново. */
  private collected: { shown: Warning[]; more: number } | null = null;
  /** Устройство приняло хотя бы одну опору за свою жизнь (§9.4). */
  everBased = false;

  constructor(private readonly ctx: Context) {}

  /** От строки принято хотя бы одно сообщение `key` (§6, `base`) — значит, и её пакет для меня открылся. */
  hasBase(member: Member): boolean {
    return this.senders.has(member);
  }

  /** Номер последнего принятого тела; 0 — опоры нет. */
  accepted(member: Member): number {
    return this.senders.get(member)?.sg ?? 0;
  }

  /** Список из последнего принятого тела (§6, `list`). */
  listOf(member: Member): readonly Hid[] {
    const sender = this.senders.get(member);
    return sender?.runs.get(sender.run)?.list ?? [];
  }

  /** Наибольшее поколение, секрет которого есть; 0 — нет ни одного. */
  newest(member: Member): number {
    let newest = 0;
    for (const g of this.senders.get(member)?.secrets.keys() ?? []) if (g > newest) newest = g;
    return newest;
  }

  /** Есть **живой** ключ (§9.4): срок его не вышел; умолкший и отключённый — тоже живы. */
  alive(member: Member): boolean {
    return this.newest(member) > 0;
  }

  /** Есть **работающий** ключ получателя (§9.4) — любой или с этим номером: не молчит и не отключён. */
  works(member: Member, kid?: number): boolean {
    const sender = this.senders.get(member);
    if (!sender) return false;
    for (const [g, secret] of sender.secrets) {
      if (kid !== undefined && g % 256 !== kid) continue;
      if (!secret.exhausted && !this.isSilent(sender, secret)) return true;
    }
    return false;
  }

  /** Самый новый ключ отключён воркером, и новее его нет: нужен свежий (§9.3). */
  isExhausted(member: Member): boolean {
    const exhausted = this.senders.get(member)?.exhausted ?? 0;
    return exhausted > 0 && this.newest(member) <= exhausted;
  }

  /** Поводы просить ключ, которые видны по принятому (§9.3); у каждого поколения повод свой. */
  troubles(member: Member): string[] {
    const sender = this.senders.get(member);
    if (!sender) return [];
    const troubles: string[] = [];
    if (sender.missing) troubles.push(`missing:${sender.missing}`);
    if (!this.listOf(member).includes(this.ctx.config.hid)) troubles.push('unlisted');
    if (this.isExhausted(member)) troubles.push(`exhausted:${sender.exhausted}`);
    // Умолк отрезок самого нового ключа: прежний отрезок, умолкший у исправного отправителя, просьбы не стоит.
    const newest = sender.secrets.get(this.newest(member));
    if (newest && this.isSilent(sender, newest)) troubles.push('silent');
    return troubles;
  }

  /**
   * Записи, нечистые дольше 5 с, у получателей моего ключа (инвариант 12): первые `WARNINGS_MAX` по отправителю и
   * записи. Собираются, когда их спросили, — раз на вызов, а не на каждый срок: сроков у опоздавшей страницы тысячи.
   */
  get warnings(): { shown: Warning[]; more: number } {
    if (!this.collected) {
      const heard = [...this.senders].filter(([member]) => this.ctx.isRecipient(member));
      const late = sorted(heard.flatMap(([, sender]) => sender.late));
      this.collected = { shown: late.slice(0, WARNINGS_MAX), more: Math.max(0, late.length - WARNINGS_MAX) };
    }
    return this.collected;
  }

  /** Принять сообщение `key` (§8.2). Чужое сообщение никогда не меняет ключей, которыми шифрует само устройство. */
  accept(key: Key): void {
    const { config, roster, cards, now } = this.ctx;
    const { from, g, run, hash } = key;
    if (from === config.me || roster.gone(from)) return;
    const card = cards.get(from);
    if (card?.helloId !== key.helloId) return this.ctx.metric('sig_card');
    if (g < 1 || run < 1 || run > g || !wellListed(key.list, card.hid)) return this.ctx.metric('bad_input');

    // Пакет при моём `hid` вне списка не считается пакетом, что бы ни прислала оболочка (§8.2, 5в).
    const mine = key.list.includes(config.hid);
    const box = mine ? key.box : 'absent';
    let sender = this.senders.get(from);
    // Опора: первое принятое тело обязано числить меня и нести открывшийся пакет (§8.2).
    if (!sender && box !== 'opened') return this.ctx.metric('no_base');
    if (sender && g < sender.sg) return this.ctx.metric('stale');
    if (sender && g === sender.sg) {
      if (hash !== sender.hash || run !== sender.run) return this.ctx.metric('equivocation');
      // Повторная выдача: пакет нужен, только если секрета ещё нет.
      if (box !== 'absent' && !sender.secrets.has(g)) this.open(from, sender, key);
      return;
    }

    sender ??= {
      sg: 0,
      hash,
      run,
      secrets: new Map(),
      runs: new Map(),
      missing: 0,
      exhausted: 0,
      puzzled: false,
      late: [],
    };
    this.senders.set(from, sender);
    this.everBased = true;
    Object.assign(sender, { sg: g, hash, run });
    const known = sender.runs.get(run);
    if (known) known.list = key.list;
    else
      sender.runs.set(run, {
        list: key.list,
        silentAt: null,
        reason: 'unknown',
        announced: false,
        crowdedAt: null,
        asked: false,
      });
    this.forgetRuns(from, sender);
    this.touch(from);
    this.ctx.listAccepted();

    if (!mine) this.limit(from, sender, () => now + UNLISTED_MS);
    else if (box !== 'absent') this.open(from, sender, key);
    else this.derive(from, sender, key);
  }

  /** Первый кадр, открытый ключом `g` (§8.3): прежним ключам осталось недолго. */
  onFirstOpen(member: Member, g: number, openedAt: Ms): void {
    const sender = this.senders.get(member);
    const secret = sender?.secrets.get(g);
    if (!sender || !secret || secret.opened) return;
    secret.opened = true;
    const at = Math.min(openedAt, this.ctx.now);
    this.replace(member, sender, g, at + OLD_FRESH_MS, at + OLD_CONTINUED_MS);
  }

  /** Воркер отключил ключ (§12). Секрет жив: следующее поколение отрезка из него выводится. */
  onExhausted(member: Member, g: number): void {
    const sender = this.senders.get(member);
    const secret = sender?.secrets.get(g);
    if (!sender || !secret) return;
    secret.exhausted = true;
    sender.exhausted = Math.max(sender.exhausted, g);
    this.touch(member);
  }

  /** Срок ключа вышел. */
  expire(member: Member, g: number): void {
    const sender = this.senders.get(member);
    if (sender?.secrets.has(g)) this.drop(member, sender, g);
  }

  /** Забыть отправителя. Сроки его записей это переживают (§8.3): карточка может вернуться. */
  forget(member: Member): void {
    const sender = this.senders.get(member);
    if (!sender) return;
    for (const g of [...sender.secrets.keys()].sort((a, b) => a - b)) this.drop(member, sender, g);
    for (const run of sender.runs.keys()) this.ctx.timers.clear(`silent:${run}:${member}`);
    this.senders.delete(member);
    this.collected = null;
  }

  /**
   * Строка ушла (§7.3): её ключей больше нет, а срок её записи в чужих списках — миг ухода. Переменилась одна запись,
   * и пересчитать надо только отрезки, где она есть: уходов у опоздавшей страницы бывает много сразу.
   */
  onDeparted(member: Member): void {
    this.forget(member);
    this.ctx.heal.touch(member);
    this.terms.forget(member);
    const card = this.ctx.roster.cardOf(member);
    if (!card) return;
    this.terms.clear(card.hid);
    for (const [other, { runs }] of this.senders) {
      for (const [number, { list }] of runs) if (list.includes(card.hid)) this.touchRun(other, number);
    }
  }

  /** Пересчитать сроки ключей строки; без неё — всех: переменились строки или карточки. */
  touch(member?: Member): void {
    if (member === undefined) this.all = true;
    else this.dirty.set(member, null);
  }

  /** Пересчитать один отрезок: у записи вышел срок чистоты, или она стала записью ушедшей строки. */
  touchRun(member: Member, run: number): void {
    const runs = this.dirty.get(member);
    if (runs === undefined) this.dirty.set(member, new Set([run]));
    else runs?.add(run);
  }

  /** Секунда перечитывания снимка: пока есть что прояснять и окно не кончилось. */
  reread(): void {
    const { timers, wall } = this.ctx;
    if (this.rereadUntil === null || wall > this.rereadUntil) return;
    if (![...this.senders.values()].some(({ puzzled }) => puzzled)) return;
    this.ctx.readSnapshot();
    if (wall + REREAD_MS <= this.rereadUntil) timers.set('reread', wall + REREAD_MS);
  }

  /** Пересчитать чистоту списков, сроки ключей и предупреждения (§8.3). */
  refresh(): void {
    if (!this.all && !this.dirty.size) return;
    const { cards, roster } = this.ctx;
    if (this.all) {
      for (const { member, hid } of cards.all()) {
        if (this.terms.has(hid) && roster.inside(member) && !roster.gone(member)) this.terms.clear(hid);
      }
    }
    if (this.all) {
      this.ctx.heal.touch();
      for (const member of this.senders.keys()) this.dirty.set(member, null);
    }
    const entries = new Map<Hid, Entry>();
    for (const [member, runs] of this.dirty) {
      if (!this.all) this.ctx.heal.touch(member);
      const sender = this.senders.get(member);
      if (!sender) continue;
      for (const [number, run] of sender.runs)
        if (!runs || runs.has(number)) this.judge(member, sender, number, run, entries);
      this.untold.add(member);
    }
    this.all = false;
    this.dirty.clear();
    this.collected = null;
  }

  /**
   * Конец `feed`: поставить воркеру живые ключи получателей и сменить сроки тем, у кого они переменились (§6 п. 6,
   * §12). О каждом ключе — один раз и с последними сроками: у опоздавшей страницы они меняются на каждом шагу, а
   * поставленный и снятый в одном вызове ключ воркеру и вовсе ни к чему.
   */
  flush(): void {
    for (const member of [...this.untold].sort()) {
      const sender = this.senders.get(member);
      if (sender && this.ctx.isRecipient(member)) this.install(member, sender);
    }
    this.untold.clear();
  }

  /** Конец работы: ключей приёма у воркера не остаётся. */
  close(): void {
    for (const [member, sender] of this.senders) {
      for (const [g, secret] of sender.secrets) {
        if (secret.set) this.ctx.emit({ type: 'receive.remove', from: member, g });
        secret.set = null;
      }
    }
    this.collected = null;
  }

  debug(): unknown {
    const secrets = [...this.senders.values()].reduce((sum, sender) => sum + sender.secrets.size, 0);
    return { senders: this.senders.size, secrets, terms: this.terms.debug(), rereadUntil: this.rereadUntil };
  }

  private isSilent(sender: Sender, secret: Secret): boolean {
    const silentAt = sender.runs.get(secret.run)?.silentAt ?? null;
    return silentAt !== null && silentAt <= this.ctx.now;
  }

  /** Пакет в подписанном теле (§8.2, 5а). */
  private open(from: Member, sender: Sender, { g, run, box }: Key): void {
    if (box !== 'opened') {
      sender.missing = g;
      this.touch(from);
      return this.ctx.metric('box_fail');
    }
    this.ctx.emit({ type: 'secret.keep', from, g, run });
    this.store(from, sender, g, run);
  }

  /**
   * Вывести вперёд из секрета того же отрезка (§8.2, 5б). Сверяется отрезок самого секрета: номера не меньше начала
   * отрезка мало — отправитель мог начать отрезок, пропущенный устройством.
   */
  private derive(from: Member, sender: Sender, { g, run }: Key): void {
    const bases = [...sender.secrets].filter(([h, secret]) => secret.run === run && h < g);
    const base = Math.max(0, ...bases.map(([h]) => h));
    if (!base || g - base > DERIVE_MAX) {
      sender.missing = g;
      return;
    }
    this.ctx.emit({ type: 'secret.derive', from, base, g, run });
    this.store(from, sender, g, run);
  }

  /** Поставить новый секрет и назначить сроки прежним (§8.3). */
  private store(member: Member, sender: Sender, g: number, run: number): void {
    const { now } = this.ctx;
    sender.secrets.set(g, { run, dropAt: null, opened: false, exhausted: false, set: null });
    if (g >= sender.missing) sender.missing = 0;
    this.replace(member, sender, g, now + OLD_FRESH_MAX_MS, now + OLD_CONTINUED_MAX_MS);
    if (sender.secrets.size > SECRETS_MAX) {
      this.drop(member, sender, Math.min(...sender.secrets.keys()));
      this.ctx.metric('secrets_cap');
    }
    this.touch(member);
  }

  /**
   * Срок ключам старше `g`. Ключам прежних отрезков — как при свежем поколении, даже если `g` продолженное: его
   * отрезок начался свежим, которого устройство могло и не видеть.
   */
  private replace(member: Member, sender: Sender, g: number, fresh: Ms, continued: Ms): void {
    const { run } = sender.secrets.get(g)!;
    this.limit(member, sender, (h, secret) => {
      if (h >= g) return null;
      return run === g || secret.run !== run ? fresh : continued;
    });
  }

  /** Приблизить сроки ключей; отодвинуть их нельзя. */
  private limit(member: Member, sender: Sender, limitOf: (g: number, secret: Secret) => Ms | null): void {
    for (const [g, secret] of sender.secrets) {
      const at = limitOf(g, secret);
      if (at === null || (secret.dropAt !== null && secret.dropAt <= at)) continue;
      secret.dropAt = at;
      this.ctx.timers.set(`drop:${g}:${member}`, at);
    }
    this.touch(member);
  }

  private drop(member: Member, sender: Sender, g: number): void {
    const secret = sender.secrets.get(g)!;
    if (secret.set) this.ctx.emit({ type: 'receive.remove', from: member, g });
    this.ctx.emit({ type: 'secret.drop', from: member, g });
    this.ctx.timers.clear(`drop:${g}:${member}`);
    sender.secrets.delete(g);
    this.forgetRuns(member, sender);
    // Чистота списков от секретов не зависит: пересчитать надо только поводы и плитку.
    this.ctx.heal.touch(member);
  }

  /** Отрезок без живых секретов списка больше не имеет — кроме отрезка последнего тела. */
  private forgetRuns(member: Member, sender: Sender): void {
    const live = new Set([sender.run, ...[...sender.secrets.values()].map(({ run }) => run)]);
    for (const run of sender.runs.keys()) {
      if (live.has(run)) continue;
      sender.runs.delete(run);
      this.ctx.timers.clear(`silent:${run}:${member}`);
    }
  }

  /**
   * Чистота одного списка: срок молчания — от самой ранней нечистой записи; наступил — молчание объявлено.
   *
   * Молчат ключи любого отрезка, а говорят — предупреждением, метрикой, чтением снимка — только о списке последнего
   * тела: прежние ключи живут чуть дольше срока чистоты, и отправитель, уже выдавший чистое поколение, ни при чём. О
   * строке, у которой идёт секунда ухода, снимок тоже не спрашивают: он о ней и сказал, а через секунду она или
   * вернётся, или уйдёт — и в обоих случаях запись объяснится сама.
   *
   * Срок заводится только молчанию отрезка да ещё первому, что наступит позже этого вызова: сроки, до которых вызов
   * дошёл и сам, прибавляют одни предупреждения, а их видно лишь в его конце. Иначе опоздавшая страница перебирала бы
   * весь список на каждую его запись.
   */
  private judge(member: Member, sender: Sender, number: number, run: Run, entries: Map<Hid, Entry>): void {
    const { now, wall, timers } = this.ctx;
    const last = number === sender.run;
    let next = Infinity;
    let crowded = false;
    run.silentAt = null;
    if (last) Object.assign(sender, { puzzled: false, late: [] });
    for (const hid of run.list) {
      const entry = entries.get(hid) ?? this.entry(hid);
      entries.set(hid, entry);
      if (entry === 'clean') continue;
      const gone = typeof entry === 'object';
      const puzzling = last && !gone && entry !== 'leaving';
      const term = gone ? entry.goneAt : this.notice(member, hid, run, puzzling);
      if (puzzling) sender.puzzled = true;
      if (term === null) crowded = true;
      const silentAt = term === null ? run.crowdedAt! : term + UNCLEAN_MS;
      const reason = gone ? 'departed' : entry === 'leaving' ? 'outside' : entry;
      if (run.silentAt === null || silentAt < run.silentAt) Object.assign(run, { silentAt, reason });
      if (silentAt > wall) next = Math.min(next, silentAt);
      else if (last) sender.late.push({ sender: member, hid, name: this.nameOf(hid), reason });
    }
    if (!crowded) Object.assign(run, { crowdedAt: null, asked: false });

    if (run.silentAt !== null && run.silentAt > now) next = run.silentAt;
    const key = `silent:${number}:${member}`;
    if (next < Infinity) timers.set(key, next);
    else timers.clear(key);
    const silent = run.silentAt !== null && run.silentAt <= now;
    if (!silent) run.announced = false;
    else if (last && !run.announced && this.ctx.isRecipient(member)) {
      run.announced = true;
      this.ctx.metric('list_unclean', run.reason);
      this.ctx.readSnapshot();
      this.ctx.cards.readOnce();
    }
  }

  private entry(hid: Hid): Entry {
    const { config, cards, roster } = this.ctx;
    if (hid === config.hid) return 'clean';
    const member = cards.ownerOf(hid) ?? roster.ownerOf(hid);
    if (member === null) return 'unknown';
    const goneAt = roster.goneAt(member);
    if (goneAt !== null) return { goneAt };
    if (roster.isLeaving(member)) return 'leaving';
    return cards.get(member)?.hid === hid && roster.inside(member) ? 'clean' : 'outside';
  }

  /**
   * Срок нечистой записи, которую уход не объясняет: миг, когда её заметили впервые. `null` — места среди сроков нет
   * или память об ушедших переполнена: такая запись нечиста дольше 5 с сразу (§8.3).
   */
  private notice(sender: Member, hid: Hid, run: Run, ask: boolean): Ms | null {
    const { roster, now } = this.ctx;
    const known = this.terms.get(sender, hid);
    if (known !== null) return known;
    const isNew = !this.terms.has(hid);
    if (!roster.overflow && this.terms.add(sender, hid, now)) {
      if (isNew && ask) this.puzzle();
      return now;
    }
    if (ask && !run.asked) {
      run.asked = true;
      this.puzzle();
    }
    run.crowdedAt ??= now;
    return null;
  }

  /** Незнакомая запись: перечитать снимок и карточки сразу, а снимок — ещё 30 с раз в секунду (§8.3). */
  private puzzle(): void {
    const { timers, wall } = this.ctx;
    this.ctx.readSnapshot();
    this.ctx.cards.readOnce();
    this.rereadUntil = wall + REREAD_FOR_MS;
    timers.set('reread', wall + REREAD_MS);
  }

  private install(member: Member, sender: Sender): void {
    for (const [g, secret] of sender.secrets) {
      const { silentAt } = sender.runs.get(secret.run)!;
      const { dropAt, set } = secret;
      if (set?.silentAt === silentAt && set.dropAt === dropAt) continue;
      secret.set = { silentAt, dropAt };
      this.ctx.emit({ type: 'receive.set', from: member, g, silentAt, dropAt });
    }
  }

  private nameOf(hid: Hid): string | null {
    const { cards, roster } = this.ctx;
    const member = cards.ownerOf(hid) ?? roster.ownerOf(hid);
    if (member === null) return null;
    return (cards.get(member) ?? roster.cardOf(member))?.name ?? null;
  }
}

/** Список по §5.1: не длиннее 64, строго по возрастанию, без `hid` самого отправителя. */
function wellListed(list: Hid[], own: Hid): boolean {
  if (list.length > LIST_MAX || list.includes(own)) return false;
  return list.every((hid, index) => index === 0 || list[index - 1]! < hid);
}

/** По отправителю и записи; повторов нет: список у отправителя один. */
function sorted(warnings: Warning[]): Warning[] {
  const slots = new Map(warnings.map((one) => [`${one.sender} ${one.hid}`, one]));
  return [...slots.keys()].sort().map((key) => slots.get(key)!);
}
