import { expect, test, type WebSocketRoute } from '@playwright/test';

/*
  Обрыв сигнала при живом медиапути (R151, правки 05–06.12.2026). Пока звук и видео идут, встреча остаётся
  «на связи»: жёлтого баннера «Возвращаемся в разговор» нет, ядру о потере не сообщается. Если сигнал не
  вернулся за три секунды, появляется тихая строка удержания; когда вернулся — она исчезает. Участник за это
  время не дублируется, камера остаётся в работе.

  Раньше сценарий ждал баннер на каждом обрыве — это и было жалобой: «Восстанавливаем связь» при работающем
  разговоре.
*/
test('a signalling outage with live media keeps the meeting connected and does not duplicate the participant', async ({
  browser,
}) => {
  test.setTimeout(90000);
  const context = await browser.newContext({ permissions: ['camera', 'microphone'] });
  let blocked = false;
  let signaling: WebSocketRoute | undefined;
  const buffered: { socket: WebSocketRoute; message: Buffer | string }[] = [];
  await context.routeWebSocket('**/rtc**', (socket) => {
    signaling = socket;
    const server = socket.connectToServer();
    server.onMessage((message) => {
      if (blocked) buffered.push({ socket, message });
      else void socket.send(message);
    });
  });
  const page = await context.newPage();
  // Баннер живёт секунды: вопрос «был ли он хоть раз» решает запись с самой страницы, а не взгляд в конце.
  await page.addInitScript(() => {
    const seen = { banner: false, statuses: [] as string[] };
    (window as unknown as { cordProbe: typeof seen }).cordProbe = seen;
    setInterval(() => {
      if ((document.body?.innerText ?? '').includes('Возвращаемся в разговор')) seen.banner = true;
      const status = document.querySelector('[data-media-status]')?.getAttribute('data-media-status');
      if (status && seen.statuses.at(-1) !== status) seen.statuses.push(status);
    }, 50);
  });
  const hold = page.locator('[data-hold-notice]');
  try {
    await page.goto('/');
    await page.getByRole('button', { name: /Новая встреча/ }).click();
    await page.getByLabel('Ваше имя').fill('Смена сети');
    await page.getByRole('button', { name: 'Начать встречу' }).click();
    await expect(page.locator('[data-media-status="connected"]')).toBeVisible({ timeout: 25000 });
    await page.getByRole('button', { name: 'Включить камеру' }).click();
    await expect
      .poll(() => page.locator('video.camera-video').evaluate((v: HTMLVideoElement) => v.videoWidth))
      .toBeGreaterThan(0);
    expect(signaling).toBeDefined();
    const credentials = await page.evaluate(() =>
      JSON.parse(sessionStorage.getItem(`cord:session:${location.pathname.split('/').at(-1)}`)!),
    );
    await page.evaluate(() => {
      const probe = (window as unknown as { cordProbe: { banner: boolean; statuses: string[] } }).cordProbe;
      probe.banner = false;
      probe.statuses = [];
    });
    for (const outage of [2000, 5000, 10000]) {
      blocked = true;
      signaling!.close({ code: 1013, reason: 'Test media signaling outage' });
      // Длинный обрыв виден человеку тихой строкой; короткий (меньше трёх секунд) не виден вовсе.
      if (outage >= 5000) await expect(hold).toBeVisible({ timeout: 4500 });
      // The wait is the controlled fault duration, not a synchronization workaround.
      await new Promise((resolve) => setTimeout(resolve, outage));
      blocked = false;
      for (const frame of buffered.splice(0)) frame.socket.send(frame.message);
      // Сигнал вернулся: строки нет. Запас — на шаг лестницы повторов библиотеки (до 10 с).
      await expect(hold).toBeHidden({ timeout: 20000 });
      await expect(page.locator('[data-media-status="connected"]')).toBeVisible();
      const snapshot = await page.request.get(`/api/v1/rooms/${credentials.roomId}`, {
        headers: { Authorization: `Bearer ${credentials.credential}` },
      });
      const state = await snapshot.json();
      expect(state.participants).toHaveLength(1);
      expect(state.participants[0].id).toBe(credentials.participantId);
      await expect(page.getByRole('button', { name: 'Выключить камеру' })).toBeEnabled();
    }
    const probe = await page.evaluate(
      () => (window as unknown as { cordProbe: { banner: boolean; statuses: string[] } }).cordProbe,
    );
    expect(probe.banner, 'жёлтый баннер при живом медиа не показывается').toBe(false);
    expect(probe.statuses, 'статус медиа не уходил из «на связи»').toEqual(['connected']);
    await page.getByRole('button', { name: 'Настройки и действия' }).click();
    await page.getByRole('menuitem', { name: 'Завершить для всех' }).click();
  } finally {
    await context.close();
  }
});
