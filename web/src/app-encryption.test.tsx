import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import ts from 'typescript';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Admission, Command } from './api/types';
import { ApiError } from './api/client';
import type { Meeting } from './core/meeting';
import type { EncryptionHost } from './core/meeting-encryption';
import { openInvite } from './core/invitation';
import {
  noteLinkSecret,
  noteName,
  rememberedMode,
  rememberMode,
  secretFor,
  shareLink,
  towards,
  towardsCode,
} from './core/meeting-mode';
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
  prejoin: null as null | {
    destination: unknown;
    kind?: unknown;
    onJoin: (admission: unknown, choices: unknown) => unknown;
    onBack: () => void;
  },
  view: null as null | { onReturn?: () => void; onAgain?: () => void; onHome: () => void },
  home: null as null | {
    onJoin: (destination: unknown) => void;
    onCreate: (kind: 'open' | 'sealed') => void;
  },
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
/** Пропуск встречи, чей код — тоже свой у каждого теста. */
const coded = (one: Admission) => ({ ...one, snapshot: { ...one.snapshot, code: CODE().code } }) as Admission;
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
const INVITE = () => ({ kind: 'invite', roomId: ROOM, invite: 'a'.repeat(43) });
const SHELF = () => ({ kind: 'account', target: { room: ROOM }, title: 'Планёрка' });
/** Строка истории: пропуск уже не годится, и входят кодом, который в ней записан. */
const HISTORY = () => ({ ...CODE(), expect: towards(ROOM) });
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

describe('вид новой встречи выбирает плита главной, а экран создания его получает (Р-210)', () => {
  it('какую плиту нажали, такую встречу и создают — и после другой тоже', async () => {
    render(<App />);
    await screen.findByText('главная');
    for (const kind of ['sealed', 'open', 'sealed'] as const) {
      act(() => stubs.home!.onCreate(kind));
      expect(stubs.prejoin).toMatchObject({ destination: null, kind });
      act(() => stubs.prejoin!.onBack());
      await screen.findByText('главная');
    }
  });

  it('вход в чужую встречу вида не называет, даже если до него создавали шифрованную', async () => {
    render(<App />);
    await screen.findByText('главная');
    act(() => stubs.home!.onCreate('sealed'));
    act(() => stubs.prejoin!.onBack());
    act(() => stubs.home!.onJoin(CODE()));
    await screen.findByText('экран входа');
    expect(stubs.prejoin!.destination).toMatchObject({ kind: 'code' });
    expect(stubs.prejoin!.kind).toBeUndefined();
  });
});

describe('сверка пропуска: дорога ждала эту встречу и шифрованной, а сервер ответил иначе', () => {
  const TITLE = 'Не входите в эту встречу';
  const REMEMBERED =
    'Раньше эта встреча была зашифрованной, а теперь сервер сообщил, что она не шифруется. ' +
    'Так быть не должно. Сообщите тому, кто вас пригласил';
  const LINK =
    'Ссылка ведёт в зашифрованную встречу, а сервер сообщил, что она не шифруется. ' +
    'Так быть не должно. Сообщите тому, кто вас пригласил, и попросите новую ссылку';
  const WRONG =
    'Сервер открыл не ту встречу, в которую вы входили. ' +
    'Так быть не должно. Сообщите тому, кто вас пригласил';
  const known = () => rememberMode(ROOM, 1, { told: CODE().code });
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
      // Годится ли запись этой вкладки под набранным кодом.
      './App.tsx openDestination',
      './core/wrong-meeting.ts wrongMeeting',
      './guest/GuestPage.tsx Guest',
      './telegram/TelegramApp.tsx MiniApp',
      './ui/Prejoin.tsx brandNew',
    ]);
    const callers = new Set(places((node) => called(node, 'enter'), app));
    expect([...callers].sort()).toEqual(
      Object.keys(ROADS)
        .map((road) => `./App.tsx ${road}`)
        .sort(),
    );
  }, 60_000);

  /** Внутрь не вошли: выход этим пропуском, «Недавние» не тронуты, а на месте главной — страница отказа. */
  const refused = async (words: string) => {
    await told(words);
    expect(location.pathname).toBe('/');
    expect(stubs.log).not.toContain('new open');
    expect(stubs.log.filter((line) => line.startsWith('leave'))).toEqual(['leave open']);
    expect(getRecent(OTHER)).toBeUndefined();
    expect(getRecent(ROOM)?.credential).not.toBe('open');
  };

  /** Страница отказа — вместо главной; «На главную» ведёт на неё, и строки ошибки там нет. */
  const told = async (words: string) => {
    expect(await screen.findByRole('heading', { level: 1, name: TITLE })).toHaveFocus();
    expect(screen.getByRole('alert')).toHaveTextContent(words);
    expect(screen.queryByText('главная')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'На главную' }));
    expect(screen.getByText('главная')).toBeInTheDocument();
    expect(screen.queryByRole('heading', { name: TITLE })).toBeNull();
    expect(screen.queryByRole('alert')).toBeNull();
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
    await told(REMEMBERED);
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

  /** Те же две дороги в неё саму — в любом порядке, и все прочие, которыми в неё возвращаются. */
  it.each<[string, () => object, () => object]>([
    ['по ссылке, потом по её коду', INVITE, CODE],
    ['по коду, потом по ссылке', CODE, INVITE],
    ['по коду, потом снова по нему', CODE, CODE],
    ['по коду, потом из избранного', CODE, FAVORITE],
    ['по коду, потом с полки аккаунта', CODE, SHELF],
    ['по коду, потом кодом из истории', CODE, HISTORY],
    ['кодом из истории, потом по коду', HISTORY, CODE],
    ['из беседы Telegram, потом по коду', () => ACCOUNT, CODE],
    ['по коду, потом из беседы Telegram', CODE, () => ACCOUNT],
  ])('в знакомую встречу пускает: %s', async (_, first, then) => {
    await enter(coded(was()), { to: first() });
    act(() => stubs.view!.onHome());
    // Вкладка закрыта: дальше отвечает память устройства.
    sessionStorage.clear();
    cleanup();
    await enter(coded(pass('again', { e2ee: 1 })), { to: then() });
    expect(screen.getByText('встреча идёт: again')).toBeInTheDocument();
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
    await refused(LINK);
    expect(stubs.log).toEqual(['leave open']);
    expect(microphoneTrack.stop).toHaveBeenCalledOnce();
    expect(getRecent(ROOM)).toBeUndefined();
  });

  it('ссылка участника — код и секрет: сервер назвал встречу открытой — слова те же', async () => {
    const { code } = CODE();
    history.replaceState(null, '', `/join/${code}#k=${K}`);
    render(<App />);
    await screen.findByText('экран входа');
    // Встречу назовёт только пропуск, а проверка умения нужна уже сейчас.
    expect(stubs.expectEncryption).toHaveBeenCalled();
    expect(stubs.prejoin!.destination).toEqual({
      ...CODE(),
      secret: { k: K, kg: null },
    });
    await act(async () => void (await stubs.prejoin!.onJoin(pass('open'), choices)));
    await refused(LINK);
    expect(stubs.log).toEqual(['leave open']);
  });

  it('ссылка участника под кодом известной здесь встречи, а сервер открыл другую — внутрь не идём, и секрет не её', async () => {
    const { code } = CODE();
    rememberMode(ROOM, 1, { typed: code });
    history.replaceState(null, '', `/join/${code}#k=${K}`);
    render(<App />);
    await screen.findByText('экран входа');
    const other = elsewhere('open');
    const encrypted = { ...other, snapshot: { ...other.snapshot, e2ee: 1 } } as Admission;
    await act(async () => void (await stubs.prejoin!.onJoin(encrypted, choices)));
    await refused(WRONG);
    expect(secretFor(OTHER)).toBeNull();
  });

  it('код известной встречи набрали снова, а во вкладке — открытая, которой сервер назвал тот же код: ведёт он в свою', async () => {
    const { code } = CODE();
    rememberMode(ROOM, 1, { typed: code });
    const open = elsewhere('open-before');
    rememberMeeting({ ...open, snapshot: { ...open.snapshot, code } } as Admission);
    render(<App />);
    await screen.findByText('главная');
    act(() => stubs.home!.onJoin({ kind: 'code', code }));
    await screen.findByText('экран входа');
    expect(stubs.prejoin!.destination).toEqual({ kind: 'code', code });
    await act(async () => void (await stubs.prejoin!.onJoin(elsewhere('open'), choices)));
    await told(WRONG);
    expect(stubs.log).toEqual(['leave open']);
  });

  it('код известной встречи, а запись вкладки — о ней же, под каким бы кодом сервер её ни назвал, — входят записью', async () => {
    const { code } = CODE();
    rememberMode(ROOM, 1, { typed: code });
    rememberMeeting(pass('was', { e2ee: 1 }));
    render(<App />);
    await screen.findByText('главная');
    act(() => stubs.home!.onJoin({ kind: 'code', code }));
    expect(stubs.prejoin!.destination).toMatchObject({ kind: 'recent', admission: { roomId: ROOM } });
  });

  it('код из истории встреч человек не набирал: набранным устройство его не помечает', async () => {
    const { code } = CODE();
    rememberMode(OTHER, 1, { typed: code });
    const expect_ = { room: ROOM, encrypted: null };
    await enter(pass('me', { e2ee: 1 }), { to: { kind: 'code', code, expect: expect_ } });
    expect(screen.getByText('встреча идёт: me')).toBeInTheDocument();
    expect(towardsCode(code).room).toBe(OTHER);
  });

  it('ссылка участника в шифрованную: секрет встреча знает раньше, чем поднимается шифрование', async () => {
    const known: unknown[] = [];
    stubs.encryptMeeting.mockImplementation(async () => void known.push(secretFor(ROOM)));
    const secret = { k: K, kg: '7' };
    await enter(pass('me', { e2ee: 1 }), { to: { kind: 'code', code: '987654321', secret } });
    expect(known).toEqual([secret]);
    expect(screen.getByText('встреча идёт: me')).toBeInTheDocument();
  });

  it('ссылка участника во встречу из «Недавних»: входят прежней записью, а ссылка едет с ней', async () => {
    rememberMeeting(coded(pass('was', { e2ee: 1 })));
    render(<App />);
    await screen.findByText('главная');
    act(() => stubs.home!.onJoin({ ...CODE(), secret: { k: K, kg: null } }));
    expect(stubs.prejoin!.destination).toMatchObject({
      ...{ kind: 'recent', admission: { roomId: ROOM } },
      secret: { k: K, kg: null },
    });
    await act(async () => void (await stubs.prejoin!.onJoin(pass('open'), choices)));
    await refused(LINK);
  });

  it('прежняя строка ошибки со страницей отказа не спорит, а вход в другую встречу страницу снимает', async () => {
    known();
    await enter(pass('me', { e2ee: 1 }));
    stubs.rejoin.mockRejectedValueOnce(new ApiError(403, 'ROOM_LOCKED', 'Встреча закрыта для входа'));
    await act(async () => host().rejoin(meeting() as unknown as Meeting));
    expect(await alert()).toBeTruthy();
    act(() => stubs.home!.onJoin({ kind: 'code', code: '987654321' }));
    await act(async () => void stubs.prejoin!.onJoin(pass('open'), choices));
    await screen.findByRole('heading', { level: 1, name: TITLE });
    expect(screen.getAllByRole('alert')).toHaveLength(1);
    // Встреча, открытая мимо главной («Вперёд»), занимает экран, а выход из неё — снова на главную.
    const other = { ...pass('there'), roomId: '99999999-1415-1617-1819-000000000001' } as Admission;
    rememberMeeting(other);
    stubs.snapshot.mockResolvedValue(other.snapshot);
    history.replaceState(null, '', `/room/${other.roomId}`);
    await act(async () => void window.dispatchEvent(new PopStateEvent('popstate')));
    expect(await screen.findByText('встреча идёт: there')).toBeInTheDocument();
    act(() => stubs.view!.onHome());
    expect(screen.getByText('главная')).toBeInTheDocument();
  });
});

describe('чужая ссылка в известную встречу её секрета не меняет (Р-196)', () => {
  /** Секрет этой встречи у Анны — и секрет, который прислал посторонний, знающий её девять цифр. */
  const [own, foreign] = [
    { k: K, kg: null },
    { k: 'Wi1zdHJhbmdlci1zZWNyZQ', kg: null },
  ];
  /** Анна здесь уже была: встреча с её секретом — в памяти устройства, её код — у ссылки постороннего. */
  const been = async () => {
    noteLinkSecret(ROOM, own);
    await enter(coded(pass('anna', { e2ee: 1 })), { to: FAVORITE() });
    act(() => stubs.view!.onHome());
    expect(secretFor(ROOM)).toEqual(own);
  };
  /** Вошла — и чем бы ни вошла, встреча поднимает шифрование со своим секретом, и устройство хранит его же. */
  const kept = async () => {
    const raised = secretFor(ROOM);
    await act(async () => void (await stubs.prejoin!.onJoin(pass('again', { e2ee: 1 }), choices)));
    await settle();
    expect(screen.getByText('встреча идёт: again')).toBeInTheDocument();
    expect([raised, secretFor(ROOM)]).toEqual([own, own]);
    const stored = localStorage.getItem('cord:e2ee:rooms:v1');
    expect(stored).toContain(K);
    expect(stored).not.toContain(foreign.k);
  };
  /** Не вошла: место отдано, встреча жива, и всё, что о ней помнят, — прежнее. */
  const turnedAway = async () => {
    expect(await screen.findByRole('alert')).toHaveTextContent('Сервер открыл не ту встречу');
    expect(stubs.log).toEqual(['leave again']);
    expect(secretFor(ROOM)).toEqual(own);
    expect(localStorage.getItem('cord:e2ee:rooms:v1')).not.toContain(foreign.k);
  };
  /** Как ссылка попадает на страницу: секрет едет с целью до самого входа. */
  const follow = async (path: string) => {
    act(() => stubs.home!.onJoin(openInvite(`${location.origin}${path}&k=${foreign.k}`.replace('#&', '#'))));
    await screen.findByText('экран входа');
  };

  it('код встречи из «Недавних»: входит прежняя запись', async () => {
    await been();
    await follow(`/join/${CODE().code}#`);
    expect(stubs.prejoin!.destination).toMatchObject({ kind: 'recent' });
    await kept();
  });

  /** Код у встречи один на всю жизнь, и её код здесь помнят: другой код ведёт в другую встречу. */
  it.each<[string, () => Promise<unknown>]>([
    ['ссылка с секретом', () => follow('/join/222222222#')],
    ['набранный код', async () => act(() => stubs.home!.onJoin({ kind: 'code', code: '222222222' }))],
  ])('код, под которым её здесь не знали (%s), а сервер назвал её — не та встреча', async (_, go) => {
    await been();
    stubs.log.length = 0;
    await go();
    expect(stubs.prejoin!.destination).toMatchObject({ kind: 'code' });
    await act(async () => void (await stubs.prejoin!.onJoin(pass('again', { e2ee: 1 }), choices)));
    await turnedAway();
  });

  it('и запись этой вкладки под чужим кодом не годится: код в ней назвал сервер', async () => {
    noteLinkSecret(ROOM, own);
    rememberMode(ROOM, 1, { typed: '700700700' });
    rememberMeeting(coded(pass('was', { e2ee: 1 })));
    render(<App />);
    await screen.findByText('главная');
    await follow(`/join/${CODE().code}#`);
    expect(stubs.prejoin!.destination).toMatchObject({ kind: 'code' });
    await act(async () => void (await stubs.prejoin!.onJoin(pass('again', { e2ee: 1 }), choices)));
    await turnedAway();
  });

  it('создавали новую, а сервер назвал знакомую — внутрь не идём, секрет прежний', async () => {
    await been();
    stubs.log.length = 0;
    act(() => stubs.home!.onCreate('sealed'));
    await act(async () => void (await stubs.prejoin!.onJoin(pass('again', { e2ee: 1 }), choices)));
    await turnedAway();
  });

  it('приглашение: для подмены хватало номера встречи, само приглашение никто не проверяет', async () => {
    await been();
    await follow(`/join/${ROOM}#invite=${'x'.repeat(43)}`);
    await kept();
  });
});

describe('в эту встречу входили по коду, а ссылка принесла секрет: берёт его только человек (Р-199)', () => {
  const secret = { k: K, kg: null };
  /** Сюда пришли по ссылке; `take` — что человек нажал на экране входа. */
  const arrive = async (link: string, take: boolean) => {
    const raised: unknown[] = [];
    stubs.encryptMeeting.mockImplementation(async () => void raised.push(secretFor(ROOM)));
    render(<App />);
    await screen.findByText('главная');
    act(() => stubs.home!.onJoin(openInvite(`${location.origin}${link}`)));
    await screen.findByText('экран входа');
    const given = { ...choices, withLink: take };
    await act(async () => void (await stubs.prejoin!.onJoin(coded(pass('me', { e2ee: 1 })), given)));
    await settle();
    expect(screen.getByText('встреча идёт: me')).toBeInTheDocument();
    // Решение — экрану входа, а не встрече: микрофону и камере оно ни к чему.
    expect(meeting().choices).not.toHaveProperty('withLink');
    return raised;
  };
  /** Запись устройства об этой встрече: рядом лежат чужие, от прежних тестов, — страница у них одна. */
  const stored = () =>
    (JSON.parse(localStorage.getItem('cord:e2ee:rooms:v1') ?? '{}') as Record<string, { link?: string }>)[
      ROOM
    ];
  const address = () => `${location.origin}/join/${CODE().code}`;
  /** Встречу, в которой были по коду, помнит устройство, помнит вкладка — или обе. */
  const inDevice = () => rememberMode(ROOM, 1, { typed: CODE().code });
  const inTab = () => rememberMeeting(coded(pass('was', { e2ee: 1 })));
  const inBoth = () => (inDevice(), inTab());
  const ROADS: [string, () => void, () => string][] = [
    ['код и секрет, запись вкладки', inBoth, () => `/join/${CODE().code}#k=${K}`],
    ['код и секрет, другая вкладка', inDevice, () => `/join/${CODE().code}#k=${K}`],
    ['приглашение, запись вкладки', inBoth, () => `/join/${ROOM}#invite=${'x'.repeat(43)}&k=${K}`],
    ['приглашение, другая вкладка', inDevice, () => `/join/${ROOM}#invite=${'x'.repeat(43)}&k=${K}`],
    ['помнит одна вкладка', inTab, () => `/join/${CODE().code}#k=${K}`],
  ];

  it.each(ROADS)(
    '%s: не выбрана — нет ни ключам, ни хранилищу, ни «Пригласить», ни возврату',
    async (_, before, link) => {
      before();
      expect(await arrive(link(), false)).toEqual([null]);
      expect([secretFor(ROOM), shareLink(address(), ROOM)]).toEqual([null, address()]);
      expect(stored()).toMatchObject({ mode: 1 });
      expect(stored()).not.toHaveProperty('link');
      // Возврат новой строкой — той же страницей и после перезагрузки.
      stubs.rejoin.mockResolvedValue(coded(pass('next', { e2ee: 1 })));
      await act(async () => host().rejoin(meeting() as unknown as Meeting));
      await settle();
      expect(screen.getByText('встреча идёт: next')).toBeInTheDocument();
      cleanup();
      expect(location.pathname).toBe(`/room/${ROOM}`);
      render(<App />);
      await settle();
      expect(stored()).not.toHaveProperty('link');
      expect(secretFor(ROOM)).toBeNull();
    },
  );

  it.each(ROADS)(
    '%s: выбрана — секрет у ключей раньше подъёма, на устройстве и в «Пригласить»',
    async (_, before, link) => {
      before();
      expect(await arrive(link(), true)).toEqual([secret]);
      expect(shareLink(address(), ROOM)).toBe(`${address()}#k=${K}`);
      expect(stored()).toMatchObject({ link: `k=${K}` });
    },
  );

  it('ушли с экрана входа на главную и вошли из избранного — ссылка сама не взята', async () => {
    inDevice();
    render(<App />);
    await screen.findByText('главная');
    act(() =>
      stubs.home!.onJoin(openInvite(`${location.origin}/join/${ROOM}#invite=${'x'.repeat(43)}&k=${K}`)),
    );
    await screen.findByText('экран входа');
    act(() => stubs.prejoin!.onBack());
    act(() => stubs.home!.onJoin(FAVORITE()));
    await act(async () => void (await stubs.prejoin!.onJoin(pass('me', { e2ee: 1 }), choices)));
    await settle();
    expect(screen.getByText('встреча идёт: me')).toBeInTheDocument();
    expect(secretFor(ROOM)).toBeNull();
    expect(stored()).not.toHaveProperty('link');
  });

  it.each([
    ['приглашение', () => `/join/${ROOM}#invite=${'x'.repeat(43)}&k=${K}`],
    ['код и секрет', () => `/join/${CODE().code}#k=${K}`],
  ])(
    'незнакомая встреча: ссылку (%s) открыли и ушли, вошли по коду — от неё не осталось ничего',
    async (_, link) => {
      render(<App />);
      await screen.findByText('главная');
      act(() => stubs.home!.onJoin(openInvite(`${location.origin}${link()}`)));
      await screen.findByText('экран входа');
      expect(secretFor(ROOM)).toBeNull();
      act(() => stubs.prejoin!.onBack());
      act(() => stubs.home!.onJoin(CODE()));
      await act(async () => void (await stubs.prejoin!.onJoin(coded(pass('me', { e2ee: 1 })), choices)));
      await settle();
      expect(screen.getByText('встреча идёт: me')).toBeInTheDocument();
      expect([secretFor(ROOM), shareLink(address(), ROOM)]).toEqual([null, address()]);
      expect(stored()).not.toHaveProperty('link');
    },
  );

  it('пока шёл запрос, соседняя вкладка вошла сюда по коду — не спрошенный человек секрета не берёт', async () => {
    render(<App />);
    await screen.findByText('главная');
    act(() => stubs.home!.onJoin(openInvite(`${address()}#k=${K}`)));
    await screen.findByText('экран входа');
    inDevice();
    await act(async () => void (await stubs.prejoin!.onJoin(coded(pass('me', { e2ee: 1 })), choices)));
    await settle();
    expect(screen.getByText('встреча идёт: me')).toBeInTheDocument();
    expect(secretFor(ROOM)).toBeNull();
  });

  it('выбрана, а сервер назвал встречу открытой — внутрь не идём, секрет не записан', async () => {
    inDevice();
    render(<App />);
    await screen.findByText('главная');
    act(() => stubs.home!.onJoin(openInvite(`${address()}#k=${K}`)));
    await act(
      async () => void (await stubs.prejoin!.onJoin(coded(pass('open')), { ...choices, withLink: true })),
    );
    expect(await screen.findByRole('alert')).toHaveTextContent('Ссылка ведёт в зашифрованную встречу');
    expect(stored()).not.toHaveProperty('link');
    expect(secretFor(ROOM)).toBeNull();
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

describe('«Войти заново» — на экране конца, когда шифрование не началось', () => {
  it('новой строкой той же встречи; микрофон и камера выключены', async () => {
    await enter(pass('me', { e2ee: 1 }));
    stubs.rejoin.mockResolvedValue({ ...pass('me-2', { e2ee: 1 }), inviteUrl: null });
    await act(async () => stubs.view!.onAgain!());
    expect(await screen.findByText('встреча идёт: me-2')).toBeInTheDocument();
    expect(stubs.rejoin.mock.calls).toEqual([['me', 'Анна', expect.any(String)]]);
    expect(stubs.log).toEqual(['new me', 'encrypt me', 'dispose me', 'new me-2', 'encrypt me-2']);
    expect(meeting().choices).toMatchObject({ micOn: false, cameraOn: false });
  });

  it('открытой встрече не нужна, а встрече из аккаунта хватает «Вернуться во встречу»', async () => {
    await enter(pass('me'));
    expect(stubs.view!.onAgain).toBeUndefined();
    cleanup();
    history.replaceState(null, '', '/');
    await enter(pass('me', { e2ee: 1 }), { to: ACCOUNT });
    expect(stubs.view!.onReturn).toBeDefined();
    expect(stubs.view!.onAgain).toBeUndefined();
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
