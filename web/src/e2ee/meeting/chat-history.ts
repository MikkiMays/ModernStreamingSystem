import { ApiError } from '../../api/client';
import type { Message, MessagePage } from '../../api/types';
import type { Ms } from '../csk1/state';
import { type ChatList, earlier, type Item, type Place, type Stretch } from './chat-list';

/** Страниц подряд после разрыва: дальше прошлое читают по нажатию. */
const PAGES_MAX = 5;
/** Последняя страница не прочиталась — её просят ещё: через столько после каждой неудачи. */
const AGAIN_MS: readonly Ms[] = [5000, 15_000, 45_000];

export interface HistoryHost {
  list: ChatList;
  now(): Ms;
  /** Часы ядра. */
  serverNow(): number;
  /** Страница ядра: `ApiError` 404 — таких страниц оно ещё не знает. */
  read(before?: string): Promise<MessagePage>;
  /** Новые строки истории: их пора открывать. */
  found(items: Item[]): void;
  /** Чтение началось или кончилось. */
  changed(): void;
}

/**
 * Прошлое переписки (Р-204): последняя страница, страницы до неё и то, что прошло мимо при обрыве.
 *
 * Живые сообщения складываются в кусок {@link present}. Обрыв начинает новый, и страницы ядра читаются назад, пока не
 * встретится строка прежнего: так видно, что между ними ничего не потеряно.
 */
export class History {
  /** Кусок, который тянется до «сейчас». */
  present: Stretch = { older: undefined };
  /** Что сказано раньше этого (по часам ядра), то устройству читать не дано: оно вошло по коду. */
  floor = -Infinity;
  /** Когда начато последнее удачное чтение последней страницы. */
  readAt: Ms = -Infinity;
  /** Когда не вышло; `null` — последнее чтение удалось. */
  failedAt: Ms | null = null;
  /** Последнюю страницу пора перечитать. */
  private behind = false;
  /** Неудач подряд — с последнего обрыва или нажатия. */
  private failures = 0;
  /** Кусок, который начали читать до прежнего и не дочитали: следующая страница не пришла. */
  private torn: Stretch | null = null;
  private running: Promise<void> | null = null;
  private closed = false;
  /** Ядро страниц не знает (откат): переписка — в его снимке. */
  private pageless = false;
  private told: readonly Message[] = [];

  constructor(private readonly host: HistoryHost) {}

  get reading(): boolean {
    return this.running !== null;
  }

  /** Есть ли что читать дальше. */
  get more(): boolean {
    return this.unread() !== null;
  }

  /** Последняя страница так и не прочитана. */
  get owed(): boolean {
    return this.behind;
  }

  /**
   * Раньше этого сама страница последнюю не просит, по какой бы причине та ни понадобилась. После трёх неудачных повторов —
   * не просит вовсе: человеку сказано, и повторит он.
   */
  get againAt(): Ms {
    return this.failedAt === null ? -Infinity : this.failedAt + (AGAIN_MS[this.failures - 1] ?? Infinity);
  }

  close(): void {
    this.closed = true;
  }

  /** События могли пройти мимо: что придёт дальше, с прежним уже не смежно. */
  cut(): void {
    this.present = { older: undefined };
    this.failures = 0;
  }

  /** Прочитать последнюю страницу — и дальше, до уже известного. */
  refresh(): Promise<void> {
    this.behind = true;
    return this.run(async () => {});
  }

  /** Прочитать то, что раньше, — или, если не вышло прошлое чтение, его и повторить. */
  async earlier(): Promise<void> {
    await this.running;
    this.failures = 0;
    await this.run(this.behind ? async () => {} : () => this.back());
  }

  /** Переписка из снимка прежнего ядра. */
  tell(messages: readonly Message[]): void {
    this.told = messages;
    this.pageless = true;
  }

  /** Ядро снова отдаёт счёт вместо переписки — значит, и страницы. */
  counted(): void {
    this.pageless = false;
  }

  private run(then: () => Promise<void>): Promise<void> {
    this.running ??= this.catchUp(then)
      .then(
        () => void ([this.failedAt, this.failures] = [null, 0]),
        () => void ([this.failedAt, this.failures] = [this.host.now(), this.failures + 1]),
      )
      .finally(() => {
        this.running = null;
        if (this.closed) return;
        this.host.changed();
        // Разрыв случился, когда последняя страница была уже прочитана.
        if (this.behind && this.failedAt === null) void this.refresh();
      });
    this.host.changed();
    return this.running;
  }

  private async catchUp(then: () => Promise<void>): Promise<void> {
    while (this.behind && !this.closed) await this.tail();
    await then();
  }

  private async tail(): Promise<void> {
    const { list } = this.host;
    const started = this.host.now();
    const stretch = this.present;
    const known = list.stretches();
    known.delete(stretch);
    this.behind = false;
    let before: string | undefined;
    try {
      let from: Place = { at: this.host.serverNow(), id: '' };
      for (let number = 0; number < PAGES_MAX; number++) {
        const page = await this.page(before);
        // Обрыв, пока она ехала: до него она прочтена или после, не узнать, и смежна она ни с чем. Другая — по указателю.
        if (!number && stretch !== this.present) return void (this.behind = true);
        const met = this.take(page, stretch, from);
        // Дошли до прежнего, до порога или до начала; а идти не к чему — хватит и последней страницы.
        if (met.floor || [...met.stretches].some((one) => known.has(one))) break;
        if (met.inside && this.torn !== stretch) break;
        if (typeof stretch.older !== 'string' || !(known.size || this.floor > -Infinity)) break;
        before = stretch.older;
        from = stretch.place!;
      }
      this.readAt = started;
      this.torn = null;
    } catch (error) {
      this.behind = true;
      if (before) this.torn = stretch;
      throw error;
    }
  }

  private async back(): Promise<void> {
    const stretch = this.unread();
    if (stretch) this.take(await this.page(stretch.older!), stretch, stretch.place!);
  }

  /** Самый новый из кусков, перед которым есть непрочитанное. */
  private unread(): Stretch | null {
    const all = [this.present, ...this.host.list.items.map(({ stretch }) => stretch).reverse()];
    return all.find(({ older }) => typeof older === 'string') ?? null;
  }

  private async page(before?: string): Promise<MessagePage> {
    if (!this.pageless)
      try {
        return await this.host.read(before);
      } catch (error) {
        if (!(error instanceof ApiError && error.status === 404)) throw error;
        this.pageless = true;
      }
    return { messages: before ? [] : [...this.told].reverse(), older: null };
  }

  /**
   * Страница ядра — без пропусков: всё, что на ней уже известно, смежно с её строками и между собой. `from` — откуда её
   * читали: там пустая и кончается. `inside` — сам кусок `stretch` уже читан глубже неё.
   */
  private take(
    { messages, older }: MessagePage,
    stretch: Stretch,
    from: Place,
  ): { stretches: Set<Stretch>; floor: boolean; inside: boolean } {
    const met = { stretches: new Set<Stretch>(), floor: false, inside: false };
    if (this.closed) return met;
    const { list, now, found } = this.host;
    const fresh: Item[] = [];
    let end = from;
    for (const message of messages) {
      end = { at: message.createdAt, id: message.id };
      if (message.createdAt < this.floor) {
        met.floor = true;
        break;
      }
      const item = list.add(message, { live: false, now: now(), stretch });
      if (item) fresh.push(item);
      const here = item ?? list.get(message.id);
      if (here && here.stretch !== stretch) met.stretches.add(here.stretch);
    }
    // Дальше — с самого глубокого места: где кончилась страница или где остановился кусок, читанный глубже неё.
    const page: Stretch = { older: met.floor ? null : older, place: end };
    const deepest = [stretch, ...met.stretches].reduce(
      (best, one) => (one.place && earlier(one.place, best.place!) ? one : best),
      page,
    );
    met.inside = deepest === stretch;
    list.join(met.stretches, stretch);
    [stretch.older, stretch.place] = [deepest.older, deepest.place!];
    if (met.stretches.has(this.present)) this.present = stretch;
    if (fresh.length) found(fresh);
    return met;
  }
}
