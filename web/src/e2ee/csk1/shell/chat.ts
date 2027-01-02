import {
  type Bytes,
  bytesToUuid,
  type Card,
  chatMessageId,
  chatMessageKey,
  openChat,
  PAYLOAD_MAX_BYTES,
  readEnvelope,
  sealChat,
} from '..';
import type { Input, Member, Ms, View } from '../state';
import { Authors } from './authors';
import type { Budget } from './budget';
import type { Cards } from './cards';
import { ContentKeys } from './content';
import { Exchange, type ExchangeHost, type Missing, type Want } from './exchange';
import { toHex } from './hex';
import type { Identity } from './identity';
import type { ArrivedAboutChat } from './inbox';
import { type KnownMessage, MessageKeys } from './messages';
import type { Author, ChatWait, Opened, Sealed, SessionChat } from './ports';
import type { Vault } from './vault';

/**
 * Сколько сообщение ждёт поколения, которого ушедший не знает: секунда до ухода и не больше трёх до перехода после него
 * (`csk1-wire.md` §7.3, §7.4) — и запас.
 */
const HOLD_MS: Ms = 5000;
/** Сколько оно ждёт своих читателей — и уходит, дождалось или нет (§7.4, «Чат»; Р-212). */
const READERS_MS: Ms = 3000;
/** Отметка после своего сообщения — через полсекунды и не чаще раза в пять секунд (§10.5). */
const BEAT_AFTER_MS: Ms = 500;
const BEAT_REST_MS: Ms = 5000;
const NONCE_BYTES = 12;

/** Сообщение, ждущее своего поколения. */
interface Draft {
  kind: number;
  payload: Bytes;
  /** Когда написано: кого приняли позже, тот этому сообщению — новый. */
  at: Ms;
  /** Чего ждёт или ждало, последним словом; `null` — запечатано сразу. */
  why: ChatWait | null;
  waits: (why: ChatWait) => void;
  done: (result: Sealed) => void;
}

/** Что есть у чата, пока сеанс жив. */
interface Live {
  identity: Identity;
  vault: Vault;
  authors: Authors;
  exchange: Exchange;
}

/** Что чату нужно от сеанса. Всё, что меняет мир, идёт через его очередь. */
export interface ChatHost extends Omit<ExchangeHost, 'recipients' | 'aside' | 'learned'> {
  /** Задание в очереди сеанса, сразу после `tick`. Сбой задания посчитан и сеанса не касается. */
  turn(job: () => Promise<void> | void): void;
  view(): View;
  /** Отметка «я на поколении g» с последним номером — сейчас. */
  beat(): void;
  /** Позвать наблюдателя: его исключение — не наше. */
  notify(call: () => void): void;
}

/**
 * Чат шифрованной встречи: запечатать своё, открыть чужое, достать ключи прежнего (`csk1-wire.md` §7.4, §10).
 *
 * Стоит рядом с сеансом и на звук и картинку не влияет: модулю состояния он подаёт один `tick`, а его сбой — счётчик, а
 * не конец встречи. Что показано, что повтор и что пропущено, решает страница: открытых сообщений здесь не помнят.
 */
export class Chat implements SessionChat {
  private readonly content = new ContentKeys();
  private readonly messages = new MessageKeys();
  private live: Live | null = null;
  private closed = false;

  private readonly drafts: Draft[] = [];
  private cancelWait: (() => void) | null = null;
  /** До какого мига ждёт первое из ждущих. */
  private waitsUntil: Ms = -Infinity;
  /** Дольше всего сообщение ждало своего поколения. */
  private longest: Ms = 0;
  /** Наибольшее поколение, у которого есть предел отправки: его знает тот, кого в списке уже нет. */
  private limited = 0;
  /** Последнее своё поколение, чей список пуст: ни его, ни прежних не знает никто, кроме меня. */
  private nameless = 0;
  /** На связи ли сокет — и разобран ли снимок, пришедший после его входа: без него, кто сейчас внутри, неизвестно. */
  private online = false;
  private counted = false;
  /** Последний израсходованный номер, последний принятый ядром и те, что отказаны, но не последние. */
  private last = 0;
  private taken = 0;
  /** Наибольший, под которым здесь что-то запечатано: больших номеров не бывает. */
  private issued = 0;
  private readonly refused = new Set<number>();
  private cancelBeat: (() => void) | null = null;
  private beatenAt: Ms = -Infinity;

  /** Авторы, чьё сообщение открыть не вышло: о ком-то ещё страницу не беспокоят. */
  private readonly awaited = new Set<Member>();
  private readonly listeners = new Set<() => void>();
  private telling = false;

  private asides = 0;
  private readonly idlers: (() => void)[] = [];

  constructor(private readonly host: ChatHost) {}

  // --- сеанс → чат ------------------------------------------------------------------------------------------------

  /** Сеанс поднялся: есть ключи строки, карточки и хранилище. */
  attach(identity: Identity, cards: Cards, vault: Vault, budget: Budget): void {
    const { content, messages, host } = this;
    const on = {
      admitted: (member: Member) => {
        // Его сообщения открываются с этого мига, а спрашивать с этого мига можно и его.
        this.learned(member);
        this.told((exchange) => exchange.noticed());
      },
      left: (member: Member) => this.told((exchange) => exchange.left(member)),
    };
    const authors = new Authors(identity, cards, () => host.view(), on, host.count);
    const exchange = new Exchange(identity, cards, authors, content, messages, budget, {
      ...host,
      recipients: () => host.view().rcp,
      aside: (job) => this.aside(job),
      learned: (author) => this.learned(author),
    });
    this.live = { identity, vault, authors, exchange };
  }

  /** Поколение принято хранилищем: взять ключ чата, пока оно цело. */
  readonly keep = (author: Member, generation: Parameters<ContentKeys['learn']>[1]): void => {
    if (this.content.learn(author, generation)) this.learned(author);
  };

  /**
   * Подписанное тело поколения, которое хранилище только что приняло: кого автор — я или другой — назвал получателями.
   */
  signed(author: Member, g: number, hids: Iterable<string>): void {
    const list = new Set(hids);
    this.content.signed(author, g, list);
    if (!list.size && this.live && author === bytesToUuid(this.live.identity.member)) this.nameless = g;
    this.told((exchange) => exchange.signed(author));
  }

  /** Сказать обмену о том, что случилось у сеанса: сбой обмена — дело чата. */
  private told(word: (exchange: Exchange) => void): void {
    try {
      if (this.live) word(this.live.exchange);
    } catch {
      if (!this.closed) this.host.count('chat_error');
    }
  }

  /** Карточка строки сейчас будет откреплена: сообщения её останутся. */
  leaving(member: Member): void {
    this.live?.authors.leaving(member);
  }

  /** Та ли это карточка, под которой строку здесь уже знают, — если знают. */
  recognises(member: Member, card: Card): boolean {
    return this.live?.authors.recognise(member, card) ?? true;
  }

  claim(member: Member, seq: number): void {
    this.live?.authors.claim(member, seq);
  }

  /** Просьба или ответ о ключах чата: на пороге они уже прошли размер и частоту. */
  arrived({ kind, from, data }: ArrivedAboutChat): void {
    const exchange = this.live?.exchange;
    if (kind === 'hist') exchange?.hear(from, data);
    else this.host.turn(() => exchange?.answer(from, data));
  }

  /**
   * Модуль назвал предел поколениям по `upTo`: кто-то из получателей пропал из списка, и секунда его ухода пошла (§7.3).
   * Звук под ними ещё идёт, а сообщение может подождать. Вернётся человек — свежее поколение построят всё равно.
   */
  expires(upTo: number): void {
    this.limited = Math.max(this.limited, upTo);
  }

  /** Вход модуля обработан: мог перемениться вид, а с ним — получатели и то, чего ждёт сообщение. */
  settled(input: Input): void {
    if (input.type === 'socket') [this.online, this.counted] = [input.connected, false];
    else if (input.type === 'gap') this.counted = false;
    else if (input.type === 'snapshot') this.counted = this.online;
    this.live?.authors.noticed();
    if (!this.cancelWait) return;
    if (this.waitOf(this.drafts[0]!)?.until !== this.waitsUntil) this.wake();
    else this.explain();
  }

  reconnected(): void {
    this.live?.exchange.reconnected();
  }

  /** Последний номер, о котором ядро сказало «принято»: его и называет отметка. */
  get stored(): number {
    return this.taken;
  }

  /** Самое долгое ожидание сообщения, мс — для служебных сведений. */
  get longestWait(): Ms {
    return Math.round(this.longest);
  }

  /** Конец сеанса: ключи затёрты, ждущим отвечено. */
  close(): void {
    this.closed = true;
    this.content.wipe();
    this.messages.wipe();
    this.live?.exchange.close();
    this.live?.authors.clear();
    this.live = null;
    for (const { done } of this.drafts.splice(0)) done({ ok: false, why: 'off' });
    this.listeners.clear();
    this.awaited.clear();
    [this.cancelWait, this.cancelBeat] = [null, null];
  }

  /** Работа мимо очереди сеанса: проверка ответов и открытие сообщений. */
  get busy(): boolean {
    return this.asides > 0;
  }

  idle(): Promise<void> {
    return this.busy ? new Promise((resolve) => this.idlers.push(resolve)) : Promise.resolve();
  }

  // --- страница → чат ---------------------------------------------------------------------------------------------

  seal(kind: number, payload: Uint8Array, waits: (why: ChatWait) => void = () => {}): Promise<Sealed> {
    if (!this.live) return Promise.resolve({ ok: false, why: 'off' });
    if (payload.length > PAYLOAD_MAX_BYTES) return Promise.resolve({ ok: false, why: 'long' });
    const own = new Uint8Array(payload);
    const at = this.host.now();
    // Часы — чужой код: сеанс мог кончиться и в них, и ответить потом было бы некому.
    if (this.closed) return Promise.resolve({ ok: false, why: 'off' });
    return new Promise((done) => {
      this.drafts.push({ kind, payload: own, at, why: null, waits, done });
      this.wake();
    });
  }

  settle(seq: number, fate: 'stored' | 'refused'): void {
    if (!this.live || seq <= this.taken || seq > this.issued) return;
    if (fate === 'stored') {
      // Номер могли уже вернуть, а сообщение под ним всё же принято: второй раз он не пойдёт.
      [this.taken, this.last] = [seq, Math.max(this.last, seq)];
      return this.beatSoon();
    }
    if (seq > this.last) return;
    this.refused.add(seq);
    // Номер, за которым есть другие, не вернуть: останется пропуск. Но откажут и другим — вернутся все.
    while (this.refused.delete(this.last)) this.last--;
  }

  async open(author: Member, envelope: string): Promise<Opened> {
    const g = readEnvelope(envelope)?.g;
    if (g === undefined) return { state: 'bad' };
    const { live } = this;
    if (!live?.authors.card(author)) return this.missed(author, { state: 'no-card' });
    return this.aside(async () => {
      try {
        return await this.opened(live, author, envelope, g);
      } catch {
        if (!this.closed) this.host.count('chat_error');
        return { state: 'no-key', g };
      }
    });
  }

  async recall(wants: readonly Want[]): Promise<{ missing: Missing[] }> {
    const { live, closed } = this;
    const nobody = () => wants.map(({ author, envelope }) => ({ author, envelope, final: closed }));
    const missing = live ? await live.exchange.recall(wants) : nobody();
    for (const { author } of missing) this.missed(author, null);
    return { missing };
  }

  author(member: Member): Author | null {
    const authors = this.live?.authors;
    const card = authors?.card(member);
    if (!authors || !card) return null;
    return { ...authors.named(card), avatar: card.avatar.slice(), admitted: authors.admitted(member) };
  }

  claimed(author: Member): number {
    return this.live?.authors.claimed(author) ?? 0;
  }

  onChange(listener: () => void): () => void {
    if (!this.closed) this.listeners.add(listener);
    return () => void this.listeners.delete(listener);
  }

  // --- приём ------------------------------------------------------------------------------------------------------

  private async opened(live: Live, author: Member, envelope: string, g: number): Promise<Opened> {
    const id = toHex((await chatMessageId(live.identity.room, envelope))!);
    const card = live.authors.card(author);
    const key = card && (await this.keyOf(live, author, card, { id, envelope, g }));
    if (!key) {
      const early =
        card && live.authors.accepted(author) && this.content.precedes(author, toHex(card.helloId), g);
      return this.missed(author, early ? { state: 'no-key', g, early } : { state: 'no-key', g });
    }
    try {
      const message = await openChat(key, card, envelope);
      if (!message) return { state: 'bad' };
      this.remember(live, id, { author, hello: toHex(card.helloId), g, key });
      return { state: 'open', ...message, by: live.authors.named(card) };
    } finally {
      key.fill(0);
    }
  }

  /**
   * Ключ сообщения: уже известный — или из своей цепочки автора, если его впустило само это устройство. Невпущенному,
   * пока он внутри, не поможет ни тот ни другой. Затирает ключ вызывающий.
   */
  private async keyOf(
    { authors }: Live,
    author: Member,
    card: Card,
    { id, envelope, g }: { id: string; envelope: string; g: number },
  ): Promise<Bytes | null> {
    if (!authors.admitted(author)) return null;
    const hello = toHex(card.helloId);
    const known = this.messages.get(id);
    if (known?.author === author && known.hello === hello) return known.key.slice();
    // Пока ключ выводят, сеанс может кончиться, а отрезок — уступить место другому.
    const chat = authors.accepted(author) ? await this.content.chatKey(author, hello, g) : null;
    if (!chat) return null;
    try {
      return await chatMessageKey(chat, envelope);
    } finally {
      chat.fill(0);
    }
  }

  /** Сообщение открыто здесь — или запечатано: теперь его ключом можно поделиться. */
  private remember({ authors }: Live, id: string, message: Omit<KnownMessage, 'opened'>): void {
    if (!this.closed) this.messages.keep(id, { ...message, opened: authors.moment() });
  }

  // --- отправка ---------------------------------------------------------------------------------------------------

  private wake(): void {
    this.cancelWait?.();
    this.cancelWait = null;
    this.host.turn(() => this.next());
  }

  /**
   * До какого мига ждать этому сообщению и чего; `null` — незачем. Читателей ждёт только то, что написано не раньше, чем их
   * стало не хватать: оно говорится тем, кто здесь был, а принятый потом ему — новый. Поэтому, сколько бы людей ни входило
   * подряд, дольше `READERS_MS` сообщение из-за них не стоит. Верно сразу после `tick`.
   */
  private waitOf({ at }: Draft): { until: Ms; why: ChatWait } | null {
    const { readers } = this.host.view();
    const unnamed = readers !== null && readers <= at;
    if (!this.mustWait()) return unnamed ? { until: at + READERS_MS, why: 'readers' } : null;
    return { until: at + HOLD_MS, why: this.left() ? 'left' : unnamed ? 'readers' : 'keys' };
  }

  /** Сказать каждому ждущему, чего оно ждёт, — если оно этого ещё не слышало. */
  private explain(): void {
    for (const draft of this.drafts) {
      const why = this.waitOf(draft)?.why;
      if (!why || why === draft.why) continue;
      draft.why = why;
      this.host.notify(() => draft.waits(why));
    }
  }

  /** Шифратор ещё на поколении, которое знает ушедший или пропавший. */
  private left(): boolean {
    const { hold, send } = this.host.view();
    return hold || (!!send && send.active <= this.limited);
  }

  /**
   * Шифратор ещё на поколении, которое знает ушедший, — или, наоборот, не знает никто; или не начал вовсе.
   * Верно сразу после `tick`.
   */
  private mustWait(): boolean {
    const { send, rcp, tiles } = this.host.view();
    if (!send || this.left()) return true;
    if (send.active > this.nameless) return false;
    return !this.counted || rcp.length > 0 || (tiles.length > 0 && !this.keepsHistory());
  }

  /**
   * Сказанное ключом, которого не знает никто, прочтут потом только по ответу этого устройства, а отвечает оно тем, кого
   * само проверило ссылкой. Проверять нечем — значит, пока здесь есть кого дождаться, такое сообщение не отправляют: его не
   * прочёл бы никто и никогда. Поэтому сначала — кто внутри, а уже потом сообщение: за время без связи могли войти.
   */
  private keepsHistory(): boolean {
    return !!this.live?.identity.linkProofKey;
  }

  /** Первое из ждущих — и по одному на задание: перед каждым свой `tick`, уход мог быть увиден только что. */
  private async next(): Promise<void> {
    const { drafts, live, host } = this;
    const [draft] = drafts;
    if (!draft || !live) return;
    const until = this.waitOf(draft)?.until ?? -Infinity;
    if (host.now() < until) {
      this.cancelWait?.();
      this.waitsUntil = until;
      this.cancelWait = host.alarm(until, () => this.wake());
      return this.explain();
    }
    drafts.shift();
    if (draft.why) this.waited(host.now() - draft.at);
    if (drafts.length) this.wake();
    draft.done(this.mustWait() ? { ok: false, why: 'hold' } : await this.sealed(live, draft));
  }

  private waited(ms: Ms): void {
    this.host.count('chat_waited');
    this.longest = Math.max(this.longest, ms);
  }

  private async sealed(live: Live, { kind, payload }: Draft): Promise<Sealed> {
    const { identity, vault } = live;
    try {
      const { active } = this.host.view().send!;
      const nonce = new Uint8Array(this.host.random(NONCE_BYTES));
      const message = { seq: this.last + 1, kind, payload };
      // Ключ — прямо из поколения шифратора: оно в хранилище, пока шифратор на нём.
      const { chat } = vault.own(active)!;
      const envelope = await sealChat(chat, identity.card, active, message, identity.ik.privateKey, nonce);
      if (this.closed) return { ok: false, why: 'off' };
      const id = toHex((await chatMessageId(identity.room, envelope))!);
      const key = (await chatMessageKey(chat, envelope))!;
      try {
        const hello = toHex(identity.card.helloId);
        this.remember(live, id, { author: bytesToUuid(identity.member), hello, g: active, key });
      } finally {
        key.fill(0);
      }
      if (this.closed) return { ok: false, why: 'off' };
      this.last = message.seq;
      this.issued = Math.max(this.issued, this.last);
      return { ok: true, envelope, seq: message.seq };
    } catch {
      if (!this.closed) this.host.count('chat_error');
      return { ok: false, why: 'off' };
    }
  }

  private beatSoon(): void {
    if (this.cancelBeat) return;
    const at = Math.max(this.host.now() + BEAT_AFTER_MS, this.beatenAt + BEAT_REST_MS);
    const fire = () => {
      this.cancelBeat = null;
      this.beatenAt = this.host.now();
      this.host.beat();
    };
    try {
      this.cancelBeat = this.host.alarm(at, fire);
    } catch {
      // Зовёт это страница, и сбой порта — не её дело: номер назовёт очередная отметка.
      if (!this.closed) this.host.count('chat_error');
    }
  }

  // --- что могло перемениться -------------------------------------------------------------------------------------

  /** Открыть не вышло: о новом у этого автора страница узнает. */
  private missed<T>(author: Member, answer: T): T {
    if (!this.closed) this.awaited.add(author);
    return answer;
  }

  /** Узнана карточка или ключ автора. Слово странице — одно на всё, что узнано разом, и не посреди действия сеанса. */
  private learned(author: Member): void {
    if (!this.awaited.delete(author) || this.telling) return;
    this.telling = true;
    void Promise.resolve().then(() => {
      this.telling = false;
      for (const listener of [...this.listeners]) this.host.notify(listener);
    });
  }

  private async aside<T>(job: () => Promise<T>): Promise<T> {
    this.asides++;
    try {
      return await job();
    } finally {
      this.asides--;
      if (!this.busy) for (const resolve of this.idlers.splice(0)) resolve();
    }
  }
}
