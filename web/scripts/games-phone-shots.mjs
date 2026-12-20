// Столы игр на телефоне — одна встреча на весь прогон (предел — 10 новых встреч в час с адреса).
//
//   node scripts/games-phone-shots.mjs --base https://cord.online --out ../backlog/screens/games/before
//   node scripts/games-phone-shots.mjs --base https://cord.online --dev 127.0.0.1:5443 --out …   # невыкаченный веб
//
// Хозяин — ПК (открывает игры и раздаёт), гость «Телефон» — 390×844 с касанием, третий — ПК, чтобы за столом
// покера было трое. Снимается то, что видит телефон: портрет 360/390/430 и ландшафт 844×390, обе темы; отчёт —
// `games-phone.json` (переполнение, размер сукна и его доля в экране — главный признак «стол маленький»). Покер и
// дурак снимаются и у хозяина на ПК — 1280/1440/1920/2560 (`--desk 0` — без них): облик там меняться не должен.
import { chromium } from '@playwright/test';
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';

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
const themes = (args.themes ?? 'dark,light').split(',');
const games = new Set((args.games ?? 'poker,durak,chess,gartic').split(','));
const desk = args.desk !== '0';
const phoneSizes = [
  [390, 844],
  [360, 780],
  [430, 932],
  [844, 390],
  [932, 430],
];
const deskSizes = [
  [1280, 800],
  [1440, 900],
  [1920, 1080],
  [2560, 1440],
];
mkdirSync(out, { recursive: true });

const browser = await chromium.launch({
  args: [
    '--use-fake-device-for-media-stream',
    '--use-fake-ui-for-media-stream',
    ...(args.dev
      ? [`--host-resolver-rules=MAP ${new URL(base).hostname}:443 ${args.dev}`, '--ignore-certificate-errors']
      : []),
  ],
});
const report = [];

async function person(width, height, phone = false) {
  const ctx = await browser.newContext({
    viewport: { width, height },
    permissions: ['camera', 'microphone'],
    locale: 'ru-RU',
    ignoreHTTPSErrors: !!args.dev,
    ...(phone
      ? {
          isMobile: true,
          hasTouch: true,
          deviceScaleFactor: 2,
          userAgent:
            'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36',
        }
      : {}),
  });
  await ctx.addInitScript(() =>
    localStorage.setItem(
      'cord:onboarding:v1',
      JSON.stringify({ tour: true, meeting: true, integrations: true }),
    ),
  );
  return ctx.newPage();
}

const connected = (page) => page.locator('[data-media-status="connected"]').waitFor({ timeout: 45000 });

/** Доля экрана под сукном/доской: главный признак «стол маленький». */
async function measure(page, felt) {
  return page.evaluate((selector) => {
    const node = document.querySelector(selector);
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    if (!node) return { felt: null, vw, vh };
    const r = node.getBoundingClientRect();
    const visibleW = Math.max(0, Math.min(r.right, vw) - Math.max(r.left, 0));
    const visibleH = Math.max(0, Math.min(r.bottom, vh) - Math.max(r.top, 0));
    // Наложения, которых быть не должно: лист на лотке хода, лента на полосе или лотке, ставка нижнего места на
    // банке; и цели нажатия меньше 44 px на сцене (на телефоне — касание).
    const box = (selector) => {
      const node = document.querySelector(selector);
      if (!node || !node.getClientRects().length) return null;
      const rect = node.getBoundingClientRect();
      return rect.width && rect.height ? rect : null;
    };
    const overlap = (a, b) =>
      !!a && !!b && a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom;
    const tray = box('.poker-under');
    const stage = document.querySelector('.stage[data-stage-layer]:not([data-away])');
    const small = stage
      ? [...stage.querySelectorAll('button, summary, select, [role="switch"], input[type="range"]')].filter(
          (el) => {
            const rect = el.getBoundingClientRect();
            return rect.width > 0 && rect.height > 0 && (rect.width < 44 || rect.height < 44);
          },
        ).length
      : 0;
    return {
      vw,
      vh,
      felt: { x: Math.round(r.left), y: Math.round(r.top), w: Math.round(r.width), h: Math.round(r.height) },
      share: Math.round(((visibleW * visibleH) / (vw * vh)) * 100) / 100,
      overflowX: document.documentElement.scrollWidth - document.documentElement.clientWidth,
      header: !!box('.meeting-header'),
      sheetOverTray: overlap(box('.poker-sheet'), tray),
      feedOverBar: overlap(box('.poker-log'), box('.poker-bar')) || overlap(box('.poker-log'), tray),
      betOverPot: overlap(box(".poker-seat[data-side='bottom'] .poker-bet"), box('.poker-pot')),
      small,
    };
  }, felt);
}

async function shootPhone(page, name, felt, sizes = phoneSizes) {
  for (const [w, h] of sizes) {
    await page.setViewportSize({ width: w, height: h });
    await page.waitForTimeout(700);
    for (const theme of themes) {
      await page.evaluate((value) => (document.documentElement.dataset.theme = value), theme);
      await page.waitForTimeout(400);
      const file = `${name}-${w}x${h}-${theme}.png`;
      await page.screenshot({ path: path.join(out, file), mask: [page.locator('.meeting-header__code')] });
      const m = await measure(page, felt);
      report.push({ name, size: `${w}x${h}`, theme, file, ...m });
      console.log('shot', file, JSON.stringify(m));
    }
  }
  await page.setViewportSize({
    width: sizes[0][0] < 700 ? 390 : 1440,
    height: sizes[0][0] < 700 ? 844 : 900,
  });
}

/** Тот же стол у хозяина на ПК: панель интеграций закрыта, чтобы сцена была целиком. */
async function shootDesk(page, name, felt) {
  if (!desk) return;
  await page
    .getByRole('button', { name: 'Закрыть панель' })
    .click({ timeout: 2000 })
    .catch(() => {});
  await shootPhone(page, `desk-${name}`, felt, deskSizes);
}

async function openGame(page, game, mode) {
  // Панель интеграций после «Убрать стол» остаётся открытой: нажимать её кнопку второй раз — закрыть.
  const dock = page.locator('button.ui-icon-button[aria-label="Интеграции"]').first();
  if ((await dock.getAttribute('aria-pressed')) !== 'true') await dock.click();
  const back = page.locator('.platform-picker__back');
  if (await back.isVisible().catch(() => false)) await back.click();
  await page.getByRole('button', { name: /Игры/ }).click();
  await page.getByRole('button', { name: game }).click();
  if (mode) await page.getByRole('button', { name: mode }).click();
  await page.getByRole('button', { name: /Открыть (стол|доску|Gartic)/ }).click();
}

/** Убрать игру со сцены её способом: у столов — из «Настроек игры», у шахмат и Gartic — кнопкой в шапке. */
async function closeTable(page, root) {
  if (root === '.chess') {
    await page.locator(root).getByRole('button', { name: 'Закрыть шахматы' }).click();
    await page.getByRole('dialog').getByRole('button', { name: 'Закрыть шахматы' }).click();
  } else if (root === '.gartic') {
    await page.locator(root).getByRole('button', { name: 'Закрыть Gartic' }).click();
  } else {
    await page.locator(root).getByRole('button', { name: 'Настройки игры' }).click();
    await page.getByRole('button', { name: /Убрать стол из встречи/ }).click();
  }
  await page.locator(root).waitFor({ state: 'detached', timeout: 15000 });
}

async function join(invite, name, width, height, phone) {
  const page = await person(width, height, phone);
  await page.goto(invite);
  await page.getByLabel('Ваше имя').fill(name);
  await page.getByRole('button', { name: 'Войти во встречу' }).click();
  await connected(page);
  return page;
}

try {
  const host = await person(1440, 900);
  await host.goto(base);
  await host.getByRole('button', { name: /Новая встреча/ }).click({ timeout: 30000 });
  await host.getByLabel('Ваше имя').fill('Майя');
  await host.getByRole('button', { name: 'Начать встречу' }).click();
  await connected(host);
  await host.getByRole('button', { name: 'Пригласить участников', exact: true }).click();
  const invite = await host.getByRole('textbox', { name: 'Ссылка приглашения' }).inputValue();
  await host.getByRole('button', { name: 'Закрыть', exact: true }).click();
  const phone = await join(invite, 'Телефон', 390, 844, true);
  const third = await join(invite, 'Алекс', 1280, 800, false);
  await host.getByRole('button', { name: 'Включить камеру', exact: true }).click();
  await phone
    .getByRole('button', { name: 'Включить камеру', exact: true })
    .click()
    .catch(() => {});

  if (games.has('poker')) {
    await openGame(host, /Покер/);
    for (const page of [host, phone, third]) await page.locator('.poker-felt').waitFor({ timeout: 20000 });
    await shootPhone(phone, 'poker-empty', '.poker-felt');
    for (const page of [host, phone, third]) await page.locator('.game-seat-action').first().click();
    await host.locator('.games-group').getByRole('button', { name: 'Раздать', exact: true }).click();
    await phone.locator('.poker-mine-cards .playing-card').first().waitFor({ timeout: 20000 });
    await host
      .getByRole('button', { name: 'Закрыть панель' })
      .click()
      .catch(() => {});
    await shootPhone(phone, 'poker-hand', '.poker-felt');
    await shootDesk(host, 'poker-hand', '.poker-felt');
    // Ход телефона — с кнопками действий: доводим до него, ходя за остальных.
    for (let step = 0; step < 30; step++) {
      if (await phone.locator('.poker-controls[data-turn]').count()) break;
      for (const page of [host, third])
        if (await page.locator('.poker-controls[data-turn]').count())
          await page.locator('.poker-action.is-call, .poker-action.is-check').first().click();
      await phone.waitForTimeout(300);
    }
    if (await phone.locator('.poker-controls[data-turn]').count()) {
      await shootPhone(phone, 'poker-my-turn', '.poker-felt');
      // Ставка открыта: шаги, ползунок и «Повысить до…» — самая широкая строка лотка.
      const raise = phone.locator('.poker-action.is-raise');
      if (await raise.count()) {
        await raise.click();
        await shootPhone(phone, 'poker-raise', '.poker-felt');
        await phone
          .locator('.poker-sizer-row .button.ghost')
          .click({ timeout: 3000 })
          .catch(() => {});
      }
    }
    // Зритель у стола и лента на телефоне: лист настроек не ложится на лоток, лента — на полосу и лоток.
    const watcher = await join(invite, 'Зритель', 1280, 800, false);
    await phone.locator('.people-strip .person-tile').first().waitFor({ timeout: 20000 });
    const settings = phone.locator('.poker-bar').getByRole('button', { name: 'Настройки игры' });
    await settings.click();
    const feed = phone.locator('.poker-sheet').getByRole('switch', { name: /Лента игры/ });
    if ((await feed.getAttribute('aria-checked')) !== 'true') await feed.click();
    const watchSizes = [
      [390, 844],
      [844, 390],
      [932, 430],
    ];
    await shootPhone(phone, 'poker-watch-sheet', '.poker-felt', watchSizes);
    await settings.click();
    await shootPhone(phone, 'poker-watch', '.poker-felt', watchSizes);
    await watcher.context().close();
    await closeTable(host, '.poker');
  }
  if (games.has('durak')) {
    await openGame(host, /Дурак/);
    for (const page of [host, phone]) await page.locator('.durak-felt').waitFor({ timeout: 20000 });
    for (const page of [host, phone])
      await page.locator('.durak').getByRole('button', { name: 'Сесть за стол', exact: true }).click();
    await host.locator('.durak').getByRole('button', { name: 'Раздать', exact: true }).first().click();
    await phone.locator('.durak[data-phase="bout"]').waitFor({ timeout: 20000 });
    await shootPhone(phone, 'durak-bout', '.durak-felt');
    await shootDesk(host, 'durak-bout', '.durak-felt');
    await closeTable(host, '.durak');
  }
  if (games.has('chess')) {
    await openGame(host, /Шахматы/);
    await phone.locator('.chess').waitFor({ timeout: 20000 });
    // Мерить доску, а не стол: `.chess` во всю сцену давал 0,65 там, где доски не было вовсе.
    await shootPhone(phone, 'chess', '.chess-board-frame');
    await closeTable(host, '.chess');
  }
  if (games.has('gartic')) {
    await openGame(host, /Gartic/);
    await phone.locator('.gartic').waitFor({ timeout: 20000 });
    await shootPhone(phone, 'gartic', '.gartic');
    // Раунд «Рисуй и угадывай»: телефон садится, хозяин начинает; слово выбирает тот, кому выпало. Мерится холст.
    await phone.getByRole('button', { name: 'Присоединиться' }).click();
    await host.getByRole('button', { name: 'Начать игру' }).click();
    await phone.waitForTimeout(1500);
    for (const page of [host, phone])
      await page
        .locator('.gartic-choose button')
        .first()
        .click({ timeout: 3000 })
        .catch(() => {});
    await phone.locator('.gartic-paper').waitFor({ timeout: 20000 });
    // Художник боком — палитра и инструменты рядом с холстом; рисует тот, у кого инструменты.
    const artist = (await phone.locator('.gartic-tools').count()) ? phone : host;
    await shootPhone(artist, 'gartic-artist', '.gartic-paper', [[844, 390]]);
    await shootPhone(phone, 'gartic-round', '.gartic-paper');
    await closeTable(host, '.gartic');
  }
} finally {
  writeFileSync(path.join(out, 'games-phone.json'), JSON.stringify(report, null, 2) + '\n');
  await browser.close();
}
