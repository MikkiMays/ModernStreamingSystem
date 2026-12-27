import { act, cleanup, render, screen } from '@testing-library/react';
import ts from 'typescript';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Admission, Command } from './api/types';
import { ApiError } from './api/client';
import type { Meeting } from './core/meeting';
import type { EncryptionHost } from './core/meeting-encryption';
import { noteName, rememberedMode, rememberMode } from './core/meeting-mode';
import { getRecent, rememberMeeting } from './core/recent';
import { accountApi, markAccountEntry } from './core/telegram-account';

/*
  Шифрованная встреча в основном приложении (Р-194): кто объявляет умение страницы, сверка режима на каждой дороге к
  встрече, порядок «создана — связана — показана» и возврат новой строкой. Сама связка — `e2ee/meeting/`, здесь — одно
  приложение.
*/
/** Своя у каждого теста: режим и секрет страница помнит до перезагрузки. */
let ROOM = '';
let rooms = 0;
const K = 'QEFCQ0RFRkdISUpLTE1OTw';

interface Choices {
  micOn: boolean;
  cameraOn: boolean;
  microphone?: string;
}
interface FakeMeeting {
  admission: Admission;
  choices: Choices;
  media: { state: { set(state: object): void }; deafness(): { micAfter: boolean } | null };
  ended: { get(): string | null };
  dispose: () => void;
}
const stubs = vi.hoisted(() => ({
  allowEncryption: vi.fn(),
  encryptMeeting: vi.fn(),
  expectEncryption: vi.fn(),
  snapshot: vi.fn(),
  rejoin: vi.fn(),
  command: vi.fn(),
  /** Что и в каком порядке произошло. */
  log: [] as string[],
  meetings: [] as unknown[],
  prejoin: null as null | { destination: unknown; onJoin: (admission: unknown, choices: unknown) => unknown },
  view: null as null | { onReturn?: () => void; onHome: () => void },
  home: null as null | { onJoin: (destination: unknown) => void },
}));
vi.mock('./api/client', async (original) => ({
  ...(await original<typeof import('./api/client')>()),
  publicApi: { capabilities: vi.fn(async () => ({})) },
  RoomApi: class {
    constructor(readonly admission: { credential: string }) {}
    snapshot = () => stubs.snapshot(this.admission.credential);
    rejoin = (...args: unknown[]) => stubs.rejoin(this.admission.credential, ...args);
    command = async (command: { type: string }) => {
      stubs.log.push(`${command.type} ${this.admission.credential}`);
      return stubs.command(command) as unknown;
    };
  },
}));
vi.mock('./core/meeting-encryption', async (original) => ({
  ...(await original<typeof import('./core/meeting-encryption')>()),
  allowEncryption: stubs.allowEncryption,
  encryptMeeting: stubs.encryptMeeting,
  expectEncryption: stubs.expectEncryption,
}));
vi.mock('./core/session', async (original) => {
  const { Store } = await import('./core/store');
  return {
    ...(await original<typeof import('./core/session')>()),
    session: new Store({ token: 't', expiresAt: 4102444800, name: '', passwordRequired: false }),
    greetHostConnection: () => {},
  };
});
vi.mock('./ui/Home', async (original) => ({
  ...(await original<typeof import('./ui/Home')>()),
  Home: (props: NonNullable<typeof stubs.home>) => {
    stubs.home = props;
    return <div>главная</div>;
  },
}));
vi.mock('./ui/Prejoin', () => ({
  Prejoin: (props: NonNullable<typeof stubs.prejoin>) => {
    stubs.prejoin = props;
    return <div>экран входа</div>;
  },
}));
vi.mock('./core/meeting', async () => {
  const { Store } = await import('./core/store');
  return {
    Meeting: class {
      ended = new Store<string | null>(null);
      snapshot;
      invite;
      media = {
        state: new Store({ status: 'connecting', microphone: false, camera: false }),
        deafness: () => null as { micAfter: boolean } | null,
        preferences: new Store({ devices: { microphone: 'mic-2', camera: 'cam-2' } }),
      };
      constructor(
        readonly admission: Admission,
        readonly choices: Choices,
        readonly context: unknown = null,
      ) {
        this.snapshot = new Store(admission.snapshot);
        this.invite = new Store(admission.inviteUrl);
        stubs.log.push(`new ${admission.credential}`);
        stubs.meetings.push(this);
      }
      dispose = () => void stubs.log.push(`dispose ${this.admission.credential}`);
      leave = async () => {
        this.ended.set('Вы вышли из встречи');
        stubs.log.push(`left ${this.admission.credential}`);
      };
    },
  };
});
vi.mock('./ui/MeetingView', () => ({
  MeetingView: (props: NonNullable<typeof stubs.view> & { meeting: FakeMeeting }) => {
    stubs.view = props;
    return <div>встреча идёт: {props.meeting.admission.credential}</div>;
  },
}));
vi.mock('./guest/GuestPage', () => ({ GuestPage: () => <div>страница гостя</div> }));
vi.mock('./ui/e2ee-check/E2eeCheck', () => ({ E2eeCheck: () => <div>самопроверка</div> }));
vi.mock('./ui/useMeetingBeacon', () => ({ useMeetingBeacon: () => {} }));
vi.mock('./ui/support/HelpHost', () => ({ HelpHost: () => null }));

const { default: App } = await import('./App');

/** Пропуск: чья строка и назвал ли сервер встречу шифрованной. */
const pass = (row: string, { e2ee, closedAt = null }: { e2ee?: number; closedAt?: number | null } = {}) =>
  ({
    ...{ roomId: ROOM, participantId: row, credential: row, recoverySeconds: 20 },
    inviteUrl: `https://cord.test/join/${ROOM}#invite=${'a'.repeat(43)}`,
    snapshot: {
      ...{ id: ROOM, title: 'Планёрка', code: '123456789', closedAt, messages: [], sequence: 1 },
      ...(e2ee === undefined ? {} : { e2ee }),
      participants: [{ id: row, name: 'Анна', status: 'CONNECTED', owner: false }],
    },
  }) as unknown as Admission;
/** Ответ сервера о другой встрече: открытой и с номером, которого это устройство не видело. */
const OTHER = '77777777-7777-4777-8777-777777777777';
const elsewhere = (row: string): Admission => {
  const open = pass(row);
  return { ...open, roomId: OTHER, snapshot: { ...open.snapshot, id: OTHER } };
};
const meeting = (index = -1) => stubs.meetings.at(index) as FakeMeeting;
const host = (index = -1) => stubs.encryptMeeting.mock.calls.at(index)![1] as EncryptionHost;
const alert = async () => (await screen.findByRole('alert')).querySelector('span')!.textContent;
const settle = () => act(async () => void (await new Promise((resolve) => setTimeout(resolve))));
const choices = { micOn: true, cameraOn: false, microphone: 'mic-1' };

/** Набранный код — свой у каждого теста: в какую встречу он вёл, страница помнит до перезагрузки. */
const CODE = () => ({ kind: 'code', code: String(987000000 + rooms) });
/** Открыть экран входа и войти с него этим пропуском. Встреча, которая ещё поднимается, — тоже вход. */
async function enter(
  admission: Admission,
  { given = choices, to = CODE() }: { given?: object; to?: object } = {},
) {
  render(<App />);
  await screen.findByText('главная');
  act(() => stubs.home!.onJoin(to));
  await screen.findByText('экран входа');
  act(() => void stubs.prejoin!.onJoin(admission, given));
  await settle();
}
const ACCOUNT = { kind: 'account', target: { place: 'p' }, title: 'Семья' };
const FAVORITE = () => ({ kind: 'favorite', favorite: { roomId: ROOM, title: 'Планёрка' } });
/** Перезагрузить страницу встречи: устройство помнит `was`, сервер отвечает снимком `now`. */
async function reload(was: Admission, now: Admission = was) {
  rememberMeeting(was);
  stubs.snapshot.mockResolvedValue(now.snapshot);
  history.replaceState(null, '', `/room/${ROOM}`);
  render(<App />);
  await settle();
}

beforeEach(() => {
  ROOM = `10111213-1415-1617-1819-${String(rooms++).padStart(12, '0')}`;
  localStorage.clear();
  sessionStorage.clear();
  history.replaceState(null, '', '/');
  vi.clearAllMocks();
  stubs.encryptMeeting.mockReset().mockImplementation(async (one: Meeting) => {
    stubs.log.push(`encrypt ${one.admission.credential}`);
  });
  stubs.command.mockReset().mockResolvedValue({});
  stubs.rejoin.mockReset();
  stubs.log.length = 0;
  stubs.meetings.length = 0;
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('умение страницы', () => {
  it('основное приложение разрешает его проверять — один раз', async () => {
    const { rerender } = render(<App />);
    await screen.findByText('главная');
    rerender(<App />);
    expect(stubs.allowEncryption).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['/g', 'страница гостя'],
    ['/e2ee-check', 'самопроверка'],
  ])('%s — нет', async (path, text) => {
    history.replaceState(null, '', path);
    render(<App />);
    await screen.findByText(text);
    expect(stubs.allowEncryption).not.toHaveBeenCalled();
  });
});

describe('сверка пропуска: дорога ждала эту встречу и шифрованной, а сервер ответил иначе', () => {
  const REMEMBERED =
    'Не входите в эту встречу. Раньше эта встреча была зашифрованной, а теперь сервер сообщил, что она не шифруется. ' +
    'Так быть не должно. Сообщите тому, кто вас пригласил';
  const LINK =
    'Не входите в эту встречу. Ссылка ведёт в зашифрованную встречу, а сервер сообщил, что она не шифруется. ' +
    'Так быть не должно. Сообщите тому, кто вас пригласил, и попросите новую ссылку';
  const WRONG =
    'Не входите в эту встречу. Сервер открыл не ту встречу, в которую вы входили. ' +
    'Так быть не должно. Сообщите тому, кто вас пригласил';
  const known = () => rememberMode(ROOM, 1);
  const was = () => pass('was', { e2ee: 1 });

  /** Дороги к встрече в основном приложении: кто зовёт `enter` — и как туда попасть, чтобы сервер ответил `answer`. */
  const ROADS: Record<string, (answer: Admission) => Promise<unknown>> = {
    /** Экран входа: код, ссылка, избранное, недавние, аккаунт, новая встреча. */
    onJoin: async (answer) => (known(), enter(answer, { to: FAVORITE() })),
    /** Перезагрузка, «Вернуться», «перейти туда», «Вперёд». */
    recent: async (answer) => {
      known();
      stubs.rejoin.mockResolvedValue(answer);
      await reload(was());
    },
    /** «Вернуться во встречу», открытую из аккаунта. */
    comeback: async (answer) => {
      vi.spyOn(accountApi, 'enter').mockResolvedValue(answer);
      await enter(was(), { to: ACCOUNT });
      await act(async () => stubs.view!.onReturn!());
    },
    /** Возврат новой строкой: его просит связка. */
    renew: async (answer) => {
      await enter(was());
      stubs.rejoin.mockResolvedValue(answer);
      await act(async () => host().rejoin(meeting() as unknown as Meeting));
    },
  };

  it('перечень дорог полон: встречу создаёт один `enter`, и зовут его только они', () => {
    const sources = import.meta.glob<string>(['./**/*.{ts,tsx}', '!./**/*.test.{ts,tsx}'], {
      ...{ query: '?raw', import: 'default', eager: true },
    });
    /** Имя того, внутри чего стоит узел: переменной с функцией, функции или свойства JSX. */
    const owner = (node: ts.Node): string => {
      for (let at = node.parent; at; at = at.parent) {
        if (ts.isVariableDeclaration(at) && at.initializer && ts.isArrowFunction(at.initializer))
          return at.name.getText();
        if (ts.isFunctionDeclaration(at) || ts.isMethodDeclaration(at)) return at.name!.getText();
        if (ts.isJsxAttribute(at)) return at.name.getText();
      }
      return '';
    };
    const places = (wanted: (node: ts.Node) => boolean, files: [string, string][]) =>
      files.flatMap(([file, text]) => {
        const found: string[] = [];
        const visit = (node: ts.Node) => {
          if (wanted(node)) found.push(`${file} ${owner(node)}`);
          ts.forEachChild(node, visit);
        };
        visit(ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX));
        return found;
      });
    const called = (node: ts.Node, name: string) =>
      (ts.isCallExpression(node) || ts.isNewExpression(node)) && node.expression.getText() === name;
    const all = Object.entries(sources);
    // Разбирать есть смысл только те, где имя вообще названо: разбор всех шести сотен — секунды.
    const naming = (name: RegExp) => all.filter(([, text]) => name.test(text));
    const created = places(
      (node) => ts.isNewExpression(node) && called(node, 'Meeting'),
      naming(/\bMeeting\b/),
    );
    expect(created.sort()).toEqual([
      './App.tsx enter',
      './guest/GuestPage.tsx Guest',
      './telegram/TelegramApp.tsx MiniApp',
    ]);
    const app = all.filter(([file]) => file === './App.tsx');
    // И у каждой из трёх перед ней — сверка с тем, что просили: без ожидания её не позвать (`Expectation` обязателен).
    const checked = places(
      (node) => called(node, 'modeRefusal') || called(node, 'wrongMeeting'),
      naming(/\b(modeRefusal|wrongMeeting)\b/),
    );
    expect(checked.sort()).toEqual([
      './App.tsx enter',
      './core/wrong-meeting.ts wrongMeeting',
      './guest/GuestPage.tsx Guest',
      './telegram/TelegramApp.tsx MiniApp',
      './ui/Prejoin.tsx createEncrypted',
    ]);
    const callers = new Set(places((node) => called(node, 'enter'), app));
    expect([...callers].sort()).toEqual(
      Object.keys(ROADS)
        .map((road) => `./App.tsx ${road}`)
        .sort(),
    );
  }, 60_000);

  /** Внутрь не вошли: выход этим пропуском, слова, главная, «Недавние» не тронуты. */
  const refused = async (words: string) => {
    expect(await alert()).toBe(words);
    expect(screen.getByText('главная')).toBeInTheDocument();
    expect(location.pathname).toBe('/');
    expect(stubs.log).not.toContain('new open');
    expect(stubs.log.filter((line) => line.startsWith('leave'))).toEqual(['leave open']);
    expect(getRecent(OTHER)).toBeUndefined();
    expect(getRecent(ROOM)?.credential).not.toBe('open');
  };

  it.each(Object.keys(ROADS))('%s: сервер назвал её открытой — внутрь не идём', async (road) => {
    await ROADS[road]!(pass('open'));
    await refused(REMEMBERED);
  });

  it.each(Object.keys(ROADS))('%s: сервер открыл другую встречу — внутрь не идём', async (road) => {
    await ROADS[road]!(elsewhere('open'));
    await refused(WRONG);
  });

  it('другая встреча и шифрованной не годится: просили не её', async () => {
    const other = elsewhere('open');
    await ROADS.renew!({ ...other, snapshot: { ...other.snapshot, e2ee: 1 } } as Admission);
    await refused(WRONG);
  });

  it('возврат в разговоре: микрофон и камера были включены — в чужую встречу они не попадают', async () => {
    await enter(was());
    act(() => meeting().media.state.set({ status: 'connected', microphone: true, camera: true }));
    stubs.rejoin.mockResolvedValue(elsewhere('open'));
    await act(async () => host().rejoin(meeting() as unknown as Meeting));
    await refused(WRONG);
    expect(stubs.meetings).toHaveLength(1);
  });

  it('возврат через службу, встречу открыли из аккаунта, — та же сверка', async () => {
    await enter(was(), { to: ACCOUNT });
    vi.spyOn(accountApi, 'enter').mockResolvedValue(elsewhere('open'));
    await act(async () => host().rejoin(meeting() as unknown as Meeting));
    await refused(WRONG);
  });

  it('возврат помнит о шифровании сам: память устройства могла и не взять', async () => {
    await enter(was());
    vi.setSystemTime(Date.now() + 91 * 24 * 60 * 60 * 1000);
    try {
      expect(rememberedMode(ROOM)).toBeNull();
      stubs.rejoin.mockResolvedValue(pass('open'));
      await act(async () => host().rejoin(meeting() as unknown as Meeting));
      await refused(REMEMBERED);
    } finally {
      vi.useRealTimers();
    }
  });

  it('перезагрузка: снимок встречи, бывшей шифрованной, пришёл открытым — и без памяти устройства', async () => {
    await reload(was(), pass('was'));
    expect(await alert()).toBe(REMEMBERED);
    expect(stubs.meetings).toHaveLength(0);
  });

  /** Цели экрана входа, которые называют встречу сами: ответ о другой — не туда, пусть обе и открытые. */
  it.each<[string, () => object]>([
    ['избранное', FAVORITE],
    ['приглашение', () => ({ kind: 'invite', roomId: ROOM, invite: 'a'.repeat(43) })],
    ['недавняя', () => ({ kind: 'recent', admission: pass('was') })],
    ['встреча полки аккаунта', () => ({ kind: 'account', target: { room: ROOM }, title: 'Планёрка' })],
  ])('%s: сервер открыл другую — внутрь не идём', async (_, to) => {
    await enter(elsewhere('open'), { to: to() });
    await refused(WRONG);
  });

  /** Кода не набирали — встреча назвала его сама: создателю и вошедшему по ссылке он годится так же. */
  it.each<[string, () => object, () => object]>([
    ['набранный', CODE, CODE],
    ['названный встречей', FAVORITE, () => ({ kind: 'code', code: was().snapshot.code })],
  ])('код (%s) шифрованной встречи, где уже были, ведёт только в неё', async (_, first, then) => {
    await enter(was(), { to: first() });
    act(() => stubs.view!.onHome());
    // «Недавние» этой вкладки отвечали бы за код сами: их уже нет, память устройства — есть.
    sessionStorage.clear();
    cleanup();
    stubs.log.length = 0;
    await enter(elsewhere('open'), { to: then() });
    await refused(WRONG);
  });

  /** Из встречи вышли в этой вкладке, а адрес остался: сначала экран входа. Чего ждать, он знает и без памяти устройства. */
  it.each<[string, () => void, () => Admission, string]>([
    ['пропуском', () => {}, () => pass('open'), REMEMBERED],
    ['через службу', () => markAccountEntry(ROOM, { place: 'p' }), () => elsewhere('open'), WRONG],
  ])('снова во встречу, которую закончили (%s): сервер ответил не тем', async (_, how, answer, words) => {
    how();
    sessionStorage.setItem(`cord:ended:${ROOM}`, 'was');
    await reload(was(), pass('was'));
    await screen.findByText('экран входа');
    await act(async () => void (await stubs.prejoin!.onJoin(answer(), choices)));
    await refused(words);
  });

  it('место беседы могли привязать к другой встрече: из открытой возвращают и туда', async () => {
    vi.spyOn(accountApi, 'enter').mockResolvedValue(elsewhere('next'));
    await enter(pass('was'), { to: ACCOUNT });
    await act(async () => stubs.view!.onReturn!());
    expect(await screen.findByText('встреча идёт: next')).toBeInTheDocument();
  });

  it('из шифрованной встречи беседы пропуском уже не вернуться — экран входа ждёт её же', async () => {
    await enter(was(), { to: ACCOUNT });
    cleanup();
    stubs.log.length = 0;
    stubs.snapshot.mockRejectedValue(new ApiError(403, 'TELEGRAM_ONLY', 'Только через беседу'));
    history.replaceState(null, '', `/room/${ROOM}`);
    render(<App />);
    await screen.findByText('экран входа');
    await act(async () => void (await stubs.prejoin!.onJoin(elsewhere('open'), choices)));
    await refused(WRONG);
  });

  it('пришли по ссылке с секретом — слова о ссылке; включённый на экране входа микрофон отпущен', async () => {
    history.replaceState(null, '', `/join/${ROOM}#invite=${'a'.repeat(43)}&k=${K}`);
    render(<App />);
    await screen.findByText('экран входа');
    const microphoneTrack = { stop: vi.fn() };
    await act(async () => void (await stubs.prejoin!.onJoin(pass('open'), { ...choices, microphoneTrack })));
    expect(await alert()).toBe(LINK);
    expect(stubs.log).toEqual(['leave open']);
    expect(microphoneTrack.stop).toHaveBeenCalledOnce();
    expect(getRecent(ROOM)).toBeUndefined();
  });
});

describe('вход', () => {
  it('открытая встреча — как всегда: связки нет, и о режиме ничего не запомнено', async () => {
    await enter(pass('me'));
    expect(screen.getByText('встреча идёт: me')).toBeInTheDocument();
    expect(stubs.log).toEqual(['new me']);
    expect(stubs.encryptMeeting).not.toHaveBeenCalled();
    expect(rememberedMode(ROOM)).toBeNull();
  });

  it('шифрованная — режим запомнен, связка раньше показа; пока она поднимается — «Открываем комнату…»', async () => {
    let up!: () => void;
    stubs.encryptMeeting.mockImplementation(() => new Promise<void>((done) => (up = done)));
    await enter(pass('me', { e2ee: 1 }));
    expect(rememberedMode(ROOM)).toBe(1);
    expect(stubs.encryptMeeting.mock.calls[0]![0]).toBe(meeting());
    expect(screen.getByText('Открываем комнату…')).toBeInTheDocument();
    expect(location.pathname).toBe(`/room/${ROOM}`);
    const steps = history.length;
    await act(async () => up());
    expect(await screen.findByText('встреча идёт: me')).toBeInTheDocument();
    expect(meeting().choices).toEqual(choices);
    expect(history.length).toBe(steps);
  });

  it('ушёл назад, пока шифрование поднималось, — вышел и из встречи; поднявшееся потом его не вернёт', async () => {
    let up!: () => void;
    stubs.encryptMeeting.mockImplementation(() => new Promise<void>((done) => (up = done)));
    await enter(pass('me', { e2ee: 1 }));
    history.replaceState(null, '', '/');
    await act(async () => void window.dispatchEvent(new PopStateEvent('popstate')));
    expect(screen.getByText('главная')).toBeInTheDocument();
    expect(stubs.log).toEqual(['new me', 'left me', 'dispose me']);
    await act(async () => up());
    expect(screen.getByText('главная')).toBeInTheDocument();
    expect(stubs.log.filter((line) => line.startsWith('left'))).toHaveLength(1);
  });

  it('пока одна поднималась, вошли в другую — первая разобрана, и поднявшаяся потом экрана не займёт', async () => {
    let up!: () => void;
    stubs.encryptMeeting.mockImplementation(() => new Promise<void>((done) => (up = done)));
    await enter(pass('me', { e2ee: 1 }));
    const other = '99999999-1415-1617-1819-000000000000';
    const there = { ...pass('there'), roomId: other } as Admission;
    rememberMeeting(there);
    stubs.snapshot.mockResolvedValue(there.snapshot);
    history.replaceState(null, '', `/room/${other}`);
    await act(async () => void window.dispatchEvent(new PopStateEvent('popstate')));
    expect(await screen.findByText('встреча идёт: there')).toBeInTheDocument();
    expect(stubs.log).toEqual(['new me', 'left me', 'dispose me', 'new there']);
    await act(async () => up());
    expect(screen.getByText('встреча идёт: there')).toBeInTheDocument();
  });

  it('событие адреса без смены встречи поднимающуюся не трогает', async () => {
    let up!: () => void;
    stubs.encryptMeeting.mockImplementation(() => new Promise<void>((done) => (up = done)));
    await enter(pass('me', { e2ee: 1 }));
    await act(async () => void window.dispatchEvent(new PopStateEvent('popstate')));
    expect(stubs.snapshot).not.toHaveBeenCalled();
    await act(async () => up());
    expect(await screen.findByText('встреча идёт: me')).toBeInTheDocument();
  });

  it('встреча уже завершена — показать её конец можно и без ключей', async () => {
    await reload(pass('me', { e2ee: 1, closedAt: Date.now() }));
    expect(screen.getByText('встреча идёт: me')).toBeInTheDocument();
    expect(stubs.encryptMeeting).not.toHaveBeenCalled();
    expect(stubs.rejoin).not.toHaveBeenCalled();
  });
});

/** Умения здесь никто не проверил — и браузер не виноват. */
const UNCHECKED = 'Не удалось начать шифрование: оно не успело подготовиться. Попробуйте ещё раз';

describe('перезагрузка', () => {
  it('открытая — прежним пропуском, без нового входа', async () => {
    await reload(pass('me'));
    expect(screen.getByText('встреча идёт: me')).toBeInTheDocument();
    expect(stubs.rejoin).not.toHaveBeenCalled();
  });

  it('шифрованная — новой строкой: ключей прежней у страницы нет; приглашение при ней', async () => {
    stubs.rejoin.mockResolvedValue({ ...pass('me-2', { e2ee: 1 }), inviteUrl: null });
    const was = pass('me', { e2ee: 1 });
    await reload(was);
    // Сервер о себе мог ещё не сказать: проверку умения просит сама встреча, и раньше запроса.
    expect(stubs.expectEncryption.mock.invocationCallOrder[0]).toBeLessThan(
      stubs.rejoin.mock.invocationCallOrder[0]!,
    );
    expect(stubs.rejoin.mock.calls).toEqual([['me', 'Анна', expect.stringMatching(/^[0-9a-f-]{36}$/)]]);
    expect(await screen.findByText('встреча идёт: me-2')).toBeInTheDocument();
    expect(stubs.log).toEqual(['new me-2', 'encrypt me-2']);
    expect(meeting().admission.inviteUrl).toBe(was.inviteUrl);
    expect(meeting().choices).toEqual({ micOn: false, cameraOn: false });
  });

  it('«Вернуться во встречу» — слова отказа те же', async () => {
    vi.spyOn(accountApi, 'enter').mockRejectedValue(
      new ApiError(409, 'E2EE_CLIENT_REQUIRED', 'Слова каталога ошибок'),
    );
    await enter(pass('me', { e2ee: 1 }), { to: ACCOUNT });
    await act(async () => stubs.view!.onReturn!());
    expect(await alert()).toBe(UNCHECKED);
  });

  it('ядро не впустило без умения — словами входа', async () => {
    stubs.rejoin.mockRejectedValue(new ApiError(409, 'E2EE_CLIENT_REQUIRED', 'Слова каталога ошибок'));
    await reload(pass('me', { e2ee: 1 }));
    expect(await alert()).toBe(UNCHECKED);
  });
});

describe('возврат новой строкой по просьбе связки', () => {
  const renew = () => act(async () => host(0).rejoin(meeting(0) as unknown as Meeting));

  it('прежняя встреча разобрана раньше запроса; имя, устройства, микрофон, камера и приглашение — как были', async () => {
    await enter(pass('me', { e2ee: 1 }));
    act(() => meeting().media.state.set({ status: 'connected', microphone: false, camera: true }));
    let answer!: (admission: Admission) => void;
    stubs.rejoin.mockImplementation((credential: string) => {
      stubs.log.push(`rejoin ${credential}`);
      return new Promise((done) => (answer = done));
    });
    await renew();
    expect(stubs.log).toEqual(['new me', 'encrypt me', 'dispose me', 'rejoin me']);
    expect(stubs.rejoin.mock.calls[0]!.slice(1)).toEqual(['Анна', expect.stringMatching(/^[0-9a-f-]{36}$/)]);
    expect(screen.getByText('Открываем комнату…')).toBeInTheDocument();
    await act(async () => answer({ ...pass('me-2', { e2ee: 1 }), inviteUrl: null }));
    expect(await screen.findByText('встреча идёт: me-2')).toBeInTheDocument();
    expect(meeting().choices).toEqual({
      ...{ microphone: 'mic-2', camera: 'cam-2' },
      ...{ micOn: false, cameraOn: true },
    });
    expect(meeting().admission.inviteUrl).toBe(meeting(0).admission.inviteUrl);
  });

  it('имя — которое набрал человек, а не которым его назвал сервер: и сразу, и после перезагрузки', async () => {
    noteName(ROOM, 'Ника');
    await enter(pass('me', { e2ee: 1 }));
    stubs.rejoin.mockResolvedValue(pass('me-2', { e2ee: 1 }));
    await renew();
    expect(stubs.rejoin.mock.calls[0]![1]).toBe('Ника');
    cleanup();
    await reload(pass('me-2', { e2ee: 1 }));
    expect(stubs.rejoin.mock.calls[1]![1]).toBe('Ника');
  });

  it('связи ещё не было — микрофон и камера, какими их выбрали на входе', async () => {
    await enter(pass('me', { e2ee: 1 }));
    stubs.rejoin.mockResolvedValue(pass('me-2', { e2ee: 1 }));
    await renew();
    expect(meeting().choices).toMatchObject({ micOn: true, cameraOn: false });
  });

  it.each([
    ['говорил, когда выключил звук', 'connected', true, true],
    ['микрофон был выключен', 'connected', false, false],
    // Микрофон, выбранный на входе, включиться не успел: включат звук — включится и он.
    ['выключил звук, пока соединялось', 'connecting', false, true],
  ])('звук встречи выключен (%s) — выключен и после возврата', async (_, status, before, micAfter) => {
    await enter(pass('me', { e2ee: 1 }));
    const { media } = meeting(0);
    media.state.set({ status, microphone: false, camera: false });
    media.deafness = () => ({ micAfter: before });
    stubs.rejoin.mockResolvedValue(pass('me-2', { e2ee: 1 }));
    await renew();
    expect(meeting(1).choices).toMatchObject({ micOn: false, deafened: { micAfter } });
  });

  it('просьба пришла раньше, чем встреча показана, — на экране одна новая', async () => {
    let up!: () => void;
    stubs.encryptMeeting.mockImplementationOnce(() => new Promise<void>((done) => (up = done)));
    stubs.rejoin.mockResolvedValue(pass('me-2', { e2ee: 1 }));
    await enter(pass('me', { e2ee: 1 }));
    await renew();
    await act(async () => up());
    expect(await screen.findByText('встреча идёт: me-2')).toBeInTheDocument();
    expect(stubs.log.filter((line) => line.startsWith('left'))).toEqual([]);
  });

  it('во встречу, открытую из аккаунта, — через службу: пропуск ядро не примет', async () => {
    const again = vi.spyOn(accountApi, 'enter').mockResolvedValue(pass('me-2', { e2ee: 1 }));
    await enter(pass('me', { e2ee: 1 }), { to: ACCOUNT });
    await renew();
    expect(await screen.findByText('встреча идёт: me-2')).toBeInTheDocument();
    expect(again).toHaveBeenCalledOnce();
    expect(stubs.rejoin).not.toHaveBeenCalled();
  });

  it('не впустили — главная и обычные слова отказа', async () => {
    await enter(pass('me', { e2ee: 1 }));
    stubs.rejoin.mockRejectedValue(new ApiError(403, 'ROOM_LOCKED', 'Встреча закрыта для входа'));
    await renew();
    expect(screen.getByText('главная')).toBeInTheDocument();
    expect(await alert()).toBeTruthy();
    expect(stubs.meetings).toHaveLength(1);
  });

  it('ушёл на главную, а отказ пришёл потом, — о нём уже не говорят', async () => {
    await enter(pass('me', { e2ee: 1 }));
    let refuse!: (error: Error) => void;
    stubs.rejoin.mockImplementation(() => new Promise((_, no) => (refuse = no)));
    await renew();
    history.replaceState(null, '', '/');
    await act(async () => void window.dispatchEvent(new PopStateEvent('popstate')));
    await act(async () => refuse(new ApiError(403, 'ROOM_LOCKED', 'Встреча закрыта для входа')));
    expect(screen.getByText('главная')).toBeInTheDocument();
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('ушёл на главную, пока возвращались, — полученное место отдано', async () => {
    await enter(pass('me', { e2ee: 1 }));
    let answer!: (admission: Admission) => void;
    stubs.rejoin.mockImplementation(() => new Promise((done) => (answer = done)));
    await renew();
    history.replaceState(null, '', '/');
    await act(async () => void window.dispatchEvent(new PopStateEvent('popstate')));
    await act(async () => answer(pass('me-2', { e2ee: 1 })));
    expect(screen.getByText('главная')).toBeInTheDocument();
    expect(stubs.meetings).toHaveLength(1);
    expect(stubs.log.at(-1)).toBe('leave me-2');
    expect((stubs.command.mock.calls.at(-1)![0] as Command).type).toBe('leave');
  });
});
