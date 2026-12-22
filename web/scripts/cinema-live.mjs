// Замер кинозала вживую: двое зрителей YouTube. От «Смотреть вместе» до кадра, запас вперёд, расхождение, перемотка.
//
//   node scripts/cinema-live.mjs --base https://callcord.ru [--dev 127.0.0.1:5443] [--query "..."] [--out каталог]
//
// Создаёт одну встречу и закрывает просмотр в конце. Часы у обоих браузеров одни (одна машина), поэтому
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
    const el = [...document.querySelectorAll('.watch-theater video')].find(
      (v) => !v.paused && v.readyState > 2,
    );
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
  await host.getByRole('button', { name: /Кинозал/ }).click();
  await host.getByRole('button', { name: /YouTube/ }).click();
  const browse = host.locator('.cinema-browser');
  await browse.locator('.cinema-search input').fill(args.query ?? 'big buck bunny 4k');
  const tile = browse.locator('.cinema-tile:not(.cinema-tile-face)').first();
  await tile.waitFor({ timeout: 30000 });
  await tile.locator('.cinema-open').click();
  const start = browse.getByRole('button', { name: /Смотреть вместе/ });
  await start.waitFor({ timeout: 30000 });
  let since = Date.now();
  await start.click();
  // Место на экране двигают только часы комнаты: звучащий кадр — `readyState` выше «есть текущий».
  const moving = (now) => now.time > 0;
  let both = await Promise.all([sounding(host, since, moving), sounding(guest, since, moving)]);
  console.log(`«Смотреть вместе» → кадр: ${s(both[0]?.after)} и ${s(both[1]?.after)}`);
  const compare = async (label) => {
    const [a, b] = await Promise.all([sample(host), sample(guest)]);
    console.log(
      `${label}: расхождение ${a && b ? `${Math.round((a.phase - b.phase) * 1000)} мс` : '— кто-то стоит'}; ` +
        `загружено вперёд ${s(a?.ahead)} и ${s(b?.ahead)}`,
    );
  };
  await host.waitForTimeout(8000);
  await compare('идёт');
  for (const share of [0.6, 0.2]) {
    await host.locator('.watch-theater').hover();
    const slider = host.getByRole('slider', { name: 'Положение в ролике' });
    const box = await slider.boundingBox();
    since = Date.now();
    await host.mouse.click(box.x + box.width * share, box.y + box.height / 2);
    const near = (now) => Math.abs(now.time / now.duration - share) < 0.05;
    both = await Promise.all([sounding(host, since, near), sounding(guest, since, near)]);
    console.log(`перемотка на ${share * 100}% → кадр: ${s(both[0]?.after)} и ${s(both[1]?.after)}`);
    await host.waitForTimeout(6000);
    await compare('  после');
  }
  if (args.out) await host.screenshot({ path: `${args.out}/cinema.png` });
} finally {
  await host
    .locator('.watch-theater')
    .hover({ timeout: 2000 })
    .catch(() => {});
  await host
    .getByRole('button', { name: 'Закрыть просмотр для всех' })
    .click({ timeout: 3000 })
    .catch(() => {});
  await browser.close();
}
