import {
  buildAsk,
  buildHist,
  type Bytes,
  bytesToUuid,
  chatMessageId,
  compare,
  equal,
  openChat,
  openHist,
  parseAsk,
  parseHist,
  readEnvelope,
  responderRank,
  uuidToBytes,
  WHAT_CHAT,
} from '..';
import type { Member, Ms } from '../state';
import type { Authors } from './authors';
import type { Budget } from './budget';
import type { Cards } from './cards';
import type { ContentKeys } from './content';
import { isRow } from './entrance';
import { fromHex, toHex } from './hex';
import type { Identity } from './identity';
import type { KnownMessage, MessageKeys } from './messages';
import type { PostCommand, PostResult } from './ports';

/** Порядок и сроки просящего (`csk1-wire.md` §10.4): ответа ждут столько, отвечающих на попытку — не больше стольких. */
export const ANSWER_MS: Ms = 1500;
export const RESPONDERS_MAX = 3;
/** Имён в одном запросе (§10.4). */
export const IDS_MAX = 128;
/** Непрочитанных сообщений помнится не больше: сверх — забыто названное раньше прочих. */
export const LACKS_MAX = 2000;
/** Тот же отвечающий отвечает раз в секунду: раньше его не спрашивают. Запас — на ход часов и дорогу. */
const REST_MS: Ms = 1100;
/** Автор назвал меня только что: до того, кого я спросил, его список мог ещё не дойти. */
const NAMED_MS: Ms = 1000;
/** Ушедшего автора отвечающий числит получателем ещё секунду (§7.3) и до тех пор откажет. Запас — на дорогу. */
const LEFT_MS: Ms = 2000;
/** Просьб без ответа помнится у одного отвечающего. */
const LATE_MAX = 8;
/** Запросов, на которые отвечено, помнится: повтор того же — не новая просьба. */
const NONCES_MAX = 1024;

/** Чего не хватает странице: конверт и его автор. */
export interface Want {
  author: Member;
  envelope: string;
}
/** `final` — спрашивать больше некого. */
export type Missing = Want & { final: boolean };

/** Сообщение, ключа которого здесь нет. */
interface Lack extends Want {
  /** `id_msg`: байтами и строкой. */
  name: Bytes;
  id: string;
  g: number;
  /** Кого о нём уже спросили — и когда. */
  asked: Map<Member, Ms>;
}

/** Просьба страницы: решена, когда спрашивать о её сообщениях больше некого. */
interface Recall {
  lacks: Lack[];
  done: () => void;
}

/** Что обмену нужно от сеанса. */
export interface ExchangeHost {
  /** Команда уйдёт из очереди сеанса. */
  post(command: PostCommand): Promise<PostResult>;
  /** Карточки строк от ядра; `null` — прочесть не вышло. */
  readCards(members: readonly Member[]): Promise<{ member: Member; card: Uint8Array }[] | null>;
  random(length: number): Uint8Array;
  now(): Ms;
  alarm(at: Ms, fire: () => void): () => void;
  /** Мои получатели сейчас (`View.rcp`). */
  recipients(): readonly Member[];
  /** Криптография мимо очереди сеанса: ключам звука и картинки она не мешает. */
  aside<T>(job: () => Promise<T>): Promise<T>;
  /** Узнано новое об авторе: карточка или ключ. */
  learned(author: Member): void;
  count(metric: string): void;
}

/**
 * Досылка ключей прежних сообщений чата: `ask` и `hist` (`csk1-wire.md` §10.4) — рядом с модулем состояния, а не в нём:
 * на ключи звука и картинки обмен не влияет ничем.
 *
 * **Отвечающий** отдаёт ключи отдельных сообщений — только тех, что открыл или отправил сам, — и только своему
 * получателю, чью ссылку проверил. Нужно одно из двух: сообщение открыто здесь **раньше, чем просящий принят**, — это
 * история; или просящего называет подписанный автором список. Кого автор не назвал, тот не прочтёт ничего, что
 * отвечающий открыл после его приёма. А пока автор и сам мой получатель, мало и «раньше»: просящего должен называть
 * последний его список, иначе исключённому, которого сервер показал мне поздно, досталось бы сказанное без него.
 *
 * **Просящий** ответу не верит: ключ взят, только если открыл само сообщение с подписью автора. Просьба идёт одна за
 * раз; каждого, кто мог бы ответить, о каждом сообщении спрашивают один раз. Но отказ бывает ранним: автор ещё внутри и
 * меня не назвал — или уже назвал, уже вышел, а отвечающий об этом не знает. Такой отказ не последний: спросят ещё раз,
 * один, когда весть до него дойдёт.
 */
export class Exchange {
  private readonly answered = new Set<string>();
  /** Непрочитанное: от названного раньше к названному позже. */
  private readonly lacks = new Map<string, Lack>();
  private readonly recalls = new Set<Recall>();
  /** Чью карточку у ядра уже просили; `failed` — чтение не удалось. */
  private readonly sought = new Map<Member, 'read' | 'failed'>();
  /** Когда здесь впервые принято подписанное тело автора, то есть он назвал меня сам. */
  private readonly named = new Map<Member, Ms>();
  /** Когда участника не стало внутри. */
  private readonly leftAt = new Map<Member, Ms>();

  private working = false;
  /** Просьбы, на которые ответа нет: `nonce` каждой. Спрошенный ещё раз вправе ответить и на прежнюю. */
  private readonly asking = new Map<Member, Set<string>>();
  /** Когда отвечающий ответил последний раз. */
  private readonly restedAt = new Map<Member, Ms>();
  /** Ответов разбирается сейчас. */
  private taking = 0;
  private wake: () => void = () => {};
  /** Просьба не ушла: сокета нет. Пока он не вернётся или страница не попросит сама, спрашивать незачем. */
  private cut = false;
  private closed = false;

  constructor(
    private readonly me: Identity,
    private readonly cards: Cards,
    private readonly authors: Authors,
    private readonly content: ContentKeys,
    private readonly messages: MessageKeys,
    private readonly budget: Budget,
    private readonly host: ExchangeHost,
  ) {}

  // --- отвечающий ------------------------------------------------------------------------------------------------

  /** Просьба `ask`. Зовётся из очереди сеанса сразу после `tick`: получатели — на этот миг. */
  async answer(from: Member, data: Bytes): Promise<void> {
    const { host, me } = this;
    const ask = parseAsk(data, me.room);
    if (!ask || bytesToUuid(ask.requester) !== from || !equal(ask.responder, me.member))
      return host.count('ask_bad');
    if (ask.what !== WHAT_CHAT) return host.count('ask_what');
    const card = this.mayAsk(from) ? this.cards.get(from) : null;
    if (!card) return host.count('ask_denied');
    const request = `${from} ${toHex(ask.nonce)}`;
    if (this.answered.has(request)) return host.count('ask_again');
    if (!this.budget.answer(from, host.now())) return host.count('ask_flood');
    this.answered.add(request);
    if (this.answered.size > NONCES_MAX) this.answered.delete(this.answered.values().next().value!);

    this.authors.noticed();
    const hid = toHex(card.hid);
    const entries = ask.wants.flatMap((id) => {
      const known = this.messages.get(toHex(id));
      if (!known || !this.mayGive(known, from, hid)) return [];
      return [{ id, helloId: fromHex(known.hello)!, key: known.key.slice() }];
    });
    try {
      const { room, nonce, what, requester, responder } = ask;
      const head = { room, nonce, what, requester, responder };
      const iv = new Uint8Array(host.random(12));
      const hist = await buildHist(await this.cards.pair(from), head, me.card, card, entries, iv);
      void host.post({ kind: 'hist', data: hist.bytes, to: [from] });
    } finally {
      for (const { key } of entries) key.fill(0);
    }
  }

  /**
   * Правило §10.4: просящего назвал сам автор — или сообщение открыто раньше, чем просящий принят, и автор его не
   * исключал: моего получателя среди авторов спрашивают по последнему его списку.
   */
  private mayGive({ author, hello, g, opened }: Readonly<KnownMessage>, to: Member, hid: string): boolean {
    const { authors, content, host } = this;
    if (content.names(author, hello, g, hid)) return true;
    if (opened >= authors.acceptedAt(to)) return false;
    return !host.recipients().includes(author) || content.namesNow(author, hello, hid);
  }

  // --- просящий --------------------------------------------------------------------------------------------------

  /**
   * Достать карточки авторов и ключи. Порядок `wants` — порядок нужды: первыми спрашивают первые. Решается, когда о них
   * спрошены все, кого можно спросить сейчас, — или спрашивать нечем. О названном снова спрашивают снова. Не отклоняется.
   */
  async recall(wants: readonly Want[]): Promise<Missing[]> {
    const { room } = this.me;
    const names = await this.host.aside(() =>
      Promise.all(wants.map(async ({ envelope }) => chatMessageId(room, envelope))),
    );
    const fresh = new Map<string, Lack>();
    const named = wants.map(({ author, envelope }, i) => {
      const name = names[i];
      return {
        author,
        envelope,
        lack: name && isRow(author) ? this.lackOf(author, envelope, name, fresh) : null,
      };
    });
    const lacks = [...new Set(named.flatMap(({ lack }) => lack ?? []))].filter((it) => this.lacking(it));
    if (!this.closed && lacks.length) {
      for (const lack of lacks) this.expect(lack);
      await new Promise<void>((done) => {
        this.recalls.add({ lacks, done });
        this.cut = false;
        this.pump();
      });
    }
    const missing = named.filter(({ lack }) => !lack || this.lacking(lack));
    return missing.map(({ author, envelope, lack }) => ({
      ...{ author, envelope },
      final: this.closed || !lack || this.isFinal(lack),
    }));
  }

  /** Прочитать сообщение нечем: нет карточки автора, он здесь не впущен — или ключа нет. */
  lacking({ author, id, g }: Pick<Lack, 'author' | 'id' | 'g'>): boolean {
    const card = this.authors.card(author);
    if (!card || !this.authors.admitted(author)) return true;
    const hello = toHex(card.helloId);
    const known = this.messages.get(id);
    if (known?.author === author && known.hello === hello) return false;
    return !this.authors.accepted(author) || !this.content.covers(author, hello, g);
  }

  /** Пришёл ответ `hist`. Опоздавший — тоже ответ. */
  hear(from: Member, data: Bytes): void {
    const asking = this.asking.get(from);
    if (!asking?.size) return this.host.count('hist_unasked');
    this.taking++;
    void this.host
      .aside(() => this.take(from, asking, data))
      .catch(() => {
        if (!this.closed) this.host.count('chat_error');
      })
      .finally(() => {
        this.taking--;
        this.wake();
      });
  }

  /** Мог появиться тот, кого ещё не спрашивали, или открыться автор, которого не впускали. */
  noticed(): void {
    if (this.lacks.size) this.pump();
  }

  /** Участника внутри больше нет: сказанное им вправе отдать и тот, при ком он меня не назвал. */
  left(member: Member): void {
    this.mark(this.leftAt, member);
  }

  /** Принято подписанное тело автора. Первое — значит, он назвал меня сам. */
  signed(author: Member): void {
    if (!this.named.has(author)) this.mark(this.named, author);
  }

  private mark(times: Map<Member, Ms>, member: Member): void {
    if (this.closed) return;
    times.set(member, this.host.now());
    this.noticed();
  }

  /** Сокет вошёл заново: спросить то, что в обрыв не ушло. */
  reconnected(): void {
    this.cut = false;
    for (const [author, how] of this.sought) if (how === 'failed') this.sought.delete(author);
    this.noticed();
  }

  /** Конец сеанса: ждать больше нечего. */
  close(): void {
    this.closed = true;
    for (const one of [this.lacks, this.answered, this.asking, this.named, this.leftAt]) one.clear();
    this.wake();
    this.report(true);
  }

  /** То же сообщение — та же запись: названа она раньше или в этой же просьбе. */
  private lackOf(author: Member, envelope: string, name: Bytes, fresh: Map<string, Lack>): Lack {
    const id = toHex(name);
    const known = this.lacks.get(id) ?? fresh.get(id);
    if (known?.author === author) return known;
    const { g } = readEnvelope(envelope)!;
    const lack = { author, envelope, name, id, g, asked: new Map<Member, Ms>() };
    fresh.set(id, lack);
    return lack;
  }

  /** Ждать ключа этого сообщения. Спрошены о нём уже все — страница просит начать заново. */
  private expect(lack: Lack): void {
    if (!this.responders().some((it) => this.askAt(lack, it) < Infinity)) lack.asked.clear();
    this.sought.delete(lack.author);
    this.lacks.set(lack.id, lack);
    if (this.lacks.size > LACKS_MAX) this.lacks.delete(this.lacks.keys().next().value!);
  }

  private pump(): void {
    this.wake();
    if (!this.working && !this.closed) void this.work();
  }

  /** Просьбы — по одной, пока есть о чём и кого спросить. */
  private async work(): Promise<void> {
    this.working = true;
    try {
      while (!this.closed && !this.cut && (this.unread().length || this.able().length)) await this.attempt();
    } catch {
      // Порт отказал или сеанс кончился: просьба осталась без ответа, а звуку и картинке до этого дела нет.
      if (!this.closed) this.host.count('chat_error');
    }
    this.working = false;
    this.report(true);
  }

  /** Одна попытка: до трёх отвечающих подряд, следующему — только то, чего не дал прежний. */
  private async attempt(): Promise<void> {
    await this.readAuthors();
    this.report(false);
    const able = this.able();
    const soonest = Math.min(...able.map(({ at }) => at));
    if (!able.length || this.closed) return;
    const now = this.host.now();
    if (soonest > now) return this.wait(soonest);
    const nonce = new Uint8Array(this.host.random(16));
    const ready = able.filter(({ at }) => at <= now).map(({ member }) => member);
    for (const to of await this.host.aside(() => inOrder(nonce, ready))) {
      if (this.closed || this.cut) return;
      await this.ask(nonce, to);
      this.report(false);
    }
  }

  /** Спросить одного и дождаться его ответа или срока. */
  private async ask(nonce: Bytes, to: Member): Promise<void> {
    const { host, me } = this;
    const now = host.now();
    const lacks = this.wanted()
      .filter((lack) => this.askAt(lack, to) <= now)
      .slice(0, IDS_MAX);
    if (!lacks.length || !this.mayAsk(to) || !this.budget.ask(to, now)) return;
    for (const { asked } of lacks) asked.set(to, now);
    const names = { room: me.room, requester: me.member, responder: uuidToBytes(to)!, nonce };
    const { bytes } = buildAsk({
      ...names,
      what: WHAT_CHAT,
      wants: lacks.map((it) => it.name).sort(compare),
    });
    const asking = this.asking.get(to) ?? new Set();
    const request = toHex(nonce);
    this.asking.set(to, asking.add(request));
    if (asking.size > LATE_MAX) asking.delete(asking.values().next().value!);
    void host.post({ kind: 'ask', data: bytes, to: [to] }).then((result) => {
      if (result === 'ok') return;
      asking.delete(request);
      if (result === 'lost') {
        // Его не спросили: просьба до ядра не дошла.
        this.cut = true;
        for (const { asked } of lacks) asked.delete(to);
      }
      this.wake();
    });
    const deadline = host.now() + ANSWER_MS;
    // Ждать незачем и тогда, когда всё это дал опоздавший ответ другого — или его же прежний.
    const waits = () =>
      asking.has(request) && host.now() < deadline && lacks.some((lack) => this.lacking(lack));
    while (!this.closed && (this.taking || waits())) await this.wait(this.taking ? null : deadline);
  }

  /** Разобрать ответ. Что бы в нём ни было, это слово другого участника: плохое посчитано, и только. */
  private async take(from: Member, asking: Set<string>, data: Bytes): Promise<void> {
    const { host, me } = this;
    const hist = await parseHist(data, me.room);
    const card = this.cards.get(from);
    const request = hist && toHex(hist.nonce);
    if (!request || !card || hist.what !== WHAT_CHAT || !asking.has(request)) return host.count('hist_bad');
    // Строки отвечающего и просящего сверяет `openHist` — по карточкам.
    const entries = await openHist(await this.cards.pair(from), hist, card, me.card);
    if (!entries) return host.count('hist_bad');
    try {
      if (!asking.delete(request)) return host.count('hist_unasked');
      this.restedAt.set(from, host.now());
      for (const { id, helloId, key } of entries) {
        if (this.closed) return;
        const lack = this.lacks.get(toHex(id));
        if (lack) await this.prove(lack, helloId, key);
        else host.count('hist_extra');
      }
    } finally {
      for (const { key } of entries) key.fill(0);
    }
  }

  /** Проверить ключ делом: открывает ли он это сообщение — под карточкой, которую здесь знают. */
  private async prove(lack: Lack, helloId: Bytes, key: Bytes): Promise<void> {
    const { host, authors } = this;
    const { author, envelope, id, g } = lack;
    const card = authors.card(author);
    // Уже прочитано — или автор внутри и не впущен: брать нечего.
    if (!this.lacking(lack) || !card || authors.barred(author)) return;
    if (!equal(card.helloId, helloId)) return host.count('hist_hello');
    const opened = key.some((byte) => byte !== 0) && (await openChat(key, card, envelope));
    if (!opened) return host.count('hist_wrong');
    if (this.closed || authors.barred(author)) return;
    authors.vouch(author, card);
    this.messages.keep(id, { author, hello: toHex(helloId), g, key, opened: authors.moment() });
    host.learned(author);
  }

  /** Карточки авторов, которых здесь не знают: чаще всего они ушли раньше, чем это устройство вошло. */
  private async readAuthors(): Promise<void> {
    const unread = this.unread();
    if (!unread.length) return;
    for (const author of unread) this.sought.set(author, 'read');
    const cards = await this.host.readCards(unread);
    if (!cards) for (const author of unread) this.sought.set(author, 'failed');
    await this.host.aside(async () => {
      for (const { member, card } of cards ?? [])
        if (!this.closed && (await this.authors.admit(member, card))) this.host.learned(member);
    });
  }

  private unread(): Member[] {
    const authors = new Set([...this.lacks.values()].map(({ author }) => author));
    return [...authors].filter((it) => !this.sought.has(it) && !this.authors.card(it));
  }

  /** О чём спрашивать: ключа всё ещё нет, а проверить его будет чем и для кого. Прочитанное забыто. */
  private wanted(): Lack[] {
    const { lacks, authors } = this;
    for (const lack of lacks.values()) if (!this.lacking(lack)) lacks.delete(lack.id);
    return [...lacks.values()].filter(({ author }) => authors.card(author) && !authors.barred(author));
  }

  /** Кого ещё есть о чём спросить — и с какого мига. */
  private able(): { member: Member; at: Ms }[] {
    const [wanted, now] = [this.wanted(), this.host.now()];
    return this.responders().flatMap((member) => {
      let at = Infinity;
      for (const lack of wanted) if (at > now) at = Math.min(at, this.askAt(lack, member));
      return at < Infinity ? [{ member, at: Math.max(at, this.readyAt(member)) }] : [];
    });
  }

  /** С какого мига спросить `to` о сообщении — впервые или ещё раз; `Infinity` — незачем. */
  private askAt({ author, asked }: Lack, to: Member): Ms {
    const at = asked.get(to);
    if (at !== undefined) {
      const settled = this.settledAt(author, to);
      return at < settled ? settled : Infinity;
    }
    if (this.named.has(author)) return 0;
    // Слово автора обо мне бывает уже в пути: одну попытку оно стоит, а дальше откажет всякий.
    if (this.authors.inside(author)) return asked.size < RESPONDERS_MAX ? 0 : Infinity;
    return (this.leftAt.get(author) ?? -Infinity) + LEFT_MS;
  }

  /**
   * С какого мига отказ `to` — или его молчание — последний; `Infinity` — пока не последний. Автор внутри и меня не
   * назвал — `to` вправе отказать; назвал или вышел — весть об этом до `to` ещё идёт. Об ушедшем до меня он мог узнать
   * только что, а назвал меня сам — значит, меня впустил и о прочем знает. Пришедшему позже меня знать об этом нечего.
   */
  private settledAt(author: Member, to: Member): Ms {
    const { authors, named, leftAt } = this;
    const at = named.get(author);
    if (at !== undefined) return at + NAMED_MS;
    if (authors.inside(author)) return Infinity;
    if (!authors.wasHere(to)) return 0;
    return Math.max(named.get(to) ?? Infinity, leftAt.get(author) ?? 0) + LEFT_MS;
  }

  private readyAt(member: Member): Ms {
    const rested = (this.restedAt.get(member) ?? -Infinity) + REST_MS;
    return Math.max(rested, this.budget.askAt(member, this.host.now()));
  }

  /** Просьбы страницы, о которых спрашивать больше некого, решены; `all` — решены все: спрашивать нечем. */
  private report(all: boolean): void {
    for (const recall of this.recalls) {
      if (!all && recall.lacks.some((lack) => this.isOpen(lack))) continue;
      this.recalls.delete(recall);
      recall.done();
    }
  }

  /** Есть кого спросить: сейчас или в назначенный миг. */
  private isOpen(lack: Lack): boolean {
    const { author, id } = lack;
    if (this.lacks.get(id) !== lack || !this.lacking(lack)) return false;
    if (!this.authors.card(author)) return !this.sought.has(author);
    if (this.authors.barred(author)) return false;
    return this.responders().some((member) => this.askAt(lack, member) < Infinity);
  }

  /** Спрашивать больше некого — и повода спросить снова не будет, пока не придёт новый участник. */
  private isFinal(lack: Lack): boolean {
    const { authors, named } = this;
    const { author } = lack;
    if (this.cut || this.isOpen(lack) || this.sought.get(author) === 'failed') return false;
    // Не впущен — впустят; впущен, а сам ещё не назвал меня, — назовёт или уйдёт.
    if (authors.inside(author) && !(authors.accepted(author) && named.has(author))) return false;
    return this.responders().every((member) => this.settledAt(author, member) < Infinity);
  }

  /** Кто вправе спросить меня и кого вправе спросить я: мой получатель, чью ссылку проверило это устройство. */
  private mayAsk(member: Member): boolean {
    return this.host.recipients().includes(member) && this.cards.isLinked(member);
  }

  private responders(): Member[] {
    return this.host.recipients().filter((member) => this.cards.isLinked(member));
  }

  /** До мига `at`, а без него — до первой вести. */
  private wait(at: Ms | null): Promise<void> {
    return new Promise((resolve) => {
      const cancel = at === null ? () => {} : this.host.alarm(at, () => this.wake());
      this.wake = () => {
        this.wake = () => {};
        cancel();
        resolve();
      };
    });
  }
}

/** Отвечающие в порядке §10.4, первые трое: он свой у каждой попытки, поэтому просьбы многих ложатся на всех поровну. */
async function inOrder(nonce: Bytes, members: readonly Member[]): Promise<Member[]> {
  const ranked = await Promise.all(
    members.map(async (member) => ({ member, rank: await responderRank(nonce, uuidToBytes(member)!) })),
  );
  ranked.sort((a, b) => compare(a.rank, b.rank));
  return ranked.slice(0, RESPONDERS_MAX).map(({ member }) => member);
}
