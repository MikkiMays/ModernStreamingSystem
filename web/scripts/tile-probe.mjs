// Какой размер просит у SFU каждая плитка настоящей сцены — по числу людей, экрану и раскладке. Без ядра и встреч.
//
//   npx vite --port 5197 --strictPort &   node scripts/tile-probe.mjs --base http://127.0.0.1:5197 [--json out.json]
//
// Размер — тот, что LiveKit отдаёт в `UpdateTrackSettings`; слой по нему выбирает `quality` — то же правило, что
// `GetQualityForDimension` LiveKit 1.14.1 (`pkg/rtc/mediatrackreceiver.go`, допуск 0,9). Полоса — по битрейту слоёв.
import { chromium } from '@playwright/test';
import { writeFileSync } from 'node:fs';

const args = Object.fromEntries(
  process.argv.slice(2).flatMap((v, i, all) => (v.startsWith('--') ? [[v.slice(2), all[i + 1]]] : [])),
);
const base = args.base ?? 'http://127.0.0.1:5197';
/** Окно без рамок браузера: 1440×790 — MacBook, 1920×950 — монитор, 1536×730 — ноутбук 125 %, 2560×1310 — 4K 150 %. */
const SCREENS = {
  'монитор 1920': [1920, 950, 1],
  'ноутбук 125%': [1536, 730, 1.25],
  'MacBook x2': [1440, 790, 2],
  '4K 150%': [2560, 1310, 1.5],
  'телефон x3': [390, 760, 3],
};
/** Слои камеры: высота и Мбит/с (`profiles.ts`, H.264). */
export const LAYERS = {
  720: [
    [180, 0.2],
    [360, 0.7],
    [720, 2.5],
  ],
  480: [
    [240, 0.35],
    [480, 1.2],
  ],
};
export const layerFor = (layers, height) =>
  layers.find(([size]) => size >= Math.floor(Math.ceil(height) * 0.9)) ?? layers.at(-1);

const browser = await chromium.launch();
// Первая страница греет dev-сервер: иначе шесть вкладок разом ждут сборку зависимостей и падают по времени.
const warm = await browser.newPage();
await warm.goto(`${base}/scripts/tile-harness/index.html`);
await warm.waitForFunction(() => window.asked?.p1?.height > 0, null, { timeout: 120000 });
await warm.close();
const jobs = [];
for (const screen of Object.keys(SCREENS))
  for (const scene of ['grid', 'pinned', 'speaker', 'share'])
    for (const n of [2, 4, 5, 6, 9, 16, 25]) jobs.push({ screen, scene, n });
const rows = [];
await Promise.all(
  Array.from({ length: 6 }, async () => {
    for (let job; (job = jobs.shift());) {
      const [width, height, deviceScaleFactor] = SCREENS[job.screen];
      const phone = width < 768;
      const page = await browser.newPage({
        viewport: { width, height },
        deviceScaleFactor,
        isMobile: phone,
        hasTouch: phone,
      });
      const address = `${base}/scripts/tile-harness/index.html?n=${job.n}&scene=${job.scene}`;
      const drawn = (timeout) => page.waitForFunction(() => window.asked?.p1?.height > 0, null, { timeout });
      await page.goto(address);
      // Изредка вкладка в фоне не рисует первый кадр — перезагрузка её будит.
      await drawn(10000).catch(async () => {
        console.error('повтор:', job.screen, job.scene, job.n);
        await page.reload();
        await drawn(30000);
      });
      await page.waitForTimeout(900);
      rows.push({ ...job, asked: await page.evaluate(() => window.asked) });
      await page.close();
    }
  }),
);
await browser.close();
const order = (r) =>
  Object.keys(SCREENS).indexOf(r.screen) * 1e4 +
  ['grid', 'pinned', 'speaker', 'share'].indexOf(r.scene) * 1e3 +
  r.n;
rows.sort((a, b) => order(a) - order(b));
if (args.json) writeFileSync(args.json, JSON.stringify(rows));
for (const row of rows) {
  const remote = Object.entries(row.asked).filter(
    ([id, a]) => id !== 'p0' && !id.startsWith('screen') && a.visible,
  );
  const big = row.asked.p1;
  const rest = remote.filter(([id]) => id !== 'p1').map(([, a]) => a.height);
  const cell = Object.entries(LAYERS).map(([level, layers]) => {
    const picked = remote.map(([, a]) => layerFor(layers, a.height));
    const tally = layers.map(([h]) => [h, picked.filter(([p]) => p === h).length]).filter(([, c]) => c);
    return `${level}: ${tally.map(([h, c]) => `${c}×${h}`).join(' + ')} = ${picked.reduce((s, [, r]) => s + r, 0).toFixed(1)}`;
  });
  console.log(
    [
      row.screen,
      row.scene,
      row.n,
      `p1 ${Math.ceil(big.height)}`,
      `прочие ${rest.length ? Math.ceil(Math.max(...rest)) : '—'}`,
      ...cell,
    ].join(' | '),
  );
}
