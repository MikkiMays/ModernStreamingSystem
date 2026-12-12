// Кадры Mini App Telegram на телефонной ширине — без Telegram и без сервера.
//
//   npm run build && npx vite preview --port 4317 &
//   node scripts/tg-shots.mjs [http://127.0.0.1:4317] [каталог]
//
// Telegram подменяется так, как его видит SDK: параметры запуска — в хэше адреса (`tgWebAppData`, тема,
// платформа), мост — `window.TelegramWebviewProxy.postEvent`, ответы клиента — `Telegram.WebView.receiveEvent`
// (безопасные зоны iPhone и кнопки Telegram в полноэкранном режиме). Служба Telegram и ядро — подменой маршрутов
// (`/api/v1/telegram/app/*` — ответы `services/telegram/internal/api`, `/api/v1/rooms/*` — снимок встречи).
// Кадры шага 3 (вход во встречу беседы) — в ночной и дневной теме Telegram: место без встречи у админа
// («Создать встречу») и у участника, «откройте из беседы», отказы службы (заголовок и пояснение — пара из
// каталога), «вы уже в другой встрече», сама встреча беседы (без кода, приглашения и звезды) и её конец с
// «Вернуться во встречу». Язык интерфейса — из Telegram (`language_code`): кадр `not-member-en` — Telegram
// по-английски на русском устройстве. Плюс «откройте из Telegram» вне его. Рядом — report.json: переполнение по
// ширине у каждого кадра (цель — 0).
import { mkdirSync, writeFileSync } from 'node:fs';
import { chromium } from '@playwright/test';

const base = process.argv[2] ?? 'http://127.0.0.1:4317';
const out = process.argv[3] ?? '../backlog/screens/telegram/after';
mkdirSync(out, { recursive: true });

const NIGHT = {
  bg_color: '#212d3b',
  secondary_bg_color: '#151e27',
  section_bg_color: '#1d2733',
  text_color: '#ffffff',
  hint_color: '#7d8b99',
  link_color: '#5eabe1',
  accent_text_color: '#64b5ef',
  button_color: '#2481cc',
  button_text_color: '#ffffff',
  destructive_text_color: '#ee686f',
};
const DAY = {
  bg_color: '#ffffff',
  secondary_bg_color: '#f0f0f0',
  text_color: '#000000',
  hint_color: '#707579',
  link_color: '#3390ec',
  button_color: '#3390ec',
  button_text_color: '#ffffff',
};
/** `initData`: человек Иван; `language` — его язык в Telegram (`language_code`), без него — не назван. */
const data = (language) =>
  'auth_date=1760000000&hash=0000&signature=abc&user=' +
  encodeURIComponent(
    JSON.stringify({ id: 5, first_name: 'Ivan', ...(language ? { language_code: language } : {}) }),
  ) +
  '&start_param=pAAAAAAAAAAAAAAAAAAAAAA&chat_type=supergroup&chat_instance=-42';
const hash = (theme, language) =>
  '#' +
  new URLSearchParams({
    tgWebAppData: data(language),
    tgWebAppVersion: '9.1',
    tgWebAppPlatform: 'ios',
    tgWebAppStartParam: 'pAAAAAAAAAAAAAAAAAAAAAA',
    tgWebAppThemeParams: JSON.stringify(theme),
  }).toString();

const bridge = () => {
  const events = (window.__tgEvents = []);
  const reply = (name, data) => setTimeout(() => window.Telegram?.WebView?.receiveEvent?.(name, data), 10);
  window.TelegramWebviewProxy = {
    postEvent(name, raw) {
      events.push(name);
      if (name === 'web_app_request_viewport')
        reply('viewport_changed', { height: 844, width: 390, is_expanded: true, is_state_stable: true });
      if (name === 'web_app_request_safe_area')
        reply('safe_area_changed', { top: 47, bottom: 34, left: 0, right: 0 });
      if (name === 'web_app_request_content_safe_area')
        reply('content_safe_area_changed', { top: 46, bottom: 0, left: 0, right: 0 });
      if (name === 'web_app_request_fullscreen') reply('fullscreen_changed', { is_fullscreen: true });
      void raw;
    },
  };
};

// Ответы службы Telegram — те же формы, что у `services/telegram/internal/api`.
const ROOM = '0b7c2f1e-5d4a-4c3b-9a8e-7f6d5c4b3a21';
const OTHER = '1c8d3e2f-6e5b-4d4c-8b9f-8e7d6c5b4a32';
const topic = { id: 'pAAAAAAAAAAAAAAAAAAAAAA', chatTitle: 'ДОТА: вечерний состав', topicName: 'Север' };
const welcome = (extra = {}) => ({
  session: 'session-token',
  user: { name: 'Иван', language: 'ru' },
  place: topic,
  role: 'member',
  meeting: null,
  ...extra,
});
const refusal = (status, code, detail, extra = {}) => ({ status, json: { code, detail, ...extra } });
const now = Date.now();
const snapshot = {
  id: ROOM,
  mediaNode: 'main',
  mediaMoves: 0,
  title: 'Север',
  code: '123456789',
  sequence: 3,
  createdAt: now - 600_000,
  startedAt: now - 425_000,
  closedAt: null,
  approvalRequired: false,
  integrationsAllowed: true,
  participants: [
    { id: 'self', name: 'Иван', avatar: '', status: 'CONNECTED', owner: true, generation: 0 },
    { id: 'anna', name: 'Аня', avatar: '', status: 'CONNECTED', owner: false, generation: 0 },
    { id: 'oleg', name: 'Олег', avatar: '', status: 'CONNECTED', owner: false, generation: 0 },
  ].map((person) => ({ recoveryDeadline: null, screen: false, service: null, ...person })),
  messages: [],
  serverTime: now,
  watch: null,
  poker: null,
  durak: null,
  pokerGamesAt: 0,
  durakGamesAt: 0,
  you: { can: ['room.settings', 'room.close', 'participant.approve'] },
};
const admission = {
  roomId: ROOM,
  participantId: 'self',
  credential: 'credential',
  inviteUrl: null,
  recoverySeconds: 60,
  snapshot,
};

const SCENES = {
  // Мимо Telegram — объяснение и дорога в Cord.
  outside: { telegram: false },
  // Открыт из лички бота: встречи живут в беседах.
  lobby: { session: () => ({ json: welcome({ place: null, role: null }) }) },
  // Админ темы без встречи: название по теме и «Создать встречу».
  create: { session: () => ({ json: welcome({ role: 'admin' }) }) },
  // Админ беседы без тем, в названии эмодзи — кружок берёт графему целиком.
  'create-chat': {
    session: () => ({
      json: welcome({
        role: 'admin',
        place: { ...topic, chatTitle: '🎮 Игры по пятницам', topicName: null },
      }),
    }),
  },
  // Участник без встречи.
  empty: { session: () => ({ json: welcome() }) },
  // Пересланная дверь у не-участника — без названий беседы и встречи.
  'not-member': {
    session: () => refusal(403, 'TG_NOT_MEMBER', 'Встреча — только для участников этой беседы'),
  },
  // Тот же отказ у человека с Telegram по-английски на русском устройстве — язык из Telegram.
  'not-member-en': {
    language: 'en',
    session: () => refusal(403, 'TG_NOT_MEMBER', 'Встреча — только для участников этой беседы'),
  },
  // Бота убрали из беседы.
  'place-gone': { session: () => refusal(410, 'TG_PLACE_GONE', 'Cord больше нет в этой беседе или теме') },
  // Встречу сняли с беседы между открытием и входом.
  'no-meeting': {
    session: () => ({ json: welcome({ meeting: { roomId: ROOM, title: 'Север' } }) }),
    enter: () => refusal(404, 'TG_NO_MEETING', 'Встречи пока нет. Её создаёт администратор беседы'),
  },
  // Служба не готова.
  off: { session: () => refusal(503, 'TG_OFF', 'Cord в Telegram сейчас недоступен. Попробуйте позже') },
  // Уже в другой встрече.
  elsewhere: {
    session: () => ({ json: welcome({ meeting: { roomId: ROOM, title: 'Север' } }) }),
    enter: () =>
      refusal(409, 'ALREADY_IN_MEETING', 'Вы уже во встрече «Пятничный созвон»', {
        roomId: OTHER,
        title: 'Пятничный созвон',
      }),
  },
  // Встреча беседы: шапка без кода, приглашения и звезды; медиа не подключается (сервера нет) — «Подключаемся…».
  meeting: {
    session: () => ({ json: welcome({ meeting: { roomId: ROOM, title: 'Север' } }) }),
    enter: () => ({ json: admission }),
    wait: '.meeting-header',
  },
  // Конец встречи (вход закончился после обрыва) — «Вернуться во встречу» и «Закрыть».
  ended: {
    session: () => ({ json: welcome({ meeting: { roomId: ROOM, title: 'Север' } }) }),
    enter: () => ({ json: admission }),
    room: () => refusal(410, 'SESSION_ENDED', 'Вход во встречу закончился. Войдите снова'),
    wait: '.ended-stage',
  },
};

const report = [];

async function shot(browser, name, scene, theme) {
  const context = await browser.newContext({
    viewport: { width: 390, height: 844 },
    deviceScaleFactor: 2,
    locale: 'ru-RU',
  });
  const page = await context.newPage();
  if (scene.telegram !== false) await page.addInitScript(bridge);
  const answer = async (route, make) => {
    const { status = 200, json } = make();
    await route.fulfill({ status, json, headers: { 'Content-Type': 'application/json' } });
  };
  await page.route('**/api/v1/telegram/app/session', (route) => answer(route, scene.session));
  await page.route('**/api/v1/telegram/app/enter', (route) => answer(route, scene.enter));
  await page.route('**/api/v1/capabilities', (route) => route.fulfill({ json: {} }));
  await page.route(/\/api\/v1\/(t|client-errors)$/, (route) => route.fulfill({ status: 204 }));
  // Ядро встречи: снимок — как при входе (или отказ — конец встречи), команды — подтверждаются, медиа ждёт.
  await page.route(/\/api\/v1\/rooms\/[^/]+$/, (route) =>
    scene.room ? answer(route, scene.room) : route.fulfill({ json: snapshot }),
  );
  await page.route(/\/api\/v1\/rooms\/[^/]+\/commands$/, (route) => route.fulfill({ json: { sequence: 3 } }));
  await page.route(/\/api\/v1\/rooms\/[^/]+\/media\/token$/, () => {});
  await page.routeWebSocket(/\/api\/v1\/events/, () => {});
  await page.goto(`${base}/tg.html${scene.telegram === false ? '' : hash(theme, scene.language)}`);
  await page.locator('#cord-boot').waitFor({ state: 'detached', timeout: 15000 });
  await page
    .locator(scene.wait ?? 'h1')
    .first()
    .waitFor({ timeout: 15000 });
  await page.waitForTimeout(scene.room ? 2600 : 500);
  if (scene.wait) await page.locator(scene.wait).first().waitFor({ timeout: 15000 });
  await page.screenshot({ path: `${out}/${name}.png` });
  const overflow = await page.evaluate(
    () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
  );
  const profile = await page.evaluate(() => localStorage.getItem('cord:profile:v1'));
  const events = await page.evaluate(() => window.__tgEvents ?? []);
  report.push({ name, overflow, profile: profile !== null });
  console.log(
    `${name}: переполнение ${overflow}px, профиль устройства ${profile === null ? 'нет' : 'ЕСТЬ'}, Telegram: ${[...new Set(events)].join(' ')}`,
  );
  await context.close();
}

const browser = await chromium.launch();
await shot(browser, 'tg-outside-390', SCENES.outside);
for (const [scene, setup] of Object.entries(SCENES)) {
  if (setup.telegram === false) continue;
  await shot(browser, `tg-${scene}-night-390`, setup, NIGHT);
  await shot(browser, `tg-${scene}-day-390`, setup, DAY);
}
await browser.close();
writeFileSync(`${out}/report.json`, JSON.stringify(report, null, 2) + '\n');
const bad = report.filter((row) => row.overflow > 0 || row.profile);
if (bad.length) {
  console.error('Плохие кадры:', bad);
  process.exitCode = 1;
}
