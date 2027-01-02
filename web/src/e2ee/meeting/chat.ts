import type { Message, Snapshot } from '../../api/types';
import type { ChatBody, ChatRow, ChatView, SealedChat } from '../../core/chat-view';
import type { WireSignal } from '../../core/e2ee-wire';
import type { Meeting } from '../../core/meeting';
import { verifies } from '../../core/meeting-encryption';
import { executable, fileName } from '../../core/file-name';
import { nameFor, shownName } from '../../core/participant-name';
import type { OwnRow } from '../../core/recent';
import type { Cargo } from '../../core/uploader';
import { t } from '../../i18n';
import { readFileNote } from '../csk1';
import type { By, Env, Opened, SessionChat } from '../csk1/shell';
import type { Member, Ms, View } from '../csk1/state';
import { History } from './chat-history';
import { Files } from './chat-files';
import { ChatList, type Gap, type Item, type Writer } from './chat-list';
import type { ChatPast } from './chat-past';
import { FILE, Sender, type SenderHost, TEXT } from './chat-send';

/** Ждущее сообщение: строкой «расшифровываем»; просьбой о ключе; и «не удалось прочитать». */
const SHOWN_MS: Ms = 1000;
const ASKED_MS: Ms = 2000;
const GIVEN_UP_MS: Ms = 10_000;
/** Прежнее ждёт дольше: слова автора, закрывшего вкладку, участники отдают, когда ядро уберёт его из встречи, — через 20 с. */
const PAST_GIVEN_UP_MS: Ms = 30_000;
/** Столько открывается, прежде чем странице отдают ход: тысяча подряд — задача в полсекунды. */
const PORTION = 50;
/** Столько сообщений помещается в одну просьбу о ключах; больше разом просить незачем — тысяча заняла бы страницу надолго. */
const ASK_PORTION = 128;
/** Дыра между строками — не раньше; по отметке автора — ещё позже и не больше стольких: отметку подделает и получатель. */
const GAP_MS: Ms = 5000;
const CLAIM_MS: Ms = 10_000;
const CLAIM_MAX = 50;
/** Отметку сначала проверит сеанс ключей. */
const BEAT_MS: Ms = 1000;
/** История — когда ключи всех на месте, и чуть позже: первыми идут звук и картинка. */
const SETTLED_MS: Ms = 5000;
/** Ключи кого-то так и не встали — история ждёт не дольше. */
const PATIENCE_MS: Ms = 15_000;
/** Снимок назвал последнее сообщение, которого здесь нет: оно может быть в пути. */
const HINT_MS: Ms = 2000;
/**
 * Вошедшему по коду ключи дают не в тот же миг, как впустили: сказанное мимо него в первые мгновения — ещё «до входа». А
 * позже он уже внутри, и на сказанное отвечают при нём (Р-212).
 */
const ENTRY_GRACE_MS: Ms = 3000;
/** Не узнали, принято ли посланное прежней строкой, — спросят ещё раз. */
const LOOK_MS: Ms = 3000;

const INSIDE: readonly string[] = ['JOINING', 'CONNECTED', 'RECOVERING'];

/** Встреча глазами чата. */
type ChatMeeting = Pick<
  Meeting,
  | 'admission'
  | 'wire'
  | 'encryption'
  | 'chat'
  | 'waiting'
  | 'draft'
  | 'unsent'
  | 'attached'
  | 'uploader'
  | 'saves'
  | 'chatOpen'
  | 'serverNow'
  | 'arrived'
>;

export interface ChatOptions {
  chat: SessionChat;
  env: Pick<Env, 'now' | 'timer'>;
  /** Вошёл по ссылке: прежнее могут рассказать участники. По коду чат начинается с мига входа. */
  linked: boolean;
  /** Прочитанное прежней строкой этого же человека на этой же странице. */
  past: ChatPast | null;
  /** Прежние свои строки по записи этой вкладки. Ей верят только в том, на чьей стороне стоит сообщение. */
  rows?: readonly OwnRow[];
}

/** Прежняя переписка по слову снимка, в котором человек вошёл, — и то, что к ней прибавилось, пока его не впустили. */
interface Entry {
  count: number;
  /** Последнее сообщение, которое снимок сосчитал, и, когда оно здесь было, его время. */
  last: string | null;
  at: number | null;
  /** Из сосчитанного — то, что у человека всё-таки есть или было: прочитано прежней строкой либо пришло событием. */
  shown: Set<string>;
}

type GapRow = Extract<ChatRow, { kind: 'gap' }>;
/** Дыра, о которой уже известно, — с какого мига и, если срок вышел, какой строкой показана. */
interface Suspicion extends Gap {
  since: Ms;
  row: GapRow | null;
}

/**
 * Чат шифрованной встречи (Р-204): конверты — из канала встречи, ключи — у сеанса, экрану — готовый список.
 *
 * Всё, что зависит от времени, решает один проход {@link step}: он смотрит на строки как они есть и заводит один
 * таймер до ближайшего срока. Больше одного прохода за оборот очереди событий не бывает, сколько бы ни пришло разом.
 */
export class EncryptedChat implements SealedChat {
  private readonly me: Member;
  private readonly list = new ChatList();
  private readonly history: History;
  private readonly sender: Sender;
  private readonly files: Files;
  /** Свои строки, нынешняя и прежние, и карточка, под которой человек был в каждой. Моё — то, что открыто ею. */
  private readonly own: Map<Member, string>;
  /** Из них — те, что были у этой же страницы. Своих здесь не спрашивают, впущены ли они, и записи этого не решить. */
  private readonly self: ReadonlySet<Member>;
  /** Под какой карточкой строку знали последней: имя тому, что ещё не открыто. У открытого карточка своя. */
  private readonly writers: Map<Member, Writer>;

  private inside: ReadonlySet<Member> = new Set();
  /** Сказанное до входа человека без ссылки; `null` — ещё не вошёл или вошёл по ней. */
  private entry: Entry | null = null;
  private entered = false;
  /** Когда его впустили, по часам ядра: сказанное раньше, но уже при нём, — тоже «до входа». */
  private letIn = Infinity;
  /** Историю уже можно читать: по коду — сразу (с мига входа), по ссылке — когда встали ключи. */
  private reads = false;
  private okAt: Ms = Infinity;
  private startedAt: Ms = Infinity;
  /** Последнее сообщение по слову снимка: нынешнего — и последнего, который его назвал, с какого мига. */
  private last: string | null = null;
  private hint: { last: string; at: Ms } | null = null;
  /** Узнают или узнали, принято ли посланное прежней строкой, — и когда спросить ещё раз. */
  private looking: Promise<void> | null = null;
  private lookAt: Ms = Infinity;
  /** Человек внутри: раньше ядро переписки не отдаст. Кончилась встреча — ждать этого тоже нечего. */
  private readonly within: Promise<void>;
  private enter!: () => void;
  /** Сколько идёт чтений истории, о которых человеку скажут. */
  private pressed = 0;

  private readonly queue = new Set<Item>();
  private pumping = false;
  /** Сколько раз сеанс узнавал новое: ответ «ключа нет» старше этого — уже не ответ. */
  private learned = 0;
  private suspicions: Suspicion[] = [];
  private beatAt: Ms = -Infinity;

  private soon: (() => void) | null = null;
  private alarm: (() => void) | null = null;
  private pause: (() => void) | null = null;
  private readonly unsubscribe: (() => void)[] = [];
  private closed = false;

  constructor(
    private readonly meeting: ChatMeeting,
    private readonly options: ChatOptions,
  ) {
    const { chat, env, linked, past, rows = [] } = options;
    const { admission, wire, waiting, draft, unsent } = meeting;
    this.me = admission.participantId;
    this.within = new Promise((resolve) => (this.enter = resolve));
    this.own = new Map([...rows.map(({ id, hello }) => [id, hello] as const), ...(past?.mine ?? [])]);
    this.self = new Set([this.me, ...(past?.mine ?? []).map(([row]) => row)]);
    this.writers = new Map(past?.writers);
    // Своя карточка появится вместе с сеансом, а имя в ней будет это.
    this.writers.set(this.me, { hello: '', name: shownName(nameFor(admission)), linked });
    this.history = new History({
      list: this.list,
      now: () => env.now(),
      serverNow: () => this.meeting.serverNow(),
      read: async (before) => {
        const page = await wire.messages(before);
        this.stored(page.messages);
        return page;
      },
      found: (items) => this.open(items),
      changed: () => this.wake(),
    });
    const field = { waiting, draft, unsent };
    const send: SenderHost['send'] = (command) => wire.send(command);
    this.sender = new Sender({ chat, env, send, ...field }, past?.field.sent);
    const { uploader, saves, attached } = meeting;
    this.files = new Files(
      {
        ...{ me: this.me, roomId: admission.roomId, files: wire.files, env },
        uploader,
        sender: this.sender,
        saves,
        accepted: () => this.within.then(() => this.look()),
      },
      past?.file ?? null,
    );
    this.reads = !linked;
    if (past) {
      if (!attached.get().length) attached.set(past.attached);
      // Набранное уже здесь важнее прежнего.
      if (!draft.get()) {
        draft.set(past.field.text);
        unsent.set(past.field.unsent);
      }
      this.list.restore(past.items, env.now());
      // Пока строка менялась, могли сказать что угодно.
      this.history.cut();
      this.open(this.list.items.filter((item) => item.state === 'waiting').reverse());
    }
    if (admission.snapshot.messages.length) this.told(admission.snapshot.messages);
    this.unsubscribe.push(
      wire.subscribe(this.heard),
      chat.onChange(() => {
        this.learned++;
        this.open(this.list.items.filter((item) => item.state === 'waiting' && !item.held).reverse());
      }),
      meeting.chatOpen.subscribe(() => this.wake()),
    );
    this.step();
  }

  // --- человек ----------------------------------------------------------------------------------------------------

  say(text: string): Promise<void> {
    return this.sender.say(text);
  }

  unsay(): void {
    this.sender.unsay();
  }

  fits(size: number): boolean {
    return this.files.fits(size);
  }

  pack(file: File): Cargo {
    return this.files.pack(file);
  }

  async save(row: string): Promise<void> {
    const file = this.list.get(row)?.file;
    if (file) await this.files.save(row, file);
  }

  async earlier(): Promise<void> {
    if (!this.closed && this.reads) await this.shownRead(this.history.earlier());
  }

  // --- связка -----------------------------------------------------------------------------------------------------

  /** Сеанс ключей ответил на запуск: запечатывать уже можно. */
  started(): void {
    const card = this.options.chat.author(this.me);
    if (card) {
      this.own.set(this.me, card.hello);
      this.writers.set(this.me, asWriter(card));
    }
    this.sender.start();
    this.startedAt = this.options.env.now();
    this.wake();
  }

  /** Вид сеанса ключей изменился: могли впустить автора и могли встать ключи. */
  viewed({ overall }: Pick<View, 'overall'>): void {
    const settled = overall === 'ok' && this.startedAt < Infinity && this.okAt === Infinity;
    if (settled) this.okAt = this.options.env.now();
    if (overall !== 'waiting') this.letIn = Math.min(this.letIn, this.meeting.serverNow());
    // Вид меняется и от каждой отметки каждого, а чату в нём важны только ключи и впущенные.
    if (settled || this.list.items.some(({ held }) => held)) this.wake();
  }

  /** Прочитанное, ещё ждущее и поле ввода — следующей строке этого же человека; копией: эта встреча сейчас кончится. */
  past(): ChatPast {
    const items = this.list.items.map((item) => ({ ...item }));
    const mine = [...this.own].filter(([row]) => this.self.has(row));
    // Отправка этой строкой кончилась: что не ушло, снова ждёт над полем.
    const attached = this.meeting.attached.get().map(({ id, file }) => ({ id, file }));
    const field = this.sender.past();
    return { items, mine, writers: [...this.writers], field, attached, file: this.files.past() };
  }

  /** Конец встречи: прочитанное остаётся на экране, ждать больше нечего. */
  close(): void {
    if (this.closed) return;
    this.sender.close();
    this.files.close();
    this.history.close();
    for (const item of [...this.list.items]) {
      if (item.state !== 'waiting') continue;
      if (this.held(item.author)) {
        this.drop(item);
        continue;
      }
      item.state = 'bad';
      this.writer(item.author);
    }
    this.closed = true;
    this.enter();
    for (const off of this.unsubscribe.splice(0)) off();
    for (const cancel of [this.soon, this.pause]) cancel?.();
    this.queue.clear();
    this.step();
  }

  dispose(): void {
    this.close();
    this.files.dispose();
    this.alarm?.();
  }

  // --- приём ------------------------------------------------------------------------------------------------------

  private readonly heard = (signal: WireSignal): void => {
    switch (signal.type) {
      case 'message':
        return this.said(signal.message, signal.live);
      case 'history':
        return this.told(signal.messages);
      case 'snapshot':
        return this.met(signal.snapshot);
      case 'gap':
        return this.missed();
      case 'packet':
        if (signal.packet.kind !== 'beat') return;
        // Отметки приходят от каждого: проход — один на все, что пришли за это время.
        if (this.beatAt > this.options.env.now()) return;
        this.beatAt = this.options.env.now() + BEAT_MS;
        return this.wake();
    }
  };

  /** Это у ядра есть. Моё среди него — принято, даже если ответа я не дождался. */
  private stored(messages: readonly Message[]): void {
    if (this.closed) return;
    for (const { participantId, text } of messages)
      if (this.own.has(participantId)) this.sender.arrived(text);
  }

  private said(message: Message, live: boolean): void {
    this.stored([message]);
    const item = this.list.add(message, {
      live,
      now: this.options.env.now(),
      stretch: this.history.present,
    });
    if (item) this.open([item]);
  }

  /** Прежнее ядро отдало переписку целиком: другой дороги к ней у него нет. */
  private told(messages: readonly Message[]): void {
    this.stored(messages);
    this.history.tell(messages);
    if (this.reads && this.entered) this.missed();
  }

  private met(snapshot: Snapshot): void {
    const { env, linked } = this.options;
    const { participants, serverTime, chat } = snapshot;
    const inside = new Set(
      participants.filter((it) => !it.service && INSIDE.includes(it.status)).map(({ id }) => id),
    );
    const gone = [...this.inside].filter((member) => !inside.has(member) && !this.admitted(member));
    this.inside = inside;
    // Кого здесь так и не впустили, тот говорил не этому устройству. Его прежние слова — такая же история, как чужие.
    for (const item of this.list.items.filter(({ author, live }) => live && gone.includes(author)))
      if (item.state === 'waiting') this.drop(item);
    if (chat) this.history.counted();
    if (inside.has(this.me) && !this.entered) {
      this.entered = true;
      if (!linked) {
        this.history.floor = serverTime;
        const { messages } = this.meeting.admission.snapshot;
        const { count, last } = chat ?? { count: messages.length, last: messages.at(-1)?.id ?? null };
        this.entry = { count, last, at: null, shown: new Set() };
      }
      this.enter();
      const { field, file } = this.options.past ?? {};
      if (field?.sent || (file && 'note' in file && file.envelopes.length))
        this.look().catch(() => {
          this.lookAt = env.now() + LOOK_MS;
          this.wake();
        });
    }
    const last = (this.last = chat?.last ?? null);
    if (last && last !== this.hint?.last) this.hint = { last, at: env.now() };
    this.wake();
  }

  /** События могли пройти мимо. Последнее по слову снимка уже здесь — значит, не прошло ни одно. */
  private missed(): void {
    if (this.last && this.here(this.last)) return;
    this.history.cut();
    if (this.reads && this.entered) void this.history.refresh();
  }

  /**
   * Принято ли посланное прежней строкой: последняя страница скажет это сразу, а до своего чтения истории человек успел бы
   * послать его второй раз. Больше из неё не берут ничего: вошедшему по коду она не история, а о неудаче ему и знать незачем.
   */
  private look(): Promise<void> {
    return (this.looking ??= this.lookOnce());
  }

  private async lookOnce(): Promise<void> {
    try {
      this.stored((await this.meeting.wire.messages()).messages);
    } catch (error) {
      this.looking = null;
      throw error;
    }
  }

  /** Чтение, которого ждёт человек: экран говорит, что оно идёт. */
  private async shownRead(reading: Promise<void>): Promise<void> {
    this.pressed++;
    await reading;
    this.pressed--;
    this.wake();
  }

  private here(id: string): boolean {
    return this.list.has(id) || this.entry?.last === id;
  }

  // --- открытие ---------------------------------------------------------------------------------------------------

  private open(items: readonly Item[]): void {
    for (const item of items) this.queue.add(item);
    void this.pump();
    this.wake();
  }

  private async pump(): Promise<void> {
    if (this.pumping || this.closed) return;
    this.pumping = true;
    while (this.queue.size && !this.closed) {
      const portion = [...this.queue].slice(0, PORTION);
      for (const item of portion) this.queue.delete(item);
      const { learned } = this;
      await Promise.all(portion.map((item) => this.tryOpen(item)));
      if (this.closed) return;
      if (learned !== this.learned)
        for (const item of portion) if (item.state === 'waiting') this.queue.add(item);
      this.wake();
      const { env } = this.options;
      await new Promise<void>((resolve) => (this.pause = env.timer(env.now(), resolve)));
    }
    this.pumping = false;
    this.wake();
  }

  private async tryOpen(item: Item): Promise<void> {
    const { chat, env, linked } = this.options;
    const { author, envelope } = item;
    if (item.state !== 'waiting') return;
    const opened = await chat.open(author, envelope);
    item.tried = true;
    if (this.closed || item.state !== 'waiting' || this.list.get(item.id) !== item) return;
    // Сказано раньше первого ключа, что дал автор, и этого ключа здесь не будет никогда.
    if (opened.state === 'no-key' && opened.early && !linked)
      return item.at < this.letIn + ENTRY_GRACE_MS ? this.drop(item, true) : this.unread(item);
    if (opened.state === 'no-key' || opened.state === 'no-card') return;
    if (opened.state === 'bad') return this.unread(item);
    item.envelope = '';
    item.held = false;
    if (author === this.me) chat.settle(opened.seq, 'stored');
    const by = asWriter(opened.by);
    const readable = this.read(item, opened);
    if (!this.list.number(item, opened.seq, by) || !readable) return;
    if (item.live && !this.isMine(item) && env.now() - item.came < GIVEN_UP_MS)
      this.meeting.arrived(item.id, {
        ...{ name: by.name ?? t(($) => $.encryption.name.empty), text: null },
        unverified: !by.linked && this.checks(),
      });
  }

  /** Открыть не выйдет никогда: строка остаётся на своём месте, под именем с карточки, — и когда автор уйдёт, тоже. */
  private unread(item: Item): void {
    [item.state, item.envelope, item.held] = ['bad', '', false];
    this.writer(item.author);
  }

  /** Стоят ли в чате знаки «без проверки»: где не проверен никто, об этом говорит шапка. */
  private checks(): boolean {
    const state = this.meeting.encryption.get();
    return !!state && verifies(state);
  }

  /**
   * Строки не будет: автор говорил не этому устройству. Сказанное до того, как человека впустили, — то же, что сказанное до
   * входа: оно в счёте над перепиской. Сказанное при нём, хотя и мимо него, в счёт не идёт: он видит ответы на него, и
   * строка «не удалось прочитать» подскажет спросить, а число сказало бы неправду. Место его в номерах автора не учтено нарочно: до первого прочитанного дыр не ищут, а
   * между двумя прочитанными честный автор раннего не пишет, — там это пропажа, как его ни назови.
   */
  private drop(item: Item, early = item.at < this.letIn): void {
    const { entry } = this;
    if (entry && early && !this.counted(item)) entry.count++;
    this.list.remove(item);
  }

  /** `false` — подпись автора верна, а внутри не то, чем оно названо. */
  private read(item: Item, { kind, payload }: Extract<Opened, { state: 'open' }>): boolean {
    item.state = kind === TEXT ? 'text' : 'newer';
    if (kind === FILE) {
      const note = readFileNote(new Uint8Array(payload));
      if (note === null) item.state = 'bad';
      else if (note !== 'newer') [item.state, item.file] = ['file', note];
      return note !== null;
    }
    if (kind !== TEXT) return true;
    try {
      item.text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(payload);
      return true;
    } catch {
      item.state = 'bad';
      return false;
    }
  }

  /** Попросить ключи у участников, а карточки ушедших — у ядра: одной просьбой, от новых к старым. */
  private ask(items: readonly Item[]): void {
    if (!items.length) return;
    for (const item of items) item.asked = item.asking = true;
    const wants = items.map(({ author, envelope }) => ({ author, envelope }));
    void this.options.chat.recall(wants).then(({ missing }) => {
      if (this.closed) return;
      const hopeless = new Set(missing.filter(({ final }) => final).map(({ envelope }) => envelope));
      for (const item of items) {
        item.asking = false;
        item.hopeless = hopeless.has(item.envelope);
      }
      this.open(items.filter(({ state }) => state === 'waiting'));
    });
  }

  // --- авторы -----------------------------------------------------------------------------------------------------

  /** Моё ли: у открытого — по карточке, которой оно открыто; у закрытого — по строке, если её не занял другой. */
  private isMine({ author, by }: { author: Member; by: Pick<Writer, 'hello'> | null }): boolean {
    if (author === this.me) return true;
    const hello = this.own.get(author);
    if (hello === undefined) return false;
    const card = by ?? this.writer(author);
    return !card || card.hello === hello;
  }

  private admitted(member: Member): boolean {
    const card = this.options.chat.author(member);
    return card?.admitted || (this.self.has(member) && this.isMine({ author: member, by: card }));
  }

  /** Внутри, а этим устройством не впущен. Того, кого здесь уже не застали, это не касается: ключ его ещё ищут. */
  private held(author: Member): boolean {
    return this.inside.has(author) && !this.admitted(author);
  }

  /** Кто сейчас в этой строке; `null` — карточки здесь ещё не видели. */
  private writer(author: Member): Writer | null {
    const card = this.closed || author === this.me ? null : this.options.chat.author(author);
    if (card) this.writers.set(author, asWriter(card));
    return this.writers.get(author) ?? null;
  }

  // --- проход -----------------------------------------------------------------------------------------------------

  private wake(): void {
    const { env } = this.options;
    if (!this.closed) this.soon ??= env.timer(env.now(), () => this.step());
  }

  private step(): void {
    this.soon?.();
    this.alarm?.();
    [this.soon, this.alarm] = [null, null];
    const { env } = this.options;
    const now = env.now();
    let next = Infinity;
    /** Срок вышел; нет — проход повторится к нему. */
    const due = (at: Ms): boolean => {
      if (at > now) next = Math.min(next, at);
      return at <= now;
    };
    this.expire(now, due);
    if (!this.closed) {
      this.hold(now);
      this.askDue(due);
      if (due(this.lookAt)) {
        this.lookAt = Infinity;
        this.look().catch(() => {});
      }
      this.readDue(due);
      this.doubt(now, due);
    }
    this.show(due);
    if (next < Infinity) this.alarm = env.timer(next, () => this.step());
  }

  private expire(now: Ms, due: (at: Ms) => boolean): void {
    const clock = this.meeting.serverNow();
    for (const item of [...this.list.items])
      if (due(Math.max(now + item.until - clock, item.stays))) this.list.remove(item);
  }

  /** Впустили — сообщения встают на свои места, и ждать ключа начинают сейчас. */
  private hold(now: Ms): void {
    const freed: Item[] = [];
    const held = this.remembered((author) => this.held(author));
    for (const item of this.list.items) {
      // Прочитанное остаётся прочитанным, кто бы ни занял эту строку потом.
      if (item.state !== 'waiting') continue;
      const was = item.held;
      item.held = held(item.author);
      if (was && !item.held) {
        item.since = now;
        freed.push(item);
      }
    }
    if (freed.length) this.open(freed);
    if (!this.entry) return;
    // Автор ушёл, не дав ключа ни разу, а другому вошедшему по коду его не расскажут.
    const gone = ({ state, tried, author, at }: Item) =>
      state === 'waiting' && tried && at < this.letIn && !this.inside.has(author);
    for (const item of this.list.items.filter(gone)) this.drop(item);
  }

  private askDue(due: (at: Ms) => boolean): void {
    // Вошедшему по коду прежнего не рассказывает никто.
    if (!this.options.linked || this.queue.size || this.pumping) return;
    const items = this.list.items.filter(
      ({ state, held, tried, asked, live, since }) =>
        state === 'waiting' && !held && tried && !asked && (!live || due(since + ASKED_MS)),
    );
    this.ask(items.reverse().slice(0, ASK_PORTION));
    // Остальные — следующим ходом: порядок просьб от этого не меняется.
    if (items.length > ASK_PORTION) this.wake();
  }

  private readDue(due: (at: Ms) => boolean): void {
    if (!this.entered) return;
    if (!this.reads) {
      const settled = this.okAt < Infinity && this.meeting.chatOpen.get();
      if (!settled && !due(this.okAt + SETTLED_MS) && !due(this.startedAt + PATIENCE_MS)) return;
      this.reads = true;
      return void this.shownRead(this.history.refresh());
    }
    const { hint, history } = this;
    if (history.reading) return;
    if (history.owed && due(history.againAt)) return void history.refresh();
    // Пока чтение не удалось, за последним отдельно не ходят: его принесёт повтор — свой или по нажатию.
    if (!hint || history.failedAt !== null) return;
    if (this.here(hint.last) || !due(hint.at + HINT_MS)) return;
    // Второй раз за одним и тем же не ходят: его могло уже и не быть.
    hint.at = Infinity;
    history.cut();
    void history.refresh();
  }

  /** Чего не хватает — после срока и после того, как последняя страница перечитана. */
  private doubt(now: Ms, due: (at: Ms) => boolean): void {
    due(this.beatAt);
    const { chat } = this.options;
    const { history } = this;
    const former = this.suspicions;
    this.suspicions = this.list
      // Отметку дала та карточка, что в строке сейчас.
      .gaps(
        (author, { hello }) => (chat.author(author)?.hello === hello ? chat.claimed(author) : 0),
        history.present,
      )
      // Свои дыры видны другим: это сгоревшие номера, и человек о них знает — отправка ему отказала.
      .filter((gap) => !this.isMine(gap) && (gap.before || gap.count <= CLAIM_MAX))
      .map((gap) => {
        const known = former.find((one) => sameGap(one, gap));
        return { ...gap, since: known?.since ?? now, row: known?.row ?? null };
      });
    let unread = false;
    for (const gap of this.suspicions) {
      const { author, by, after, count, before, row } = gap;
      const at = gap.since + (before ? GAP_MS : CLAIM_MS);
      if (!due(at)) continue;
      if (history.readAt < at) {
        unread = true;
        continue;
      }
      const id = `gap:${by.hello}:${after}`;
      if (row?.id === id && row.count === count) continue;
      const said = before?.at ?? row?.at ?? this.meeting.serverNow();
      gap.row = { kind: 'gap', id, author, name: by.name, at: said, count };
    }
    if (unread && this.reads && !history.reading && due(history.againAt)) void history.refresh();
  }

  // --- экран ------------------------------------------------------------------------------------------------------

  private show(due: (at: Ms) => boolean): void {
    const items = this.list.items.filter(({ held }) => !held);
    // Прежнее, о котором спросить больше некого, — одной строкой над перепиской, а не вереницей непрочитанных.
    const lost = this.options.linked ? items.findIndex((item) => !lostPast(item)) : 0;
    const beyond = lost < 0 ? items.length : lost;
    const rows: ChatRow[] = [];
    // Дыра по отметке стоит там, где её заметили, а не после чужих слов, сказанных позже.
    const loose = this.suspicions
      .flatMap(({ before, row }) => (before || !row ? [] : [row]))
      .sort((a, b) => a.at - b.at);
    const writer = this.remembered((author) => this.writer(author));
    for (const item of items.slice(beyond)) {
      while (loose.length && loose[0]!.at < item.at) rows.push(loose.shift()!);
      for (const { before, row } of this.suspicions) if (before === item && row) rows.push(row);
      const row = this.row(item, writer, due);
      if (row) rows.push(row);
    }
    rows.push(...loose);
    const view: ChatView = {
      rows,
      earlier: this.earlierNow(beyond > 0),
      before: beyond > 0 ? { count: beyond, why: 'nobody' } : this.beforeEntry(),
    };
    const { chat } = this.meeting;
    if (!same(chat.get(), view)) chat.set(view);
  }

  private earlierNow(unreadable: boolean): ChatView['earlier'] {
    const { history, hint } = this;
    if (this.closed) return 'none';
    if (this.pressed) return 'loading';
    if (history.failedAt !== null) return 'failed';
    if (!this.reads) return hint ? 'loading' : 'none';
    // Самое старое из прочитанного уже некому открыть: дальше было бы то же.
    return history.more && !unreadable ? 'more' : 'none';
  }

  /** Сколько было сказано до входа по коду. Снимок мог сосчитать и то, что пришло уже при мне. */
  private beforeEntry(): ChatView['before'] {
    const { entry } = this;
    if (!entry) return null;
    for (const item of this.list.items) {
      if (!this.counted(item)) break;
      // Ждущее ещё может оказаться ранним, и число не должно прыгать.
      if (item.state !== 'waiting') entry.shown.add(item.id);
    }
    const count = entry.count - entry.shown.size;
    return count > 0 ? { count, why: 'code' } : null;
  }

  /** Сосчитало ли это сообщение ядро в снимке, с которым человек вошёл. */
  private counted({ id, at }: Item): boolean {
    const entry = this.entry!;
    if (at < this.history.floor || id === entry.last) return true;
    entry.at ??= (entry.last && this.list.get(entry.last)?.at) || null;
    return entry.at !== null && (at < entry.at || (at === entry.at && id < entry.last!));
  }

  private row(
    item: Item,
    writer: (author: Member) => Writer | null,
    due: (at: Ms) => boolean,
  ): ChatRow | null {
    const body = this.body(item, due);
    if (!body) return null;
    const { id, author, at, row } = item;
    const { name, linked } = item.by ?? writer(author) ?? { name: null, linked: null };
    const own = this.isMine(item);
    if (
      row?.kind === 'message' &&
      row.own === own &&
      row.name === name &&
      row.linked === linked &&
      row.body.state === body.state
    )
      return row;
    return (item.row = { kind: 'message', id, author, own, name, linked, at, body });
  }

  private body(item: Item, due: (at: Ms) => boolean): ChatBody | null {
    const { state, text, file, since, live, asking } = item;
    if (state === 'text') return { state, text };
    if (state === 'file') {
      const name = fileName(file!.name);
      return { state, name, size: file!.size, executable: executable(name) };
    }
    if (state === 'newer') return { state };
    if (state === 'bad') return { state: 'unreadable' };
    if (!due(since + SHOWN_MS)) return null;
    // Ключи к длинной истории участники отдают порциями: пока ответа нет, она ещё не «не прочитана».
    const over = live ? due(since + GIVEN_UP_MS) : due(since + PAST_GIVEN_UP_MS) && !asking;
    return { state: over ? 'unreadable' : 'opening' };
  }

  /** Ответ об авторе — один на проход. */
  private remembered<T>(of: (author: Member) => T): (author: Member) => T {
    const answers = new Map<Member, T>();
    return (author) => {
      if (!answers.has(author)) answers.set(author, of(author));
      return answers.get(author)!;
    };
  }
}

const asWriter = ({ hello, name, linked }: By): Writer => ({ hello, name: shownName(name), linked });

/** Та же дыра — и то, что осталось от неё, когда часть нашлась: ждать остатку заново незачем. */
const sameGap = (known: Gap, now: Gap) =>
  known.by.hello === now.by.hello &&
  (known.after === now.after ||
    (now.before !== null &&
      known.before !== null &&
      known.after < now.after &&
      now.after < known.before.seq));

const lostPast = ({ state, live, hopeless }: Item) => state === 'waiting' && !live && hopeless;

function same(a: ChatView | null, b: ChatView): boolean {
  return (
    a !== null &&
    a.earlier === b.earlier &&
    a.before?.count === b.before?.count &&
    a.before?.why === b.before?.why &&
    a.rows.length === b.rows.length &&
    a.rows.every((row, at) => row === b.rows[at])
  );
}
