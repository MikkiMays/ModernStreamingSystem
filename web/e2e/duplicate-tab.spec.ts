import { expect, test, type Browser, type Page, type WebSocket } from '@playwright/test';
import { endMeeting } from './end-meeting';
import { inviteLink, startMeeting } from './support/cinema';

/**
 * Сколько держать копию под наблюдением. Это не запас на медлительность: о пропавшем соединении SFU сообщает секунд
 * через двадцать, и ещё двадцать длится окно возвращения у ядра. Место, потерянное по ошибке — уход старого соединения
 * принят за уход человека, — обнаружится только к этому сроку.
 */
const WATCH_MS = 50_000;

/**
 * Борис открыл встречу, Анна вошла по приглашению. Был ли участник в списке всё время, записывает сама страница Бориса,
 * раз в 250 мс.
 */
async function meetingOfTwo(browser: Browser) {
  const theirs = await browser.newContext();
  const mine = await browser.newContext();
  const close = async () => {
    await mine.close();
    await theirs.close();
  };
  try {
    const host = await theirs.newPage();
    await startMeeting(host, 'Борис');
    const invitation = await inviteLink(host);

    const first = await mine.newPage();
    const sockets: WebSocket[] = [];
    first.on('websocket', (socket) => {
      if (new URL(socket.url()).pathname === '/api/v1/events') sockets.push(socket);
    });
    await first.goto(invitation);
    await first.getByLabel('Ваше имя').fill('Анна');
    await first.getByRole('button', { name: 'Войти во встречу' }).click();
    await expect(first.locator('[data-media-status="connected"]')).toBeVisible({ timeout: 25_000 });
    const tile = host.locator('.person-tile', { hasText: 'Анна' });
    await expect(tile).toBeVisible({ timeout: 20_000 });
    const anna = await tile.getAttribute('data-person');
    await host.evaluate((id) => {
      const seen = { looks: 0, missing: 0 };
      (window as unknown as { cordRoster: typeof seen }).cordRoster = seen;
      setInterval(() => {
        seen.looks++;
        if (!document.querySelector(`.person-tile[data-person="${id}"]`)) seen.missing++;
      }, 250);
    }, anna);
    const roster = () =>
      host.evaluate(
        () => (window as unknown as { cordRoster: { looks: number; missing: number } }).cordRoster,
      );
    return { host, first, sockets, tile, roster, close };
  } catch (failure) {
    await close();
    throw failure;
  }
}

/** «Дублировать вкладку»: новая вкладка с копией `sessionStorage`. Вошла она или уже выведена — решает вызывающий. */
async function duplicate(tab: Page) {
  const opened = tab.context().waitForEvent('page');
  await tab.evaluate(() => void window.open(location.href));
  const copy = await opened;
  // Копия вошла — или её уже вывели: выход первой вкладки успевает раньше, чем копия дождётся медиа.
  await expect(copy.locator('[data-media-status="connected"], .ended-stage').first()).toBeVisible({
    timeout: 25_000,
  });
  return copy;
}

const surrendered = (tab: Page) =>
  expect(tab.locator('.ended-stage')).toContainText('Встреча открыта в другом окне');

/**
 * «Дублировать вкладку» (Р-186). Копия получает копию `sessionStorage` — тот же допуск — и входит тем же участником;
 * SFU отдаёт ей место, а первой вкладке закрывает медиа. Первая уступила встречу, а не вышла из неё: команда `leave`
 * от неё завершила бы участника и вывела бы из встречи обе вкладки.
 */
test('копия вкладки забирает встречу: в ней остаются, у остальных участник не пропадает (Р-186)', async ({
  browser,
}) => {
  test.setTimeout(150_000);
  const { host, first, sockets, roster, close } = await meetingOfTwo(browser);
  try {
    const copy = await duplicate(first);
    const entered = Date.now();
    while (Date.now() - entered < WATCH_MS) {
      const after = `через ${((Date.now() - entered) / 1000).toFixed(1)} с после входа копии`;
      expect(await copy.locator('.ended-stage').count(), `итоговый экран в копии ${after}`).toBe(0);
      expect((await roster()).missing, `участник пропал у остальных ${after}`).toBe(0);
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
    await expect(copy.locator('[data-media-status="connected"]')).toBeVisible();
    expect((await roster()).looks, 'список смотрели всё время').toBeGreaterThan(WATCH_MS / 250 / 2);

    // Первая вкладка говорит, куда делась встреча, и сокета того же участника рядом с живой вкладкой не держит.
    await surrendered(first);
    expect(sockets.length).toBeGreaterThan(0);
    expect(
      sockets.filter((socket) => !socket.isClosed()),
      'открытые сокеты встречи у первой вкладки',
    ).toHaveLength(0);

    await host.getByRole('button', { name: 'Настройки и действия' }).click();
    await endMeeting(host);
  } finally {
    await close();
  }
});

/**
 * Дорога назад (Р-186). Уступившая вкладка помнит конец встречи, и память эта — про перезагрузку: простое обновление
 * страницы место у копии не забирает. Встречу, о которой вкладка попросила сама и которую ей отдали, она забирает: та
 * вкладка место уже отпустила, и экран входа вместо встречи вывел бы участника у всех.
 */
test('уступившая вкладка возвращает встречу кнопкой, а не перезагрузкой (Р-186)', async ({ browser }) => {
  test.setTimeout(180_000);
  const { host, first, tile, roster, close } = await meetingOfTwo(browser);
  const another = await browser.newContext();
  try {
    const copy = await duplicate(first);
    await surrendered(first);
    await first.getByRole('button', { name: 'На главную' }).click();
    await first.getByRole('button', { name: /^Вернуться во встречу/ }).click();
    await expect(first.locator('[data-media-status="connected"]')).toBeVisible({ timeout: 25_000 });
    await expect(copy.locator('[data-media-status]')).toHaveCount(0);

    // Теперь встречу забирает вторая копия, а первую вкладку человек просто обновляет.
    const next = await duplicate(first);
    await surrendered(first);
    await first.reload();
    await expect(first.getByRole('button', { name: 'Войти во встречу' })).toBeVisible({ timeout: 20_000 });
    await expect(next.locator('[data-media-status="connected"]')).toBeVisible();

    // Срок, за который место, отпущенное зря, пропало бы у остальных: соединение SFU и окно возвращения.
    const settled = Date.now();
    while (Date.now() - settled < WATCH_MS) {
      expect((await roster()).missing, 'участник пропал у остальных').toBe(0);
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
    await expect(next.locator('[data-media-status="connected"]')).toBeVisible();

    // Вторая дорога: первая вкладка идёт в чужую встречу, ядро напоминает, что человек уже в этой, — «Перейти туда».
    const elsewhere = await another.newPage();
    await startMeeting(elsewhere, 'Вера');
    await first.goto(await inviteLink(elsewhere));
    await first.getByRole('button', { name: 'Войти во встречу' }).click();
    const choice = first.getByRole('dialog', { name: /^Вы уже во встрече/ });
    await choice.getByRole('button', { name: 'Перейти туда' }).click({ timeout: 25_000 });
    await expect(first.locator('[data-media-status="connected"]')).toBeVisible({ timeout: 25_000 });
    await expect(next.locator('[data-media-status]')).toHaveCount(0);
    expect((await roster()).missing, 'участник пропал у остальных').toBe(0);
    await expect(tile).toHaveCount(1);

    await host.getByRole('button', { name: 'Настройки и действия' }).click();
    await endMeeting(host);
  } finally {
    await another.close();
    await close();
  }
});
