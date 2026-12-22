// Стикерпак «Cord» для Telegram: маскот из материалов владельца, оживлённый движением. Видео-стикеры WEBM VP9 с
// прозрачностью, 512 × 512, 2 с по кругу, 30 к/с, до 256 КБ, без звука (core.telegram.org/stickers).
//
//   node scripts/brand/stickers.mjs --art /opt/cord-ops/brand --out /opt/cord-ops/brand/stickers
//
// Кадры снимаются одной страницей: все стикеры сеткой 4 × 3, время задаётся переменной `t` (0…1), поэтому круг
// замыкается без шва, а дюжина стикеров стоит шестидесяти снимков. Затем ffmpeg режет сетку и жмёт каждый.
import { chromium } from '@playwright/test';
import { execFile } from 'node:child_process';
import { mkdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';

const run = promisify(execFile);
const web = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const args = Object.fromEntries(
  process.argv.slice(2).flatMap((v, i, all) => (v.startsWith('--') ? [[v.slice(2), all[i + 1]]] : [])),
);
const art = path.resolve(args.art ?? '/opt/cord-ops/brand');
const out = path.resolve(args.out ?? path.join(art, 'stickers'));
const FRAMES = 60;
const COLUMNS = 4;

/** Имя, поза, обычный эмодзи, подпись (или пусто), цвет плашки и движение: `t` 0…1 → transform фигуры. */
export const STICKERS = [
  ['hello', 'p6', '👋', 'Привет!', '#3564f3', 'sway'],
  ['yes', 'p2', '💪', 'Есть!', '#1c8357', 'pump'],
  ['jump', 'p3', '🎉', 'Ура!', '#f08a24', 'jump'],
  ['sad', 'p1', '😢', 'Ну вот…', '#526597', 'sigh'],
  ['no', 'p5', '😤', 'Не-а', '#d4323a', 'shake'],
  ['ready', 'p4', '😎', 'Готов', '#3564f3', 'breathe'],
  ['there', 'p11', '👉', 'Тебе туда', '#7a3fe0', 'poke'],
  ['welcome', 'p0', '🤝', 'Заходи', '#1c8357', 'poke'],
  ['call', 'p6', '📞', 'Я в Cord', '#3564f3', 'ring'],
  ['gg', 'p3', '🏆', 'GG', '#c94277', 'spin'],
  ['wait', 'p5', '⏳', 'Жду…', '#526597', 'breathe'],
  ['late', 'p4', '🏃', 'Уже бегу', '#f08a24', 'run'],
];

const font = (set) =>
  pathToFileURL(
    path.join(web, `node_modules/@fontsource-variable/inter/files/inter-${set}-wght-normal.woff2`),
  ).href;

/** Где на листе 2048 × 2048 стоит фигура: левый край, верх, ширина — чтобы встать по центру и не резать руки. */
const BOUNDS = {
  p0: [731, 260, 890],
  p1: [708, 236, 666],
  p2: [595, 239, 931],
  p3: [489, 269, 1045],
  p4: [626, 240, 748],
  p5: [718, 239, 656],
  p6: [688, 273, 903],
  p11: [718, 240, 883],
};
/** Спокойные позы — по пояс: лицо крупнее, и стикер читается в ленте. Прыжок — целиком. */
const place = (pose) => {
  const [x, y, width] = BOUNDS[pose];
  const size = pose === 'p3' ? 540 : 860;
  const k = size / 2048;
  return { width: size, left: 256 - (x + width / 2) * k, top: (pose === 'p3' ? 34 : 30) - y * k };
};
const page = `<!doctype html><style>
@font-face{font-family:I;src:url(${font('cyrillic')});font-weight:100 900;unicode-range:U+0400-04FF}
@font-face{font-family:I;src:url(${font('latin')});font-weight:100 900}
*{margin:0;box-sizing:border-box}html,body{background:transparent}
body{width:${COLUMNS * 512}px;display:grid;grid-template-columns:repeat(${COLUMNS},512px)}
.s{position:relative;width:512px;height:512px;overflow:hidden}
.f{position:absolute;inset:0;transform-origin:50% 88%}
.f img{position:absolute;max-width:none}
.f{filter:drop-shadow(0 0 1px #fff) drop-shadow(3px 0 0 #fff) drop-shadow(-3px 0 0 #fff) drop-shadow(0 3px 0 #fff) drop-shadow(0 -3px 0 #fff)}
.cut{position:absolute;inset:0;-webkit-mask-image:linear-gradient(#000 82%,transparent 82.4%)}
.l{position:absolute;left:50%;bottom:14px;translate:-50% 0;padding:9px 30px 13px;border-radius:99px;border:7px solid #fff;color:#fff;font:800 56px/1 I;letter-spacing:-.03em;white-space:nowrap}
</style><body>${STICKERS.map(([name, pose, , label, color]) => {
  const box = place(pose);
  return `<div class="s" data-name="${name}"><div class="cut"><div class="f"><img src="${pathToFileURL(path.join(art, `${pose}.png`)).href}" style="width:${box.width}px;left:${box.left}px;top:${box.top}px"></div></div><div class="l" style="background:${color}">${label}</div></div>`;
}).join('')}</body>`;

/** Движения: каждое — целое число колебаний на круг, поэтому последний кадр встречает первый. */
function pose({ t, moves }) {
  const wave = (n, shift = 0) => Math.sin((t * n + shift) * Math.PI * 2);
  const hop = (n) => Math.abs(Math.sin(t * n * Math.PI));
  const motion = {
    sway: () => [`rotate(${wave(2) * 4}deg)`, 1 + 0.03 * wave(2)],
    pump: () => [`translateY(${-14 * hop(4)}px) scale(${1 + 0.035 * hop(4)})`, 1 + 0.05 * hop(4)],
    jump: () => [`translateY(${26 - 52 * hop(2)}px) rotate(${wave(1) * 4}deg)`, 1 + 0.06 * hop(2)],
    sigh: () => [`translateY(${6 + 6 * wave(1)}px) scaleY(${1 - 0.018 * wave(1)})`, 1],
    shake: () => [
      `translateX(${wave(3) * 13 * (t < 0.67 ? 1 : 0)}px) rotate(${wave(3) * 2 * (t < 0.67 ? 1 : 0)}deg)`,
      1,
    ],
    breathe: () => [`scale(${1 + 0.014 * wave(1)}, ${1 + 0.026 * wave(1)})`, 1 + 0.025 * wave(1)],
    poke: () => [`translateX(${16 * hop(2)}px) rotate(${2.4 * hop(2)}deg)`, 1 + 0.05 * hop(2)],
    ring: () => [`rotate(${wave(8) * 2.4 * (t < 0.5 ? 1 : 0)}deg)`, 1 + 0.05 * wave(8) * (t < 0.5 ? 1 : 0)],
    spin: () => [
      `translateY(${20 - 40 * hop(1)}px) scale(${1 + 0.05 * hop(1)}) rotate(${wave(1) * 9}deg)`,
      1 + 0.1 * hop(2),
    ],
    run: () => [`translate(${wave(1) * 16}px, ${-15 * hop(6)}px) rotate(${3 + wave(3) * 2}deg)`, 1],
  };
  document.querySelectorAll('.s').forEach((sticker, index) => {
    const [figure, label] = motion[moves[index]]();
    sticker.querySelector('.f').style.transform = figure;
    sticker.querySelector('.l').style.transform = `scale(${label})`;
  });
}

mkdirSync(out, { recursive: true });
const tmp = path.join(out, '.frames');
mkdirSync(tmp, { recursive: true });
writeFileSync(path.join(tmp, 'page.html'), page);
const rows = Math.ceil(STICKERS.length / COLUMNS);
const browser = await chromium.launch();
const tab = async (part, parts) => {
  const view = await browser.newPage({ viewport: { width: COLUMNS * 512, height: rows * 512 } });
  await view.goto(pathToFileURL(path.join(tmp, 'page.html')).href);
  await view.evaluate(() =>
    Promise.all([document.fonts.ready, ...[...document.images].map((i) => i.decode())]),
  );
  const moves = STICKERS.map((sticker) => sticker[5]);
  for (let frame = part; frame < FRAMES; frame += parts) {
    await view.evaluate(pose, { t: frame / FRAMES, moves });
    await view.screenshot({
      path: path.join(tmp, `${String(frame).padStart(3, '0')}.png`),
      omitBackground: true,
    });
  }
};
await Promise.all([0, 1, 2, 3].map((part) => tab(part, 4)));
await browser.close();

const encode = async (index, crf) => {
  const [name] = STICKERS[index];
  const target = path.join(out, `${name}.webm`);
  const crop = `crop=512:512:${(index % COLUMNS) * 512}:${Math.floor(index / COLUMNS) * 512}`;
  await run('ffmpeg', [
    ...['-v', 'error', '-y', '-framerate', '30', '-i', path.join(tmp, '%03d.png'), '-vf', crop],
    ...['-c:v', 'libvpx-vp9', '-pix_fmt', 'yuva420p', '-b:v', '0', '-crf', String(crf), '-an', target],
  ]);
  return statSync(target).size;
};
for (let start = 0; start < STICKERS.length; start += 4)
  await Promise.all(
    STICKERS.slice(start, start + 4).map(async ([name], shift) => {
      let crf = 30;
      let size = await encode(start + shift, crf);
      while (size > 250_000 && crf < 60) size = await encode(start + shift, (crf += 6));
      console.log(`${name}: ${Math.round(size / 1024)} КБ, crf ${crf}`);
    }),
  );
await run('cp', [path.join(tmp, '010.png'), path.join(out, 'sheet.png')]);
rmSync(tmp, { recursive: true });
writeFileSync(
  path.join(out, 'pack.json'),
  JSON.stringify(
    STICKERS.map(([name, , emoji]) => ({ name, emoji })),
    null,
    2,
  ) + '\n',
);
