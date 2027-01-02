import { type Bytes, type ChatLink, chatLinkKey, type Generation, laterChatLink } from '..';
import type { Member } from '../state';
import { toHex } from './hex';

/** Отрезков одного автора и всего: сверх — уходит то, что понадобилось раньше прочих. */
export const SEGMENTS_MAX = 256;
export const SEGMENTS_TOTAL_MAX = 4096;
/** Вывод вперёд — не дальше стольких поколений (`csk1-wire.md` §10.4). */
export const FORWARD_MAX = 1024;
/** Через столько поколений выведенное звено помнится: дальше этого заново не выводит ни одно сообщение. */
export const STRIDE = 32;

/** Отрезок автора — `run` из подписанного им тела — в той части, что мне известна: от `e` по `until`. */
interface Segment {
  run: number;
  /** Наименьшее поколение отрезка, чьё звено есть. */
  e: number;
  /** Звено `e` и выведенные из него: `links[i]` — звено `e + i · STRIDE`. У затёртого отрезка — ничего. */
  links: ChatLink[];
  /** Наибольшее поколение отрезка, чьё тело принято здесь. */
  until: number;
  /** Кого автор назвал получателями в этом теле: `hid`. */
  list: ReadonlySet<string>;
  /** Идёт вывод следующего звена: он один, сколько бы сообщений его ни ждало. */
  walking: Promise<void> | null;
  /** Когда понадобился последний раз и когда узнан — порядковые номера; `0` — не понадобился ни разу. */
  needed: number;
  born: number;
}

/** Известное об авторе: карточка, чьи это ключи, и отрезки — по возрастанию, без пересечений. */
interface Book {
  hello: string;
  segments: Segment[];
}

const NOBODY: ReadonlySet<string> = new Set();

/**
 * Ключи чата авторов — отдельно от ключей звука и картинки (`csk1-wire.md` §4, §10.4).
 *
 * Ключ медиа живёт секунды после смены, а сообщение может прийти позже. Поэтому звено цепочки чата копируется сюда из
 * каждого принятого поколения, пока хранилище медиа его не затёрло. Секрета поколения и ключей медиа здесь нет.
 *
 * Звено открывает и всё, что автор напишет дальше в том же отрезке, поэтому **отсюда оно не уходит никому**: другим
 * отдают ключи отдельных сообщений (`messages.ts`).
 *
 * Живёт в памяти страницы и затирается вместе с сеансом.
 */
export class ContentKeys {
  private readonly books = new Map<Member, Book>();
  /** Первое поколение, которое автор с этой карточкой мне дал. Переживает и сам отрезок. */
  private readonly first = new Map<Member, { hello: string; g: number }>();
  private count = 0;
  private clock = 0;
  private closed = false;

  /**
   * Принятое поколение, своё или чужое; номера у автора только растут. Ответ — узнали ли новое.
   *
   * Отрезки честного автора не пересекаются. У того, кто подписал другое, верно сказанное позже: прежний отрезок
   * кончается перед ним.
   */
  learn(
    author: Member,
    { room, sender, g, run, cc }: Pick<Generation, 'room' | 'sender' | 'g' | 'run' | 'cc'>,
  ): boolean {
    if (this.closed) return false;
    const hello = toHex(sender);
    const first = this.first.get(author);
    if (first?.hello !== hello || g < first.g) this.first.set(author, { hello, g });
    const book = this.book(author, hello);
    const same = book.segments.findLast((it) => it.run === run);
    if (same && g <= same.until) return false;
    const start = same ? same.e : run;
    const out = book.segments.filter((it) => it !== same && it.e >= start);
    for (const it of book.segments) if (it.e < start) it.until = Math.min(it.until, start - 1);
    if (same && g - same.e <= FORWARD_MAX) {
      same.until = g;
      this.change(author, book, out, null);
    } else {
      const link = { room: room.slice(), sender: sender.slice(), e: g, cc: cc.slice() };
      const fresh = { run, e: g, links: [link], until: g, list: same?.list ?? NOBODY };
      this.change(author, book, out, { ...fresh, walking: null, needed: 0, born: ++this.clock });
    }
    return true;
  }

  /** Подписанный автором список получателей поколения `g`, которое только что узнано. */
  signed(author: Member, g: number, hids: Iterable<string>): void {
    const known = this.books.get(author)?.segments.findLast((it) => it.until === g);
    if (known) known.list = new Set(hids);
  }

  /**
   * Называет ли `hid` список автора для поколения `g`. Список — последний принятый в отрезке, и говорит он о поколениях
   * от начала отрезка до того, под которым подписан: о следующем автор ещё ничего не сказал.
   */
  names(author: Member, hello: string, g: number, hid: string): boolean {
    const book = this.books.get(author);
    const known = book?.segments.findLast((it) => it.run <= g && g <= it.until);
    return book?.hello === hello && known !== undefined && known.list.has(hid);
  }

  /** Называет ли `hid` последний принятый от автора список: кого он числит получателем сейчас. */
  namesNow(author: Member, hello: string, hid: string): boolean {
    const book = this.books.get(author);
    return book?.hello === hello && book.segments.at(-1)!.list.has(hid);
  }

  /** Есть ли ключ поколения у автора с этой карточкой. */
  covers(author: Member, hello: string, g: number): boolean {
    return this.find(author, hello, g) !== null;
  }

  /**
   * Старше ли ключ поколения всего, что автор с этой карточкой мне дал. Раздавать прошлое отправитель не станет (§9.2), и от
   * него самого такого ключа уже не будет. `false` — и тогда, когда он ещё ничего не дал.
   */
  precedes(author: Member, hello: string, g: number): boolean {
    const first = this.first.get(author);
    return first?.hello === hello && g < first.g;
  }

  /** `CK[g]` автора с этой карточкой; `null` — ключа нет. Затирает его вызывающий. */
  async chatKey(author: Member, hello: string, g: number): Promise<Bytes | null> {
    const known = this.find(author, hello, g);
    if (!known) return null;
    known.needed = ++this.clock;
    const nearest = Math.floor((g - known.e) / STRIDE);
    while (known.links.length <= nearest) {
      known.walking ??= this.walk(known).finally(() => (known.walking = null));
      await known.walking;
      // Пока выводили, отрезок мог уступить место другому, а сеанс — кончиться.
      if (this.find(author, hello, g) !== known) return null;
    }
    const link = await laterChatLink(known.links[nearest]!, g);
    try {
      return await chatLinkKey(link);
    } finally {
      link.cc.fill(0);
    }
  }

  /** Конец сеанса: затереть всё и ничего больше не брать. */
  wipe(): void {
    this.closed = true;
    for (const { segments } of this.books.values()) segments.forEach(wipeLinks);
    this.books.clear();
    this.first.clear();
    this.count = 0;
  }

  /** Сколько отрезков помнится. */
  get size(): number {
    return this.count;
  }

  /** Ещё одно запомненное звено. Затёртому отрезку оно ни к чему. */
  private async walk(segment: Segment): Promise<void> {
    const last = segment.links.at(-1)!;
    const next = await laterChatLink(last, last.e + STRIDE);
    if (segment.links.includes(last)) segment.links.push(next);
    else next.cc.fill(0);
  }

  private find(author: Member, hello: string, g: number): Segment | null {
    const book = this.books.get(author);
    if (book?.hello !== hello) return null;
    return book.segments.find((it) => it.e <= g && g <= it.until) ?? null;
  }

  /** Известное об авторе с этой карточкой. Карточка у строки сменилась — прежние ключи не её: затёрты. */
  private book(author: Member, hello: string): Book {
    const known = this.books.get(author);
    if (known?.hello === hello) return known;
    if (known) this.change(author, known, known.segments, null);
    return { hello, segments: [] };
  }

  /** Единственное место, где отрезки кладут и убирают: убранное затёрто, счёт верен, пределы соблюдены. */
  private change(author: Member, book: Book, out: readonly Segment[], into: Segment | null): void {
    this.count -= book.segments.length;
    const left = book.segments.filter((it) => !out.includes(it));
    out.forEach(wipeLinks);
    book.segments = (into ? [...left, into] : left).sort((a, b) => a.e - b.e);
    this.count += book.segments.length;
    if (book.segments.length) this.books.set(author, book);
    else this.books.delete(author);
    if (book.segments.length > SEGMENTS_MAX) this.evict([[author, book]]);
    if (this.count > SEGMENTS_TOTAL_MAX) this.evict(this.books);
  }

  /**
   * Затереть один отрезок: первым — не понадобившийся ни разу, из понадобившихся — тот, что понадобился раньше прочих.
   * Последний отрезок автора уступает последним: им он пишет сейчас.
   */
  private evict(books: Iterable<[Member, Book]>): void {
    let worst: { author: Member; book: Book; segment: Segment; newest: boolean } | null = null;
    for (const [author, book] of books)
      for (const segment of book.segments) {
        const newest = segment === book.segments.at(-1);
        if (!worst || goesFirst(segment, newest, worst.segment, worst.newest))
          worst = { author, book, segment, newest };
      }
    if (worst) this.change(worst.author, worst.book, [worst.segment], null);
  }
}

function wipeLinks({ links }: Segment): void {
  for (const { cc } of links.splice(0)) cc.fill(0);
}

function goesFirst(a: Segment, aNewest: boolean, b: Segment, bNewest: boolean): boolean {
  if (aNewest !== bNewest) return bNewest;
  return a.needed === b.needed ? a.born < b.born : a.needed < b.needed;
}
