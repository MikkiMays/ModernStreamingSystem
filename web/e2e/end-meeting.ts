import type { Page } from '@playwright/test';

/** «Ещё» уже открыто: завершить встречу для всех. Во встрече не один — подтвердить вопрос. */
export async function endMeeting(page: Page): Promise<void> {
  await page.getByRole('menuitem', { name: 'Завершить для всех' }).click();
  const ask = page.getByRole('dialog', { name: 'Завершить встречу для всех?' });
  const asked = await ask.waitFor({ timeout: 1500 }).then(
    () => true,
    () => false,
  );
  if (asked) await ask.getByRole('button', { name: 'Завершить для всех' }).click();
}
