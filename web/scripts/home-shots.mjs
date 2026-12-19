// Снимки главной и избранного для ревью 1.0.3 (R65, R70, R71, R86) и меню камеры (R35, R36).
//
//   node scripts/home-shots.mjs --base https://cord.online --tag before --out ../backlog/review-1.0.3/shots
//   CORD_STAND_DEV=127.0.0.1:5453 node scripts/stand-dev.mjs &        # невыкаченный веб под именем стенда
//   node scripts/home-shots.mjs --dev 127.0.0.1:5453 --tag after --out ../backlog/review-1.0.3/shots
//   node scripts/home-shots.mjs --dev 127.0.0.1:5453 --scenes camera --out ../backlog/review-1.0.3/shots
//
// Сцены главной — без встречи: избранное подставляется ответом ядра (`page.route`), комнаты, группы и
// коды выдуманы. home — главная целиком (R65); rows — список избранного, строка под указателем и на
// касании (R71, R86); menu — меню комнаты после щелчка по «Автоподключению» (R70).
//
// Сцена recent — «Недавние» под входом (R162, R164, R165): пять карточек во всех состояниях (идёт с
// людьми, пуста, завершена, без ответа ядра), список и ответ `rooms/presence` выдуманы; вторым снимком —
// карточка под указателем.
//
// Сцена camera — одна встреча на оба снимка (стенд пускает десять новых встреч в час с адреса):
// выкаченный веб создаёт встречу и снимает подменю «Камера» (было), невыкаченный (`--dev`) входит в неё
// по приглашению и снимает то же подменю и плитку телефона (стало). Поддельная камера Chromium зума не
// умеет — для «стало» `getCapabilities` дополняется диапазоном зума 1…4, как у камеры телефона.
// Код встречи и ссылки — под маской.
//
// Сцена account — вход через Telegram (шаг 6, задача 10, выбор владельца В1; Ruling 18 сверки): на собранном вебе без
// продукта и без Telegram, ядро и служба — подменой (`scripts/account-fakes.mjs`). Строка аккаунта в панели (не
// вошёл; вошёл и её меню; вход приостановлен; длинное имя; свёрнутая панель), подсказка под «Недавними» (и занятая
// кнопка «Открываем Telegram…»), итог `?tg=ok` — тост и вопрос о переносе полки. Языки — `--langs` (ru, de: самые
// длинные подписи).
//
//   npm run build && npx vite preview --port 4317 &
//   node scripts/home-shots.mjs --base http://127.0.0.1:4317 --scenes account --langs ru,de \
//     --widths 320,390,768,1280,1920 --out ../backlog/screens/telegram-6
//
// Сцена shelf — главная вошедшего (шаг 6, задача 11, выбор владельца П2), так же подменой: вошёл, а ничего нет;
// вошёл со всем — «Сейчас идут» (четыре карточки и «Ещё 1»), «Друзья во встречах», «Беседы» в панели и общее
// «Избранное» (встреча обеих полок, только устройства — с тихим знаком, только аккаунта — закреплённая, идущая и без
// ответа ядра), она же до конца сцены и в выдвижной панели; «Ещё» раскрыто; длинные названия; меню встречи только
// устройства («Добавить встречи устройства в аккаунт…») и встречи аккаунта, вопрос «Убрать из аккаунта?»; свёрнутая панель со значком
// «Бесед»; первый заход — знакомство без подсказки входа под ним. Круг правок 1: вопрос о переносе из меню
// (`tg6-home-import`), «Убрать из избранного» у встречи обеих полок (`tg6-home-remove-both`); на узком экране «Беседы» —
// и на сцене (`tg6-home-live-end`).
//
//   node scripts/home-shots.mjs --base http://127.0.0.1:4317 --scenes shelf --langs ru,de \
//     --widths 320,390,768,1280,1920 --out ../backlog/screens/telegram-6
import { chromium } from '@playwright/test';
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import {
  DEVICE_SHELF,
  fake,
  HOME_EMPTY,
  HOME_LONG,
  HOME_RICH,
  LONG_ME,
  ME,
  prepare,
  ROOM,
} from './account-fakes.mjs';

const args = Object.fromEntries(
  process.argv.slice(2).reduce((pairs, value, index, all) => {
    if (value.startsWith('--')) pairs.push([value.slice(2), all[index + 1]]);
    return pairs;
  }, []),
);
const base = args.base ?? process.env.PLAYWRIGHT_BASE_URL;
if (!base) {
  console.error('Нужна цель: --base https://… или PLAYWRIGHT_BASE_URL. Стенда нет — продукт только явно.');
  process.exit(2);
}
const out = path.resolve(args.out ?? 'shots');
const tag = args.tag ?? 'after';
const widths = (args.widths ?? '1440,390').split(',').map(Number);
const themes = (args.themes ?? 'light,dark').split(',');
const scenes = (args.scenes ?? 'home,desktop,low,rows,menu').split(',');
const langs = (args.langs ?? 'ru').split(',');
/** Язык браузера — язык интерфейса (выбора в настройках у кадров нет). */
const LOCALES = { ru: 'ru-RU', de: 'de-DE', en: 'en-US' };
const height = (width) => (width < 768 ? 844 : 900);
mkdirSync(out, { recursive: true });

const launch = (dev) =>
  chromium.launch({
    args: [
      '--use-fake-device-for-media-stream',
      '--use-fake-ui-for-media-stream',
      ...(dev
        ? [`--host-resolver-rules=MAP ${new URL(base).hostname}:443 ${dev}`, '--ignore-certificate-errors']
        : []),
    ],
  });
const browser = await launch(args.dev);
const report = [];

const GROUPS = [
  { id: '00000000-0000-4000-8000-0000000000a1', title: 'Семья' },
  { id: '00000000-0000-4000-8000-0000000000a2', title: 'Работа' },
];
/** Выдуманное избранное: закреплённая без группы, закреплённая из «Семьи» (R86), группы и общий список. */
const ROOMS = [
  ['Команда', null, true],
  ['Ужин по пятницам', GROUPS[0].id, true],
  ['Семейный чат', GROUPS[0].id, false],
  ['Дейли', GROUPS[1].id, false],
  ['Покер по средам', null, false],
].map(([title, groupId, pinned], index) => ({
  roomId: `00000000-0000-4000-8000-00000000000${index + 1}`,
  title,
  code: `00000000${index + 1}`,
  savedAt: 1,
  closed: false,
  canJoin: true,
  groupId,
  pinned,
  alias: null,
}));

async function person(browserToUse, width, extra = {}) {
  const phone = width < 768;
  const ctx = await browserToUse.newContext({
    viewport: { width, height: height(width) },
    deviceScaleFactor: phone ? 2 : 1,
    permissions: ['camera', 'microphone'],
    locale: 'ru-RU',
    ignoreHTTPSErrors: true,
    ...extra,
  });
  await ctx.addInitScript(() => {
    localStorage.setItem(
      'cord:onboarding:v1',
      JSON.stringify({ tour: true, meeting: true, integrations: true }),
    );
    localStorage.setItem('cord:name', 'Майя');
    localStorage.setItem('cord:autojoin:v1', '[]');
  });
  return ctx.newPage();
}

/** Ответы ядра про избранное — выдуманный список, изменения настроек принимаются молча. */
async function favorites(page) {
  await page.route('**/api/v1/favorites', (route) =>
    route.request().method() === 'GET' ? route.fulfill({ json: ROOMS }) : route.fulfill({ status: 204 }),
  );
  await page.route('**/api/v1/favorites/groups', (route) => route.fulfill({ json: GROUPS }));
  await page.route('**/api/v1/favorites/*/settings', (route) => route.fulfill({ status: 204 }));
}

/** «Недавние» на устройстве: профиль и пять встреч в `localStorage`, ядро отвечает выдуманным присутствием. */
/** Профиль устройства — 43 знака base64url, как у настоящего (`core/identity.ts`). */
const PROFILE = 'shots-profile'.padEnd(43, '0');
const RECENT = [
  ['Дейли команды', 'live', 3, 5],
  ['Созвон с дизайнерами про новую главную', 'live', 1, 40],
  ['Ретро спринта', 'open', 0, 90],
  ['Покер по средам', 'closed', 0, 300],
  ['Ужин по пятницам', null, 0, 700],
].map(([title, state, people, minutes], index) => ({
  roomId: `00000000-0000-4000-8000-0000000000b${index + 1}`,
  code: `11122233${index + 1}`,
  title,
  state,
  people,
  minutes,
}));
async function recent(page) {
  await page.addInitScript(
    ({ profile, rooms }) => {
      localStorage.setItem('cord:profile:v1', profile);
      const items = rooms.map((room) => ({
        roomId: room.roomId,
        code: room.code,
        title: room.title,
        creator: true,
        lastAt: Date.now() - room.minutes * 60_000,
        credential: `${room.roomId}.secret`,
        participantId: `${room.roomId}-me`,
        ...(room.state === 'closed' ? { closedAt: Date.now() - room.minutes * 60_000 } : {}),
      }));
      localStorage.setItem('cord:recent:v1', JSON.stringify({ profile, items }));
    },
    { profile: PROFILE, rooms: RECENT },
  );
  await page.route('**/api/v1/rooms/presence', (route) =>
    route.fulfill({
      json: RECENT.filter((room) => room.state).map((room) => ({
        roomId: room.roomId,
        state: room.state,
        people: room.people,
        title: room.title,
        code: room.code,
      })),
    }),
  );
}

/** Снимок в каждой теме; код встречи и ссылки — под маской. `full` — страница целиком (телефон: сцена ниже экрана). */
async function shoot(page, name, { target, suffix = tag, full = false } = {}) {
  for (const theme of themes) {
    await page.evaluate((value) => (document.documentElement.dataset.theme = value), theme);
    await page.waitForTimeout(500);
    const file = `${name}-${suffix}-${page.viewportSize().width}-${theme}.png`;
    const mask = [page.locator('.meeting-header__code'), page.locator('input[readonly]')];
    if (target) await target.screenshot({ path: path.join(out, file), mask });
    else await page.screenshot({ path: path.join(out, file), mask, fullPage: full });
    const overflowX = await page.evaluate(
      () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
    );
    report.push({ name, tag: suffix, width: page.viewportSize().width, theme, file, overflowX });
    console.log('shot', file, `overflowX=${overflowX}`);
  }
}

async function home(page) {
  await favorites(page);
  // Dev-сервер (`--dev`) отдаёт сотни модулей по одному, на занятой машине — минутами: ждём не «load»,
  // а саму главную.
  await page.goto(base, { waitUntil: 'commit', timeout: 120_000 });
  await page.getByRole('button', { name: /Новая встреча/ }).waitFor({ timeout: args.dev ? 300_000 : 30_000 });
  await page.waitForTimeout(800);
}

/** Список избранного: на широком — панель слева, на телефоне — выдвижная панель под бургером. */
async function nav(page) {
  const burger = page.getByRole('button', { name: 'Открыть меню' });
  if (await burger.isVisible()) {
    await burger.click();
    await page.getByRole('dialog', { name: 'Меню' }).waitFor();
    await page.waitForTimeout(500);
  }
  const list = page.getByRole('navigation', { name: 'Избранное' });
  await list.getByRole('button', { name: /^Команда/ }).waitFor();
  return list;
}

/** Страница сцены входа: контекст с языком, подмена ядра и службы, главная собранного веба. */
async function accountPage(lang, width, scene, url = base, ready = '.home-shell') {
  const phone = width < 768;
  const context = await browser.newContext({
    viewport: { width, height: height(width) },
    deviceScaleFactor: phone ? 2 : 1,
    locale: LOCALES[lang] ?? lang,
    ...(phone ? { isMobile: true, hasTouch: true } : {}),
  });
  await prepare(context, scene);
  const page = await context.newPage();
  const missed = [];
  await fake(page, scene, missed);
  await page.goto(url, { waitUntil: 'commit', timeout: 60_000 });
  await page.locator(ready).waitFor({ timeout: 30_000 });
  await page.waitForTimeout(900);
  page.missed = missed;
  return page;
}
/** Строка аккаунта: на широком — в панели, на узком — в выдвижной панели под бургером. */
async function accountRow(page) {
  if (page.viewportSize().width < 960) {
    await page.locator('.home-bar [data-tour="menu"]').click();
    await page.locator('.home-drawer').waitFor();
    await page.waitForTimeout(500);
    return page.locator('.home-drawer .account-row:not([data-checking])');
  }
  // Пока служба отвечает (сбой повторяется через секунду), строка — заглушка «проверяем»; ждём настоящую.
  return page.locator('.home-nav .account-row:not([data-checking])');
}
async function done(page) {
  if (page.missed.length) console.log('  без ответа:', [...new Set(page.missed)].join(', '));
  await page.context().close();
}

async function accountScenes(lang, width) {
  const wide = width >= 960;
  const at = (name) => `${name}-${lang}`;
  // Ступень off (вход закрыт, здесь не входили): главная — ровно как до шага 6, ни строки, ни подсказки.
  const off = await accountPage(lang, width, { login: false, me: null });
  await off.waitForTimeout(600);
  await shoot(off, at('tg6-home-off'));
  if (!wide) {
    await off.locator('.home-bar [data-tour="menu"]').click();
    await off.locator('.home-drawer').waitFor();
    await off.waitForTimeout(500);
    await shoot(off, at('tg6-drawer-off'));
  }
  await done(off);

  // Не вошёл, вход открыт: главная с подсказкой под «Недавними» и строка «Войти через Telegram».
  let page = await accountPage(lang, width, { login: true, me: null });
  await page.locator('.account-hint').waitFor();
  await shoot(page, at('tg6-home-out'));
  if (!wide) {
    await (await accountRow(page)).waitFor();
    await shoot(page, at('tg6-drawer-out'));
  }
  await done(page);

  // Вошёл: имя в строке, меню «Невидимка», «Аккаунт», «Выйти».
  page = await accountPage(lang, width, { login: true, me: ME });
  let row = await accountRow(page);
  await row.waitFor();
  await page.waitForTimeout(400);
  await shoot(page, at('tg6-home-in'));
  await row.click();
  await page.locator('.account-menu').waitFor();
  await page.waitForTimeout(500);
  await shoot(page, at('tg6-menu-in'));
  await done(page);

  // Итог `?tg=ok`: тост «Вы вошли как …» и вопрос о переносе трёх встреч полки устройства.
  page = await accountPage(
    lang,
    width,
    { login: true, me: ME, pending: true, favorites: DEVICE_SHELF },
    `${base}/?tg=ok`,
  );
  await page.locator('.ui-dialog').waitFor();
  await page.waitForTimeout(600);
  await shoot(page, at('tg6-import'));
  await done(page);

  if (width === 320 || width === 390 || width === 1280) {
    // Вход приостановлен (`503 TG_OFF`, вход закрыт): строка и «Выйти» в меню остаются (M9).
    page = await accountPage(lang, width, { login: false, me: 'off' });
    row = await accountRow(page);
    await row.waitFor({ timeout: 10_000 });
    await row.click();
    await page.locator('.account-menu').waitFor();
    await page.waitForTimeout(500);
    await shoot(page, at('tg6-menu-paused'));
    await done(page);
    // Длинное имя — многоточием.
    page = await accountPage(lang, width, { login: true, me: LONG_ME });
    await (await accountRow(page)).waitFor();
    await page.waitForTimeout(400);
    await shoot(page, at('tg6-home-long'));
    await done(page);
    // Нажали «Войти через Telegram» в подсказке — кнопка занята, пока страница уходит.
    page = await accountPage(lang, width, { login: true, me: null });
    await page.locator('.account-hint .account-telegram').click();
    await page.waitForTimeout(400);
    await shoot(page, at('tg6-hint-busy'));
    await done(page);
  }
  if (width === 390 || width === 1280) {
    // I1: во встрече, вошедшей из аккаунта, снять звезду — сначала вопрос «Убрать встречу из аккаунта?».
    const meeting = await accountPage(
      lang,
      width,
      { login: true, me: ME, meeting: true },
      `${base}/room/${ROOM}`,
      '.meeting-header',
    );
    const star = meeting.locator('.meeting-header__favorite[aria-pressed="true"]');
    await star.waitFor({ timeout: 15_000 });
    await star.click();
    await meeting.locator('.ui-dialog').waitFor();
    await meeting.waitForTimeout(600);
    await shoot(meeting, at('tg6-unsave'));
    await done(meeting);
  }
  if (width === 1280) {
    // Свёрнутая панель: только знак — самолётик или лицо.
    for (const [name, me] of [
      ['tg6-collapsed-out', null],
      ['tg6-collapsed-in', ME],
    ]) {
      page = await accountPage(lang, width, { login: true, me });
      await page.locator('.home-nav__toggle').click();
      await page.waitForTimeout(700);
      await shoot(page, at(name));
      await done(page);
    }
  }
}

/** Главная вошедшего (задача 11): сцена `shelf`. */
async function shelfScenes(lang, width) {
  const wide = width >= 960;
  const at = (name) => `${name}-${lang}`;
  const signed = (home, extra = {}) =>
    accountPage(lang, width, { login: true, me: ME, home, favorites: DEVICE_SHELF, quiet: true, ...extra });
  /** Конец сцены: на ПК она прокручивается своей колонкой, на телефоне — страница целиком. */
  const end = async (page, name) => {
    if (wide) {
      await page.evaluate(() => {
        const stage = document.querySelector('.home-stage');
        if (stage) stage.scrollTop = stage.scrollHeight;
      });
      await page.waitForTimeout(400);
      await shoot(page, at(name));
    } else await shoot(page, at(name), { full: true });
  };
  /** Выдвижная панель на узком экране — «Беседы» и «Избранное» там. */
  const drawer = async (page, name) => {
    if (wide) return;
    await page.locator('.home-bar [data-tour="menu"]').click();
    await page.locator('.home-drawer .home-nav__chats').waitFor();
    await page.waitForTimeout(500);
    await shoot(page, at(name));
  };

  // Вошёл, а ничего нет: на сцене — вход, как без входа; в панели — «Беседы» с тем, как сюда попасть.
  let page = await accountPage(lang, width, { login: true, me: ME, home: HOME_EMPTY, quiet: true });
  await page.locator('.home-nav__chats, .home-bar').first().waitFor();
  await page.waitForTimeout(600);
  await shoot(page, at('tg6-home-empty'));
  await drawer(page, 'tg6-home-empty-drawer');
  await done(page);

  // Вошёл со всем: «Сейчас идут», «Друзья во встречах», «Беседы» и общее «Избранное».
  page = await signed(HOME_RICH);
  await page.locator('.home-live').waitFor();
  await page.waitForTimeout(600);
  await shoot(page, at('tg6-home-live'));
  await end(page, 'tg6-home-live-end');
  await drawer(page, 'tg6-home-live-drawer');
  await done(page);

  if (width === 320 || width === 390 || width === 1280) {
    // «Ещё 1» раскрыто — пятая карточка.
    page = await signed(HOME_RICH);
    await page.locator('.home-live__more').click();
    await page.waitForTimeout(400);
    await page.locator('.home-live').scrollIntoViewIfNeeded();
    await shoot(page, at('tg6-home-more'), { target: page.locator('.home-live') });
    await done(page);
    // Длинные названия — многоточием, страница не уходит вбок.
    page = await signed(HOME_LONG);
    await page.locator('.home-live').waitFor();
    await page.waitForTimeout(600);
    await end(page, 'tg6-home-longnames');
    await drawer(page, 'tg6-home-longnames-drawer');
    await done(page);
  }
  if (width === 390 || width === 1280) {
    const nav = async (target) => {
      if (!wide) {
        await target.locator('.home-bar [data-tour="menu"]').click();
        await target.locator('.home-drawer .home-nav__chats').waitFor();
        await target.waitForTimeout(500);
      }
      return target.locator(wide ? '.home-nav' : '.home-drawer');
    };
    // Встреча только этого устройства: тихий знак и «Добавить встречи устройства в аккаунт…».
    page = await signed(HOME_RICH);
    let list = await nav(page);
    let row = list.locator('[data-room-id="00000000-0000-4000-8000-000000000002"]');
    await row.hover();
    await row.locator('.home-room__more').click();
    await page.locator('.ui-menu').waitFor();
    await page.waitForTimeout(500);
    await shoot(page, at('tg6-home-menu-device'));
    // …и вопрос о переносе: число — только то, что правда добавится (две встречи устройства, «Команда» уже в аккаунте).
    await page.locator('.ui-menu [role="menuitem"]').filter({ hasText: '…' }).click();
    await page.locator('.ui-dialog').waitFor();
    await page.waitForTimeout(600);
    await shoot(page, at('tg6-home-import'));
    await done(page);
    // Встреча обеих полок («Команда»): «Убрать из избранного» — вопрос об обеих полках.
    page = await signed(HOME_RICH);
    list = await nav(page);
    row = list.locator('[data-room-id="00000000-0000-4000-8000-000000000001"]');
    await row.hover();
    await row.locator('.home-room__more').click();
    await page.locator('.ui-menu').waitFor();
    await page.locator('.ui-menu [role="menuitem"]').last().click();
    await page.locator('.ui-dialog').waitFor();
    await page.waitForTimeout(600);
    await shoot(page, at('tg6-home-remove-both'));
    await done(page);
    // Встреча аккаунта: «Закрепить», «Переименовать у себя», «Скопировать код», «Убрать из аккаунта».
    page = await signed(HOME_RICH);
    list = await nav(page);
    row = list.locator('[data-account-room-id="00000000-0000-4000-8000-0000000000c2"]');
    await row.hover();
    await row.locator('.home-room__more').click();
    const menu = page.locator('.ui-menu');
    await menu.waitFor();
    await page.waitForTimeout(500);
    await shoot(page, at('tg6-home-menu-shelf'));
    // …и вопрос «Убрать из аккаунта?».
    await menu.locator('[role="menuitem"]').last().click();
    await page.locator('.ui-dialog').waitFor();
    await page.waitForTimeout(600);
    await shoot(page, at('tg6-home-remove'));
    await done(page);
    // Первый заход: знакомство идёт — подсказки входа под «Недавними» нет, пузырь «1 из …» её не закрывает.
    page = await accountPage(lang, width, { login: true, me: null, tour: true, quiet: true });
    await page.locator('.ui-coachmark').waitFor({ timeout: 10_000 });
    await page.waitForTimeout(600);
    await shoot(page, at('tg6-home-tour'));
    await done(page);
  }
  if (width === 1280) {
    // Свёрнутая панель: значки «Бесед» и «Избранного».
    page = await signed(HOME_RICH);
    await page.locator('.home-nav__chats').waitFor();
    await page.locator('.home-nav__toggle').click();
    await page.waitForTimeout(700);
    await shoot(page, at('tg6-home-collapsed'));
    await done(page);
  }
}

try {
  for (const width of widths) {
    const phone = width < 768;
    // На телефоне — касание: кнопки строк видны всегда, меню открывается «…».
    const touch = phone ? { isMobile: true, hasTouch: true } : {};
    if (scenes.includes('home')) {
      const page = await person(browser, width, touch);
      await home(page);
      await shoot(page, 'r65-home');
      await page.context().close();
    }
    if (scenes.includes('recent')) {
      const page = await person(browser, width, touch);
      await recent(page);
      await home(page);
      const list = page.getByRole('region', { name: 'Недавние' });
      await list.getByRole('button', { name: 'Вернуться: Дейли команды' }).waitFor();
      await list.scrollIntoViewIfNeeded();
      await shoot(page, 'r162-recent', { target: list });
      if (!phone) {
        await list.getByRole('button', { name: /^Создать снова: Покер/ }).hover();
        await page.waitForTimeout(400);
        await shoot(page, 'r162-recent-hover', { target: list });
      }
      await page.context().close();
    }
    if (scenes.includes('rows')) {
      const page = await person(browser, width, touch);
      await home(page);
      const list = await nav(page);
      if (!phone) await list.getByRole('button', { name: /^Семейный чат/ }).hover();
      await page.waitForTimeout(400);
      const panel = phone ? page.getByRole('dialog', { name: 'Меню' }) : page.locator('.home-nav');
      await shoot(page, 'r71-rows', { target: panel });
      await page.mouse.move(width - 10, 10);
      await page.waitForTimeout(400);
      await shoot(page, 'r86-groups', { target: panel });
      await page.context().close();
    }
    if (scenes.includes('menu')) {
      const page = await person(browser, width, touch);
      await home(page);
      const list = await nav(page);
      const open = () => list.getByRole('button', { name: 'Действия с «Покер по средам»' }).click();
      await list.getByRole('button', { name: /^Покер по средам/ }).hover();
      await open();
      const item = page.getByRole('menuitemcheckbox', { name: 'Автоподключение' });
      await item.click();
      await page.waitForTimeout(400);
      // Было: меню закрывалось после щелчка — открываем снова, чтобы видеть состояние.
      if (!(await item.isVisible())) await open();
      await item.waitFor();
      await page.waitForTimeout(400);
      await shoot(page, 'r70-menu');
      await page.context().close();
    }
  }

  if (scenes.includes('account'))
    for (const lang of langs) for (const width of widths) await accountScenes(lang, width);
  if (scenes.includes('shelf'))
    for (const lang of langs) for (const width of widths) await shelfScenes(lang, width);

  if (scenes.includes('desktop')) {
    // Клиент Windows (WinUI): вход без боковой панели, избранное — в его панели (`DesktopHome`).
    for (const [width, h] of [
      [1120, 740],
      [760, 620],
      [360, 430],
    ]) {
      const page = await person(browser, width);
      await page.setViewportSize({ width, height: h });
      await page.addInitScript(() => {
        window.chrome = {
          ...window.chrome,
          webview: { postMessage: () => {}, addEventListener: () => {}, removeEventListener: () => {} },
        };
      });
      await home(page);
      await shoot(page, `r65-desktop-${h}`);
      await page.context().close();
    }
  }
  if (scenes.includes('low')) {
    // Низкие окна клиента Windows на Electron и ноутбука: та же главная с панелью (R65).
    for (const [width, h] of [
      [720, 480],
      [1280, 600],
    ]) {
      const page = await person(browser, width);
      await page.setViewportSize({ width, height: h });
      await home(page);
      await shoot(page, `r65-low-${h}`);
      await page.context().close();
    }
  }

  if (scenes.includes('camera')) {
    if (!args.dev) throw new Error('сцена camera снимает «было» и «стало» сразу: нужен --dev');
    const deployed = await launch(undefined);
    const zoomed = await launch(args.dev);
    try {
      const host = await person(deployed, 1440);
      await host.goto(base);
      await host.getByRole('button', { name: /Новая встреча/ }).click();
      await host.getByLabel('Ваше имя').fill('Майя');
      await host.getByRole('button', { name: 'Начать встречу' }).click();
      await host
        .locator('[data-media-status="connected"]')
        .waitFor({ timeout: 45000 })
        .catch(async (error) => {
          // Отказ стенда (например, «Слишком много новых встреч за час») — словами, а не тайм-аутом.
          await host.screenshot({ path: path.join(out, 'camera-failed.png') });
          console.error((await host.locator('body').innerText()).slice(0, 600));
          throw error;
        });
      await host.getByRole('button', { name: 'Пригласить участников', exact: true }).click();
      const invitation = await host.getByRole('textbox', { name: 'Ссылка приглашения' }).inputValue();
      await host.getByRole('button', { name: 'Закрыть', exact: true }).click();

      const cameraOn = async (page) => {
        const button = page.getByRole('button', { name: 'Включить камеру', exact: true });
        if (await button.isVisible()) await button.click();
        await page.waitForTimeout(2500);
      };
      const submenu = async (page, name, suffix) => {
        for (const width of [1440, 390]) {
          await page.setViewportSize({ width, height: height(width) });
          await page.waitForTimeout(800);
          await page.mouse.move(20, 300);
          await page.getByRole('button', { name: 'Настройки и действия' }).click();
          await page.getByRole('menuitem', { name: 'Камера' }).hover();
          await page.waitForTimeout(900);
          await shoot(page, name, { suffix });
          await page.keyboard.press('Escape');
          await page.keyboard.press('Escape');
        }
      };
      await cameraOn(host);
      await submenu(host, 'r35-camera-menu', 'before');

      // Стало: тот же человек входит в ту же встречу невыкаченным вебом; у камеры есть зум 1…4.
      const zoom = () => {
        const capabilities = MediaStreamTrack.prototype.getCapabilities;
        const settings = MediaStreamTrack.prototype.getSettings;
        const apply = MediaStreamTrack.prototype.applyConstraints;
        const values = new WeakMap();
        MediaStreamTrack.prototype.getCapabilities = function () {
          const own = capabilities.call(this);
          return this.kind === 'video' && !/screen|window|tab/i.test(this.label)
            ? { ...own, zoom: { min: 1, max: 4, step: 0.1 } }
            : own;
        };
        MediaStreamTrack.prototype.getSettings = function () {
          const own = settings.call(this);
          return this.kind === 'video' ? { ...own, zoom: values.get(this) ?? 1 } : own;
        };
        MediaStreamTrack.prototype.applyConstraints = function (constraints) {
          const value = constraints?.advanced?.find((set) => 'zoom' in set)?.zoom;
          if (typeof value === 'number') values.set(this, value);
          return apply.call(this, { ...constraints, advanced: [] });
        };
      };
      const join = async (page, withZoom) => {
        if (withZoom) await page.addInitScript(zoom);
        await page.goto(invitation);
        await page.getByLabel('Ваше имя').fill('Майя');
        await page.getByRole('button', { name: 'Войти во встречу' }).click();
        await page.locator('[data-media-status="connected"]').waitFor({ timeout: 45000 });
        await cameraOn(page);
      };
      const desk = await person(zoomed, 1440);
      await join(desk, true);
      await submenu(desk, 'r35-r36-camera-menu', 'after');
      await desk.context().close();

      // Своя плитка на телефоне: было — без контрола (у поддельной камеры одна линза), стало — зум.
      for (const [browserToUse, suffix] of [
        [deployed, 'before'],
        [zoomed, 'after'],
      ]) {
        const phone = await person(browserToUse, 390, { isMobile: true, hasTouch: true });
        await join(phone, suffix === 'after');
        if (suffix === 'after') {
          const tile = phone.locator('.person-tile:has(.lens-switch)').first();
          await tile.waitFor({ timeout: 10000 });
          await tile.getByRole('radio', { name: '2×' }).click();
          await phone.waitForTimeout(600);
        }
        await shoot(phone, 'r36-tile', { suffix });
        await phone.context().close();
      }
      await host.context().close();
    } finally {
      await deployed.close();
      await zoomed.close();
    }
  }
} finally {
  writeFileSync(path.join(out, `home-shots-${tag}.json`), JSON.stringify(report, null, 2));
  await browser.close();
}
