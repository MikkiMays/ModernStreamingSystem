import { expect, test, type Browser, type Page } from '@playwright/test';

/**
 * Вход в шифрованную встречу глазами человека (Р-196, Р-210): своя плита на главной, ссылка с секретом в окне
 * «Пригласить» — у создавшей и у вошедшего по её ссылке, — пометка на предвходе, вход по коду с допуском у двери,
 * обычная встреча с соседней плиты, едва вышли из шифрованной, и страница отказа вместо открытой встречи.
 *
 * Идёт там, где сервер такие встречи предлагает (`capabilities.e2ee`), то есть на стенде через `scripts/stand-dev.mjs`;
 * иначе сценарий себя пропускает. Служебного флага и `window.__cordE2ee` здесь нет намеренно: всё, что сценарий
 * нажимает и читает, есть на экране. Кто чьи кадры открыл, проверяет соседний `e2ee-meeting.spec.ts`. Встреч создаётся
 * три на прогон: у ядра — десять в час с адреса. Место и состояния плиты — `sealed-button.spec.ts`, без ядра.
 */

let offer: string | undefined;
test.beforeEach(async ({ request }) => {
  offer = ((await (await request.get('/api/v1/capabilities')).json()) as { e2ee?: string }).e2ee;
  test.skip(!offer || offer === 'off', 'сервер шифрованных встреч не предлагает');
});

/** Человек: своя страница и всё, что она говорит наружу, — сети и консоли. */
async function person(browser: Browser, name: string) {
  const context = await browser.newContext({
    permissions: ['camera', 'microphone', 'clipboard-read', 'clipboard-write'],
    viewport: { width: 1280, height: 900 },
  });
  const page = await context.newPage();
  const said: string[] = [];
  page.on('console', (message) => said.push(message.text()));
  page.on('request', (request) =>
    said.push(
      `${request.method()} ${request.url()}\n${JSON.stringify(request.headers())}\n${request.postDataBuffer()?.toString('latin1') ?? ''}`,
    ),
  );
  page.on('websocket', (socket) => {
    said.push(socket.url());
    socket.on('framesent', ({ payload }) =>
      said.push(typeof payload === 'string' ? payload : payload.toString('latin1')),
    );
  });
  return { name, context, page, said };
}
type Person = Awaited<ReturnType<typeof person>>;

const connected = (page: Page) =>
  expect(page.locator('[data-media-status="connected"]')).toBeVisible({ timeout: 25_000 });
const label = (page: Page) => page.getByText('Зашифрованная встреча', { exact: true });
const mark = (page: Page, phrase: RegExp) => page.getByRole('button', { name: phrase });
const SECURED = /^Встреча зашифрована сквозным шифрованием/;
const MIXED = /^Встреча зашифрована\. Не все участники проверены/;

/** Плита главной → «Начать встречу»; возвращает тело запроса создания. */
async function create({ page, name }: Person, plate: 'Новая встреча' | 'Шифрованная встреча') {
  await page.goto('/');
  await page.getByRole('button', { name: plate, exact: true }).click();
  await page.getByLabel('Ваше имя').fill(name);
  // Какая это будет встреча, экран говорит сам, а менять здесь нечего.
  await expect(label(page)).toHaveCount(plate === 'Шифрованная встреча' ? 1 : 0);
  await expect(page.getByRole('switch')).toHaveCount(1);
  const creation = page.waitForRequest(
    (request) => request.method() === 'POST' && /\/api\/v1\/rooms$/.test(request.url()),
  );
  await page.getByRole('button', { name: 'Начать встречу' }).click();
  const body = (await creation).postDataJSON() as Record<string, unknown>;
  await connected(page);
  return body;
}

async function enter({ page, name }: Person) {
  await page.getByLabel('Ваше имя').fill(name);
  await page.getByRole('button', { name: 'Войти во встречу' }).click();
}

const secretOf = (link: string) => /[#&]k=([A-Za-z0-9_-]{22})(?:&|$)/.exec(link)?.[1];

test('шифрованная встреча: своя плита, ссылка создавшей и ссылка вошедшего, пометка, вход по коду', async ({
  browser,
}) => {
  test.setTimeout(180_000);
  const [anna, boris, gleb, vera] = [
    await person(browser, 'Анна'),
    await person(browser, 'Борис'),
    await person(browser, 'Глеб'),
    await person(browser, 'Вера'),
  ];
  const everyone = [anna, boris, gleb, vera];
  try {
    await test.step('1. создала плитой «Шифрованная встреча»: встреча зашифрована', async () => {
      expect(await create(anna, 'Шифрованная встреча')).toMatchObject({ e2ee: true });
      await expect(mark(anna.page, SECURED)).toBeVisible({ timeout: 20_000 });
    });

    const { link, secret, code } =
      await test.step('2. «Пригласить»: ссылка с секретом, потом код', async () => {
        await anna.page.getByRole('button', { name: 'Пригласить участников', exact: true }).click();
        const dialog = anna.page.getByRole('dialog', { name: 'Пригласить во встречу' });
        await expect(dialog).toContainText(
          'В ссылке есть секрет проверки: вошедших по ней устройства участников узнают сами',
        );
        await expect(dialog).toContainText('Вошедших по коду участникам придётся впускать вручную');
        const link = await dialog.getByRole('textbox', { name: 'Ссылка приглашения' }).inputValue();
        const secret = secretOf(link);
        // Самой ссылки в сообщении об ошибке быть не должно: журнал прогона видят не только участники.
        expect(!!secret, 'в ссылке приглашения есть секрет').toBe(true);
        await dialog.getByRole('button', { name: 'Скопировать приглашение' }).click();
        await expect(dialog.getByRole('button', { name: 'Ссылка скопирована' })).toBeVisible();
        const copied = await anna.page.evaluate(() => navigator.clipboard.readText());
        expect(copied === link, 'скопирована та же ссылка').toBe(true);
        const code = /\d{3}-\d{3}-\d{3}/.exec(await dialog.innerText())?.[0];
        expect(code, 'код встречи на экране').toBeDefined();
        await dialog.getByRole('button', { name: 'Закрыть', exact: true }).click();
        return { link, secret: secret!, code: code! };
      });

    await test.step('3. открыл ссылку: пометка на предвходе, вход без вопросов, знак в шапке', async () => {
      await boris.page.goto(link);
      await expect(label(boris.page)).toBeVisible();
      await enter(boris);
      await connected(boris.page);
      for (const { page } of [anna, boris])
        await expect(mark(page, SECURED)).toBeVisible({ timeout: 20_000 });
      await expect(anna.page.getByRole('button', { name: 'Впустить Борис' })).toHaveCount(0);
    });

    await test.step('4. ссылка вошедшего — код и тот же секрет: по ней входят тоже без вопросов', async () => {
      await boris.page.getByRole('button', { name: 'Пригласить участников', exact: true }).click();
      const dialog = boris.page.getByRole('dialog', { name: 'Пригласить во встречу' });
      await expect(dialog).toContainText(
        'В ссылке есть секрет проверки: вошедших по ней устройства участников узнают сами',
      );
      const his = await dialog.getByRole('textbox', { name: 'Ссылка приглашения' }).inputValue();
      const { origin, pathname } = new URL(his);
      expect([origin, pathname]).toEqual([new URL(link).origin, `/join/${code.replaceAll('-', '')}`]);
      expect(secretOf(his) === secret, 'секрет в ней тот же').toBe(true);
      // Отзывать приглашение — право организатора.
      await expect(dialog.getByRole('button', { name: 'Отозвать ссылку и создать новую' })).toHaveCount(0);
      await dialog.getByRole('button', { name: 'Закрыть', exact: true }).click();

      await gleb.page.goto(his);
      await expect(label(gleb.page)).toBeVisible();
      await enter(gleb);
      await connected(gleb.page);
      for (const { page } of [anna, boris, gleb]) {
        await expect(mark(page, SECURED)).toBeVisible({ timeout: 20_000 });
        await expect(page.getByRole('button', { name: 'Впустить Глеб' })).toHaveCount(0);
      }
    });

    await test.step('5. посторонний прислал ссылку с этим кодом и своим секретом: секрет встречи прежний', async () => {
      const foreign = `${new URL(link).origin}/join/${code.replaceAll('-', '')}#k=${'A'.repeat(22)}`;
      await gleb.page.goto(foreign);
      await expect(label(gleb.page)).toBeVisible();
      await enter(gleb);
      await connected(gleb.page);
      // С чужим секретом своё устройство ждало бы у двери, а в его ссылке ушёл бы дальше секрет постороннего.
      for (const { page } of [anna, boris, gleb]) {
        await expect(mark(page, SECURED)).toBeVisible({ timeout: 20_000 });
        await expect(page.getByRole('button', { name: 'Впустить Глеб' })).toHaveCount(0);
      }
      await gleb.page.getByRole('button', { name: 'Пригласить участников', exact: true }).click();
      const dialog = gleb.page.getByRole('dialog', { name: 'Пригласить во встречу' });
      const his = await dialog.getByRole('textbox', { name: 'Ссылка приглашения' }).inputValue();
      expect(secretOf(his) === secret, 'секрет в его ссылке прежний').toBe(true);
      await dialog.getByRole('button', { name: 'Закрыть', exact: true }).click();
    });

    await test.step('6. вошла по коду: пометки нет, экран ожидания, впустили кнопкой', async () => {
      await vera.page.goto('/');
      await vera.page.getByLabel('Код встречи или ссылка').fill(code.replaceAll('-', ''));
      await vera.page.getByRole('button', { name: 'Присоединиться', exact: true }).click();
      await expect(vera.page.getByLabel('Ваше имя')).toBeVisible();
      await expect(label(vera.page)).toHaveCount(0);
      await enter(vera);
      const waiting = vera.page.getByRole('heading', { name: 'Ждём, пока вас впустят' });
      await expect(waiting).toBeVisible({ timeout: 25_000 });
      // До срока кнопка `aria-disabled`, и нажатия Playwright ждёт сам.
      await anna.page.getByRole('button', { name: 'Впустить Вера' }).first().click();
      await expect(waiting).toHaveCount(0, { timeout: 20_000 });
      await expect(mark(anna.page, MIXED)).toBeVisible({ timeout: 20_000 });
    });

    await test.step('7. вошедшей по коду ссылку с проверкой не выдумывают', async () => {
      await vera.page.getByRole('button', { name: 'Пригласить участников', exact: true }).click();
      const dialog = vera.page.getByRole('dialog', { name: 'Пригласить во встречу' });
      await expect(dialog).toContainText('На этом устройстве нет ссылки с проверкой');
      await expect(dialog).toContainText(code);
      await expect(dialog.getByRole('textbox')).toHaveCount(0);
      await expect(dialog.getByRole('img')).toHaveCount(0);
      await expect(dialog.getByRole('link')).toHaveCount(0);
    });

    await test.step('вышла и сразу начала обычную: плита «Новая встреча» прошлого выбора не помнит', async () => {
      // Сначала выйти: в двух встречах сразу не бывают, и о прежней спросил бы экран новой (`one-meeting.spec.ts`).
      const left = anna.page.waitForResponse(
        (response) =>
          /\/commands$/.test(response.url()) &&
          (response.request().postDataJSON() as { type?: string }).type === 'leave',
      );
      await anna.page.getByRole('button', { name: 'Выйти из встречи', exact: true }).click();
      expect((await left).ok(), 'ядро знает, что она вышла').toBe(true);
      expect((await create(anna, 'Новая встреча')).e2ee).toBe(false);
      await expect(anna.page.getByRole('button', { name: /^Встреча зашифрована/ })).toHaveCount(0);
    });

    await test.step('секрета ссылки ни в сети, ни в консоли не было ни у кого', () => {
      for (const { name, said } of everyone) {
        expect(said.length, name).toBeGreaterThan(10);
        expect(said.filter((one) => one.includes(secret)).length, `${name}: секрет наружу`).toBe(0);
      }
    });
  } finally {
    for (const { context } of everyone) await context.close();
  }
});

test('ссылка с секретом, а встреча открытая: страница отказа', async ({ browser }) => {
  test.setTimeout(90_000);
  const [host, tricked] = [await person(browser, 'Анна'), await person(browser, 'Обманутый')];
  try {
    // Обычная названа вслух: промолчать значило бы положиться на режим сервера.
    expect((await create(host, 'Новая встреча')).e2ee).toBe(false);
    await expect(host.page.getByRole('button', { name: /^Встреча зашифрована/ })).toHaveCount(0);
    await host.page.getByRole('button', { name: 'Пригласить участников', exact: true }).click();
    const link = await host.page.getByRole('textbox', { name: 'Ссылка приглашения' }).inputValue();
    expect(secretOf(link)).toBeUndefined();

    const { page, said } = tricked;
    await page.goto(`${link}${link.includes('#') ? '&' : '#'}k=${'A'.repeat(22)}`);
    await expect(label(page)).toBeVisible();
    await enter(tricked);
    await expect(page.getByRole('heading', { level: 1, name: 'Не входите в эту встречу' })).toBeVisible({
      timeout: 25_000,
    });
    await expect(page.getByRole('alert')).toContainText('Ссылка ведёт в зашифрованную встречу');
    // Выход один, и войти всё равно не предлагают.
    await expect(page.getByRole('main').getByRole('button')).toHaveText(['На главную']);
    await expect(page.locator('[data-media-status]')).toHaveCount(0);
    expect(said.filter((one) => one.includes('/rtc')).length, 'к SFU не соединялись').toBe(0);
    await page.getByRole('main').getByRole('button', { name: 'На главную' }).click();
    await expect(page.getByRole('button', { name: /Новая встреча/ })).toBeVisible();
  } finally {
    for (const { context } of [host, tricked]) await context.close();
  }
});
