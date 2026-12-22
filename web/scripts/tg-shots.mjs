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
// Шаг 3.1: адрес с `tgWebAppData` без моста Telegram (SEC-009) — «откройте из Telegram»; «Cord не видит участников
// беседы» (M3); тема без имени (L1); отказ ядра при создании — назад к полю (L8); конец входа во встречу беседы
// (`403 TELEGRAM_ONLY`). Четвёртый аргумент — только эти сцены, через запятую.
// Шаг 3.1, задача 8: настройки встречи беседы — «Входят участники беседы» вместо выбора входа (M7); настройки
// Cord в Mini App — без «Аккаунтов», картинки профиля и выбора темы (L3, L2); Telegram сменил тему посреди
// встречи — встреча следует (кадр `night` открыт ночью и переключён на день, `day` — наоборот).
// Шаг 4а, задача 7: люди беседы в облике Telegram — фото по адресу службы (`/api/v1/telegram/media/<ключ>`), значок
// Telegram на лице в списке и знак после имени на плитке; вычищенное фото — буква, и тот же адрес больше не просится
// (в строке кадра — сколько раз браузер спросил каждую картинку). Эти кадры — на 390 и 1440 (`widths` у сцены).
// Шаг 4а, задача 8: встреча беседы называется как беседа или тема — создать её одной кнопкой, без поля названия
// (беседа и тема); кружок места — фото беседы со службы, у темы — эмодзи значком (фото вычищено — буква); отказ
// создания — экран отказа с «Повторить»; настройки встречи беседы — название текстом и строка «из Telegram» (390 и
// 1440); настройки Cord в Mini App — без «Профиля» и карточки профиля над поиском.
// Шаг 5, задача 7: хаб — Mini App из лички бота (запуск без `start_param`, `app/session` с `hub: true`, `app/hub`
// подменой): каркас с плавающей панелью вкладок, сцена на каждую вкладку (`hub-home`, `hub-friends`, `hub-shop`,
// `hub-profile`) на 390 и 320. Названия мест — длинные: строка режется многоточием, а не уводит страницу вбок.
// Шаг 5, задача 8: «Главная» — три идущие встречи (самая людная — карточкой с лицами в кольце «идёт» и «+N»,
// остальные — строками) и «Мои беседы» (фото беседы, эмодзи темы, кружок цвета темы, тема без имени, «Встречи пока
// нет»), она же прокрученная до конца (`hub-home-end`: последняя строка над панелью); пустая «Главная»; «Друзья» — во
// встречах и все, пустые «Друзья»; «Главная» и «Друзья» по-немецки (`-de`: самые длинные подписи). Плюс «Главная» в
// дневной теме iOS, где секции белые, как фон (`hub-home-ios`): группы и панель должны оставаться отличимы. Вычищенное
// фото лица — буква, и адрес спрошен один раз на всю страницу (память неудач общая на лица и знаки мест).
// Шаг 5, задача 9: «Профиль» (`app/me` подменой) — с фото из Telegram, со своим фото (в меню карандаша — «Вернуть фото
// из Telegram»), без фото (буква и пятно цвета её пары), с включённой «Невидимкой», диалог «Удалить мои данные?», лист
// «Поддержка» с контактом и экран «Данные удалены» после `DELETE app/me`; «Профиль» по-немецки и в дневной iOS;
// «Магазин» — сцена «Скоро».
// Итоговая проверка шага 5: смена темы iOS посреди встречи с открытым чатом (`theme-switch-ios`: день → ночь и ночь →
// день) — у корня только переменные новой темы.
// Шаг 4б, задача 6: панель «Подключить Telegram» в обычном вебе Cord (`web-*`, не Mini App): встреча открыта из
// недавних этой вкладки (`/room/<id>` и её запись в sessionStorage), ядро и служба Telegram — подменой маршрутов
// (`/api/v1/telegram/catalog`, `rooms/<id>`, `rooms/<id>/codes`). Состояния: витрина с готовой карточкой Telegram,
// согласие, код с QR и отсчётом, устаревший код, отказ выдачи, привязанная встреча (в шапке ни кода, ни приглашения),
// «Это я» включено, вопросы «Это я» и «Отвязать», служба не ответила. Ширины 390 и 1440, тема Cord — ночь и день.
// Шаг 4б, задача 7: Mini App — место без встречи у админа («Создать встречу», «Привязать существующую», «Как это
// работает»), ввод кода (телефон со сканером QR и ПК без него), отказ кода под полем, «У темы уже есть встреча»; лист
// «Встреча беседы» у админа (дверь удалили, Cord не может закреплять) и у создателя встречи, не админа; второй шаг
// «Отвязать»; «Темы»; запуск по коду из камеры (`pick-*`: выбор беседы, темы форума, подсказка без `requestChat`, код
// не подошёл). Обычный веб: участник привязанной встречи видит, что она привязана, а не «Скоро» (`web-shelf-member`);
// вопрос «Это я» — с избранным и без (`web-host-ask`, `web-host-ask-saved`).
// Итоговая проверка волны 4б-1: те же панель Cord и привязка в Mini App по-немецки (`-de`, ночь, 390: самые длинные
// подписи) — согласие, код, привязанная встреча и вопрос «Это я»; место без встречи, ввод кода, отказ, «уже есть
// встреча», лист, второй шаг «Отвязать», «Темы» и выбор беседы с телефона. Все сцены шага 4б — одним прогоном, чтобы
// report.json покрывал каждую: четвёртым аргументом `step4b` (`web-*`, `bind-*`, `place-sheet*`, `topics*`, `pick-*`
// и пустая «Главная»).
// Шаг 4б, волна 2 (задача 11): гостевые пропуски. Mini App — лист «Пригласить гостя» (`invite-guest*`: лист до выдачи
// — только список и «Создать ссылку», Ruling 23; билет со ссылкой после «Создать ссылку», остаток «из 10», список с
// «Отозвать» — вошедший гость, забранный без входа и ждущий, второй шаг отзыва, предел), его кнопка первой в листе
// «Встреча беседы» (`place-sheet*` — те же сцены), гость в списке людей и на плитке (`people-guest*`). Обычный веб —
// страница гостя `/g#<пропуск>` (`guest-*`): билет с полем имени, второе устройство («Пропуск уже использован»), пропуск
// погас, встреча не идёт, ссылка неполная, «вы уже в другой встрече» и сама встреча гостя; служба (`passes/look`,
// `passes/enter`) и ядро — подменой. Проверка утечки — по каждому запросу страницы (`page.on('request')`, и
// навигации, и сокеты): ни пропуска, ни ключа гостя в адресе (фрагмент браузер не отправляет — он не в счёт). Все они
// входят в `step4b`.
// Волна оформления (22.12.2026): два облика Mini App. Пятый аргумент — облик кадров: `cord` (фирменный, он же по
// умолчанию — без аргумента устройство ничего не помнит) или `telegram` («Как в Telegram»); выбор кладётся в
// `localStorage` до загрузки страницы, как его помнит устройство. Новые сцены хаба: «Сейчас тихо» (`hub-home-idle`:
// беседы есть, никто не сидит), смена вкладки и нажатие на видео (`hub-motion`: рядом с кадром — `.webm`, движение
// смотрится покадрово), выбор облика в «Профиле» (`hub-profile-look`: нажат «Как в Telegram»). Четвёртым аргументом
// `look` — все сцены, которых коснулся облик (хаб, место, отказы, «вне Telegram»).
import { mkdirSync, renameSync, writeFileSync } from 'node:fs';
import { chromium } from '@playwright/test';

const base = process.argv[2] ?? 'http://127.0.0.1:4317';
const out = process.argv[3] ?? '../backlog/screens/telegram/after';
const only = process.argv[4]?.split(',').filter(Boolean) ?? null;
/** Облик, который «помнит устройство»; нет — первый запуск (облик по умолчанию). */
const look = process.argv[5] ?? null;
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
/** Дневная iOS: секции белые, как фон; свои списки Telegram кладёт на вторичный фон #efeff4. */
const IOS_DAY = {
  bg_color: '#ffffff',
  secondary_bg_color: '#efeff4',
  section_bg_color: '#ffffff',
  text_color: '#000000',
  hint_color: '#8e8e93',
  link_color: '#007aff',
  button_color: '#007aff',
  button_text_color: '#ffffff',
};
/** Ночная iOS: фон чёрный, секция и вторичный фон — один цвет #1c1c1d. */
const IOS_NIGHT = {
  bg_color: '#000000',
  secondary_bg_color: '#1c1c1d',
  section_bg_color: '#1c1c1d',
  text_color: '#ffffff',
  hint_color: '#98989e',
  link_color: '#3e88f7',
  accent_text_color: '#3e88f7',
  button_color: '#3e88f7',
  button_text_color: '#ffffff',
  destructive_text_color: '#eb5545',
  section_separator_color: '#545458',
};
/**
 * Дневная iOS целиком — с разделителем секций (#c8c7cc), как её присылает Telegram. SDK сливает новую тему с прежней
 * (`theme_changed`): ключ, которого в новой теме нет, остаётся от прежней, — поэтому сцена смены темы шлёт полные
 * палитры, а не урезанную `IOS_DAY`.
 */
const IOS_DAY_FULL = { ...IOS_DAY, section_separator_color: '#c8c7cc' };
/**
 * `initData`: человек Иван; `language` — его язык в Telegram (`language_code`), без него — не назван. `door: false` —
 * Mini App открыт из лички бота (хаб, шаг 5): ни места, ни беседы в запуске нет.
 */
const data = (language, door = true, start = null) =>
  'auth_date=1760000000&hash=0000&signature=abc&user=' +
  encodeURIComponent(
    JSON.stringify({ id: 5, first_name: 'Ivan', ...(language ? { language_code: language } : {}) }),
  ) +
  (door
    ? '&start_param=pAAAAAAAAAAAAAAAAAAAAAA&chat_type=supergroup&chat_instance=-42'
    : start
      ? `&start_param=${start}&chat_type=sender`
      : '&chat_type=sender');
/**
 * Хэш запуска Mini App. Шаг 4б: `launch.start` — длинный код привязки вместо места (камера телефона навелась на QR в
 * Cord), `launch.platform` — платформа Telegram (`tdesktop` — без сканера QR), `launch.version` — версия Mini Apps
 * (`9.6` — клиент умеет выбирать беседу, `requestChat`).
 */
const hash = (theme, language, door = true, launch = {}) =>
  '#' +
  new URLSearchParams({
    tgWebAppData: data(language, door, launch.start),
    tgWebAppVersion: launch.version ?? '9.1',
    tgWebAppPlatform: launch.platform ?? 'ios',
    ...(door ? { tgWebAppStartParam: 'pAAAAAAAAAAAAAAAAAAAAAA' } : {}),
    ...(launch.start ? { tgWebAppStartParam: launch.start } : {}),
    tgWebAppThemeParams: JSON.stringify(theme),
  }).toString();

const bridge = () => {
  const events = (window.__tgEvents = []);
  const reply = (name, data) => setTimeout(() => window.Telegram?.WebView?.receiveEvent?.(name, data), 10);
  window.TelegramWebviewProxy = {
    postEvent(name, raw) {
      events.push(name);
      if (name === 'web_app_request_viewport')
        reply('viewport_changed', {
          height: window.innerHeight,
          width: window.innerWidth,
          is_expanded: true,
          is_state_stable: true,
        });
      if (name === 'web_app_request_safe_area')
        reply('safe_area_changed', { top: 47, bottom: 34, left: 0, right: 0 });
      if (name === 'web_app_request_content_safe_area')
        reply('content_safe_area_changed', { top: 46, bottom: 0, left: 0, right: 0 });
      if (name === 'web_app_request_fullscreen') reply('fullscreen_changed', { is_fullscreen: true });
      // Шаг 4б: выбор беседы — человек выбрал её сразу, Telegram отдал её боту.
      if (name === 'web_app_request_chat') reply('requested_chat_sent', {});
      void raw;
    },
  };
};

// Ответы службы Telegram — те же формы, что у `services/telegram/internal/api`.
const ROOM = '0b7c2f1e-5d4a-4c3b-9a8e-7f6d5c4b3a21';
const OTHER = '1c8d3e2f-6e5b-4d4c-8b9f-8e7d6c5b4a32';
const topic = {
  id: 'pAAAAAAAAAAAAAAAAAAAAAA',
  chatTitle: 'ДОТА: вечерний состав',
  topicName: 'Север',
  topic: true,
};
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
  // Встреча беседы: название задаёт Telegram (шаг 4а, ядро — `409 TITLE_LOCKED` на другое).
  titleLocked: true,
};
const admission = {
  roomId: ROOM,
  participantId: 'self',
  credential: 'credential',
  inviteUrl: null,
  recoverySeconds: 60,
  snapshot,
};

// Шаг 4а: картинки людей — служба со своего домена. Фото — рисунком SVG (служба отдаёт JPEG и PNG, но кадру важен
// кружок, а не кодек); вычищенное — 404, как у службы после уборки.
const photo = (from, to, skin) =>
  `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 160 160"><defs><linearGradient id="g" x1="0" y1="0" ` +
  `x2="1" y2="1"><stop offset="0" stop-color="${from}"/><stop offset="1" stop-color="${to}"/></linearGradient>` +
  `</defs><rect width="160" height="160" fill="url(#g)"/><circle cx="80" cy="66" r="30" fill="${skin}"/>` +
  `<path d="M22 160c4-36 28-54 58-54s54 18 58 54z" fill="${skin}"/></svg>`;
const PHOTOS = {
  Ivan0aaaaaaaaaaaaaaaaa: photo('#3a6ea5', '#173a5e', '#f1c7a5'),
  Anna0aaaaaaaaaaaaaaaaa: photo('#c7795b', '#6d3b2c', '#e9b48f'),
};
const GONE = 'Gone0aaaaaaaaaaaaaaaaa';
// Шаг 5, задача 9: своё фото человека в профиле хаба — тоже картинка службы.
PHOTOS.Own00aaaaaaaaaaaaaaaaa = photo('#8b5cf6', '#2e1065', '#f6d2b8');
const media = (key) => `/api/v1/telegram/media/${key}`;
// Шаг 4а, задача 8: фото беседы (знак клана на градиенте) и эмодзи темы (пламя с прозрачными краями, как у
// стикеров-эмодзи Telegram) — тоже со службы.
PHOTOS.Chat0aaaaaaaaaaaaaaaaa =
  `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 160 160"><defs><linearGradient id="c" x1="0" y1="0" ` +
  `x2="1" y2="1"><stop offset="0" stop-color="#d9480f"/><stop offset="1" stop-color="#5f1d0a"/></linearGradient>` +
  `</defs><rect width="160" height="160" fill="url(#c)"/><path d="M80 30l42 15v30c0 27-18 44-42 53-24-9-42-26-42-53` +
  `V45z" fill="#fff4e6"/><path d="M80 56l7 15 16 2-12 11 3 16-14-8-14 8 3-16-12-11 16-2z" fill="#c2410c"/></svg>`;
PHOTOS.Emoj0aaaaaaaaaaaaaaaaa =
  `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100"><defs><linearGradient id="f" x1="0" y1="1" ` +
  `x2="0" y2="0"><stop offset="0" stop-color="#f03e3e"/><stop offset="1" stop-color="#ffc53d"/></linearGradient>` +
  `</defs><path d="M52 4c3 20 28 30 28 56a30 30 0 0 1-60 0c0-15 9-24 16-32 1 11 6 16 11 18-3-17 0-30 5-42z" ` +
  `fill="url(#f)"/><path d="M50 56c3 9 14 13 14 25a14 14 0 0 1-28 0c0-9 7-15 14-25z" fill="#fff3bf"/></svg>`;
/** Тема с фото беседы и своим эмодзи. */
const pictured = {
  ...topic,
  picture: media('Chat0aaaaaaaaaaaaaaaaa'),
  emoji: media('Emoj0aaaaaaaaaaaaaaaaa'),
};
const telegramPeople = {
  ...snapshot,
  participants: [
    { id: 'self', name: 'Иван', avatar: media('Ivan0aaaaaaaaaaaaaaaaa'), owner: true },
    { id: 'anna', name: 'Аня', avatar: media('Anna0aaaaaaaaaaaaaaaaa'), owner: false },
    // Фото вычистили, пока встреча шла: буква, как без картинки.
    { id: 'oleg', name: 'Олег', avatar: media(GONE), owner: false },
    // Без фото (скрыто приватностью) и с длинным именем: на плитке сетки — имя целиком и знак после него; в полосе
    // лиц над открытым списком знака в подписи нет — вся ширина у имени, значок стоит на лице в списке.
    { id: 'maria', name: 'Мария Константинопольская', avatar: '', owner: false },
  ].map((person) => ({
    recoveryDeadline: null,
    screen: false,
    service: null,
    status: 'CONNECTED',
    generation: 0,
    via: 'telegram',
    ...person,
  })),
};

/** Встреча с перепиской: сообщения Ани и Олега и своё. */
const chatting = {
  ...snapshot,
  messages: [
    ['m1', 'anna', 'Аня', 'Привет! Заходите, начинаем через пять минут'],
    ['m2', 'oleg', 'Олег', 'Я уже тут, жду остальных'],
    ['m3', 'self', 'Иван', 'Иду, захвачу карту'],
    ['m4', 'anna', 'Аня', 'Отлично'],
  ].map(([id, participantId, name, text], index) => ({
    id,
    participantId,
    name,
    text,
    createdAt: now - (300 - index * 60) * 1000,
    expiresAt: now + 86_400_000,
  })),
};

// Шаг 5: хаб. Места — с длинными названиями (тема из 40 знаков, беседа длиннее строки): строка режется многоточием.
const hubPlace = (id, chatTitle, topicName, extra = {}) => ({
  id,
  chatTitle,
  topicName,
  topic: topicName !== null,
  picture: null,
  emoji: null,
  color: topicName ? '#6FB9F0' : null,
  meeting: true,
  openedAt: '2026-12-12T18:03:11Z',
  ...extra,
});
const GAMES = 'Игры по вечерам и выходным с друзьями';
const P = {
  dota: 'pBBBBBBBBBBBBBBBBBBBBBB',
  north: 'pCCCCCCCCCCCCCCCCCCCCCC',
  friday: 'pDDDDDDDDDDDDDDDDDDDDDD',
  unnamed: 'pEEEEEEEEEEEEEEEEEEEEEE',
  quiet: 'pFFFFFFFFFFFFFFFFFFFFFF',
  south: 'pGGGGGGGGGGGGGGGGGGGGGG',
};
const hubPlaces = [
  // Тема с эмодзи на фото беседы; идёт, самая людная.
  hubPlace(P.dota, GAMES, 'DOTA: вечерний состав и разбор матчей', {
    picture: media('Chat0aaaaaaaaaaaaaaaaa'),
    emoji: media('Emoj0aaaaaaaaaaaaaaaaa'),
    openedAt: '2026-12-12T20:10:00Z',
  }),
  // Тема без эмодзи: кружок её цвета с буквой; беседа без фото — буква беседы.
  hubPlace(P.north, 'Северный клуб', 'Север', { color: '#FFD67E', openedAt: '2026-12-12T19:00:00Z' }),
  // Беседа целиком, в названии эмодзи; идёт, но я её не открывал — в «Моих беседах» её нет.
  hubPlace(P.friday, '🎮 Пятничный созвон', null, { openedAt: null }),
  // Тема без имени (имя службе неизвестно) — «Тема», беседа под ней.
  hubPlace(P.unnamed, 'Книжный клуб', null, {
    topic: true,
    color: '#CB86DB',
    openedAt: '2026-12-11T09:00:00Z',
  }),
  // Встреча есть, никто не сидит — справа пусто.
  hubPlace(P.quiet, 'Работа', 'Планёрка', { color: '#8EEE98', openedAt: '2026-12-10T08:30:00Z' }),
  // Встречи нет — «Встречи пока нет».
  hubPlace(P.south, 'Дача', null, { meeting: false, openedAt: '2026-12-09T12:00:00Z' }),
];
const face = (name, key = null) => ({ name, avatar: key ? media(key) : null });
const hubAnswer = {
  live: [
    {
      place: P.dota,
      people: 7,
      faces: [
        face('Аня', 'Anna0aaaaaaaaaaaaaaaaa'),
        face('Олег', GONE),
        face('Маша'),
        face('Иван Петров', 'Ivan0aaaaaaaaaaaaaaaaa'),
        face('Пётр'),
      ],
    },
    { place: P.north, people: 2, faces: [face('Лена'), face('Вика', 'Anna0aaaaaaaaaaaaaaaaa')] },
    { place: P.friday, people: 3, faces: [face('Ира', GONE), face('Женя')] },
  ],
  places: hubPlaces,
  friends: [
    { id: 'aaaaaaaaaaaaaaa1', name: 'Маша', avatar: null, place: P.dota },
    { id: 'aaaaaaaaaaaaaaa2', name: 'Олег', avatar: media(GONE), place: P.friday },
    { id: 'aaaaaaaaaaaaaaa3', name: 'Аня', avatar: media('Anna0aaaaaaaaaaaaaaaaa'), place: null },
    { id: 'aaaaaaaaaaaaaaa4', name: 'Мария Константинопольская-Ахматова', avatar: null, place: null },
    { id: 'aaaaaaaaaaaaaaa5', name: 'Пётр', avatar: null, place: null },
  ],
};
const emptyHub = { live: [], places: [], friends: [] };
/** Профиль человека в хабе (`app/me`, задача 6): фото из Telegram, номер Cord, «Невидимка» выключена. */
const me = (extra = {}) => ({
  name: 'Иван Петров',
  username: 'ivan',
  avatar: media('Ivan0aaaaaaaaaaaaaaaaa'),
  avatarOwn: false,
  cordNo: '#CORD-51971',
  invisible: false,
  ...extra,
});
/** Открыть вкладку хаба по её подписи в панели. */
const openTab = async (page, tab) => {
  await page.locator('.tg-tabbar').getByRole('button', { name: tab }).click();
  await page.waitForTimeout(300);
};
/** Хаб, открыт на вкладке `tab` (подпись в панели — по-русски); `answer` — ответ `app/hub`. */
const hubScene = (tab, answer = hubAnswer, extra = {}) => ({
  door: false,
  widths: [390, 320],
  session: () => ({ json: welcome({ place: null, role: null, hub: true }) }),
  hub: () => ({ json: answer }),
  wait: '.tg-tabbar',
  act: tab ? (page) => openTab(page, tab) : undefined,
  ...extra,
});

// Шаг 4б, задача 7: длинный код из QR (камера телефона), лист «Встреча беседы» и «Темы» — ответы службы.
const BIND_LONG = 'kQ3vN8mZx1Lr7TbYw2PcHsA';
const codeWelcome = (link) => welcome({ place: null, role: null, meeting: null, hub: true, link });
const placeSheet = (extra = {}) => ({
  roomId: ROOM,
  title: 'Север',
  method: 'code',
  boundAt: '2026-12-13T11:00:00Z',
  boundBy: { name: 'Иван Петров', username: 'ivan_petrov' },
  door: 'pinned',
  canPin: true,
  canTopics: true,
  forum: true,
  ...extra,
});
const topicsAnswer = {
  general: { place: 'pAAAAAAAAAAAAAAAAAAAAAA', meeting: null },
  topics: [
    {
      place: 'pHHHHHHHHHHHHHHHHHHHHHH',
      name: 'DOTA: вечерний состав и разбор матчей',
      emoji: media('Emoj0aaaaaaaaaaaaaaaaa'),
      color: 0x6fb9f0,
      closed: false,
      meeting: { roomId: ROOM, title: 'DOTA' },
    },
    {
      place: 'pIIIIIIIIIIIIIIIIIIIIII',
      name: 'Север',
      emoji: null,
      color: 0xffd67e,
      closed: false,
      meeting: null,
    },
    {
      place: 'pJJJJJJJJJJJJJJJJJJJJJJ',
      name: 'Книжный клуб',
      emoji: null,
      color: 0xcb86db,
      closed: false,
      meeting: null,
    },
    {
      place: 'pKKKKKKKKKKKKKKKKKKKKKK',
      name: 'Архив',
      emoji: null,
      color: 0x8eee98,
      closed: true,
      meeting: null,
    },
  ],
};
/** Создатель встречи Cord, вошедший из Telegram «Это я», — у него право `telegram.link`, а в беседе он не админ. */
const ownerSnapshot = { ...snapshot, you: { can: [...snapshot.you.can, 'telegram.link'] } };
/** Лист «Встреча беседы» — кнопкой в шапке встречи; `name` — подпись кнопки и листа на языке сцены. */
async function openPlaceSheet(page, name = 'Встреча беседы') {
  await page.getByRole('button', { name }).click();
  await page.getByRole('dialog', { name }).waitFor({ timeout: 15000 });
  await page.waitForTimeout(400);
}

// ---------- Шаг 4б, волна 2: гостевые пропуски ----------
/** Пропуск гостя — во фрагменте страницы `/g`, выдуманный. */
const GUEST_PASS = 'GsTpAsSgStPaSsGsTpAsS1';
const passUrl = `https://cord.online/g#${GUEST_PASS}`;
/** Срок пропуска: через сутки от «сейчас» прогона — на корешке и в списке день и время. */
const passUntil = (hours = 24) => new Date(Date.now() + hours * 3600_000).toISOString();
const passItem = (id, state, extra = {}) => ({
  id,
  state,
  entered: false,
  guest: null,
  inviter: 'Иван Петров',
  mine: true,
  expiresAt: passUntil(),
  ...extra,
});
/**
 * Пропуски встречи: выданный только что (`fresh` — после «Создать ссылку»), вошедшая Ольга, забранный без входа (имени
 * служба не знает) и ждущий.
 */
const passList = (mine = 7, extra = [], fresh = true) => ({
  passes: [
    ...(fresh ? [passItem('pass-new-0000001', 'waiting', { expiresAt: passUntil() })] : []),
    passItem('pass-used-000001', 'used', { entered: true, guest: 'Ольга' }),
    passItem('pass-took-000001', 'used', { expiresAt: passUntil(20) }),
    passItem('pass-wait-000001', 'waiting', { expiresAt: passUntil(5) }),
    ...extra,
  ],
  left: { mine, meeting: 40 },
});
/** Список листа: до «Создать ссылку» — без нового пропуска и с остатком на один больше. */
const passesBefore =
  (mine = 6, extra = []) =>
  (issued) => ({ json: issued ? passList(mine, extra) : passList(mine + 1, extra, false) });
/** Встреча беседы с гостями: двое из Telegram, гость с пригласившим, гость без него (тот удалил данные) и длинный. */
const guestPeople = {
  ...snapshot,
  participants: [
    { id: 'self', name: 'Иван', avatar: media('Ivan0aaaaaaaaaaaaaaaaa'), owner: true, via: 'telegram' },
    { id: 'anna', name: 'Аня', avatar: media('Anna0aaaaaaaaaaaaaaaaa'), owner: false, via: 'telegram' },
    { id: 'olga', name: 'Ольга', avatar: '', owner: false, via: 'guest', invitedBy: 'Иван Петров' },
    { id: 'lev', name: 'Лев', avatar: '', owner: false, via: 'guest' },
    {
      id: 'maria',
      name: 'Мария-Антуанетта Гостевая',
      avatar: '',
      owner: false,
      via: 'guest',
      invitedBy: 'Константин Константинопольский',
    },
  ].map((person) => ({
    recoveryDeadline: null,
    screen: false,
    service: null,
    status: 'CONNECTED',
    generation: 0,
    ...person,
  })),
};
/** Список людей встречи: кнопка «Участники» пульта или пункт меню на телефоне. */
async function openPeople(page, labels = { people: 'Участники', more: 'Настройки и действия' }) {
  const button = page.getByRole('button', { name: labels.people, exact: true });
  if (await button.isVisible()) await button.click();
  else {
    await page.getByRole('button', { name: labels.more }).click();
    await page.getByRole('menuitem', { name: labels.people }).click();
  }
  await page.locator('.participant-list').waitFor({ timeout: 15000 });
}
/** Лист «Пригласить гостя» — кнопкой в списке людей; дождаться билета (или строки предела). */
/**
 * Лист «Пригласить гостя» из списка людей: открытие только читает список; `create` — подпись «Создать ссылку» на языке
 * сцены: нажать её и дождаться билета.
 */
async function openInvite(
  page,
  labels = { people: 'Участники', more: 'Настройки и действия' },
  invite = 'Пригласить гостя',
  create = null,
) {
  await openPeople(page, labels);
  await page.locator('.people-panel').getByRole('button', { name: invite }).click();
  const dialog = page.getByRole('dialog', { name: invite });
  await dialog.waitFor({ timeout: 15000 });
  await page.locator('.tg-invite__passes').waitFor({ timeout: 15000 });
  if (create) {
    await dialog.getByRole('button', { name: create }).click();
    await page.locator('.tg-invite .ticket').waitFor({ timeout: 15000 });
  }
  await page.waitForTimeout(400);
}

const SCENES = {
  'hub-home': hubScene(null),
  // Конец «Моих бесед»: последняя строка встаёт над панелью вкладок, а не под ней.
  'hub-home-end': hubScene(null, hubAnswer, {
    act: async (page) => {
      await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
      await page.waitForTimeout(300);
    },
  }),
  'hub-home-empty': hubScene(null, emptyHub),
  // Самые длинные подписи плаката: немецкий «тихо» и французское «Добавить Cord в беседу» (кнопка шире колонки).
  'hub-home-idle-de': hubScene(null, { ...hubAnswer, live: [] }, { language: 'de' }),
  'hub-home-empty-fr': hubScene(null, emptyHub, { language: 'fr' }),
  // Беседы есть, никто не сидит: плакат «Сейчас тихо» и «Зайти первым» в последнюю беседу со встречей.
  'hub-home-idle': hubScene(null, { ...hubAnswer, live: [] }),
  // Бесед со встречей нет вовсе: «Сейчас тихо» без места — «Добавить Cord в беседу».
  'hub-home-idle-none': hubScene(
    null,
    { ...hubAnswer, live: [], places: hubPlaces.map((place) => ({ ...place, meeting: false })) },
    { widths: [390] },
  ),
  // Движение на видео: вкладки туда и обратно, нажатие «Войти» (удержание) — `tg-hub-motion-*.webm`.
  'hub-motion': hubScene(null, hubAnswer, {
    widths: [390],
    film: true,
    me: () => ({ json: me() }),
    act: async (page) => {
      await page.waitForTimeout(700);
      for (const tab of ['Друзья', 'Магазин', 'Профиль', 'Главная']) {
        await page.locator('.tg-tabbar').getByRole('button', { name: tab }).click();
        await page.waitForTimeout(900);
      }
      const enter = await page.getByRole('button', { name: 'Войти' }).boundingBox();
      await page.mouse.move(enter.x + enter.width / 2, enter.y + enter.height / 2);
      await page.mouse.down();
      await page.waitForTimeout(250);
      await page.mouse.move(4, 4);
      await page.mouse.up();
      await page.waitForTimeout(900);
    },
  }),
  // Дневная тема iOS: секции белые, как фон, — группы и панель на вторичном фоне Telegram.
  'hub-home-ios': hubScene(null, hubAnswer, { widths: [390], themes: { day: IOS_DAY } }),
  'hub-friends': hubScene('Друзья'),
  'hub-friends-ios': hubScene('Друзья', hubAnswer, { widths: [390], themes: { day: IOS_DAY } }),
  'hub-friends-empty': hubScene('Друзья', { ...hubAnswer, live: [], friends: [] }),
  // Немецкий — самые длинные подписи из восьми языков: строки режутся многоточием, а не уводят страницу вбок.
  'hub-home-de': hubScene(null, hubAnswer, { language: 'de' }),
  'hub-friends-de': hubScene('Freunde', hubAnswer, { language: 'de' }),
  'hub-shop': hubScene('Магазин'),
  'hub-profile': hubScene('Профиль', hubAnswer, { me: () => ({ json: me() }) }),
  'hub-profile-own': hubScene('Профиль', hubAnswer, {
    me: () => ({ json: me({ avatar: media('Own00aaaaaaaaaaaaaaaaa'), avatarOwn: true }) }),
    act: async (page) => {
      await openTab(page, 'Профиль');
      // Меню карандаша: у своего фото — и «Вернуть фото из Telegram».
      await page.getByRole('button', { name: 'Сменить фото' }).click();
      await page.getByRole('menuitem', { name: 'Вернуть фото из Telegram' }).waitFor();
      await page.waitForTimeout(300);
    },
  }),
  'hub-profile-none': hubScene('Профиль', hubAnswer, { me: () => ({ json: me({ avatar: null }) }) }),
  // «Оформление»: нажат другой облик — страница перекрашена сразу, выбор — в `localStorage` и в облаке Telegram.
  'hub-profile-look': hubScene('Профиль', hubAnswer, {
    widths: [390],
    me: () => ({ json: me() }),
    act: async (page) => {
      await openTab(page, 'Профиль');
      const other = (await page.evaluate(() => document.documentElement.dataset.look)) === 'cord';
      await page.getByRole('button', { name: other ? 'Как в Telegram' : 'Cord', exact: true }).click();
      await page.waitForTimeout(400);
    },
  }),
  // Профиль не загрузился: грустный маскот, причина и «Повторить».
  'hub-profile-failed': hubScene('Профиль', hubAnswer, {
    widths: [390],
    me: () => refusal(503, 'TG_OFF', 'Служба Telegram недоступна.'),
  }),
  // Своё фото: файл выбран — окно кадра (то же, что в настройках Cord), готовая картинка уйдёт кадром 320 px.
  'hub-profile-crop': hubScene('Профиль', hubAnswer, {
    widths: [390],
    me: () => ({ json: me() }),
    act: async (page) => {
      await openTab(page, 'Профиль');
      await page.locator('.tg-profile input[type="file"]').setInputFiles('public/icon-512.png');
      await page.getByRole('dialog').waitFor();
      await page.waitForTimeout(500);
    },
  }),
  'hub-profile-invisible': hubScene('Профиль', hubAnswer, {
    me: () => ({ json: me({ invisible: true, username: null }) }),
  }),
  'hub-profile-erase': hubScene('Профиль', hubAnswer, {
    me: () => ({ json: me() }),
    act: async (page) => {
      await openTab(page, 'Профиль');
      await page.getByRole('button', { name: 'Удалить мои данные' }).click();
      await page.getByRole('dialog', { name: 'Удалить мои данные?' }).waitFor();
      await page.waitForTimeout(400);
    },
  }),
  'hub-profile-support': hubScene('Профиль', hubAnswer, {
    me: () => ({ json: me() }),
    act: async (page) => {
      await openTab(page, 'Профиль');
      await page.getByRole('button', { name: 'Поддержка' }).click();
      await page.getByRole('textbox', { name: /Как с вами связаться/ }).waitFor({ timeout: 15000 });
      await page.waitForTimeout(500);
    },
  }),
  'hub-erased': hubScene('Профиль', hubAnswer, {
    me: () => ({ json: me() }),
    // До удаления — хаб, после — экран итога.
    wait: '.tg-tabbar, h1',
    act: async (page) => {
      await openTab(page, 'Профиль');
      await page.getByRole('button', { name: 'Удалить мои данные' }).click();
      const dialog = page.getByRole('dialog', { name: 'Удалить мои данные?' });
      await dialog.getByRole('button', { name: 'Удалить мои данные' }).click();
      await page.getByRole('heading', { name: 'Данные удалены' }).waitFor();
    },
  }),
  'hub-profile-de': hubScene('Profil', hubAnswer, { language: 'de', me: () => ({ json: me() }) }),
  'hub-profile-ios': hubScene('Профиль', hubAnswer, {
    widths: [390],
    themes: { day: IOS_DAY },
    me: () => ({ json: me() }),
  }),
  // Мимо Telegram — объяснение и дорога в Cord.
  outside: { telegram: false },
  // Ссылка с `tgWebAppData` в обычном браузере (SEC-009): параметры запуска есть, моста нет — то же объяснение.
  'outside-address': { telegram: 'address' },
  // Открыт из лички бота: встречи живут в беседах.
  lobby: { session: () => ({ json: welcome({ place: null, role: null }) }) },
  // Админ темы без встречи: «Встреча называется как тема» и одна кнопка; кружок — фото беседы и эмодзи темы.
  create: { session: () => ({ json: welcome({ role: 'admin', place: pictured }) }) },
  // Админ беседы без тем: «Встреча называется как беседа»; кружок — фото беседы, эмодзи у беседы нет.
  'create-chat': {
    session: () => ({
      json: welcome({
        role: 'admin',
        place: { ...pictured, chatTitle: '🎮 Игры по пятницам', topicName: null, topic: false, emoji: null },
      }),
    }),
  },
  // Беседа без фото, в названии эмодзи — кружок берёт графему целиком; у темы — эмодзи значком на букве.
  'create-letter': {
    session: () => ({
      json: welcome({
        role: 'admin',
        place: { ...pictured, chatTitle: '🎮 Игры по пятницам', picture: null },
      }),
    }),
  },
  // Фото беседы вычистили (служба отвечает 404) — буква, как без фото; эмодзи темы — на месте.
  'create-picture-gone': {
    session: () => ({ json: welcome({ role: 'admin', place: { ...pictured, picture: media(GONE) } }) }),
  },
  // Админ темы, имени которой служба не знает (L1): «У этой темы…», беседа — под кружком.
  'create-topic-unnamed': {
    session: () => ({ json: welcome({ role: 'admin', place: { ...topic, topicName: null } }) }),
  },
  // Ядро отказало в создании: поля больше нет (шаг 4а) — экран отказа с текстом ядра и «Повторить». Отказ —
  // нейтральный (занятое ядро): о названии на экране без поля говорить нечего.
  'create-refused': {
    session: () => ({ json: welcome({ role: 'admin', place: pictured }) }),
    create: () => refusal(503, 'SERVER_BUSY', 'Сервер занят — попробуйте ещё раз'),
    act: async (page) => {
      await page.getByRole('button', { name: 'Создать встречу' }).click();
      await page.getByRole('button', { name: 'Повторить' }).waitFor({ timeout: 15000 });
    },
  },
  // Бот не админ, участников беседы ему не видно (M3).
  'bot-not-admin': {
    session: () =>
      refusal(
        403,
        'TG_BOT_NOT_ADMIN',
        'Cord не видит участников беседы. Сделайте Cord администратором беседы',
      ),
  },
  // Участник без встречи: кружок с фото беседы и эмодзи темы, имя темы и беседа под ним.
  empty: { session: () => ({ json: welcome({ place: pictured }) }) },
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
  // Настройки встречи беседы (M7, шаг 4а): название текстом и «из Telegram» вместо поля, «Входят участники беседы»,
  // интеграции — без выбора входа. Кнопка у названия в шапке — значок настроек, не карандаш.
  'meeting-settings': {
    session: () => ({ json: welcome({ meeting: { roomId: ROOM, title: 'Север' } }) }),
    enter: () => ({ json: admission }),
    wait: '.meeting-header',
    widths: [390, 1440],
    act: async (page) => {
      await page.locator('.meeting-header__rename').click();
      await page.getByRole('dialog', { name: 'Настройки встречи' }).waitFor({ timeout: 15000 });
    },
  },
  // Настройки Cord во встрече беседы (L3, шаг 4а): список разделов — без «Аккаунтов», «Профиля» и карточки профиля
  // над поиском (имя и фото там — из Telegram).
  'settings-list': {
    session: () => ({ json: welcome({ meeting: { roomId: ROOM, title: 'Север' } }) }),
    enter: () => ({ json: admission }),
    wait: '.meeting-header',
    widths: [390, 1440],
    act: async (page) => openSettings(page),
  },
  // «Оформление» — только язык: тему ведёт Telegram (L2).
  'settings-appearance': {
    session: () => ({ json: welcome({ meeting: { roomId: ROOM, title: 'Север' } }) }),
    enter: () => ({ json: admission }),
    wait: '.meeting-header',
    act: async (page) => {
      await openSettings(page);
      await page.getByRole('button', { name: 'Оформление' }).click();
    },
  },
  // Telegram переключил ночной режим посреди встречи (L2): цвета и схема встречи — новые.
  'theme-switch': {
    session: () => ({ json: welcome({ meeting: { roomId: ROOM, title: 'Север' } }) }),
    enter: () => ({ json: admission }),
    wait: '.meeting-header',
    act: async (page, theme) => {
      const next = theme === DAY ? NIGHT : DAY;
      await page.evaluate(
        (params) => window.Telegram.WebView.receiveEvent('theme_changed', { theme_params: params }),
        next,
      );
      const scheme = next === DAY ? 'light' : 'dark';
      await page.waitForFunction((want) => document.documentElement.dataset.theme === want, scheme);
    },
  },
  // Шаг 4а: плитки людей беседы — знак Telegram после имени, рядом с красным «микрофон выключен».
  'people-tiles': {
    session: () => ({ json: welcome({ meeting: { roomId: ROOM, title: 'Север' } }) }),
    enter: () => ({ json: { ...admission, snapshot: telegramPeople } }),
    snapshot: telegramPeople,
    wait: '.person-tile',
    widths: [390, 1440],
  },
  // Шаг 4а: список людей — значок Telegram на «4 часа» лица; фото Ани и Ивана — со службы, Олега — вычищено.
  'people-list': {
    session: () => ({ json: welcome({ meeting: { roomId: ROOM, title: 'Север' } }) }),
    enter: () => ({ json: { ...admission, snapshot: telegramPeople } }),
    snapshot: telegramPeople,
    wait: '.meeting-header',
    widths: [390, 1440],
    act: async (page) => {
      const button = page.getByRole('button', { name: 'Участники', exact: true });
      if (await button.isVisible()) await button.click();
      else {
        await page.getByRole('button', { name: 'Настройки и действия' }).click();
        await page.getByRole('menuitem', { name: 'Участники' }).click();
      }
      await page.locator('.participant-list .person-via').first().waitFor({ timeout: 15000 });
    },
  },
  // Шаг 5, задача 8 (круг 1): чат встречи беседы в листе — чужие сообщения на втором слое (`--surface-2`) поверх
  // листа (`--surface-1`). В дневной теме iOS секция белая, как фон: лист — вторичный фон Telegram, а сообщения не
  // должны потерять заливку.
  'meeting-chat': {
    session: () => ({ json: welcome({ meeting: { roomId: ROOM, title: 'Север' } }) }),
    enter: () => ({ json: { ...admission, snapshot: chatting } }),
    snapshot: chatting,
    wait: '.meeting-header',
    themes: { night: NIGHT, day: DAY, 'ios-day': IOS_DAY },
    act: async (page) => {
      const button = page.getByRole('button', { name: 'Чат', exact: true });
      if (await button.isVisible()) await button.click();
      else {
        await page.getByRole('button', { name: 'Настройки и действия' }).click();
        await page.getByRole('menuitem', { name: 'Чат' }).click();
      }
      await page.locator('.message-body').first().waitFor({ timeout: 15000 });
    },
  },
  // Итоговая проверка шага 5 (I-1): ночной режим iOS включился посреди встречи с открытым чатом — день iOS → ночь
  // iOS (`ios-day`) и обратно (`ios-night`). Чужие сообщения — второй слой (`--surface-2`): от прежней темы у корня не
  // остаётся ни одной переменной, сообщения читаются в новой (прежде днём → ночью оставался светлый слой под белым
  // текстом, 1,22:1). В строке кадра — переменные темы у корня после смены.
  'theme-switch-ios': {
    session: () => ({ json: welcome({ meeting: { roomId: ROOM, title: 'Север' } }) }),
    enter: () => ({ json: { ...admission, snapshot: chatting } }),
    snapshot: chatting,
    wait: '.meeting-header',
    themes: { 'ios-day': IOS_DAY_FULL, 'ios-night': IOS_NIGHT },
    act: async (page, theme) => {
      const button = page.getByRole('button', { name: 'Чат', exact: true });
      if (await button.isVisible()) await button.click();
      else {
        await page.getByRole('button', { name: 'Настройки и действия' }).click();
        await page.getByRole('menuitem', { name: 'Чат' }).click();
      }
      await page.locator('.message-body').first().waitFor({ timeout: 15000 });
      const next = theme === IOS_DAY_FULL ? IOS_NIGHT : IOS_DAY_FULL;
      await page.evaluate(
        (params) => window.Telegram.WebView.receiveEvent('theme_changed', { theme_params: params }),
        next,
      );
      const scheme = next === IOS_DAY_FULL ? 'light' : 'dark';
      await page.waitForFunction((want) => document.documentElement.dataset.theme === want, scheme);
      const vars = await page.evaluate(() =>
        [...document.documentElement.style]
          .filter((name) => name.startsWith('--') && !name.startsWith('--cord-') && !name.startsWith('--tg-'))
          .map((name) => `${name}: ${document.documentElement.style.getPropertyValue(name)}`)
          .join('; '),
      );
      console.log(`  после смены темы у корня: ${vars}`);
    },
  },
  // Конец встречи (вход закончился после обрыва) — «Вернуться во встречу» и «Закрыть».
  ended: {
    session: () => ({ json: welcome({ meeting: { roomId: ROOM, title: 'Север' } }) }),
    enter: () => ({ json: admission }),
    room: () => refusal(410, 'SESSION_ENDED', 'Вход во встречу закончился. Войдите снова'),
    wait: '.ended-stage',
  },
  // Встреча беседы, а человек больше не сидит в ней (телефон спал дольше окна восстановления): ядро отвечает
  // `403 TELEGRAM_ONLY` — «Вход во встречу закончился», а не фраза про Telegram.
  'ended-telegram': {
    session: () => ({ json: welcome({ meeting: { roomId: ROOM, title: 'Север' } }) }),
    enter: () => ({ json: admission }),
    room: () => refusal(403, 'TELEGRAM_ONLY', 'Эта встреча открывается из беседы Telegram'),
    wait: '.ended-stage',
  },
  // ---------- Шаг 4б, задача 7: привязать существующую встречу, лист «Встреча беседы», «Темы», камера ----------
  // Место без встречи у админа: «Создать встречу», «Привязать существующую» и раскрытое «Как это работает».
  'bind-setup': {
    session: () => ({ json: welcome({ role: 'admin', place: pictured }) }),
    widths: [390, 320],
    themes: { night: NIGHT, day: DAY, 'ios-day': IOS_DAY },
    act: async (page) => {
      await page.getByRole('button', { name: 'Как это работает' }).click();
    },
  },
  // Ввод кода на телефоне: «Сканировать QR», поле с кодом (маска XXXX-XXXX, заглавными только рисуется), «Привязать».
  'bind-redeem': {
    session: () => ({ json: welcome({ role: 'admin', place: pictured }) }),
    widths: [390, 320],
    themes: { night: NIGHT, day: DAY, 'ios-day': IOS_DAY },
    act: async (page) => {
      await page.getByRole('button', { name: 'Привязать существующую' }).click();
      await page.getByRole('textbox', { name: 'Код из Cord' }).fill('k7m4qx9p');
    },
  },
  // На ПК (Telegram Desktop) сканера нет — только поле, «Привязать» — главная.
  'bind-redeem-desktop': {
    session: () => ({ json: welcome({ role: 'admin', place: pictured }) }),
    launch: { platform: 'tdesktop' },
    act: async (page) => {
      await page.getByRole('button', { name: 'Привязать существующую' }).click();
    },
  },
  // Код не подошёл — строкой под полем, экран ввода остаётся.
  'bind-refused': {
    session: () => ({ json: welcome({ role: 'admin', place: pictured }) }),
    redeem: () => refusal(404, 'TG_CODE_INVALID', 'Код не подошёл. Проверьте его или получите новый в Cord'),
    widths: [390, 320],
    act: async (page) => {
      await page.getByRole('button', { name: 'Привязать существующую' }).click();
      await page.getByRole('textbox', { name: 'Код из Cord' }).fill('K7M4QX9Z');
      await page.getByRole('button', { name: 'Привязать', exact: true }).click();
      await page.getByRole('alert').waitFor({ timeout: 15000 });
    },
  },
  // Второй админ успел раньше — «У темы уже есть встреча» и «Открыть её».
  'bind-taken': {
    session: () => ({ json: welcome({ role: 'admin', place: pictured }) }),
    redeem: () => refusal(409, 'TG_ALREADY_BOUND', 'У этой беседы уже есть встреча'),
    act: async (page) => {
      await page.getByRole('button', { name: 'Привязать существующую' }).click();
      await page.getByRole('textbox', { name: 'Код из Cord' }).fill('K7M4QX9P');
      await page.getByRole('button', { name: 'Привязать', exact: true }).click();
      await page.getByRole('heading', { name: 'У темы уже есть встреча' }).waitFor({ timeout: 15000 });
    },
  },
  // Лист «Встреча беседы» у админа: кто и когда, дверь удалили, Cord не может закреплять, действия.
  'place-sheet': {
    session: () => ({
      json: welcome({ role: 'admin', place: pictured, meeting: { roomId: ROOM, title: 'Север' } }),
    }),
    enter: () => ({ json: admission }),
    sheet: () => ({ json: placeSheet({ canPin: false, door: 'lost' }) }),
    wait: '.meeting-header',
    widths: [390, 320],
    themes: { night: NIGHT, day: DAY, 'ios-day': IOS_DAY },
    act: (page) => openPlaceSheet(page),
  },
  // Лист создателю встречи, который не админ беседы: по своему праву — кто и когда и «Отвязать».
  'place-sheet-owner': {
    session: () => ({
      json: welcome({ role: 'member', place: pictured, meeting: { roomId: ROOM, title: 'Север' } }),
    }),
    enter: () => ({ json: { ...admission, snapshot: ownerSnapshot } }),
    snapshot: ownerSnapshot,
    linkStatus: () => ({
      json: {
        place: pictured,
        bound: {
          by: { name: 'Мария Константинопольская', username: 'maria_k' },
          at: '2026-12-13T12:01:00Z',
          method: 'qr',
        },
        host: 'on',
        code: null,
      },
    }),
    wait: '.meeting-header',
    widths: [390, 320],
    act: (page) => openPlaceSheet(page),
  },
  // «Отвязать» — вторым шагом в самом листе: вопрос с названием темы, `--danger` — только у подтверждения.
  'place-sheet-ask': {
    session: () => ({
      json: welcome({ role: 'admin', place: pictured, meeting: { roomId: ROOM, title: 'Север' } }),
    }),
    enter: () => ({ json: admission }),
    sheet: () => ({ json: placeSheet() }),
    wait: '.meeting-header',
    act: async (page) => {
      await openPlaceSheet(page);
      await page.getByRole('dialog').getByRole('button', { name: 'Отвязать' }).click();
      await page.getByRole('dialog').getByRole('heading', { level: 3 }).waitFor({ timeout: 15000 });
    },
  },
  // «Темы» в листе: вся беседа, темы с эмодзи и цветом, «Создать встречу» у тем без встречи, «Новая тема со встречей».
  topics: {
    session: () => ({
      json: welcome({ role: 'admin', place: pictured, meeting: { roomId: ROOM, title: 'Север' } }),
    }),
    enter: () => ({ json: admission }),
    sheet: () => ({ json: placeSheet() }),
    topics: () => ({ json: topicsAnswer }),
    wait: '.meeting-header',
    widths: [390, 320],
    act: async (page) => {
      await openPlaceSheet(page);
      await page.getByRole('dialog').getByRole('button', { name: 'Темы' }).click();
      await page.locator('.tg-topics__list').waitFor({ timeout: 15000 });
    },
  },
  // Запуск по коду из камеры: «Куда привязать встречу «…»?» и «Выбрать беседу».
  'pick-chat': {
    door: false,
    launch: { start: BIND_LONG, version: '9.6' },
    session: () => ({ json: codeWelcome({ title: 'Планёрка по пятницам' }) }),
    widths: [390, 320],
  },
  // Беседа выбрана, она — форум: тема для привязки (тема со встречей — не выбрать).
  'pick-topics': {
    door: false,
    launch: { start: BIND_LONG, version: '9.6' },
    session: () => ({ json: codeWelcome({ title: 'Планёрка по пятницам' }) }),
    place: () => ({
      json: welcome({ role: 'admin', place: { ...pictured, topicName: null, topic: false } }),
    }),
    choose: () => ({ json: { button: 'btn-1', request: 7 } }),
    chosen: () => ({ json: { state: 'ready', place: 'pAAAAAAAAAAAAAAAAAAAAAA', forum: true } }),
    topics: () => ({ json: topicsAnswer }),
    widths: [390, 320],
    act: async (page) => {
      await page.getByRole('button', { name: 'Выбрать беседу' }).click();
      await page.locator('.tg-topics__list').waitFor({ timeout: 15000 });
    },
  },
  // Клиент выбирать беседу не умеет — открыть беседу и «Открыть Cord» там.
  'pick-hint': {
    door: false,
    launch: { start: BIND_LONG },
    session: () => ({ json: codeWelcome({ title: 'Планёрка по пятницам' }) }),
    choose: () => ({ json: { button: 'btn-1', request: 7 } }),
    act: async (page) => {
      await page.getByRole('button', { name: 'Выбрать беседу' }).click();
      await page.getByRole('heading', { name: /Откройте беседу/ }).waitFor({ timeout: 15000 });
    },
  },
  // Код из камеры не подошёл (устарел, использован) — «Код не подошёл».
  'pick-dead': {
    door: false,
    launch: { start: BIND_LONG },
    session: () => ({ json: codeWelcome(null) }),
  },
};

Object.assign(SCENES, {
  // Лист «Пригласить гостя» до выдачи (Ruling 23): открытие только читает список — вошедшая Ольга, забранный без входа,
  // ждущий, остаток «из 10» — и «Создать ссылку» наверху; пропуск не выдан.
  'invite-guest-list': {
    session: () => ({ json: welcome({ place: pictured, meeting: { roomId: ROOM, title: 'Север' } }) }),
    enter: () => ({ json: admission }),
    passes: passesBefore(),
    pass: () => ({ json: { id: 'pass-new-0000001', url: passUrl, expiresAt: passUntil() } }),
    wait: '.meeting-header',
    widths: [390, 320],
    themes: { night: NIGHT, day: DAY, 'ios-day': IOS_DAY },
    act: (page) => openInvite(page),
  },
  // После «Создать ссылку»: билет с только что выданной ссылкой (корешок — до какого времени войти), «Скопировать
  // ссылку», «одна ссылка — один гость», остаток «из 10», свои пропуски с «Отозвать».
  'invite-guest': {
    session: () => ({ json: welcome({ place: pictured, meeting: { roomId: ROOM, title: 'Север' } }) }),
    enter: () => ({ json: admission }),
    passes: passesBefore(),
    pass: () => ({ json: { id: 'pass-new-0000001', url: passUrl, expiresAt: passUntil() } }),
    wait: '.meeting-header',
    widths: [390, 320],
    themes: { night: NIGHT, day: DAY, 'ios-day': IOS_DAY },
    act: (page) => openInvite(page, undefined, undefined, 'Создать ссылку'),
  },
  // «Скопировать ссылку» — корешок «оторван», «Ссылка скопирована».
  'invite-guest-copied': {
    permissions: ['clipboard-read', 'clipboard-write'],
    session: () => ({ json: welcome({ place: pictured, meeting: { roomId: ROOM, title: 'Север' } }) }),
    enter: () => ({ json: admission }),
    passes: passesBefore(),
    pass: () => ({ json: { id: 'pass-new-0000001', url: passUrl, expiresAt: passUntil() } }),
    wait: '.meeting-header',
    act: async (page) => {
      await openInvite(page, undefined, undefined, 'Создать ссылку');
      await page.getByRole('dialog').getByRole('button', { name: 'Скопировать ссылку' }).click();
      await page.locator('.ticket[data-torn]').waitFor({ timeout: 15000 });
      await page.waitForTimeout(400);
    },
  },
  // Админ беседы открыл лист ради отзыва (пропуск не выдан): все пропуски встречи, у чужих — кто приглашает; второй шаг
  // «Отозвать» с именем гостя.
  'invite-guest-revoke': {
    session: () => ({
      json: welcome({ role: 'admin', place: pictured, meeting: { roomId: ROOM, title: 'Север' } }),
    }),
    enter: () => ({ json: admission }),
    passes: passesBefore(6, [
      passItem('pass-anna-000001', 'used', { entered: true, guest: 'Лев', mine: false, inviter: 'Аня' }),
    ]),
    pass: () => ({ json: { id: 'pass-new-0000001', url: passUrl, expiresAt: passUntil() } }),
    wait: '.meeting-header',
    widths: [390, 320],
    act: async (page) => {
      await openInvite(page);
      await page.getByRole('dialog').getByRole('button', { name: 'Отозвать пропуск: Ольга' }).click();
      await page.getByRole('dialog').getByRole('heading', { level: 3 }).waitFor({ timeout: 15000 });
    },
  },
  // Суточный предел: билета нет, «осталось 0 из 10» и строка предела; список остаётся.
  'invite-guest-limit': {
    session: () => ({ json: welcome({ place: pictured, meeting: { roomId: ROOM, title: 'Север' } }) }),
    enter: () => ({ json: admission }),
    passes: () => ({ json: passList(0) }),
    wait: '.meeting-header',
    act: (page) => openInvite(page),
  },
  // Гости во встрече беседы: список людей — кружок «Гость» на лице и «гость · приглашает …» вместо «Участник».
  'people-guest': {
    session: () => ({ json: welcome({ meeting: { roomId: ROOM, title: 'Север' } }) }),
    enter: () => ({ json: { ...admission, snapshot: guestPeople } }),
    snapshot: guestPeople,
    wait: '.meeting-header',
    widths: [390, 320, 1440],
    themes: { night: NIGHT, day: DAY, 'ios-day': IOS_DAY },
    act: async (page) => {
      await openPeople(page);
      await page
        .locator(".participant-list .person-via[data-via='guest']")
        .first()
        .waitFor({ timeout: 15000 });
    },
  },
  // Плитки: билет после имени гостя, рядом со знаком Telegram у людей беседы.
  'people-guest-tiles': {
    session: () => ({ json: welcome({ meeting: { roomId: ROOM, title: 'Север' } }) }),
    enter: () => ({ json: { ...admission, snapshot: guestPeople } }),
    snapshot: guestPeople,
    wait: '.person-tile',
    widths: [390, 320, 1440],
  },
});

// Итоговая проверка волны 4б-1: привязка в Mini App по-немецки — ночь, 390. Подписи, по которым сцены нажимают, — из
// каталога `de`.
const DE = {
  how: 'So funktioniert es',
  existing: 'Bestehendes Meeting verbinden',
  field: 'Code aus Cord',
  submit: 'Verbinden',
  taken: 'Das Thema hat schon ein Meeting',
  sheet: 'Meeting des Chats',
  unbind: 'Trennen',
  topics: 'Themen',
  choose: 'Chat wählen',
};
/** Сцена `scene` по-немецки (Telegram с `language_code: de`), ночь, 390; `act` — её действия немецкими подписями. */
const german = (scene, act) => ({
  ...SCENES[scene],
  language: 'de',
  widths: [390],
  themes: { night: NIGHT },
  ...(act ? { act } : {}),
});
const redeemDe = async (page, code) => {
  await page.getByRole('button', { name: DE.existing }).click();
  await page.getByRole('textbox', { name: DE.field }).fill(code);
};
Object.assign(SCENES, {
  'bind-setup-de': german('bind-setup', (page) => page.getByRole('button', { name: DE.how }).click()),
  'bind-redeem-de': german('bind-redeem', (page) => redeemDe(page, 'k7m4qx9p')),
  'bind-refused-de': german('bind-refused', async (page) => {
    await redeemDe(page, 'K7M4QX9Z');
    await page.getByRole('button', { name: DE.submit, exact: true }).click();
    await page.getByRole('alert').waitFor({ timeout: 15000 });
  }),
  'bind-taken-de': german('bind-taken', async (page) => {
    await redeemDe(page, 'K7M4QX9P');
    await page.getByRole('button', { name: DE.submit, exact: true }).click();
    await page.getByRole('heading', { name: DE.taken }).waitFor({ timeout: 15000 });
  }),
  'place-sheet-de': german('place-sheet', (page) => openPlaceSheet(page, DE.sheet)),
  'place-sheet-ask-de': german('place-sheet-ask', async (page) => {
    await openPlaceSheet(page, DE.sheet);
    await page.getByRole('dialog').getByRole('button', { name: DE.unbind }).click();
    await page.getByRole('dialog').getByRole('heading', { level: 3 }).waitFor({ timeout: 15000 });
  }),
  'topics-de': german('topics', async (page) => {
    await openPlaceSheet(page, DE.sheet);
    await page.getByRole('dialog').getByRole('button', { name: DE.topics }).click();
    await page.locator('.tg-topics__list').waitFor({ timeout: 15000 });
  }),
  'pick-chat-de': german('pick-chat'),
  // Волна 2: лист «Пригласить гостя» и гости в списке людей по-немецки.
  'invite-guest-de': german('invite-guest', (page) =>
    openInvite(
      page,
      { people: 'Teilnehmer', more: 'Einstellungen und Aktionen' },
      'Gast einladen',
      'Link erstellen',
    ),
  ),
  'people-guest-de': german('people-guest', async (page) => {
    await openPeople(page, { people: 'Teilnehmer', more: 'Einstellungen und Aktionen' });
    await page.locator(".participant-list .person-via[data-via='guest']").first().waitFor({ timeout: 15000 });
  }),
});

const report = [];

/** Настройки Cord из встречи: «Настройки и действия» → «Настройки»; на телефоне — список разделов. */
async function openSettings(page) {
  await page.getByRole('button', { name: 'Настройки и действия' }).click();
  await page.getByRole('menuitem', { name: 'Настройки', exact: true }).click();
  await page.getByRole('dialog', { name: 'Настройки' }).waitFor({ timeout: 15000 });
}

async function shot(browser, name, scene, theme, scheme = 'dark', width = 390) {
  const viewport = { width, height: width < 768 ? 844 : 1000 };
  const context = await browser.newContext({
    viewport,
    deviceScaleFactor: 2,
    locale: 'ru-RU',
    colorScheme: scheme,
    // Движение — на видео рядом с кадром (`film`): смотрится покадрово.
    ...(scene.film ? { recordVideo: { dir: out, size: viewport } } : {}),
    // Волна 2: «Скопировать ссылку» — буфер обмена страница получает только с разрешением.
    ...(scene.permissions ? { permissions: scene.permissions } : {}),
  });
  const page = await context.newPage();
  if (scene.telegram === undefined) await page.addInitScript(bridge);
  // Облик, который помнит устройство (`look.ts`: `<облик>.<время выбора>`); сцена выбора облика кладёт свой.
  if (look) await page.addInitScript((value) => localStorage.setItem('cord:tg:look', value), `${look}.1`);
  const answer = async (route, make) => {
    const { status = 200, json } = make();
    await route.fulfill({ status, json, headers: { 'Content-Type': 'application/json' } });
  };
  await page.route('**/api/v1/telegram/app/session', (route) => answer(route, scene.session));
  await page.route('**/api/v1/telegram/app/place', (route) => answer(route, scene.place ?? scene.session));
  await page.route('**/api/v1/telegram/app/enter', (route) => answer(route, scene.enter));
  // Дверь места: создание — POST, лист «Встреча беседы» — GET (шаг 4б), отвязка — DELETE, 204.
  await page.route('**/api/v1/telegram/app/places/current/meeting**', (route) => {
    const method = route.request().method();
    if (method === 'GET') return answer(route, scene.sheet);
    if (method === 'DELETE') return route.fulfill({ status: 204, body: '' });
    return answer(route, scene.create ?? scene.enter);
  });
  // Шаг 4б: привязка по коду, «Вернуть кнопку», «Темы», выбор беседы, каталог службы и лист создателя.
  if (scene.redeem)
    await page.route('**/api/v1/telegram/app/places/current/redeem', (route) => answer(route, scene.redeem));
  await page.route('**/api/v1/telegram/app/door', (route) => route.fulfill({ status: 204, body: '' }));
  if (scene.topics)
    await page.route('**/api/v1/telegram/app/topics', (route) =>
      answer(route, route.request().method() === 'GET' ? scene.topics : scene.topic),
    );
  if (scene.choose)
    await page.route('**/api/v1/telegram/app/choose-chat', (route) => answer(route, scene.choose));
  if (scene.chosen) await page.route('**/api/v1/telegram/app/chosen', (route) => answer(route, scene.chosen));
  await page.route('**/api/v1/telegram/catalog', (route) =>
    answer(route, scene.catalog ?? (() => ({ json: { username: 'cord_online_bot', ready: true } }))),
  );
  // Волна 2: пропуски гостей — список (GET; после выдачи на этой странице — с новым пропуском) и выдача (POST); отзыв —
  // 204.
  if (scene.passes) {
    let issued = false;
    await page.route(/\/api\/v1\/telegram\/app\/passes(\/[^/]+)?$/, (route) => {
      const method = route.request().method();
      if (method === 'DELETE') return route.fulfill({ status: 204, body: '' });
      if (method === 'POST') issued = true;
      return answer(route, method === 'GET' ? () => scene.passes(issued) : scene.pass);
    });
  }
  if (scene.linkStatus)
    await page.route(/\/api\/v1\/telegram\/rooms\/[^/]+$/, (route) => answer(route, scene.linkStatus));
  if (scene.hub) await page.route('**/api/v1/telegram/app/hub', (route) => answer(route, scene.hub));
  // Профиль хаба: `GET` и `PATCH` — профиль, `DELETE` — 204, как у службы.
  if (scene.me)
    await page.route('**/api/v1/telegram/app/me', (route) =>
      route.request().method() === 'DELETE'
        ? route.fulfill({ status: 204, body: '' })
        : answer(route, scene.me),
    );
  // Запросы к службе — по порядку (сцена `outside-address` проверяет, что их нет вовсе). Маршрут, поставленный
  // последним, Playwright спрашивает первым: этот записывает запрос и отдаёт его ответам выше.
  const service = [];
  await page.route('**/api/v1/telegram/app/**', (route) => {
    service.push(new URL(route.request().url()).pathname);
    return route.fallback();
  });
  await page.route('**/api/v1/capabilities', (route) => route.fulfill({ json: {} }));
  await page.route(/\/api\/v1\/(t|client-errors)$/, (route) => route.fulfill({ status: 204 }));
  // Ядро встречи: снимок — как при входе (или отказ — конец встречи), команды — подтверждаются, медиа ждёт.
  await page.route(/\/api\/v1\/rooms\/[^/]+$/, (route) =>
    scene.room ? answer(route, scene.room) : route.fulfill({ json: scene.snapshot ?? snapshot }),
  );
  // Картинки службы (шаг 4а): сколько раз браузер спросил каждую — вычищенную больше одного раза спрашивать нельзя.
  const asked = {};
  await page.route(/\/api\/v1\/telegram\/media\/[^/]+$/, (route) => {
    const key = new URL(route.request().url()).pathname.split('/').pop();
    asked[key] = (asked[key] ?? 0) + 1;
    return PHOTOS[key]
      ? route.fulfill({ body: PHOTOS[key], headers: { 'Content-Type': 'image/svg+xml' } })
      : route.fulfill({ status: 404, body: '' });
  });
  await page.route(/\/api\/v1\/rooms\/[^/]+\/commands$/, (route) => route.fulfill({ json: { sequence: 3 } }));
  await page.route(/\/api\/v1\/rooms\/[^/]+\/media\/token$/, () => {});
  await page.routeWebSocket(/\/api\/v1\/events/, () => {});
  await page.goto(
    `${base}/tg.html${scene.telegram === false ? '' : hash(theme ?? NIGHT, scene.language, scene.door ?? true, scene.launch)}`,
  );
  await page.locator('#cord-boot').waitFor({ state: 'detached', timeout: 15000 });
  await page
    .locator(scene.wait ?? 'h1')
    .first()
    .waitFor({ timeout: 15000 });
  if (scene.act) await scene.act(page, theme);
  await page.waitForTimeout(scene.room ? 2600 : 500);
  if (scene.wait) await page.locator(scene.wait).first().waitFor({ timeout: 15000 });
  await page.waitForFunction(() => [...document.images].every((image) => image.complete));
  await page.screenshot({ path: `${out}/${name}.png` });
  const overflow = await page.evaluate(
    () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
  );
  const profile = await page.evaluate(() => localStorage.getItem('cord:profile:v1'));
  const events = await page.evaluate(() => window.__tgEvents ?? []);
  // Без моста Telegram Mini App не запускается: ни SDK, ни запросов к службе.
  const leaked = scene.telegram === 'address' && service.length > 0;
  const retried = (asked[GONE] ?? 0) > 1;
  report.push({
    name,
    overflow,
    profile: profile !== null,
    ...(leaked ? { service } : {}),
    ...(retried ? { asked } : {}),
  });
  const pictures = Object.entries(asked).map(([key, count]) => `${key.slice(0, 4)}×${count}`);
  console.log(
    `${name}: переполнение ${overflow}px, профиль устройства ${profile === null ? 'нет' : 'ЕСТЬ'}, Telegram: ${[...new Set(events)].join(' ')}, служба: ${service.join(' ') || 'нет'}${pictures.length ? `, картинки: ${pictures.join(' ')}` : ''}`,
  );
  const film = scene.film ? page.video() : null;
  await context.close();
  if (film) renameSync(await film.path(), `${out}/${name}.webm`);
}

// ---------- Шаг 4б, задача 6: панель «Подключить Telegram» в обычном вебе ----------

/** Встреча Cord до привязки: код и приглашение есть, у создателя — право `telegram.link`. */
const webMeeting = {
  ...snapshot,
  title: 'Планёрка по пятницам',
  titleLocked: undefined,
  you: {
    can: [
      'room.settings',
      'room.close',
      'participant.approve',
      'telegram.link',
      'integrations.use',
      'music.view',
      'music.enable',
      'board.open',
    ],
  },
};
/** Та же встреча после привязки: название — беседы, ядро объявило `titleLocked`. */
const webBound = { ...webMeeting, title: 'DOTA: вечерний состав', titleLocked: true };
const BOT = 'cord_online_bot';
const LONG = 'kQ3vN8mZx1Lr7TbYw2PcHs';
/** Код привязки — как его выдаёт служба (`issueCode`); `life` — сколько ему жить, мс. */
const linkCode = (life = 600_000) => ({
  code: 'K7M4-QX9P',
  link: `https://t.me/${BOT}?startapp=${LONG}&mode=fullscreen`,
  startgroup: `https://t.me/${BOT}?startgroup=${LONG}&admin=pin_messages+manage_topics+manage_chat`,
  expiresAt: new Date(Date.now() + life).toISOString(),
  interval: 3,
});
const unboundStatus = { place: null, bound: null, host: 'unavailable', code: null };
/** Привязано к теме «DOTA: вечерний состав» беседы с фото и эмодзи темы. */
const boundStatus = (host = 'off') => ({
  place: { ...pictured, topicName: 'DOTA: вечерний состав', chatTitle: GAMES },
  bound: { by: { name: 'Иван Петров', username: 'ivan_petrov' }, at: '2026-12-13T12:01:00Z', method: 'qr' },
  host,
  code: null,
});
const panelButton = (page, name) =>
  page.locator('.services-panel').getByRole('button', { name, exact: true });
/** Подписи веба Cord, по которым сцены нажимают: по-русски и по-немецки (`-de`). */
const WEB_RU = {
  integrations: 'Интеграции',
  more: 'Настройки и действия',
  get: 'Получить код',
  host: /^Это я/,
};
const WEB_DE = {
  integrations: 'Integrationen',
  more: 'Einstellungen und Aktionen',
  get: 'Code holen',
  host: /^Das bin ich/,
};
/** Панель интеграций: кнопка пульта, а на телефоне — пункт меню «Настройки и действия». */
async function openIntegrations(page, labels = WEB_RU) {
  const direct = page.getByRole('button', { name: labels.integrations, exact: true });
  if (await direct.isVisible()) await direct.click();
  else {
    await page.getByRole('button', { name: labels.more }).click();
    await page.getByRole('menuitem', { name: labels.integrations }).click();
  }
  await page.locator('.services-panel').waitFor({ timeout: 15000 });
}
async function openTelegram(page, labels = WEB_RU) {
  await openIntegrations(page, labels);
  await page
    .locator('.services-panel')
    .getByRole('button', { name: /^Telegram/ })
    .click();
  await page.locator('.connect-telegram').waitFor({ timeout: 15000 });
}
const WEB_SCENES = {
  // Витрина: карточка Telegram — готовая, цветом Telegram, «Привязать встречу к беседе».
  'web-shelf': { act: openIntegrations, wait: '.integration-shelf' },
  // Согласие: что будет, смена названия — отдельной строкой; одна кнопка цветом Telegram.
  'web-consent': { act: openTelegram, wait: '.connect-telegram__go' },
  // Код: QR, короткий код, «Скопировать», отсчёт, «Обновить код», шаги, «Добавить Cord в беседу».
  'web-code': {
    act: async (page) => {
      await openTelegram(page);
      await panelButton(page, 'Получить код').click();
      await page.locator('.connect-telegram__qr img').waitFor({ timeout: 15000 });
    },
    wait: '.connect-telegram__qr img',
    // 320 — QR 168 px и код под ним без переполнения.
    widths: [320, 390, 1440],
  },
  // Срок вышел — код гаснет, «Код устарел» и «Обновить код» главной кнопкой.
  'web-expired': {
    code: () => ({ json: linkCode(1500) }),
    act: async (page) => {
      await openTelegram(page);
      await panelButton(page, 'Получить код').click();
      await page.locator('.connect-telegram__expired').waitFor({ timeout: 15000 });
    },
    wait: '.connect-telegram__expired',
  },
  // Отказ выдачи (предел кодов встречи) — строкой под кнопкой, согласие остаётся.
  'web-refused': {
    code: () => refusal(429, 'TG_RATE_LIMIT', 'Слишком часто. Попробуйте чуть позже'),
    act: async (page) => {
      await openTelegram(page);
      await panelButton(page, 'Получить код').click();
      await page.locator('.connect-telegram [role="alert"]').waitFor({ timeout: 15000 });
    },
    wait: '.connect-telegram [role="alert"]',
  },
  // Служба не ответила — словами и «Повторить».
  'web-failed': {
    status: () => refusal(503, 'TG_OFF', 'Cord в Telegram сейчас недоступен. Попробуйте позже'),
    act: openTelegram,
    wait: '.connect-telegram__retry',
  },
  // Привязано: знак места (фото беседы и эмодзи темы), кто и когда, «Это я», «Отвязать». В шапке ни кода, ни
  // приглашения; звезда — у создателя.
  'web-bound': {
    snapshot: webBound,
    status: () => ({ json: boundStatus('off') }),
    act: openTelegram,
    wait: '.connect-telegram__place',
    widths: [320, 390, 1440],
  },
  // «Это я» включено: строка и «Больше не входить организатором из Telegram».
  'web-host-on': {
    snapshot: webBound,
    status: () => ({ json: boundStatus('on') }),
    act: openTelegram,
    wait: '.connect-telegram__host',
  },
  // Вопрос «Это я» — с именем привязавшего.
  'web-host-ask': {
    snapshot: webBound,
    status: () => ({ json: boundStatus('off') }),
    act: async (page) => {
      await openTelegram(page);
      await page
        .locator('.services-panel')
        .getByRole('button', { name: /^Это я/ })
        .click();
      await page.getByRole('dialog').waitFor({ timeout: 15000 });
    },
    wait: '[role="dialog"]',
  },
  // Решение контролёра 13: участник привязанной встречи — не «Скоро», а «Встреча привязана к беседе Telegram».
  'web-shelf-member': {
    snapshot: { ...webBound, you: { can: ['integrations.use', 'music.view', 'board.open'] } },
    act: openIntegrations,
    wait: '.service-group--fact',
  },
  // Вопрос «Это я», встреча уже в избранном — «Вернуться сюда можно из избранного».
  'web-host-ask-saved': {
    snapshot: webBound,
    status: () => ({ json: boundStatus('off') }),
    favorites: [
      {
        roomId: ROOM,
        title: 'DOTA: вечерний состав',
        code: '123456789',
        savedAt: 1,
        closed: false,
        canJoin: true,
        pinned: false,
      },
    ],
    act: async (page) => {
      await openTelegram(page);
      await page
        .locator('.services-panel')
        .getByRole('button', { name: /^Это я/ })
        .click();
      await page.getByRole('dialog').waitFor({ timeout: 15000 });
    },
    wait: '[role="dialog"]',
  },
  // Вопрос «Отвязать» — с названием темы; подтверждение цветом опасного.
  'web-unbind-ask': {
    snapshot: webBound,
    status: () => ({ json: boundStatus('off') }),
    act: async (page) => {
      await openTelegram(page);
      await panelButton(page, 'Отвязать').click();
      await page.getByRole('dialog').waitFor({ timeout: 15000 });
    },
    wait: '[role="dialog"]',
  },
};

// Итоговая проверка волны 4б-1: панель по-немецки (браузер `de-DE`) — ночь, 390.
const webGerman = (scene, act) => ({
  ...WEB_SCENES[scene],
  locale: 'de-DE',
  widths: [390],
  schemes: ['dark'],
  act,
});
Object.assign(WEB_SCENES, {
  'web-consent-de': webGerman('web-consent', (page) => openTelegram(page, WEB_DE)),
  'web-code-de': webGerman('web-code', async (page) => {
    await openTelegram(page, WEB_DE);
    await panelButton(page, WEB_DE.get).click();
    await page.locator('.connect-telegram__qr img').waitFor({ timeout: 15000 });
  }),
  'web-bound-de': webGerman('web-bound', (page) => openTelegram(page, WEB_DE)),
  'web-host-ask-de': webGerman('web-host-ask', async (page) => {
    await openTelegram(page, WEB_DE);
    await page.locator('.services-panel').getByRole('button', { name: WEB_DE.host }).click();
    await page.getByRole('dialog').waitFor({ timeout: 15000 });
  }),
});

/** Обычный веб Cord: встреча из недавних этой вкладки, ядро и служба Telegram — подменой. */
async function webShot(browser, name, scene, scheme, width) {
  const phone = width < 768;
  const context = await browser.newContext({
    viewport: { width, height: phone ? 844 : 1000 },
    deviceScaleFactor: 2,
    isMobile: phone,
    hasTouch: phone,
    locale: scene.locale ?? 'ru-RU',
    colorScheme: scheme,
  });
  const page = await context.newPage();
  const meeting = scene.snapshot ?? webMeeting;
  const entry = { ...admission, inviteUrl: `${base}/join/123456789#invite`, snapshot: meeting };
  await page.addInitScript(
    ({ entry, theme }) => {
      localStorage.setItem('cord:theme', theme);
      localStorage.setItem(
        'cord:onboarding:v1',
        JSON.stringify({ tour: true, meeting: true, integrations: true }),
      );
      sessionStorage.setItem(
        'cord:session:v1',
        JSON.stringify({ token: 'server-session', expiresAt: 4102444800, name: '', passwordRequired: false }),
      );
      sessionStorage.setItem(
        `cord:session:${entry.roomId}`,
        JSON.stringify({ ...entry, visitedAt: Date.now() }),
      );
    },
    { entry, theme: scheme },
  );
  const answer = async (route, make) => {
    const { status = 200, json } = make();
    await route.fulfill({ status, json, headers: { 'Content-Type': 'application/json' } });
  };
  await page.route('**/api/v1/capabilities', (route) => route.fulfill({ json: {} }));
  await page.route(/\/api\/v1\/(t|client-errors)$/, (route) => route.fulfill({ status: 204 }));
  await page.route(/\/api\/v1\/favorites/, (route) =>
    route.fulfill({ json: route.request().method() === 'GET' ? (scene.favorites ?? []) : {} }),
  );
  await page.route(/\/api\/v1\/services\/catalog$/, (route) =>
    route.fulfill({
      json: { services: [], sources: ['upload', 'youtube', 'soundcloud', 'yandex'], maxFileBytes: 1 },
    }),
  );
  await page.route(/\/api\/v1\/services\/rooms\/[^/]+\/music/, (route) =>
    route.fulfill({
      json: {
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
      },
    }),
  );
  // Часы встречи — по `serverTime` снимка: «сейчас», иначе отсчёт кода ушёл бы на время прогона.
  await page.route(/\/api\/v1\/rooms\/[^/]+$/, (route) =>
    route.fulfill({ json: { ...meeting, serverTime: Date.now() } }),
  );
  await page.route(/\/api\/v1\/rooms\/[^/]+\/commands$/, (route) => route.fulfill({ json: { sequence: 3 } }));
  await page.route(/\/api\/v1\/rooms\/[^/]+\/media\/token$/, () => {});
  await page.routeWebSocket(/\/api\/v1\/events/, () => {});
  // Служба Telegram: каталог, состояние привязки, код; отмена кода, отвязка и «Это я» — 204.
  const service = [];
  await page.route(/\/api\/v1\/telegram\/(catalog|rooms\/.*)$/, (route) => {
    const request = route.request();
    const path = new URL(request.url()).pathname.replace(/^\/api\/v1\/telegram\//, '');
    service.push(`${request.method()} ${path.replace(ROOM, ':id')}`);
    if (path === 'catalog') return route.fulfill({ json: { username: BOT, ready: true } });
    if (request.method() === 'GET') return answer(route, scene.status ?? (() => ({ json: unboundStatus })));
    if (path.endsWith('/codes')) return answer(route, scene.code ?? (() => ({ json: linkCode() })));
    return route.fulfill({ status: 204, body: '' });
  });
  await page.route(/\/api\/v1\/telegram\/media\/[^/]+$/, (route) => {
    const key = new URL(route.request().url()).pathname.split('/').pop();
    return PHOTOS[key]
      ? route.fulfill({ body: PHOTOS[key], headers: { 'Content-Type': 'image/svg+xml' } })
      : route.fulfill({ status: 404, body: '' });
  });
  await page.goto(`${base}/room/${ROOM}`);
  await page.locator('.meeting-header').waitFor({ timeout: 20000 });
  await scene.act(page);
  await page.locator(scene.wait).first().waitFor({ timeout: 15000 });
  await page.waitForTimeout(600);
  await page.waitForFunction(() => [...document.images].every((image) => image.complete));
  await page.screenshot({ path: `${out}/${name}.png` });
  const overflow = await page.evaluate(
    () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
  );
  report.push({ name, overflow });
  console.log(`${name}: переполнение ${overflow}px, служба: ${service.join(', ') || 'нет'}`);
  await context.close();
}

// ---------- Шаг 4б, волна 2: страница гостя `/g#<пропуск>` в обычном вебе ----------

/** Билет: пригласивший с длинным именем и тема с длинным названием — на 320 px строки переносятся, а не режутся. */
const guestTicket = (extra = {}) => ({
  inviter: 'Иван Петров',
  title: 'DOTA: вечерний состав и разбор матчей',
  claimed: false,
  ...extra,
});
/** Встреча гостя: он — Ольга, гость Ивана; в шапке ни кода, ни приглашения, ни «Встречи беседы». */
const guestMeeting = {
  ...guestPeople,
  title: 'DOTA: вечерний состав и разбор матчей',
  you: { can: ['integrations.use', 'music.view', 'board.open'] },
};
const guestAdmission = { ...admission, participantId: 'olga', snapshot: guestMeeting };
/** Подписи страницы гостя, по которым сцены нажимают: по-русски и по-немецки. */
const GUEST_RU = {
  name: 'Ваше имя',
  enter: 'Войти гостем',
  people: 'Участники',
  more: 'Настройки и действия',
};
const GUEST_DE = {
  name: 'Dein Name',
  enter: 'Als Gast beitreten',
  people: 'Teilnehmer',
  more: 'Einstellungen und Aktionen',
};
/** Ввести имя и нажать «Войти гостем»; `wait` — чего ждать после. */
const enterAsGuest =
  (wait, labels = GUEST_RU) =>
  async (page) => {
    await page.getByRole('textbox', { name: labels.name }).fill('Ольга');
    await page.getByRole('button', { name: labels.enter }).click();
    await page.locator(wait).first().waitFor({ timeout: 15000 });
  };
const GUEST_SCENES = {
  // Билет: «Иван Петров приглашает вас во встречу «…»», за линией отрыва — имя и «Войти гостем»; под билетом — что
  // пропуск личный.
  'guest-page': {
    look: () => ({ json: guestTicket() }),
    act: (page) => page.getByRole('textbox', { name: GUEST_RU.name }).fill('Ольга'),
    wait: '.guest-page .ticket',
    widths: [390, 320, 1440],
  },
  // Пригласивший удалил данные — «Вас приглашают во встречу «…»».
  'guest-page-anonymous': {
    look: () => ({ json: guestTicket({ inviter: null, title: 'Север' }) }),
    wait: '.guest-page .ticket',
    widths: [390],
  },
  // Второе устройство с той же ссылкой: «Пропуск уже использован» — без названия встречи и имени пригласившего.
  'guest-used': {
    look: () => refusal(410, 'TG_PASS_USED', 'Пропуск уже использован'),
    wait: '.guest-page__card',
    widths: [390, 320],
  },
  // Пропуск погас (отозван, встреча закрылась, сутки без входа).
  'guest-ended': {
    look: () => refusal(410, 'TG_PASS_EXPIRED', 'Пропуск больше не действует'),
    wait: '.guest-page__card',
    widths: [390, 320],
  },
  // Встреча не идёт: «Проверить снова».
  'guest-idle': {
    look: () => ({ json: guestTicket() }),
    enter: () =>
      refusal(
        409,
        'TG_MEETING_IDLE',
        'Встреча сейчас не идёт. Попросите пригласившего войти и откройте ссылку снова',
      ),
    act: enterAsGuest('.guest-page__card'),
    wait: '.guest-page__card',
    widths: [390, 320],
  },
  // Ссылка без пропуска — «Ссылка неполная», запросов к службе нет.
  'guest-incomplete': { hash: '', wait: '.guest-page__card', widths: [390] },
  // Уже в другой встрече — «Выйти оттуда и войти сюда».
  'guest-elsewhere': {
    look: () => ({ json: guestTicket() }),
    enter: () =>
      refusal(409, 'ALREADY_IN_MEETING', 'Вы уже во встрече «Планёрка»', {
        roomId: OTHER,
        title: 'Планёрка',
      }),
    act: enterAsGuest('.guest-page__card'),
    wait: '.guest-page__card',
    widths: [390],
  },
  // Гость во встрече: в шапке ни кода, ни приглашения, ни «Встречи беседы»; в списке людей нет «Пригласить гостя», у
  // него самого — «гость · приглашает Иван Петров».
  'guest-meeting': {
    look: () => ({ json: guestTicket() }),
    enter: () => ({ json: guestAdmission }),
    act: async (page) => {
      await enterAsGuest('.meeting-header')(page);
      await openPeople(page, GUEST_RU);
    },
    wait: '.participant-list',
    widths: [390, 1440],
  },
};
// Страница гостя по-немецки (браузер `de-DE`) — ночь, 390: самые длинные подписи.
const guestGerman = (scene, act) => ({
  ...GUEST_SCENES[scene],
  locale: 'de-DE',
  widths: [390],
  schemes: ['dark'],
  ...(act ? { act } : {}),
});
Object.assign(GUEST_SCENES, {
  'guest-page-de': guestGerman('guest-page', (page) =>
    page.getByRole('textbox', { name: GUEST_DE.name }).fill('Ольга'),
  ),
  'guest-used-de': guestGerman('guest-used'),
  'guest-idle-de': guestGerman('guest-idle', enterAsGuest('.guest-page__card', GUEST_DE)),
});

/** Страница гостя: обычный веб без сессии и профиля; служба (`passes/*`) и ядро — подменой. */
async function guestShot(browser, name, scene, scheme, width) {
  const phone = width < 768;
  const context = await browser.newContext({
    viewport: { width, height: phone ? 844 : 1000 },
    deviceScaleFactor: 2,
    isMobile: phone,
    hasTouch: phone,
    locale: scene.locale ?? 'ru-RU',
    colorScheme: scheme,
  });
  const page = await context.newPage();
  await page.addInitScript((theme) => localStorage.setItem('cord:theme', theme), scheme);
  const answer = async (route, make) => {
    const { status = 200, json } = make();
    await route.fulfill({ status, json, headers: { 'Content-Type': 'application/json' } });
  };
  const service = [];
  // Каждый запрос страницы — навигация, служба, ядро, картинки, шрифты, сокеты: пропуск и ключ гостя ходят только
  // телом, в адресе их быть не должно. Ключи гостя — из тел запросов (окончательный отказ стирает их с устройства).
  const urls = [];
  const keys = new Set();
  page.on('request', (request) => urls.push(request.url()));
  page.on('websocket', (socket) => urls.push(socket.url()));
  await page.route('**/api/v1/capabilities', (route) => route.fulfill({ json: {} }));
  await page.route(/\/api\/v1\/(t|client-errors)$/, (route) => route.fulfill({ status: 204 }));
  await page.route(/\/api\/v1\/telegram\/passes\/(look|enter)$/, (route) => {
    const path = new URL(route.request().url()).pathname;
    service.push(path.replace(/^\/api\/v1\/telegram\//, ''));
    const { key } = route.request().postDataJSON() ?? {};
    if (typeof key === 'string') keys.add(key);
    return answer(route, path.endsWith('/look') ? scene.look : scene.enter);
  });
  await page.route(/\/api\/v1\/services\/catalog$/, (route) =>
    route.fulfill({ json: { services: [], sources: ['upload', 'youtube'], maxFileBytes: 1 } }),
  );
  await page.route(/\/api\/v1\/services\/rooms\/[^/]+\/music/, (route) =>
    route.fulfill({
      json: {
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
      },
    }),
  );
  await page.route(/\/api\/v1\/rooms\/[^/]+$/, (route) =>
    route.fulfill({ json: { ...guestMeeting, serverTime: Date.now() } }),
  );
  await page.route(/\/api\/v1\/rooms\/[^/]+\/commands$/, (route) => route.fulfill({ json: { sequence: 3 } }));
  await page.route(/\/api\/v1\/rooms\/[^/]+\/media\/token$/, () => {});
  await page.routeWebSocket(/\/api\/v1\/events/, () => {});
  await page.route(/\/api\/v1\/telegram\/media\/[^/]+$/, (route) => {
    const key = new URL(route.request().url()).pathname.split('/').pop();
    return PHOTOS[key]
      ? route.fulfill({ body: PHOTOS[key], headers: { 'Content-Type': 'image/svg+xml' } })
      : route.fulfill({ status: 404, body: '' });
  });
  await page.goto(`${base}/g${scene.hash ?? `#${GUEST_PASS}`}`);
  await page.locator('#cord-boot').waitFor({ state: 'detached', timeout: 15000 });
  await page.locator('.guest-page, .meeting-header').first().waitFor({ timeout: 15000 });
  if (scene.act) await scene.act(page);
  await page.locator(scene.wait).first().waitFor({ timeout: 15000 });
  await page.waitForTimeout(600);
  await page.waitForFunction(() => [...document.images].every((image) => image.complete));
  await page.screenshot({ path: `${out}/${name}.png` });
  const overflow = await page.evaluate(
    () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
  );
  for (const key of await page.evaluate(() =>
    Object.keys(localStorage)
      .filter((slot) => slot.startsWith('cord.guest.'))
      .map((slot) => localStorage.getItem(slot)),
  ))
    keys.add(key);
  // Фрагмент браузер не отправляет — его не смотрим; остальное — целиком, с путём и параметрами.
  const secrets = [GUEST_PASS, ...keys];
  const leaks = urls
    .map((url) => url.split('#')[0])
    .filter((url) => secrets.some((secret) => url.includes(secret)));
  // Без фрагмента служба не спрашивается вовсе.
  const leaked = (scene.hash === '' && service.length > 0) || leaks.length > 0;
  report.push({ name, overflow, ...(leaked ? { service, leaks } : {}) });
  console.log(
    `${name}: переполнение ${overflow}px, служба: ${service.join(', ') || 'нет'}, запросов ${urls.length}, ключей ${keys.size}, утечек ${leaks.length}`,
  );
  await context.close();
}

/** Сцены шага 4б — четвёртый аргумент `step4b`. */
const step4b = (scene) =>
  /^(web-|bind-|place-sheet|topics|pick-|guest-|invite-guest|people-guest)/.test(scene) ||
  scene === 'hub-home-empty';
/** Сцены, которых коснулся облик (волна оформления), — четвёртый аргумент `look`. */
const LOOK_SCENES =
  /^(hub-|outside$|lobby$|create|empty$|not-member$|bot-not-admin$|off$|elsewhere$|no-meeting$|place-gone$|bind-taken$|bind-redeem$|pick-chat$|pick-dead$)/;
const skip = (scene) =>
  only !== null &&
  !only.includes(scene) &&
  !(only.includes('step4b') && step4b(scene)) &&
  !(only.includes('look') && LOOK_SCENES.test(scene));

const browser = await chromium.launch();
for (const [scene, setup] of Object.entries(WEB_SCENES)) {
  if (skip(scene)) continue;
  for (const width of setup.widths ?? [390, 1440])
    for (const scheme of setup.schemes ?? ['dark', 'light'])
      await webShot(
        browser,
        `${scene}-${scheme === 'dark' ? 'night' : 'day'}-${width}`,
        setup,
        scheme,
        width,
      );
}
for (const [scene, setup] of Object.entries(GUEST_SCENES)) {
  if (skip(scene)) continue;
  for (const width of setup.widths ?? [390, 320])
    for (const scheme of setup.schemes ?? ['dark', 'light'])
      await guestShot(
        browser,
        `${scene}-${scheme === 'dark' ? 'night' : 'day'}-${width}`,
        setup,
        scheme,
        width,
      );
}
for (const [scene, setup] of Object.entries(SCENES)) {
  if (skip(scene)) continue;
  // Вне Telegram темы Telegram нет: ночь и день — темой устройства.
  if (setup.telegram !== undefined) {
    await shot(browser, `tg-${scene}-night-390`, setup, undefined, 'dark');
    await shot(browser, `tg-${scene}-day-390`, setup, undefined, 'light');
    continue;
  }
  for (const width of setup.widths ?? [390]) {
    for (const [mode, theme] of Object.entries(setup.themes ?? { night: NIGHT, day: DAY }))
      await shot(browser, `tg-${scene}-${mode}-${width}`, setup, theme, 'dark', width);
  }
}
await browser.close();
writeFileSync(`${out}/report.json`, JSON.stringify(report, null, 2) + '\n');
const bad = report.filter((row) => row.overflow > 0 || row.profile || row.service || row.leaks || row.asked);
if (bad.length) {
  console.error('Плохие кадры:', bad);
  process.exitCode = 1;
}
