// Подмена ядра и службы Telegram для кадров входа через Telegram (шаг 6, Ruling 18 сверки) — без продукта и без
// Telegram: собранный веб (`npm run build && npx vite preview --port 4317`) и `page.route` на каждый `/api/v1/*`.
// Пользуются `home-shots.mjs` и `settings-shots.mjs` (сцены `account`).
//
// `scene`: `login` — открыт ли вход (`catalog.login`); `me` — профиль вошедшего (`null` — не вошёл; `'off'` — отметка
// «здесь входили» есть, а служба отвечает `503 TG_OFF`); `favorites` — полка устройства; `meeting` — вкладка сидит во
// встрече, вошедшей из аккаунта (она же на полке аккаунта); `home` — главная вошедшего (`live`, `places`, `friends`,
// `shelf` ответа `web/home`, задача 11; `HOME_RICH`, `HOME_LONG`); `tour` — знакомство ещё не пройдено (первый заход);
// `quiet` — подсказка «Cord на экране „Домой“» уже закрыта.
// Имена, беседы и встречи выдуманы; фото людей и бесед — картинки службы (`telegram/media/<ключ>`) рисунком SVG.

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

// Главная вошедшего (задача 11, выбор владельца П2). Фото — рисунок SVG с адреса службы, как в `tg-shots.mjs`.
const photo = (from, to, skin) =>
  `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 160 160"><defs><linearGradient id="g" x1="0" y1="0" ` +
  `x2="1" y2="1"><stop offset="0" stop-color="${from}"/><stop offset="1" stop-color="${to}"/></linearGradient>` +
  `</defs><rect width="160" height="160" fill="url(#g)"/><circle cx="80" cy="66" r="30" fill="${skin}"/>` +
  `<path d="M22 160c4-36 28-54 58-54s54 18 58 54z" fill="${skin}"/></svg>`;
const PHOTOS = {
  Ivan0aaaaaaaaaaaaaaaaa: photo('#3a6ea5', '#173a5e', '#f1c7a5'),
  Anna0aaaaaaaaaaaaaaaaa: photo('#c7795b', '#6d3b2c', '#e9b48f'),
  Chat0aaaaaaaaaaaaaaaaa:
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 160 160"><defs><linearGradient id="c" x1="0" y1="0" ` +
    `x2="1" y2="1"><stop offset="0" stop-color="#d9480f"/><stop offset="1" stop-color="#5f1d0a"/></linearGradient>` +
    `</defs><rect width="160" height="160" fill="url(#c)"/><path d="M80 30l42 15v30c0 27-18 44-42 53-24-9-42-26-42-53` +
    `V45z" fill="#fff4e6"/><path d="M80 56l7 15 16 2-12 11 3 16-14-8-14 8 3-16-12-11 16-2z" fill="#c2410c"/></svg>`,
  Emoj0aaaaaaaaaaaaaaaaa:
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100"><defs><linearGradient id="f" x1="0" y1="1" ` +
    `x2="0" y2="0"><stop offset="0" stop-color="#f03e3e"/><stop offset="1" stop-color="#ffc53d"/></linearGradient>` +
    `</defs><path d="M52 4c3 20 28 30 28 56a30 30 0 0 1-60 0c0-15 9-24 16-32 1 11 6 16 11 18-3-17 0-30 5-42z" ` +
    `fill="url(#f)"/><path d="M50 56c3 9 14 13 14 25a14 14 0 0 1-28 0c0-9 7-15 14-25z" fill="#fff3bf"/></svg>`,
};
const media = (key) => `/api/v1/telegram/media/${key}`;
const P = {
  dota: 'pBBBBBBBBBBBBBBBBBBBBBB',
  north: 'pCCCCCCCCCCCCCCCCCCCCCC',
  friday: 'pDDDDDDDDDDDDDDDDDDDDDD',
  book: 'pEEEEEEEEEEEEEEEEEEEEEE',
  work: 'pFFFFFFFFFFFFFFFFFFFFFF',
  dacha: 'pGGGGGGGGGGGGGGGGGGGGGG',
};
const hubPlace = (id, chatTitle, topicName, extra = {}) => ({
  id,
  chatTitle,
  topicName,
  topic: topicName !== null,
  picture: null,
  emoji: null,
  color: topicName ? '#6FB9F0' : null,
  meeting: true,
  openedAt: '2026-12-19T18:00:00Z',
  ...extra,
});
const face = (name, key = null) => ({ name, avatar: key ? media(key) : null });
const shelfRow = (roomId, title, code, extra = {}) => ({
  roomId,
  title,
  code,
  state: 'open',
  people: 0,
  owner: false,
  bound: false,
  pinned: false,
  alias: null,
  savedAt: '2026-12-18T10:00:00Z',
  enteredAt: '2026-12-18T10:00:00Z',
  ...extra,
});
const GAMES = 'Игры по вечерам';
/**
 * Вошёл, всё есть: пять идущих встреч бесед (четыре карточки и «Ещё 1»), друзья во встречах (и «Невидимка» без места
 * — её на сцене нет), беседы с фото, эмодзи темы, кружком цвета темы и «Встречи пока нет», полка аккаунта: встреча и на
 * устройстве («Команда» из `DEVICE_SHELF` — одной строкой), закреплённая, идущая и молчащая (ядро не ответило).
 */
export const HOME_RICH = {
  live: [
    {
      place: P.dota,
      people: 7,
      faces: [
        face('Аня', 'Anna0aaaaaaaaaaaaaaaaa'),
        face('Олег'),
        face('Маша'),
        face('Иван Петров', 'Ivan0aaaaaaaaaaaaaaaaa'),
        face('Пётр'),
      ],
    },
    {
      place: P.north,
      people: 3,
      faces: [face('Лена'), face('Вика', 'Anna0aaaaaaaaaaaaaaaaa'), face('Дима')],
    },
    { place: P.friday, people: 2, faces: [face('Ира'), face('Женя')] },
    { place: P.book, people: 2, faces: [face('Саша', 'Ivan0aaaaaaaaaaaaaaaaa')] },
    { place: P.work, people: 1, faces: [face('Ксения')] },
  ],
  places: [
    hubPlace(P.dota, GAMES, 'DOTA', {
      picture: media('Chat0aaaaaaaaaaaaaaaaa'),
      emoji: media('Emoj0aaaaaaaaaaaaaaaaa'),
      openedAt: '2026-12-19T20:10:00Z',
    }),
    hubPlace(P.north, 'Северный клуб', 'Север', { color: '#FFD67E', openedAt: '2026-12-19T19:00:00Z' }),
    hubPlace(P.friday, '🎮 Пятничный созвон', null, { openedAt: null }),
    hubPlace(P.book, 'Книжный клуб', null, { openedAt: '2026-12-18T09:00:00Z' }),
    hubPlace(P.work, 'Работа', 'Планёрка', { color: '#8EEE98', openedAt: '2026-12-17T08:30:00Z' }),
    hubPlace(P.dacha, 'Дача', null, { meeting: false, openedAt: '2026-12-16T12:00:00Z' }),
  ],
  friends: [
    { id: 'aaaaaaaaaaaaaaa1', name: 'Маша', avatar: null, place: P.dota },
    { id: 'aaaaaaaaaaaaaaa2', name: 'Аня', avatar: media('Anna0aaaaaaaaaaaaaaaaa'), place: P.north },
    { id: 'aaaaaaaaaaaaaaa3', name: 'Олег', avatar: null, place: null },
    { id: 'aaaaaaaaaaaaaaa4', name: 'Иван Петров', avatar: media('Ivan0aaaaaaaaaaaaaaaaa'), place: P.friday },
  ],
  shelf: [
    shelfRow('00000000-0000-4000-8000-0000000000c1', 'Созвон с дизайнерами', '777888991', {
      pinned: true,
      enteredAt: '2026-12-19T09:00:00Z',
    }),
    shelfRow('00000000-0000-4000-8000-000000000001', 'Команда', '000000001', { state: 'live', people: 4 }),
    shelfRow('00000000-0000-4000-8000-0000000000c2', 'Ретро спринта', '777888992', {
      state: 'live',
      people: 3,
      enteredAt: '2026-12-19T12:00:00Z',
    }),
    shelfRow('00000000-0000-4000-8000-0000000000c3', 'Разбор полётов', '777888993', {
      state: null,
      enteredAt: '2026-12-15T12:00:00Z',
    }),
  ],
};
/** Длинные имена: тема, беседа, друг, встреча аккаунта и своё название — всё многоточием, страница не уходит вбок. */
export const HOME_LONG = {
  live: [
    { place: P.dota, people: 12, faces: HOME_RICH.live[0].faces },
    { place: P.north, people: 2, faces: [face('Мария Константинопольская-Ахматова')] },
  ],
  places: [
    hubPlace(
      P.dota,
      'Игры по вечерам и выходным с друзьями и коллегами',
      'DOTA: вечерний состав и разбор матчей',
      {
        picture: media('Chat0aaaaaaaaaaaaaaaaa'),
        emoji: media('Emoj0aaaaaaaaaaaaaaaaa'),
      },
    ),
    hubPlace(P.north, 'Северный клуб любителей зимней рыбалки и походов', null, {
      openedAt: '2026-12-19T10:00:00Z',
    }),
    hubPlace(P.dacha, 'Дача у озера — соседи, огород и общие закупки', 'Общие закупки на сезон', {
      meeting: false,
      color: '#CB86DB',
      openedAt: '2026-12-18T10:00:00Z',
    }),
  ],
  friends: [
    { id: 'aaaaaaaaaaaaaaa4', name: 'Мария Константинопольская-Ахматова', avatar: null, place: P.dota },
    { id: 'aaaaaaaaaaaaaaa5', name: 'Константин Константинопольский-Ветров', avatar: null, place: P.north },
  ],
  shelf: [
    shelfRow(
      '00000000-0000-4000-8000-0000000000c4',
      'Еженедельная планёрка отдела продуктового дизайна и исследований',
      '777888994',
      {
        state: 'live',
        people: 18,
      },
    ),
    shelfRow('00000000-0000-4000-8000-0000000000c5', 'Созвон', '777888995', {
      alias: 'Созвон с подрядчиками по ремонту квартиры на Васильевском',
      pinned: true,
    }),
  ],
};
/** Вошёл, а ничего нет: ни бесед, ни идущих встреч, ни полки аккаунта. */
export const HOME_EMPTY = { live: [], places: [], friends: [], shelf: [] };

/** Сессия сервера во вкладке и отметки устройства — до загрузки страницы. */
export async function prepare(context, scene) {
  await context.addInitScript(
    ({ signed, pending, meeting, tour, quiet }) => {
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
      // Первый заход (`tour`) — знакомства ещё не было: подсказка входа ждёт его конца.
      if (!tour)
        localStorage.setItem(
          'cord:onboarding:v1',
          JSON.stringify({ tour: true, meeting: true, integrations: true }),
        );
      localStorage.setItem('cord:name', 'Майя');
      localStorage.setItem('cord:autojoin:v1', '[]');
      // Подсказка «Cord на экране „Домой“» на телефоне лежит поверх сцены — кадрам главной вошедшего она не нужна.
      if (quiet) localStorage.setItem('cord:install-hint:dismissed', '1');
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
      tour: !!scene.tour,
      quiet: !!scene.quiet,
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
    if (path === 'capabilities') return json(route, { ...CAPABILITIES, ...scene.capabilities });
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
            ...scene.home,
          })
        : json(route, { code: 'TG_WEB_SESSION', detail: 'Войдите ещё раз' }, 401);
    if (path === 'telegram/web/logout') return route.fulfill({ status: 204, body: '' });
    if (path.startsWith('telegram/media/')) {
      const picture = PHOTOS[path.slice('telegram/media/'.length)];
      return picture
        ? route.fulfill({ body: picture, headers: { 'Content-Type': 'image/svg+xml' } })
        : route.fulfill({ status: 404, body: '' });
    }
    // Вход: страница уйти не должна — служба «не готова», кадр снимается до ответа.
    if (path === 'telegram/web/login') return new Promise(() => {});
    missed.push(`${method} ${path}`);
    return route.fulfill({ status: 404, body: '' });
  });
}
