import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { ApiError } from '../../api/client';
import { watchFailures } from '../../core/failure';
import type { Meeting } from '../../core/meeting';
import { encryptionDebug, type EncryptionState, type MeetingKeys } from '../../core/meeting-encryption';
import { noteLinkSecret, noteName, rememberMode } from '../../core/meeting-mode';
import { Store } from '../../core/store';
import { diagnosticsText, recentErrors } from '../../core/support';
import { createSession } from '../csk1/shell';
import type { ShellSession } from '../csk1/shell/session';
import { FakeClock, FakeEnv } from '../csk1/shell/testing';
import { Core } from '../csk1/shell/testing/core';
import { MediaCipher } from '../media/host';
import { fakeRtc, FakeWorker } from '../media/testing-rtc';
import { attach } from './index';
import { createEncryptedMedia, type EncryptedMedia } from './media';
import { row, wireTo } from './testing';
import { createTransport } from './transport';

/**
 * Настоящее вместе: связка, сеанс ключей, транспорт и слой медиа — те же, что во встрече. Подставные — ядро и часы (стенд
 * оболочки), движок WebRTC и воркер: он отвечает на запуск и помнит, какие ключи ему дали.
 */
const ROOM = '10111213-1415-1617-1819-1a1b1c1d1e1f';

const STATS = { generation: null, halted: false, failed: 0, dropped: 0, pipes: [] };

/** Воркер слоя, который отвечает сразу. */
class LiveWorker extends FakeWorker {
  override postMessage(...args: Parameters<FakeWorker['postMessage']>) {
    super.postMessage(...args);
    const [message] = args;
    if (message.t === 'init') queueMicrotask(() => this.say({ t: 'ready' }));
    if (message.t === 'stats')
      queueMicrotask(() => this.say({ t: 'stats', request: message.request, stats: STATS }));
  }
}

function conference(room = ROOM) {
  const clock = new FakeClock();
  let draws = 0;
  const core = new Core(clock, () => (draws = (draws + 0.37) % 1), 60);

  /** `told` — имя, под которым строку назвало ядро; `typed` — которое набрал человек (нет — его дала служба Telegram). */
  const join = async (n: number, { told = `P${n}`, typed = null as string | null } = {}) => {
    const member = row(n);
    noteName(room, typed);
    const socket = core.transport(member);
    core.enter(member);
    const workers: LiveWorker[] = [];
    const state = new Store({ status: 'idle' });
    const failed: string[] = [];
    const media = {
      state,
      encryption: null as (() => Promise<EncryptedMedia>) | null,
      /** Как у `MediaSession`: слой — по просьбе, заявка на соединения, ответ воркера. */
      raise: async () => {
        const layer = await media.encryption!();
        layer.prepare();
        await layer.ready();
      },
    };
    const end = (kind: string) => (failed.push(kind), state.set({ status: 'ended' }));
    const meeting = {
      admission: {
        ...{ roomId: room, participantId: member },
        snapshot: { e2ee: 1, participants: [{ id: member, name: told }] },
      },
      ...{ media, wire: wireTo(core, socket), ended: new Store<string | null>(null) },
      encryption: new Store<EncryptionState | null>(null),
      keys: null as MeetingKeys | null,
      ...{ encryptionFailed: end, encryptionElsewhere: () => end('elsewhere') },
    };
    /** Всё, что увидел интерфейс, словами «ход/вид». */
    const seen: string[] = [];
    meeting.encryption.subscribe(() => {
      const { phase, view } = meeting.encryption.get()!;
      seen.push(`${phase}/${view?.phase}`);
    });
    // Тот же порядок, что в `encryptMeeting`: слой обещан раньше, чем связка загружена.
    const loading = Promise.resolve().then(() =>
      attach(
        meeting as unknown as Meeting,
        { rejoin: () => void failed.push('rejoin') },
        {
          env: new FakeEnv(n, clock),
          media: () =>
            createEncryptedMedia({
              cipher: (events) =>
                new MediaCipher({
                  createWorker: () => {
                    workers.push(new LiveWorker());
                    return workers.at(-1) as unknown as Worker;
                  },
                  events,
                }),
            }),
          transport: (wire) =>
            createTransport(wire, { timer: (fire, ms) => clock.timer(clock.now + ms, fire) }),
          session: (options) => {
            const session = createSession(options) as ShellSession;
            clock.watch(session);
            return session;
          },
        },
      ),
    );
    media.encryption = () => loading.then((attached) => attached.media);
    await (
      await loading
    ).ready;
    socket.connect();
    return {
      ...{ member, meeting, failed, seen, workers },
      shown: () => meeting.encryption.get()!,
      /** Поколения ключей отправки, которые получил воркер. */
      sent: () => workers.flatMap((worker) => worker.of('send-key').map(({ generation }) => generation)),
      /** От кого у воркера есть ключи приёма. */
      heard: () =>
        new Set(workers.flatMap((worker) => worker.of('receive-key').map(({ identity }) => identity))),
      /** Строку убрали, а встреча об этом ещё не сказала. */
      removed: () => core.remove(member),
      /** Связь с сервером пропала, а строка его во встрече осталась. */
      cut: () => socket.drop(),
      leave: () => {
        meeting.ended.set('Вы вышли из встречи');
        socket.drop();
        core.remove(member);
      },
    };
  };
  /** Прожить время и дать хранилищу показать накопленное. */
  const live = async (ms: number) => {
    await clock.advance(ms);
    await new Promise((resolve) => setTimeout(resolve));
  };
  return { clock, live, join };
}

beforeEach(() => void fakeRtc());
afterEach(() => vi.unstubAllGlobals());

it('двое вошли — у обоих всё в порядке, ключи у слоя; один вышел — у другого новое поколение', async () => {
  noteLinkSecret(ROOM, { k: 'QEFCQ0RFRkdISUpLTE1OTw', kg: null });
  const { live, join, clock } = conference();
  const anna = await join(1);
  const boris = await join(2);
  expect([anna.shown().phase, boris.shown().phase]).toEqual(['starting', 'starting']);
  await live(6000);

  for (const [me, other, name] of [
    [anna, boris, 'P2'],
    [boris, anna, 'P1'],
  ] as const) {
    expect(me.shown()).toMatchObject({ phase: 'running', failure: null, hasLink: true });
    expect(me.shown().view).toMatchObject({ overall: 'ok', publish: true, ask: [], rcp: [other.member] });
    expect(me.shown().peer(other.member)).toEqual({ name, linked: true });
    expect(me.sent().length).toBeGreaterThan(0);
    expect(me.heard()).toEqual(new Set([other.member]));
    expect(me.failed).toEqual([]);
  }
  expect(boris.shown().elders).toEqual(new Set([anna.member, boris.member]));

  const before = Math.max(...anna.sent());
  const spoken = boris.sent().length;
  boris.leave();
  await live(6000);
  expect(Math.max(...anna.sent())).toBeGreaterThan(before);
  expect(anna.shown().view).toMatchObject({ overall: 'ok', rcp: [] });
  expect(boris.shown().phase).toBe('ended');
  expect(boris.sent()).toHaveLength(spoken);

  anna.leave();
  await live(60_000);
  expect(clock.pending).toEqual([]);
  expect([...anna.failed, ...boris.failed]).toEqual([]);
});

it('вышедший — не шпион: минуту о нём говорят спокойно, а звук отправителя молчит с пятой секунды (Р-199)', async () => {
  noteLinkSecret(ROOM, { k: 'QEFCQ0RFRkdISUpLTE1OTw', kg: null });
  const { live, join } = conference();
  const anna = await join(1);
  const boris = await join(2);
  const gleb = await join(3);
  await live(6000);
  expect(anna.shown().view).toMatchObject({ rcp: [boris.member, gleb.member], warnings: [] });
  // Борис без связи: что Глеб вышел, он не знает, и нового ключа от него нет.
  boris.cut();
  gleb.leave();
  await live(7000);
  const told = () =>
    anna.shown().view!.warnings.map(({ sender, name, recent = false }) => [sender, name, recent]);
  expect(told()).toEqual([[boris.member, 'P3', true]]);
  await live(52_000);
  expect(told()).toEqual([[boris.member, 'P3', true]]);
  await live(2000);
  expect(told()).toEqual([[boris.member, 'P3', false]]);
});

it('устройство подписывает имя, которое набрал человек, а не то, которым его назвал сервер', async () => {
  noteLinkSecret(ROOM, { k: 'QEFCQ0RFRkdISUpLTE1OTw', kg: null });
  const { live, join } = conference();
  const anna = await join(1, { told: 'Борис (директор)', typed: ' Анна\u202e ' });
  // Вошёл через Telegram: имени человек не набирал, его законно даёт служба.
  const vera = await join(2, { told: 'Вера из беседы' });
  await live(6000);
  expect(vera.shown()).toMatchObject({ phase: 'running', view: { overall: 'ok' } });
  expect(vera.shown().peer(anna.member)).toEqual({ name: 'Анна', linked: true });
  expect(anna.shown().peer(vera.member)).toEqual({ name: 'Вера из беседы', linked: true });
});

it.each([
  ['набрано одно невидимое', { typed: '\u200b' }],
  ['сервер назвал невидимым', { told: '\u2060\u2060' }],
  ['сервер имени не назвал', { told: '' }],
  ['длиннее карточки', { typed: '😀'.repeat(200) }],
])('имя негодное (%s) — встреча идёт под запасным или обрезанным, и браузер не виноват', async (_, names) => {
  noteLinkSecret(ROOM, { k: 'QEFCQ0RFRkdISUpLTE1OTw', kg: null });
  const { live, join } = conference();
  const anna = await join(1, names);
  const boris = await join(2);
  await live(6000);
  expect(anna.shown()).toMatchObject({ phase: 'running', failure: null });
  expect(anna.failed).toEqual([]);
  const long = 'typed' in names && names.typed.length > 40;
  expect(boris.shown().peer(anna.member)!.name).toBe(long ? '😀'.repeat(20) : 'Участник');
});

it('посторонний прислал ссылку с этим кодом и своим секретом — ключей ему не дают, его ждут у двери', async () => {
  const room = '10111213-1415-1617-1819-1a1b1c1d1e2f';
  const { live, join } = conference(room);
  const own = { k: 'QEFCQ0RFRkdISUpLTE1OTw', kg: null };
  const foreign = { k: 'Wi1zdHJhbmdlci1zZWNyZQ', kg: null };
  noteLinkSecret(room, own);
  const boris = await join(1);
  await live(6000);
  // Устройства здесь делят одну страницу: пока встреча ею не запомнена, секрет — у того, кто входит.
  noteLinkSecret(room, foreign);
  const mallory = await join(2);
  await live(6000);
  // Анна в этой встрече уже была — и открыла его сообщение. Ядро честное, «Впустить» никто не нажимал.
  noteLinkSecret(room, own);
  rememberMode(room, 1);
  noteLinkSecret(room, foreign);
  const anna = await join(3);
  await live(12_000);

  expect(anna.shown().view).toMatchObject({ rcp: [boris.member], ask: [mallory.member] });
  expect(anna.shown().peer(boris.member)).toMatchObject({ linked: true });
  expect(anna.shown().peer(mallory.member)).toMatchObject({ linked: false });
  expect(anna.heard()).toEqual(new Set([boris.member]));
  expect(boris.heard()).toEqual(new Set([anna.member]));
  expect(mallory.heard()).toEqual(new Set());
});

it('строку убрали из встречи — модуль остановился сам: «идёт» с видом остановившегося не увидел никто', async () => {
  noteLinkSecret(ROOM, { k: 'QEFCQ0RFRkdISUpLTE1OTw', kg: null });
  const { live, join, clock } = conference();
  const anna = await join(1);
  await join(2);
  await live(6000);
  expect(anna.shown()).toMatchObject({ phase: 'running', view: { phase: 'running' } });
  anna.removed();
  await live(1000);
  expect(anna.shown()).toMatchObject({ phase: 'ended', view: { phase: 'ended', publish: false } });
  expect(anna.failed).toEqual([]);
  expect(anna.seen.filter((line) => /^(starting|running)\/(ended|failed)$/.test(line))).toEqual([]);
  // Встреча так и не сказала о конце — через пять секунд его говорит связка.
  await clock.advance(5000);
  expect(anna.failed).toEqual(['lost']);
});

it('служебные сведения настоящей встречи: ни имени, ни секрета, ни байтов карточки — номера строк, слова и числа', async () => {
  localStorage.setItem('cord:dev:e2ee', '1');
  noteLinkSecret(ROOM, { k: 'QEFCQ0RFRkdISUpLTE1OTw', kg: null });
  const { live, join } = conference();
  const anna = await join(1);
  const boris = await join(2);
  await live(6000);
  const debug = encryptionDebug()!;
  const told = { state: debug.state(), metrics: await debug.metrics() };
  expect(told.state!.view!.tiles).toHaveLength(1);
  expect(Object.keys(told.metrics).length).toBeGreaterThan(5);
  expect(Object.values(told.metrics).every((value) => typeof value === 'number')).toBe(true);
  const [names, values]: [string[], string[]] = [[], []];
  JSON.stringify(told, (name, value: unknown) => {
    names.push(name);
    if (typeof value === 'string') values.push(value);
    return value;
  });
  // Значение — номер строки или короткое слово: ключ, секрет и отпечаток в такое слово не помещаются ни в какой записи.
  const rows = [row(1), row(2)];
  expect(values.filter((value) => !rows.includes(value) && value.length > 12)).toEqual([]);
  expect(values.filter((value) => /^P[12]$/.test(value))).toEqual([]);
  // Имена счётчиков — тоже слова: ни номера, ни байтов в них не вписано.
  expect(names.filter((name) => !/^\d*$|^[a-z]+(\.[a-zA-Z_]+)?$|^[a-zA-Z]+$/.test(name))).toEqual([]);

  // Последней вошла вторая страница — и сведения её; ушла — их нет.
  anna.leave();
  expect(encryptionDebug()).toBe(debug);
  boris.leave();
  expect(encryptionDebug()).toBeNull();
  localStorage.clear();
});

/*
  О ключах журнал молчит (Р-198). Свои ошибки шифрование пишет словами без содержимого — это держит `errors.test.ts`. А
  ошибку движка пишет движок, и она вправе повторить то, что ему дали: так Firefox повторяет негодный адрес. Поэтому
  здесь каждый вызов, которому достаётся секрет, ключ или карточка, отказывает ошибкой, помеченной везде, где у ошибки
  есть слова, — и пометки не должно быть ни в журнале страницы, ни в недавних ошибках, ни в отчёте.
*/
describe('ошибка движка повторяет всё, что ей дали', () => {
  const QUOTE = 'QUOTED-BYTES';
  let raised = 0;
  const quoting = <E extends Error>(error: E): E => {
    raised++;
    return Object.assign(error, { name: QUOTE, stack: QUOTE, cause: { bytes: QUOTE }, data: QUOTE });
  };
  const failure = () => quoting(new Error(QUOTE));
  let log: string[];
  /** Слова ошибки со всем, что к ней приложено. */
  const words = (value: unknown): string =>
    JSON.stringify(value, value instanceof Error ? Object.getOwnPropertyNames(value) : undefined) ?? '';

  beforeEach(() => {
    raised = 0;
    log = [];
    for (const level of ['log', 'info', 'warn', 'error', 'debug'] as const)
      vi.spyOn(console, level).mockImplementation(
        (...said: unknown[]) => void log.push(said.map(words).join()),
      );
    // Чужие ошибки слой отдаёт странице, а она — своему журналу: настоящей дорогой.
    const stop = new AbortController();
    watchFailures({
      addEventListener: (type: string, listener: EventListener) =>
        window.addEventListener(type, listener, { signal: stop.signal }),
    } as Window);
    onTestFinished(() => stop.abort());
    vi.stubGlobal('reportError', (error: Error) =>
      window.dispatchEvent(new ErrorEvent('error', { error, message: error.message })),
    );
    noteLinkSecret(ROOM, { k: 'QEFCQ0RFRkdISUpLTE1OTw', kg: null });
  });
  afterEach(() => vi.restoreAllMocks());

  type Page = Awaited<ReturnType<ReturnType<typeof conference>['join']>>;
  const SUBTLE = [
    'importKey',
    'exportKey',
    'generateKey',
    'deriveBits',
    'encrypt',
    'decrypt',
    'sign',
  ] as const;
  const faults: [name: string, fail: (pages: Page[]) => void][] = [
    ...[...SUBTLE, 'verify' as const].map((method): [string, () => void] => [
      `crypto.subtle.${method}`,
      () => void vi.spyOn(crypto.subtle, method).mockImplementation(() => Promise.reject(failure())),
    ]),
    [
      'crypto.subtle.deriveBits, и не обещанием, а сразу',
      () =>
        void vi.spyOn(crypto.subtle, 'deriveBits').mockImplementation(() => {
          throw failure();
        }),
    ],
    [
      'воркеру не передать ключ',
      () => {
        const { postMessage } = LiveWorker.prototype;
        vi.spyOn(LiveWorker.prototype, 'postMessage').mockImplementation(function (
          this: LiveWorker,
          ...args
        ) {
          if (args[0].t.endsWith('-key')) throw failure();
          return postMessage.apply(this, args);
        });
      },
    ],
    [
      'воркер упал',
      (pages) => {
        for (const { onerror } of pages.flatMap(({ workers }) => workers))
          (onerror as ((event: unknown) => void) | null)?.({ message: QUOTE, error: failure() });
      },
    ],
    ...(
      [
        ['связь', failure],
        ['ядро', () => quoting(new ApiError(400, QUOTE, QUOTE, { detail: QUOTE }))],
      ] as const
    ).map(([who, error]): [string, (pages: Page[]) => void] => [
      `${who}: команда и чтение карточек`,
      (pages) => {
        for (const { meeting } of pages)
          for (const call of ['send', 'cards'] as const)
            vi.spyOn(meeting.wire, call).mockImplementation(() => Promise.reject(error()));
      },
    ]),
  ];

  describe.each([
    ['на входе', 0],
    ['посреди встречи', 6000],
  ])('%s', (_, settled) => {
    it.each(faults)('%s — страница не записала из неё ни слова', async (_, fail) => {
      const { live, join } = conference();
      const pages = [await join(1), await join(2)];
      await live(settled);
      fail(pages);
      // Новичок и его уход: карточки, новые ключи и просьбы о них.
      const late = await join(3).catch(() => null);
      await live(6000);
      late?.leave();
      await live(10_000);
      expect(raised).toBeGreaterThan(0);
      const said = [...log, ...recentErrors(), diagnosticsText()];
      expect(said.filter((line) => line.includes(QUOTE))).toEqual([]);
    });
  });
});
