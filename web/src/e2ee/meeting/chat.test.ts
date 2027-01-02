import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiError, type RoomApi } from '../../api/client';
import type { Message, MessagePage, Snapshot } from '../../api/types';
import type { Attached, ChatRow, ChatView, ChatWait, FileSave, Unsent } from '../../core/chat-view';
import type { Wire, WireSignal } from '../../core/e2ee-wire';
import type { EncryptionState } from '../../core/meeting-encryption';
import type { Meeting } from '../../core/meeting';
import type { OwnRow } from '../../core/recent';
import { Store } from '../../core/store';
import { Uploader } from '../../core/uploader';
import { buildFileNote } from '../csk1';
import type { Opened, SessionChat } from '../csk1/shell';
import { FakeClock } from '../csk1/shell/testing';
import { EncryptedChat } from './chat';
import type { ChatPast } from './chat-past';

const ROOM = '10111213-1415-1617-1819-1a1b1c1d1e1f';
/** Часы ядра в начале встречи. */
const EPOCH = 1_000_000;
const [ME, ANNA, BORIS] = ['me', 'anna', 'boris'];

/** Сеанс ключей глазами чата: что открывается, решает тест. Конверт — `автор|номер|вид|текст`. */
class Keys implements SessionChat {
  readonly shut = new Set<string>();
  /** Из закрытых — сказанное раньше, чем автор дал этому устройству первый ключ. */
  readonly early = new Set<string>();
  readonly cards = new Map<string, string>([
    [ANNA, 'Анна'],
    [BORIS, 'Борис'],
  ]);
  readonly strangers = new Set<string>();
  /** Чья карточка не доказывает ссылки. */
  readonly unproven = new Set<string>();
  readonly claims = new Map<string, number>();
  readonly recalls: string[][] = [];
  /** Строка этого устройства. */
  me = ME;
  /** Под какой карточкой эту строку знает сеанс; обычно — «card <строка>». */
  readonly hellos = new Map<string, string>();
  /** Кого спросить не у кого. */
  final = true;
  opens = 0;
  settled: string[] = [];
  private readonly listeners = new Set<() => void>();
  private seq = 0;

  seal = async (kind: number, payload: Uint8Array) =>
    ({
      ok: true,
      envelope: sealed(this.me, ++this.seq, new TextDecoder().decode(payload), kind),
      seq: this.seq,
    }) as const;
  settle = (seq: number, fate: string) => void this.settled.push(`${seq} ${fate}`);
  open = async (author: string, envelope: string): Promise<Opened> => {
    this.opens++;
    if (envelope === 'bad') return { state: 'bad' };
    if (!this.cards.has(author) && author !== this.me) return { state: 'no-card' };
    if (this.strangers.has(author)) return { state: 'no-key', g: 1 };
    if (this.shut.has(envelope))
      return { state: 'no-key', g: 1, ...(this.early.has(envelope) && { early: true as const }) };
    const [, seq, kind, text] = envelope.split('|') as [string, string, string, string];
    const by = this.by(author);
    return { state: 'open', g: 1, seq: +seq, kind: +kind, payload: new TextEncoder().encode(text), by };
  };
  private by = (member: string) => ({
    hello: this.hellos.get(member) ?? `card ${member}`,
    name: member === this.me ? `server ${member}` : this.cards.get(member)!,
    linked: !this.unproven.has(member),
  });
  recall = async (wants: readonly { author: string; envelope: string }[]) => {
    this.recalls.push(wants.map(({ envelope }) => envelope));
    return {
      missing: wants
        .filter(({ author, envelope }) => this.shut.has(envelope) || !this.cards.has(author))
        .map((want) => ({ ...want, final: this.final })),
    };
  };
  author = (member: string) =>
    this.cards.has(member) || member === this.me
      ? { ...this.by(member), avatar: new Uint8Array(), admitted: !this.strangers.has(member) }
      : null;
  claimed = (author: string) => this.claims.get(author) ?? 0;
  onChange = (listener: () => void) => {
    this.listeners.add(listener);
    return () => void this.listeners.delete(listener);
  };
  /** Ключ пришёл или автора впустили. */
  learn(...envelopes: string[]) {
    for (const envelope of envelopes) this.shut.delete(envelope);
    for (const listener of [...this.listeners]) listener();
  }
}

const sealed = (author: string, seq: number, text = `${author} ${seq}`, kind = 1) =>
  [author, seq, kind, text].join('|');

let clock: FakeClock;
let keys: Keys;
let sequence: number;

interface Options {
  linked?: boolean;
  past?: ChatPast | null;
  /** Прежние свои строки из хранилища вкладки. */
  rows?: OwnRow[];
  me?: string;
  /** Кто внутри, кроме меня. */
  people?: string[];
  /** Переписка, которую уже хранит ядро, от старых к новым. */
  stored?: Message[];
  /** Ядро до страниц: переписка — в снимке, а страницы — 404. */
  old?: boolean;
  /** Что в поле ввода уже набрано. */
  draft?: string;
  /** Что над ним уже прикреплено. */
  attached?: readonly Attached[];
  /** Страницы не читаются с самого начала. */
  offline?: boolean;
}

/** Что связка говорит встрече о пришедшем. */
type Heard = Parameters<Meeting['arrived']>[1];

let made = 0;
const said = (author: string, seq: number, over: Partial<Message> = {}): Message => ({
  id: `m${String(++made).padStart(4, '0')}`,
  participantId: author,
  name: 'имя от сервера',
  text: sealed(author, seq),
  createdAt: EPOCH + clock.now,
  expiresAt: EPOCH + clock.now + 86_400_000,
  ...over,
});

/** Встреча: ядро со страницами по 50 и канал. */
function room({
  me = ME,
  linked = true,
  past = null,
  rows = [],
  people = [ANNA, BORIS],
  stored = [],
  old = false,
  draft = '',
  attached = [],
  offline = false,
}: Options = {}) {
  const listeners = new Set<(signal: WireSignal) => void>();
  const pages: (string | undefined)[] = [];
  let broken: Error | null = offline ? new TypeError('offline') : null;
  let inside = [me, ...people];
  let slow = 0;
  keys.me = me;
  const snapshot = (over: Partial<Snapshot> = {}) =>
    ({
      ...{ id: ROOM, sequence: ++sequence, e2ee: 2, serverTime: EPOCH + clock.now, closedAt: null },
      participants: inside.map((id) => ({ id, name: `server ${id}`, status: 'CONNECTED', service: null })),
      messages: old ? [...stored] : [],
      ...(old ? {} : { chat: { count: stored.length, last: stored.at(-1)?.id ?? null } }),
      ...over,
    }) as unknown as Snapshot;
  const admission = {
    roomId: ROOM,
    participantId: me,
    credential: 'x',
    inviteUrl: null,
    snapshot: snapshot(),
  };
  const bare = (full: Snapshot): Snapshot => ({ ...full, messages: [] });
  const heard: ({ id: string } & Heard)[] = [];
  const sent: { envelope?: string; text?: string }[] = [];
  const read = async (before?: string): Promise<MessagePage> => {
    pages.push(before);
    if (slow) await new Promise<void>((resolve) => clock.timer(clock.now + slow, resolve));
    if (broken) throw broken;
    if (old) throw new ApiError(404, 'NOT_FOUND', 'x');
    const until = before === undefined ? stored.length : stored.findIndex(({ id }) => id === before);
    const from = Math.max(0, until - 50);
    return { messages: stored.slice(from, until).reverse(), older: from > 0 ? stored[from]!.id : null };
  };
  const meeting = {
    admission: admission as never,
    chat: new Store<ChatView | null>(null),
    ...{ waiting: new Store<ChatWait | null>(null), draft: new Store(draft), unsent: new Store<Unsent>('') },
    ...{
      attached: new Store(attached),
      saves: new Store<ReadonlyMap<string, FileSave>>(new Map()),
    },
    uploader: new Uploader({} as RoomApi, () => {}),
    chatOpen: new Store(false),
    serverNow: () => EPOCH + clock.now,
    encryption: new Store<EncryptionState | null>({ hasLink: linked, telegram: false } as EncryptionState),
    arrived: (id: string, what: Heard) => void heard.push({ id, ...what }),
    wire: {
      send: async (command: { envelope?: string }) => (sent.push(command), {} as never),
      cards: async () => [],
      reread: async () => null,
      messages: read,
      files: {} as Wire['files'],
      subscribe: (listener: (signal: WireSignal) => void) => {
        listeners.add(listener);
        listener({ type: 'socket', connected: true });
        listener({ type: 'snapshot', snapshot: bare(admission.snapshot) });
        return () => void listeners.delete(listener);
      },
    },
  };
  const tell = (signal: WireSignal) => {
    for (const listener of [...listeners]) listener(signal);
  };
  const chat = new EncryptedChat(meeting, {
    ...{ chat: keys, linked, past, rows },
    env: { now: () => clock.now, timer: (at, fire) => clock.timer(at, fire) },
  });
  const updates = vi.fn();
  meeting.chat.subscribe(updates);
  const view = () => meeting.chat.get()!;
  return {
    ...{ chat, meeting, pages, heard, sent, updates, stored, view, listeners },
    /** Ключи встали: история — через пять секунд. */
    ready: () => {
      chat.started();
      chat.viewed({ overall: 'ok' });
    },
    /** Ядро приняло сообщение; `lost` — событие сюда не дошло. */
    say: (message: Message, { lost = false, live = true } = {}) => {
      stored.push(message);
      if (!lost) tell({ type: 'message', message, live });
      return message;
    },
    /** Снимок сменился: кто внутри. */
    people: (...members: string[]) => {
      inside = [me, ...members];
      const full = snapshot();
      if (full.messages.length) tell({ type: 'history', messages: full.messages });
      tell({ type: 'snapshot', snapshot: bare(full) });
    },
    /** Сокет вернулся со снимком вместо событий. */
    back: (over: Partial<Snapshot> = {}) => {
      const full = snapshot(over);
      if (full.messages.length) tell({ type: 'history', messages: full.messages });
      tell({ type: 'snapshot', snapshot: bare(full) });
      tell({ type: 'gap' });
    },
    beat: (from: string) => tell({ type: 'packet', packet: { kind: 'beat', from, data: '', box: null } }),
    breakPages: (error: Error | null) => void (broken = error),
    slowPages: (ms: number) => void (slow = ms),
  };
}
type Room = ReturnType<typeof room>;

/** Строки словами: текст, состояние или «−N» на месте дыры. */
const words = ({ view }: Room) =>
  view().rows.map((row) =>
    row.kind === 'gap' ? `−${row.count}` : row.body.state === 'text' ? row.body.text : row.body.state,
  );

beforeEach(() => {
  clock = new FakeClock();
  keys = new Keys();
  [sequence, made] = [1, 0];
});

describe('приём', () => {
  it('открытое — сразу, с именем из карточки, а не от сервера; звук, непрочитанное и уведомление — один раз и без текста', async () => {
    const it = room();
    const message = it.say(said(BORIS, 1, { text: sealed(BORIS, 1, 'привет') }));
    await clock.advance(0);
    const row = {
      kind: 'message',
      id: message.id,
      author: BORIS,
      own: false,
      name: 'Борис',
      linked: true,
      at: message.createdAt,
    };
    expect(it.view()).toEqual({
      rows: [{ ...row, body: { state: 'text', text: 'привет' } }],
      ...{ earlier: 'none', before: null },
    });
    keys.learn();
    await clock.advance(20_000);
    expect(it.heard).toEqual([{ id: message.id, name: 'Борис', text: null, unverified: false }]);
  });

  it('файл: имя, знак «может запустить программу» и то, что сохранится, — об одном и том же имени', async () => {
    const it = room();
    const note = (name: string) =>
      new TextDecoder().decode(
        buildFileNote({
          ...{ id: '41414141-4141-4141-4141-414141414141', size: 10, name },
          key: new Uint8Array(32).fill(0x41),
        }),
      );
    for (const [at, name] of ['план.pdf', 'установка.exe', 'установка.exe. '].entries())
      it.say(said(BORIS, at + 1, { text: sealed(BORIS, at + 1, note(name), 2) }));
    await clock.advance(0);
    const shown = it.view().rows.map((row) => (row.kind === 'message' ? row.body : row));
    expect(shown).toEqual([
      { state: 'file', name: 'план.pdf', size: 10, executable: false },
      { state: 'file', name: 'установка.exe', size: 10, executable: true },
      { state: 'file', name: 'установка.exe', size: 10, executable: true },
    ]);
  });

  it('ключа нет: секунду — ничего, дальше «расшифровываем», через две — просьба, через десять — «не удалось»; ключ пришёл — открылось', async () => {
    const it = room();
    const message = said(BORIS, 1);
    keys.shut.add(message.text);
    it.say(message);
    await clock.advance(999);
    expect(words(it)).toEqual([]);
    await clock.advance(1);
    expect(words(it)).toEqual(['opening']);
    expect(keys.recalls).toEqual([]);
    await clock.advance(1000);
    expect(keys.recalls).toEqual([[message.text]]);
    await clock.advance(7999);
    expect(words(it)).toEqual(['opening']);
    await clock.advance(1);
    expect(words(it)).toEqual(['unreadable']);
    keys.learn(message.text);
    await clock.advance(0);
    expect(words(it)).toEqual(['boris 1']);
    // Поздно: человек об этом сообщении уже знает.
    expect(it.heard).toEqual([]);
    expect(keys.recalls).toHaveLength(1);
  });

  it('ключ пришёл на третьей секунде — звук при открытии', async () => {
    const it = room();
    const message = said(BORIS, 1);
    keys.shut.add(message.text);
    it.say(message);
    await clock.advance(3000);
    expect(it.heard).toEqual([]);
    keys.learn(message.text);
    await clock.advance(0);
    expect(it.heard).toHaveLength(1);
  });

  it('ключ узнали, пока сообщение как раз пробовали открыть, — пробуют ещё раз', async () => {
    const it = room();
    const message = said(BORIS, 1);
    const { open } = keys;
    keys.open = async (author, envelope) => {
      keys.open = open;
      keys.shut.add(envelope);
      const answer = await open(author, envelope);
      keys.learn(envelope);
      return answer;
    };
    it.say(message);
    await clock.advance(0);
    expect(words(it)).toEqual(['boris 1']);
  });

  it('досказанное после обрыва показано без звука; своё — без звука и своей строкой; карточки нет — имени нет', async () => {
    const it = room({ people: [BORIS] });
    it.say(said(BORIS, 1), { live: false });
    it.say(said(ME, 1));
    keys.cards.delete(ANNA);
    it.say(said(ANNA, 1));
    await clock.advance(1000);
    expect(it.heard).toEqual([]);
    expect(it.view().rows).toMatchObject([
      { author: BORIS, own: false },
      { author: ME, own: true, name: 'server me' },
      { author: ANNA, own: false, name: null, body: { state: 'opening' } },
    ]);
    expect(keys.settled).toEqual(['1 stored']);
  });

  it('не то внутри: не конверт и не текст — «не удалось», незнакомый вид — «новая версия»', async () => {
    const it = room();
    const { open } = keys;
    keys.open = async (author, envelope) =>
      envelope.endsWith('|torn')
        ? ({ ...(await open(author, sealed(author, 3))), payload: new Uint8Array([0xff, 0xfe]) } as Opened)
        : open(author, envelope);
    it.say(said(BORIS, 0, { text: 'bad' }));
    it.say(said(BORIS, 2, { text: sealed(BORIS, 2, 'x', 7) }));
    it.say(said(BORIS, 3, { text: sealed(BORIS, 3, 'torn') }));
    await clock.advance(0);
    expect(words(it)).toEqual(['unreadable', 'newer', 'unreadable']);
    // О новом виде человеку сказать стоит, о непрочитанном — нечего.
    expect(it.heard).toHaveLength(1);
  });

  it('порядок — ядра, хотя короткое пришло сокетом раньше длинного по HTTP', async () => {
    const it = room();
    const [long, short] = [said(BORIS, 1), said(ANNA, 1, { createdAt: EPOCH + clock.now + 5 })];
    it.say(short);
    it.say(long);
    await clock.advance(0);
    expect(words(it)).toEqual(['boris 1', 'anna 1']);
  });

  it('повтор сервера под новым номером не показан и не звучит второй раз', async () => {
    const it = room();
    const { text } = it.say(said(BORIS, 1));
    await clock.advance(100);
    it.say(said(BORIS, 1, { text }));
    await clock.advance(100);
    expect(words(it)).toEqual(['boris 1']);
    expect(it.heard).toHaveLength(1);
  });

  it('история и досказанное уходят по сроку ядра, а пришедшее при мне стоит не меньше десяти минут, какой бы срок ни был назван', async () => {
    const soon = () => ({ expiresAt: EPOCH + clock.now + 60_000 });
    const it = room({ stored: [said(BORIS, 1, soon())] });
    it.ready();
    await clock.advance(6000);
    it.say(said(BORIS, 2, soon()));
    it.say(said(BORIS, 3, soon()), { live: false });
    it.say(said(BORIS, 4, { expiresAt: EPOCH + clock.now - 1 }));
    it.say(said(BORIS, 5));
    await clock.advance(53_999);
    expect(words(it)).toEqual(['boris 1', 'boris 2', 'boris 3', 'boris 4', 'boris 5']);
    await clock.advance(1);
    expect(words(it)).toEqual(['boris 2', 'boris 3', 'boris 4', 'boris 5']);
    await clock.advance(6000);
    expect(words(it)).toEqual(['boris 2', 'boris 4', 'boris 5']);
    await clock.advance(600_000 - 60_001);
    expect(words(it)).toEqual(['boris 2', 'boris 4', 'boris 5']);
    await clock.advance(1);
    expect(words(it)).toEqual(['boris 5']);
  });

  it('уведомление о сообщении вошедшего по коду об этом и говорит — там же, где знак стоит в чате', async () => {
    keys.unproven.add(BORIS);
    const it = room();
    const told = async (author: string, seq: number) => {
      it.say(said(author, seq));
      await clock.advance(0);
      return it.heard.at(-1)!.unverified;
    };
    expect([await told(BORIS, 1), await told(ANNA, 1)]).toEqual([true, false]);
    // Во встрече, где проверить нельзя никого, знака нет ни у кого.
    it.meeting.encryption.set({ hasLink: true, telegram: true } as EncryptionState);
    expect(await told(BORIS, 2)).toBe(false);
    it.meeting.encryption.set({ hasLink: false, telegram: false } as EncryptionState);
    expect(await told(BORIS, 3)).toBe(false);
  });
});

describe('невпущенный', () => {
  it('пока он внутри, его сообщений не видно, не просят и не слышно; впустили — встают на свои места', async () => {
    keys.strangers.add(BORIS);
    const it = room();
    it.say(said(ANNA, 1));
    it.say(said(BORIS, 1));
    it.say(said(ANNA, 2));
    await clock.advance(60_000);
    expect(words(it)).toEqual(['anna 1', 'anna 2']);
    expect(keys.recalls).toEqual([]);
    keys.strangers.delete(BORIS);
    keys.learn();
    await clock.advance(0);
    expect(words(it)).toEqual(['anna 1', 'boris 1', 'anna 2']);
    expect(it.heard.map(({ name }) => name)).toEqual(['Анна', 'Анна']);
  });

  it('впустили, а ключ ещё в пути — ждать начинают с этого мига', async () => {
    keys.strangers.add(BORIS);
    const it = room();
    const message = said(BORIS, 1);
    keys.shut.add(message.text);
    it.say(message);
    await clock.advance(60_000);
    keys.strangers.delete(BORIS);
    keys.learn();
    await clock.advance(1500);
    expect(words(it)).toEqual(['opening']);
  });

  it('вышел невпущенным — сказанное при мне пропало, и вернуться ему неоткуда', async () => {
    keys.strangers.add(BORIS);
    const it = room();
    it.say(said(BORIS, 1));
    await clock.advance(5000);
    it.people(ANNA);
    keys.strangers.delete(BORIS);
    keys.learn();
    it.ready();
    await clock.advance(20_000);
    expect(it.pages).toHaveLength(1);
    expect(words(it)).toEqual([]);
  });

  it('автор ушёл раньше, чем это устройство вошло, — обычная история: карточку и ключ ищут', async () => {
    keys.cards.delete(BORIS);
    const it = room({ people: [ANNA], stored: [said(BORIS, 1), said(ANNA, 1)] });
    it.ready();
    await clock.advance(6000);
    expect(keys.recalls).toEqual([[it.stored[0]!.text]]);
    keys.final = false;
    keys.cards.set(BORIS, 'Борис');
    keys.learn();
    await clock.advance(0);
    expect(it.view().rows).toMatchObject([{ name: 'Борис', body: { text: 'boris 1' } }, { name: 'Анна' }]);
  });
});

describe('история', () => {
  /** Сказано до входа. */
  const talk = (count: number) =>
    Array.from({ length: count }, (_, n) => said(ANNA, n + 1, { createdAt: EPOCH - 1000 + n }));

  it('вошёл по ссылке: последняя страница — сама, через пять секунд после ключей, одним запросом; без звука', async () => {
    const it = room({ stored: talk(3) });
    await clock.advance(1000);
    expect(it.view()).toEqual({ rows: [], earlier: 'loading', before: null });
    it.ready();
    await clock.advance(4999);
    expect(it.pages).toEqual([]);
    await clock.advance(1);
    expect(it.pages).toEqual([undefined]);
    expect(words(it)).toEqual(['anna 1', 'anna 2', 'anna 3']);
    expect(it.view()).toMatchObject({ earlier: 'none', before: null });
    expect(it.heard).toEqual([]);
    await clock.advance(60_000);
    expect(it.pages).toHaveLength(1);
  });

  it('открыли панель — сразу, как встали ключи', async () => {
    const it = room({ stored: talk(1) });
    it.meeting.chatOpen.set(true);
    await clock.advance(3000);
    expect(it.pages).toEqual([]);
    it.ready();
    await clock.advance(0);
    expect(words(it)).toEqual(['anna 1']);
  });

  it('у кого-то ключи так и не встали — история ждёт его не вечно', async () => {
    const it = room({ stored: talk(1) });
    it.chat.started();
    it.chat.viewed({ overall: 'no-key' });
    await clock.advance(14_999);
    expect(it.pages).toEqual([]);
    await clock.advance(1);
    expect(words(it)).toEqual(['anna 1']);
  });

  it('раньше — по нажатию, страницами, до начала', async () => {
    const it = room({ stored: talk(120) });
    it.ready();
    await clock.advance(5000);
    expect([it.view().rows.length, it.view().earlier]).toEqual([50, 'more']);
    const reading = it.chat.earlier();
    await clock.advance(0);
    await reading;
    await clock.advance(0);
    expect([it.view().rows.length, it.view().earlier]).toEqual([100, 'more']);
    void it.chat.earlier();
    await clock.advance(0);
    expect([it.view().rows.length, it.view().earlier]).toEqual([120, 'none']);
    expect(words(it)[0]).toBe('anna 1');
    expect(it.pages).toHaveLength(3);
  });

  it('прочитано до начала, и последнюю страницу перечитали ради дыры — раньше по-прежнему ничего нет', async () => {
    const it = room({ stored: talk(120) });
    it.ready();
    await clock.advance(5000);
    for (const _ of [1, 2]) {
      void it.chat.earlier();
      await clock.advance(0);
    }
    expect([it.view().rows.length, it.view().earlier]).toEqual([120, 'none']);
    it.say(said(BORIS, 1));
    it.say(said(BORIS, 3));
    await clock.advance(20_000);
    expect(words(it).slice(-3)).toEqual(['boris 1', '−1', 'boris 3']);
    expect([it.pages.length, it.view().earlier]).toEqual([4, 'none']);
  });

  it('прочитано до начала, и после разрыва страница дошла до прежнего — раньше по-прежнему ничего нет', async () => {
    const it = room({ stored: talk(120) });
    it.ready();
    await clock.advance(5000);
    for (const _ of [1, 2]) {
      void it.chat.earlier();
      await clock.advance(0);
    }
    it.say(said(ANNA, 121), { lost: true });
    it.back();
    await clock.advance(0);
    expect([it.pages.length, it.view().rows.length, it.view().earlier]).toEqual([4, 121, 'none']);
  });

  it('непрочитанное раньше остаётся за кнопкой, и перечитанная последняя страница его не отодвигает', async () => {
    const it = room({ stored: talk(300) });
    it.ready();
    await clock.advance(5000);
    void it.chat.earlier();
    await clock.advance(0);
    it.say(said(BORIS, 1));
    it.say(said(BORIS, 3));
    await clock.advance(20_000);
    expect([it.pages.length, it.view().earlier]).toEqual([3, 'more']);
    void it.chat.earlier();
    await clock.advance(0);
    // Сто строк, две Бориса, дыра между ними — и следующие пятьдесят.
    expect(it.view().rows).toHaveLength(100 + 3 + 50);
  });

  it('первая страница не прочиталась, а при человеке сказано больше, чем на двух: «раньше» доводит до начала', async () => {
    const it = room({ stored: talk(80) });
    it.breakPages(new TypeError('offline'));
    it.ready();
    await clock.advance(5000);
    for (let n = 1; n <= 105; n++) it.say(said(BORIS, n));
    await clock.advance(100);
    it.breakPages(null);
    const seen: [number, string][] = [];
    for (let press = 0; press < 4; press++) {
      void it.chat.earlier();
      await clock.advance(100);
      seen.push([it.view().rows.length, it.view().earlier]);
    }
    expect(seen).toEqual([
      [105, 'more'],
      [105, 'more'],
      [150, 'more'],
      [185, 'none'],
    ]);
  });

  describe('последняя страница не прочиталась', () => {
    /** Когда просили страницы: в секундах от первой просьбы. */
    const asking = (it: Room) => {
      const times: number[] = [];
      it.pages.push = (...pages) => {
        times.push(clock.now);
        return Array.prototype.push.apply(it.pages, pages);
      };
      return { times, from: () => times.splice(0).map((at, _, [first]) => (at - first!) / 1000) };
    };
    const failing = async () => {
      const it = room({ stored: talk(3) });
      it.breakPages(new TypeError('offline'));
      it.slowPages(200);
      it.ready();
      return { it, ...asking(it) };
    };

    it('её повторяют сами — через 5, 15 и 45 секунд после каждой неудачи, — а дальше её повторит человек', async () => {
      const { it, from } = await failing();
      await clock.advance(1000);
      const states: string[] = [];
      it.meeting.chat.subscribe(() => states.push(it.view().earlier));
      await clock.advance(600_000);
      expect(from()).toEqual([0, 5.2, 20.4, 65.6]);
      // Повтор экрана не трогает: «не вышло» стоит, пока не вышло.
      expect(states).toEqual(['failed']);
      // Нажатие — и счёт заново.
      void it.chat.earlier();
      await clock.advance(600_000);
      expect(from()).toEqual([0, 5.2, 20.4, 65.6]);
      expect(states).toEqual(['failed', 'loading', 'failed']);
    });

    it('повтор удался — строки на месте, и больше не просят', async () => {
      const { it, from } = await failing();
      await clock.advance(12_000);
      it.breakPages(null);
      await clock.advance(600_000);
      expect(from()).toEqual([0, 5.2, 20.4]);
      expect([words(it), it.view().earlier]).toEqual([['anna 1', 'anna 2', 'anna 3'], 'none']);
    });

    it('новый обрыв — счёт заново', async () => {
      const { it, from } = await failing();
      await clock.advance(15_000);
      expect(from()).toEqual([0, 5.2]);
      it.say(said(ANNA, 4), { lost: true });
      it.back();
      await clock.advance(600_000);
      expect(from()).toEqual([0, 5.2, 20.4, 65.6]);
    });

    it('и дыра, ради которой её тоже ждут, просьб не прибавляет', async () => {
      const { it, from } = await failing();
      it.say(said(BORIS, 1));
      it.say(said(BORIS, 3));
      await clock.advance(600_000);
      expect(from()).toEqual([0, 5.2, 20.4, 65.6]);
      expect(words(it)).toEqual(['boris 1', 'boris 3']);
    });
  });

  it('пока страница едет — «загружаем»; не вышло — «не вышло», само не повторяется, а по нажатию — та же страница', async () => {
    const it = room({ stored: talk(60) });
    it.ready();
    await clock.advance(5000);
    it.breakPages(new TypeError('offline'));
    it.slowPages(300);
    const states: string[] = [];
    it.meeting.chat.subscribe(() => states.push(it.view().earlier));
    void it.chat.earlier();
    await clock.advance(60_000);
    expect(states).toEqual(['loading', 'failed']);
    expect(it.pages).toHaveLength(2);
    it.breakPages(null);
    void it.chat.earlier();
    await clock.advance(300);
    expect([it.view().rows.length, it.view().earlier]).toEqual([60, 'none']);
    expect(it.pages[2]).toBe(it.pages[1]);
  });

  it('ключей ни у кого нет — вместо строк одно число над перепиской; пришёл тот, у кого есть, — строки', async () => {
    const it = room({ stored: talk(4) });
    for (const { text } of it.stored.slice(0, 3)) keys.shut.add(text);
    it.ready();
    await clock.advance(6000);
    expect(it.view()).toMatchObject({ before: { count: 3, why: 'nobody' }, earlier: 'none' });
    expect(words(it)).toEqual(['anna 4']);
    // Просьба одна, и первым в ней — самое новое.
    expect(keys.recalls).toEqual([
      it.stored
        .slice(0, 3)
        .map(({ text }) => text)
        .reverse(),
    ]);
    keys.learn(...it.stored.map(({ text }) => text));
    await clock.advance(0);
    expect(words(it)).toEqual(['anna 1', 'anna 2', 'anna 3', 'anna 4']);
    expect(it.view().before).toBeNull();
  });

  it('спросить есть кого, а ключа всё нет — это ещё не «никого»: строка истории ждёт тридцать секунд, а не десять', async () => {
    keys.final = false;
    const it = room({ stored: talk(1) });
    keys.shut.add(it.stored[0]!.text);
    it.ready();
    await clock.advance(5000 + 29_999);
    expect(words(it)).toEqual(['opening']);
    expect(it.view().before).toBeNull();
    await clock.advance(1);
    expect(words(it)).toEqual(['unreadable']);
  });

  it('автор закрыл вкладку, и его слова открылись на двадцать второй секунде: «не удалось» человек не видел', async () => {
    keys.final = false;
    const it = room({ stored: talk(1) });
    const { text } = it.stored[0]!;
    keys.shut.add(text);
    const seen = new Set<string>();
    it.meeting.chat.subscribe(() => words(it).forEach((word) => seen.add(word)));
    it.ready();
    await clock.advance(5000 + 22_000);
    keys.learn(text);
    await clock.advance(0);
    expect([...seen]).toEqual(['opening', 'anna 1']);
    expect(it.heard).toEqual([]);
  });

  it('ключи к истории ещё едут — строки ждут их и дольше тридцати секунд', async () => {
    keys.final = false;
    const it = room({ stored: talk(1) });
    keys.shut.add(it.stored[0]!.text);
    const { recall } = keys;
    keys.recall = async (wants) => {
      await new Promise<void>((resolve) => clock.timer(clock.now + 40_000, resolve));
      return recall(wants);
    };
    it.ready();
    await clock.advance(5000 + 39_000);
    expect(words(it)).toEqual(['opening']);
    await clock.advance(2000);
    expect(words(it)).toEqual(['unreadable']);
  });

  it('вошёл по коду: прежнее не читается вовсе, а над перепиской — сколько его', async () => {
    const it = room({ linked: false, stored: talk(7) });
    await clock.advance(10);
    it.back();
    it.ready();
    it.say(said(ANNA, 8));
    await clock.advance(60_000);
    expect(it.pages).toEqual([]);
    expect(it.view()).toMatchObject({ earlier: 'none', before: { count: 7, why: 'code' } });
    expect(words(it)).toEqual(['anna 8']);
  });

  it('снимок сосчитал и то, что придёт событием, — дважды оно не считается', async () => {
    const it = room({ linked: false, stored: talk(3) });
    // Счёт свежее самого снимка: последнее по нему — сообщение, событие которого ещё в пути.
    it.meeting.wire.subscribe(() => {});
    const late = it.stored[2]!;
    for (const listener of it.listeners) listener({ type: 'message', message: late, live: true });
    await clock.advance(0);
    expect(it.view().before).toEqual({ count: 2, why: 'code' });
    expect(words(it)).toEqual(['anna 3']);
  });

  it('вошёл по коду, и связь рвалась: дочитано до мига входа — и не дальше', async () => {
    const it = room({ linked: false, stored: talk(70) });
    it.ready();
    await clock.advance(1000);
    it.say(said(ANNA, 71), { lost: true });
    it.back();
    await clock.advance(6000);
    expect(it.pages).toEqual([undefined]);
    expect(words(it)).toEqual(['anna 71']);
    expect(it.view()).toMatchObject({ earlier: 'none', before: { count: 70, why: 'code' } });
  });

  it('вошёл по коду у двери: считается сказанное до того, как впустили', async () => {
    const it = room({ linked: false, stored: talk(2), people: [] });
    expect(it.view().before).toEqual({ count: 2, why: 'code' });
  });
});

describe('ждал у двери', () => {
  /** Вошёл по коду, внутри двое, и ни один его ещё не впустил. */
  const waiting = (options: Options = {}) => {
    for (const member of [ANNA, BORIS]) keys.strangers.add(member);
    const it = room({ linked: false, ...options });
    it.chat.started();
    it.chat.viewed({ overall: 'waiting' });
    return it;
  };
  /** Сказано ключом, которого это устройство не получит. */
  const shut = (author: string, seq: number, over: Partial<Message> = {}) => {
    const message = said(author, seq, over);
    for (const set of [keys.shut, keys.early]) set.add(message.text);
    return message;
  };
  const admit = (it: Room, ...authors: string[]) => {
    for (const author of authors) keys.strangers.delete(author);
    it.chat.viewed({ overall: 'ok' });
    keys.learn();
  };
  const before = (it: Room) => it.view().before;

  it('сказанное за это время — «до вашего входа»: ни строки, ни просьбы, ни звука, ни пропажи', async () => {
    const it = waiting({ stored: [said(ANNA, 1, { createdAt: EPOCH - 1000 })] });
    const seen: string[] = [];
    it.meeting.chat.subscribe(() => seen.push(...words(it)));
    await clock.advance(1000);
    for (const message of [shut(ANNA, 2), shut(BORIS, 1), shut(ANNA, 3)]) {
      it.say(message);
      await clock.advance(40_000);
    }
    expect(before(it)).toEqual({ count: 1, why: 'code' });
    admit(it, ANNA, BORIS);
    await clock.advance(0);
    expect(before(it)).toEqual({ count: 4, why: 'code' });
    it.say(said(ANNA, 4));
    it.say(said(BORIS, 2));
    for (const [author, seq] of [[ANNA, 4] as const, [BORIS, 2] as const]) {
      keys.claims.set(author, seq);
      it.beat(author);
    }
    await clock.advance(60_000);
    expect(seen.filter((word) => !/^(anna|boris) \d$/.test(word))).toEqual([]);
    expect([words(it), before(it)?.count]).toEqual([['anna 4', 'boris 2'], 4]);
    expect([keys.recalls, it.heard.length, it.pages]).toEqual([[], 2, []]);
  });

  it('один впустил раньше другого: сказанное вторым до ключа, но уже при мне, — непрочитанной строкой, а не «до входа»', async () => {
    const it = waiting();
    it.say(shut(ANNA, 1));
    it.say(shut(BORIS, 1));
    await clock.advance(1000);
    admit(it, ANNA);
    await clock.advance(5000);
    expect(before(it)).toEqual({ count: 1, why: 'code' });
    it.say(said(ANNA, 2));
    it.say(shut(BORIS, 2));
    await clock.advance(5000);
    admit(it, BORIS);
    it.say(said(BORIS, 3));
    await clock.advance(60_000);
    // Борис отвечал при мне, и ответ его другие видели: о нём можно спросить. А число над перепиской солгало бы.
    expect([words(it), before(it)?.count]).toEqual([['anna 2', 'unreadable', 'boris 3'], 2]);
  });

  /** Впущен в миг `EPOCH + clock.now` — и через столько Анна говорит ключом, которого у этого устройства не будет. */
  const late = async (it: Room, ms: number) => {
    admit(it, ANNA, BORIS);
    await clock.advance(ms);
    const message = it.say(shut(ANNA, 1));
    await clock.advance(0);
    return message;
  };

  it('сказанное мимо в первые три секунды — «до вашего входа»', async () => {
    const it = waiting();
    await late(it, 2999);
    expect([words(it), before(it)?.count]).toEqual([[], 1]);
  });

  it('сказанное мимо позже — сразу непрочитанной строкой, с именем автора; ни счёта, ни звука, ни пропажи', async () => {
    const it = waiting({ stored: [said(ANNA, 1, { createdAt: EPOCH - 1000 })] });
    const seen: string[] = [];
    it.meeting.chat.subscribe(() => seen.push(...words(it)));
    const message = await late(it, 3000);
    expect(it.view().rows).toMatchObject([
      { id: message.id, name: 'Анна', linked: true, own: false, body: { state: 'unreadable' } },
    ]);
    it.say(said(ANNA, 2));
    keys.claims.set(ANNA, 2);
    it.beat(ANNA);
    await clock.advance(60_000);
    expect(words(it)).toEqual(['unreadable', 'anna 2']);
    // Число над перепиской — то, с каким вошёл; «расшифровываем» и «пропущено» не было ни на миг.
    expect(before(it)).toEqual({ count: 1, why: 'code' });
    expect([...new Set(seen)].sort()).toEqual(['anna 2', 'unreadable']);
    expect(it.heard.map(({ id }) => id)).toEqual([it.view().rows[1]!.id]);
    expect(keys.recalls).toEqual([]);
  });

  it('встреча кончилась в тот же миг — имя автора у непрочитанной строки есть', async () => {
    const it = waiting();
    admit(it, ANNA, BORIS);
    await clock.advance(5000);
    it.say(shut(ANNA, 1));
    // Ответ сеанса уже есть, а прохода по строкам ещё не было.
    for (let turn = 0; turn < 10; turn++) await Promise.resolve();
    it.chat.close();
    expect(it.view().rows).toMatchObject([{ name: 'Анна', body: { state: 'unreadable' } }]);
  });

  it('непрочитанная строка ушла по сроку — ни в счёт, ни в пропажу', async () => {
    const it = waiting();
    admit(it, ANNA, BORIS);
    await clock.advance(5000);
    it.say(shut(ANNA, 1, { expiresAt: EPOCH + clock.now + 20_000 }));
    it.say(said(ANNA, 2));
    await clock.advance(700_000);
    expect([words(it), before(it)]).toEqual([['anna 2'], null]);
  });

  it('первого ключа автора ещё нет — «расшифровываем», и просить его не у кого; пришёл — строка ушла в счёт', async () => {
    const it = waiting();
    const message = shut(BORIS, 1);
    keys.early.clear();
    it.say(message);
    admit(it, ANNA, BORIS);
    await clock.advance(5000);
    expect([words(it), before(it), keys.recalls]).toEqual([['opening'], null, []]);
    keys.early.add(message.text);
    keys.learn();
    await clock.advance(0);
    expect([words(it), before(it)?.count]).toEqual([[], 1]);
  });

  it('автор ушёл, не впустив: сказанное при ожидании — в счёт, и то, что дочитано после обрыва; сказанное позже — не «до»', async () => {
    const it = waiting();
    it.say(shut(BORIS, 1));
    it.say(shut(BORIS, 2), { lost: true });
    await clock.advance(5000);
    it.people(ANNA);
    it.back();
    await clock.advance(5000);
    expect(it.pages).toHaveLength(1);
    expect([words(it), before(it)?.count]).toEqual([[], 2]);
    admit(it, ANNA);
    it.people(ANNA, BORIS);
    it.say(shut(BORIS, 3));
    await clock.advance(5000);
    it.people(ANNA);
    await clock.advance(60_000);
    expect([words(it), before(it)?.count, keys.recalls]).toEqual([[], 2, []]);
  });

  it('счёт не растёт и не падает: снимок его уже сосчитал, страницу перечитали, срок хранения вышел', async () => {
    const soon = { expiresAt: EPOCH + clock.now + 20_000 };
    // Снимок входа знает и последнее сообщение, событие о котором ещё в пути.
    const told = shut(ANNA, 1, soon);
    const it = waiting({ stored: [told] });
    const counts = new Set<number | undefined>();
    it.meeting.chat.subscribe(() => counts.add(before(it)?.count));
    for (const listener of it.listeners) listener({ type: 'message', message: told, live: true });
    await clock.advance(1000);
    expect(before(it)?.count).toBe(1);
    it.say(shut(ANNA, 2, soon));
    await clock.advance(1000);
    admit(it, ANNA, BORIS);
    await clock.advance(0);
    expect(before(it)?.count).toBe(2);
    it.say(said(BORIS, 1), { lost: true });
    it.back();
    await clock.advance(6000);
    expect([it.pages.length, words(it), before(it)?.count]).toEqual([1, ['boris 1'], 2]);
    await clock.advance(60_000);
    expect([words(it), before(it)?.count]).toEqual([['boris 1'], 2]);
    // Ни на миг число не было другим.
    expect([...counts].filter((count) => count !== 1 && count !== 2)).toEqual([]);
  });

  it('вернулся новой строкой: прочитанное ушло по сроку — непрочитанным оно не стало', async () => {
    const stored = [said(ANNA, 1, { createdAt: EPOCH - 1000 })];
    const old = room({ linked: false, stored, people: [ANNA] });
    old.say(said(ANNA, 2, { expiresAt: EPOCH + clock.now + 30_000 }));
    await clock.advance(100);
    const past = old.chat.past();
    old.chat.dispose();
    await clock.advance(1000);
    const it = room({ linked: false, stored, past, people: [ANNA] });
    await clock.advance(1000);
    expect([words(it), before(it)?.count]).toEqual([['anna 2'], 1]);
    // Пришло при человеке: десять минут у него считаются с прихода, а не с возврата.
    await clock.advance(600_000 - 2101);
    expect([words(it), before(it)?.count]).toEqual([['anna 2'], 1]);
    await clock.advance(1);
    expect([words(it), before(it)?.count]).toEqual([[], 1]);
  });

  it('встреча кончилась, а его так и не впустили: сказанное сосчитано', async () => {
    const it = waiting();
    it.say(shut(ANNA, 1));
    await clock.advance(5000);
    it.chat.close();
    expect([words(it), before(it)?.count]).toEqual([[], 1]);
  });

  it('ранним назван конверт между двумя прочитанными: честный автор так не пишет — о пропаже сказано', async () => {
    const it = waiting();
    admit(it, ANNA, BORIS);
    it.say(said(ANNA, 1));
    it.say(shut(ANNA, 2));
    it.say(said(ANNA, 3));
    await clock.advance(60_000);
    expect(words(it)).toEqual(['anna 1', '−1', 'anna 3']);
  });

  it('вошедшему по ссылке раннее могут рассказать: для него это обычная история', async () => {
    const it = room();
    it.chat.started();
    it.chat.viewed({ overall: 'ok' });
    // И позже трёх секунд — тоже: ключ ещё могут дать.
    await clock.advance(5000);
    const message = it.say(shut(ANNA, 1));
    await clock.advance(3000);
    expect([words(it), before(it), keys.recalls]).toEqual([['opening'], null, [[message.text]]]);
    keys.learn(message.text);
    await clock.advance(0);
    expect(words(it)).toEqual(['anna 1']);
  });
});

describe('разрыв', () => {
  const joined = async (options: Options = {}) => {
    const it = room({ stored: [said(ANNA, 1)], ...options });
    it.ready();
    await clock.advance(5000);
    return it;
  };

  it('ничего не прошло мимо — ни одного лишнего запроса', async () => {
    const it = await joined();
    it.back();
    await clock.advance(10_000);
    expect(it.pages).toHaveLength(1);
  });

  it('пропущенное дочитано до известного и встаёт на своё место, без звука', async () => {
    const it = await joined();
    for (let n = 2; n <= 61; n++) it.say(said(ANNA, n), { lost: true });
    it.back();
    it.say(said(ANNA, 62));
    await clock.advance(0);
    expect(words(it)).toEqual(Array.from({ length: 62 }, (_, n) => `anna ${n + 1}`));
    expect(it.pages).toHaveLength(3);
    expect(it.view().earlier).toBe('none');
    expect(it.heard).toHaveLength(1);
  });

  it('пропущено больше пяти страниц — дальше по нажатию, и пропажей непрочитанное не названо', async () => {
    const it = await joined();
    for (let n = 2; n <= 300; n++) it.say(said(ANNA, n), { lost: true });
    it.back();
    await clock.advance(20_000);
    expect(it.pages).toHaveLength(1 + 5);
    expect([it.view().rows.length, it.view().earlier]).toEqual([1 + 250, 'more']);
    void it.chat.earlier();
    await clock.advance(20_000);
    expect([it.view().rows.length, it.view().earlier]).toEqual([300, 'none']);
    expect(it.pages).toHaveLength(7);
  });

  it('дочитывали и не дочитали: повтор идёт с того места, где встали, до прежнего', async () => {
    const it = await joined();
    for (let n = 2; n <= 201; n++) it.say(said(ANNA, n), { lost: true });
    it.slowPages(100);
    it.back();
    await clock.advance(250);
    it.breakPages(new TypeError('offline'));
    await clock.advance(1000);
    expect([it.view().rows.length, it.view().earlier]).toEqual([1 + 100, 'failed']);
    it.breakPages(null);
    await clock.advance(10_000);
    expect([it.view().rows.length, it.view().earlier]).toEqual([201, 'none']);
  });

  it('за кнопкой ещё не прочитанное, и последнюю страницу перечитали ради дыры — само оно за ней не читается', async () => {
    const it = await joined();
    for (let n = 2; n <= 300; n++) it.say(said(ANNA, n), { lost: true });
    it.back();
    await clock.advance(20_000);
    it.say(said(BORIS, 1));
    it.say(said(BORIS, 3));
    // И со второго раза — тоже.
    it.breakPages(new TypeError('offline'));
    await clock.advance(6000);
    it.breakPages(null);
    await clock.advance(20_000);
    expect([it.pages.length, it.view().earlier]).toEqual([1 + 5 + 2, 'more']);
  });

  it('снимок назвал последнее, которого здесь нет: подождали события, не дождались — прочитали, и один раз', async () => {
    const it = await joined();
    it.say(said(ANNA, 2), { lost: true });
    it.people(ANNA, BORIS);
    await clock.advance(1999);
    expect(it.pages).toHaveLength(1);
    await clock.advance(1);
    expect(words(it)).toEqual(['anna 1', 'anna 2']);
    it.people(ANNA);
    await clock.advance(10_000);
    expect(it.pages).toHaveLength(2);
  });

  it('снимок назвал последнее, а на странице его нет: за одним и тем же второй раз не ходят', async () => {
    const it = await joined();
    it.slowPages(1000);
    const gone = said(ANNA, 2);
    for (const _ of [1, 2]) {
      it.stored.push(gone);
      it.people(ANNA, BORIS);
      it.stored.pop();
      await clock.advance(30_000);
    }
    expect(words(it)).toEqual(['anna 1']);
    expect(it.pages).toHaveLength(2);
  });

  it('снимок назвал последнее, а первая страница ещё едет — второй за ней не посылают', async () => {
    const it = room({ stored: [said(ANNA, 1)] });
    it.slowPages(3000);
    await clock.advance(10_000);
    it.ready();
    await clock.advance(20_000);
    expect(words(it)).toEqual(['anna 1']);
    expect(it.pages).toHaveLength(1);
  });

  it('счёт снимка — подсказка: ноль и меньше прежнего с экрана не убирают ничего', async () => {
    const it = await joined();
    it.back({ chat: { count: 0, last: null } });
    await clock.advance(10_000);
    expect(words(it)).toEqual(['anna 1']);
  });

  it('разрыв, пока страница ещё едет, а пропущено больше, чем на ней: показано всё, и пропажей ничего не названо', async () => {
    const it = await joined();
    it.slowPages(6000);
    it.say(said(ANNA, 2));
    it.say(said(ANNA, 4));
    await clock.advance(6000);
    expect(it.pages).toHaveLength(2);
    for (let n = 5; n <= 64; n++) it.say(said(ANNA, n), { lost: true });
    it.back();
    await clock.advance(60_000);
    expect(words(it)).toEqual([
      'anna 1',
      'anna 2',
      '−1',
      ...Array.from({ length: 61 }, (_, n) => `anna ${n + 4}`),
    ]);
    expect(it.view().earlier).toBe('none');
  });

  it('разрыв, пока страница ещё едет, — за ней ещё одна', async () => {
    const it = await joined();
    it.say(said(ANNA, 2), { lost: true });
    it.back();
    it.say(said(ANNA, 3), { lost: true });
    it.back();
    await clock.advance(0);
    expect(words(it)).toEqual(['anna 1', 'anna 2', 'anna 3']);
  });
});

describe('чего не дошло', () => {
  const joined = async () => {
    const it = room();
    it.ready();
    await clock.advance(5000);
    return it;
  };

  it('дыра — через пять секунд и после того, как страница перечитана; нашлось — строки нет', async () => {
    const it = await joined();
    it.say(said(BORIS, 1));
    const hidden = said(BORIS, 2);
    it.say(said(BORIS, 4));
    await clock.advance(4999);
    expect([words(it), it.pages.length]).toEqual([['boris 1', 'boris 4'], 1]);
    await clock.advance(1);
    expect([words(it), it.pages.length]).toEqual([['boris 1', '−2', 'boris 4'], 2]);
    const gap = it.view().rows[1] as Extract<ChatRow, { kind: 'gap' }>;
    expect(gap).toMatchObject({ author: BORIS, name: 'Борис', at: it.stored[1]!.createdAt });
    it.say(hidden);
    await clock.advance(0);
    expect(words(it)).toEqual(['boris 1', 'boris 2', '−1', 'boris 4']);
    await clock.advance(60_000);
    expect(it.pages).toHaveLength(2);
  });

  it('пропажу нашла страница — о дыре и не сказано', async () => {
    const it = await joined();
    it.say(said(BORIS, 1));
    it.say(said(BORIS, 2), { lost: true });
    it.say(said(BORIS, 3));
    const seen: string[] = [];
    it.meeting.chat.subscribe(() => seen.push(words(it).join()));
    await clock.advance(10_000);
    expect(words(it)).toEqual(['boris 1', 'boris 2', 'boris 3']);
    expect(seen.filter((line) => line.includes('−'))).toEqual([]);
  });

  it('автор назвал номер больше — через десять секунд, и только если не хватает не больше пятидесяти', async () => {
    const it = await joined();
    it.say(said(BORIS, 1));
    await clock.advance(0);
    // Вторая отметка в ту же секунду своего прохода не просит.
    it.beat(ANNA);
    it.beat(BORIS);
    // Отметку сеанс проверяет сам, и не мгновенно.
    await clock.advance(500);
    keys.claims.set(BORIS, 3);
    await clock.advance(10_499);
    expect(words(it)).toEqual(['boris 1']);
    await clock.advance(1);
    await clock.advance(1);
    it.say(said(ANNA, 1));
    await clock.advance(100);
    expect(words(it)).toEqual(['boris 1', '−2', 'anna 1']);
    keys.claims.set(BORIS, 52);
    it.beat(BORIS);
    await clock.advance(30_000);
    expect(words(it)).toEqual(['boris 1', 'anna 1']);
  });

  it('автора здесь ещё не слышали — его номера ни о чём не говорят', async () => {
    const it = await joined();
    keys.claims.set(BORIS, 3);
    it.beat(BORIS);
    await clock.advance(60_000);
    expect(words(it)).toEqual([]);
  });

  it('страницу не прочесть — о дыре молчат, а просят её не чаще и не дольше, чем любую последнюю', async () => {
    const it = await joined();
    it.breakPages(new TypeError('offline'));
    it.say(said(BORIS, 1));
    it.say(said(BORIS, 3));
    await clock.advance(36_000);
    expect(words(it)).toEqual(['boris 1', 'boris 3']);
    expect(it.view().earlier).toBe('failed');
    expect(it.pages).toHaveLength(1 + 3);
    await clock.advance(600_000);
    expect(it.pages).toHaveLength(1 + 4);
  });

  it('свои сгоревшие номера пропажей не названы', async () => {
    const it = await joined();
    it.say(said(ME, 1));
    it.say(said(ME, 3));
    await clock.advance(60_000);
    expect(words(it)).toEqual(['me 1', 'me 3']);
  });
});

describe('прежнее ядро (откат)', () => {
  it('переписка — из снимка: страниц у ядра и не просят, встреча идёт', async () => {
    const it = room({ old: true, stored: [said(ANNA, 1), said(BORIS, 1)] });
    it.ready();
    await clock.advance(5000);
    expect(words(it)).toEqual(['anna 1', 'boris 1']);
    expect(it.view()).toMatchObject({ earlier: 'none', before: null });
    // Обрыв: пропущенное привёз снимок.
    it.say(said(ANNA, 2), { lost: true });
    it.back();
    it.say(said(ANNA, 3));
    await clock.advance(20_000);
    expect(words(it)).toEqual(['anna 1', 'boris 1', 'anna 2', 'anna 3']);
    expect(it.pages).toEqual([]);
  });

  it('переписка пуста, и ядро ещё не узнать: одна попытка, 404 — и встреча идёт', async () => {
    const it = room({ old: true });
    it.ready();
    await clock.advance(5000);
    expect(it.pages).toHaveLength(1);
    expect(it.view()).toEqual({ rows: [], earlier: 'none', before: null });
    it.say(said(ANNA, 1));
    it.back();
    await clock.advance(20_000);
    expect(words(it)).toEqual(['anna 1']);
    expect(it.pages).toHaveLength(1);
  });

  it('вошёл по коду: прежнее из снимка не показано, а сосчитано', async () => {
    const before = { createdAt: EPOCH - 1000 };
    const it = room({ old: true, linked: false, stored: [said(ANNA, 1, before), said(ANNA, 2, before)] });
    await clock.advance(10);
    it.ready();
    it.back();
    it.say(said(ANNA, 3));
    await clock.advance(20_000);
    expect(words(it)).toEqual(['anna 3']);
    expect(it.view().before).toEqual({ count: 2, why: 'code' });
  });
});

describe('много сразу', () => {
  it('тысяча сообщений открывается порциями: между ними страница получает ход', async () => {
    const it = room({ old: true, stored: Array.from({ length: 1000 }, (_, n) => said(ANNA, n + 1)) });
    let [now, most] = [0, 0];
    const { open } = keys;
    keys.open = (author, envelope) => {
      most = Math.max(most, ++now);
      return open(author, envelope);
    };
    const { timer } = clock;
    clock.timer = (at, fire) => timer.call(clock, at, () => ((now = 0), fire()));
    it.ready();
    await clock.advance(6000);
    expect(it.view().rows).toHaveLength(1000);
    expect([keys.opens, most]).toEqual([1000, 50]);
    // И экран узнаёт об этом не тысячу раз.
    expect(it.updates.mock.calls.length).toBeLessThan(40);
  });

  it('о ключах просят порциями, от новых к старым, и каждое сообщение — один раз', async () => {
    const stored = Array.from({ length: 300 }, (_, n) => said(ANNA, n + 1));
    for (const { text } of stored) keys.shut.add(text);
    const it = room({ old: true, stored });
    it.ready();
    await clock.advance(6000);
    expect(keys.recalls.map(({ length }) => length)).toEqual([128, 128, 44]);
    expect(keys.recalls.flat()).toEqual(stored.map(({ text }) => text).reverse());
    expect(it.view()).toMatchObject({ rows: [], before: { count: 300, why: 'nobody' } });
  });

  it('пришло ещё одно — прежние строки те же предметы: рисовать их заново незачем', async () => {
    const it = room();
    it.ready();
    await clock.advance(5000);
    it.say(said(ANNA, 1));
    it.say(said(ANNA, 2));
    await clock.advance(0);
    const before = it.view().rows;
    it.say(said(ANNA, 3));
    await clock.advance(0);
    expect(
      it
        .view()
        .rows.slice(0, 2)
        .every((row, at) => row === before[at]),
    ).toBe(true);
    const updates = it.updates.mock.calls.length;
    it.people(ANNA, BORIS);
    await clock.advance(60_000);
    expect(it.updates).toHaveBeenCalledTimes(updates);
  });
});

describe('мои прежние строки', () => {
  const OLD = 'me-before';
  const row = (id: string, hello = `card ${id}`) => ({ id, hello });

  it('страницу перезагрузили: сказанное раньше — моё; не новость и пропажей у меня не названо; имя — из карточки', async () => {
    keys.cards.set(OLD, 'Майя');
    const it = room({ rows: [row(OLD)], stored: [said(OLD, 1), said(ANNA, 1), said(OLD, 4)] });
    keys.claims.set(OLD, 9);
    it.ready();
    await clock.advance(6000);
    // Последнее из прежнего вернулось лентой как живое.
    it.say(said(OLD, 10));
    await clock.advance(60_000);
    expect(words(it)).toEqual(['me-before 1', 'anna 1', 'me-before 4', 'me-before 10']);
    expect(it.view().rows).toMatchObject([
      { own: true, name: 'Майя' },
      { own: false },
      { own: true },
      { own: true },
    ]);
    expect(it.heard).toEqual([]);
  });

  it('записанная строка — на деле другой человек, и его сюда не впускали: он не виден и следующей строке впущенным не передан', async () => {
    keys.strangers.add(BORIS);
    const it = room({ rows: [row(BORIS, 'card of mine')] });
    it.say(said(BORIS, 1));
    it.say(said(ANNA, 1));
    await clock.advance(20_000);
    expect(words(it)).toEqual(['anna 1']);
    expect(it.heard).toHaveLength(1);
    // И следующей строке этой страницы впущенным его не передают.
    const again = room({ past: it.chat.past() });
    await clock.advance(20_000);
    expect(words(again)).toEqual(['anna 1']);
    it.chat.close();
    expect(words(it)).toEqual(['anna 1']);
  });

  it('поле прежней строки — в пустое поле новой; набранное уже здесь важнее, и слова о прежнем к нему не относятся', async () => {
    const was = room({ draft: 'недописанное' });
    was.meeting.unsent.set('не отправилось');
    const past = was.chat.past();
    was.chat.dispose();
    const fields = [room({ past }), room({ past, draft: 'уже пишу' })].map(({ meeting }) => [
      meeting.draft.get(),
      meeting.unsent.get(),
    ]);
    expect(fields).toEqual([
      ['недописанное', 'не отправилось'],
      ['уже пишу', ''],
    ]);
  });

  it('вложения прежней строки — туда же, где ещё ничего не прикрепили; прикреплённое уже здесь остаётся', async () => {
    const [before, now] = ['прежнее.txt', 'новое.txt'].map((id) => [{ id, file: new File([id], id) }]);
    const was = room({ attached: before });
    const past = was.chat.past();
    was.chat.dispose();
    const rooms = [room({ past }), room({ past, attached: now })];
    expect(rooms.map(({ meeting }) => meeting.attached.get())).toEqual([before, now]);
  });

  describe('посланное прежней строкой, о котором ядро не ответило', () => {
    const MINE = sealed(ME, 1, 'дошло?');
    /** Человек вернулся новой строкой; `accepted` — ядро его сообщение приняло. */
    const returned = async (linked: boolean, { accepted = true, offline = false } = {}) => {
      const was = room();
      was.chat.started();
      const past = was.chat.past();
      was.chat.dispose();
      keys.cards.set(ME, 'я');
      const sent = { text: 'дошло?', envelopes: [MINE], dropped: false };
      const field = { text: 'дошло?', unsent: 'не отправилось', sent } as const;
      const stored = [
        said(ANNA, 1, { createdAt: EPOCH - 10 }),
        said(ME, 1, { createdAt: EPOCH - 5, text: MINE }),
      ];
      const it = room({
        me: 'me2',
        linked,
        past: { ...past, field },
        stored: stored.slice(0, accepted ? 2 : 1),
        offline,
      });
      return { it, field: () => [it.meeting.draft.get(), it.meeting.unsent.get()] };
    };

    it.each([true, false])(
      'принято ли оно, узнают сразу — и ничего больше из той страницы не берут (по ссылке: %s)',
      async (linked) => {
        const { it, field } = await returned(linked);
        await clock.advance(100);
        expect([field(), it.pages]).toEqual([['', ''], [undefined]]);
        expect([it.view().rows, it.view().earlier]).toEqual([[], linked ? 'loading' : 'none']);
        // Своя история — в свой срок.
        it.ready();
        await clock.advance(4800);
        expect(it.pages).toHaveLength(1);
        await clock.advance(60_000);
        expect(it.pages).toHaveLength(linked ? 2 : 1);
        expect(words(it)).toEqual(linked ? ['anna 1', 'дошло?'] : []);
      },
    );

    it.each([true, false])(
      'страница не прочлась — спросят ещё раз, один, и об этом на экране ни слова (по ссылке: %s)',
      async (linked) => {
        const { it, field } = await returned(linked, { offline: true });
        const states = new Set<string>();
        it.meeting.chat.subscribe(() => states.add(it.view().earlier));
        // Ключи так и не встали: своего чтения у истории ещё нет.
        await clock.advance(60_000);
        expect(it.pages).toHaveLength(2);
        expect([...states]).not.toContain('failed');
        expect(field()).toEqual(['дошло?', 'не отправилось']);
      },
    );

    it('со второго раза прочлась — поле пусто; повтор — через три секунды', async () => {
      const { it, field } = await returned(false, { offline: true });
      await clock.advance(0);
      it.breakPages(null);
      await clock.advance(2999);
      expect([it.pages.length, field()]).toEqual([1, ['дошло?', 'не отправилось']]);
      await clock.advance(1);
      expect([it.pages.length, field()]).toEqual([2, ['', '']]);
    });

    it('не принято — слова и текст остаются, и второй раз за этим не ходят', async () => {
      const { it, field } = await returned(false, { accepted: false });
      await clock.advance(60_000);
      expect([it.pages.length, field()]).toEqual([1, ['дошло?', 'не отправилось']]);
    });

    it.each([
      [true, 'done'],
      [false, 'unsent'],
    ])(
      'файл: принято ли сообщение о нём (%s), узнают сами, не дожидаясь «Повторить»',
      async (accepted, status) => {
        const was = room();
        was.chat.started();
        const past = was.chat.past();
        was.chat.dispose();
        const note = { id: ROOM, key: new Uint8Array(32), size: 10, name: 'план.pdf' };
        const it = room({
          ...{ me: 'me2', linked: false },
          past: { ...past, file: { note, payload: buildFileNote(note), envelopes: [MINE] } },
          stored: [said(ME, 1, { text: accepted ? MINE : sealed(ME, 1, 'другое') })],
        });
        const { state } = it.meeting.uploader;
        expect(state.get()).toEqual({ name: 'план.pdf', progress: 1, status: 'unsent' });
        await clock.advance(100);
        expect([state.get().status, it.pages.length]).toEqual([status, 1]);
        await clock.advance(60_000);
        expect([state.get().status, it.pages.length]).toEqual([status, 1]);
      },
    );

    it('встречу закрыли — повтора нет', async () => {
      const { it } = await returned(true, { offline: true });
      await clock.advance(1000);
      it.chat.dispose();
      await clock.advance(60_000);
      expect([it.pages.length, clock.pending.length]).toEqual([1, 0]);
    });
  });

  it('моё — то, что открыто моей карточкой: строку занял другой, и его слова — слева, со звуком и отметкой, а пропажа названа', async () => {
    keys.unproven.add(BORIS);
    const it = room({ rows: [row(BORIS, 'card of mine')] });
    it.ready();
    await clock.advance(6000);
    it.say(said(BORIS, 1));
    it.say(said(BORIS, 3));
    await clock.advance(20_000);
    expect(words(it)).toEqual(['boris 1', '−1', 'boris 3']);
    for (const at of [0, 2]) expect(it.view().rows[at]).toMatchObject({ own: false, linked: false });
    expect(it.heard).toHaveLength(2);
  });

  it('и у страницы, вернувшейся новой строкой: прежнюю занял другой — впущенным он от этого не стал', async () => {
    const old = room({ me: OLD });
    old.ready();
    old.say(said(OLD, 1));
    await clock.advance(100);
    const past = old.chat.past();
    old.chat.dispose();
    keys.hellos.set(OLD, 'card of another');
    keys.cards.set(OLD, 'Глеб');
    keys.strangers.add(OLD);
    const it = room({ past, people: [OLD] });
    it.say(said(OLD, 1, { text: sealed(OLD, 1, 'это я') }));
    await clock.advance(5000);
    expect(words(it)).toEqual(['me-before 1']);
    keys.strangers.clear();
    keys.learn();
    it.chat.viewed({ overall: 'ok' });
    await clock.advance(0);
    expect(it.view().rows).toMatchObject([
      { own: true, name: 'server me-before' },
      { own: false, name: 'Глеб', body: { text: 'это я' } },
    ]);
    expect(it.heard).toHaveLength(1);
  });

  it('ещё не открытое стоит по строке: моё прежнее — справа и не прыгает, пока ждёт', async () => {
    const message = said(OLD, 1);
    keys.shut.add(message.text);
    keys.final = false;
    const it = room({ rows: [row(OLD)], stored: [message] });
    it.ready();
    await clock.advance(7000);
    expect(it.view().rows).toMatchObject([{ own: true, name: null, body: { state: 'opening' } }]);
    keys.cards.set(OLD, 'Майя');
    keys.learn(message.text);
    await clock.advance(0);
    expect(it.view().rows).toMatchObject([{ own: true, name: 'Майя', body: { text: 'me-before 1' } }]);
  });
});

describe('чья карточка', () => {
  const marks = (it: Room) =>
    it.view().rows.flatMap((row) => (row.kind === 'message' ? [[row.name, row.linked]] : []));

  it('имя и отметка — от карточки, которой открыто сообщение: ни уход, ни конец, ни возврат, ни другая карточка их не меняют', async () => {
    keys.unproven.add(BORIS);
    const it = room();
    it.say(said(ANNA, 1));
    it.say(said(BORIS, 1));
    await clock.advance(100);
    const all = [
      ['Анна', true],
      ['Борис', false],
    ];
    expect(marks(it)).toEqual(all);
    const { author } = keys;
    keys.author = (member) => (member === BORIS ? null : author(member));
    it.people(ANNA);
    keys.learn();
    await clock.advance(60_000);
    expect(marks(it)).toEqual(all);
    const past = it.chat.past();
    it.chat.close();
    expect(marks(it)).toEqual(all);
    it.chat.dispose();
    const again = room({ past, people: [ANNA] });
    await clock.advance(100);
    expect(marks(again)).toEqual(all);
    const before = again.view().rows;
    keys.author = author;
    keys.unproven.clear();
    keys.hellos.set(BORIS, 'card of another');
    keys.cards.set(BORIS, 'Глеб');
    keys.learn();
    await clock.advance(0);
    expect(again.view().rows).toBe(before);
    // А новое в той же строке — уже от той карточки, и счёт у неё свой.
    again.say(said(BORIS, 1, { text: sealed(BORIS, 1, 'я Глеб') }));
    await clock.advance(0);
    expect(marks(again)).toEqual([...all, ['Глеб', true]]);
    expect(words(again)).toEqual(['anna 1', 'boris 1', 'я Глеб']);
  });

  it('прочитанное остаётся, даже если в строке теперь тот, кого не впускали; нового от него не видно', async () => {
    const it = room();
    it.say(said(BORIS, 1));
    await clock.advance(0);
    keys.strangers.add(BORIS);
    it.say(said(BORIS, 2));
    await clock.advance(20_000);
    expect(words(it)).toEqual(['boris 1']);
    it.people(ANNA);
    await clock.advance(20_000);
    expect(words(it)).toEqual(['boris 1']);
  });

  it('номер из отметки — той карточки, что в строке сейчас: прежней пропажу он не припишет', async () => {
    const it = room();
    it.ready();
    await clock.advance(6000);
    it.say(said(BORIS, 1));
    await clock.advance(100);
    keys.hellos.set(BORIS, 'card of another');
    keys.claims.set(BORIS, 4);
    it.beat(BORIS);
    await clock.advance(30_000);
    expect(words(it)).toEqual(['boris 1']);
    it.say(said(BORIS, 2));
    await clock.advance(30_000);
    expect(words(it)).toEqual(['boris 1', 'boris 2', '−2']);
  });

  it('карточки ещё нет — неизвестно, а не «без проверки»; о себе известно сразу', async () => {
    keys.unproven.add(BORIS);
    const it = room({ people: [ANNA] });
    keys.cards.delete(BORIS);
    it.say(said(BORIS, 1));
    it.say(said(ME, 1));
    await clock.advance(1500);
    expect(marks(it)).toEqual([
      [null, null],
      ['server me', true],
    ]);
    keys.cards.set(BORIS, 'Борис');
    keys.learn();
    await clock.advance(0);
    expect(marks(it)).toEqual([
      ['Борис', false],
      ['server me', true],
    ]);
  });
});

describe('конец и возврат', () => {
  it('прочитанное остаётся, ждущее — «не удалось», невпущенного нет; таймеров, кроме срока хранения, тоже', async () => {
    keys.strangers.add(BORIS);
    const it = room();
    it.say(said(ANNA, 1));
    const shut = said(ANNA, 2);
    keys.shut.add(shut.text);
    it.say(shut);
    it.say(said(BORIS, 1));
    await clock.advance(100);
    it.chat.close();
    keys.author = () => null;
    expect(words(it)).toEqual(['anna 1', 'unreadable']);
    expect(it.view().rows).toMatchObject([{ name: 'Анна' }, { name: 'Анна' }]);
    expect([it.listeners.size, clock.pending.length]).toEqual([0, 1]);
    await clock.advance(86_400_000);
    expect(words(it)).toEqual([]);
    expect(clock.pending).toEqual([]);
  });

  it('встречу разобрали — срока хранения тоже никто не ждёт; сказать больше нечего', async () => {
    const it = room();
    it.say(said(ANNA, 1));
    await clock.advance(100);
    it.chat.dispose();
    expect(clock.pending).toEqual([]);
    await expect(it.chat.say('ещё')).rejects.toThrow('Сообщение не отправилось — попробуйте ещё раз');
    await it.chat.earlier();
    expect(it.pages).toEqual([]);
  });

  it('новая строка: открытое — на месте, свои прежние — свои, ждавшее — просят заново, пропущенное — дочитано', async () => {
    const old = room();
    old.ready();
    await clock.advance(5000);
    const mine = old.say(said(ME, 1));
    const late = said(ME, 2);
    keys.shut.add(late.text);
    old.say(late);
    const shut = said(ANNA, 1);
    keys.shut.add(shut.text);
    old.say(shut);
    await clock.advance(3000);
    const past = old.chat.past();
    old.chat.dispose();
    expect(past.mine).toEqual([[ME, 'card me']]);

    // Новая строка — другой номер; прежний теперь просто вышедший автор.
    const stored = [...old.stored, said(ANNA, 2)];
    keys.recalls.length = 0;
    const it = room({ me: 'again', stored, past });
    expect(it.view().rows).toMatchObject([
      { id: mine.id, own: true, name: 'server me', body: { text: 'me 1' } },
    ]);
    await clock.advance(1000);
    expect(keys.recalls).toEqual([[shut.text, late.text]]);
    it.ready();
    await clock.advance(5000);
    expect(it.pages).toEqual([undefined]);
    expect(words(it)).toEqual(['me 1', 'opening', 'opening', 'anna 2']);
    const sides = () => it.view().rows.map((row) => row.kind === 'message' && [row.own, row.name]);
    const before = sides();
    expect(before.slice(0, 3)).toEqual([
      [true, 'server me'],
      [true, 'server me'],
      [false, 'Анна'],
    ]);
    keys.cards.set(ME, 'server me');
    keys.learn(shut.text, late.text);
    await clock.advance(0);
    expect(words(it)).toEqual(['me 1', 'me 2', 'anna 1', 'anna 2']);
    expect(sides()).toEqual(before);
  });

  it('новая строка без ссылки: сказанное, пока её не было, не дыра, а «до вашего входа»', async () => {
    const stored = [said(ANNA, 1)];
    const old = room({ linked: false, stored, people: [ANNA] });
    old.say(said(ANNA, 2));
    await clock.advance(100);
    const past = old.chat.past();
    old.chat.dispose();
    await clock.advance(5000);
    stored.push(said(ANNA, 3), said(ANNA, 4));
    await clock.advance(5000);
    const it = room({ linked: false, stored, past });
    it.ready();
    it.back();
    await clock.advance(10);
    it.say(said(ANNA, 5));
    await clock.advance(60_000);
    expect(words(it)).toEqual(['anna 2', 'anna 5']);
    expect(it.view().before).toEqual({ count: 3, why: 'code' });
  });
});
