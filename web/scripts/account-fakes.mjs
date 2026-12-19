// Подмена ядра и службы Telegram для кадров входа через Telegram (шаг 6, Ruling 18 сверки) — без продукта и без
// Telegram: собранный веб (`npm run build && npx vite preview --port 4317`) и `page.route` на каждый `/api/v1/*`.
// Пользуются `home-shots.mjs` и `settings-shots.mjs` (сцены `account`).
//
// `scene`: `login` — открыт ли вход (`catalog.login`); `me` — профиль вошедшего (`null` — не вошёл; `'off'` — отметка
// «здесь входили» есть, а служба отвечает `503 TG_OFF`); `favorites` — полка устройства. Имена и встречи выдуманы.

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

/** Сессия сервера во вкладке и отметки устройства — до загрузки страницы. */
export async function prepare(context, scene) {
  await context.addInitScript(
    ({ signed, pending }) => {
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
    { signed: scene.me !== null && scene.me !== undefined, pending: !!scene.pending },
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
            shelf: [],
          })
        : json(route, { code: 'TG_WEB_SESSION', detail: 'Войдите ещё раз' }, 401);
    if (path === 'telegram/web/logout') return route.fulfill({ status: 204, body: '' });
    // Вход: страница уйти не должна — служба «не готова», кадр снимается до ответа.
    if (path === 'telegram/web/login') return new Promise(() => {});
    missed.push(`${method} ${path}`);
    return route.fulfill({ status: 404, body: '' });
  });
}
