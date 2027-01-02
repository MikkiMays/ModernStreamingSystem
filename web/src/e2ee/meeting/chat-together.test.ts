import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { sendFailures } from '../../api/client';
import { failureText, flush as flushFailures, resetFailures, startFailureReports } from '../../core/failure';
import { flush as flushInsight, resetInsightForTest, startInsight } from '../../core/insight';
import type { LinkFragment } from '../../core/link-fragment';
import { Meeting } from '../../core/meeting';
import { encrypted, encryptMeeting } from '../../core/meeting-encryption';
import type { OwnRow } from '../../core/recent';
import { Store } from '../../core/store';
import { diagnosticsText, recentErrors } from '../../core/support';
import type { View } from '../csk1/state';
import { fakeRtc, FakeWorker } from '../media/testing-rtc';
import { outgoingOf } from '../../ui/encryption/outgoing';
import { awaiting, unadmitted } from '../../ui/encryption/view';
import { openRoom, Page, pages, pass, TOLD, type RoomCore } from './testing-room';

/**
 * Чат целиком: настоящие встречи с настоящими ключами над ядром, которое говорит, как настоящее (`testing-room.ts`).
 * Подставные — ещё комната SDK и воркер слоя медиа.
 */

/** Приложение здесь грузится настоящее — на медленной машине дольше обычного срока теста. */
vi.setConfig({ testTimeout: 120_000 });

vi.mock('livekit-client', async (importOriginal) => {
  const sdk = await importOriginal<typeof import('livekit-client')>();
  const { EventEmitter } = await import('node:events');
  class FakeRoom extends EventEmitter {
    state = 'disconnected';
    engine = { client: { sendAddTrack() {} } };
    remoteParticipants = new Map();
    localParticipant = Object.assign(new EventEmitter(), {
      ...{ trackPublications: new Map(), isMicrophoneEnabled: false, isCameraEnabled: false },
      ...{ isScreenShareEnabled: false, getTrackPublication: () => undefined },
    });
    disconnect = async () => void (this.state = 'disconnected');
    connect = async () => {
      this.state = 'connected';
      this.emit(sdk.RoomEvent.Connected);
    };
  }
  return { ...sdk, Room: FakeRoom, createLocalAudioTrack: vi.fn() };
});

/** Секрет ссылки — у каждой страницы свой, а хранилище здесь одно на всех. */
const link = vi.hoisted(() => ({ now: null as LinkFragment | null }));
vi.mock('../../core/meeting-mode', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../core/meeting-mode')>()),
  secretFor: () => link.now,
}));
/** Свои прежние строки — тоже у каждой вкладки свои. */
vi.mock('../../core/recent', async (importOriginal) => {
  const tabOf = (row: string) => pages.findLast(({ ids }) => ids.at(-1) === row)!.tab;
  return {
    ...(await importOriginal<typeof import('../../core/recent')>()),
    ownRows: (_: string, now: string) => tabOf(now).filter(({ id }) => id !== now),
    noteRow: (_: string, row: OwnRow) => void tabOf(row.id).push(row),
  };
});
const SECRET = { k: 'S3cretOfTheLink_-0123A', kg: '77' } as LinkFragment;

/** Воркер слоя, который отвечает сразу. */
class LiveWorker extends FakeWorker {
  override postMessage(...args: Parameters<FakeWorker['postMessage']>) {
    super.postMessage(...args);
    const [message] = args;
    const stats = { generation: null, halted: false, failed: 0, dropped: 0, pipes: [] };
    if (message.t === 'init') queueMicrotask(() => this.say({ t: 'ready' }));
    if (message.t === 'stats')
      queueMicrotask(() => this.say({ t: 'stats', request: message.request, stats }));
  }
}

let core: RoomCore;
/** `row` — войти строкой, которая во встрече уже была. */
const enter = async (name: string, { linked = true, row }: { linked?: boolean; row?: string } = {}) => {
  link.now = linked ? SECRET : null;
  return Page.enter(core, name, row);
};
const reload = async (page: Page, row?: string) => {
  link.now = SECRET;
  await page.reload(row);
};
/** Впустить друг друга. */
const admit = (one: Page, other: Page) => {
  one.meeting.keys!.approve(other.id);
  other.meeting.keys!.approve(one.id);
};
/** Войти по очереди и дождаться, пока ключи встанут у всех, а история прочитана. */
const meet = async (...names: string[]) => {
  const all: Page[] = [];
  for (const name of names) all.push(await enter(name));
  await pass(10_000);
  return all;
};
const open = (mode = 2) => {
  // Так, как входит приложение: связка — раньше запуска.
  core = openRoom(mode, async (admission, host) => {
    const meeting = new Meeting(admission);
    if (encrypted(admission)) await encryptMeeting(meeting, host);
    return meeting;
  });
  fakeRtc();
  vi.stubGlobal('Worker', LiveWorker);
};

beforeEach(() => {
  localStorage.clear();
  sessionStorage.clear();
});
afterEach(async () => {
  for (const page of pages.splice(0)) page.meeting.dispose();
  await pass(100);
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

/** Дождаться работы страницы: её время идёт, только пока его двигает тест. */
const through = async <T>(work: Promise<T>): Promise<T> => {
  let over = false;
  const done = work.finally(() => (over = true));
  done.catch(() => {});
  do await pass(300);
  while (!over);
  return done;
};
/** Сказать — и дождаться, пока сообщение увидят остальные; отправка вправе ждать и смены ключей. */
const say = (page: Page, text: string) => through(page.say(text));
/** Набрать и нажать «Отправить», как человек; `true` — поле стёрто, потому что сообщение принято. */
const press = (page: Page, text = page.meeting.draft.get()) => {
  page.meeting.draft.set(text);
  return outgoingOf(page.meeting).send();
};
/** Что человек видит под перепиской: текст в поле и слова под ним. */
const field = ({ meeting }: Page) => [meeting.draft.get(), meeting.unsent.get()];
const saidBy = (page: Page) => page.said.map((line) => line.split(': ')[1]);
/** Конверты, принятые ядром, — номера, которые им дали авторы: из самих строк переписки они не видны. */
const sends = () => core.commands.filter(({ command }) => command.type === 'message.send');
/** Сколько раз страница просила ключи прежних сообщений. */
const asksBy = ({ id }: Page) =>
  core.commands.filter(({ from, command }) => from === id && command.option === 'ask').length;
const pageReads = () => core.asked.filter((line) => line.endsWith('GET /messages'));

describe('двое', () => {
  it('сказанное видно обоим — с именем из карточки, в одном порядке; звука от своего нет; ядро видит конверты', async () => {
    open();
    const [anna, boris] = (await meet('Анна', 'Борис')) as [Page, Page];
    expect([await say(anna, 'привет'), await say(boris, 'и тебе')]).toEqual([null, null]);
    const talk = ['Анна: привет', 'Борис: и тебе'];
    expect([anna.said, boris.said]).toEqual([talk, talk]);
    expect(anna.rows.map((row) => row.kind === 'message' && row.own)).toEqual([true, false]);
    expect([anna.meeting.unread.get(), boris.meeting.unread.get()]).toEqual([1, 1]);
    expect(core.messages.every(({ text }) => text.startsWith('e1:'))).toBe(true);
    expect(anna.said.join()).not.toContain(TOLD);
    // В снимке встречи конвертов нет: его читают и те места экрана, которые о шифровании не знают.
    for (const page of [anna, boris]) expect(page.meeting.snapshot.get().messages).toEqual([]);
  });

  it('длинное — запросом, короткое — сокетом: у обоих порядок ядра, и ничего не потеряно', async () => {
    open();
    core.latency.http = 400;
    const [anna, boris] = (await meet('Анна', 'Борис')) as [Page, Page];
    const long = 'я'.repeat(4000);
    const both = Promise.all([anna.say(long), boris.say('коротко')]);
    await pass(2000);
    expect(await both).toEqual([null, null]);
    expect(sends().map(({ by }) => by)).toEqual(['socket', 'http']);
    for (const page of [anna, boris]) expect(saidBy(page)).toEqual(['коротко', long]);
  });

  it('открытый текст шифрованной встречи со страницы не уходит, кто бы его ни отправлял', async () => {
    open();
    const [anna] = (await meet('Анна')) as [Page];
    await expect(anna.meeting.command('message.send', 'с доски')).rejects.toMatchObject({
      code: 'E2EE_CONTENT',
    });
    expect([sends(), core.out.filter((line) => line.includes('с доски'))]).toEqual([[], []]);
  });
});

describe('связь рвётся посреди отправки', () => {
  const two = async () => {
    open();
    return (await meet('Анна', 'Борис')) as [Page, Page];
  };

  /** Борис нажал «Отправить», ядро приняло, а ответа он не дождался; связь вернётся — придёт и событие. */
  const unanswered = async (boris: Page, text: string) => {
    core.deaf.add(boris.id);
    const sent = press(boris, text);
    await pass(100);
    core.lose(boris.id);
    await pass(4000);
    expect([await sent, ...field(boris)]).toEqual([
      false,
      text,
      expect.stringContaining('попробуйте ещё раз'),
    ]);
  };

  it('ядро приняло, а ответ пропал: пришло событием — слов о неудаче нет, поле пусто; то же слово потом — новое сообщение', async () => {
    const [anna, boris] = await two();
    await unanswered(boris, 'да');
    core.mend(boris.id);
    await pass(5000);
    expect([saidBy(anna), saidBy(boris), field(boris)]).toEqual([['да'], ['да'], ['', '']]);
    await say(anna, 'а второй вопрос?');
    await pass(600_000);
    expect(await through(press(boris, 'да'))).toBe(true);
    await pass(12_000);
    // И дыры в номерах у Анны нет.
    for (const page of [anna, boris]) expect(saidBy(page)).toEqual(['да', 'а второй вопрос?', 'да']);
  });

  it('пока ответа не было, текст исправили: принятое видно, а исправленное осталось в поле', async () => {
    const [anna, boris] = await two();
    await unanswered(boris, 'буду в пять');
    boris.meeting.draft.set('буду в шесть');
    core.mend(boris.id);
    await pass(5000);
    expect([saidBy(anna), field(boris)]).toEqual([['буду в пять'], ['буду в шесть', '']]);
    expect(await through(press(boris))).toBe(true);
    await pass(12_000);
    expect(saidBy(anna)).toEqual(['буду в пять', 'буду в шесть']);
  });

  it('события не видно, а поле стёрли: то же слово — новое сообщение, под своим номером', async () => {
    const [anna, boris] = await two();
    await unanswered(boris, 'да');
    boris.meeting.draft.set('');
    // Запросы ходят, а сокет ещё нет: прежнее событием не пришло.
    core.mend(boris.id);
    core.socketless.add(boris.id);
    expect(await through(press(boris, 'да'))).toBe(true);
    core.mend(boris.id);
    await pass(12_000);
    for (const page of [anna, boris]) expect(saidBy(page)).toEqual(['да', 'да']);
  });

  it('событие застало второе нажатие: оно кончилось сразу, и сообщение одно', async () => {
    const [anna, boris] = await two();
    await unanswered(boris, 'дошло?');
    core.mend(boris.id);
    // Повтор ещё ждёт ключей — или уже послан, — когда связка узнаёт, что прежнее принято.
    const again = press(boris);
    await pass(5000);
    expect([await again, ...field(boris)]).toEqual([true, '', '']);
    await pass(12_000);
    for (const page of [anna, boris]) expect(saidBy(page)).toEqual(['дошло?']);
  });

  it('до ядра не дошло: повтор — под тем же номером, и пропажей у собеседника он не назван', async () => {
    const [anna, boris] = await two();
    core.lose(boris.id);
    const said = boris.say('слышно?');
    await pass(4000);
    expect(await said).not.toBeNull();
    core.mend(boris.id);
    await pass(5000);
    expect(await say(boris, 'слышно?')).toBeNull();
    await say(boris, 'ещё');
    await pass(12_000);
    expect(saidBy(anna)).toEqual(['слышно?', 'ещё']);
  });

  it('ядро приняло, событие ещё не дошло, а человек нажал снова: `COMMAND_REUSED` — это «отправлено»', async () => {
    const [anna, boris] = await two();
    core.deaf.add(boris.id);
    const said = boris.say('раз');
    await pass(100);
    core.lose(boris.id);
    await pass(3000);
    expect(await said).not.toBeNull();
    // Связь вернулась, а сокет ещё нет: повтор идёт запросом — с новым конвертом.
    core.mend(boris.id);
    const again = boris.say('раз');
    await pass(200);
    expect(await again).toBeNull();
    const [first, second] = [sends()[0]!.command, sends().at(-1)!.command];
    expect(second.commandId).toBe(first.commandId);
    expect(second.envelope).not.toBe(first.envelope);
    await pass(12_000);
    expect([saidBy(anna), saidBy(boris)]).toEqual([['раз'], ['раз']]);
  });

  it('ядро отказало — номер возвращён: следующее сообщение дыры не оставляет', async () => {
    const [anna, boris] = await two();
    core.refuse = (_, { type }) => (type === 'message.send' ? { status: 429, code: 'CHAT_RATE' } : null);
    expect(await say(boris, 'раз')).not.toBeNull();
    core.refuse = null;
    expect(await say(boris, 'два')).toBeNull();
    await say(boris, 'три');
    await pass(12_000);
    expect(saidBy(anna)).toEqual(['два', 'три']);
  });

  it('ответили отказом, а сообщение осталось: исправленное видно рядом с прежним, хотя номер у них один', async () => {
    const [anna, boris] = await two();
    await say(anna, 'раз');
    core.refuse = (from, { type, envelope }) => {
      if (type !== 'message.send') return null;
      core.refuse = null;
      // Самому автору событие не пришло: о принятом он узнает позже, из переписки.
      core.deaf.add(from);
      core.put(from, envelope!);
      core.deaf.delete(from);
      return { status: 429, code: 'CHAT_RATE' };
    };
    expect(await say(anna, 'старое')).not.toBeNull();
    expect(await say(anna, 'НОВОЕ')).toBeNull();
    expect(new Set(sends().map(({ command }) => command.envelope)).size).toBe(3);
    await say(anna, 'три');
    await pass(60_000);
    for (const page of [anna, boris]) expect(saidBy(page)).toEqual(['раз', 'старое', 'НОВОЕ', 'три']);
  });

  it('пропущенное при обрыве досказано лентой или, если её обрезали, страницей — в порядке и без звука', async () => {
    const [anna, boris] = await two();
    await say(anna, 'раз');
    for (const trimmed of [false, true]) {
      core.trimmed = trimmed;
      core.lose(boris.id);
      await say(anna, `без Бориса ${trimmed}`);
      const unread = boris.meeting.unread.get();
      core.mend(boris.id);
      await pass(5000);
      expect(boris.meeting.unread.get()).toBe(unread);
    }
    await say(anna, 'два');
    expect(saidBy(boris)).toEqual(['раз', 'без Бориса false', 'без Бориса true', 'два']);
    expect(saidBy(boris)).toEqual(saidBy(anna));
  });
});

describe('возврат новой строкой, о котором человек не просил', () => {
  const UNSENT = 'Сообщение не отправилось — попробуйте ещё раз';
  const back = async (page: Page, linked = true, ms = 10_000) => {
    link.now = linked ? SECRET : null;
    const was = page.id;
    page.meeting.encryption.get()!.rejoin();
    await pass(ms);
    expect(page.id).not.toBe(was);
  };

  it('недописанное — в поле новой встречи, и слов под ним нет', async () => {
    open();
    const [, boris] = (await meet('Анна', 'Борис')) as [Page, Page];
    boris.meeting.draft.set(' длинное недописанное');
    await back(boris);
    expect(field(boris)).toEqual([' длинное недописанное', '']);
    // И ещё раз: возврат за возвратом ничего не теряет.
    await back(boris);
    expect(field(boris)).toEqual([' длинное недописанное', '']);
  });

  it('сообщение ждало ключей — текст в поле, и сказано, что оно не отправилось; нажал — ушло', async () => {
    open();
    const [anna, boris, vera] = (await meet('Анна', 'Борис', 'Вера')) as [Page, Page, Page];
    vera.leave();
    await pass(400);
    const sent = press(boris, 'важное');
    await pass(300);
    expect(outgoingOf(boris.meeting).sending.get()).toBe(true);
    await back(boris);
    expect([await sent, sends(), field(boris)]).toEqual([false, [], ['важное', UNSENT]]);
    expect(await through(press(boris))).toBe(true);
    await pass(5000);
    expect([saidBy(anna), field(boris)]).toEqual([['важное'], ['', '']]);
  });

  it.each([true, false])(
    'сообщение было в пути и всё же принято — слова уходят, и поле пусто (по ссылке: %s)',
    async (linked) => {
      open();
      const anna = await enter('Анна');
      const boris = await enter('Борис', { linked });
      await pass(3000);
      if (!linked) admit(anna, boris);
      await pass(7000);
      core.deaf.add(boris.id);
      const sent = press(boris, 'дошло?');
      await pass(100);
      expect(core.messages).toHaveLength(1);
      await back(boris, linked, 1000);
      // Сразу: не то человек нажал бы ещё раз, и сообщений стало бы два.
      expect(field(boris)).toEqual(['', '']);
      await pass(29_000);
      expect([await sent, field(boris)]).toEqual([false, ['', '']]);
      expect([saidBy(anna), core.messages.length]).toEqual([['дошло?'], 1]);
      // С ним покончено: то же слово — новое сообщение.
      if (!linked) admit(anna, boris);
      expect(await through(press(boris, 'дошло?'))).toBe(true);
      expect(core.messages).toHaveLength(2);
    },
  );

  it('было в пути, принято, а человек уже пишет другое: слова уходят, его текст остаётся', async () => {
    open();
    const [, boris] = (await meet('Анна', 'Борис')) as [Page, Page];
    core.deaf.add(boris.id);
    void press(boris, 'дошло?');
    await pass(100);
    link.now = SECRET;
    core.pageless = true;
    boris.meeting.encryption.get()!.rejoin();
    await pass(1000);
    core.pageless = false;
    expect(field(boris)).toEqual(['дошло?', UNSENT]);
    boris.meeting.draft.set('дошло? скажите');
    await pass(20_000);
    expect(field(boris)).toEqual(['дошло? скажите', '']);
  });

  it('до ядра не дошло — слова под текстом остаются, а второе нажатие отправляет один раз', async () => {
    open();
    const [anna, boris] = (await meet('Анна', 'Борис')) as [Page, Page];
    core.refuse = (from, { type }) =>
      type === 'message.send' && from === boris.id ? { status: 503, code: 'X' } : null;
    core.latency.http = core.latency.socket = 1000;
    void press(boris, 'слышно?');
    await pass(1500);
    await back(boris);
    core.latency.http = core.latency.socket = 10;
    await pass(20_000);
    expect([field(boris), core.messages]).toEqual([['слышно?', UNSENT], []]);
    core.refuse = null;
    expect(await through(press(boris))).toBe(true);
    await pass(12_000);
    expect(saidBy(anna)).toEqual(['слышно?']);
  });
});

describe('люди приходят и уходят', () => {
  it('уходят один за другим, а Анна пишет: доходит всё, и ни одно не ждёт дольше срока', async () => {
    open();
    const [anna, boris, ...others] = (await meet('Анна', 'Борис', 'Вера', 'Глеб', 'Дина', 'Егор')) as Page[];
    const ends: Promise<string | null>[] = [];
    for (const [n, page] of others.entries()) {
      page.leave();
      await pass(200);
      ends.push(anna!.say(`пока ${n}`));
      await pass(1300);
    }
    await pass(30_000);
    expect(await Promise.all(ends)).toEqual(others.map(() => null));
    expect(anna!.meeting.waiting.get()).toBeNull();
    const talk = others.map((_, n) => `пока ${n}`);
    expect([saidBy(anna!), saidBy(boris!)]).toEqual([talk, talk]);
  });

  it('сообщение ждёт вошедшего, потом — и ушедшего: под полем сказано, чего именно, и не раньше полутора секунд', async () => {
    open();
    const [anna, boris] = (await meet('Анна', 'Борис')) as [Page, Page];
    const vera = enter('Вера');
    const view = () => anna.meeting.encryption.get()!.view as View;
    for (let left = 200; left && view().readers === null; left--) await pass(10);
    expect(view()).toMatchObject({ hold: false, readers: expect.any(Number) });
    // Ядро отвечает, но медленно: поколение, которое назовёт Веру, не встанет ещё долго.
    core.latency.http = core.latency.socket = 2500;
    const sending = press(anna, 'заходи');
    await pass(1450);
    expect(anna.meeting.waiting.get()).toBeNull();
    await pass(100);
    expect(anna.meeting.waiting.get()).toBe('readers');
    core.latency.http = core.latency.socket = 10;
    boris.leave();
    for (let left = 100; left && !view().hold; left--) await pass(10);
    expect(anna.meeting.waiting.get()).toBe('left');
    expect(await through(sending)).toBe(true);
    expect(anna.meeting.waiting.get()).toBeNull();
    await vera;
  });

  it('пришёл по ссылке — прежнее открыли ему те, кто внутри; автор уже ушёл — тоже, и с именем', async () => {
    open();
    const [anna, boris] = (await meet('Анна', 'Борис')) as [Page, Page];
    await say(anna, 'первое');
    await say(boris, 'второе');
    const borisId = boris.id;
    boris.leave();
    await pass(10_000);
    const vera = await enter('Вера');
    await pass(15_000);
    expect(vera.said).toEqual(['Анна: первое', 'Борис: второе']);
    expect(vera.meeting.chat.get()).toMatchObject({ earlier: 'none', before: null });
    expect(vera.meeting.unread.get()).toBe(0);
    expect(pageReads()).toEqual([anna.id, borisId, vera.id].map((id) => `${id} GET /messages`));
  });

  it('открыл чат, едва войдя: вся страница — разом, хотя отдать её вправе лишь тот, до кого дошло слово автора', async () => {
    open();
    const all = (await meet('Анна', 'Борис', 'Вера', 'Глеб')) as Page[];
    for (let i = 0; i < 12; i++) await say(all[i % 4]!, `m${i}`);
    const dina = await enter('Дина');
    dina.meeting.chatOpen.set(true);
    await pass(1000);
    expect(saidBy(dina)).toEqual(Array.from({ length: 12 }, (_, i) => `m${i}`));
    expect(asksBy(dina)).toBeLessThanOrEqual(3);
  });

  it('автор закрыл вкладку, а ядро ещё числит его внутри: прочее — разом, его слова — когда его не станет', async () => {
    open();
    const [anna, boris, vera] = (await meet('Анна', 'Борис', 'Вера')) as [Page, Page, Page];
    for (const page of [anna, boris, vera]) await say(page, `от ${page.name}`);
    const gone = anna.id;
    core.lose(gone);
    anna.meeting.dispose();
    const gleb = await enter('Глеб');
    gleb.meeting.chatOpen.set(true);
    await pass(2000);
    expect(gleb.said).toEqual(['Анна: opening', 'Борис: от Борис', 'Вера: от Вера']);
    await pass(18_000);
    const asks = asksBy(gleb);
    core.leave(gone);
    await pass(3000);
    expect(gleb.said).toEqual(['Анна: от Анна', 'Борис: от Борис', 'Вера: от Вера']);
    expect(asksBy(gleb)).toBe(asks + 1);
  });

  it.each([3000, 8000, 15_000])(
    'единственного, у кого есть ключи, спросили без сокета (%i мс): вернулся — прежнее открылось само',
    async (gone) => {
      open();
      const [anna] = (await meet('Анна')) as [Page];
      for (const text of ['раз', 'два', 'три']) await say(anna, text);
      await pass(20_000);
      const boris = await enter('Борис');
      await pass(3000);
      core.lose(anna.id);
      await pass(gone);
      // Ждать человека не заставили: пока читать нечем, над перепиской так и сказано.
      expect(saidBy(boris)).toEqual([]);
      core.mend(anna.id);
      await pass(45_000);
      expect(saidBy(boris)).toEqual(['раз', 'два', 'три']);
      expect(boris.meeting.chat.get()!.before).toBeNull();
      const asks = asksBy(boris);
      expect(asks).toBeLessThanOrEqual(4);
      await pass(300_000);
      expect(asksBy(boris)).toBe(asks);
    },
  );

  it('сказала сразу, как вернулась связь, а пока её не было, вошёл другой: он прочтёт', async () => {
    open();
    const [anna] = (await meet('Анна')) as [Page];
    core.lose(anna.id);
    const boris = await enter('Борис');
    await pass(4000);
    core.mend(anna.id);
    expect(await say(anna, 'я вернулась')).toBeNull();
    await pass(30_000);
    expect(saidBy(boris)).toEqual(['я вернулась']);
  });

  it('вошёл по коду и был один; пока не было связи, вошёл другой: сказанное сразу после ждёт, пока его впустят', async () => {
    open();
    const vera = await enter('Вера', { linked: false });
    await pass(5000);
    core.lose(vera.id);
    const anna = await enter('Анна');
    await pass(4000);
    core.mend(vera.id);
    let how: string | null | undefined;
    void vera.say('я вернулась').then((answer) => (how = answer));
    await pass(10_000);
    expect([how, sends()]).toEqual([undefined, []]);
    admit(vera, anna);
    await pass(10_000);
    expect(how).toBeNull();
    expect([vera, anna].map(saidBy)).toEqual([['я вернулась'], ['я вернулась']]);
    expect(anna.meeting.chat.get()!.before).toBeNull();
  });

  it('сокета нет, а запросы ходят: одному — отказ; вошёл другой — сказанное снова уходит ключом, который назван и ему', async () => {
    open();
    const [anna] = (await meet('Анна')) as [Page];
    core.unplug(anna.id);
    await pass(1000);
    const started = performance.now();
    expect(await say(anna, 'слышно?')).toBe('Сообщение не ушло: ключи ещё меняются. Отправьте ещё раз');
    expect(performance.now() - started).toBeGreaterThanOrEqual(30_000);
    expect(sends()).toEqual([]);
    const boris = await enter('Борис');
    expect(await say(anna, 'слышно?')).toBeNull();
    await pass(3000);
    expect(saidBy(boris)).toEqual(['слышно?']);
    core.mend(anna.id);
    await pass(60_000);
    expect([anna, boris].map(saidBy)).toEqual([['слышно?'], ['слышно?']]);
    expect(asksBy(boris)).toBe(0);
  });

  it.each([true, false])('один во встрече, связь цела — говорит сразу (по ссылке: %s)', async (linked) => {
    open();
    const anna = await enter('Анна', { linked });
    // Едва вошёл: ждать снимка отдельно не приходится.
    const started = performance.now();
    expect(await say(anna, 'раз')).toBeNull();
    expect(performance.now() - started).toBeLessThan(1500);
    await pass(5000);
    const later = performance.now();
    expect(await say(anna, 'два')).toBeNull();
    expect(performance.now() - later).toBeLessThan(1000);
    expect(saidBy(anna)).toEqual(['раз', 'два']);
  });

  it('пришёл по ссылке, а рассказать некому: одно число над перепиской, а новое — видно', async () => {
    open();
    const [anna] = (await meet('Анна')) as [Page];
    await say(anna, 'первое');
    await say(anna, 'второе');
    anna.leave();
    await pass(1000);
    const vera = await enter('Вера');
    await pass(30_000);
    expect(vera.meeting.chat.get()).toMatchObject({ rows: [], before: { count: 2, why: 'nobody' } });
    await say(vera, 'есть кто?');
    expect(vera.said).toEqual(['Вера: есть кто?']);
  });

  it('пришёл по коду: пока не впустили, его не слышно; впустили — слышно, а прежнего он не видит и не просит', async () => {
    open();
    const [anna, boris] = (await meet('Анна', 'Борис')) as [Page, Page];
    await say(anna, 'до него');
    const vera = await enter('Вера', { linked: false });
    await pass(10_000);
    const [reads, unread] = [pageReads().length, anna.meeting.unread.get()];
    const early = vera.say('меня слышно?');
    await pass(35_000);
    void early;
    expect([saidBy(anna), anna.meeting.unread.get()]).toEqual([['до него'], unread]);
    for (const page of [anna, boris]) page.meeting.keys!.approve(vera.id);
    for (const page of [anna, boris]) vera.meeting.keys!.approve(page.id);
    await pass(10_000);
    expect(await say(vera, 'а теперь?')).toBeNull();
    expect(await say(anna, 'да')).toBeNull();
    expect(saidBy(anna).slice(-2)).toEqual(['а теперь?', 'да']);
    expect(saidBy(vera).slice(-2)).toEqual(['а теперь?', 'да']);
    expect(saidBy(vera)).not.toContain('до него');
    expect(vera.meeting.chat.get()!.before).toEqual({ count: 1, why: 'code' });
    expect(core.asked.filter((line) => line === `${vera.id} GET /messages`)).toEqual([]);
    expect(reads).toBe(2);
  });

  it('остался один вошедший по коду, у двери — ещё один: сообщение ждёт его согласия, и об этом сказано', async () => {
    open();
    const [anna] = (await meet('Анна')) as [Page];
    const vera = await enter('Вера', { linked: false });
    await pass(5000);
    admit(anna, vera);
    await pass(5000);
    anna.leave();
    await pass(6000);
    const gleb = await enter('Глеб', { linked: false });
    await pass(3000);
    const keys = () => vera.meeting.encryption.get()!;
    expect([awaiting(keys()), unadmitted(keys())]).toEqual([false, ['Глеб']]);
    expect(await through(press(vera, 'входи'))).toBe(false);
    expect(field(vera)).toEqual(['входи', { unadmitted: true }]);
    const again = press(vera);
    await pass(3000);
    expect(vera.meeting.waiting.get()).toBe('keys');
    admit(vera, gleb);
    expect(await through(again)).toBe(true);
    await pass(3000);
    expect([saidBy(gleb), field(vera)]).toEqual([['входи'], ['', '']]);
  });

  it('ждал у двери, а разговор шёл: впустили — он видит, сколько сказано без него, и ни одного «не удалось»; его слово дождалось и дошло', async () => {
    open();
    const [anna, boris] = (await meet('Анна', 'Борис')) as [Page, Page];
    await say(anna, 'до него');
    const vera = await enter('Вера', { linked: false });
    await pass(5000);
    const shown = new Set<string>();
    vera.meeting.chat.subscribe(() => vera.said.forEach((line) => shown.add(line)));
    await say(anna, 'он там ещё?');
    await pass(20_000);
    await say(boris, 'впускаю');
    const sent = sends().length;
    const waiting = vera.say('я здесь');
    await pass(6000);
    expect([sends().length, vera.meeting.waiting.get()]).toEqual([sent, 'keys']);
    anna.meeting.keys!.approve(vera.id);
    expect(await through(waiting)).toBeNull();
    await say(boris, 'привет');
    await pass(40_000);
    expect(vera.said).toEqual(['Вера: я здесь', 'Борис: привет']);
    expect([...shown]).toEqual(vera.said);
    expect(vera.meeting.chat.get()!.before).toEqual({ count: 3, why: 'code' });
    for (const page of [anna, boris]) expect(saidBy(page).slice(-2)).toEqual(['я здесь', 'привет']);
    expect([vera.meeting.unread.get(), asksBy(vera)]).toEqual([1, 0]);
  });

  it('страницу перезагрузили: сказанное раньше — справа и под своим именем, чужое — слева', async () => {
    open();
    const [anna, boris] = (await meet('Анна', 'Борис')) as [Page, Page];
    await say(anna, 'раз');
    await say(boris, 'два');
    link.now = SECRET;
    await anna.reload();
    await pass(15_000);
    expect(anna.said).toEqual(['Анна: раз', 'Борис: два']);
    expect(anna.rows.map((row) => row.kind === 'message' && row.own)).toEqual([true, false]);
    expect(anna.meeting.unread.get()).toBe(0);
    await say(boris, 'с возвращением');
    expect([anna.said.at(-1), anna.meeting.unread.get()]).toEqual(['Борис: с возвращением', 1]);
  });

  it('вошедший по коду ушёл, карточку его забыли, а человек вернулся новой строкой: сказанное им всё ещё «без проверки»', async () => {
    open();
    const [anna] = (await meet('Анна')) as [Page];
    const vera = await enter('Вера', { linked: false });
    await pass(3000);
    anna.meeting.keys!.approve(vera.id);
    await pass(3000);
    await say(vera, 'я по коду');
    await say(anna, 'вижу');
    const marks = () => anna.rows.map((row) => row.kind === 'message' && [row.name, row.linked]);
    const all = [
      ['Вера', false],
      ['Анна', true],
    ];
    expect(marks()).toEqual(all);
    vera.leave();
    await pass(150_000);
    expect(marks()).toEqual(all);
    // И тому, кто её здесь уже не застал: её карточку отдаёт ядро.
    const boris = await enter('Борис');
    await pass(15_000);
    expect(boris.rows.map((row) => row.kind === 'message' && [row.name, row.linked])).toEqual(all);
    link.now = SECRET;
    anna.meeting.encryption.get()!.rejoin();
    await pass(20_000);
    expect(marks()).toEqual(all);
  });

  it('вернулся новой строкой: прочитанное на месте и своё — своё, пропущенное дочитано, ключи новые', async () => {
    open();
    const [anna, boris] = (await meet('Анна', 'Борис')) as [Page, Page];
    await say(anna, 'раз');
    await say(boris, 'два');
    const before = boris.id;
    link.now = SECRET;
    const { encryption } = boris.meeting;
    encryption.get()!.rejoin();
    await pass(100);
    await say(anna, 'пока его не было');
    await pass(20_000);
    expect(boris.id).not.toBe(before);
    expect(saidBy(boris)).toEqual(['раз', 'два', 'пока его не было']);
    expect(boris.rows.map((row) => row.kind === 'message' && row.own)).toEqual([false, true, false]);
    expect(await say(boris, 'вернулся')).toBeNull();
    expect(saidBy(anna).at(-1)).toBe('вернулся');
  });

  it('встреча кончилась: прочитанное остаётся, сказать больше нельзя', async () => {
    open();
    const [anna, boris] = (await meet('Анна', 'Борис')) as [Page, Page];
    await say(anna, 'раз');
    core.finish();
    await pass(3000);
    expect(saidBy(boris)).toEqual(['раз']);
    expect(await say(boris, 'ау')).toBe('Сообщение не отправилось — попробуйте ещё раз');
    expect(boris.meeting.chat.get()!.earlier).toBe('none');
  });
});

describe('чьё сообщение, говорит карточка, которой оно открыто', () => {
  /** Строки так, как их видит человек: чья, под каким именем, с отметкой ли — и слова. */
  const lines = (page: Page) =>
    page.rows.map((row) =>
      row.kind === 'message'
        ? `${row.own ? '> ' : ''}${row.name}${row.linked === false ? ' без проверки' : ''}: ${row.body.state === 'text' ? row.body.text : row.body.state}`
        : `−${row.count}`,
    );
  const tile = (page: Page, row: string) =>
    page.meeting.encryption.get()!.view!.tiles.find(({ member }) => member === row)?.tile;
  const cardReads = (page: Page) =>
    core.asked.filter((line) => line.startsWith(page.id) && line.includes('/e2ee/cards')).length;
  /** Вошедший по коду говорил и ушёл; его здесь впустила Анна. */
  const guest = async (anna: Page, ...words: string[]) => {
    const gleb = await enter('Глеб', { linked: false });
    await pass(5000);
    admit(anna, gleb);
    await pass(5000);
    for (const one of words) expect(await say(gleb, one)).toBeNull();
    const { id } = gleb;
    gleb.leave();
    await pass(10_000);
    return id;
  };

  it('вернувшийся новой строкой: сказанное прежними подписано по-прежнему', async () => {
    open();
    const [anna] = (await meet('Анна')) as [Page];
    await guest(anna, 'слова гостя');
    const boris = await enter('Борис');
    await pass(15_000);
    await reload(anna);
    await pass(30_000);
    expect(await say(anna, 'это я')).toBeNull();
    for (const page of [anna, boris])
      expect(lines(page).map((line) => line.replace('> ', ''))).toEqual([
        'Глеб без проверки: слова гостя',
        'Анна: это я',
      ]);
  });

  it('имя и отметка прочитанного не меняются, кто бы ни занял строку; занявшего её «проверенным» не назовут', async () => {
    open();
    const [anna] = (await meet('Анна')) as [Page];
    const row = await guest(anna, 'гость 1', 'гость 2');
    const boris = await enter('Борис');
    await pass(15_000);
    const before = ['Глеб без проверки: гость 1', 'Глеб без проверки: гость 2'];
    expect(lines(boris)).toEqual(before);
    await reload(anna, row);
    await pass(15_000);
    expect(lines(boris)).toEqual(before);
    for (const text of ['Анна 1', 'Анна 2', 'Анна 3']) expect(await say(anna, text)).toBeNull();
    const asked = cardReads(boris);
    await pass(60_000);
    expect(lines(boris)).toEqual(before);
    // Её слов здесь не видно — но и молчания об этом нет: ключей от неё нет, и плитка так и говорит.
    expect([anna.id, tile(boris, row)]).toEqual([row, 'waiting']);
    expect(cardReads(boris) - asked).toBeLessThanOrEqual(8);
  });

  it('прочитанное остаётся, когда строку занял невпущенный', async () => {
    open();
    const [anna, vera] = (await meet('Анна', 'Вера')) as [Page, Page];
    await say(anna, 'слова Анны');
    const row = anna.id;
    await reload(anna);
    await pass(10_000);
    const boris = await enter('Борис');
    await pass(20_000);
    const gleb = await enter('Глеб', { linked: false, row });
    await pass(20_000);
    expect(gleb.id).toBe(row);
    for (const page of [vera, boris]) expect(lines(page)).toEqual(['Анна: слова Анны']);
    expect(lines(anna)).toEqual(['> Анна: слова Анны']);
  });

  it('прежнюю мою строку занял другой: моё — моё, а его слова моими не стали', async () => {
    open();
    const [anna, vera] = (await meet('Анна', 'Вера')) as [Page, Page];
    await say(vera, 'раз');
    const row = vera.id;
    await reload(vera);
    await pass(30_000);
    const gleb = await enter('Глеб', { row });
    await pass(10_000);
    expect(await say(gleb, 'это Глеб')).toBeNull();
    await pass(60_000);
    expect(lines(vera)).toEqual(['> Вера: раз']);
    expect(tile(vera, row)).toBe('waiting');
    expect(lines(anna)[0]).toBe('Вера: раз');
  });
});

describe('много и по-старому', () => {
  it('тысяча сообщений: в снимке прежнего ядра и страницами нынешнего — всё открыто, по 50 за ход', async () => {
    open();
    const [anna] = (await meet('Анна')) as [Page];
    core.latency = { http: 1, socket: 1 };
    for (let n = 0; n < 1000; n++) {
      const said = anna.say(`${n}`);
      await pass(3);
      expect(await said).toBeNull();
    }
    const all = Array.from({ length: 1000 }, (_, n) => `${n}`);
    expect(saidBy(anna)).toEqual(all);
    core.old = true;
    const boris = await enter('Борис');
    await pass(60_000);
    expect(saidBy(boris)).toEqual(all);
    core.old = false;
    const vera = await enter('Вера');
    await pass(20_000);
    expect(saidBy(vera)).toEqual(all.slice(-50));
    expect(vera.meeting.chat.get()!.earlier).toBe('more');
    void vera.meeting.earlier();
    await pass(5000);
    expect(saidBy(vera)).toEqual(all.slice(-100));
  });

  it('ядро откатили посреди встречи: переписка — из снимка, страниц нет, говорить можно', async () => {
    open();
    const [anna, boris] = (await meet('Анна', 'Борис')) as [Page, Page];
    await say(anna, 'раз');
    core.old = true;
    core.trimmed = true;
    core.lose(boris.id);
    await say(anna, 'два');
    core.mend(boris.id);
    await pass(5000);
    expect(await say(boris, 'три')).toBeNull();
    const vera = await enter('Вера');
    await pass(15_000);
    for (const page of [anna, boris, vera]) expect(saidBy(page)).toEqual(['раз', 'два', 'три']);
  });

  it.each([0, 1])(
    'режим %i: ни страниц, ни чата конвертами — и в открытой встрече чат прежний',
    async (mode) => {
      open(mode);
      const [anna, boris] = (await meet('Анна', 'Борис')) as [Page, Page];
      const said = await say(anna, 'привет');
      await pass(20_000);
      expect(pageReads()).toEqual([]);
      for (const { meeting } of [anna, boris])
        expect([meeting.chat.get(), meeting.sealed, meeting.waiting.get()]).toEqual([null, null, null]);
      const { messages } = boris!.meeting.snapshot.get();
      expect([said, messages.map(({ text }) => text)]).toEqual(
        mode ? [expect.any(String), []] : [null, ['привет']],
      );
      expect(boris!.meeting.unread.get()).toBe(mode ? 0 : 1);
    },
  );
});

describe('ни слова наружу', () => {
  /** Имя такое, что ни в одном другом слове страницы его не встретить. */
  const NAME = 'Аполлинария';
  const TEXT = 'встречаемся у фонтана';

  it('текст, конверт и имя — ни журналу, ни отчётам, ни метрикам, ни хранилищу вкладки, ни уведомлению', async () => {
    const [log, beacons, toasts]: [string[], Blob[], string[]] = [[], [], []];
    open();
    resetFailures();
    resetInsightForTest();
    for (const level of ['log', 'info', 'warn', 'error', 'debug'] as const)
      vi.spyOn(console, level).mockImplementation((...words: unknown[]) => {
        const all = (word: unknown) =>
          JSON.stringify(word, word instanceof Error ? Object.getOwnPropertyNames(word) : undefined);
        log.push(words.map(all).join(' '));
      });
    const beacon = (_: string, body: Blob) => beacons.push(body) > 0;
    Object.defineProperty(navigator, 'sendBeacon', { configurable: true, value: beacon });
    vi.stubGlobal('cordDesktop', {
      ...{ protocol: { major: 2, minor: 0 }, features: ['notify'], bootstrap: {} },
      ...{
        on: () => () => {},
        send: (type: string, data: object) => void toasts.push(JSON.stringify([type, data])),
      },
    });
    startFailureReports(sendFailures);
    startInsight();

    const [anna, boris] = (await meet(NAME, 'Борис')) as [Page, Page];
    const tell = (error: unknown) => failureText(error, 'chat');
    await say(anna, TEXT);
    // Отказ ядра, обрыв связи, подменённый конверт, непрочитанная страница, открытый текст мимо конверта.
    core.refuse = (_, { type }) => (type === 'message.send' ? { status: 429, code: 'CHAT_RATE' } : null);
    await through(anna.meeting.say(TEXT).catch(tell));
    core.refuse = null;
    const { text: whole } = core.messages[0]!;
    core.put(anna.id, `${whole.slice(0, -4)}AAAA`);
    core.put(boris.id, whole);
    await through(anna.meeting.command('message.send', TEXT).catch(tell));
    core.lose(anna.id);
    const lost = anna.meeting.say(TEXT).catch(tell);
    core.trimmed = true;
    await pass(5000);
    core.mend(anna.id);
    await pass(5000);
    await lost;
    const vera = await enter('Вера');
    await pass(20_000);
    core.lose(vera.id);
    await through(vera.meeting.earlier().catch(tell));
    for (const page of [anna, boris, vera]) expect(saidBy(page)).toContain(TEXT);
    expect(saidBy(boris)).toContain('unreadable');
    // Что у встречи есть для экрана — любое её хранилище, кто бы его ни читал: конверта нет ни в одном, и в чате тоже.
    for (const { meeting } of [anna, boris, vera]) {
      const stores = Object.entries(meeting).filter(([, value]) => value instanceof Store) as [
        string,
        Store<unknown>,
      ][];
      expect(stores.map(([name]) => name)).toEqual(expect.arrayContaining(['snapshot', 'chat', 'unread']));
      for (const [, store] of stores) expect(JSON.stringify(store.get()) ?? '').not.toContain('e1:');
    }
    const kept = [sessionStorage, localStorage].map((storage) => JSON.stringify({ ...storage }));
    for (const page of [vera, boris, anna]) page.leave();
    await pass(5000);
    void flushFailures(false);
    void flushInsight();
    await pass(1000);
    const sent = await through(Promise.all(beacons.map((body) => body.text())));

    // Просмотрено настоящее: отправка, пакеты ключей, отчёты об ошибках, аналитика, уведомление.
    const all = [...core.out, ...sent].join('\n');
    for (const part of ['"message.send"', '"e2ee.post"', 'client-errors', 'session_start'])
      expect(all).toContain(part);
    expect(toasts.join('\n')).toContain('Новое сообщение');
    // Конверту дорога одна — команда чата.
    const carried = core.out.filter((line) => line.includes('"message.send"'));
    expect(carried.length).toBeGreaterThan(2);
    for (const line of carried) expect(line).not.toContain(TEXT);
    const rest = core.out.filter((line) => !line.includes('"message.send"'));
    const quiet = [...rest, ...sent, ...log, ...recentErrors(), diagnosticsText(), ...kept];
    for (const word of [...quiet, ...toasts]) {
      expect(word).not.toContain(TEXT);
      expect(word).not.toContain('e1:');
    }
    // Имя человек видит в уведомлении сам; больше его нет нигде.
    for (const word of quiet) expect(word).not.toContain(NAME);
  });
});
