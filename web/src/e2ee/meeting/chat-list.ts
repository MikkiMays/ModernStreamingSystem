import type { Message } from '../../api/types';
import type { ChatRow } from '../../core/chat-view';
import { equal, type FileNote } from '../csk1';
import type { Member, Ms } from '../csk1/state';

/** Столько сообщений встречи хранит ядро; что старше — вытеснено и там. */
export const LIST_MAX = 1000;
/** Пришедшее при человеке стоит не меньше, какой бы срок ни назвало ядро: прочитанное не исчезает, пока его читают. */
const LIVE_MS: Ms = 600_000;

/** Место в переписке: время ядра, а в один миг — номер. */
export interface Place {
  readonly at: number;
  readonly id: string;
}

/**
 * Кусок переписки без пропусков: всё, что ядро хранит между двумя его строками, есть и здесь. `older` — с чего читать
 * дальше в прошлое; `null` — дальше ничего нет, `undefined` — ещё не спрашивали. `place` — где это «дальше» начинается:
 * строка, на которой кончилась страница, а стоять она может и посередине куска. Помнится место, а не сама строка: та
 * уходит по сроку и вытесняется.
 */
export interface Stretch {
  older: string | null | undefined;
  place?: Place;
}

/** Что карточка сказала об авторе: чья она (`helloId`), имя — `null`, если пустое, — и доказал ли он, что вошёл по ссылке. */
export interface Writer {
  hello: string;
  name: string | null;
  linked: boolean;
}

export interface Item {
  readonly id: string;
  /** Строка, от которой его принесло ядро. Чьё оно, у открытого говорит `by`. */
  readonly author: Member;
  /** Время ядра: когда сказано и до какого срока хранится. */
  readonly at: number;
  readonly until: number;
  /** А раньше этого мига, уже по часам страницы, строка не уходит. */
  readonly stays: Ms;
  /** Сказано при этом устройстве; прочее — история. */
  readonly live: boolean;
  /** Когда пришло и с какого мига ждёт ключа: у того, чьего автора впустили позже, это разные миги. */
  readonly came: Ms;
  since: Ms;
  stretch: Stretch;
  /** Пусто, как только больше не нужен. */
  envelope: string;
  state: 'waiting' | 'text' | 'file' | 'newer' | 'bad';
  text: string;
  /** Сообщение о файле — с его ключом: больше на странице его не держит ничто. */
  file: FileNote | null;
  /** Карточка, которой сообщение открыто, и номер у неё. `null` и `0` — не открыто: чьё оно, ещё не известно. */
  by: Writer | null;
  seq: number;
  /** Автор внутри, а этим устройством не впущен: строки не видно. */
  held: boolean;
  /** Открыть пробовали; ключ просили у участников; ответ ещё в пути; спрашивать больше некого. */
  tried: boolean;
  asked: boolean;
  asking: boolean;
  hopeless: boolean;
  row: ChatRow | null;
}

/** Не хватает `count` сообщений автора: между двумя его строками — или, если `before` нет, после последней. */
export interface Gap {
  author: Member;
  by: Writer;
  /** Последний номер перед дырой: с карточкой он её и называет. */
  after: number;
  count: number;
  before: Item | null;
}

/**
 * Сообщения встречи по порядку ядра (Р-204): что уже есть, что повтор и чего не хватает. Ключей и часов не знает.
 */
export class ChatList {
  /** От старых к новым. */
  readonly items: Item[] = [];
  /** `null` — было и убрано: второй раз такое не берут. */
  private readonly known = new Map<string, Item | null>();
  /** Номера, которые у карточки уже были, — и у тех строк, которых больше нет: срок вышел, а повтор остаётся повтором. */
  private readonly seen = new Map<string, Set<number>>();

  /** Место в списке — по времени ядра, а в один миг по номеру: так же раскладывает страницы и ядро. */
  add(message: Message, { live, now, stretch }: { live: boolean; now: Ms; stretch: Stretch }): Item | null {
    if (this.known.has(message.id)) return null;
    const item: Item = {
      ...{ id: message.id, author: message.participantId, at: message.createdAt, until: message.expiresAt },
      stays: live ? now + LIVE_MS : -Infinity,
      ...{
        live,
        came: now,
        since: now,
        stretch,
        envelope: message.text,
        state: 'waiting',
        text: '',
        file: null,
      },
      ...{ by: null, seq: 0 },
      ...{ held: false, tried: false, asked: false, asking: false, hopeless: false, row: null },
    };
    this.insert(item);
    return item;
  }

  /** Взять строки прежней встречи этой же страницы: ждать ключей им — заново. */
  restore(items: readonly Item[], now: Ms): void {
    for (const item of items) {
      this.insert({
        ...{ ...item, live: false, came: now, since: now },
        ...{ held: false, tried: false, asked: false, asking: false, hopeless: false },
      });
      if (item.by) this.seenBy(item.by).add(item.seq);
    }
  }

  private insert(item: Item): void {
    const { items } = this;
    let at = items.length;
    while (at > 0 && earlier(item, items[at - 1]!)) at--;
    items.splice(at, 0, item);
    this.known.set(item.id, item);
    if (items.length > LIST_MAX) this.known.delete(items.shift()!.id);
  }

  has(id: string): boolean {
    return this.known.has(id);
  }

  get(id: string): Item | null {
    return this.known.get(id) ?? null;
  }

  remove(item: Item): void {
    const at = this.items.indexOf(item);
    if (at < 0) return;
    this.items.splice(at, 1);
    this.known.set(item.id, null);
  }

  private seenBy({ hello }: Writer): Set<number> {
    let seen = this.seen.get(hello);
    if (!seen) this.seen.set(hello, (seen = new Set()));
    return seen;
  }

  /**
   * Сообщение открыто: содержание уже в строке, а номер и карточка — вот. То же самое под тем же номером — повтор, каким бы
   * ядро его ни назвало: остаётся то, что стоит раньше. `false` — повтор и есть это.
   *
   * Другое содержание под тем же номером — не повтор: автор мог не знать, что прежнее принято, и промолчать об одном из двух
   * нельзя. А когда под этим номером строк больше нет, сличить не с чем, и не остаётся ни одной.
   */
  number(item: Item, seq: number, by: Writer): boolean {
    const { state, text, file } = item;
    const same = this.items.filter((one) => one.by?.hello === by.hello && one.seq === seq);
    const twin = same.find((one) => one.state === state && one.text === text && sameFile(one.file, file));
    const seen = this.seenBy(by);
    if (twin ? earlier(twin, item) : !same.length && seen.has(seq)) {
      this.remove(item);
      return false;
    }
    if (twin) this.remove(twin);
    [item.seq, item.by] = [seq, by];
    seen.add(seq);
    return true;
  }

  // --- куски -----------------------------------------------------------------------------------------------------

  stretches(): Set<Stretch> {
    return new Set(this.items.map(({ stretch }) => stretch));
  }

  join(from: ReadonlySet<Stretch>, into: Stretch): void {
    for (const item of this.items) if (from.has(item.stretch)) item.stretch = into;
  }

  // --- чего не хватает --------------------------------------------------------------------------------------------

  /**
   * Дыры в номерах: счёт у каждой карточки свой. Между двумя её строками — только внутри одного куска: чего страница не
   * читала, то и не пропало. После последней — по номеру, который карточка назвала в отметке сама, и только у куска
   * `present`, который тянется до «сейчас». Неоткрытые сообщения той же строки, стоящие на том же месте, — это они и есть,
   * а не пропажа; ушедшие по сроку — тоже.
   */
  gaps(claimed: (author: Member, by: Writer) => number, present: Stretch): Gap[] {
    const cards = new Map<string, { item: Item; by: Writer; place: number }[]>();
    const shut = new Map<Member, number[]>();
    const put = <K, V>(map: Map<K, V[]>, key: K, value: V) => {
      const all = map.get(key);
      if (all) all.push(value);
      else map.set(key, [value]);
    };
    this.items.forEach((item, place) => {
      const { by, author } = item;
      if (by) put(cards, by.hello, { item, by, place });
      else put(shut, author, place);
    });
    const gaps: Gap[] = [];
    for (const read of cards.values()) {
      read.sort((a, b) => a.item.seq - b.item.seq);
      const last = read.at(-1)!;
      const { by } = last;
      const { author } = last.item;
      const was = [...this.seenBy(by)];
      const closed = shut.get(author) ?? [];
      const note = (after: number, before: Item | null, till: number) => {
        // Так у всякой пары соседних номеров, а их в долгой встрече тысяча.
        if (till <= after) return;
        const gone = was.filter((seq) => seq > after && seq <= till).length;
        if (till - after - gone <= 0) return;
        // Под одним номером бывает и две строки: место дыры — от первой до последней из всех, что у её краёв.
        const edges = read.filter(({ item: { seq } }) => seq === after || seq === before?.seq);
        const places = edges.map(({ place }) => place);
        const [from, to] = [Math.min(...places), before ? Math.max(...places) : Infinity];
        const count = till - after - gone - closed.filter((place) => place > from && place < to).length;
        if (count > 0) gaps.push({ author, by, after, count, before });
      };
      for (let at = 1; at < read.length; at++) {
        const [a, b] = [read[at - 1]!.item, read[at]!.item];
        if (a.stretch === b.stretch) note(a.seq, b, b.seq - 1);
      }
      if (last.item.stretch === present) note(last.item.seq, null, claimed(author, by));
    }
    return gaps;
  }
}

const sameFile = (a: FileNote | null, b: FileNote | null) =>
  a === b || (!!a && !!b && a.id === b.id && a.size === b.size && a.name === b.name && equal(a.key, b.key));

export const earlier = (a: Place, b: Place) => a.at < b.at || (a.at === b.at && a.id < b.id);
