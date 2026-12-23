import { expect, test } from '@playwright/test';
import { endMeeting } from './end-meeting';
import { inviteLink, joinMeeting } from './support/cinema';

/*
  «История» (Р-169, слово владельца 23.12.2026): встречи за неделю — разделом главной, а не списком под входом. Пока
  встреча идёт, она в «Активных», и вся карточка — одна кнопка: возвращает тем же участником (R162). Закончилась —
  строка дня, которая не нажимается; новая с тем же названием — в «…». «В избранное» из «…» видно в панели сразу.
*/
test('история: вернуться в идущую встречу; закончившаяся — только запись; избранное сразу (Р-169, R162)', async ({
  browser,
}) => {
  test.setTimeout(150_000);
  const host = await browser.newContext({ permissions: ['camera', 'microphone'] });
  const guest = await browser.newContext({ permissions: ['camera', 'microphone'] });
  const me = await host.newPage();
  const other = await guest.newPage();
  try {
    // Своё название: «Создать с тем же названием» должно принести именно его, а не умолчание предвхода.
    await me.goto('/');
    await me.getByRole('button', { name: /Новая встреча/ }).click();
    await me.getByLabel('Ваше имя').fill('Майс');
    await me.getByLabel('Название встречи').fill('Разбор недавних');
    await me.getByRole('button', { name: 'Начать встречу' }).click();
    await expect(me.locator('[data-media-status="connected"]')).toBeVisible({ timeout: 20000 });
    const invitation = await inviteLink(me);
    await joinMeeting(other, invitation);
    await me.getByRole('button', { name: 'Выйти из встречи' }).click();
    await me.goto('/');
    // На самой главной списка нет: только раздел «История» в панели.
    await expect(me.getByRole('button', { name: /Новая встреча/ })).toBeVisible({ timeout: 20000 });
    await expect(me.getByText('Разбор недавних')).toHaveCount(0);
    await me.getByRole('button', { name: /^История/ }).click();
    const recent = me.getByRole('region', { name: 'История' });
    const row = recent.getByRole('region', { name: 'Активные' }).getByRole('listitem').first();
    await expect(row.getByText('1 человек')).toBeVisible({ timeout: 20000 });
    // Внутри карточки — ни одной кнопки, кроме неё самой; «…» стоит рядом.
    const card = row.getByRole('button', { name: 'Вернуться: Разбор недавних' });
    // Слова действия на карточке нет (R177) — только в имени кнопки.
    await expect(card).not.toContainText('Вернуться');
    await expect(card.locator('button')).toHaveCount(0);

    // «В избранное» из «…» — и комната сразу в боковой панели, и сразу уходит оттуда (R162).
    const saved = me.getByRole('navigation', { name: 'Избранное' }).getByRole('button', {
      name: /^Разбор недавних/,
    });
    await row.getByRole('button', { name: 'Действия: Разбор недавних' }).click();
    await me.getByRole('menuitem', { name: 'В избранное' }).click();
    await expect(saved).toBeVisible({ timeout: 10000 });
    await row.getByRole('button', { name: 'Действия: Разбор недавних' }).click();
    await me.getByRole('menuitem', { name: 'Убрать из избранного' }).click();
    await expect(saved).toHaveCount(0, { timeout: 10000 });

    await card.click();
    await me.getByRole('button', { name: 'Войти во встречу' }).click();
    await expect(me.locator('[data-media-status="connected"]')).toBeVisible({ timeout: 20000 });

    // Ведущий завершил встречу для всех — она в прошлых, и войти в неё нельзя.
    await me.getByRole('button', { name: 'Настройки и действия' }).click();
    await endMeeting(me);
    await me.goto('/');
    await me.getByRole('button', { name: /^История/ }).click();
    const past = recent.getByRole('region', { name: 'Сегодня' }).getByRole('listitem').first();
    await expect(past).toContainText('Разбор недавних', { timeout: 40000 });
    await expect(recent.getByRole('region', { name: 'Активные' })).toHaveCount(0);
    await expect(past.getByRole('button')).toHaveCount(1);
    for (const width of [390, 1440]) {
      await me.setViewportSize({ width, height: 900 });
      await expect(past).toBeVisible();
      expect(await me.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBeLessThanOrEqual(
        0,
      );
    }
    await past.getByRole('button', { name: 'Действия: Разбор недавних' }).click();
    await me.getByRole('menuitem', { name: 'Создать с тем же названием' }).click();
    await expect(me.getByLabel('Название встречи')).toHaveValue('Разбор недавних');
  } finally {
    await host.close();
    await guest.close();
  }
});
