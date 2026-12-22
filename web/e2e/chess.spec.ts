import { expect, test, type Browser, type Page } from '@playwright/test';
import { inviteLink, joinMeeting, startMeeting } from './support/cinema';

/*
  Шахматы двумя браузерами через настоящую встречу: ход одного доезжает до доски другого, фигура на новой клетке
  ровно одна (доску ведёт ядро, а движение рисует страница), взятие убирает фигуру, а «Пригласить» — в шапке стола.
*/
const context = (browser: Browser) =>
  browser.newContext({ permissions: ['camera', 'microphone'], viewport: { width: 1440, height: 900 } });
const square = (page: Page, name: string) => page.locator(`[data-square="${name}"]`);
const play = async (page: Page, from: string, to: string) => {
  await square(page, from).click();
  await square(page, to).click();
};

test('шахматы: ходы и взятие видны обоим, приглашение — из шапки стола', async ({ browser }) => {
  test.setTimeout(75_000);
  const [first, second] = await Promise.all([context(browser), context(browser)]);
  const [host, guest] = await Promise.all([first.newPage(), second.newPage()]);
  try {
    await startMeeting(host, 'Майс');
    await joinMeeting(guest, await inviteLink(host), 'Алекс');
    await host.locator('.dock-toggle[aria-label="Интеграции"]').click();
    await host.getByRole('button', { name: /Игры/ }).click();
    await host.getByRole('button', { name: /^Шахматы/ }).click();
    await host.getByRole('button', { name: /Открыть (стол|доску)/ }).click();
    await guest.getByRole('button', { name: 'Играть чёрными' }).click();
    await host.getByRole('button', { name: 'Начать партию' }).click();
    await expect(host.getByText('Ваш ход')).toBeVisible();

    await play(host, 'e2', 'e4');
    await expect(square(guest, 'e4')).toHaveAccessibleName(/белая пешка/);
    await expect(square(guest, 'e2')).toHaveAccessibleName(/пусто/);
    await play(guest, 'd7', 'd5');
    await expect(square(host, 'd5')).toHaveAccessibleName(/чёрная пешка/);
    await play(host, 'e4', 'd5');
    for (const page of [host, guest]) {
      await expect(square(page, 'd5')).toHaveAccessibleName(/белая пешка/);
      await expect(square(page, 'e4')).toHaveAccessibleName(/пусто/);
    }

    await host.getByRole('button', { name: 'Пригласить друзей' }).last().click();
    await expect(host.getByRole('link', { name: 'Отправить в Telegram' })).toHaveAttribute(
      'href',
      /^https:\/\/t\.me\/share\/url\?/,
    );
    await host.keyboard.press('Escape');
    await host.screenshot({ path: test.info().outputPath('chess.png') });
  } finally {
    await Promise.all([first.close(), second.close()]);
  }
});
