import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { forgoDeviceProfile } from '../core/identity';
import { maintenance } from '../core/maintenance';
import { rememberMode } from '../core/meeting-mode';
import { startTelegram, type TelegramShell } from './sdk';

/*
  Mini App Telegram, шаг 3: дверь беседы → `initData` службе → есть встреча — сразу в ней; нет — админ создаёт её
  в один шаг, участник видит «встречи пока нет». Служба здесь подменена на уровне `fetch` (те же адреса и ответы,
  что у `services/telegram/internal/api`), встреча и её экран — заглушки: проверяется поток, а не медиа.
*/
const ROOM = '11111111-2222-3333-4444-555555555555';
const OTHER = '66666666-7777-4888-9999-000000000000';
const INIT = 'auth_date=1&hash=x&start_param=pAAAA';
const place = { id: 'pAAAA', chatTitle: 'ДОТА', topicName: 'Север', topic: true };
const session = (extra: Record<string, unknown> = {}) => ({
  session: 'session-token',
  user: { name: 'Иван', language: 'ru' },
  place,
  role: 'member',
  meeting: { roomId: ROOM, title: 'Планёрка' },
  ...extra,
});
const admission = (roomId = ROOM) => ({
  roomId,
  participantId: 'p',
  credential: 'c',
  inviteUrl: null,
  snapshot: { id: roomId, title: 'Планёрка' },
});
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
const refusal = (
  code: string,
  status: number,
  detail = 'Отказ службы',
  extra: Record<string, unknown> = {},
) => json({ code, detail, ...extra }, status);

type Route =
  | 'session'
  | 'place'
  | 'enter'
  | 'create'
  | 'hub'
  | 'me'
  | 'redeem'
  | 'sheet'
  | 'unbind'
  | 'door'
  | 'topics'
  | 'topic'
  | 'choose'
  | 'chosen'
  | 'pass'
  | 'passes';
/** Адрес — или «метод адрес», когда у одного адреса разные ручки (лист, отвязка и создание — одна дверь места). */
const ROUTES: Record<string, Route> = {
  '/api/v1/telegram/app/session': 'session',
  '/api/v1/telegram/app/place': 'place',
  '/api/v1/telegram/app/enter': 'enter',
  '/api/v1/telegram/app/places/current/meeting': 'create',
  'GET /api/v1/telegram/app/places/current/meeting': 'sheet',
  'DELETE /api/v1/telegram/app/places/current/meeting': 'unbind',
  'DELETE /api/v1/telegram/app/places/current/meeting?replace=1': 'unbind',
  '/api/v1/telegram/app/places/current/redeem': 'redeem',
  '/api/v1/telegram/app/door': 'door',
  'GET /api/v1/telegram/app/topics': 'topics',
  'POST /api/v1/telegram/app/topics': 'topic',
  '/api/v1/telegram/app/choose-chat': 'choose',
  '/api/v1/telegram/app/chosen': 'chosen',
  '/api/v1/telegram/app/hub': 'hub',
  '/api/v1/telegram/app/me': 'me',
  'POST /api/v1/telegram/app/passes': 'pass',
  'GET /api/v1/telegram/app/passes': 'passes',
};
const answers: Record<Route, (() => Response)[]> = {
  session: [],
  place: [],
  enter: [],
  create: [],
  hub: [],
  me: [],
  redeem: [],
  sheet: [],
  unbind: [],
  door: [],
  topics: [],
  topic: [],
  choose: [],
  chosen: [],
  pass: [],
  passes: [],
};
/** Запросы к службе — по порядку; `everything` — все запросы страницы (и возможности сервера — их спрашивают работы). */
const asked: { route: Route; method: string; url: string; headers: Record<string, string>; body: unknown }[] =
  [];
const everything: { url: string; headers: Record<string, string> }[] = [];
const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
  const headers = (init?.headers ?? {}) as Record<string, string>;
  everything.push({ url: String(url), headers });
  const route = ROUTES[`${init?.method ?? 'GET'} ${String(url)}`] ?? ROUTES[String(url)];
  if (!route) return json({});
  asked.push({
    route,
    method: init?.method ?? 'GET',
    url: String(url),
    headers,
    body: init?.body ? JSON.parse(String(init.body)) : undefined,
  });
  const next = answers[route].shift();
  return next ? next() : json({ code: 'NOT_STUBBED', detail: String(url) }, 500);
});
const reply = (route: Route, ...responses: (() => Response)[]) => answers[route].push(...responses);
const routes = () => asked.map((request) => request.route);

const fake = vi.hoisted(() => ({
  meetings: [] as {
    admission: { roomId: string };
    choices: Record<string, unknown>;
    context: {
      mode: string;
      rejoin: (leave?: string) => Promise<unknown>;
      place?: { role: string; open: () => void };
      guests?: { open: () => void };
    } | null;
    disposed: boolean;
    left: number;
  }[],
  /** Уход из встречи (`Meeting.leave`): тест сам решает, когда ядро ответит. */
  leaving: { done: () => {}, promise: Promise.resolve() } as { done: () => void; promise: Promise<void> },
}));
vi.mock('../core/meeting', () => ({
  Meeting: class {
    disposed = false;
    left = 0;
    leave() {
      this.left += 1;
      return fake.leaving.promise;
    }
    constructor(
      readonly admission: { roomId: string },
      readonly choices: Record<string, unknown>,
      readonly context: { mode: string; rejoin: () => Promise<unknown> } | null = null,
    ) {
      fake.meetings.push(this);
    }
    get telegram() {
      return this.context?.mode === 'telegram';
    }
    serverNow() {
      return Date.parse('2026-12-13T12:00:00Z');
    }
    dispose() {
      this.disposed = true;
    }
  },
}));
vi.mock('../ui/MeetingView', () => ({
  MeetingView: (props: {
    meeting: { admission: { roomId: string }; leave: () => Promise<void> };
    onHome: () => void;
    onLeave?: (left: Promise<void>) => void;
    onReturn?: () => void;
    onBackTarget?: (close: (() => void) | null) => void;
    theme?: string;
    setTheme?: (theme: string) => void;
  }) => (
    <div>
      <p>встреча {props.meeting.admission.roomId}</p>
      <p>тема {props.theme}</p>
      <p>выбор темы: {props.setTheme ? 'есть' : 'нет'}</p>
      <button onClick={props.onReturn}>вернуться</button>
      <button onClick={props.onHome}>уйти</button>
      {/* Как `leaveThen` настоящего экрана: уход — оболочке, если она его ждёт. */}
      <button
        onClick={() => {
          const left = props.meeting.leave();
          if (props.onLeave) props.onLeave(left);
          else props.onHome();
        }}
      >
        выйти
      </button>
      <button onClick={() => props.onBackTarget?.(() => {})}>панель</button>
    </div>
  ),
}));

const { TelegramApp } = await import('./TelegramApp');

type Scheme = ReturnType<TelegramShell['theme']>;

/**
 * Оболочка Telegram: вызовы — по порядку в `calls`; `repaint` — Telegram сменил тему (ночной режим), `listeners` —
 * кто её слушает.
 */
function shell(): TelegramShell & {
  calls: string[];
  repaint: (scheme: Scheme) => void;
  listeners: Set<(scheme: Scheme) => void>;
  /** Нажать кнопку «Назад» Telegram — если она сейчас показана. */
  pressBack: () => void;
} {
  const calls: string[] = [];
  const listeners = new Set<(scheme: Scheme) => void>();
  let scheme: Scheme = 'dark';
  let backHandler: (() => void) | null = null;
  return {
    calls,
    listeners,
    repaint(next) {
      scheme = next;
      for (const listener of listeners) listener(next);
    },
    pressBack() {
      if (!backHandler) throw new Error('кнопки «Назад» нет');
      act(() => backHandler!());
    },
    initData: INIT,
    platform: 'ios',
    language: 'ru',
    theme: () => scheme,
    onTheme: (handler) => {
      listeners.add(handler);
      return () => void listeners.delete(handler);
    },
    back: (handler) => {
      backHandler = handler;
      calls.push(handler ? 'back:show' : 'back:hide');
    },
    haptic: (kind) => calls.push('haptic:' + kind),
    confirmClosing: (on) => calls.push('closing:' + on),
    openExternal: (url) => calls.push('open:' + url),
    openTelegram: (url) => calls.push('tg:' + url),
    scanQr: async () => null,
    requestChat: async () => false,
    close: () => calls.push('close'),
  };
}

/** Ни один запрос Mini App не нёс профиль устройства, и профиль не заведён. */
function noDeviceProfile() {
  for (const request of everything) expect(Object.keys(request.headers)).not.toContain('X-Cord-Profile');
  expect(localStorage.getItem('cord:profile:v1')).toBeNull();
  expect(localStorage.getItem('cord:recent:v1')).toBeNull();
  expect(localStorage.getItem('cord:favorites:v1')).toBeNull();
  expect(everything.some((request) => /\/rejoin|\/favorites/.test(request.url))).toBe(false);
}

beforeEach(() => {
  // Как `startReports` на настоящей странице: аналитика уходит по таймеру и без этого несла бы профиль устройства.
  forgoDeviceProfile();
  localStorage.clear();
  sessionStorage.clear();
  asked.length = 0;
  everything.length = 0;
  fake.meetings.length = 0;
  let done = () => {};
  fake.leaving = { promise: new Promise<void>((resolve) => (done = resolve)), done: () => done() };
  for (const list of Object.values(answers)) list.length = 0;
  fetchMock.mockClear();
  vi.stubGlobal('fetch', fetchMock);
});
afterEach(() => {
  cleanup();
  forgoDeviceProfile(false);
  vi.unstubAllGlobals();
});

describe('Mini App: дверь беседы', () => {
  it('есть встреча — сразу в ней: сессия, вход, микрофон и камера выключены, профиля устройства нет', async () => {
    reply('session', () => json(session()));
    reply('enter', () => json(admission()));
    const tg = shell();
    render(<TelegramApp shell={tg} />);
    await screen.findByText(`встреча ${ROOM}`);
    expect(routes()).toEqual(['session', 'enter']);
    expect(asked[0]!.headers.Authorization).toBe(`tma ${INIT}`);
    expect(asked[1]!.headers.Authorization).toBe('Session session-token');
    expect(asked[1]!.body).toEqual({});
    expect(fake.meetings).toHaveLength(1);
    expect(fake.meetings[0]!.choices).toMatchObject({ micOn: false, cameraOn: false });
    expect(fake.meetings[0]!.context?.mode).toBe('telegram');
    expect(tg.calls).toEqual(expect.arrayContaining(['haptic:success', 'closing:true']));
    noDeviceProfile();
    // Открыта панель встречи — у Telegram появляется «Назад».
    fireEvent.click(screen.getByText('панель'));
    expect(tg.calls).toContain('back:show');
  });

  /*
    Шаг 4а (решение владельца 12.12): встреча беседы называется как беседа или тема, и в Cord её не переименовать.
    Создать её — одна кнопка: поля названия нет, и служба названия не ждёт (запрос — без `title`).
  */
  it('админ без встречи видит обе кнопки — «Создать встречу» и «Привязать существующую»; поля ввода нет; запрос создания — без title', async () => {
    reply('session', () => json(session({ role: 'admin', meeting: null })));
    reply('create', () => json(admission()));
    render(<TelegramApp shell={shell()} />);
    expect(await screen.findByRole('heading', { name: 'У темы «Север» пока нет встречи' })).toBeVisible();
    expect(screen.getByText('ДОТА')).toBeVisible();
    expect(
      screen.getByText(
        'Встреча называется как тема. Участники беседы входят в неё той же кнопкой, что и вы.',
      ),
    ).toBeVisible();
    expect(screen.queryByRole('textbox')).toBeNull();
    // Шаг 4б: рядом — «Привязать существующую» и «Как это работает» (пояснение раскрывается по нажатию).
    expect(screen.getAllByRole('button').map((button) => button.textContent)).toEqual([
      'Создать встречу',
      'Привязать существующую',
      'Как это работает',
    ]);
    const how = screen.getByRole('button', { name: 'Как это работает' });
    expect(how).toHaveAttribute('aria-expanded', 'false');
    fireEvent.click(how);
    expect(how).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getByText(/^Привязать можно встречу, которая уже есть в Cord\./)).toBeVisible();
    fireEvent.click(screen.getByRole('button', { name: 'Создать встречу' }));
    await screen.findByText(`встреча ${ROOM}`);
    expect(routes()).toEqual(['session', 'create']);
    expect(asked[1]!.headers.Authorization).toBe('Session session-token');
    expect(asked[1]!.body).toEqual({});
    expect(fake.meetings[0]!.choices).toMatchObject({ micOn: false, cameraOn: false });
    noDeviceProfile();
  });

  it('беседа без тем — заголовок по беседе и «Встреча называется как беседа…»', async () => {
    reply('session', () =>
      json(session({ role: 'admin', meeting: null, place: { ...place, topicName: null, topic: false } })),
    );
    reply('create', () => json(admission()));
    render(<TelegramApp shell={shell()} />);
    expect(await screen.findByRole('heading', { name: 'У беседы «ДОТА» пока нет встречи' })).toBeVisible();
    expect(
      screen.getByText('Встреча называется как беседа. Участники входят в неё той же кнопкой, что и вы.'),
    ).toBeVisible();
    expect(screen.queryByRole('textbox')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Создать встречу' }));
    await screen.findByText(`встреча ${ROOM}`);
    expect(asked[1]!.body).toEqual({});
  });

  it('нет встречи, участник — «Встречи пока нет», создать нельзя; «Проверить снова» спрашивает службу по сессии', async () => {
    reply('session', () => json(session({ meeting: null })));
    reply('place', () => json(session({ session: 'renewed-token' })));
    reply('enter', () => json(admission()));
    render(<TelegramApp shell={shell()} />);
    expect(await screen.findByRole('heading', { name: 'Встречи пока нет' })).toBeVisible();
    expect(screen.getByText('Её создаёт администратор беседы.')).toBeVisible();
    expect(screen.queryByRole('button', { name: 'Создать встречу' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Проверить снова' }));
    await screen.findByText(`встреча ${ROOM}`);
    // `initData` живёт час, а экран «Встречи пока нет» висит сколько угодно: «Проверить снова» — по сессии (M1).
    expect(routes()).toEqual(['session', 'place', 'enter']);
    expect(asked[1]!.headers.Authorization).toBe('Session session-token');
    expect(asked[2]!.headers.Authorization).toBe('Session renewed-token');
  });

  it('тема без имени — «У этой темы пока нет встречи», беседа — под знаком места', async () => {
    reply('session', () =>
      json(session({ role: 'admin', meeting: null, place: { ...place, topicName: null, topic: true } })),
    );
    render(<TelegramApp shell={shell()} />);
    expect(await screen.findByRole('heading', { name: 'У этой темы пока нет встречи' })).toBeVisible();
    expect(screen.getByText('ДОТА')).toBeVisible();
    expect(screen.getByText(/^Встреча называется как тема\./)).toBeVisible();
    expect(screen.queryByRole('textbox')).toBeNull();
  });

  /*
    Поля названия больше нет (шаг 4а), и возвращать к нему нечего (прежний L8): любой отказ создания — экран отказа.
    Отказ ядра — общий заголовок, текст отказа и «Повторить» — то же создание ещё раз.
  */
  it('отказ ядра при создании (400) — экран отказа с «Повторить»; повтор создаёт встречу', async () => {
    reply('session', () => json(session({ role: 'admin', meeting: null })));
    reply('create', () => refusal('TITLE_INVALID', 400, 'Введите название встречи'));
    reply('create', () => json(admission()));
    const tg = shell();
    render(<TelegramApp shell={tg} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Создать встречу' }));
    expect(await screen.findByRole('heading', { name: 'Не удалось войти во встречу' })).toBeVisible();
    expect(screen.getByText('Введите название встречи')).toBeVisible();
    expect(screen.queryByRole('textbox')).toBeNull();
    expect(screen.queryByRole('alert')).toBeNull();
    expect(tg.calls).toContain('haptic:error');
    fireEvent.click(screen.getByRole('button', { name: 'Повторить' }));
    await screen.findByText(`встреча ${ROOM}`);
    expect(routes()).toEqual(['session', 'create', 'create']);
    expect(asked.map((request) => request.body)).toEqual([undefined, {}, {}]);
  });

  /*
    Отказ службы (`TG_*`) — свой экран, «вы уже в другой встрече» — свой выбор, «слишком часто» (429) и сбой (5xx,
    сеть) — «Повторить» то же самое.
  */
  const atCreate: [code: string, status: number, title: string][] = [
    ['SESSION_LIMIT', 429, 'Не удалось войти во встречу'],
    ['INTERNAL_ERROR', 500, 'Не удалось войти во встречу'],
    ['TG_NOT_ADMIN', 403, 'Нужны права администратора'],
  ];
  it.each(atCreate)('%s (%i) при создании — экран отказа «%s», а не поле', async (code, status, title) => {
    reply('session', () => json(session({ role: 'admin', meeting: null })));
    reply('create', () => refusal(code, status, 'Текст отказа'));
    render(<TelegramApp shell={shell()} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Создать встречу' }));
    expect(await screen.findByRole('heading', { name: title })).toBeVisible();
    expect(screen.queryByRole('textbox')).toBeNull();
  });

  // Хаба человеку нет (шаг 5: до запуска — проверяющим и тем, кто уже открывал дверь): служба отвечает `hub: false`
  // или, старше шага 5, поля не шлёт вовсе — прежний экран, и хаб не спрашивается.
  it.each([
    ['поля hub нет', {}],
    ['hub: false', { hub: false }],
  ])('открыт не из беседы, %s — «Откройте Cord из беседы» и «Закрыть»', async (_, extra) => {
    reply('session', () => json(session({ place: null, role: null, meeting: null, ...extra })));
    const tg = shell();
    render(<TelegramApp shell={tg} />);
    expect(await screen.findByRole('heading', { name: 'Откройте Cord из беседы' })).toBeVisible();
    expect(screen.queryByRole('navigation', { name: 'Разделы Cord' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Закрыть' }));
    expect(tg.calls).toContain('close');
    expect(routes()).toEqual(['session']);
  });
});

/*
  Шаг 5: хаб. Mini App открыт из лички бота (без места) и человеку хаб открыт (`hub: true`): вместо «Откройте Cord из
  беседы» — хаб с панелью вкладок. Место из хаба открывается той же развилкой, что дверь беседы (`app/place {place}` →
  встреча — вход, админ — создание, участник — «Встречи пока нет»), а «Закрыть», «Выйти» и «Назад» Telegram на
  экранах места возвращают в хаб, не закрывая Mini App.
*/
describe('Mini App: хаб', () => {
  const HUB_PLACE = 'pBBBBBBBBBBBBBBBBBBBBBB';
  const hubPlace = {
    ...place,
    id: HUB_PLACE,
    picture: null,
    emoji: null,
    color: '#6FB9F0',
    meeting: true,
    openedAt: '2026-12-12T18:03:11Z',
  };
  const hubSession = () =>
    json(session({ session: 'hub-token', place: null, role: null, meeting: null, hub: true }));
  const hubAnswer = () => json({ live: [], places: [hubPlace], friends: [] });
  const atPlace = (extra: Record<string, unknown> = {}) =>
    json(session({ session: 'place-token', place: { ...place, id: HUB_PLACE }, ...extra }));
  const tabs = () => screen.findByRole('navigation', { name: 'Разделы Cord' });
  const openHub = async () => {
    reply('session', hubSession);
    reply('hub', hubAnswer, hubAnswer, hubAnswer);
    const tg = shell();
    render(<TelegramApp shell={tg} />);
    await tabs();
    return tg;
  };

  it('без места и hub: true — хаб с панелью вкладок, экрана «Откройте Cord из беседы» нет', async () => {
    reply('session', hubSession);
    reply('hub', hubAnswer);
    const tg = shell();
    render(<TelegramApp shell={tg} />);
    const nav = await tabs();
    expect(nav.querySelectorAll('button')).toHaveLength(4);
    expect(screen.queryByRole('heading', { name: 'Откройте Cord из беседы' })).toBeNull();
    expect(routes()).toEqual(['session', 'hub']);
    expect(asked[1]!.headers.Authorization).toBe('Session hub-token');
    // Вкладки равны: кнопки «Назад» Telegram в хабе нет.
    expect(tg.calls).not.toContain('back:show');
    noDeviceProfile();
  });

  it('нажатие места со встречей — app/place {place}, затем app/enter: встреча открыта', async () => {
    const tg = await openHub();
    reply('place', () => atPlace());
    reply('enter', () => json(admission()));
    fireEvent.click(screen.getByRole('button', { name: /Север/ }));
    await screen.findByText(`встреча ${ROOM}`);
    expect(routes()).toEqual(['session', 'hub', 'place', 'enter']);
    expect(asked[2]!.headers.Authorization).toBe('Session hub-token');
    expect(asked[2]!.body).toEqual({ place: HUB_PLACE });
    expect(asked[3]!.headers.Authorization).toBe('Session place-token');
    expect(fake.meetings[0]!.choices).toMatchObject({ micOn: false, cameraOn: false });
    expect(tg.calls).toEqual(expect.arrayContaining(['closing:true']));
    noDeviceProfile();
  });

  it('«Выйти» из встречи в хабе — снова хаб после ухода; Mini App не закрыт, вопрос при закрытии снят', async () => {
    const tg = await openHub();
    reply('place', () => atPlace());
    reply('enter', () => json(admission()));
    fireEvent.click(screen.getByRole('button', { name: /Север/ }));
    await screen.findByText(`встреча ${ROOM}`);
    fireEvent.click(screen.getByText('выйти'));
    expect(fake.meetings[0]!.left).toBe(1);
    fake.leaving.done();
    await tabs();
    expect(fake.meetings[0]!.disposed).toBe(true);
    expect(tg.calls).toContain('closing:false');
    expect(tg.calls).not.toContain('close');
    // Хаб — свежий: вернулись — он спрошен снова, по сессии хаба.
    await waitFor(() => expect(routes().at(-1)).toBe('hub'));
    expect(asked.at(-1)!.headers.Authorization).toBe('Session hub-token');
  });

  it('«Закрыть» из встречи в хабе — хаб, а не закрытый Mini App', async () => {
    const tg = await openHub();
    reply('place', () => atPlace());
    reply('enter', () => json(admission()));
    fireEvent.click(screen.getByRole('button', { name: /Север/ }));
    await screen.findByText(`встреча ${ROOM}`);
    fireEvent.click(screen.getByText('уйти'));
    await tabs();
    expect(fake.meetings[0]!.disposed).toBe(true);
    expect(tg.calls).toContain('closing:false');
    expect(tg.calls).not.toContain('close');
  });

  it('место без встречи у участника из хаба — «Встречи пока нет»; «Назад» Telegram и «Закрыть» возвращают в хаб', async () => {
    const tg = await openHub();
    reply(
      'place',
      () => atPlace({ meeting: null }),
      () => atPlace({ meeting: null }),
    );
    fireEvent.click(screen.getByRole('button', { name: /Север/ }));
    expect(await screen.findByRole('heading', { name: 'Встречи пока нет' })).toBeVisible();
    await waitFor(() => expect(tg.calls.at(-1)).toBe('back:show'));
    tg.pressBack();
    await tabs();
    expect(tg.calls).toContain('haptic:tap');
    await waitFor(() => expect(tg.calls.at(-1)).toBe('back:hide'));
    fireEvent.click(screen.getByRole('button', { name: /Север/ }));
    expect(await screen.findByRole('heading', { name: 'Встречи пока нет' })).toBeVisible();
    fireEvent.click(screen.getByRole('button', { name: 'Закрыть' }));
    await tabs();
    expect(tg.calls).not.toContain('close');
    expect(routes()).toEqual(['session', 'hub', 'place', 'hub', 'place', 'hub']);
  });

  it('«Проверить снова» на экране места из хаба — по сессии места', async () => {
    await openHub();
    reply(
      'place',
      () => atPlace({ meeting: null }),
      () => atPlace({ session: 'place-renewed' }),
    );
    reply('enter', () => json(admission()));
    fireEvent.click(screen.getByRole('button', { name: /Север/ }));
    fireEvent.click(await screen.findByRole('button', { name: 'Проверить снова' }));
    await screen.findByText(`встреча ${ROOM}`);
    expect(routes()).toEqual(['session', 'hub', 'place', 'place', 'enter']);
    expect(asked[3]!.headers.Authorization).toBe('Session place-token');
    expect(asked[3]!.body).toBeUndefined();
    expect(asked[4]!.headers.Authorization).toBe('Session place-renewed');
  });

  it('админ без встречи из хаба — «Создать встречу» и «Закрыть», «Закрыть» возвращает в хаб', async () => {
    const tg = await openHub();
    reply('place', () => atPlace({ role: 'admin', meeting: null }));
    fireEvent.click(screen.getByRole('button', { name: /Север/ }));
    expect(await screen.findByRole('button', { name: 'Создать встречу' })).toBeVisible();
    fireEvent.click(screen.getByRole('button', { name: 'Закрыть' }));
    await tabs();
    expect(tg.calls).not.toContain('close');
  });

  it('отказ места из хаба (не участник) — экран отказа; «Закрыть» возвращает в хаб', async () => {
    const tg = await openHub();
    reply('place', () => refusal('TG_NOT_MEMBER', 403));
    fireEvent.click(screen.getByRole('button', { name: /Север/ }));
    expect(await screen.findByRole('heading', { name: 'Только для участников беседы' })).toBeVisible();
    fireEvent.click(screen.getByRole('button', { name: 'Закрыть' }));
    await tabs();
    expect(tg.calls).not.toContain('close');
  });

  // Сеанс кончился у места из хаба, а `initData` старше часа: сессии хаба тоже не выйти — в хаб незачем, там тот же
  // «Сеанс закончился». «Закрыть» закрывает Mini App.
  it('место из хаба: сеанс закончился — «Закрыть» закрывает Mini App, а не ведёт в мёртвый хаб', async () => {
    const tg = await openHub();
    reply('place', () => atPlace());
    reply('enter', () => refusal('TG_SESSION', 401));
    reply('session', () => refusal('TG_INIT_DATA', 401));
    fireEvent.click(screen.getByRole('button', { name: /Север/ }));
    expect(await screen.findByRole('heading', { name: 'Сеанс закончился' })).toBeVisible();
    expect(tg.calls.filter((call) => call === 'back:show')).toHaveLength(0);
    fireEvent.click(screen.getByRole('button', { name: 'Закрыть' }));
    expect(tg.calls).toContain('close');
  });

  it('отказ первого запроса хаба — экран отказа; «Закрыть» закрывает Mini App', async () => {
    reply('session', hubSession);
    reply('hub', () => refusal('TG_OFF', 503));
    const tg = shell();
    render(<TelegramApp shell={tg} />);
    expect(await screen.findByRole('heading', { name: 'Cord в Telegram не отвечает' })).toBeVisible();
    expect(tg.calls).toContain('haptic:error');
    fireEvent.click(screen.getByRole('button', { name: 'Закрыть' }));
    expect(tg.calls).toContain('close');
  });

  it('«Повторить» после отказа первого запроса хаба — снова хаб', async () => {
    reply('session', hubSession);
    reply('hub', () => refusal('TG_OFF', 503), hubAnswer);
    render(<TelegramApp shell={shell()} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Повторить' }));
    await tabs();
    expect(screen.getByRole('button', { name: /Север/ })).toBeVisible();
    expect(routes()).toEqual(['session', 'hub', 'hub']);
  });

  /*
    Задача 9: «Удалить мои данные» в «Профиле» — служба стёрла человека и отозвала сессии, и Mini App больше нечего
    показать, кроме итога: экран «Данные удалены» с «Закрыть», который закрывает Mini App (а не ведёт в хаб — его
    сессии больше нет).
  */
  const me = () =>
    json({
      name: 'Иван Петров',
      username: 'ivan',
      avatar: null,
      avatarOwn: false,
      cordNo: '#CORD-51971',
      invisible: false,
    });
  const openProfile = async () => {
    const tg = await openHub();
    reply('me', me);
    fireEvent.click(within(await tabs()).getByRole('button', { name: 'Профиль' }));
    await screen.findByRole('heading', { name: 'Иван Петров' });
    return tg;
  };

  it('«Удалить мои данные» подтверждено — DELETE, экран «Данные удалены»; «Закрыть» закрывает Mini App', async () => {
    const tg = await openProfile();
    reply('me', () => new Response(null, { status: 204 }));
    fireEvent.click(screen.getByRole('button', { name: 'Удалить мои данные' }));
    const dialog = await screen.findByRole('dialog', { name: 'Удалить мои данные?' });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Удалить мои данные' }));
    expect(await screen.findByRole('heading', { name: 'Данные удалены' })).toBeVisible();
    expect(screen.getByText('Когда вы откроете Cord снова, он начнёт с чистого листа.')).toBeVisible();
    expect(screen.queryByRole('navigation', { name: 'Разделы Cord' })).toBeNull();
    const erase = asked.find((request) => request.method === 'DELETE')!;
    expect(erase.route).toBe('me');
    expect(erase.headers.Authorization).toBe('Session hub-token');
    // Кнопки «Назад» Telegram на итоге нет: возвращаться некуда.
    expect(tg.calls.at(-1)).not.toBe('back:show');
    fireEvent.click(screen.getByRole('button', { name: 'Закрыть' }));
    expect(tg.calls).toContain('close');
    // После удаления к службе больше никто не ходит: ни опрос хаба, ни профиль.
    const after = asked.length;
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 50));
    });
    expect(asked).toHaveLength(after);
  });

  /*
    Ruling 27(4): работы кончились, пока был открыт экран места из хаба, — экран «Технические работы закончились» даёт
    дорогу назад в хаб: «Назад» Telegram и «Закрыть», а не только «Войти во встречу».
  */
  describe('после технических работ', () => {
    afterEach(() => {
      act(() => maintenance.set(null));
    });

    const overWorks = () => {
      act(() => maintenance.set({ endsAt: null, expiresAt: Date.now() + 600_000, endedMeeting: false }));
      expect(screen.getByRole('heading', { name: 'Идут технические работы' })).toBeVisible();
      act(() => maintenance.set(null));
    };

    it('место из хаба: «Закрыть» и «Назад» Telegram возвращают в хаб', async () => {
      const tg = await openHub();
      reply('place', () => atPlace({ meeting: null }));
      fireEvent.click(screen.getByRole('button', { name: /Север/ }));
      expect(await screen.findByRole('heading', { name: 'Встречи пока нет' })).toBeVisible();
      overWorks();
      expect(
        await screen.findByRole('heading', { name: 'Технические работы закончились. Можно входить' }),
      ).toBeVisible();
      expect(screen.getByRole('button', { name: 'Войти во встречу' })).toBeVisible();
      await waitFor(() => expect(tg.calls.at(-1)).toBe('back:show'));
      tg.pressBack();
      await tabs();
      expect(tg.calls).not.toContain('close');

      reply('place', () => atPlace({ meeting: null }));
      fireEvent.click(screen.getByRole('button', { name: /Север/ }));
      expect(await screen.findByRole('heading', { name: 'Встречи пока нет' })).toBeVisible();
      overWorks();
      fireEvent.click(await screen.findByRole('button', { name: 'Закрыть' }));
      await tabs();
      expect(tg.calls).not.toContain('close');
    });

    it('дверь беседы — как было: только «Войти во встречу», без «Закрыть» и «Назад»', async () => {
      reply('session', () => json(session({ meeting: null })));
      const tg = shell();
      render(<TelegramApp shell={tg} />);
      expect(await screen.findByRole('heading', { name: 'Встречи пока нет' })).toBeVisible();
      overWorks();
      expect(
        await screen.findByRole('heading', { name: 'Технические работы закончились. Можно входить' }),
      ).toBeVisible();
      expect(screen.queryByRole('button', { name: 'Закрыть' })).toBeNull();
      expect(tg.calls).not.toContain('back:show');
    });

    it('после «Удалить мои данные» работы не возвращают на «Войти во встречу»', async () => {
      await openProfile();
      reply('me', () => new Response(null, { status: 204 }));
      fireEvent.click(screen.getByRole('button', { name: 'Удалить мои данные' }));
      const dialog = await screen.findByRole('dialog', { name: 'Удалить мои данные?' });
      fireEvent.click(within(dialog).getByRole('button', { name: 'Удалить мои данные' }));
      await screen.findByRole('heading', { name: 'Данные удалены' });
      overWorks();
      expect(await screen.findByRole('heading', { name: 'Данные удалены' })).toBeVisible();
    });
  });
});

describe('Mini App: отказы — экранами, не алертами', () => {
  /*
    У отказа службы заголовок и пояснение — пара из каталога приложения: пояснение говорит, что делать дальше, а не
    повторяет заголовок, и написано законченной фразой, как прочие экраны Mini App. Фраза службы (`detail`) — для
    журнала и реестра ошибок; на экране она только у отказов, которых Mini App не знает (ядро, сеть).
  */
  const cases: [code: string, status: number, title: string, body: string, action: string][] = [
    [
      'TG_INIT_DATA',
      401,
      'Вход не подтверждён',
      'Telegram не подтвердил, что Cord открыли вы. Закройте его и откройте снова кнопкой в беседе.',
      'Закрыть',
    ],
    [
      'TG_NOT_MEMBER',
      403,
      'Только для участников беседы',
      'Вступите в беседу — и та же кнопка откроет встречу.',
      'Закрыть',
    ],
    [
      'TG_PLACE_UNKNOWN',
      404,
      'Беседа не найдена',
      'Кнопка, которой открыли Cord, устарела. Откройте его заново кнопкой в беседе.',
      'Закрыть',
    ],
    [
      'TG_PLACE_GONE',
      410,
      'Cord больше не в этой беседе',
      'Вернуть его может администратор беседы — тогда в ней появится новая кнопка.',
      'Закрыть',
    ],
    [
      'TG_BOT_NOT_ADMIN',
      403,
      'Cord не видит участников беседы',
      'Попросите администратора беседы сделать Cord администратором и обновите экран.',
      'Обновить',
    ],
    ['TG_RATE_LIMIT', 429, 'Слишком много попыток', 'Подождите немного и повторите.', 'Повторить'],
    [
      'TG_OFF',
      503,
      'Cord в Telegram не отвечает',
      'Повторите через минуту — если не поможет, загляните позже.',
      'Повторить',
    ],
  ];
  it.each(cases)('%s (%i) при открытии — «%s»', async (code, status, title, body, action) => {
    reply('session', () => refusal(code, status, 'Текст службы'));
    const tg = shell();
    render(<TelegramApp shell={tg} />);
    expect(await screen.findByRole('heading', { name: title })).toBeVisible();
    expect(screen.getByText(body)).toBeVisible();
    expect(screen.queryByText('Текст службы')).toBeNull();
    expect(screen.getByRole('button', { name: action })).toBeVisible();
    expect(tg.calls).toContain('haptic:error');
  });

  it('на всех языках у отказа службы заголовок и пояснение разные, пояснение — законченная фраза', () => {
    const catalogs = import.meta.glob<{ telegram: { refused: Record<string, unknown> } }>(
      '../i18n/locales/*.json',
      { eager: true, import: 'default' },
    );
    expect(Object.keys(catalogs)).toHaveLength(8);
    for (const [file, catalog] of Object.entries(catalogs))
      for (const code of [
        'TG_INIT_DATA',
        'TG_SESSION',
        'TG_NOT_MEMBER',
        'TG_NOT_ADMIN',
        'TG_BOT_NOT_ADMIN',
        'TG_PLACE_UNKNOWN',
        'TG_PLACE_GONE',
        'TG_NO_MEETING',
        'TG_MEETING_GONE',
        'TG_ALREADY_BOUND',
        'TG_RATE_LIMIT',
        'TG_OFF',
        'TG_CODE_INVALID',
        'TG_CODE_EXPIRED',
      ]) {
        const { title, body } = catalog.telegram.refused[code] as { title: string; body: string };
        const where = `${file} ${code}`;
        expect(title, where).toBeTruthy();
        expect(title, where).not.toMatch(/[.。]$/);
        expect(body, where).toMatch(/[.。]$/);
        expect(body.toLowerCase(), where).not.toContain(title.toLowerCase());
      }
  });

  it('«Обновить» после «Cord не видит участников беседы» — снова к службе: Cord уже администратор, встреча открыта', async () => {
    reply('session', () => refusal('TG_BOT_NOT_ADMIN', 403));
    reply('session', () => json(session()));
    reply('enter', () => json(admission()));
    render(<TelegramApp shell={shell()} />);
    expect(await screen.findByRole('heading', { name: 'Cord не видит участников беседы' })).toBeVisible();
    fireEvent.click(screen.getByRole('button', { name: 'Обновить' }));
    await screen.findByText(`встреча ${ROOM}`);
    expect(routes()).toEqual(['session', 'session', 'enter']);
  });

  it('TG_BOT_NOT_ADMIN при входе (сессия есть) — тот же экран; «Обновить» — по сессии', async () => {
    reply('session', () => json(session()));
    reply('enter', () => refusal('TG_BOT_NOT_ADMIN', 403));
    reply('place', () => json(session({ meeting: null })));
    render(<TelegramApp shell={shell()} />);
    expect(await screen.findByRole('heading', { name: 'Cord не видит участников беседы' })).toBeVisible();
    fireEvent.click(screen.getByRole('button', { name: 'Обновить' }));
    expect(await screen.findByRole('heading', { name: 'Встречи пока нет' })).toBeVisible();
    expect(routes()).toEqual(['session', 'enter', 'place']);
  });

  it('повтор после «Слишком много попыток» снова спрашивает службу', async () => {
    reply('session', () => refusal('TG_RATE_LIMIT', 429));
    reply('session', () => json(session()));
    reply('enter', () => json(admission()));
    render(<TelegramApp shell={shell()} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Повторить' }));
    await screen.findByText(`встреча ${ROOM}`);
  });

  it('SERVERS_FULL — экран ждёт места и пробует сам, дрогнув один раз (Р-167)', async () => {
    reply('session', () => json(session()));
    reply('enter', () => refusal('SERVERS_FULL', 503));
    reply('enter', () => refusal('SERVERS_FULL', 503));
    reply('enter', () => json(admission()));
    const tg = shell();
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      render(<TelegramApp shell={tg} />);
      expect(await screen.findByRole('heading', { name: 'Все серверы сейчас заняты' })).toBeVisible();
      fireEvent.click(screen.getByRole('button', { name: 'Попробовать сейчас' }));
      expect(screen.getByRole('button', { name: 'Закрыть' })).toBeDisabled();
      await waitFor(() => expect(screen.getByRole('button', { name: 'Закрыть' })).toBeEnabled());
      expect(tg.calls.filter((call) => call === 'haptic:error')).toHaveLength(1);
      await act(() => vi.advanceTimersByTimeAsync(46_000));
      await screen.findByText(`встреча ${ROOM}`);
      expect(routes()).toEqual(['session', 'enter', 'enter', 'enter']);
    } finally {
      vi.useRealTimers();
    }
  });

  const atEnter: [code: string, status: number, title: string, body: string, action: string][] = [
    [
      'TG_NO_MEETING',
      404,
      'Встречи уже нет',
      'Её сняли с беседы. Обновите экран — администратор может создать новую.',
      'Обновить',
    ],
    [
      'TG_MEETING_GONE',
      410,
      'Встречу удалили',
      'Обновите экран — администратор беседы может создать новую.',
      'Обновить',
    ],
    [
      'TG_NOT_MEMBER',
      403,
      'Только для участников беседы',
      'Вступите в беседу — и та же кнопка откроет встречу.',
      'Закрыть',
    ],
    // Отказ ядра, которого Mini App не знает, — общий заголовок и слова самого отказа.
    ['ROOM_FULL', 409, 'Не удалось войти во встречу', 'Текст отказа', 'Повторить'],
  ];
  it.each(atEnter)('%s (%i) при входе — «%s»', async (code, status, title, body, action) => {
    reply('session', () => json(session()));
    reply('enter', () => refusal(code, status, 'Текст отказа'));
    render(<TelegramApp shell={shell()} />);
    expect(await screen.findByRole('heading', { name: title })).toBeVisible();
    expect(screen.getByText(body)).toBeVisible();
    expect(screen.getByRole('button', { name: action })).toBeVisible();
    expect(fake.meetings).toHaveLength(0);
  });

  it('«Обновить» после удалённой встречи — заново к службе: админ видит «Создать встречу»', async () => {
    reply('session', () => json(session({ role: 'admin' })));
    reply('enter', () => refusal('TG_MEETING_GONE', 410));
    reply('place', () => json(session({ role: 'admin', meeting: null })));
    render(<TelegramApp shell={shell()} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Обновить' }));
    expect(await screen.findByRole('button', { name: 'Создать встречу' })).toBeVisible();
  });

  it('встречу уже создал другой админ (TG_ALREADY_BOUND) — «Войти во встречу» входит в неё', async () => {
    reply('session', () => json(session({ role: 'admin', meeting: null })));
    reply('create', () => refusal('TG_ALREADY_BOUND', 409));
    reply('place', () => json(session({ role: 'admin' })));
    reply('enter', () => json(admission()));
    render(<TelegramApp shell={shell()} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Создать встречу' }));
    expect(await screen.findByRole('heading', { name: 'Встречу уже создали' })).toBeVisible();
    fireEvent.click(screen.getByRole('button', { name: 'Войти во встречу' }));
    await screen.findByText(`встреча ${ROOM}`);
    expect(routes()).toEqual(['session', 'create', 'place', 'enter']);
  });

  it('уже в другой встрече — «Выйти оттуда и войти сюда» повторяет вход с leave', async () => {
    reply('session', () => json(session()));
    reply('enter', () =>
      refusal('ALREADY_IN_MEETING', 409, 'Вы уже во встрече «Вечер»', { roomId: OTHER, title: 'Вечер' }),
    );
    reply('enter', () => json(admission()));
    render(<TelegramApp shell={shell()} />);
    expect(await screen.findByRole('heading', { name: 'Вы уже во встрече «Вечер»' })).toBeVisible();
    fireEvent.click(screen.getByRole('button', { name: 'Выйти оттуда и войти сюда' }));
    await screen.findByText(`встреча ${ROOM}`);
    expect(asked.at(-1)).toMatchObject({ route: 'enter', body: { leave: OTHER } });
    noDeviceProfile();
  });

  it('создание при другой встрече — тот же выбор, и создание уходит с leave', async () => {
    reply('session', () => json(session({ role: 'admin', meeting: null })));
    reply('create', () =>
      refusal('ALREADY_IN_MEETING', 409, 'Вы уже во встрече', { roomId: OTHER, title: 'Вечер' }),
    );
    reply('create', () => json(admission()));
    render(<TelegramApp shell={shell()} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Создать встречу' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Выйти оттуда и войти сюда' }));
    await screen.findByText(`встреча ${ROOM}`);
    expect(asked.at(-1)!.route).toBe('create');
    expect(asked.at(-1)!.body).toEqual({ leave: OTHER });
  });
});

/*
  Кружок места (шаг 4а) — как у самого Telegram: фото беседы, а у темы ещё и её эмодзи на «4 часа» кружка. Картинки
  служба отдаёт со своего домена (`/api/v1/telegram/media/<ключ>`) или не отдаёт вовсе (`null`); не загрузилась —
  буква, как без картинки. Чужой адрес не рисуется (`avatarSource`).
*/
/*
  Шаг 4б, задача 7: привязать существующую встречу. Админ места без встречи — «Создать встречу» или «Привязать
  существующую»: код из Cord руками (как введён) или QR сканером Telegram (на телефоне; длинный код из ссылки, `qr`).
  Отказы кода — на экране ввода; у места уже есть встреча — «Открыть её». Во встрече беседы — лист «Встреча беседы»:
  отвязка выводит на экран места, «Сменить встречу» — та же отвязка с `replace`, «Темы» — новая тема со встречей тремя
  запросами. Запуск по длинному коду (камера телефона) — выбор беседы, тема, привязка способом `camera`.
*/
const LONG = 'kAAAAAAAAAAAAAAAAAAAAAA';
const QR = `https://t.me/cord_online_bot?startapp=${LONG}&mode=fullscreen`;
const TOPIC = 'pTTTTTTTTTTTTTTTTTTTTTT';
const CHAT = 'pCCCCCCCCCCCCCCCCCCCCCC';
const sheetAnswer = (extra: Record<string, unknown> = {}) => ({
  roomId: ROOM,
  title: 'Север',
  method: 'code',
  boundAt: '2026-12-13T11:00:00Z',
  boundBy: { name: 'Иван', username: 'ivan' },
  door: 'pinned',
  canPin: true,
  canTopics: true,
  forum: true,
  ...extra,
});
const bodies = (route: Route) =>
  asked.filter((request) => request.route === route).map((request) => request.body);

/** Админ без встречи — на экране кода. */
async function toRedeem(tg = shell()) {
  reply('session', () => json(session({ role: 'admin', meeting: null })));
  render(<TelegramApp shell={tg} />);
  fireEvent.click(await screen.findByRole('button', { name: 'Привязать существующую' }));
  await screen.findByRole('heading', { name: 'Привязать существующую встречу' });
  return tg;
}

/** Админ во встрече беседы с открытым листом «Встреча беседы». */
async function openSheet(answer = sheetAnswer(), role = 'admin') {
  reply('session', () => json(session({ role })));
  reply('enter', () => json(admission()));
  reply('sheet', () => json(answer));
  render(<TelegramApp shell={shell()} />);
  await screen.findByText(`встреча ${ROOM}`);
  const place = fake.meetings[0]!.context!.place!;
  expect(place.role).toBe(role);
  act(() => place.open());
  return screen.findByRole('dialog', { name: 'Встреча беседы' });
}

describe('Mini App: привязать существующую встречу (шаг 4б)', () => {
  it('участник — прежний экран: «Встречи пока нет», привязки нет', async () => {
    reply('session', () => json(session({ meeting: null })));
    render(<TelegramApp shell={shell()} />);
    expect(await screen.findByRole('heading', { name: 'Встречи пока нет' })).toBeVisible();
    expect(screen.queryByRole('button', { name: 'Привязать существующую' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Как это работает' })).toBeNull();
  });

  it('короткий код в любом регистре уходит как введён; успех — сразу вход', async () => {
    await toRedeem();
    const field = screen.getByRole('textbox', { name: 'Код из Cord' });
    const submit = screen.getByRole('button', { name: 'Привязать' });
    expect(submit).toBeDisabled();
    fireEvent.change(field, { target: { value: 'k7m4qX9p' } });
    expect(field).toHaveValue('k7m4-qX9p');
    reply('redeem', () => json({ meeting: { roomId: ROOM, title: 'Север' } }));
    reply('enter', () => json(admission()));
    fireEvent.click(submit);
    await screen.findByText(`встреча ${ROOM}`);
    expect(routes()).toEqual(['session', 'redeem', 'enter']);
    expect(bodies('redeem')).toEqual([{ code: 'k7m4-qX9p' }]);
    expect(asked[1]!.headers.Authorization).toBe('Session session-token');
  });

  it('длинный код берётся из QR-ссылки (сканер Telegram), способ — qr; чужой QR сканер пропускает', async () => {
    const tg = shell();
    let accept: (qr: string) => boolean = () => false;
    tg.scanQr = vi.fn(async (_text: string, take?: (qr: string) => boolean) => {
      accept = take!;
      return QR;
    });
    await toRedeem(tg);
    reply('redeem', () => json({ meeting: { roomId: ROOM, title: 'Север' } }));
    reply('enter', () => json(admission()));
    fireEvent.click(screen.getByRole('button', { name: 'Сканировать QR' }));
    await screen.findByText(`встреча ${ROOM}`);
    expect(tg.scanQr).toHaveBeenCalledWith('Наведите камеру на QR-код в Cord', expect.any(Function));
    expect(bodies('redeem')).toEqual([{ code: LONG, via: 'qr' }]);
    expect(accept(QR)).toBe(true);
    expect(accept('https://example.com/?startapp=чужой')).toBe(false);
    expect(accept('просто текст')).toBe(false);
  });

  it('TG_CODE_INVALID остаётся на экране ввода с текстом; код в поле не пропадает', async () => {
    const tg = await toRedeem();
    fireEvent.change(screen.getByRole('textbox', { name: 'Код из Cord' }), { target: { value: 'K7M4QX9P' } });
    reply('redeem', () =>
      refusal('TG_CODE_INVALID', 404, 'Код не подошёл. Проверьте его или получите новый в Cord'),
    );
    fireEvent.click(screen.getByRole('button', { name: 'Привязать' }));
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'Код не подошёл. Проверьте его или получите новый в Cord',
    );
    expect(screen.getByRole('heading', { name: 'Привязать существующую встречу' })).toBeVisible();
    expect(screen.getByRole('textbox', { name: 'Код из Cord' })).toHaveValue('K7M4-QX9P');
    expect(screen.getByRole('textbox', { name: 'Код из Cord' })).toHaveAttribute('aria-invalid', 'true');
    expect(tg.calls).toContain('haptic:error');
    expect(routes()).toEqual(['session', 'redeem']);
  });

  it('на ПК сканера нет — только поле кода; «Назад» — к выбору', async () => {
    await toRedeem({ ...shell(), platform: 'tdesktop' });
    expect(screen.queryByRole('button', { name: 'Сканировать QR' })).toBeNull();
    expect(screen.getByRole('textbox', { name: 'Код из Cord' })).toBeVisible();
    fireEvent.click(screen.getByRole('button', { name: 'Назад' }));
    expect(await screen.findByRole('button', { name: 'Привязать существующую' })).toBeVisible();
  });

  it('«Назад» Telegram с экрана кода — к выбору «Создать» или «Привязать»', async () => {
    const tg = await toRedeem();
    tg.pressBack();
    expect(await screen.findByRole('button', { name: 'Создать встречу' })).toBeVisible();
  });

  it('TG_ALREADY_BOUND (второй админ успел раньше) — «У темы уже есть встреча» и «Открыть её»', async () => {
    await toRedeem();
    fireEvent.change(screen.getByRole('textbox', { name: 'Код из Cord' }), { target: { value: 'K7M4QX9P' } });
    reply('redeem', () => refusal('TG_ALREADY_BOUND', 409, 'У этой беседы уже есть встреча'));
    fireEvent.click(screen.getByRole('button', { name: 'Привязать' }));
    expect(await screen.findByRole('heading', { name: 'У темы уже есть встреча' })).toBeVisible();
    reply('enter', () => json(admission()));
    fireEvent.click(screen.getByRole('button', { name: 'Открыть её' }));
    await screen.findByText(`встреча ${ROOM}`);
    expect(routes()).toEqual(['session', 'redeem', 'enter']);
  });

  it('не админ больше (TG_NOT_ADMIN) — экран отказа, а не строка под полем', async () => {
    await toRedeem();
    fireEvent.change(screen.getByRole('textbox', { name: 'Код из Cord' }), { target: { value: 'K7M4QX9P' } });
    reply('redeem', () => refusal('TG_NOT_ADMIN', 403));
    fireEvent.click(screen.getByRole('button', { name: 'Привязать' }));
    expect(await screen.findByRole('heading', { name: 'Нужны права администратора' })).toBeVisible();
  });
});

describe('Mini App: лист «Встреча беседы» (шаг 4б)', () => {
  it('админу — кто и когда привязал и действия; Cord не может закреплять — предупреждение', async () => {
    const sheet = await openSheet(sheetAnswer({ canPin: false, door: 'lost' }));
    expect(await within(sheet).findByText('Привязано: Иван (@ivan), 13 декабря')).toBeVisible();
    for (const name of ['Темы', 'Вернуть кнопку в беседу', 'Сменить встречу', 'Отвязать'])
      expect(within(sheet).getByRole('button', { name })).toBeVisible();
    expect(
      within(sheet).getByText('Cord не может закрепить кнопку: сделайте его администратором беседы'),
    ).toBeVisible();
    expect(within(sheet).getByText('Кнопку в беседе удалили')).toBeVisible();
    // Ruling 7: снять «Это я» изнутри Telegram нельзя — и предлагать нечего.
    expect(within(sheet).queryByRole('button', { name: /организатором/ })).toBeNull();
    expect(asked.find((request) => request.route === 'sheet')!.headers.Authorization).toBe(
      'Session session-token',
    );
  });

  it('«Отвязать» после подтверждения ведёт на экран места', async () => {
    const sheet = await openSheet();
    fireEvent.click(await within(sheet).findByRole('button', { name: 'Отвязать' }));
    expect(within(sheet).getByRole('heading', { name: 'Отвязать встречу от темы «Север»?' })).toBeVisible();
    expect(routes()).not.toContain('unbind');
    reply('unbind', () => new Response(null, { status: 204 }));
    reply('place', () => json(session({ role: 'admin', meeting: null })));
    fireEvent.click(within(sheet).getByRole('button', { name: 'Отвязать' }));
    await waitFor(() => expect(fake.meetings[0]!.left).toBe(1));
    act(() => fake.leaving.done());
    expect(await screen.findByRole('heading', { name: 'У темы «Север» пока нет встречи' })).toBeVisible();
    expect(screen.getByRole('button', { name: 'Привязать существующую' })).toBeVisible();
    const unbind = asked.find((request) => request.route === 'unbind')!;
    expect(unbind.method).toBe('DELETE');
    expect(unbind.url).toBe('/api/v1/telegram/app/places/current/meeting');
    expect(fake.meetings[0]!.disposed).toBe(true);
  });

  it('отвязка при открытой панели встречи не оставляет мёртвую «Назад» Telegram', async () => {
    // Итоговая проверка 4б-1: лист закрылся — «Назад» возвращалась к панели встречи, которой уже нет.
    const tg = shell();
    reply('session', () => json(session({ role: 'admin' })));
    reply('enter', () => json(admission()));
    reply('sheet', () => json(sheetAnswer()));
    render(<TelegramApp shell={tg} />);
    await screen.findByText(`встреча ${ROOM}`);
    fireEvent.click(screen.getByText('панель'));
    await waitFor(() => expect(tg.calls.at(-1)).toBe('back:show'));
    act(() => fake.meetings[0]!.context!.place!.open());
    const sheet = await screen.findByRole('dialog', { name: 'Встреча беседы' });
    fireEvent.click(await within(sheet).findByRole('button', { name: 'Отвязать' }));
    reply('unbind', () => new Response(null, { status: 204 }));
    reply('place', () => json(session({ role: 'admin', meeting: null })));
    fireEvent.click(within(sheet).getByRole('button', { name: 'Отвязать' }));
    await waitFor(() => expect(fake.meetings[0]!.left).toBe(1));
    act(() => fake.leaving.done());
    expect(await screen.findByRole('heading', { name: 'У темы «Север» пока нет встречи' })).toBeVisible();
    await waitFor(() => expect(tg.calls.at(-1)).toBe('back:hide'));
    expect(() => tg.pressBack()).toThrow('кнопки «Назад» нет');
  });

  it('«Сменить встречу» шлёт replace', async () => {
    const sheet = await openSheet();
    fireEvent.click(await within(sheet).findByRole('button', { name: 'Сменить встречу' }));
    expect(within(sheet).getByRole('heading', { name: 'Сменить встречу темы «Север»?' })).toBeVisible();
    reply('unbind', () => new Response(null, { status: 204 }));
    reply('place', () => json(session({ role: 'admin', meeting: null })));
    fireEvent.click(within(sheet).getByRole('button', { name: 'Сменить встречу' }));
    await waitFor(() => expect(fake.meetings[0]!.left).toBe(1));
    act(() => fake.leaving.done());
    await screen.findByRole('button', { name: 'Привязать существующую' });
    const unbind = asked.find((request) => request.route === 'unbind')!;
    expect(unbind.url).toBe('/api/v1/telegram/app/places/current/meeting?replace=1');
    expect(unbind.method).toBe('DELETE');
  });

  it('новая тема — три запроса по порядку: тема, сессия её места, встреча (с выходом из этой)', async () => {
    const sheet = await openSheet();
    reply('topics', () =>
      json({
        general: { place: 'pAAAA', meeting: { roomId: ROOM, title: 'ДОТА' } },
        topics: [{ place: TOPIC, name: 'Юг', emoji: null, color: 0x6fb9f0, closed: false, meeting: null }],
      }),
    );
    fireEvent.click(await within(sheet).findByRole('button', { name: 'Темы' }));
    expect(await within(sheet).findByRole('button', { name: 'Создать встречу: Юг' })).toBeVisible();
    expect(within(sheet).getByText('Вся беседа')).toBeVisible();
    fireEvent.click(within(sheet).getByRole('button', { name: 'Новая тема со встречей' }));
    fireEvent.change(within(sheet).getByRole('textbox', { name: 'Название темы' }), {
      target: { value: 'Запад' },
    });
    const westPlace = { ...place, id: 'pWWWWWWWWWWWWWWWWWWWWWW', topicName: 'Запад' };
    reply('topic', () => json({ place: westPlace }));
    reply('place', () =>
      json(session({ session: 'west-token', role: 'admin', meeting: null, place: westPlace })),
    );
    reply('create', () => json(admission(OTHER)));
    fireEvent.click(within(sheet).getByRole('button', { name: 'Создать тему и встречу' }));
    await screen.findByText(`встреча ${OTHER}`);
    const order = asked.filter((request) => ['topic', 'place', 'create'].includes(request.route));
    expect(order.map((request) => request.route)).toEqual(['topic', 'place', 'create']);
    expect(order[0]!.body).toEqual({ name: 'Запад' });
    expect(order[1]!.body).toEqual({ place: westPlace.id });
    expect(order[1]!.headers.Authorization).toBe('Session session-token');
    expect(order[2]!.headers.Authorization).toBe('Session west-token');
    expect(order[2]!.body).toEqual({ leave: ROOM });
    expect(fake.meetings[0]!.disposed).toBe(true);
  });

  it('«Вернуть кнопку в беседу» — POST app/door и «Кнопка возвращена»', async () => {
    const sheet = await openSheet(sheetAnswer({ door: 'lost' }));
    reply('door', () => new Response(null, { status: 204 }));
    reply('sheet', () => json(sheetAnswer()));
    fireEvent.click(await within(sheet).findByRole('button', { name: 'Вернуть кнопку в беседу' }));
    expect(await within(sheet).findByText('Кнопка возвращена')).toBeVisible();
    await waitFor(() => expect(within(sheet).queryByText('Кнопку в беседе удалили')).toBeNull());
  });
});

describe('Mini App: запуск по коду из камеры (шаг 4б)', () => {
  const codeShell = (requestChat: (button: string) => Promise<boolean>) => ({
    ...shell(),
    initData: `auth_date=1&hash=x&start_param=${LONG}`,
    requestChat: vi.fn(requestChat),
  });
  const linked = (link: { title: string } | null) =>
    json(session({ place: null, role: null, meeting: null, hub: true, link }));

  it('выбор беседы → тема → redeem с camera и вход', async () => {
    const tg = codeShell(async () => true);
    reply('session', () => linked({ title: 'Планёрка' }));
    render(<TelegramApp shell={tg} />);
    expect(await screen.findByRole('heading', { name: 'Куда привязать встречу «Планёрка»?' })).toBeVisible();
    reply('choose', () => json({ button: 'btn-1', request: 7 }));
    reply('chosen', () => json({ state: 'ready', place: CHAT, forum: true }));
    reply('place', () =>
      json(session({ session: 'chat-token', role: 'admin', meeting: null, place: { ...place, id: CHAT } })),
    );
    reply('topics', () =>
      json({
        general: { place: CHAT, meeting: null },
        topics: [
          { place: TOPIC, name: 'Север', emoji: null, color: 0xffd67e, closed: false, meeting: null },
          {
            place: 'pBUSYBUSYBUSYBUSYBUSYBU',
            name: 'Занято',
            emoji: null,
            color: 0,
            closed: false,
            meeting: { roomId: OTHER, title: 'Занято' },
          },
        ],
      }),
    );
    fireEvent.click(screen.getByRole('button', { name: 'Выбрать беседу' }));
    // Тема со встречей — не выбрать: второй встречи у места не бывает.
    expect(await screen.findByRole('button', { name: /Занято/ })).toBeDisabled();
    reply('place', () =>
      json(session({ session: 'topic-token', role: 'admin', meeting: null, place: { ...place, id: TOPIC } })),
    );
    reply('redeem', () => json({ meeting: { roomId: ROOM, title: 'Север' } }));
    reply('enter', () => json(admission()));
    fireEvent.click(screen.getByRole('button', { name: /^Север/ }));
    await screen.findByText(`встреча ${ROOM}`);
    expect(tg.requestChat).toHaveBeenCalledWith('btn-1');
    expect(routes()).toEqual(['session', 'choose', 'chosen', 'place', 'topics', 'place', 'redeem', 'enter']);
    expect(bodies('chosen')).toEqual([{ request: 7 }]);
    expect(bodies('place')).toEqual([{ place: CHAT }, { place: TOPIC }]);
    expect(bodies('redeem')).toEqual([{ code: LONG, via: 'camera' }]);
    const redeem = asked.find((request) => request.route === 'redeem')!;
    expect(redeem.headers.Authorization).toBe('Session topic-token');
  });

  it('requestChat не умеет — подсказка открыть беседу', async () => {
    const tg = codeShell(async () => false);
    reply('session', () => linked({ title: 'Планёрка' }));
    reply('choose', () => json({ button: 'btn-1', request: 7 }));
    render(<TelegramApp shell={tg} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Выбрать беседу' }));
    expect(
      await screen.findByRole('heading', { name: 'Откройте беседу и нажмите «Открыть Cord» там' }),
    ).toBeVisible();
    // Имя кнопки — то же, что у кнопки экрана места и во втором шаге панели Cord.
    expect(screen.getByText(/^Затем\s— «Привязать существующую» и QR-код из Cord\.$/)).toBeVisible();
    expect(routes()).toEqual(['session', 'choose']);
  });

  it('код не подошёл (link: null) — «Код не подошёл», «Закрыть» — в хаб', async () => {
    reply('session', () => linked(null));
    reply('place', () => json(session({ place: null, role: null, meeting: null, hub: true })));
    reply('hub', () => json({ live: [], places: [], friends: [] }));
    render(<TelegramApp shell={codeShell(async () => true)} />);
    expect(await screen.findByRole('heading', { name: 'Код не подошёл' })).toBeVisible();
    expect(screen.getByText('Проверьте его или получите новый в Cord.')).toBeVisible();
    fireEvent.click(screen.getByRole('button', { name: 'Закрыть' }));
    expect(await screen.findByRole('navigation', { name: 'Разделы Cord' })).toBeVisible();
  });
});

describe('Mini App: кружок места с картинкой', () => {
  const PICTURE = '/api/v1/telegram/media/Chat0aaaaaaaaaaaaaaaaa';
  const EMOJI = '/api/v1/telegram/media/Emoj0aaaaaaaaaaaaaaaaa';
  const mark = () => document.querySelector('.tg-place__mark')!;
  // Память неудавшихся картинок — одна на страницу (Ruling 4): сеть «вернулась» — следующий тест начинает с чистой.
  afterEach(() => act(() => void window.dispatchEvent(new Event('online'))));
  const open = async (extra: Record<string, unknown>) => {
    reply('session', () => json(session({ role: 'admin', meeting: null, place: { ...place, ...extra } })));
    render(<TelegramApp shell={shell()} />);
    await screen.findByRole('button', { name: 'Создать встречу' });
  };

  it('фото беседы — картинкой в кружке, эмодзи темы — значком на нём', async () => {
    await open({ picture: PICTURE, emoji: EMOJI });
    const picture = mark().querySelector('img.tg-place__picture');
    expect(picture).toHaveAttribute('src', PICTURE);
    expect(picture).toHaveAttribute('alt', '');
    expect(mark()).not.toHaveTextContent('С');
    const badge = mark().querySelector('.tg-place__emoji img');
    expect(badge).toHaveAttribute('src', EMOJI);
    // Кружок — рисунок места: имя и беседа сказаны текстом рядом, читалке картинки не нужны.
    expect(mark()).toHaveAttribute('aria-hidden', 'true');
  });

  it('без картинки и эмодзи — буква, без значка', async () => {
    await open({ picture: null, emoji: null });
    expect(mark()).toHaveTextContent('С');
    expect(mark().querySelector('img')).toBeNull();
    expect(mark().querySelector('.tg-place__emoji')).toBeNull();
  });

  it('служба старше шага 4а (полей нет) — буква', async () => {
    await open({});
    expect(mark()).toHaveTextContent('С');
    expect(mark().querySelector('img')).toBeNull();
  });

  it('эмодзи без фото — буква и значок', async () => {
    await open({ picture: null, emoji: EMOJI });
    expect(mark()).toHaveTextContent('С');
    expect(mark().querySelector('img.tg-place__picture')).toBeNull();
    expect(mark().querySelector('.tg-place__emoji img')).toHaveAttribute('src', EMOJI);
  });

  it('фото не загрузилось (служба недоступна, картинку вычистили) — буква; эмодзи не загрузилось — без значка', async () => {
    await open({ picture: PICTURE, emoji: EMOJI });
    fireEvent.error(mark().querySelector('img.tg-place__picture')!);
    expect(mark()).toHaveTextContent('С');
    expect(mark().querySelector('img.tg-place__picture')).toBeNull();
    fireEvent.error(mark().querySelector('.tg-place__emoji img')!);
    expect(mark().querySelector('.tg-place__emoji')).toBeNull();
  });

  it('чужой адрес — не картинка: буква и без значка', async () => {
    await open({ picture: 'https://evil.example/x.jpg', emoji: '//evil.example/e.png' });
    expect(mark()).toHaveTextContent('С');
    expect(mark().querySelector('img')).toBeNull();
    expect(mark().querySelector('.tg-place__emoji')).toBeNull();
  });

  /*
    Шаг 5, задача 8: кружок места вынесен в `PlaceSign` — один на дверь и хаб. Дверь не меняется: та же разметка, что
    до выноса (снята с шага 4а), — кружок цветом кнопок Telegram, буква места, эмодзи темы значком.
  */
  it('экран места из двери рисует тот же кружок, что раньше, — значком на углу окошка с маскотом', async () => {
    await open({ picture: PICTURE, emoji: EMOJI });
    // Волна оформления (22.12.2026): кружок переехал на угол окошка, разметка его та же; под окошком — беседа темы.
    expect(document.querySelector('.tg-window__badge')!.innerHTML).toBe(
      '<span class="tg-place__mark" aria-hidden="true"><img class="tg-place__picture" alt="" ' +
        `src="${PICTURE}"><span class="tg-place__emoji"><img alt="" src="${EMOJI}"></span></span>`,
    );
    expect(document.querySelector('.tg-place')!.outerHTML).toBe(
      '<div class="tg-place"><span class="tg-place__chat">ДОТА</span></div>',
    );
    cleanup();
    await open({ picture: null, emoji: null });
    expect(document.querySelector('.tg-window__badge')!.innerHTML).toBe(
      '<span class="tg-place__mark" aria-hidden="true">С</span>',
    );
    // Маскот — рисунок: читалке о нём не говорится, место названо заголовком и беседой.
    const mascot = document.querySelector('.tg-window__mascot')!;
    expect(mascot).toHaveAttribute('alt', '');
    expect(mascot.closest('[aria-hidden="true"]')).not.toBeNull();
  });

  it('у участника без встречи — тот же кружок с фото', async () => {
    reply('session', () => json(session({ meeting: null, place: { ...place, picture: PICTURE } })));
    render(<TelegramApp shell={shell()} />);
    await screen.findByRole('heading', { name: 'Встречи пока нет' });
    expect(mark().querySelector('img.tg-place__picture')).toHaveAttribute('src', PICTURE);
  });
});

describe('Mini App: служба открыла не то (Р-194)', () => {
  /** Команды ядру: из какой встречи вышли. */
  const commands = () =>
    everything.filter(({ url }) => url.endsWith('/commands')).map(({ url }) => url.split('/').at(-2));

  it('место назвало одну встречу, а вход открыл другую — слова, а не встреча; «Повторить» спрашивает место заново', async () => {
    reply('session', () => json(session()));
    reply('place', () => json(session()));
    reply('enter', () => json(admission(OTHER)));
    reply('enter', () => json(admission()));
    const tg = shell();
    render(<TelegramApp shell={tg} />);
    expect(await screen.findByText(/^Сервер открыл не ту встречу/)).toBeVisible();
    expect(screen.getByRole('heading', { name: 'Не входите в эту встречу' })).toBeVisible();
    expect(fake.meetings).toHaveLength(0);
    expect(commands()).toEqual([OTHER]);
    expect(tg.calls).toContain('haptic:error');
    fireEvent.click(screen.getByRole('button', { name: 'Повторить' }));
    await screen.findByText(`встреча ${ROOM}`);
    expect(routes()).toEqual(['session', 'enter', 'place', 'enter']);
  });

  it('встречу здесь помнят зашифрованной, а служба назвала её открытой — внутрь не идём', async () => {
    const room = '33333333-2222-3333-4444-555555555555';
    rememberMode(room, 1);
    reply('session', () => json(session({ meeting: { roomId: room, title: 'ДОТА' } })));
    reply('enter', () => json(admission(room)));
    render(<TelegramApp shell={shell()} />);
    expect(await screen.findByText(/^Раньше эта встреча была зашифрованной/)).toBeVisible();
    expect(screen.getByRole('heading', { name: 'Не входите в эту встречу' })).toBeVisible();
    expect(fake.meetings).toHaveLength(0);
    expect(commands()).toEqual([room]);
  });

  it('ждали места, а беседу тем временем привязали к другой встрече — вход в неё обычный', async () => {
    reply('session', () => json(session()));
    reply('enter', () => refusal('SERVERS_FULL', 503));
    reply('enter', () => json(admission(OTHER)));
    render(<TelegramApp shell={shell()} />);
    fireEvent.click(await screen.findByRole('button', { name: /Попробовать/ }));
    expect(await screen.findByText(`встреча ${OTHER}`)).toBeInTheDocument();
  });
});

describe('Mini App: возврат во встречу', () => {
  it('после обрыва — снова через службу (`app/enter`), а не `RoomApi.rejoin` с профилем', async () => {
    reply('session', () => json(session()));
    reply('enter', () => json(admission()));
    reply('enter', () => json(admission()));
    render(<TelegramApp shell={shell()} />);
    await screen.findByText(`встреча ${ROOM}`);
    fireEvent.click(screen.getByText('вернуться'));
    await waitFor(() => expect(fake.meetings).toHaveLength(2));
    expect(fake.meetings[0]!.disposed).toBe(true);
    expect(fake.meetings[1]!.choices).toMatchObject({ micOn: false, cameraOn: false });
    expect(routes()).toEqual(['session', 'enter', 'enter']);
    expect(asked[2]!.headers.Authorization).toBe('Session session-token');
    noDeviceProfile();
  });

  it('«Закрыть» из встречи закрывает Mini App и снимает вопрос при закрытии', async () => {
    reply('session', () => json(session()));
    reply('enter', () => json(admission()));
    const tg = shell();
    render(<TelegramApp shell={tg} />);
    await screen.findByText(`встреча ${ROOM}`);
    fireEvent.click(screen.getByText('уйти'));
    expect(fake.meetings[0]!.disposed).toBe(true);
    expect(tg.calls).toEqual(expect.arrayContaining(['closing:false', 'close']));
  });

  it('«Выйти» закрывает Mini App только после ухода: WebView закрывается вместе с запросом', async () => {
    reply('session', () => json(session()));
    reply('enter', () => json(admission()));
    const tg = shell();
    render(<TelegramApp shell={tg} />);
    await screen.findByText(`встреча ${ROOM}`);
    fireEvent.click(screen.getByText('выйти'));
    expect(fake.meetings[0]!.left).toBe(1);
    // Пока ядро не ответило, окно открыто; а вопрос при закрытии уже снят — свайп не спросит «уйти?».
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(tg.calls).toContain('closing:false');
    expect(tg.calls).not.toContain('close');
    expect(fake.meetings[0]!.disposed).toBe(false);
    fake.leaving.done();
    await waitFor(() => expect(tg.calls).toContain('close'));
    expect(fake.meetings[0]!.disposed).toBe(true);
  });

  /*
    Тему встречи беседы ведёт Telegram (L2): переключили ночной режим посреди встречи — встреча следует за ним. Схему
    у корня пишет оболочка (`sdk.ts`, `applyTheme`) вместе с гаммой Cord; Mini App своё `data-theme` поверх не
    кладёт, а выбора темы у встречи беседы нет.
  */
  it('Telegram сменил тему посреди встречи — тема встречи следует', async () => {
    reply('session', () => json(session()));
    reply('enter', () => json(admission()));
    delete document.documentElement.dataset.theme;
    const tg = shell();
    const { unmount } = render(<TelegramApp shell={tg} />);
    await screen.findByText(`встреча ${ROOM}`);
    expect(screen.getByText('тема dark')).toBeInTheDocument();
    expect(screen.getByText('выбор темы: нет')).toBeInTheDocument();
    act(() => tg.repaint('light'));
    expect(screen.getByText('тема light')).toBeInTheDocument();
    act(() => tg.repaint('dark'));
    expect(screen.getByText('тема dark')).toBeInTheDocument();
    expect(document.documentElement.dataset.theme).toBeUndefined();
    unmount();
    expect(tg.listeners.size).toBe(0);
  });

  it('ядро молчит — Mini App закрывается по потолку в 1,5 с, а не висит', async () => {
    reply('session', () => json(session()));
    reply('enter', () => json(admission()));
    const tg = shell();
    render(<TelegramApp shell={tg} />);
    await screen.findByText(`встреча ${ROOM}`);
    vi.useFakeTimers();
    try {
      fireEvent.click(screen.getByText('выйти'));
      await vi.advanceTimersByTimeAsync(1499);
      expect(tg.calls).not.toContain('close');
      await vi.advanceTimersByTimeAsync(1);
      expect(tg.calls).toContain('close');
      expect(fake.meetings[0]!.disposed).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('Mini App вне Telegram', () => {
  afterEach(() => history.replaceState(null, '', '/'));

  it('объяснение и дорога в Cord, без запросов', () => {
    render(<TelegramApp shell={null} />);
    expect(screen.getByRole('heading', { name: 'Откройте Cord из Telegram' })).toBeVisible();
    // Кнопку называет так же, как дверь в беседе (L5).
    expect(
      screen.getByText('Эта страница открывается кнопкой «Открыть Cord» в беседе Telegram.'),
    ).toBeVisible();
    expect(screen.getByRole('link', { name: 'Открыть Cord' })).toHaveAttribute('href', '/');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  /*
    SEC-009: ссылка `…/tg#tgWebAppData=<чужой initData>` в обычном браузере входила бы во встречу под чужим именем.
    Без моста клиента Telegram Mini App не запускается вовсе: ни SDK, ни службы.
  */
  it('адрес с tgWebAppData в обычном браузере — «Откройте Cord из Telegram», запросов к службе нет', async () => {
    const hash = new URLSearchParams({
      tgWebAppData: INIT + '&user=%7B%22id%22%3A5%7D',
      tgWebAppVersion: '9.1',
      tgWebAppPlatform: 'ios',
    });
    history.replaceState(null, '', `/tg#${hash.toString()}`);
    render(<TelegramApp shell={startTelegram()} />);
    expect(screen.getByRole('heading', { name: 'Откройте Cord из Telegram' })).toBeVisible();
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

/*
  Шаг 4б, волна 2: «Пригласить гостя». Встреча, открытая местом беседы, несёт лист выдачи пропусков любому участнику
  беседы (`TelegramMeeting.guests`; кнопка — в списке людей) и первой кнопкой листа «Встреча беседы». Открыли — список,
  сразу выдача и билет со ссылкой; «Назад» Telegram закрывает лист.
*/
describe('Mini App: «Пригласить гостя» (шаг 4б, волна 2)', () => {
  const issued = {
    id: 'AbCdEfGhIjKlMnOp',
    url: 'https://cord.online/g#AbCdEfGhIjKlMnOpQrStUv',
    expiresAt: '2026-12-14T12:00:00Z',
  };
  const passes = (mine: number) => ({ passes: [], left: { mine, meeting: 40 } });

  it('участнику беседы: лист из списка людей — открытие только читает список, «Создать ссылку» выдаёт по сессии места; «Назад» закрывает', async () => {
    const tg = shell();
    reply('session', () => json(session()));
    reply('enter', () => json(admission()));
    reply(
      'passes',
      () => json(passes(10)),
      () => json(passes(9)),
    );
    reply('pass', () => json(issued));
    render(<TelegramApp shell={tg} />);
    await screen.findByText(`встреча ${ROOM}`);
    const guests = fake.meetings[0]!.context!.guests!;
    act(() => guests.open());
    const sheet = await screen.findByRole('dialog', { name: 'Пригласить гостя' });
    // Ruling 23: открытие листа пропуск не выдаёт — только список.
    expect(await within(sheet).findByText('осталось 10 из 10')).toBeVisible();
    expect(routes()).toEqual(['session', 'enter', 'passes']);
    await act(async () => fireEvent.click(within(sheet).getByRole('button', { name: 'Создать ссылку' })));
    expect(await within(sheet).findByText(issued.url)).toBeVisible();
    expect(within(sheet).getByText('осталось 9 из 10')).toBeVisible();
    // Название на билете — как его увидит гость: тема.
    expect(sheet.querySelector('.ticket')).toHaveTextContent('«Север»');
    expect(routes()).toEqual(['session', 'enter', 'passes', 'pass', 'passes']);
    const pass = asked.find((request) => request.route === 'pass')!;
    expect(pass.method).toBe('POST');
    expect(pass.headers.Authorization).toBe('Session session-token');
    tg.pressBack();
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Пригласить гостя' })).toBeNull());
  });

  it('из листа «Встреча беседы» — «Пригласить гостя» закрывает его и открывает лист выдачи', async () => {
    const sheet = await openSheet();
    reply('passes', () => json(passes(0)));
    fireEvent.click(await within(sheet).findByRole('button', { name: 'Пригласить гостя' }));
    const invite = await screen.findByRole('dialog', { name: 'Пригласить гостя' });
    expect(await within(invite).findByText('осталось 0 из 10')).toBeVisible();
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Встреча беседы' })).toBeNull());
    expect(routes()).not.toContain('pass');
  });
});
