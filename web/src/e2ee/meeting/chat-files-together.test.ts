import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { sendFailures } from '../../api/client';
import { flush as flushFailures, resetFailures, startFailureReports } from '../../core/failure';
import { flush as flushInsight, resetInsightForTest, startInsight } from '../../core/insight';
import { Meeting } from '../../core/meeting';
import { encrypted, encryptMeeting, fileRules } from '../../core/meeting-encryption';
import { Store } from '../../core/store';
import { diagnosticsText, recentErrors } from '../../core/support';
import { outgoingOf } from '../../ui/encryption/outgoing';
import { type Page, pass, type RoomCore } from './testing-room';
import { type Seals, watchSeals } from './testing-seals';
import { closeStage, comeBack, enterStage, link, openStage, SECRET, through } from './testing-stage';

/**
 * Файлы в чате целиком (Р-209): настоящие встречи с настоящими ключами и настоящим `tus` над ядром и службой загрузок,
 * которые говорят, как настоящие. Загрузчик и файл по отдельности — в `chat-files.test.ts`.
 */

vi.setConfig({ testTimeout: 120_000 });

vi.mock('tus-js-client', () =>
  vi.importActual('../../../node_modules/tus-js-client/lib.es5/browser/index.js'),
);
vi.mock('livekit-client', async (original) => (await import('./testing-stage')).stillSdk(original));
vi.mock('../../core/meeting-mode', async (original) => (await import('./testing-stage')).ownLink(original));
vi.mock('../../core/recent', async (original) => (await import('./testing-stage')).ownTab(original));

let core: RoomCore;
let seals: Seals;
let saved: { name: string; bytes: Promise<Uint8Array> }[];

const enter = (name: string, how?: { linked?: boolean; row?: string }) => enterStage(core, name, how);
const meet = async (...names: string[]) => {
  const all: Page[] = [];
  for (const name of names) all.push(await enter(name));
  await pass(10_000);
  return all;
};
const two = () => meet('Анна', 'Борис') as Promise<[Page, Page]>;
const admit = (one: Page, other: Page) => {
  one.meeting.keys!.approve(other.id);
  other.meeting.keys!.approve(one.id);
};

beforeEach(() => {
  localStorage.clear();
  sessionStorage.clear();
  seals = watchSeals();
  core = openStage(2, async (admission, host) => {
    const meeting = new Meeting(admission);
    if (encrypted(admission)) await encryptMeeting(meeting, host);
    return meeting;
  });
  fileRules.set({ offered: true, max: 100 * 1024 * 1024, executable: 'warn' });
  saved = [];
  URL.createObjectURL = (blob: Blob) => {
    saved.push({ name: '', bytes: blob.arrayBuffer().then((all) => new Uint8Array(all)) });
    return 'blob:x';
  };
  URL.revokeObjectURL = () => {};
  vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) {
    saved.at(-1)!.name = this.download;
  });
});
afterEach(async () => {
  await closeStage();
  seals.stop();
  fileRules.set(null);
  // Один кусок под одним ключом — один раз, что бы с файлом, страницей и связью ни случилось.
  expect(new Set(seals.pairs).size).toBe(seals.pairs.length);
});

const bytesOf = (size: number) => Uint8Array.from({ length: size }, (_, i) => (i * 11 + (i >> 8) * 5) & 0xff);
const fileOf = (name: string, size = 200_000) => new File([bytesOf(size)], name);
/** Прикрепить и нажать «Отправить», как человек. */
const press = (page: Page, files: File[], text = '') => {
  page.meeting.attached.set(files.map((file) => ({ id: file.name, file })));
  page.meeting.draft.set(text);
  return outgoingOf(page.meeting).send();
};
const strip = ({ meeting }: Page) => meeting.uploader.state.get();
const said = (page: Page) => page.said.map((line) => line.split(': ')[1]);
const sends = () => core.commands.filter(({ command }) => command.type === 'message.send');
const places = () => core.asked.filter((line) => line.endsWith('POST /attachments')).length;
/** Следующее сообщение ядро примет, а сказать об этом отправителю не сможет. */
const acceptSilently = () => {
  core.refuse = (from, { type }) => {
    if (type !== 'message.send') return null;
    core.refuse = null;
    core.deaf.add(from);
    return null;
  };
};
/** Дождаться: часы идут, пока не наступит. */
const until = async (ready: () => boolean) => {
  for (let spent = 0; spent < 1200 && !ready(); spent++) await pass(100);
  expect(ready()).toBe(true);
};
/** Скачать файл под этим именем — и чем кончилось: сохранённым или состоянием строки. */
const take = async (page: Page, name: string, size = 200_000) => {
  const row = page.rows.find(
    (one) => one.kind === 'message' && one.body.state === 'file' && one.body.name === name,
  )!;
  const before = saved.length;
  await through(page.meeting.save(row.id));
  if (saved.length === before) return page.meeting.saves.get().get(row.id)?.state;
  const last = saved.at(-1)!;
  return last.name === name && Buffer.from(await last.bytes).equals(Buffer.from(bytesOf(size)));
};

describe('двое', () => {
  it('файл и подпись — у обоих, в этом порядке; скачивается то, что послали; ядро имени не знает', async () => {
    const [anna, boris] = await two();
    expect(await through(press(anna, [fileOf('отчёт.pdf'), fileOf('план.txt', 10)], 'смотри'))).toBe(true);
    await pass(3000);
    for (const page of [anna, boris]) expect(said(page)).toEqual(['[отчёт.pdf]', '[план.txt]', 'смотри']);
    expect([await take(boris, 'отчёт.pdf'), await take(boris, 'план.txt', 10)]).toEqual([true, true]);
    expect(await take(anna, 'отчёт.pdf')).toBe(true);
    expect([boris.meeting.unread.get(), anna.meeting.unread.get()]).toEqual([3, 0]);
    expect([...core.attachments.values()].map(({ name }) => name)).toEqual(['', '']);
    expect(anna.meeting.attached.get()).toEqual([]);
  });

  it('автор ушёл — файл читается; вошедший по ссылке видит и прежний, вошедший по коду — только новые', async () => {
    const [anna, boris] = await two();
    await through(press(anna, [fileOf('до.pdf')]));
    await pass(3000);
    anna.leave();
    await pass(10_000);
    const vera = await enter('Вера');
    const gleb = await enter('Глеб', { linked: false });
    await pass(15_000);
    admit(boris, gleb);
    admit(vera, gleb);
    await pass(10_000);
    await through(press(boris, [fileOf('после.pdf')]));
    await pass(3000);
    expect([await take(boris, 'до.pdf'), await take(vera, 'до.pdf')]).toEqual([true, true]);
    expect([said(vera), said(gleb)]).toEqual([['[до.pdf]', '[после.pdf]'], ['[после.pdf]']]);
    expect(await take(gleb, 'после.pdf')).toBe(true);
    expect(gleb.meeting.chat.get()!.before).toEqual({ count: 1, why: 'code' });
  });

  it('конец встречи: прочитанный файл ещё скачивается; отправить нельзя ничего', async () => {
    const [anna, boris] = await two();
    await through(press(anna, [fileOf('отчёт.pdf')]));
    await pass(3000);
    core.finish();
    await pass(3000);
    expect(await take(boris, 'отчёт.pdf')).toBe(true);
    expect(await through(press(boris, [fileOf('поздно.pdf')]))).toBe(false);
    expect(core.attachments.size).toBe(1);
  });

  it('сервер отдал другой файл той же встречи — «повреждён», и не сохранено ничего', async () => {
    const [anna, boris] = await two();
    await through(press(anna, [fileOf('раз.pdf'), fileOf('два.pdf')]));
    await pass(3000);
    const [first, second] = [...core.tusd.stored.values()];
    core.serve = (id) => (core.tusd.stored.get(id) === first ? second : first)!.bytes;
    expect([await take(boris, 'раз.pdf'), await take(boris, 'два.pdf'), saved]).toEqual([
      'damaged',
      'damaged',
      [],
    ]);
  });
});

describe('между загрузкой и сообщением', () => {
  it('человек вышел, и ключи сменились: сообщение ждёт нового и уходит им', async () => {
    const [anna, boris, vera] = (await meet('Анна', 'Борис', 'Вера')) as [Page, Page, Page];
    core.tusd.finishAfter = 6000;
    const sent = press(anna, [fileOf('отчёт.pdf')]);
    await until(() => strip(anna).status === 'sending');
    const before = core.commands.length;
    vera.leave();
    expect(await through(sent)).toBe(true);
    await pass(3000);
    expect([said(boris), await take(boris, 'отчёт.pdf')]).toEqual([['[отчёт.pdf]'], true]);
    const after = core.commands.slice(before).filter(({ from }) => from === anna.id);
    const at = (what: string) => after.findIndex(({ command }) => (command.option ?? command.type) === what);
    expect(at('key')).toBeGreaterThanOrEqual(0);
    expect(at('message.send')).toBeGreaterThan(at('key'));
  });

  it('сообщение ждёт ключей — его можно не ждать: файл загружен, «Повторить» шлёт одно сообщение', async () => {
    const [anna] = (await meet('Анна')) as [Page];
    const vera = await enter('Вера', { linked: false });
    await pass(5000);
    admit(anna, vera);
    await pass(5000);
    anna.leave();
    await pass(6000);
    const gleb = await enter('Глеб', { linked: false });
    await pass(3000);
    const sent = press(vera, [fileOf('отчёт.pdf')], 'подпись');
    await until(() => !!vera.meeting.waiting.get());
    outgoingOf(vera.meeting).stop();
    expect(await through(sent)).toBe(false);
    expect(strip(vera)).toEqual({ name: 'отчёт.pdf', progress: 1, status: 'unsent' });
    expect([vera.meeting.draft.get(), vera.meeting.unsent.get(), sends()]).toEqual(['подпись', '', []]);
    admit(vera, gleb);
    await pass(5000);
    const patched = core.tusd.seen.length;
    // Второе нажатие шлёт и файл, и подпись: загружать заново нечего.
    void vera.meeting.uploader.resume();
    await until(() => strip(vera).status === 'done');
    await through(press(vera, [], 'подпись'));
    await pass(3000);
    expect([said(gleb), places(), core.tusd.seen.length]).toEqual([['[отчёт.pdf]', 'подпись'], 1, patched]);
  });
});

describe('сообщение о файле и связь', () => {
  it('ядро отказало — загружен, но не отправлен; «Повторить» — одно сообщение, без дыры в номерах', async () => {
    const [anna, boris] = await two();
    core.refuse = (_, { type }) => (type === 'message.send' ? { status: 429, code: 'CHAT_RATE' } : null);
    expect(await through(press(anna, [fileOf('отчёт.pdf')], 'подпись'))).toBe(false);
    expect([strip(anna).status, anna.meeting.draft.get()]).toEqual(['unsent', 'подпись']);
    core.refuse = null;
    await through(anna.meeting.uploader.resume());
    expect(await through(press(anna, [], 'подпись'))).toBe(true);
    await pass(12_000);
    expect([said(boris), places()]).toEqual([['[отчёт.pdf]', 'подпись'], 1]);
  });

  it('принято, а ответ пропал: пришло событием — «Загружено», и сообщение одно', async () => {
    const [anna, boris] = await two();
    core.tusd.finishAfter = 2000;
    const sent = press(anna, [fileOf('отчёт.pdf')]);
    await until(() => strip(anna).status === 'sending');
    await pass(1000);
    core.refuse = (from, { type, envelope }) => {
      if (type !== 'message.send') return null;
      core.refuse = null;
      core.put(from, envelope!);
      core.lose(from);
      return { status: 503, code: 'X' };
    };
    expect(await through(sent)).toBe(false);
    expect(strip(anna).status).toBe('unsent');
    core.mend(anna.id);
    await pass(8000);
    expect(strip(anna)).toEqual({ name: 'отчёт.pdf', progress: 1, status: 'done' });
    await pass(12_000);
    for (const page of [anna, boris]) expect(said(page)).toEqual(['[отчёт.pdf]']);
  });

  it('ответ пропал, а «Повторить» нажали раньше события: ядро узнаёт повтор, и сообщение одно', async () => {
    const [anna, boris] = await two();
    core.tusd.finishAfter = 2000;
    const sent = press(anna, [fileOf('отчёт.pdf')]);
    await until(() => strip(anna).status === 'sending');
    await pass(1000);
    acceptSilently();
    await until(() => core.messages.length === 1);
    core.lose(anna.id);
    expect(await through(sent)).toBe(false);
    // Запросы ходят, а сокета ещё нет.
    core.mend(anna.id);
    core.socketless.add(anna.id);
    await through(anna.meeting.uploader.resume());
    expect(strip(anna).status).toBe('done');
    core.mend(anna.id);
    await pass(12_000);
    for (const page of [anna, boris]) expect(said(page)).toEqual(['[отчёт.pdf]']);
  });

  it('связь пропадала посреди загрузки — файл доехал тем же местом и ключом', async () => {
    const [anna, boris] = await two();
    const sent = press(anna, [fileOf('большой.bin', 3_000_000)]);
    await until(() => strip(anna).progress > 0.3);
    core.lose(anna.id);
    await pass(2000);
    core.mend(anna.id);
    expect(await through(sent)).toBe(true);
    await pass(3000);
    expect([places(), seals.keys.size]).toEqual([1, 1]);
    expect(await take(boris, 'большой.bin', 3_000_000)).toBe(true);
  });
});

describe('вышел, не дождавшись', () => {
  it.each(['uploading', 'sending'])('полоса говорила «%s» — дальше ни байта и ни слова', async (moment) => {
    const [anna, boris] = await two();
    [core.tusd.latency, core.tusd.finishAfter] = [300, 3000];
    void press(anna, [fileOf('большой.bin', 3_000_000), fileOf('два.txt', 10)], 'подпись');
    await until(() => strip(anna).status === moment && strip(anna).progress > 0.3);
    void anna.meeting.leave();
    await pass(1000);
    const [asked, uploaded] = [core.asked.length, core.tusd.seen.length];
    await pass(60_000);
    const mine = core.asked.slice(asked).filter((line) => line.startsWith(anna.id));
    expect([mine, core.tusd.seen.length]).toEqual([[], uploaded]);
    expect([said(boris), sends(), places()]).toEqual([[], [], 1]);
    expect(['paused', 'unsent']).toContain(strip(anna).status);
  });
});

it('прежний файл всё ещё не отправлен — новый его не теснит и сам не пропадает', async () => {
  const [anna, boris] = await two();
  core.refuse = (_, { type }) => (type === 'message.send' ? { status: 429, code: 'CHAT_RATE' } : null);
  await through(press(anna, [fileOf('раз.pdf')]));
  expect(await through(press(anna, [fileOf('два.pdf')], 'подпись'))).toBe(false);
  expect([strip(anna).name, anna.meeting.attached.get().map(({ id }) => id)]).toEqual([
    'раз.pdf',
    ['два.pdf'],
  ]);
  core.refuse = null;
  expect(await through(outgoingOf(anna.meeting).send())).toBe(true);
  await pass(12_000);
  expect([said(boris), places()]).toEqual([['[раз.pdf]', '[два.pdf]', 'подпись'], 2]);
});

describe('возврат новой строкой', () => {
  it('посреди загрузки: файл — в полосе с «Повторить», остальные — над полем; повтор — новым ключом', async () => {
    const [anna, boris] = await two();
    core.tusd.latency = 1500;
    void press(boris, [fileOf('раз.bin', 3_000_000), fileOf('два.txt', 10)], 'подпись');
    await until(() => strip(boris).progress > 0.3);
    await comeBack(boris);
    expect(strip(boris)).toMatchObject({ name: 'раз.bin', status: 'error' });
    expect(boris.meeting.attached.get().map(({ id, leaving }) => [id, leaving])).toEqual([
      ['два.txt', undefined],
    ]);
    expect(boris.meeting.draft.get()).toBe('подпись');
    core.tusd.latency = 5;
    void boris.meeting.uploader.resume();
    await until(() => strip(boris).status === 'done');
    expect(await through(outgoingOf(boris.meeting).send())).toBe(true);
    await pass(5000);
    expect([said(anna), seals.keys.size]).toEqual([['[раз.bin]', '[два.txt]', 'подпись'], 3]);
    expect(await take(anna, 'раз.bin', 3_000_000)).toBe(true);
  });

  it('посреди загрузки, и снова «Отправить»: сперва довозится прежний, за ним остальное', async () => {
    const [anna, boris] = await two();
    core.tusd.latency = 1500;
    void press(boris, [fileOf('раз.bin', 3_000_000), fileOf('два.txt', 10)], 'подпись');
    await until(() => strip(boris).progress > 0.3);
    await comeBack(boris);
    core.tusd.latency = 5;
    expect(await through(outgoingOf(boris.meeting).send())).toBe(true);
    await pass(5000);
    expect(said(anna)).toEqual(['[раз.bin]', '[два.txt]', 'подпись']);
    expect(await take(anna, 'раз.bin', 3_000_000)).toBe(true);
  });

  it.each([
    [true, 0],
    [true, 100],
    [true, 1000],
    [false, 0],
    [false, 3000],
  ])(
    'сообщение было принято, а «Повторить» нажали сразу (чат открыт: %s, через %i мс) — файл в переписке один',
    async (chatOpen, wait) => {
      const [anna, boris] = await two();
      core.tusd.finishAfter = 2000;
      void press(boris, [fileOf('отчёт.pdf')]);
      await until(() => strip(boris).status === 'sending');
      await pass(1000);
      acceptSilently();
      await until(() => core.messages.length === 1);
      const was = boris.id;
      boris.meeting.encryption.get()!.rejoin();
      for (let spent = 0; spent < 10_000 && boris.id === was; spent += 10) await pass(10);
      boris.meeting.chatOpen.set(chatOpen);
      await pass(wait);
      await through(boris.meeting.uploader.resume());
      await pass(20_000);
      expect([strip(boris).status, core.messages.length]).toEqual(['done', 1]);
      for (const page of [anna, boris]) expect(said(page)).toEqual(['[отчёт.pdf]']);
    },
  );

  it('узнать, принято ли прежнее, не вышло — второй раз не шлют; узнали — шлют', async () => {
    const [anna, boris] = await two();
    core.refuse = (_, { type }) => (type === 'message.send' ? { status: 503, code: 'X' } : null);
    await through(press(boris, [fileOf('отчёт.pdf')]));
    core.refuse = null;
    const real = core.fetch;
    vi.stubGlobal('fetch', async (path: string, init?: RequestInit) => {
      if (/\/messages(\?|$)/.test(path)) throw new TypeError('Failed to fetch');
      return real(path, init);
    });
    await comeBack(boris);
    const before = sends().length;
    await through(boris.meeting.uploader.resume());
    expect([strip(boris), sends().length]).toEqual([
      {
        name: 'отчёт.pdf',
        progress: 1,
        status: 'unsent',
        error: 'Нет связи с сервером — попробуйте ещё раз',
      },
      before,
    ]);
    vi.stubGlobal('fetch', real);
    await through(boris.meeting.uploader.resume());
    await pass(5000);
    expect([strip(boris).status, said(anna)]).toEqual(['done', ['[отчёт.pdf]']]);
  });

  it('сообщение было в пути и принято — у новой строки «Загружено», и файл в переписке один', async () => {
    const [anna, boris] = await two();
    core.tusd.finishAfter = 2000;
    void press(boris, [fileOf('отчёт.pdf')]);
    await until(() => strip(boris).status === 'sending');
    await pass(1000);
    acceptSilently();
    await until(() => core.messages.length === 1);
    await comeBack(boris);
    await pass(20_000);
    expect(strip(boris).status).toBe('done');
    for (const page of [anna, boris]) expect(said(page)).toEqual(['[отчёт.pdf]']);
    expect(await take(boris, 'отчёт.pdf')).toBe(true);
  });

  it('сообщение не дошло — «загружен, но не отправлен», и новая строка шлёт его сама, без загрузки', async () => {
    const [anna, boris] = await two();
    core.refuse = (_, { type }) => (type === 'message.send' ? { status: 503, code: 'X' } : null);
    await through(press(boris, [fileOf('отчёт.pdf')]));
    await comeBack(boris);
    expect(strip(boris)).toMatchObject({ name: 'отчёт.pdf', status: 'unsent' });
    core.refuse = null;
    const patched = core.tusd.seen.length;
    await through(boris.meeting.uploader.resume());
    await pass(5000);
    expect([strip(boris).status, core.tusd.seen.length]).toEqual(['done', patched]);
    expect([said(anna), await take(anna, 'отчёт.pdf')]).toEqual([['[отчёт.pdf]'], true]);
  });

  it('страницу перезагрузили посреди загрузки: от файла не осталось ничего, и следующему он не мешает', async () => {
    const [anna, boris] = await two();
    void press(boris, [fileOf('раз.bin', 3_000_000)]);
    await until(() => strip(boris).progress > 0.3);
    link.now = SECRET;
    await boris.reload();
    await pass(15_000);
    expect([strip(boris).status, boris.meeting.attached.get()]).toEqual(['idle', []]);
    expect(await through(press(boris, [fileOf('два.txt', 10)]))).toBe(true);
    await pass(3000);
    expect([said(anna), core.messages.length]).toEqual([['[два.txt]'], 1]);
  });
});

describe('ни имени, ни ключа наружу', () => {
  const NAME = 'завещание';
  const INSIDE = 'содержимое-файла-4711';

  it('загрузка, отказ, повреждение, истёкший срок и обрыв — ни запросам, ни журналу, ни отчётам, ни хранилищам', async () => {
    const [log, beacons, toasts, kept]: [string[], Blob[], string[], string[]] = [[], [], [], []];
    // Каждая запись, а не то, что осталось в конце: следующая затёрла бы прежнюю.
    const keep = Storage.prototype.setItem;
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, name, value) {
      kept.push(`${name} ${value}`);
      keep.call(this, name, value);
    });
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

    const [anna, boris] = await two();
    const secret = (name: string) => new File([`${INSIDE} ${'.'.repeat(200_000)}`], name);
    await through(press(anna, [secret(`${NAME}.pdf`)]));
    await pass(3000);
    const row = boris.rows[0]!.id;
    await through(boris.meeting.save(row));
    expect(saved).toHaveLength(1);
    // Испорчен, удалён, связи нет.
    for (const serve of [(_: string, all: Uint8Array) => all.slice(1), () => null]) {
      core.serve = serve;
      await through(boris.meeting.save(row));
    }
    core.lose(boris.id);
    await through(boris.meeting.save(row));
    expect(boris.meeting.saves.get().get(row)).toMatchObject({ state: 'failed' });
    core.mend(boris.id);
    await pass(5000);
    // Сообщению отказано; место занято; служба загрузок не отвечает; файл на диске переменился.
    core.refuse = (_, { type }) => (type === 'message.send' ? { status: 429, code: 'CHAT_RATE' } : null);
    await through(press(anna, [secret(`${NAME}-2.pdf`)]));
    core.refuse = null;
    await through(anna.meeting.uploader.cancel());
    core.tusd.trouble = ({ method }) => (method === 'PATCH' ? 'lost' : null);
    await through(press(anna, [secret(`${NAME}-3.pdf`)]));
    expect(strip(anna).status).toBe('error');
    core.tusd.trouble = null;
    const changed = secret(`${NAME}-4.pdf`);
    changed.slice = () => new Blob([]);
    await through(press(anna, [changed]));
    expect(strip(anna).error).toContain('изменился');

    // Ключ живёт в строке переписки у связки; экрану — и никакому другому хранилищу встречи — он не отдан.
    const holds = (value: unknown, depth = 0): boolean =>
      value instanceof Uint8Array ||
      (!!value &&
        typeof value === 'object' &&
        depth < 6 &&
        !(value instanceof File) &&
        Object.values(value instanceof Map ? [...value.values()] : value).some((one) =>
          holds(one, depth + 1),
        ));
    for (const { meeting } of [anna, boris])
      for (const [name, store] of Object.entries(meeting))
        if (store instanceof Store) expect([name, holds(store.get())]).toEqual([name, false]);

    for (const page of [boris, anna]) page.leave();
    await pass(5000);
    void flushFailures(false);
    void flushInsight();
    await pass(1000);
    const sent = await through(Promise.all(beacons.map((body) => body.text())));
    const uploads = core.tusd.seen.map(
      ({ method, path, headers, body }) =>
        `${method} ${path} ${JSON.stringify(headers)} ${Buffer.from(body ?? []).toString('latin1')}`,
    );
    const all = [...core.out, ...sent, ...log, ...toasts, ...recentErrors()].join('\n');
    for (const part of [
      '/attachments',
      'client-errors',
      'session_start',
      'E2EE_FILE damaged',
      'Новое сообщение',
    ])
      expect(all).toContain(part);
    expect([uploads.length > 5, seals.keys.size > 2, kept.length > 0]).toEqual([true, true, true]);
    const latin = (text: string) => Buffer.from(text).toString('latin1');
    const keys = [...seals.keys].flatMap((key) => {
      const bytes = Buffer.from(key, 'hex');
      return [
        key,
        bytes.toString('base64').replace(/=+$/, ''),
        bytes.toString('base64url'),
        bytes.toString('latin1'),
      ];
    });
    const quiet = [
      ...core.out,
      ...uploads,
      ...sent,
      ...log,
      ...toasts,
      ...recentErrors(),
      diagnosticsText(),
      ...kept,
    ];
    const words = [NAME, latin(NAME), Buffer.from(NAME).toString('base64'), INSIDE, latin(INSIDE), ...keys];
    for (const line of quiet) for (const word of words) expect(line.includes(word)).toBe(false);
  });
});
