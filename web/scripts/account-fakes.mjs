// Подмена ядра и службы Telegram для кадров входа через Telegram (шаг 6, Ruling 18 сверки) — без продукта и без
// Telegram: собранный веб (`npm run build && npx vite preview --port 4317`) и `page.route` на каждый `/api/v1/*`.
// Пользуются `home-shots.mjs` и `settings-shots.mjs` (сцены `account`).
//
// `scene`: `login` — открыт ли вход (`catalog.login`); `me` — профиль вошедшего (`null` — не вошёл; `'off'` — отметка
// «здесь входили» есть, а служба отвечает `503 TG_OFF`); `favorites` — полка устройства; `meeting` — вкладка сидит во
// встрече, вошедшей из аккаунта (она же на полке аккаунта). Имена и встречи выдуманы.

/** Ответ ядра на `capabilities` — как у тестов главной (`ui/home.test.tsx`). */
const CAPABILITIES = {
  admissionOpen: true,
  fileMaxBytes: 1000000,
  frameRates: [30, 60],
  maxParticipants: 20,
  maxScreens: 2,
  name: 'Cord',
  passwordRequired: false,
  quality: {
    default: { resolution: 720, fps: 30 },
    ceiling: { resolution: 1080, fps: 60 },
    settleMs: 4000,
    cameraYieldsToScreen: false,
  },
  recoverySeconds: 20,
  region: 'local',
  resolutions: [720, 1080],
  roomMaxBytes: 10000000,
  favoritesMax: 10,
  nodes: [],
};

export const ME = {
  name: 'Ника Сорокина',
  username: 'nika',
  avatar: null,
  avatarOwn: false,
  cordNo: '#CORD-10427',
  invisible: false,
};
/** Длинное имя — строка панели и «Аккаунтов» режут его многоточием, а не уводят страницу вбок. */
export const LONG_ME = { ...ME, name: 'Константин Константинопольский-Ветров' };

/** Полка устройства: три встречи — вопрос о переносе их и называет. */
export const DEVICE_SHELF = ['Команда', 'Ужин по пятницам', 'Покер по средам'].map((title, index) => ({
  roomId: `00000000-0000-4000-8000-00000000000${index + 1}`,
  title,
  code: `00000000${index + 1}`,
  savedAt: index + 1,
  closed: false,
  canJoin: true,
  owner: false,
  pinned: false,
  groupId: null,
  alias: null,
}));

/** Обычная встреча, в которую вкладка вошла из аккаунта (цель `room`) — кадр вопроса «Убрать встречу из аккаунта?». */
export const ROOM = '0b7c2f1e-5d4a-4c3b-9a8e-7f6d5c4b3a21';
const started = Date.now();
const MEETING = {
  id: ROOM,
  mediaNode: 'main',
  mediaMoves: 0,
  title: 'Планёрка по пятницам',
  code: '123456789',
  sequence: 3,
  createdAt: started - 600_000,
  startedAt: started - 425_000,
  closedAt: null,
  approvalRequired: false,
  integrationsAllowed: true,
  participants: [
    { id: 'self', name: 'Майя', owner: false },
    { id: 'anna', name: 'Аня', owner: true },
  ].map((person) => ({
    avatar: '',
    status: 'CONNECTED',
    generation: 0,
    recoveryDeadline: null,
    screen: false,
    service: null,
    ...person,
  })),
  messages: [],
  watch: null,
  poker: null,
  durak: null,
  pokerGamesAt: 0,
  durakGamesAt: 0,
  you: { can: [] },
};
/** Строка полки аккаунта с этой встречей (`web/home`). */
export const SHELF_ROOM = {
  roomId: ROOM,
  title: MEETING.title,
  code: MEETING.code,
  state: 'live',
  people: 2,
  owner: false,
  bound: false,
  pinned: false,
  alias: null,
  savedAt: '2026-12-19T10:00:00Z',
  enteredAt: '2026-12-19T10:00:00Z',
};

/** Сессия сервера во вкладке и отметки устройства — до загрузки страницы. */
export async function prepare(context, scene) {
  await context.addInitScript(
    ({ signed, pending, meeting }) => {
      if (meeting) {
        // Вкладка вошла в эту встречу из аккаунта: допуск вкладки, цель входа и «пропуск аккаунта».
        sessionStorage.setItem(
          `cord:session:${meeting.id}`,
          JSON.stringify({
            roomId: meeting.id,
            participantId: 'self',
            credential: 'credential',
            inviteUrl: null,
            recoverySeconds: 60,
            snapshot: { ...meeting, serverTime: Date.now() },
            visitedAt: Date.now(),
          }),
        );
        sessionStorage.setItem('cord:tg-entered:v1', JSON.stringify({ [meeting.id]: { room: meeting.id } }));
        sessionStorage.setItem('cord:tg-passes:v1', JSON.stringify([meeting.id]));
      }
      sessionStorage.setItem(
        'cord:session:v1',
        JSON.stringify({ token: 'server-session', expiresAt: 4102444800, name: '', passwordRequired: false }),
      );
      localStorage.setItem(
        'cord:onboarding:v1',
        JSON.stringify({ tour: true, meeting: true, integrations: true }),
      );
      localStorage.setItem('cord:name', 'Майя');
      localStorage.setItem('cord:autojoin:v1', '[]');
      if (signed) localStorage.setItem('cord:tg-signed:v1', '1');
      // Вход начат здесь — `?tg=ok` в адресе ставит «здесь входили» (Ruling 5).
      if (pending && !sessionStorage.getItem('shots:pending')) {
        sessionStorage.setItem('shots:pending', '1');
        localStorage.setItem('cord:tg-pending:v1', String(Date.now()));
      }
    },
    {
      signed: scene.me !== null && scene.me !== undefined,
      pending: !!scene.pending,
      meeting: scene.meeting ? MEETING : null,
    },
  );
}

/** Ответы на все `/api/v1/*`; незнакомый адрес — 404 и строка в `missed` (её печатает сценарий). */
export async function fake(page, scene, missed = []) {
  const json = (route, body, status = 200) =>
    route.fulfill({ status, body: JSON.stringify(body), headers: { 'Content-Type': 'application/json' } });
  await page.routeWebSocket(/\/api\/v1\/events/, () => {});
  await page.route(/\/api\/v1\//, (route) => {
    const request = route.request();
    const path = new URL(request.url()).pathname.replace(/^\/api\/v1\//, '');
    const method = request.method();
    if (path === 'capabilities') return json(route, CAPABILITIES);
    if (path === 't' || path.startsWith('t/') || path === 'client-errors')
      return route.fulfill({ status: 204, body: '' });
    if (path === 'favorites' && method === 'GET') return json(route, scene.favorites ?? []);
    if (path === 'favorites/groups') return json(route, []);
    if (path.startsWith('favorites')) return route.fulfill({ status: 204, body: '' });
    if (path === 'rooms/presence') return json(route, []);
    // Встреча (кадр I1): снимок по часам «сейчас», команды принимаются, медиа не подключается.
    if (path === `rooms/${ROOM}`) return json(route, { ...MEETING, serverTime: Date.now() });
    if (path === `rooms/${ROOM}/commands`) return json(route, { sequence: 3 });
    if (path === `rooms/${ROOM}/media/token`) return new Promise(() => {});
    if (path === 'services/catalog')
      return json(route, { services: [], sources: ['upload', 'youtube'], maxFileBytes: 1 });
    if (path.startsWith('services/rooms/'))
      return json(route, {
        roomId: ROOM,
        enabled: false,
        paused: false,
        position: 0,
        revision: 1,
        status: 'disabled',
        error: null,
        participantId: null,
        repeat: false,
        queue: [],
      });
    if (path === 'telegram/catalog')
      return json(route, { username: 'cord_online_bot', ready: true, login: scene.login !== false });
    if (path === 'telegram/web/me' && method === 'GET') {
      if (scene.me === 'off')
        return json(route, { code: 'TG_OFF', detail: 'Cord в Telegram сейчас недоступен' }, 503);
      if (!scene.me) return json(route, { code: 'TG_WEB_SESSION', detail: 'Войдите ещё раз' }, 401);
      return json(route, scene.me);
    }
    if (path === 'telegram/web/me' && method === 'PATCH')
      return json(route, { ...scene.me, ...JSON.parse(request.postData() ?? '{}') });
    if (path === 'telegram/web/home')
      return scene.me && scene.me !== 'off'
        ? json(route, {
            me: { name: scene.me.name, avatar: null },
            live: [],
            places: [],
            friends: [],
            shelf: scene.meeting ? [SHELF_ROOM] : [],
          })
        : json(route, { code: 'TG_WEB_SESSION', detail: 'Войдите ещё раз' }, 401);
    if (path === 'telegram/web/logout') return route.fulfill({ status: 204, body: '' });
    // Вход: страница уйти не должна — служба «не готова», кадр снимается до ответа.
    if (path === 'telegram/web/login') return new Promise(() => {});
    missed.push(`${method} ${path}`);
    return route.fulfill({ status: 404, body: '' });
  });
}
