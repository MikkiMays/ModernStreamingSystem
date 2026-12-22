// Замер музыки вживую: двое слушателей в одной встрече. От «+» до звука, расхождение слушателей, перемотка.
//
//   node scripts/music-live.mjs --base https://callcord.ru [--dev 127.0.0.1:5443] [--query "..."] [--out каталог]
//
// Создаёт одну встречу и убирает из неё музыку в конце. Часы у обоих браузеров одни (одна машина), поэтому
// «сколько трека прошло минус сколько времени прошло» сравнивается между ними напрямую — это и есть расхождение.
import { chromium } from '@playwright/test';

const args = Object.fromEntries(
  process.argv.slice(2).reduce((pairs, value, index, all) => {
    if (value.startsWith('--')) pairs.push([value.slice(2), all[index + 1]]);
    return pairs;
  }, []),
);
const base = args.base ?? process.env.PLAYWRIGHT_BASE_URL;
if (!base) {
  console.error('Нужна цель: --base https://…');
  process.exit(2);
}
const browser = await chromium.launch({
  args: [
    '--use-fake-device-for-media-stream',
    '--use-fake-ui-for-media-stream',
    '--autoplay-policy=no-user-gesture-required',
    ...(args.dev
      ? [`--host-resolver-rules=MAP ${new URL(base).hostname}:443 ${args.dev}`, '--ignore-certificate-errors']
      : []),
  ],
});

async function person(name) {
  const context = await browser.newContext({
    viewport: { width: 1440, height: 900 },
    permissions: ['camera', 'microphone'],
    locale: 'ru-RU',
    ignoreHTTPSErrors: !!args.dev,
  });
  await context.addInitScript((who) => {
    localStorage.setItem(
      'cord:onboarding:v1',
      JSON.stringify({ tour: true, meeting: true, integrations: true }),
    );
    localStorage.setItem('cord:name', who);
    const Native = window.Audio;
    window.__audios = [];
    window.Audio = function (...rest) {
      const made = new Native(...rest);
      window.__audios.push(made);
      return made;
    };
    window.Audio.prototype = Native.prototype;
  }, name);
  const page = await context.newPage();
  page.on('response', (r) => {
    if (r.status() >= 400 && r.url().includes('/services/'))
      console.log(name, r.status(), r.url().split('?')[0]);
  });
  return page;
}

/** Что звучит файлом: место, часы и загруженное вперёд. `null` — файл молчит. */
const sample = (page) =>
  page.evaluate(() => {
    const el = window.__audios.find((a) => !a.paused && a.currentTime > 0 && a.src);
    if (!el) return null;
    const at = Date.now();
    const time = el.currentTime;
    let ahead = 0;
    for (let i = 0; i < el.buffered.length; i++)
      if (el.buffered.start(i) <= time && el.buffered.end(i) >= time) ahead = el.buffered.end(i) - time;
    return { at, time, ahead, duration: el.duration, phase: at / 1000 - time };
  });

async function sounding(page, since, test = () => true, limit = 40000) {
  while (Date.now() - since < limit) {
    const now = await sample(page);
    if (now && test(now)) return { after: (now.at - since) / 1000, ...now };
    await page.waitForTimeout(40);
  }
  return null;
}
const s = (value) => (value === undefined || value === null ? '—' : `${value.toFixed(2)} с`);

const host = await person('Майя');
const guest = await person('Лев');
try {
  await host.goto(base, { timeout: 120000 });
  await host.getByRole('button', { name: /Новая встреча/ }).click();
  await host.getByLabel('Ваше имя').fill('Майя');
  await host.getByRole('button', { name: 'Начать встречу' }).click();
  await host.locator('[data-media-status="connected"]').waitFor({ timeout: 60000 });
  await host.getByRole('button', { name: 'Пригласить участников', exact: true }).click();
  const invitation = await host.getByRole('textbox', { name: 'Ссылка приглашения' }).inputValue();
  await host.getByRole('button', { name: 'Закрыть', exact: true }).click();
  await guest.goto(invitation);
  await guest.getByLabel('Ваше имя').fill('Лев');
  await guest.getByRole('button', { name: 'Войти во встречу' }).click();
  await guest.locator('[data-media-status="connected"]').waitFor({ timeout: 60000 });

  await host.getByRole('button', { name: 'Интеграции', exact: true }).click();
  await host.locator('.services-panel').waitFor();
  await host
    .locator('.service-group')
    .filter({ has: host.locator('b', { hasText: /^Музыка$/ }) })
    .click();
  await host.getByRole('button', { name: 'Добавить во встречу' }).click();
  const field = host.getByRole('searchbox');
  await field.waitFor({ timeout: 60000 });

  const asked = Date.now();
  await field.fill(args.query ?? 'daft punk around the world');
  await field.press('Enter');
  const rows = host.locator('button.music-results__row');
  await rows.first().waitFor({ timeout: 30000 });
  console.log(`поиск: ${s((Date.now() - asked) / 1000)}, строк ${await rows.count()}`);
  await host.waitForTimeout(Number(args.think ?? 2500));
  const loaded = await host
    .locator('.music-results__row img')
    .evaluateAll((list) => list.filter((img) => img.complete && img.naturalWidth > 0).length);
  console.log(`картинок загружено: ${loaded}`);
  if (args.out) await host.screenshot({ path: `${args.out}/music-found.png` });

  let since = Date.now();
  await rows.first().click();
  let both = await Promise.all([sounding(host, since), sounding(guest, since)]);
  console.log(`«+» → звук: ${s(both[0]?.after)} и ${s(both[1]?.after)}`);
  await host.waitForTimeout(4000);
  const compare = async (label) => {
    const [a, b] = await Promise.all([sample(host), sample(guest)]);
    console.log(
      `${label}: расхождение ${a && b ? `${Math.round((a.phase - b.phase) * 1000)} мс` : '— кто-то молчит'}; ` +
        `загружено вперёд ${s(a?.ahead)} и ${s(b?.ahead)}`,
    );
  };
  await compare('идёт');
  if (args.out) await host.screenshot({ path: `${args.out}/music-player.png` });

  const slider = host.getByRole('slider', { name: /Позиция|Перемот|Место/ }).first();
  for (const share of [0.75, 0.3, 0.9]) {
    const box = await slider.boundingBox();
    since = Date.now();
    await host.mouse.click(box.x + box.width * share, box.y + box.height / 2);
    const near = (now) => Math.abs(now.time / now.duration - share) < 0.04;
    both = await Promise.all([sounding(host, since, near), sounding(guest, since, near)]);
    console.log(`перемотка на ${share * 100}% → звук: ${s(both[0]?.after)} и ${s(both[1]?.after)}`);
    await host.waitForTimeout(2500);
    await compare('  после');
  }
} finally {
  const remove = host.getByRole('button', { name: 'Убрать музыку из встречи' });
  if (await remove.count()) await remove.click();
  await host.waitForTimeout(1500);
  await browser.close();
}
