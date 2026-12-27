import { expect, test } from '@playwright/test';
import { endMeeting } from './end-meeting';
import { startMeeting } from './support/cinema';

/**
 * Первая ступень возвращения после отказа — 2 с с разбросом ±20 % (`REFUSED_RETRY_MS`, `core/control.ts`), то есть не
 * раньше 1,6 с. Пятьдесят миллисекунд — на дорогу событий браузера до сценария: время ставит он, а не страница.
 */
const FIRST_RETURN_MS = 1600 - 50;

/**
 * Ядро закрывает лишний сокет участника намеренно, с кодом 1008 (Р-186). На этом коде стоит всё правило возвращения,
 * а по дороге к странице он проходит посредников — поэтому проверяется настоящим браузером через настоящий вход:
 * код доходит, и страница, чей сокет вытеснили, возвращается с паузой, а не в ту же секунду.
 */
test('сокет, которому ядро отказало по правилу, возвращается с паузой; встреча идёт дальше (Р-186)', async ({
  page,
}) => {
  test.setTimeout(90_000);
  // Сокеты самой страницы; свои сценарий открывает с пометкой в адресе.
  const sockets: { opened: number; closed: number | null }[] = [];
  page.on('websocket', (socket) => {
    const url = new URL(socket.url());
    if (url.pathname !== '/api/v1/events' || url.searchParams.has('own')) return;
    const seen: (typeof sockets)[number] = { opened: Date.now(), closed: null };
    sockets.push(seen);
    socket.on('close', () => (seen.closed = Date.now()));
  });
  await startMeeting(page, 'Анна');
  expect(sockets).toHaveLength(1);

  // Четыре сокета тем же пропуском, каждый — после входа предыдущего: первым лишним становится самый старый, то есть
  // сокет страницы, следующим — первый из своих. Его код и смотрим.
  const code = await page.evaluate(async () => {
    const session = sessionStorage.getItem(`cord:session:${location.pathname.split('/').at(-1)}`)!;
    const { roomId, credential } = JSON.parse(session) as { roomId: string; credential: string };
    const within = <T>(promise: Promise<T>, what: string) =>
      Promise.race([
        promise,
        new Promise<never>((_, reject) =>
          setTimeout(() => reject(new Error(`не дождались: ${what}`)), 15_000),
        ),
      ]);
    const scheme = location.protocol === 'https:' ? 'wss' : 'ws';
    const closed: Promise<number>[] = [];
    for (let own = 0; own < 4; own++) {
      const socket = new WebSocket(`${scheme}://${location.host}/api/v1/events?own=${own}`);
      closed.push(new Promise((resolve) => (socket.onclose = (event) => resolve(event.code))));
      const entered = new Promise<void>((resolve) => {
        socket.onopen = () => socket.send(JSON.stringify({ type: 'auth', roomId, credential, after: -1 }));
        socket.onmessage = (message) => {
          if ((JSON.parse(String(message.data)) as { type: string }).type === 'authenticated') resolve();
        };
      });
      await within(entered, `вход своего сокета ${own}`);
    }
    return within(closed[0]!, 'закрытие первого своего сокета');
  });
  expect(code, 'код закрытия, который видит страница').toBe(1008);

  await expect.poll(() => sockets.length, { timeout: 15_000 }).toBeGreaterThan(1);
  expect(
    sockets[1]!.opened - sockets[0]!.closed!,
    'пауза до возвращения вытесненного сокета страницы, мс',
  ).toBeGreaterThanOrEqual(FIRST_RETURN_MS);

  // Вернулся один раз и остался: никто никого больше не вытесняет, встреча не кончалась.
  await expect(page.getByText(/Восстанавливаем чат и управление/)).toHaveCount(0, { timeout: 10_000 });
  await new Promise((resolve) => setTimeout(resolve, 5000));
  expect(sockets).toHaveLength(2);
  expect(sockets[1]!.closed).toBeNull();
  await expect(page.locator('[data-media-status="connected"]')).toBeVisible();
  await expect(page.locator('.ended-stage')).toHaveCount(0);

  await page.getByRole('button', { name: 'Настройки и действия' }).click();
  await endMeeting(page);
});
