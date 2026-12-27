import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { rememberMode } from '../core/meeting-mode';

/*
  Страница гостя `/g#<пропуск>` (шаг 4б, волна 2). Служба подменена на уровне `fetch` (адреса и ответы —
  `services/telegram/internal/api/passes.go`), встреча и её экран — заглушки: проверяется поток, а не медиа.
  Главное: пропуск ходит только телом запроса; ключ устройства заводится и сохраняется до первого входа, и возвращение
  несёт тот же; второму устройству — «Пропуск уже использован» без названия встречи; «Встреча сейчас не идёт» —
  «Проверить снова».
*/
const PASS = 'AbCdEfGhIjKlMnOpQrStUv';
const ROOM = '11111111-2222-3333-4444-555555555555';
const OTHER = '66666666-7777-4888-9999-000000000000';
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
const refusal = (code: string, status: number, extra: Record<string, unknown> = {}) =>
  json({ code, detail: 'Отказ службы', ...extra }, status);
const ticket = (extra: Record<string, unknown> = {}) => ({
  inviter: 'Иван',
  title: 'ДОТА',
  claimed: false,
  ...extra,
});
const admission = () => ({
  roomId: ROOM,
  participantId: 'g',
  credential: 'c',
  inviteUrl: null,
  snapshot: { id: ROOM, title: 'ДОТА' },
});

type Route = 'look' | 'enter';
const answers: Record<Route, (() => Response)[]> = { look: [], enter: [] };
const asked: { route: Route; url: string; body: Record<string, unknown>; stored: string[] }[] = [];
/** Все запросы страницы, кроме возможностей сервера (их спрашивает слежение за работами). */
const service: string[] = [];
const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
  const path = String(url);
  if (path.includes('/telegram/')) service.push(path);
  const route: Route | null = path.endsWith('/passes/look')
    ? 'look'
    : path.endsWith('/passes/enter')
      ? 'enter'
      : null;
  if (!route) return json({});
  asked.push({
    route,
    url: path,
    body: JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>,
    // Что лежит в localStorage в миг запроса: ключ гостя должен быть там до первого входа.
    stored: Array.from({ length: localStorage.length }, (_, index) => localStorage.key(index)!)
      .filter((name) => name.startsWith('cord.guest.'))
      .map((name) => localStorage.getItem(name)!),
  });
  const next = answers[route].shift();
  return next ? next() : json({ code: 'NOT_STUBBED' }, 500);
});
const reply = (route: Route, ...responses: (() => Response)[]) => answers[route].push(...responses);
/** Ключи гостя, что лежат на устройстве (`localStorage`, `cord.guest.*`). */
const storedKeys = () =>
  Array.from({ length: localStorage.length }, (_, index) => localStorage.key(index)!)
    .filter((name) => name.startsWith('cord.guest.'))
    .map((name) => localStorage.getItem(name)!);
/** Имя записи ключа пропуска: `cord.guest.` и первые 8 знаков SHA-256 пропуска (hex). */
async function slotOf(pass: string) {
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(pass)));
  return 'cord.guest.' + [...digest.slice(0, 4)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
}

const fake = vi.hoisted(() => ({
  meetings: [] as {
    admission: { roomId: string };
    choices: Record<string, unknown>;
    context: { mode: string; guest?: boolean; rejoin: (leave?: string) => Promise<unknown> } | null;
    disposed: boolean;
  }[],
}));
vi.mock('../core/meeting', () => ({
  Meeting: class {
    disposed = false;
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
    leave() {
      return Promise.resolve();
    }
    dispose() {
      this.disposed = true;
    }
  },
}));
vi.mock('../ui/MeetingView', () => ({
  MeetingView: (props: {
    meeting: { admission: { roomId: string } };
    onHome: () => void;
    onReturn?: () => void;
  }) => (
    <div>
      <p>встреча {props.meeting.admission.roomId}</p>
      <button onClick={props.onReturn}>вернуться</button>
      <button onClick={props.onHome}>уйти</button>
    </div>
  ),
}));

const { GuestPage } = await import('./GuestPage');

beforeEach(() => {
  vi.stubGlobal('fetch', fetchMock);
  localStorage.clear();
  asked.length = 0;
  service.length = 0;
  answers.look.length = 0;
  answers.enter.length = 0;
  fake.meetings.length = 0;
  window.location.hash = `#${PASS}`;
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  window.location.hash = '';
});

async function open() {
  render(<GuestPage />);
  await act(async () => {});
}
/** Ввести имя и нажать «Войти гостем» — до запроса входа (ключ устройства считается хэшем, это не мгновенно). */
async function enterAs(name: string) {
  const before = asked.filter((request) => request.route === 'enter').length;
  fireEvent.change(await screen.findByRole('textbox', { name: 'Ваше имя' }), { target: { value: name } });
  await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Войти гостем' })));
  await waitFor(() => expect(asked.filter((request) => request.route === 'enter').length).toBe(before + 1));
  await act(async () => {});
}

describe('страница гостя', () => {
  it('без фрагмента — «Ссылка неполная», запросов к службе нет', async () => {
    window.location.hash = '';
    await open();
    expect(await screen.findByRole('heading', { name: 'Ссылка неполная' })).toBeInTheDocument();
    expect(service).toEqual([]);
  });

  it('фрагмент не пропуск — тоже «Ссылка неполная», без запросов', async () => {
    window.location.hash = '#AbCdEf';
    await open();
    expect(await screen.findByRole('heading', { name: 'Ссылка неполная' })).toBeInTheDocument();
    expect(service).toEqual([]);
  });

  it('look не шлёт пропуск в адресе: он — в теле; билет «Иван приглашает вас во встречу «ДОТА»»', async () => {
    reply('look', () => json(ticket()));
    await open();
    expect(
      await screen.findByRole('heading', { name: 'Иван приглашает вас во встречу «ДОТА»' }),
    ).toBeInTheDocument();
    expect(asked).toHaveLength(1);
    expect(asked[0]!.url).toBe('/api/v1/telegram/passes/look');
    expect(asked[0]!.url).not.toContain(PASS);
    // Ключа ещё нет: страница его не заводит, пока гость не входит.
    expect(asked[0]!.body).toEqual({ pass: PASS });
    expect(asked[0]!.stored).toEqual([]);
    expect(
      screen.getByText('Пропуск личный: после входа ссылка работает только на этом устройстве.'),
    ).toBeVisible();
  });

  it('пригласивший удалил данные — билет без имени', async () => {
    reply('look', () => json(ticket({ inviter: null })));
    await open();
    expect(
      await screen.findByRole('heading', { name: 'Вас приглашают во встречу «ДОТА»' }),
    ).toBeInTheDocument();
  });

  it('ключ заведён и сохранён до первого enter; при возврате уходит тот же', async () => {
    reply('look', () => json(ticket()));
    reply(
      'enter',
      () => json(admission()),
      () => json(admission()),
      () => json(admission()),
    );
    await open();
    await enterAs('  Ольга  ');
    const first = asked.find((request) => request.route === 'enter')!;
    expect(first.url).toBe('/api/v1/telegram/passes/enter');
    expect(first.url).not.toContain(PASS);
    const key = first.body.key as string;
    expect(key).toMatch(/^[A-Za-z0-9_-]{43}$/);
    // Ключ лежал в хранилище уже в миг первого входа — ответ, потерянный в пути, гостя не запрёт.
    expect(first.stored).toEqual([key]);
    expect(first.body).toEqual({ pass: PASS, name: 'Ольга', key });
    expect(await screen.findByText(`встреча ${ROOM}`)).toBeInTheDocument();
    // Встреча — гостевая встреча беседы: без «Встречи беседы» и «Пригласить гостя», с возвращением через службу.
    const [meeting] = fake.meetings;
    expect(meeting!.context).toMatchObject({ mode: 'telegram', guest: true });
    expect(meeting!.context).not.toHaveProperty('place');
    expect(meeting!.context).not.toHaveProperty('guests');
    expect(meeting!.choices).toMatchObject({ micOn: false, cameraOn: false });
    // Возвращение после конца встречи — тем же ключом и именем.
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'вернуться' })));
    // «Выйти оттуда и войти сюда» встречи изнутри — тоже им.
    await act(async () => void (await meeting!.context!.rejoin(OTHER)));
    const enters = asked.filter((request) => request.route === 'enter');
    expect(enters).toHaveLength(3);
    expect(enters[1]!.body).toEqual({ pass: PASS, name: 'Ольга', key });
    expect(enters[2]!.body).toEqual({ pass: PASS, name: 'Ольга', key, leave: OTHER });
    expect(meeting!.disposed).toBe(true);
  });

  it('«Вернуться во встречу» снимает метку конца прежнего входа: новый вход не закрыт с порога', async () => {
    reply('look', () => json(ticket()));
    reply(
      'enter',
      () => json(admission()),
      () => json(admission()),
    );
    await open();
    await enterAs('Ольга');
    await screen.findByText(`встреча ${ROOM}`);
    sessionStorage.setItem(`cord:ended:${ROOM}`, 'g');
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'вернуться' })));
    await waitFor(() => expect(fake.meetings).toHaveLength(2));
    expect(sessionStorage.getItem(`cord:ended:${ROOM}`)).toBeNull();
    expect(fake.meetings[1]!.context).toMatchObject({ mode: 'telegram', guest: true });
  });

  it('второй визит этого устройства: look несёт сохранённый ключ, забранный пропуск — снова «Войти гостем»', async () => {
    reply('look', () => json(ticket()));
    reply('enter', () => json(admission()));
    await open();
    await enterAs('Ольга');
    const key = asked.find((request) => request.route === 'enter')!.body.key;
    cleanup();
    reply('look', () => json(ticket({ claimed: true })));
    await open();
    expect(await screen.findByRole('button', { name: 'Войти гостем' })).toBeInTheDocument();
    expect(asked.at(-1)!.body).toEqual({ pass: PASS, key });
  });

  it('TG_PASS_USED (второе устройство) — экран без названия встречи', async () => {
    reply('look', () => json(ticket()));
    reply('enter', () => refusal('TG_PASS_USED', 410));
    await open();
    await enterAs('Ольга');
    expect(await screen.findByRole('heading', { name: 'Пропуск уже использован' })).toBeInTheDocument();
    expect(document.body).not.toHaveTextContent('ДОТА');
    expect(document.body).not.toHaveTextContent('Иван');
    expect(screen.queryByRole('textbox', { name: 'Ваше имя' })).toBeNull();
  });

  it('TG_PASS_USED уже на look — тот же экран, названия встречи нет нигде', async () => {
    reply('look', () => refusal('TG_PASS_USED', 410));
    await open();
    expect(await screen.findByRole('heading', { name: 'Пропуск уже использован' })).toBeInTheDocument();
    expect(document.body).not.toHaveTextContent('ДОТА');
  });

  it('TG_PASS_EXPIRED и TG_PASS_UNKNOWN — свои экраны', async () => {
    reply('look', () => refusal('TG_PASS_EXPIRED', 410));
    await open();
    expect(await screen.findByRole('heading', { name: 'Пропуск больше не действует' })).toBeInTheDocument();
    cleanup();
    reply('look', () => refusal('TG_PASS_UNKNOWN', 404));
    await open();
    expect(await screen.findByRole('heading', { name: 'Такого пропуска нет' })).toBeInTheDocument();
  });

  it('окончательный отказ входа (TG_PASS_EXPIRED) стирает ключ этого пропуска с устройства', async () => {
    reply('look', () => json(ticket()));
    reply('enter', () => refusal('TG_PASS_EXPIRED', 410));
    await open();
    await enterAs('Ольга');
    const first = asked.find((request) => request.route === 'enter')!;
    expect(first.stored).toEqual([first.body.key]);
    expect(await screen.findByRole('heading', { name: 'Пропуск больше не действует' })).toBeInTheDocument();
    await waitFor(() => expect(storedKeys()).toEqual([]));
  });

  it('TG_PASS_USED и TG_PASS_UNKNOWN на look стирают сохранённый ключ, ключи других пропусков остаются', async () => {
    const other = 'cord.guest.0badc0de';
    for (const [code, status] of [
      ['TG_PASS_USED', 410],
      ['TG_PASS_UNKNOWN', 404],
    ] as const) {
      localStorage.setItem(await slotOf(PASS), 'S'.repeat(43));
      localStorage.setItem(other, 'O'.repeat(43));
      reply('look', () => refusal(code, status));
      await open();
      await screen.findByRole('heading', {
        name: code === 'TG_PASS_USED' ? 'Пропуск уже использован' : 'Такого пропуска нет',
      });
      await waitFor(() => expect(localStorage.getItem(other)).toBe('O'.repeat(43)));
      await waitFor(() => expect(storedKeys()).toEqual(['O'.repeat(43)]));
      cleanup();
    }
  });

  it('отказ не окончательный (встреча не идёт, служба не ответила) — ключ остаётся', async () => {
    // Свой пропуск: память страницы общая на файл, и ключ прошлых случаев сюда не попадёт.
    window.location.hash = '#NoNtErMiNaLpAsSnOnTe90';
    reply('look', () => json(ticket()));
    reply(
      'enter',
      () => refusal('TG_MEETING_IDLE', 409),
      () => refusal('TG_OFF', 503),
    );
    await open();
    await enterAs('Ольга');
    await screen.findByRole('heading', { name: 'Встреча сейчас не идёт' });
    const key = asked.find((request) => request.route === 'enter')!.body.key;
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Проверить снова' })));
    await waitFor(() => expect(asked.filter((request) => request.route === 'enter')).toHaveLength(2));
    await act(async () => {});
    expect(storedKeys()).toEqual([key]);
  });

  it('TG_MEETING_IDLE — «Проверить снова» повторяет вход тем же именем и ключом', async () => {
    reply('look', () => json(ticket()));
    reply(
      'enter',
      () => refusal('TG_MEETING_IDLE', 409),
      () => json(admission()),
    );
    await open();
    await enterAs('Ольга');
    expect(await screen.findByRole('heading', { name: 'Встреча сейчас не идёт' })).toBeInTheDocument();
    expect(screen.getByText('Попросите пригласившего войти и откройте ссылку снова.')).toBeInTheDocument();
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Проверить снова' })));
    expect(await screen.findByText(`встреча ${ROOM}`)).toBeInTheDocument();
    const enters = asked.filter((request) => request.route === 'enter');
    expect(enters).toHaveLength(2);
    expect(enters[1]!.body).toEqual(enters[0]!.body);
  });

  it('SERVERS_FULL — «Все серверы сейчас заняты»: повтор тем же именем и ключом, «Назад» — билет с именем (Р-167)', async () => {
    reply('look', () => json(ticket()));
    reply(
      'enter',
      () => refusal('SERVERS_FULL', 503),
      () => refusal('SERVERS_FULL', 503),
    );
    await open();
    await enterAs('Ольга');
    expect(await screen.findByRole('heading', { name: 'Все серверы сейчас заняты' })).toBeInTheDocument();
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Попробовать сейчас' })));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Назад' })).toBeEnabled());
    const enters = asked.filter((request) => request.route === 'enter');
    expect(enters).toHaveLength(2);
    expect(enters[1]!.body).toEqual(enters[0]!.body);
    reply('look', () => json(ticket({ claimed: true })));
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Назад' })));
    expect(await screen.findByRole('textbox', { name: 'Ваше имя' })).toHaveValue('Ольга');
  });

  it('ALREADY_IN_MEETING — «Выйти оттуда и войти сюда» входит с leave той встречи', async () => {
    reply('look', () => json(ticket()));
    reply(
      'enter',
      () => refusal('ALREADY_IN_MEETING', 409, { roomId: OTHER, title: 'Пятничный созвон' }),
      () => json(admission()),
    );
    await open();
    await enterAs('Ольга');
    expect(
      await screen.findByRole('heading', { name: 'Вы уже во встрече «Пятничный созвон»' }),
    ).toBeInTheDocument();
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Выйти оттуда и войти сюда' })));
    expect(await screen.findByText(`встреча ${ROOM}`)).toBeInTheDocument();
    expect(asked.at(-1)!.body).toMatchObject({ name: 'Ольга', leave: OTHER });
  });

  it('имя не подошло ядру — строкой под полем, билет остаётся', async () => {
    reply('look', () => json(ticket()));
    reply('enter', () => json({ code: 'NAME_RESERVED', detail: 'Такое имя занято' }, 400));
    await open();
    await enterAs('Организатор');
    expect(await screen.findByText('Такое имя занято')).toBeInTheDocument();
    expect(screen.getByRole('textbox', { name: 'Ваше имя' })).toHaveValue('Организатор');
    expect(screen.getByRole('heading', { name: 'Иван приглашает вас во встречу «ДОТА»' })).toBeVisible();
  });

  it('пустое имя — «Войти гостем» не нажимается; имя не длиннее 40 знаков', async () => {
    reply('look', () => json(ticket()));
    await open();
    const field = await screen.findByRole('textbox', { name: 'Ваше имя' });
    fireEvent.change(field, { target: { value: '   ' } });
    expect(screen.getByRole('button', { name: 'Войти гостем' })).toBeDisabled();
    expect(field).toHaveAttribute('maxLength', '40');
  });

  /** Команды ядру: кому и чем гость вернул место. */
  const commands = () =>
    fetchMock.mock.calls
      .filter(([url]) => String(url).endsWith('/commands'))
      .map(([url, init]) => [String(url), (JSON.parse(String(init!.body)) as { type: string }).type]);

  it('встречу здесь помнят зашифрованной, а сервер назвал её открытой — внутрь не идём, место отдано (Р-194)', async () => {
    const room = '22222222-2222-3333-4444-555555555555';
    rememberMode(room, 1);
    fetchMock.mockClear();
    reply('look', () => json(ticket()));
    reply('enter', () => json({ ...admission(), roomId: room }));
    await open();
    await enterAs('Ольга');
    expect(await screen.findByText(/^Раньше эта встреча была зашифрованной/)).toBeVisible();
    expect(screen.getByRole('heading', { name: 'Не входите в эту встречу' })).toBeVisible();
    expect(fake.meetings).toHaveLength(0);
    expect(commands()).toEqual([[`/api/v1/rooms/${room}/commands`, 'leave']]);
  });

  it('возвращение привело в другую встречу — слова, а не встреча: пропуск ведёт в одну', async () => {
    fetchMock.mockClear();
    reply(
      'look',
      () => json(ticket()),
      () => json(ticket({ claimed: true })),
    );
    reply(
      'enter',
      () => json(admission()),
      () => json({ ...admission(), roomId: OTHER }),
    );
    await open();
    await enterAs('Ольга');
    await screen.findByText(`встреча ${ROOM}`);
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'вернуться' })));
    expect(await screen.findByText(/^Сервер открыл не ту встречу/)).toBeVisible();
    expect(screen.getByRole('heading', { name: 'Не входите в эту встречу' })).toBeVisible();
    expect(fake.meetings).toHaveLength(1);
    expect(commands()).toEqual([[`/api/v1/rooms/${OTHER}/commands`, 'leave']]);
    // «Повторить» — снова билет, а не тот же вход.
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Повторить' })));
    expect(await screen.findByRole('button', { name: 'Войти гостем' })).toBeVisible();
  });

  it('«уйти» из встречи — снова билет (look тем же ключом)', async () => {
    reply(
      'look',
      () => json(ticket()),
      () => json(ticket({ claimed: true })),
    );
    reply('enter', () => json(admission()));
    await open();
    await enterAs('Ольга');
    await screen.findByText(`встреча ${ROOM}`);
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'уйти' })));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Войти гостем' })).toBeInTheDocument());
    const key = asked.find((request) => request.route === 'enter')!.body.key;
    expect(asked.at(-1)!).toMatchObject({ route: 'look', body: { pass: PASS, key } });
    expect(fake.meetings[0]!.disposed).toBe(true);
  });
});
