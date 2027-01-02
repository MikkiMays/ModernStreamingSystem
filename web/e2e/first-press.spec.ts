import { expect, test, type BrowserContext, type Locator, type Page } from '@playwright/test';
import { DEVICE_SHELF, fake, prepare } from '../scripts/account-fakes.mjs';

/**
 * Нажатие на главной доходит до того, на что нажали (02.01.2027).
 *
 * От «нажал» до «отпустил» у человека проходит около 80 мс. Сдвинулась страница от самого нажатия — отпускание
 * приходится на соседа, щелчка у кнопки нет, и главная молчит. Так терялось первое нажатие гостя на «Присоединиться»:
 * оно закрывало знакомство, и под входом вставала подсказка «Войти через Telegram». Так же — нажатие на встречу в
 * «Избранном», пока над списком открыто поле новой группы. И тот же гость терял цифры кода: знакомство забирало фокус.
 *
 * Ядро и служба Telegram подменены (`scripts/account-fakes.mjs`): вход через Telegram открыт, человек не вошёл.
 */
test.use({ storageState: { cookies: [], origins: [] } });

/** Столько человек держит кнопку мыши. */
const HOLD_MS = 80;

const tour = (page: Page) => page.getByRole('dialog', { name: 'Новая встреча' });
const card = (page: Page) =>
  page.getByRole('region', { name: 'Встречи и беседы — на всех ваших устройствах' });
const join = (page: Page) => page.getByRole('button', { name: 'Присоединиться', exact: true });
/** Вход во встречу на главной: нажатие дошло — вместо него открылся экран входа. */
const entry = (page: Page) => page.locator('.home-entry');

async function substitute(context: BrowserContext, page: Page, scene: object) {
  const home = { login: true, me: null, quiet: true, ...scene };
  await prepare(context, home);
  await fake(page, home);
}

async function open(context: BrowserContext, page: Page, scene: object) {
  await substitute(context, page, scene);
  // Вход открыт — главная это уже знает: подсказка о входе встала бы сразу.
  const catalog = page.waitForResponse('**/api/v1/telegram/catalog');
  await page.goto('/');
  await catalog;
  await expect(entry(page)).toBeVisible({ timeout: 25000 });
}

/** Первый заход: знакомство на экране, код уже в поле. Фокус остаётся у знакомства: нажатие, уводя его, и закрывает. */
async function guest(context: BrowserContext, page: Page) {
  await open(context, page, { tour: true });
  await expect(tour(page)).toBeVisible();
  await page.getByLabel('Код встречи или ссылка').evaluate((field: HTMLInputElement) => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(field, '000-000-000');
    field.dispatchEvent(new Event('input', { bubbles: true }));
  });
  await expect(tour(page)).toBeVisible();
}

async function press(page: Page, target: Locator) {
  const box = (await target.boundingBox())!;
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.down();
  await page.waitForTimeout(HOLD_MS);
  await page.mouse.up();
}

test.describe('первый заход', () => {
  test.use({ viewport: { width: 1280, height: 900 } });

  test('нажатие, закрывшее знакомство, доходит до «Присоединиться»; подсказка о входе — в следующий раз', async ({
    context,
    page,
  }) => {
    await guest(context, page);
    await press(page, join(page));
    await expect(entry(page)).toHaveCount(0);

    await page.goto('/');
    await expect(card(page)).toBeVisible({ timeout: 25000 });
    await expect(tour(page)).toHaveCount(0);
  });

  test('Esc — подсказка ждёт, «Пропустить» — встаёт сразу', async ({ context, page }) => {
    await guest(context, page);
    const before = (await join(page).boundingBox())!.y;
    await page.keyboard.press('Escape');
    await expect(tour(page)).toHaveCount(0);
    await page.waitForTimeout(500);
    await expect(card(page)).toHaveCount(0);
    expect((await join(page).boundingBox())!.y, 'страница на месте').toBe(before);

    await page.evaluate(() => localStorage.removeItem('cord:onboarding:v1'));
    await page.reload();
    await page.getByRole('button', { name: 'Пропустить' }).click({ timeout: 25000 });
    await expect(card(page)).toBeVisible();
  });
});

test.describe('первый заход с планшета', () => {
  test.use({ viewport: { width: 820, height: 1180 }, isMobile: true, hasTouch: true });

  test('касание, закрывшее знакомство, доходит до «Присоединиться»', async ({ context, page }) => {
    await guest(context, page);
    await join(page).tap();
    await expect(entry(page)).toHaveCount(0);
  });
});

/*
  Знакомство встаёт через полсекунды после главной и берёт фокус себе. Кто к этому времени уже набирал код, терял
  остальные цифры. Фокус в поле ставит сама страница, едва оно появилось: нажатие сценария на медленной машине пришло бы
  позже знакомства.
*/
for (const [name, options] of [
  ['на компьютере', { viewport: { width: 1280, height: 900 } }],
  ['на телефоне', { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true }],
] as const)
  test.describe(`код набирают сразу ${name}`, () => {
    test.use(options);

    test('цифры на месте, знакомство ждёт следующего открытия главной', async ({ context, page }) => {
      await context.addInitScript(() => {
        if (sessionStorage.getItem('e2e:focused')) return;
        const timer = setInterval(() => {
          const field = document.querySelector<HTMLInputElement>('.home-entry__input');
          field?.focus();
          if (!field || document.activeElement !== field) return;
          clearInterval(timer);
          sessionStorage.setItem('e2e:focused', '1');
        }, 10);
      });
      await substitute(context, page, { tour: true });
      await page.goto('/', { waitUntil: 'commit' });
      await page.waitForFunction(() => document.activeElement?.matches('.home-entry__input'));
      await page.keyboard.type('000000000', { delay: 120 });
      const field = page.getByLabel('Код встречи или ссылка');
      await expect(field).toHaveValue('000-000-000');
      await expect(field).toBeFocused();
      await expect(tour(page)).toHaveCount(0);
      await expect(card(page)).toHaveCount(0);
      if (name === 'на телефоне') await join(page).tap();
      else await press(page, join(page));
      await expect(entry(page)).toHaveCount(0);

      // Ничего не трогали — знакомство встаёт и берёт фокус, как прежде.
      await page.goto('/');
      await expect(tour(page)).toBeVisible({ timeout: 25000 });
      await expect(page.getByRole('button', { name: 'Далее' })).toBeFocused();
    });
  });

test.describe('поле новой группы над «Избранным»', () => {
  test.use({ viewport: { width: 1280, height: 900 } });

  for (const [what, title] of [
    ['пустое', ''],
    ['с названием', 'Работа'],
  ] as const)
    test(`${what}: нажатие на встречу под ним доходит до неё`, async ({ context, page }) => {
      await open(context, page, { favorites: DEVICE_SHELF });
      const saved: string[] = [];
      page.on('request', (request) => {
        if (request.method() === 'PUT' && /\/favorites\/groups\//.test(request.url()))
          saved.push((request.postDataJSON() as { title: string }).title);
      });
      const favorites = page.getByRole('navigation', { name: 'Избранное' });
      await favorites.getByRole('button', { name: 'Создать группу' }).click();
      await expect(favorites.getByRole('textbox', { name: 'Название новой группы' })).toBeFocused();
      await page.keyboard.type(title);
      await press(page, favorites.getByRole('button', { name: /^Команда/ }));
      await expect(entry(page)).toHaveCount(0);
      expect(saved, 'уход из поля сохраняет группу').toEqual(title ? [title] : []);
    });
});
