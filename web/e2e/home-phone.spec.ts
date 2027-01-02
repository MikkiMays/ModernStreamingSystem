import { expect, test, type BrowserContext, type Page } from '@playwright/test';
import { fake, prepare, ROOM } from '../scripts/account-fakes.mjs';

/**
 * Главная на телефоне (владелец, 19.12): «при входе с телефона страница листается вниз, не должно быть так. а также
 * когда добавляешь на главный экран к себе, верхняя не видна пользователю и он просто даже не может нажать на кнопку
 * избранных».
 *
 * Ядро и службы подменены (`scripts/account-fakes.mjs`), поэтому сценарий идёт и против собранного веба
 * (`vite preview`), без продукта. Вырез и строка состояния iPhone на экране «Домой» (`viewport-fit=cover`,
 * `black-translucent`) — подмена `env(safe-area-inset-*)` самим Chromium (CDP `Emulation.setSafeAreaInsetsOverride`).
 */

/**
 * Окно Safari iPhone 13 под панелями браузера и Chrome Pixel 7 — те, на которых страница была на 56 px выше экрана.
 * `roomy` — подсказка «на экран „Домой“» помещается в экран вместе со входом и подвалом; в окне iPhone не помещается
 * (вход, подвал и подсказка вместе выше 664 px), и её видно краем под подвалом.
 */
const PHONES = [
  { name: 'iPhone 13', width: 390, height: 664, roomy: false },
  { name: 'Pixel 7', width: 412, height: 839, roomy: true },
];
/** iPhone 13 на экране «Домой»: строка состояния с вырезом сверху, жест «домой» снизу. */
const NOTCH = { top: 47, bottom: 34 };

test.use({ isMobile: true, hasTouch: true, deviceScaleFactor: 2 });

/**
 * Плита «Шифрованная встреча» (Р-210): `shown` — сервер такие встречи предлагает; `reason` — предлагает, а страница не
 * умеет, и на плите самая длинная её строка. Не названо — ядро о шифровании молчит: плиты не видно, место под неё занято.
 * Обе — в «Новогодней»: над входом гирлянда, и места под него там меньше всего.
 */
type Plate = 'shown' | 'reason';

async function open(
  context: BrowserContext,
  page: Page,
  url = '/',
  { meeting = false, fresh = false, plate }: { meeting?: boolean; fresh?: boolean; plate?: Plate } = {},
) {
  const scene = { login: false, me: null, meeting, ...(plate ? { capabilities: { e2ee: 'optin' } } : {}) };
  await prepare(context, scene);
  // Знакомство — свежему человеку: `prepare` отмечает его пройденным, эта строка — следом за ней.
  if (fresh) await context.addInitScript(() => localStorage.removeItem('cord:onboarding:v1'));
  if (plate)
    await context.addInitScript((plate) => {
      localStorage.setItem('cord:e2ee:offer', 'optin');
      localStorage.setItem('cord:theme', 'dark');
      localStorage.setItem('cord:palette', 'newyear');
      if (plate === 'reason') Object.defineProperty(navigator, 'locks', { value: undefined });
    }, plate);
  await fake(page, scene);
  await page.goto(url);
  const sealed = page.locator('.home-entry__sealed');
  if (plate === 'shown') await expect(sealed).toBeEnabled();
  if (plate === 'reason') await expect(sealed).toBeDisabled({ timeout: 15_000 });
}

/** Вырез — до загрузки: страница сразу встаёт так, как встала бы на телефоне. */
async function notch(context: BrowserContext, page: Page) {
  const cdp = await context.newCDPSession(page);
  await cdp.send('Emulation.setSafeAreaInsetsOverride', {
    insets: {
      top: NOTCH.top,
      topMax: NOTCH.top,
      bottom: NOTCH.bottom,
      bottomMax: NOTCH.bottom,
      left: 0,
      leftMax: 0,
      right: 0,
      rightMax: 0,
    },
  });
}

const box = async (page: Page, selector: string) => (await page.locator(selector).first().boundingBox())!;
const pageHeight = (page: Page) => page.evaluate(() => document.scrollingElement!.scrollHeight);
const withoutHint = (context: BrowserContext) =>
  context.addInitScript(() => localStorage.setItem('cord:install-hint:dismissed', '1'));

async function fits(page: Page, height: number) {
  await expect(page.locator('.home-about')).toBeVisible();
  await expect(page.locator('.install-hint')).toHaveCount(0);
  expect(await pageHeight(page), 'страница не выше экрана').toBeLessThanOrEqual(height);
  const about = await box(page, '.home-about');
  expect(about.y + about.height, '«О программе» в экране').toBeLessThanOrEqual(height);
}

for (const phone of PHONES) {
  test.describe(phone.name, () => {
    test.use({ viewport: { width: phone.width, height: phone.height } });

    for (const [named, plate] of [
      ['', undefined],
      [', with the «Шифрованная встреча» plate', 'shown'],
    ] as const) {
      test(`without the «Домой» hint the home fits the screen, footer included${named}`, async ({
        context,
        page,
      }) => {
        await withoutHint(context);
        await open(context, page, '/', { plate });
        await fits(page, phone.height);
      });

      test(`the «Домой» hint stands below the footer, not over it${named}`, async ({ context, page }) => {
        await open(context, page, '/', { plate });
        const hint = page.locator('.install-hint');
        await expect(hint).toBeVisible();
        const about = await box(page, '.home-about');
        expect(about.y + about.height, 'подвал — на первом экране').toBeLessThanOrEqual(phone.height);
        expect((await hint.boundingBox())!.y, 'подсказка ниже подвала').toBeGreaterThanOrEqual(
          about.y + about.height,
        );
        if (phone.roomy)
          expect(await pageHeight(page), 'страница не выше экрана').toBeLessThanOrEqual(phone.height);
        expect(await page.evaluate(() => scrollY), 'страница не уехала сама').toBe(0);
      });
    }
  });
}

/** По-французски и причина, и подвал занимают на строку больше, чем по-русски. */
for (const locale of ['ru-RU', 'fr-FR'])
  test.describe(`the longest reason on the plate, ${locale}`, () => {
    test.use({ viewport: { width: PHONES[0]!.width, height: PHONES[0]!.height }, locale });

    test('the home still fits the screen, and the plates still read as big and small', async ({
      context,
      page,
    }) => {
      await withoutHint(context);
      await open(context, page, '/', { plate: 'reason' });
      await fits(page, PHONES[0]!.height);
      const [big, small] = [await box(page, '.home-entry__create'), await box(page, '.home-entry__sealed')];
      expect(big.height / small.height).toBeGreaterThan(1.5);
      expect(small.height, 'палец попадает').toBeGreaterThanOrEqual(44);
      const baubles = await page
        .locator('.winter-bauble__rim')
        .evaluateAll((all) => all.map((rim) => rim.getBoundingClientRect().bottom).filter((y) => y > 0));
      expect(Math.max(...baubles), 'шары — на синей плите').toBeLessThan(big.y + big.height);
    });
  });

test.describe('fresh profile', () => {
  test.use({
    viewport: { width: PHONES[0]!.width, height: PHONES[0]!.height },
    storageState: { cookies: [], origins: [] },
  });

  test('opening the home does not scroll the page: the tour focuses «Далее» without scrolling', async ({
    context,
    page,
  }) => {
    // Каждый `focus()` без `preventScroll` — просьба браузеру докрутить страницу (на телефоне он её выполняет).
    await context.addInitScript(() => {
      const calls: string[] = [];
      (window as unknown as { scrollingFocus: string[] }).scrollingFocus = calls;
      const focus = HTMLElement.prototype.focus;
      HTMLElement.prototype.focus = function (this: HTMLElement, options?: FocusOptions) {
        if (!options?.preventScroll) calls.push(this.outerHTML.slice(0, 80));
        focus.call(this, options);
      };
    });
    await open(context, page, '/', { fresh: true });
    await expect(page.getByRole('dialog', { name: 'Новая встреча' })).toContainText('1 из 3');
    await expect(page.getByRole('button', { name: 'Далее' })).toBeFocused();
    expect(
      await page.evaluate(() => (window as unknown as { scrollingFocus: string[] }).scrollingFocus),
    ).toEqual([]);
    expect(await page.evaluate(() => scrollY)).toBe(0);
  });
});

test.describe('home screen with a notch', () => {
  test.use({ viewport: { width: PHONES[0]!.width, height: PHONES[0]!.height } });

  test('the menu, the drawer with «Избранное» and the prejoin header are below the status bar', async ({
    context,
    page,
  }) => {
    await notch(context, page);
    await open(context, page);
    const burger = page.getByRole('button', { name: 'Открыть меню' });
    expect((await burger.boundingBox())!.y, 'меню ниже выреза').toBeGreaterThanOrEqual(NOTCH.top);
    // Шапка — до самого верха: под часами её фон, а не прокрученная страница.
    const bar = await box(page, '.home-bar');
    expect(bar.y).toBe(0);
    expect(bar.height).toBe(56 + NOTCH.top);

    await burger.click();
    const drawer = page.locator('.home-drawer');
    await expect(drawer.getByRole('navigation', { name: 'Избранное' })).toBeVisible();
    for (const control of [
      drawer.getByRole('button', { name: 'Закрыть меню' }),
      drawer.getByRole('heading', { name: 'Избранное' }),
    ])
      expect((await control.boundingBox())!.y, 'верх панели ниже выреза').toBeGreaterThanOrEqual(NOTCH.top);
    const last = (await drawer.locator('.home-nav__foot > *').last().boundingBox())!;
    expect(last.y + last.height, 'низ панели над жестом «домой»').toBeLessThanOrEqual(
      PHONES[0]!.height - NOTCH.bottom,
    );

    // Окно настроек отступ уже имело (`settings.css`) — он не удвоился.
    await drawer.getByRole('button', { name: 'Настройки', exact: true }).click();
    const settings = page.locator('.settings-window');
    await expect(settings).toBeVisible();
    expect(await settings.evaluate((node) => getComputedStyle(node).paddingTop)).toBe(`${NOTCH.top}px`);
    await page.keyboard.press('Escape');
    await expect(settings).toHaveCount(0);

    await page.getByRole('button', { name: /Новая встреча/ }).click();
    const back = page.locator('.prejoin-page .app-header').getByRole('button').first();
    await expect(back).toBeVisible();
    expect((await back.boundingBox())!.y, 'шапка предвхода ниже выреза').toBeGreaterThanOrEqual(NOTCH.top);
  });

  test('the meeting header is below the status bar, the dock above the home gesture', async ({
    context,
    page,
  }) => {
    await notch(context, page);
    await open(context, page, `/room/${ROOM}`, { meeting: true });
    const header = page.locator('.meeting-header');
    await expect(header).toBeVisible();
    for (const button of await header.getByRole('button').all())
      expect((await button.boundingBox())!.y, 'кнопки шапки ниже выреза').toBeGreaterThanOrEqual(NOTCH.top);
    const dock = await box(page, '.call-dock');
    // Полоска жеста — 13 px у края; всё поле в 34 px пульту не нужно, от него под пультом зияла пустота (22.12.2026).
    expect(dock.y + dock.height, 'пульт над полоской жеста «домой»').toBeLessThanOrEqual(
      PHONES[0]!.height - 20,
    );
    expect(dock.y + dock.height, 'и не выше поля жеста').toBeGreaterThanOrEqual(
      PHONES[0]!.height - NOTCH.bottom,
    );
    const stage = await box(page, '.stage-wrap');
    expect(stage.y + stage.height, 'сцена до самого низа').toBe(PHONES[0]!.height);
  });

  /*
    Во весь экран на iPhone (полного экрана для элементов там нет — встреча ложится на всё окно сама,
    `core/fullscreen.ts`): сцена — от края до края, без полос фона страницы; плитки, пульт и кнопка под ним — вне
    строки состояния и жеста «домой».
  */
  test('the fullscreen meeting covers the screen edge to edge, its controls clear the notch', async ({
    context,
    page,
  }) => {
    await context.addInitScript(() => {
      Object.defineProperty(Navigator.prototype, 'standalone', { get: () => true });
      Object.defineProperty(Document.prototype, 'fullscreenEnabled', { get: () => false });
    });
    await notch(context, page);
    await open(context, page, `/room/${ROOM}`, { meeting: true });
    await page.getByRole('button', { name: 'Настройки и действия' }).click();
    await page.getByRole('menuitem', { name: 'Полноэкранный режим' }).click();
    await expect(page.locator('.meeting-page[data-full="true"]')).toBeVisible();
    const { width, height } = PHONES[0]!;
    const stage = await box(page, '.stage-wrap');
    expect([stage.x, stage.y, stage.width, stage.height], 'сцена во весь экран').toEqual([
      0,
      0,
      width,
      height,
    ]);
    // Кадр — до нижнего края; сверху плитки (и «…» верхней) — ниже строки состояния: там её не нажать.
    const tile = await box(page, '.person-tile');
    expect(tile.y, 'плитки ниже выреза').toBeGreaterThanOrEqual(NOTCH.top);
    for (const selector of ['.call-footer', '.controls-toggle']) {
      const control = await box(page, selector);
      expect(control.y + control.height, `${selector} над жестом «домой»`).toBeLessThanOrEqual(
        height - NOTCH.bottom,
      );
    }
  });
});
