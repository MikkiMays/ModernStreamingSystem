import { beforeEach, describe, expect, it } from 'vitest';
import { ApiError } from '../../api/client';
import type { Ack, Command } from '../../api/types';
import type { ChatWait, Unsent } from '../../core/chat-view';
import { Store } from '../../core/store';
import type { Sealed } from '../csk1/shell';
import { FakeClock } from '../csk1/shell/testing';
import { Sender } from './chat-send';

/** Сеанс ведёт номера, как настоящий: отказанный возвращается, если он последний. */
class Numbers {
  last = 0;
  taken = 0;
  /** Что сеанс ответит вместо конверта: по порядку. */
  answers: ('hold' | 'off' | Promise<unknown>)[] = [];
  sealed: string[] = [];
  /** Сказать, чего ждёт запечатываемое: каждому вызову — своё. */
  tell: ((why: ChatWait) => void)[] = [];
  constructor(private readonly clock: FakeClock) {}
  seal = async (_kind: number, payload: Uint8Array, waits: (why: ChatWait) => void): Promise<Sealed> => {
    this.tell.push(waits);
    const answer = this.answers.shift();
    if (answer === 'off') return { ok: false, why: 'off' };
    if (answer === 'hold') {
      await new Promise<void>((resolve) => this.clock.timer(this.clock.now + 5000, resolve));
      return { ok: false, why: 'hold' };
    }
    await answer;
    const seq = ++this.last;
    const envelope = `e1:${seq}:${new TextDecoder().decode(payload)}:${this.sealed.length}`;
    this.sealed.push(envelope);
    return { ok: true, envelope, seq };
  };
  settle = (seq: number, fate: 'stored' | 'refused') => {
    if (seq < 1 || seq <= this.taken) return;
    if (fate === 'stored') [this.taken, this.last] = [seq, Math.max(this.last, seq)];
    else if (seq === this.last) this.last--;
  };
}

let clock: FakeClock;
let numbers: Numbers;
let waiting: Store<ChatWait | null>;
/** Поле и слова под ним — как у встречи. */
let draft: Store<string>;
let unsent: Store<Unsent>;
let sent: Command[];
/** Чем отвечает ядро: ошибкой или согласием. */
let core: (command: Command) => Promise<unknown>;
let sender: Sender;

const OFFLINE = new TypeError('Failed to fetch');
const refused = (status: number, code: string) => new ApiError(status, code, 'слова ядра');

beforeEach(() => {
  clock = new FakeClock();
  numbers = new Numbers(clock);
  [waiting, draft, unsent] = [new Store<ChatWait | null>(null), new Store(''), new Store<Unsent>('')];
  sent = [];
  core = async () => {};
  sender = new Sender({
    ...{ chat: numbers, env: { now: () => clock.now, timer: (at, fire) => clock.timer(at, fire) } },
    ...{ waiting, draft, unsent },
    send: async (command) => {
      sent.push(command);
      await core(command);
      return { commandId: command.commandId, ok: true, sequence: 1, value: null } as Ack;
    },
  });
  sender.start();
});

/** Чем кончилось: `null` — отправлено, иначе — слова ошибки. */
const outcome = (said: Promise<void>) =>
  said.then(
    () => null,
    (error: Error) => error.message || error.name,
  );

it('уходит конверт, а не текст; принятый номер назван сеансу', async () => {
  expect(await outcome(sender.say('  привет \n'))).toBeNull();
  expect(sent).toEqual([{ commandId: expect.any(String), type: 'message.send', envelope: 'e1:1:привет:0' }]);
  expect([numbers.taken, waiting.get(), clock.pending]).toEqual([1, null, []]);
});

it('пустое и слишком длинное не запечатывают', async () => {
  expect(await outcome(sender.say(' \n '))).toBe('Введите сообщение');
  expect(await outcome(sender.say('я'.repeat(4001)))).toBe('Проверьте введённое и попробуйте ещё раз');
  expect(await outcome(sender.say('я'.repeat(4000)))).toBeNull();
  expect(numbers.sealed).toHaveLength(1);
});

it('одно за раз: второе запечатывают, когда о первом всё известно', async () => {
  let release!: () => void;
  core = () => new Promise<void>((resolve) => (release = resolve));
  const both = [sender.say('раз'), sender.say('два')];
  await clock.settle();
  expect(numbers.sealed).toHaveLength(1);
  release();
  await clock.settle();
  expect(numbers.sealed).toHaveLength(2);
  release();
  await Promise.all(both);
  expect(numbers.taken).toBe(2);
});

it('ядро отказало — номер свободен, и достаётся следующему сообщению', async () => {
  core = () => Promise.reject(refused(429, 'CHAT_RATE'));
  expect(await outcome(sender.say('раз'))).toBe('слова ядра');
  core = async () => {};
  await sender.say('два');
  expect(sent.map(({ envelope }) => envelope)).toEqual(['e1:1:раз:0', 'e1:1:два:1']);
  expect(sent[0]!.commandId).not.toBe(sent[1]!.commandId);
});

describe('ответа не было', () => {
  const lost = async (text = 'раз') => {
    core = () => Promise.reject(OFFLINE);
    expect(await outcome(sender.say(text))).toBe('Failed to fetch');
    core = async () => {};
  };

  it('тот же текст — новый конверт под прежним номером и прежней командой', async () => {
    await lost();
    expect(await outcome(sender.say('раз'))).toBeNull();
    expect(sent.map(({ envelope }) => envelope)).toEqual(['e1:1:раз:0', 'e1:1:раз:1']);
    expect(sent[1]!.commandId).toBe(sent[0]!.commandId);
    expect(numbers.taken).toBe(1);
  });

  it('ядро уже приняло прежний конверт — отправлено', async () => {
    await lost();
    core = () => Promise.reject(refused(409, 'COMMAND_REUSED'));
    expect(await outcome(sender.say('раз'))).toBeNull();
    expect([numbers.last, numbers.taken]).toEqual([1, 1]);
  });

  it('сбой самого ядра и обрыв его посредника — тоже неизвестность, а не отказ', async () => {
    for (const status of [500, 502, 503, 504, 408]) {
      core = () => Promise.reject(refused(status, 'X'));
      await outcome(sender.say('раз'));
    }
    expect(new Set(sent.map(({ commandId }) => commandId)).size).toBe(1);
  });

  it.each([500, 503, 408])('и другому тексту номер после неё не достанется (%s)', async (status) => {
    core = () => Promise.reject(refused(status, 'X'));
    await outcome(sender.say('раз'));
    core = async () => {};
    await sender.say('два');
    expect(sent.map(({ envelope }) => envelope!.split(':')[1])).toEqual(['1', '2']);
  });

  it('текст исправлен — новая команда, а прежний номер не достанется никому: он мог быть принят', async () => {
    await lost();
    await sender.say('раз!');
    expect(sent.at(-1)).toMatchObject({ envelope: 'e1:2:раз!:1' });
    expect(sent[1]!.commandId).not.toBe(sent[0]!.commandId);
  });

  it('повтор прервали раньше, чем он запечатан, и текст исправили — прежний номер и тогда ничей', async () => {
    await lost();
    numbers.answers = ['hold'];
    const again = outcome(sender.say('раз'));
    await clock.advance(1000);
    sender.unsay();
    expect(await again).toBe('not waiting for the keys');
    await sender.say('два');
    expect(sent.at(-1)!.envelope).toMatch(/^e1:2:два:/);
  });

  it('повтору отказали по частоте — о прежнем конверте это не говорит: следующий повтор под тем же номером', async () => {
    await lost();
    core = () => Promise.reject(refused(429, 'RATE_LIMITED'));
    await outcome(sender.say('раз'));
    core = async () => {};
    await sender.say('другое');
    expect(sent.map(({ envelope }) => envelope!.split(':')[1])).toEqual(['1', '1', '2']);
  });

  /** Не дошедший ответ глазами человека: текст в поле, под ним — слова. */
  const failed = async (text = 'раз') => {
    draft.set(text);
    await lost(text);
    unsent.set('не отправилось');
  };
  const field = () => [draft.get(), unsent.get()];

  it('сообщение пришло событием, когда об ошибке уже сказано, — с ним покончено: слов нет, поле пусто, номер принят', async () => {
    await failed();
    sender.arrived(sent[0]!.envelope!);
    expect([field(), numbers.taken]).toEqual([['', ''], 1]);
    // Тот же текст дальше — новое сообщение, и отправлено оно на самом деле.
    expect(await outcome(sender.say('раз'))).toBeNull();
    expect(sent.map(({ envelope }) => envelope)).toEqual(['e1:1:раз:0', 'e1:2:раз:1']);
    expect(sent[1]!.commandId).not.toBe(sent[0]!.commandId);
  });

  it('текст тем временем исправили — слова уходят, а исправленное остаётся', async () => {
    await failed();
    draft.set('раз, два');
    sender.arrived(sent[0]!.envelope!);
    expect(field()).toEqual(['раз, два', '']);
  });

  it('под полем уже другая неудача — пришедшее прежнее её не снимает', async () => {
    await failed();
    numbers.answers = ['off'];
    draft.set('два');
    expect(await outcome(sender.say('два'))).not.toBeNull();
    unsent.set('и это не отправилось');
    sender.arrived(sent[0]!.envelope!);
    expect(field()).toEqual(['два', 'и это не отправилось']);
  });

  it('поле стёрли — тот же текст потом новое сообщение: своя команда и свой номер, а прежний сгорел', async () => {
    await failed();
    draft.set('');
    draft.set('раз');
    core = ({ commandId }) =>
      commandId === sent[0]!.commandId ? Promise.reject(refused(409, 'COMMAND_REUSED')) : Promise.resolve();
    expect(await outcome(sender.say('раз'))).toBeNull();
    expect(sent.map(({ envelope }) => envelope)).toEqual(['e1:1:раз:0', 'e1:2:раз:1']);
    expect(sent[1]!.commandId).not.toBe(sent[0]!.commandId);
  });

  it('стёрли, пока оно было в пути, — так же; пришло — слов нет, а набранное заново не тронуто', async () => {
    let fail!: (why: unknown) => void;
    core = () => new Promise((_, reject) => (fail = reject));
    draft.set('раз');
    const said = outcome(sender.say('раз'));
    await clock.settle();
    draft.set(' ');
    fail(OFFLINE);
    expect(await said).not.toBeNull();
    unsent.set('не отправилось');
    draft.set('раз');
    sender.arrived(sent[0]!.envelope!);
    expect(field()).toEqual(['раз', '']);
  });

  it('повтор ещё ждёт ключей, а прежнее пришло событием — отправлено тут же, и второго конверта нет', async () => {
    await failed();
    numbers.answers = ['hold'];
    const again = outcome(sender.say('раз'));
    await clock.advance(2000);
    expect(waiting.get()).toBe('keys');
    sender.arrived(sent[0]!.envelope!);
    expect(await again).toBeNull();
    expect(waiting.get()).toBeNull();
    await clock.advance(10_000);
    expect([sent.length, numbers.taken]).toEqual([1, 1]);
    await sender.say('два');
    expect(sent[1]!.envelope).toMatch(/^e1:2:два:/);
  });

  it('повтор уже в пути, а прежнее пришло событием — отправлено, чем бы ни кончился повтор', async () => {
    await failed();
    let fail!: (why: unknown) => void;
    core = () => new Promise((_, reject) => (fail = reject));
    const again = outcome(sender.say('раз'));
    await clock.settle();
    expect(sent).toHaveLength(2);
    sender.arrived(sent[0]!.envelope!);
    expect(await again).toBeNull();
    fail(OFFLINE);
    core = async () => {};
    await sender.say('два');
    expect(sent[2]!.envelope).toMatch(/^e1:2:два:/);
  });

  it('чужой конверт ничего не меняет', async () => {
    await failed();
    sender.arrived('e1:1:раз:другой');
    expect([field(), numbers.taken]).toEqual([['раз', 'не отправилось'], 0]);
  });

  it('сообщение пришло событием раньше ответа — оно отправлено, и тот же текст потом — новое сообщение', async () => {
    core = ({ envelope }) => {
      sender.arrived(envelope!);
      return Promise.reject(OFFLINE);
    };
    expect(await outcome(sender.say('раз'))).toBeNull();
    core = async () => {};
    await sender.say('раз');
    expect(sent[1]!.commandId).not.toBe(sent[0]!.commandId);
  });
});

describe('ключи меняются', () => {
  it('ждёт сама: полторы секунды — молча, дальше говорит, что ждёт, и отправляет, как только можно', async () => {
    numbers.answers = ['hold', 'hold'];
    const said = outcome(sender.say('пока'));
    await clock.advance(1499);
    expect(waiting.get()).toBeNull();
    await clock.advance(1);
    expect(waiting.get()).toBe('keys');
    await clock.advance(8500);
    expect(await said).toBeNull();
    expect([sent.length, numbers.taken, waiting.get(), clock.pending]).toEqual([1, 1, null, []]);
  });

  it('говорит, чего ждёт, — словами слоя: раньше срока ничего, дальше — последнее сказанное, а сменилось — сразу', async () => {
    const seen: (ChatWait | null)[] = [];
    waiting.subscribe(() => seen.push(waiting.get()));
    numbers.answers = ['hold', 'hold'];
    const said = outcome(sender.say('пока'));
    await clock.advance(100);
    numbers.tell[0]!('left');
    numbers.tell[0]!('readers');
    await clock.advance(1399);
    expect(seen).toEqual([]);
    await clock.advance(1);
    expect(seen).toEqual(['readers']);
    numbers.tell[0]!('left');
    expect(seen).toEqual(['readers', 'left']);
    // Слой вернул «подождите», и запечатывают заново: пока новое не сказано, верно прежнее.
    await clock.advance(5000);
    expect([numbers.tell.length, waiting.get()]).toEqual([2, 'left']);
    await clock.advance(5000);
    expect([await said, seen]).toEqual([null, ['readers', 'left', null]]);
  });

  it('ждать перестали — слой о прежнем ещё говорит, а человеку уже нет: ни сейчас, ни под следующим', async () => {
    numbers.answers = ['hold', 'hold'];
    const first = outcome(sender.say('раз'));
    await clock.advance(2000);
    sender.unsay();
    await first;
    numbers.tell[0]!('left');
    expect(waiting.get()).toBeNull();
    void outcome(sender.say('два'));
    await clock.advance(2000);
    numbers.tell[0]!('left');
    expect(waiting.get()).toBe('keys');
    numbers.tell[1]!('readers');
    expect(waiting.get()).toBe('readers');
  });

  it('полминуты прошло — ошибка словами; старым ключом не запечатано ничего', async () => {
    numbers.answers = Array.from({ length: 20 }, () => 'hold' as const);
    const said = sender.say('пока').catch((error: unknown) => error);
    await clock.advance(30_000);
    // По отметке экран узнаёт, что дело в ключах, и скажет точнее, если они ждут самого человека.
    expect(await said).toMatchObject({
      message: 'Сообщение не ушло: ключи ещё меняются. Отправьте ещё раз',
      late: true,
    });
    expect([sent, numbers.sealed, waiting.get()]).toEqual([[], [], null]);
  });

  it('человек не стал ждать — `AbortError`; запечатанное следом никуда не идёт, и номер его свободен', async () => {
    let ready!: () => void;
    numbers.answers = [new Promise<void>((resolve) => (ready = resolve))];
    const said = sender.say('пока').catch((error: Error) => error.name);
    await clock.advance(2000);
    sender.unsay();
    expect(await said).toBe('AbortError');
    expect(waiting.get()).toBeNull();
    ready();
    await clock.settle();
    expect([numbers.sealed.length, numbers.last, sent]).toEqual([1, 0, []]);
    await sender.say('всё-таки');
    expect(sent[0]!.envelope).toMatch(/^e1:1:всё-таки:/);
  });

  it('отказываться не от чего — ничего и не случилось', async () => {
    sender.unsay();
    expect(await outcome(sender.say('раз'))).toBeNull();
  });
});

it('сеанс ещё поднимается — сообщение его ждёт; поднялся — уходит', async () => {
  const early = new Sender({
    ...{ chat: numbers, env: { now: () => clock.now, timer: (at, fire) => clock.timer(at, fire) } },
    ...{ waiting, draft, unsent },
    send: async (command) => (sent.push(command), {} as Ack),
  });
  const said = outcome(early.say('привет'));
  await clock.advance(3000);
  expect([numbers.sealed, waiting.get()]).toEqual([[], 'keys']);
  early.start();
  expect(await said).toBeNull();
  expect(sent).toHaveLength(1);
});

it('сеанса больше нет или встреча кончилась — ошибка словами, и ждущее тоже перестаёт ждать', async () => {
  const words = 'Сообщение не отправилось — попробуйте ещё раз';
  numbers.answers = ['off', 'hold'];
  expect(await outcome(sender.say('раз'))).toBe(words);
  const said = outcome(sender.say('два'));
  await clock.advance(100);
  sender.close();
  expect(await said).toBe(words);
  expect(await outcome(sender.say('три'))).toBe(words);
  expect(sent).toEqual([]);
});

describe('сообщение не из поля ввода', () => {
  const FILE = new TextEncoder().encode('файл');
  const never = () => new AbortController().signal;
  const numbersOf = () => sent.map(({ envelope }) => envelope!.split(':').slice(1, 3).join(':'));
  let late: string[];
  beforeEach(() => (late = []));
  const letter = (name = 'файл') => sender.letter(2, FILE, () => late.push(name));
  const lose = async (said: Promise<void>) => {
    core = () => Promise.reject(OFFLINE);
    expect(await outcome(said)).toBe('Failed to fetch');
    core = async () => {};
  };

  it('уходит под своим видом, а поля и слов под ним не трогает', async () => {
    const kinds: number[] = [];
    const { seal } = numbers;
    numbers.seal = (kind, ...rest) => (kinds.push(kind), seal(kind, ...rest));
    draft.set('подпись');
    unsent.set('не отправилось');
    expect(await outcome(sender.post(letter(), never()))).toBeNull();
    expect([kinds, numbers.taken, draft.get(), unsent.get()]).toEqual([[2], 1, 'подпись', 'не отправилось']);
  });

  it('повтор — тем же предметом: та же команда; пришло без ответа — сказано тому, кто слал', async () => {
    const mine = letter();
    await lose(sender.post(mine, never()));
    await lose(sender.post(mine, never()));
    expect([numbersOf(), new Set(sent.map(({ commandId }) => commandId)).size]).toEqual([
      ['1:файл', '1:файл'],
      1,
    ]);
    sender.arrived(sent[0]!.envelope!);
    expect([late, numbers.taken]).toEqual([['файл'], 1]);
    sender.arrived(sent[1]!.envelope!);
    expect(late).toHaveLength(1);
  });

  it('о двух посланных неизвестно разом — у каждого своя команда, и второй раз не уходит ни одно', async () => {
    draft.set('раз');
    await lose(sender.say('раз'));
    const mine = letter();
    await lose(sender.post(mine, never()));
    // Ядро приняло оба: повтору оно скажет, что такая команда уже была.
    core = () => Promise.reject(refused(409, 'COMMAND_REUSED'));
    expect(await outcome(sender.say('раз'))).toBeNull();
    expect(await outcome(sender.post(mine, never()))).toBeNull();
    const [text, file, textAgain, fileAgain] = sent.map(({ commandId }) => commandId);
    expect([textAgain, fileAgain, text === file]).toEqual([text, file, false]);
    // Принятыми названы прежние номера, а взятые повторами — возвращены.
    expect([numbers.taken, numbers.last]).toEqual([2, 2]);
    core = async () => {};
    await sender.say('два');
    expect(numbersOf().at(-1)).toBe('3:два');
  });

  it('текст пришёл событием — файл по-прежнему не отправлен, и наоборот', async () => {
    draft.set('раз');
    await lose(sender.say('раз'));
    const mine = letter();
    await lose(sender.post(mine, never()));
    sender.arrived(sent[0]!.envelope!);
    expect([draft.get(), late]).toEqual(['', []]);
    sender.arrived(sent[1]!.envelope!);
    expect([late, numbers.taken]).toEqual([['файл'], 2]);
  });

  it('посланное прежней строкой оказалось принятым, пока ждали очереди, — второй раз не уходит', async () => {
    const mine = sender.letter(2, FILE, () => late.push('файл'), ['e1:прежний']);
    let accept = () => {};
    core = () => new Promise<void>((resolve) => (accept = resolve));
    const text = sender.say('раз');
    const file = sender.post(mine, never());
    await clock.advance(0);
    sender.arrived('e1:прежний');
    accept();
    expect([await outcome(text), await outcome(file)]).toEqual([null, null]);
    expect([numbersOf(), late, numbers.taken]).toEqual([['1:раз'], ['файл'], 1]);
  });

  it('ядро отказало — номер свободен, а неизвестный номер текста не достанется никому', async () => {
    await lose(sender.say('раз'));
    core = () => Promise.reject(refused(429, 'CHAT_RATE'));
    expect(await outcome(sender.post(letter(), never()))).toBe('слова ядра');
    core = async () => {};
    await sender.say('два');
    expect(numbersOf()).toEqual(['1:раз', '2:файл', '2:два']);
  });

  it('передумали до очереди, пока ждёт ключей и когда оно в пути — ждать перестают сразу, очередь идёт дальше', async () => {
    const early = new AbortController();
    early.abort();
    expect(await outcome(sender.post(letter(), early.signal))).toMatch(/abort/i);
    expect(numbers.sealed).toEqual([]);

    const waits = new AbortController();
    numbers.answers = ['hold'];
    const waited = outcome(sender.post(letter(), waits.signal));
    await clock.advance(2000);
    waits.abort();
    expect(await waited).toBe('the message is given up');
    expect(waiting.get()).toBeNull();

    const flies = new AbortController();
    core = () => new Promise(() => {});
    const flown = outcome(sender.post(letter(), flies.signal));
    await clock.settle();
    flies.abort();
    expect(await flown).toBe('the message is given up');
    core = async () => {};
    await sender.say('два');
    // Ушедший конверт ядро могло и принять: номер его другому не достаётся.
    expect(numbersOf()).toEqual(['1:файл', '2:два']);
    sender.arrived(sent[0]!.envelope!);
    expect(late).toEqual([]);
  });

  it('передумали о том, что уже кончилось, — другое сообщение ждёт ключей дальше', async () => {
    const stop = new AbortController();
    await lose(sender.post(letter(), stop.signal));
    numbers.answers = ['hold'];
    const said = outcome(sender.say('раз'));
    await clock.advance(2000);
    stop.abort();
    await clock.advance(5000);
    expect(await said).toBeNull();
  });

  it('посланное прежней строкой узнаётся по конверту и здесь', async () => {
    sender.letter(2, FILE, () => late.push('прежний'), ['e1:7:файл:0']);
    sender.arrived('e1:7:файл:0');
    expect([late, numbers.taken]).toEqual([['прежний'], 0]);
  });
});
