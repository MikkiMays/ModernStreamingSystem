import { expect, test, type BrowserContext, type Locator, type Page } from '@playwright/test';
import { fake, prepare } from '../scripts/account-fakes.mjs';

/**
 * Плита «Шифрованная встреча» на главной (Р-210): место под неё решено до первого кадра, и её появление ничего не двигает;
 * какую плиту нажали, такую встречу и просят у сервера — и никакую другую, что бы он ни отвечал.
 *
 * Ядро подменено (`scripts/account-fakes.mjs`): о себе оно отвечает, когда скажет сценарий, а встреч не создаёт. Саму
 * шифрованную встречу с этой плиты проводят `e2ee-entry.spec.ts` и `e2ee-meeting.spec.ts`.
 */
test.use({ storageState: { cookies: [], origins: [] } });

/** Столько человек держит кнопку мыши. */
const HOLD_MS = 80;
const OFFER = 'cord:e2ee:offer';

const open = (page: Page) => page.getByRole('button', { name: 'Новая встреча', exact: true });
const sealed = (page: Page) => page.getByRole('button', { name: 'Шифрованная встреча', exact: true });
const room = (page: Page) => page.locator('.home-entry__sealed');
const code = (page: Page) => page.getByLabel('Код встречи или ссылка');
const join = (page: Page) => page.getByRole('button', { name: 'Присоединиться', exact: true });
const entry = (page: Page) => page.locator('.home-entry');
const start = (page: Page) => page.getByRole('button', { name: 'Начать встречу' });

interface Server {
  /** Ответить о себе всем, кто спросил и ещё спросит. */
  tell(e2ee: 'off' | 'optin' | 'default'): void;
  /** Какие встречи у него просили: `e2ee` каждого запроса создания. */
  asked: unknown[];
}

/** Ядро подменено и о себе ещё молчит; `kept` — чем оно ответило на этом устройстве в прошлый раз. */
async function server(
  context: BrowserContext,
  page: Page,
  kept?: string,
  { tour = false } = {},
): Promise<Server> {
  const scene = { login: false, me: null, quiet: true, tour };
  await prepare(context, scene);
  if (kept)
    await context.addInitScript(([key, value]) => localStorage.setItem(key!, value!), [OFFER, kept] as const);
  await fake(page, scene);
  let answer: string | undefined;
  let heard = () => {};
  const told = new Promise<void>((resolve) => (heard = resolve));
  await page.route('**/api/v1/capabilities', async (route) => {
    await told;
    await route.fulfill({
      json: {
        ...{ admissionOpen: true, name: 'Cord', passwordRequired: false, maxParticipants: 20, maxScreens: 2 },
        ...{ frameRates: [30, 60], resolutions: [720, 1080], recoverySeconds: 20, favoritesMax: 10 },
        ...{ fileMaxBytes: 1_000_000, roomMaxBytes: 10_000_000, region: 'local', nodes: [] },
        e2ee: answer,
        quality: {
          default: { resolution: 720, fps: 30 },
          ceiling: { resolution: 1080, fps: 60 },
          ...{ settleMs: 4000, cameraYieldsToScreen: false },
        },
      },
    });
  });
  const asked: unknown[] = [];
  await page.route('**/api/v1/rooms', (route) => {
    asked.push((route.request().postDataJSON() as { e2ee?: unknown }).e2ee);
    return route.fulfill({ status: 429, json: { code: 'RATE_LIMITED', detail: 'Слишком часто' } });
  });
  return {
    asked,
    tell(e2ee) {
      answer = e2ee;
      heard();
    },
  };
}

/** Главная открыта — вкладка уже подключена к серверу, — а о себе он ещё молчит. */
async function home(
  context: BrowserContext,
  page: Page,
  kept?: string,
  options?: { tour?: boolean },
): Promise<Server> {
  const core = await server(context, page, kept, options);
  await page.goto('/');
  await expect(entry(page)).toBeVisible({ timeout: 25000 });
  // Карточки въезжают на место при загрузке: мерить — когда встали.
  await page.evaluate(() =>
    Promise.all(
      [...document.querySelectorAll('.home-entry__hero > :not(.winter-baubles)')].flatMap((card) =>
        card.getAnimations().map((motion) => motion.finished),
      ),
    ),
  );
  return core;
}

const places = (page: Page) =>
  Promise.all([open(page), code(page), join(page)].map((control) => control.boundingBox()));
const middle = async (target: Locator) => {
  const box = (await target.boundingBox())!;
  return [box.x + box.width / 2, box.y + box.height / 2] as const;
};

for (const width of [1280, 1024, 600]) {
  test.describe(`сервер на этом устройстве ещё не отвечал, окно ${width}`, () => {
    test.use({ viewport: { width, height: 900 } });

    test('ответ через секунду: плита проступает на занятом месте, соседи стоят', async ({
      context,
      page,
    }) => {
      const core = await home(context, page);
      await page.waitForTimeout(1000);
      await expect(room(page)).toHaveCount(1);
      await expect(room(page)).toBeHidden();
      const before = [...(await places(page)), await room(page).boundingBox()];
      core.tell('optin');
      await expect(sealed(page)).toBeVisible();
      await expect(sealed(page)).toBeEnabled();
      await page.waitForTimeout(400);
      expect([...(await places(page)), await sealed(page).boundingBox()]).toEqual(before);
      expect(
        await page.evaluate(() => document.documentElement.scrollWidth - innerWidth),
      ).toBeLessThanOrEqual(0);
    });

    for (const [name, target] of [
      ['Новая встреча', open],
      ['Присоединиться', join],
    ] as const)
      test(`плита появилась, пока кнопку держат: «${name}» нажалась`, async ({ context, page }) => {
        const core = await home(context, page);
        await code(page).fill('000-000-000');
        await page.mouse.move(...(await middle(target(page))));
        await page.mouse.down();
        core.tell('optin');
        await expect(sealed(page)).toBeVisible();
        await page.waitForTimeout(HOLD_MS);
        await page.mouse.up();
        await expect(entry(page)).toHaveCount(0);
      });
  });
}

test('самый первый заход: экран подключения ждёт ответа, и главная открывается сразу с плитой', async ({
  context,
  page,
}) => {
  const core = await server(context, page);
  await context.addInitScript(() => sessionStorage.removeItem('cord:session:v1'));
  await page.route('**/api/v1/session', (route) =>
    route.fulfill({ json: { token: 't', expiresAt: 4102444800, name: '', passwordRequired: false } }),
  );
  await page.goto('/');
  await page.waitForTimeout(1000);
  await expect(entry(page)).toHaveCount(0);
  core.tell('optin');
  await expect(sealed(page)).toBeEnabled({ timeout: 25000 });
  await expect(sealed(page)).toHaveAttribute('data-place', 'shown');
});

test('сервер таких встреч не предлагает: место пустое, а в следующий раз его нет', async ({
  context,
  page,
}) => {
  const core = await home(context, page);
  const before = await places(page);
  const answered = page.waitForResponse('**/api/v1/capabilities');
  core.tell('off');
  await answered;
  await expect.poll(() => page.evaluate((key) => localStorage.getItem(key), OFFER)).toBe('off');
  await expect(sealed(page)).toHaveCount(0);
  expect(await places(page)).toEqual(before);
  await page.reload();
  await expect(open(page)).toBeVisible({ timeout: 25000 });
  await expect(room(page)).toHaveCount(0);
});

test('сервер передумал, пока плита на экране: выключена и говорит об этом, никто не сдвинулся', async ({
  context,
  page,
}) => {
  const core = await home(context, page, 'optin');
  await expect(sealed(page)).toBeEnabled();
  await expect(sealed(page)).toHaveAccessibleDescription('Слышат и видят только участники');
  const before = [...(await places(page)), await sealed(page).boundingBox()];
  core.tell('off');
  await expect(sealed(page)).toBeDisabled();
  await expect(sealed(page)).toHaveAccessibleDescription('Сейчас недоступно');
  expect([...(await places(page)), await sealed(page).boundingBox()]).toEqual(before);
});

/** В окне 1024 причине нужна лишняя строка — там плита и выросла бы; в широком она помещается и так. */
for (const width of [1280, 1024])
  test(`браузер не умеет: причина длиннее прежней строки, а плита от неё не растёт, окно ${width}`, async ({
    context,
    page,
  }) => {
    await page.setViewportSize({ width, height: 900 });
    await context.addInitScript(() => Object.defineProperty(navigator, 'locks', { value: undefined }));
    const core = await home(context, page, 'optin');
    await expect(sealed(page)).toHaveAccessibleDescription('Слышат и видят только участники');
    const before = [...(await places(page)), await sealed(page).boundingBox()];
    core.tell('optin');
    await expect(sealed(page)).toBeDisabled({ timeout: 15000 });
    await expect(sealed(page)).toHaveAccessibleDescription(/^Пока только на компьютере/);
    expect([...(await places(page)), await sealed(page).boundingBox()]).toEqual(before);
  });

test.describe('какую плиту нажали, такую встречу и просят', () => {
  test('шифрованная, отказ, ещё раз — и обычная после неё', async ({ context, page }) => {
    const core = await home(context, page, 'optin');
    core.tell('optin');
    await sealed(page).click();
    await expect(page.getByText('Зашифрованная встреча', { exact: true })).toBeVisible();
    await expect(page.getByRole('switch')).toHaveCount(1);
    for (const times of [1, 2]) {
      await start(page).click();
      await expect.poll(() => core.asked).toEqual(Array(times).fill(true));
      await expect(page.getByRole('alert')).toContainText('Слишком часто');
    }
    await page.getByRole('button', { name: 'На главную' }).click();
    await open(page).click();
    await expect(page.getByText('Зашифрованная встреча', { exact: true })).toHaveCount(0);
    await start(page).click();
    await expect.poll(() => core.asked).toEqual([true, true, false]);
  });

  test('сервер ещё не ответил: «Начать» ждёт, а услышав «не предлагаю», не просит никакой', async ({
    context,
    page,
  }) => {
    const core = await home(context, page, 'optin');
    await sealed(page).click();
    await start(page).click();
    await expect(page.getByRole('button', { name: 'Подключаемся…' })).toBeVisible();
    await page.waitForTimeout(500);
    expect(core.asked).toEqual([]);
    core.tell('off');
    await expect(page.getByRole('alert')).toContainText(
      'Сервер сейчас не создаёт шифрованные встречи. Встреча не начата',
    );
    for (const name of ['Попробовать ещё раз', 'Начать встречу']) {
      await page.getByRole('button', { name }).click();
      await expect(start(page)).toBeEnabled();
      await expect(page.getByRole('alert')).toContainText('Встреча не начата');
    }
    expect(core.asked).toEqual([]);
  });
});

/**
 * Знакомство не закрывает ту плиту, о которой сейчас не говорит: его первая карточка вставала под «Новой встречей» — ровно
 * на «Шифрованную». Мерим прямоугольники, когда карточка доехала.
 */
test.describe('знакомство на первом заходе', () => {
  const card = (page: Page, title: string) => page.getByRole('dialog', { name: title, exact: true });
  const next = (page: Page) => page.getByRole('button', { name: 'Далее', exact: true }).click();

  async function clear(page: Page, title: string, of: Record<string, Locator>) {
    await expect(card(page, title)).toBeVisible();
    await card(page, title).evaluate((popup) =>
      Promise.all(popup.getAnimations({ subtree: true }).map((motion) => motion.finished)),
    );
    const over = (await card(page, title).boundingBox())!;
    expect(over.y, 'карточка в окне целиком').toBeGreaterThanOrEqual(0);
    expect(over.y + over.height, 'карточка в окне целиком').toBeLessThanOrEqual(page.viewportSize()!.height);
    for (const [name, target] of Object.entries(of)) {
      const box = (await target.boundingBox())!;
      const apart =
        over.x + over.width <= box.x ||
        box.x + box.width <= over.x ||
        over.y + over.height <= box.y ||
        box.y + box.height <= over.y;
      expect(apart, `«${title}» не закрывает: ${name}`).toBe(true);
    }
  }

  for (const [width, height] of [
    [1024, 900],
    [1280, 900],
    [1440, 900],
    [1024, 700],
    [1280, 700],
  ] as const)
    for (const kept of ['optin', undefined])
      test(`${width}×${height}, ${kept ? 'плита на экране' : 'место под неё'}`, async ({ context, page }) => {
        await page.setViewportSize({ width, height });
        await home(context, page, kept, { tour: true });
        const entrance = { 'поле кода': code(page), Присоединиться: join(page) };
        await clear(page, 'Новая встреча', { 'место «Шифрованной»': room(page), ...entrance });
        await expect(card(page, 'Новая встреча')).toContainText(kept ? '1 из 6' : '1 из 5');
        await next(page);
        if (kept) {
          await clear(page, 'Шифрованная встреча', { 'синяя плита': open(page), ...entrance });
          await expect(card(page, 'Шифрованная встреча')).toContainText('2 из 6');
          await expect(sealed(page)).toHaveAttribute('data-coachmark-target');
          await next(page);
        }
        await clear(page, 'Вас пригласили?', {
          'синяя плита': open(page),
          'место «Шифрованной»': room(page),
        });
      });

  test('плита проступила посреди знакомства: счёт прежний, шага о ней нет', async ({ context, page }) => {
    await page.setViewportSize({ width: 1280, height: 900 });
    const core = await home(context, page, undefined, { tour: true });
    await expect(card(page, 'Новая встреча')).toContainText('1 из 5');
    core.tell('optin');
    await expect(sealed(page)).toBeVisible();
    await page.setViewportSize({ width: 1300, height: 900 });
    await expect(card(page, 'Новая встреча')).toContainText('1 из 5');
    await next(page);
    await expect(card(page, 'Вас пригласили?')).toContainText('2 из 5');
  });

  test('нажатие на плиту закрывает знакомство и доходит до неё', async ({ context, page }) => {
    await page.setViewportSize({ width: 1280, height: 900 });
    await home(context, page, 'optin', { tour: true });
    await expect(card(page, 'Новая встреча')).toBeVisible();
    await page.mouse.move(...(await middle(sealed(page))));
    await page.mouse.down();
    await page.waitForTimeout(HOLD_MS);
    await page.mouse.up();
    await expect(page.getByText('Зашифрованная встреча', { exact: true })).toBeVisible();
    await expect(page.getByRole('dialog')).toHaveCount(0);
  });

  test('узкое окно: знакомство прежнее, из трёх шагов, и плиту не закрывает', async ({ context, page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await home(context, page, 'optin', { tour: true });
    await clear(page, 'Новая встреча', { 'место «Шифрованной»': room(page), 'поле кода': code(page) });
    await expect(card(page, 'Новая встреча')).toContainText('1 из 3');
    await next(page);
    await clear(page, 'Вас пригласили?', { 'место «Шифрованной»': room(page) });
    await next(page);
    await expect(card(page, 'Меню')).toContainText('3 из 3');
  });

  test('ни плиты, ни места — карточка под «Новой встречей», как прежде', async ({ context, page }) => {
    await page.setViewportSize({ width: 1280, height: 900 });
    await home(context, page, 'off', { tour: true });
    await expect(room(page)).toHaveCount(0);
    await expect(card(page, 'Новая встреча')).toContainText('1 из 5');
    const [over, plate] = [
      (await card(page, 'Новая встреча').boundingBox())!,
      (await open(page).boundingBox())!,
    ];
    expect(over.y).toBeGreaterThanOrEqual(plate.y + plate.height);
  });
});
